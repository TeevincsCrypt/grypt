// HTTP payment protocols for Grypt agents and the merchants they pay.
//
// Three ways for an agent to pay for an HTTP resource, all enforced by the
// account's on-chain delegation policy:
//
//   x402 "exact" (Stellar)   402 + JSON `accepts`; the agent answers with an
//                            `X-PAYMENT` header holding a transaction whose
//                            `token.transfer(account → payTo)` auth entry is
//                            signed through CAP-71 delegated auth. The merchant
//                            (acting as its own facilitator) re-sources,
//                            verifies by simulation and submits it, paying the
//                            fees. Kind = X402.
//
//   MPP charge               402 + `WWW-Authenticate: Payment intent="charge"`.
//                            The agent pushes the payment itself (`pay`, kind
//                            MPP_CHARGE, reference = challenge id) and answers
//                            with `Authorization: Payment` carrying the tx hash.
//                            The merchant verifies the SAC transfer and the
//                            reference binding from the ledger.
//
//   MPP session              402 + `intent="session"`. The agent opens an
//                            on-chain session (the deposit is reserved against
//                            its caps), then pays per request with cumulative
//                            Ed25519 vouchers. The merchant verifies vouchers
//                            off-chain and redeems them with `mpp_claim`.
//
// The agent side is `GryptPayer`; the merchant side is `PaymentGate`.

import crypto from 'node:crypto';
import {
  Keypair,
  Operation,
  StrKey,
  Transaction,
  nativeToScVal,
  scValToNative,
  hash as sha256,
  xdr,
} from '@stellar/stellar-sdk';
import { KIND } from './constants.js';
import { GryptError } from './errors.js';
import { GryptClient, rawContractEvent, transfersIn, toRef } from './client.js';

export const X402_VERSION = 2;
export const MPP_METHOD = 'stellar';

// ---------------------------------------------------------------------------
// encoding helpers
// ---------------------------------------------------------------------------

export const b64json = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
export const unb64json = (s) => JSON.parse(Buffer.from(String(s), 'base64').toString('utf8'));
export const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
export const unb64url = (s) => JSON.parse(Buffer.from(String(s), 'base64url').toString('utf8'));

/** Parses `Payment k="v", ...` auth-params from a WWW-Authenticate value. */
export function parsePaymentChallenge(header) {
  if (!header || !/^\s*Payment\s/i.test(header)) return null;
  const params = {};
  for (const m of header.matchAll(/(\w+)="([^"]*)"/g)) params[m[1]] = m[2];
  if (params.request) params.request = unb64url(params.request);
  return params;
}

export function formatPaymentChallenge(c) {
  const parts = Object.entries({ ...c, request: b64url(c.request) }).map(([k, v]) => `${k}="${v}"`);
  return `Payment ${parts.join(', ')}`;
}

/**
 * The 32-byte digest an MPP session voucher signs; mirrors the contract's
 * `voucher_digest`: sha256("grypt:mpp-voucher:v1" ‖ account ‖ id ‖ cumulative).
 */
export function voucherDigest(contractId, sessionId, cumulative) {
  const id = Buffer.alloc(8);
  id.writeBigUInt64BE(BigInt(sessionId));
  const cum = Buffer.alloc(16);
  const c = BigInt(cumulative);
  cum.writeBigUInt64BE(c >> 64n, 0);
  cum.writeBigUInt64BE(c & 0xffffffffffffffffn, 8);
  return Buffer.from(sha256(
    Buffer.concat([
      Buffer.from('grypt:mpp-voucher:v1'),
      nativeToScVal(contractId, { type: 'address' }).toXDR(),
      id,
      cum,
    ]),
  ));
}

/** Raised when the account's policy refuses a payment before any value moves. */
export class PaymentDenied extends Error {
  constructor(cause, offer) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'PaymentDenied';
    this.code = cause?.code;
    this.errorName = cause?.errorName;
    this.offer = offer;
  }
}

// ---------------------------------------------------------------------------
// generic x402 facilitator logic (works for any Soroban payer)
// ---------------------------------------------------------------------------

/**
 * Settles an x402 "exact" payload: re-sources the signed invocation with the
 * facilitator account, verifies by simulation that at least `minAmount` of
 * `token` moves to `payTo`, then submits. Returns the payer, amount and tx.
 */
export async function settleExactPayment(chain, transactionXdr, facilitator, { token, payTo, minAmount }) {
  const parsed = new Transaction(transactionXdr, chain.passphrase);
  const op = parsed.operations[0];
  if (parsed.operations.length !== 1 || op?.type !== 'invokeHostFunction') {
    throw new Error('payload must be a single contract invocation');
  }
  const call = field(op.func, 'value');
  const target = call && field(call, 'contractAddress');
  const fn = call && String(field(call, 'functionName') ?? '');
  if (!target || fn !== 'transfer') throw new Error('payload is not a token transfer');
  const tokenId = scValToNative(xdr.ScVal.scvAddress(target));
  const args = field(call, 'args').map(scValToNative);
  const [from, to] = args;
  if (tokenId !== token) throw new Error(`payload pays in ${tokenId}, expected ${token}`);
  if (to !== payTo) throw new Error(`payload pays ${to}, expected ${payTo}`);

  const tx = await chain.build(facilitator.publicKey(), Operation.invokeHostFunction({ func: op.func, auth: op.auth }));
  const sim = await chain.simulate(tx, 'verify x402 payment');
  const moved = transfersIn(sim.events, { token, from, to: payTo });
  if (moved < BigInt(minAmount)) throw new Error(`payment verification failed: ${moved} < ${minAmount}`);
  const res = await chain.prepareAndSend(tx, facilitator, 'settle x402 payment');
  return { ...res, payer: from, amount: moved };
}

// ---------------------------------------------------------------------------
// agent side
// ---------------------------------------------------------------------------

/**
 * Pays for HTTP resources on behalf of a delegated agent.
 *
 *   const payer = new GryptPayer({ client, agent, keystore });
 *   const { data, payment } = await payer.fetch('http://merchant/api/report');
 *
 * Every payment is checked with the contract's `can_pay` first, so a policy
 * refusal surfaces as `PaymentDenied` (with the contract error code) before a
 * transaction is built. `maxAmount` adds a local ceiling per request.
 */
export class GryptPayer {
  constructor({
    client,
    agent,
    keystore = null,
    maxAmount = null,
    sessionDeposit = null,
    sessionTtlSecs = 3600,
    prefer = ['mpp-session', 'mpp-charge', 'x402'],
    log = () => {},
  }) {
    this.client = client;
    this.agent = agent;
    this.keystore = keystore;
    this.maxAmount = maxAmount === null ? null : BigInt(maxAmount);
    this.sessionDeposit = sessionDeposit === null ? null : BigInt(sessionDeposit);
    this.sessionTtlSecs = sessionTtlSecs;
    this.prefer = prefer;
    this.log = log;
    this.sessions = keystore?.sessionKeys ?? {};
  }

  /** Fetches `url`, paying if the server answers 402. */
  async fetch(url, init = {}) {
    const first = await fetch(url, init);
    if (first.status !== 402) return finish(first, null);
    const offers = parseOffers(first, await first.text(), url);
    if (!offers.length) throw new Error(`402 from ${url} without a supported payment offer`);
    const offer = this.#choose(offers);
    this.log({ type: 'offer', url, offer: summarizeOffer(offer) });

    const { headers, payment, onAccepted } = await this.#pay(offer, url);
    const second = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), ...headers } });
    if (second.status === 402 || second.status >= 400) {
      const text = await second.text();
      let reason = text.slice(0, 300);
      try {
        reason = JSON.parse(text).error ?? reason;
      } catch {
        /* plain text */
      }
      throw new Error(`merchant rejected payment (${second.status}): ${reason}`);
    }
    onAccepted?.();
    const receiptHeader = second.headers.get('payment-receipt') ?? second.headers.get('x-payment-response');
    if (receiptHeader) {
      try {
        payment.merchantReceipt = offer.protocol === 'x402' ? unb64json(receiptHeader) : unb64url(receiptHeader);
      } catch {
        /* opaque receipt */
      }
    }
    return finish(second, payment);
  }

  #choose(offers) {
    for (const p of this.prefer) {
      const o = offers.find((x) => x.protocol === p);
      if (o) return o;
    }
    return offers[0];
  }

  /** Throws PaymentDenied unless the on-chain policy allows the payment. */
  async precheck({ token, to, amount, kind, reference }) {
    if (this.maxAmount !== null && BigInt(amount) > this.maxAmount) {
      throw new PaymentDenied(new Error(`price ${amount} exceeds the agent's local ceiling ${this.maxAmount}`));
    }
    const d = await this.client.canPay(this.agent.publicKey(), { token, to, amount, kind, reference });
    if (!d.allowed) throw new PaymentDenied(new GryptError(d.code));
    return d;
  }

  async #pay(offer, url) {
    if (offer.protocol === 'x402') return this.#payX402(offer, url);
    if (offer.protocol === 'mpp-charge') return this.#payCharge(offer);
    if (offer.protocol === 'mpp-session') return this.#paySession(offer);
    throw new Error(`unsupported protocol ${offer.protocol}`);
  }

  async #payX402(offer) {
    const r = offer.requirement;
    const amount = BigInt(r.amount ?? r.maxAmountRequired);
    const reference = r.extra?.reference ?? null;
    const req = { token: r.asset, to: r.payTo, amount, kind: KIND.X402, reference };
    const decision = await this.precheck(req);
    const { transaction } = await this.client.buildPullPayment(this.agent, { ...req, preflight: false });
    const header = b64json({
      x402Version: X402_VERSION,
      scheme: 'exact',
      network: r.network,
      payload: { transaction },
    });
    return {
      headers: { 'X-PAYMENT': header },
      payment: { protocol: 'x402', kind: 'x402', amount, to: r.payTo, token: r.asset, decision },
    };
  }

  async #payCharge(offer) {
    const c = offer.challenge;
    const amount = BigInt(c.request.amount);
    const req = { token: c.request.currency, to: c.request.recipient, amount, kind: KIND.MPP_CHARGE, reference: c.id };
    const decision = await this.precheck(req);
    const res = await this.client.pay(this.agent, req);
    const credential = {
      challenge: { id: c.id, realm: c.realm, method: c.method, intent: c.intent },
      source: this.client.contractId,
      payload: { type: 'hash', hash: res.hash },
    };
    return {
      headers: { Authorization: `Payment ${b64url(credential)}` },
      payment: {
        protocol: 'mpp-charge',
        kind: 'mpp-charge',
        amount,
        to: req.to,
        token: req.token,
        hash: res.hash,
        explorer: res.explorer,
        receipt: res.result,
        decision,
      },
    };
  }

  async #paySession(offer) {
    const c = offer.challenge;
    const price = BigInt(c.request.amount);
    const token = c.request.currency;
    const payee = c.request.recipient;
    let s = this.#openSessionFor(payee, token, price);
    let opened = null;
    if (!s) {
      opened = await this.#openSession(c, price);
      s = opened.session;
    }
    // Refuse to sign further vouchers if the humans paused/revoked this agent
    // or froze the account (vouchers would not be claimable anyway).
    const report = await this.client.read('agent_report', { agent: this.agent.publicKey() });
    if (!report?.usable_now) throw new PaymentDenied(new GryptError(22, 'delegation no longer active'));
    const freeze = await this.client.read('freeze_state');
    if (freeze) throw new PaymentDenied(new GryptError(10));

    const cumulative = BigInt(s.cumulative) + price;
    const signature = Keypair.fromSecret(s.secret).sign(voucherDigest(this.client.contractId, s.id, cumulative));
    const credential = {
      challenge: { id: c.id, realm: c.realm, method: c.method, intent: c.intent },
      source: this.client.contractId,
      payload: {
        type: 'voucher',
        sessionId: String(s.id),
        cumulative: cumulative.toString(),
        signature: Buffer.from(signature).toString('hex'),
      },
    };
    return {
      headers: { Authorization: `Payment ${b64url(credential)}` },
      payment: {
        protocol: 'mpp-session',
        kind: 'mpp-session',
        amount: price,
        to: payee,
        token,
        sessionId: s.id,
        cumulative,
        deposit: BigInt(s.deposit),
        opened: opened ? { hash: opened.hash, explorer: opened.explorer } : null,
      },
      // Advance the local cumulative only once the merchant accepted it.
      onAccepted: () => {
        s.cumulative = cumulative.toString();
        this.#persist();
      },
    };
  }

  #sessionKey(id) {
    return `${this.client.contractId}:${id}`;
  }

  #openSessionFor(payee, token, price) {
    const now = Math.floor(Date.now() / 1000);
    for (const [k, s] of Object.entries(this.sessions)) {
      if (!k.startsWith(`${this.client.contractId}:`) || s.closed) continue;
      if (s.agent !== this.agent.publicKey() || s.payee !== payee || s.token !== token) continue;
      if (Number(s.expiresAt) <= now + 30) continue;
      if (BigInt(s.cumulative) + price > BigInt(s.deposit)) continue;
      return s;
    }
    return null;
  }

  async #openSession(c, price) {
    const token = c.request.currency;
    const payee = c.request.recipient;
    const suggested = BigInt(c.request.methodDetails?.suggestedDeposit ?? price * 10n);
    let deposit = this.sessionDeposit ?? suggested;
    if (deposit < price) deposit = price;
    const report = await this.client.read('agent_report', { agent: this.agent.publicKey() });
    let expiresAt = Math.floor(Date.now() / 1000) + this.sessionTtlSecs;
    const until = Number(report?.delegation?.policy?.valid_until ?? 0);
    if (until && expiresAt > until) expiresAt = until;
    const reference = c.id;
    await this.precheck({ token, to: payee, amount: deposit, kind: KIND.MPP_SESSION, reference });

    const voucherKey = Keypair.random();
    const res = await this.client.openSession(this.agent, {
      token,
      payee,
      deposit,
      expiresAt,
      voucherKey: voucherKey.rawPublicKey(),
      reference,
    });
    const id = Number(res.result.id);
    const session = {
      id,
      agent: this.agent.publicKey(),
      payee,
      token,
      deposit: deposit.toString(),
      cumulative: '0',
      expiresAt,
      secret: voucherKey.secret(),
      openTx: res.hash,
    };
    this.sessions[this.#sessionKey(id)] = session;
    this.#persist();
    this.log({ type: 'session-opened', id, deposit, hash: res.hash, explorer: res.explorer });
    return { session, hash: res.hash, explorer: res.explorer };
  }

  /** Open sessions held by this agent (for settlement at the end of a task). */
  openSessions() {
    return Object.entries(this.sessions)
      .filter(([k, s]) => k.startsWith(`${this.client.contractId}:`) && !s.closed && s.agent === this.agent.publicKey())
      .map(([, s]) => s);
  }

  markClosed(id) {
    const s = this.sessions[this.#sessionKey(id)];
    if (s) s.closed = true;
    this.#persist();
  }

  #persist() {
    if (this.keystore) {
      this.keystore.sessionKeys = this.sessions;
      this.keystore.save();
    }
  }
}

async function finish(response, payment) {
  const body = await response.text();
  let data = null;
  try {
    data = JSON.parse(body);
  } catch {
    /* not JSON */
  }
  return { status: response.status, response, body, data, payment };
}

/** Extracts payment offers from a 402 response (x402 body and/or MPP header). */
export function parseOffers(response, bodyText, url) {
  const offers = [];
  const www = response.headers.get('www-authenticate');
  if (www) {
    // A server may send several challenges in one header; split on `Payment `.
    for (const part of www.split(/,\s*(?=Payment\s)/i)) {
      const c = parsePaymentChallenge(part);
      if (c && c.method === MPP_METHOD && (c.intent === 'charge' || c.intent === 'session')) {
        offers.push({ protocol: `mpp-${c.intent}`, challenge: c, url });
      }
    }
  }
  let body = null;
  try {
    body = JSON.parse(bodyText);
  } catch {
    const hdr = response.headers.get('payment-required');
    if (hdr) body = unb64json(hdr);
  }
  for (const r of body?.accepts ?? []) {
    if (r.scheme === 'exact' && String(r.network).startsWith('stellar')) offers.push({ protocol: 'x402', requirement: r, url });
  }
  return offers;
}

function summarizeOffer(o) {
  if (o.protocol === 'x402') {
    const r = o.requirement;
    return { protocol: 'x402', amount: r.amount ?? r.maxAmountRequired, payTo: r.payTo, asset: r.asset, description: r.description };
  }
  const c = o.challenge;
  return { protocol: o.protocol, amount: c.request.amount, payTo: c.request.recipient, asset: c.request.currency, description: c.description };
}

// ---------------------------------------------------------------------------
// merchant side
// ---------------------------------------------------------------------------

/**
 * Server-side payment verification for a merchant (payee) account.
 *
 * - x402: the merchant acts as its own facilitator (pays the fees).
 * - MPP charge: verifies the tx on the ledger and binds it to a one-time
 *   challenge id through the Grypt receipt reference.
 * - MPP session: verifies vouchers off-chain against the session read from
 *   the payer's contract; `settleSession` redeems and closes on-chain.
 *
 * Session payers must run trusted Grypt WASM (`trustedWasmHashes`), because
 * the merchant relies on the contract's `get_session` to know the deposit.
 */
export class PaymentGate {
  constructor({ chain, payee, token, realm = 'grypt-merchant', trustedWasmHashes = [], challengeTtlSecs = 300 }) {
    this.chain = chain;
    this.payee = payee; // Keypair
    this.token = token;
    this.realm = realm;
    this.trusted = new Set(trustedWasmHashes.map((h) => h.toLowerCase()));
    this.challengeTtlSecs = challengeTtlSecs;
    this.challenges = new Map(); // id -> {intent, amount, expires, used}
    this.usedHashes = new Set();
    this.sessions = new Map(); // `${contract}:${id}` -> {contractId, id, deposit, cumulative, claimed, signature, voucherKey, expiresAt}
    this.ledger = []; // settled payments, newest last
    this.clients = new Map();
    this.wasmChecks = new Map();
  }

  get address() {
    return this.payee.publicKey();
  }

  #client(contractId) {
    if (!this.clients.has(contractId)) this.clients.set(contractId, new GryptClient({ contractId, chain: this.chain }));
    return this.clients.get(contractId);
  }

  async #assertTrusted(contractId) {
    if (!this.trusted.size) return;
    if (!this.wasmChecks.has(contractId)) {
      this.wasmChecks.set(
        contractId,
        this.chain.server.getContractWasmByContractId(contractId).then((w) => Buffer.from(sha256(Buffer.from(w))).toString('hex')),
      );
    }
    const h = await this.wasmChecks.get(contractId);
    if (!this.trusted.has(h)) throw new Error(`payer ${contractId} does not run trusted Grypt code (${h.slice(0, 12)}…)`);
  }

  // ---- x402 ---------------------------------------------------------------

  x402Requirement({ resource, amount, description, mimeType = 'application/json' }) {
    return {
      scheme: 'exact',
      network: this.chain.net.caip2,
      amount: String(amount),
      maxAmountRequired: String(amount),
      asset: this.token,
      payTo: this.address,
      resource,
      description,
      mimeType,
      maxTimeoutSeconds: 300,
      extra: { reference: crypto.randomBytes(32).toString('hex') },
    };
  }

  /** Body + headers for a 402 x402 response. */
  x402Challenge(requirement, error = 'X-PAYMENT header is required') {
    const body = { x402Version: X402_VERSION, error, accepts: [requirement] };
    return { status: 402, headers: { 'PAYMENT-REQUIRED': b64json(body) }, body };
  }

  /** Verifies and settles an `X-PAYMENT` header against `requirement`. */
  async x402Settle(header, requirement) {
    const p = unb64json(header);
    if (p.scheme !== 'exact' || p.network !== requirement.network) throw new Error('unsupported x402 scheme/network');
    const res = await settleExactPayment(this.chain, p.payload.transaction, this.payee, {
      token: requirement.asset,
      payTo: requirement.payTo,
      minAmount: BigInt(requirement.amount),
    });
    const entry = this.#record({ protocol: 'x402', payer: res.payer, amount: res.amount, hash: res.hash, resource: requirement.resource });
    return {
      ...entry,
      responseHeader: b64json({ success: true, transaction: res.hash, network: requirement.network, payer: res.payer }),
    };
  }

  // ---- MPP ----------------------------------------------------------------

  /** Creates a one-time MPP challenge and its WWW-Authenticate value. */
  mppChallenge({ intent, amount, description, suggestedDeposit }) {
    const id = crypto.randomBytes(32).toString('hex');
    const expires = Date.now() + this.challengeTtlSecs * 1000;
    const challenge = {
      id,
      realm: this.realm,
      method: MPP_METHOD,
      intent,
      description,
      expires: new Date(expires).toISOString(),
      request: {
        amount: String(amount),
        currency: this.token,
        recipient: this.address,
        methodDetails: {
          network: this.chain.net.caip2,
          ...(intent === 'session' ? { suggestedDeposit: String(suggestedDeposit ?? BigInt(amount) * 10n) } : {}),
        },
      },
    };
    this.challenges.set(id, { intent, amount: BigInt(amount), expires, used: false });
    return { challenge, header: formatPaymentChallenge(challenge) };
  }

  /**
   * Verifies an `Authorization: Payment` credential for a resource priced at
   * `amount`. Returns `{receipt, receiptHeader}` or throws.
   */
  async mppVerify(authorization, { amount, resource }) {
    const m = /^\s*Payment\s+(\S+)\s*$/i.exec(authorization ?? '');
    if (!m) throw new Error('missing Payment credential');
    const cred = unb64url(m[1]);
    const ch = this.challenges.get(cred.challenge?.id);
    if (!ch) throw new Error('unknown challenge');
    if (ch.used) throw new Error('challenge already used');
    if (Date.now() > ch.expires) throw new Error('challenge expired');
    if (ch.amount !== BigInt(amount)) throw new Error('challenge was issued for a different price');
    ch.used = true;

    let entry;
    if (ch.intent === 'charge' && cred.payload?.type === 'hash') {
      entry = await this.#verifyCharge(cred, ch, resource);
    } else if (ch.intent === 'session' && cred.payload?.type === 'voucher') {
      entry = await this.#verifyVoucher(cred, ch, resource);
    } else {
      ch.used = false;
      throw new Error(`unsupported credential for intent ${ch.intent}`);
    }
    const receipt = { status: 'success', method: MPP_METHOD, intent: ch.intent, timestamp: new Date().toISOString(), ...jsonSafe(entry) };
    return { receipt, receiptHeader: b64url(receipt) };
  }

  async #verifyCharge(cred, ch, resource) {
    const hash = cred.payload.hash;
    if (!/^[0-9a-f]{64}$/.test(hash) || this.usedHashes.has(hash)) throw new Error('invalid or reused transaction hash');
    const tx = await this.chain.server.getTransaction(hash);
    if (tx.status !== 'SUCCESS') throw new Error(`transaction ${hash} not successful (${tx.status})`);
    const events = (tx.events?.contractEventsXdr ?? []).flat();
    const from = cred.source;
    const moved = transfersIn(events, { token: this.token, from, to: this.address });
    if (moved < ch.amount) throw new Error(`transaction moved ${moved}, expected ${ch.amount}`);
    // Bind the payment to this challenge: the Grypt receipt must carry it.
    const client = this.#client(from);
    const receipts = events
      .map(rawContractEvent)
      .filter((e) => e.contractId === from)
      .map((e) => client.spec.parseEvent(e.topics, e.data))
      .filter((e) => e && snakeName(e.name) === 'payment');
    const want = toRef(cred.challenge.id).toString('hex');
    const bound = receipts.find(
      (e) => Buffer.from(e.data.receipt.reference).toString('hex') === want && Number(e.data.receipt.kind) === KIND.MPP_CHARGE,
    );
    if (!bound) throw new Error('payment is not bound to this challenge');
    this.usedHashes.add(hash);
    return this.#record({
      protocol: 'mpp-charge',
      payer: from,
      agent: bound.data.receipt.agent,
      amount: moved,
      hash,
      receiptId: bound.data.receipt.id,
      resource,
    });
  }

  async #verifyVoucher(cred, ch, resource) {
    const contractId = cred.source;
    const id = BigInt(cred.payload.sessionId);
    const key = `${contractId}:${id}`;
    let s = this.sessions.get(key);
    if (!s) {
      await this.#assertTrusted(contractId);
      const onchain = await this.#client(contractId).read('get_session', { id });
      if (!onchain) throw new Error('session not found on chain');
      if (onchain.payee !== this.address || onchain.token !== this.token) throw new Error('session is not payable to this merchant');
      if (Number(onchain.status) !== 0) throw new Error('session is not open');
      s = {
        contractId,
        id,
        agent: onchain.agent,
        deposit: BigInt(onchain.deposit),
        claimed: BigInt(onchain.claimed),
        cumulative: BigInt(onchain.claimed),
        signature: null,
        voucherKey: Buffer.from(onchain.voucher_key),
        expiresAt: Number(onchain.expires_at),
        requests: 0,
      };
      this.sessions.set(key, s);
    }
    const cumulative = BigInt(cred.payload.cumulative);
    if (Date.now() / 1000 > s.expiresAt) throw new Error('session expired');
    if (cumulative > s.deposit) throw new Error('voucher exceeds deposit');
    if (cumulative - s.cumulative < ch.amount) throw new Error(`voucher increment ${cumulative - s.cumulative} below price ${ch.amount}`);
    const sig = Buffer.from(cred.payload.signature, 'hex');
    const ok = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(s.voucherKey)).verify(
      voucherDigest(contractId, id, cumulative),
      sig,
    );
    if (!ok) throw new Error('bad voucher signature');
    s.cumulative = cumulative;
    s.signature = sig;
    s.requests += 1;
    return this.#record({
      protocol: 'mpp-session',
      payer: contractId,
      agent: s.agent,
      amount: ch.amount,
      sessionId: id,
      cumulative,
      resource,
      offchain: true,
    });
  }

  /** Redeems the latest voucher of a session on-chain and closes it. */
  async settleSession(contractId, id, { close = true } = {}) {
    const key = `${contractId}:${BigInt(id)}`;
    const s = this.sessions.get(key);
    if (!s) throw new Error('unknown session');
    const client = this.#client(contractId);
    const out = { sessionId: s.id, contractId, claimed: 0n };
    if (s.signature && s.cumulative > s.claimed) {
      const res = await client.claim(s.id, s.cumulative, s.signature, { source: this.payee });
      out.claimTx = res.hash;
      out.claimExplorer = res.explorer;
      out.claimed = s.cumulative - s.claimed;
      s.claimed = s.cumulative;
      this.#record({ protocol: 'mpp-session-claim', payer: contractId, agent: s.agent, amount: out.claimed, hash: res.hash, sessionId: s.id });
    }
    if (close) {
      const res = await client.closeSession(this.payee, s.id);
      out.closeTx = res.hash;
      out.closeExplorer = res.explorer;
      out.released = res.result;
      this.sessions.delete(key);
    }
    return out;
  }

  #record(e) {
    const entry = { at: new Date().toISOString(), ...e };
    this.ledger.push(entry);
    return entry;
  }
}

/** Reads an XDR union/struct field (accessor method or property). */
function field(o, k) {
  const v = o?.[k];
  return typeof v === 'function' ? v.call(o) : v;
}

function snakeName(n) {
  return String(n)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

function jsonSafe(o) {
  return JSON.parse(JSON.stringify(o, (_k, v) => (typeof v === 'bigint' ? v.toString() : Buffer.isBuffer(v) ? v.toString('hex') : v)));
}

