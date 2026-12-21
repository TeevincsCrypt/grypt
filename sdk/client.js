// GryptClient: typed access to a Grypt account on Stellar.
//
// * views are simulated (no fees, no signatures)
// * human operations are authorized with ML-DSA / Ed25519 approver signatures
//   written into the Soroban auth entry for the account (`GryptAuth::Approvers`)
// * agent operations are authorized by the agent's own G-account key
// * agent pull payments (x402 / MPP charge) use CAP-71 delegated auth
//   (`GryptAuth::Agent` + the agent as delegated signer)

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  rpc,
  contract,
  Account,
  Contract,
  TransactionBuilder,
  Transaction,
  Operation,
  Address,
  Asset,
  Keypair,
  StrKey,
  BASE_FEE,
  authorizeEntry,
  buildWithDelegatesEntry,
  inspectAuthEntry,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { NETWORKS, rpcUrlFor } from './constants.js';
import { GryptError, raiseFrom } from './errors.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WASM = path.resolve(HERE, 'artifacts', 'grypt_account.wasm');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cachedSpec = null;
/** Sets the spec used by default (the browser build passes one, having no file access). */
export function setDefaultSpec(spec) {
  cachedSpec = spec;
}

/** Contract spec parsed from the bundled WASM (drives all value conversion). */
export function loadSpec(wasmPath = DEFAULT_WASM) {
  if (!cachedSpec || wasmPath !== DEFAULT_WASM) {
    const spec = contract.Spec.fromWasm(fs.readFileSync(wasmPath));
    if (wasmPath !== DEFAULT_WASM) return spec;
    cachedSpec = spec;
  }
  return cachedSpec;
}

// ---------------------------------------------------------------------------
// Chain: transaction pipeline
// ---------------------------------------------------------------------------

export class Chain {
  constructor(network = 'testnet', { rpcUrl, friendbot } = {}) {
    this.net = NETWORKS[network];
    if (!this.net) throw new Error(`unknown network ${network}`);
    this.passphrase = this.net.passphrase;
    this.network = network;
    this.rpcUrl = rpcUrl || rpcUrlFor(network);
    this.server = new rpc.Server(this.rpcUrl, { allowHttp: this.rpcUrl.startsWith('http://') });
    this.friendbot = friendbot ?? this.net.friendbot;
  }

  get isMainnet() {
    return this.network === 'mainnet';
  }

  /** Passphrase and protocol version as reported by the RPC node. */
  async networkInfo() {
    const n = await this.server.getNetwork();
    if (n.passphrase && n.passphrase !== this.passphrase) {
      throw new Error(`RPC ${this.rpcUrl} serves "${n.passphrase}", expected ${this.network}`);
    }
    return { network: this.network, protocolVersion: Number(n.protocolVersion), minProtocol: this.net.minProtocol, rpcUrl: this.rpcUrl };
  }

  /** Throws unless the network runs a protocol with the host functions Grypt needs. */
  async assertProtocol() {
    const info = await this.networkInfo();
    if (info.protocolVersion < info.minProtocol) {
      throw new Error(
        `${this.network} runs protocol ${info.protocolVersion}; Grypt needs protocol ${info.minProtocol} (ML-DSA host functions, CAP-87). Deploy once the network has upgraded.`,
      );
    }
    return info;
  }

  /** Creates (and funds) a classic account from `funder` (needed on networks without friendbot). */
  async createAccount(funder, destination, startingBalance) {
    const tx = await this.build(funder.publicKey(), Operation.createAccount({ destination, startingBalance: String(startingBalance) }));
    return this.send(await this.signTx(tx, funder), `create account ${destination}`);
  }

  /**
   * Signs a transaction envelope. `signer` is a Keypair, or a wallet signer
   * `{ publicKey(), signTransaction(xdr, passphrase) => signedXdr }` (e.g. Freighter).
   */
  async signTx(tx, signer) {
    if (typeof signer.signTransaction === 'function') {
      const signed = await signer.signTransaction(tx.toXDR(), this.passphrase);
      return TransactionBuilder.fromXDR(signed, this.passphrase);
    }
    tx.sign(signer);
    return tx;
  }

  /** True when contract code with this hash (hex or bytes) is live on the network. */
  async codeExists(wasmHash) {
    const hash = typeof wasmHash === 'string' ? Buffer.from(wasmHash, 'hex') : Buffer.from(wasmHash);
    const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }));
    const res = await this.server.getLedgerEntries(key);
    return (res.entries ?? []).length > 0;
  }

  /** True when the classic account exists on-chain. */
  async accountExists(publicKey) {
    try {
      await this.server.getAccount(publicKey);
      return true;
    } catch {
      return false;
    }
  }

  /** Native XLM Stellar Asset Contract address on this network. */
  get nativeToken() {
    return Asset.native().contractId(this.passphrase);
  }

  async fund(publicKey) {
    if (!this.friendbot) throw new Error('no friendbot on this network');
    try {
      await this.server.getAccount(publicKey);
      return false; // already exists
    } catch {
      /* not found: fund it */
    }
    const u = new URL(this.friendbot, globalThis.location?.href);
    u.searchParams.set('addr', publicKey);
    const res = await fetch(u);
    if (!res.ok && res.status !== 400) throw new Error(`friendbot failed: ${res.status} ${await res.text()}`);
    return true;
  }

  async latestLedger() {
    return (await this.server.getLatestLedger()).sequence;
  }

  async build(sourcePublicKey, operation, { timeout = 120 } = {}) {
    const account = await this.server.getAccount(sourcePublicKey);
    return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(operation)
      .setTimeout(timeout)
      .build();
  }

  async simulate(tx, context) {
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) raiseFrom(sim.error, context);
    if (rpc.Api.isSimulationRestore(sim)) {
      throw new Error(`${context}: ledger entries are archived and must be restored first`);
    }
    return sim;
  }

  /** Re-simulates (enforcing signed auth), assembles, signs and submits. */
  async prepareAndSend(tx, signer, context) {
    let prepared;
    try {
      prepared = await this.server.prepareTransaction(tx);
    } catch (e) {
      raiseFrom(e?.message ?? e, context);
    }
    return this.send(await this.signTx(prepared, signer), context);
  }

  async send(tx, context) {
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === 'ERROR' || sent.status === 'DUPLICATE') {
      throw new Error(`${context}: submission rejected (${sent.status}) ${JSON.stringify(sent.errorResult ?? '')}`);
    }
    const hash = sent.hash;
    for (let i = 0; i < 60; i++) {
      await sleep(i < 5 ? 1000 : 2000);
      const res = await this.server.getTransaction(hash);
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return {
          hash,
          ledger: res.ledger,
          returnValue: res.returnValue,
          events: (res.events?.contractEventsXdr ?? []).flat(),
          explorer: `${this.net.explorer}/tx/${hash}`,
        };
      }
      if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
        const diag = (res.diagnosticEventsXdr ?? []).map((d) => JSON.stringify(scValToNativeSafe(d))).join(' ');
        raiseFrom(diag || 'transaction failed', `${context} (tx ${hash})`);
      }
    }
    throw new Error(`${context}: timed out waiting for ${hash}`);
  }
}

function scValToNativeSafe(d) {
  try {
    const body = d.event.body.value;
    return { topics: body.topics.map(scValToNative), data: scValToNative(body.data) };
  } catch {
    return String(d);
  }
}

/** Decodes a contract event (ContractEvent XDR) into {contractId, topics, data} ScVals. */
export function rawContractEvent(ev) {
  const e = ev.event ?? ev;
  return {
    contractId: e.contractId ? StrKey.encodeContract(e.contractId.toBytes()) : null,
    topics: e.body.value.topics,
    data: e.body.value.data,
  };
}

// ---------------------------------------------------------------------------
// GryptClient
// ---------------------------------------------------------------------------

export class GryptClient {
  /**
   * @param {object} o
   * @param {string} o.contractId - the Grypt account (C...)
   * @param {Chain} [o.chain]
   */
  constructor({ contractId, chain = new Chain(), spec = loadSpec() }) {
    this.contractId = contractId;
    this.chain = chain;
    this.spec = spec;
    this.contract = new Contract(contractId);
    this.authType = spec.getFunc('__check_auth').inputs[1].type;
  }

  // ---- deployment -------------------------------------------------------

  /** Uploads the WASM (if needed) and returns its hash. */
  static async upload(chain, operator, wasm = fs.readFileSync(DEFAULT_WASM)) {
    const wasmHash = crypto.createHash('sha256').update(wasm).digest();
    const tx = await chain.build(operator.publicKey(), Operation.uploadContractWasm({ wasm }));
    const res = await chain.prepareAndSend(tx, operator, 'upload wasm');
    return { wasmHash, hash: res.hash };
  }

  /**
   * Deploys a new Grypt account.
   * @param {Chain} chain
   * @param {object} o
   * @param {Keypair} o.operator - fee payer / deployer
   * @param {import('./keys.js').Approver[]} o.approvers
   * @param {object} o.policy - SignaturePolicy
   * @param {{guardians: import('./keys.js').Guardian[], threshold: number, delaySecs: number}} [o.recovery]
   */
  static async deploy(chain, { operator, approvers, policy, recovery, wasmHash, spec = loadSpec() }) {
    const constructorArgs = spec.funcArgsToScVals('__constructor', {
      approvers: approvers.map((a) => a.toInput()),
      policy,
      recovery: recovery
        ? {
            guardians: recovery.guardians.map((g) => g.toGuardian()),
            threshold: recovery.threshold,
            delay_secs: BigInt(recovery.delaySecs),
          }
        : undefined,
    });
    const op = Operation.createCustomContract({
      address: new Address(operator.publicKey()),
      wasmHash,
      constructorArgs,
      salt: crypto.randomBytes(32),
    });
    const tx = await chain.build(operator.publicKey(), op);
    const res = await chain.prepareAndSend(tx, operator, 'deploy account');
    const contractId = scValToNative(res.returnValue);
    // Approver ids are assigned 1..n in constructor order.
    approvers.forEach((a, i) => (a.id = i + 1));
    return { contractId, hash: res.hash, ledger: res.ledger, explorer: res.explorer };
  }

  // ---- generic invocation -----------------------------------------------

  args(fn, args) {
    return this.spec.funcArgsToScVals(fn, args ?? {});
  }

  /** Simulates a read-only call and returns the decoded result. */
  async read(fn, args = {}, source = null) {
    const account = new Account(source ?? NULL_SOURCE, '0');
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.chain.passphrase })
      .addOperation(this.contract.call(fn, ...this.args(fn, args)))
      .setTimeout(60)
      .build();
    const sim = await this.chain.simulate(tx, fn);
    return this.decode(fn, sim.result.retval);
  }

  /** Decodes a return value, unwrapping `Result` (Ok/Err) wrappers. */
  decode(fn, val) {
    const r = this.spec.funcResToNative(fn, val);
    if (r && typeof r === 'object' && typeof r.unwrapErr === 'function') {
      if ('error' in r) raiseFrom(r.error?.message ?? 'contract error', fn);
      return r.value;
    }
    return r;
  }

  /**
   * Invokes a function, signing any auth entry for this account with the
   * given approvers. Returns `{hash, ledger, result, events, explorer}`.
   *
   * @param {string} fn
   * @param {object} args
   * @param {object} o
   * @param {Keypair} o.source - fee payer (and agent, for agent calls)
   * @param {import('./keys.js').Approver[]} [o.approvers]
   * @param {{pq?: boolean, ed?: boolean}} [o.use] - schemes approvers sign with
   */
  async invoke(fn, args, { source, approvers = [], use } = {}) {
    const op = this.contract.call(fn, ...this.args(fn, args));
    const tx = await this.chain.build(source.publicKey(), op);
    const sim = await this.chain.simulate(tx, fn);

    const entries = sim.result?.auth ?? [];
    let signed = entries;
    if (entries.some((e) => inspectAuthEntry(e).address === this.contractId)) {
      if (!approvers.length) throw new Error(`${fn} requires approver signatures`);
      const validUntil = (await this.chain.latestLedger()) + 100;
      signed = await Promise.all(entries.map((e) => this.#authorize(e, approvers, use, validUntil)));
    }
    const finalTx = await this.chain.build(
      source.publicKey(),
      Operation.invokeHostFunction({ func: tx.operations[0].func, auth: signed }),
    );
    const res = await this.chain.prepareAndSend(finalTx, source, fn);
    return {
      ...res,
      result: res.returnValue ? this.decode(fn, res.returnValue) : undefined,
    };
  }

  async #authorize(entry, approvers, use, validUntil) {
    const info = inspectAuthEntry(entry);
    if (info.credentialType === 'sourceAccount') return entry;
    if (info.address !== this.contractId) {
      throw new Error(`unexpected authorization required from ${info.address}`);
    }
    return authorizeEntry(
      entry,
      async (_preimage, payload) => ({ signatureScVal: this.approverSignature(approvers, payload, use) }),
      validUntil,
      this.chain.passphrase,
    );
  }

  /** `GryptAuth::Approvers` ScVal for a payload (approvers sorted by id). */
  approverSignature(approvers, payload, use) {
    const sigs = [...approvers]
      .sort((a, b) => a.id - b.id)
      .map((a) => a.signPayload(payload, use));
    return this.spec.nativeToScVal({ tag: 'Approvers', values: [sigs] }, this.authType);
  }

  // ---- human (approver) operations --------------------------------------

  grantAgent(agent, policy, o) {
    return this.invoke('grant_agent', { agent, policy }, o);
  }
  updateAgent(agent, policy, o) {
    return this.invoke('update_agent', { agent, policy }, o);
  }
  revokeAgent(agent, o) {
    return this.invoke('revoke_agent', { agent }, o);
  }
  pauseAgent(agent, o) {
    return this.invoke('pause_agent', { agent }, o);
  }
  resumeAgent(agent, o) {
    return this.invoke('resume_agent', { agent }, o);
  }
  freeze(reason, o) {
    return this.invoke('freeze', { reason }, o);
  }
  unfreeze(o) {
    return this.invoke('unfreeze', {}, o);
  }
  setPolicy(policy, o) {
    return this.invoke('set_policy', { policy }, o);
  }
  setAccountLimit(token, limit, o) {
    return this.invoke('set_account_limit', { token, limit: limit ?? undefined }, o);
  }
  setVelocity(velocity, o) {
    return this.invoke('set_velocity', { velocity: velocity ?? undefined }, o);
  }
  addApprover(approver, o) {
    return this.invoke('add_approver', { approver: approver.toInput() }, o);
  }
  removeApprover(id, o) {
    return this.invoke('remove_approver', { id }, o);
  }
  setRecoveryConfig(config, o) {
    return this.invoke('set_recovery_config', { config }, o);
  }
  cancelRecovery(o) {
    return this.invoke('cancel_recovery', {}, o);
  }

  /** Human transfer out of the account (spend class). */
  async transfer(token, to, amount, o) {
    const tokenContract = new Contract(token);
    const op = tokenContract.call(
      'transfer',
      nativeToScVal(this.contractId, { type: 'address' }),
      nativeToScVal(to, { type: 'address' }),
      nativeToScVal(BigInt(amount), { type: 'i128' }),
    );
    const tx = await this.chain.build(o.source.publicKey(), op);
    const sim = await this.chain.simulate(tx, 'transfer');
    const validUntil = (await this.chain.latestLedger()) + 100;
    const signed = await Promise.all(
      (sim.result?.auth ?? []).map((e) => this.#authorize(e, o.approvers, o.use, validUntil)),
    );
    const finalTx = await this.chain.build(
      o.source.publicKey(),
      Operation.invokeHostFunction({ func: tx.operations[0].func, auth: signed }),
    );
    return this.chain.prepareAndSend(finalTx, o.source, 'transfer');
  }

  // ---- recovery -----------------------------------------------------------

  /** Guardian-signed recovery initiation (no account auth needed). */
  async initiateRecovery(request, guardians, { source, indices }) {
    const digest = await this.read('recovery_digest', { request });
    const signatures = guardians.map((g, i) => ({
      guardian: indices ? indices[i] : i,
      signature: g.signDigest(digest),
    }));
    return this.invoke('initiate_recovery', { request, signatures }, { source });
  }

  finalizeRecovery({ source }) {
    return this.invoke('finalize_recovery', {}, { source });
  }

  // ---- agent operations ---------------------------------------------------

  /** Agent push payment. `agent` is the agent's Keypair (it also pays fees). */
  pay(agent, request) {
    return this.invoke('pay', { agent: agent.publicKey(), request: normalizeRequest(request) }, { source: agent });
  }

  canPay(agentAddress, request) {
    return this.read('can_pay', { agent: agentAddress, request: normalizeRequest(request) });
  }

  openSession(agent, { token, payee, deposit, expiresAt, voucherKey, reference }) {
    return this.invoke(
      'mpp_open_session',
      {
        agent: agent.publicKey(),
        token,
        payee,
        deposit: BigInt(deposit),
        expires_at: BigInt(expiresAt),
        voucher_key: Buffer.from(voucherKey),
        reference: toRef(reference),
      },
      { source: agent },
    );
  }

  /** Signs a cumulative MPP session voucher with the session's Ed25519 key. */
  async signVoucher(sessionKey, sessionId, cumulative) {
    const digest = await this.read('voucher_digest', {
      session_id: BigInt(sessionId),
      cumulative: BigInt(cumulative),
    });
    return sessionKey.sign(Buffer.from(digest));
  }

  claim(sessionId, cumulative, signature, { source }) {
    return this.invoke(
      'mpp_claim',
      { session_id: BigInt(sessionId), cumulative: BigInt(cumulative), signature: Buffer.from(signature) },
      { source },
    );
  }

  closeSession(caller, sessionId) {
    return this.invoke('mpp_close_session', { caller: caller.publicKey(), session_id: BigInt(sessionId) }, { source: caller });
  }

  /**
   * Builds an agent-signed pull payment: a `token.transfer(grypt, to, amount)`
   * transaction whose auth entry uses CAP-71 delegated auth with the agent as
   * the delegated signer. The result is the x402 "exact" payload format: a
   * transaction XDR that any facilitator can re-source, simulate and submit.
   */
  async buildPullPayment(agent, { token, to, amount, kind, reference, ttlLedgers = 60, preflight = true }) {
    // The host reports a failed __check_auth as a generic auth error, so
    // evaluate the policy first to surface the precise reason.
    if (preflight) {
      const d = await this.canPay(agent.publicKey(), { token, to, amount, kind, reference });
      if (!d.allowed) throw new GryptError(d.code, 'pull payment');
    }
    const op = new Contract(token).call(
      'transfer',
      nativeToScVal(this.contractId, { type: 'address' }),
      nativeToScVal(to, { type: 'address' }),
      nativeToScVal(BigInt(amount), { type: 'i128' }),
    );
    const tx = await this.chain.build(agent.publicKey(), op);
    const sim = await this.chain.simulate(tx, 'pull payment');
    const entry = (sim.result?.auth ?? []).find((e) => inspectAuthEntry(e).address === this.contractId);
    if (!entry) throw new Error('simulation did not request account authorization');

    const validUntil = (await this.chain.latestLedger()) + ttlLedgers;
    const meta = this.spec.nativeToScVal({ tag: 'Agent', values: [{ kind, reference: toRef(reference) }] }, this.authType);
    const wrapped = buildWithDelegatesEntry({
      entry,
      validUntilLedgerSeq: validUntil,
      delegates: [{ address: agent.publicKey() }],
      signature: meta,
    });
    const signedEntry = await authorizeEntry(wrapped, agent, validUntil, this.chain.passphrase, agent.publicKey());
    const unsigned = await this.chain.build(
      agent.publicKey(),
      Operation.invokeHostFunction({ func: tx.operations[0].func, auth: [signedEntry] }),
    );
    return { transaction: unsigned.toXDR(), validUntil };
  }

  /**
   * Facilitator side of a pull payment: re-sources the transaction with the
   * facilitator account, verifies by simulation that `token` moves at least
   * `minAmount` from this account to `payTo`, then submits.
   */
  async settlePullPayment(transactionXdr, facilitator, { token, payTo, minAmount }) {
    const parsed = new Transaction(transactionXdr, this.chain.passphrase);
    const op = parsed.operations[0];
    if (op?.type !== 'invokeHostFunction') throw new Error('payload is not a contract invocation');
    const tx = await this.chain.build(
      facilitator.publicKey(),
      Operation.invokeHostFunction({ func: op.func, auth: op.auth }),
    );
    const sim = await this.chain.simulate(tx, 'verify pull payment');
    const moved = transfersIn(sim.events, { token, from: this.contractId, to: payTo });
    if (moved < BigInt(minAmount)) {
      throw new Error(`payment verification failed: ${moved} < ${minAmount} transferred to ${payTo}`);
    }
    const res = await this.chain.prepareAndSend(tx, facilitator, 'settle pull payment');
    return { ...res, amount: moved };
  }

  // ---- reads ----------------------------------------------------------------

  async status() {
    const [policy, approvers, agents, freeze, recovery, pending, velocity, receipts] = await Promise.all([
      this.read('get_policy'),
      this.read('get_approvers'),
      this.read('list_agents'),
      this.read('freeze_state'),
      this.read('get_recovery'),
      this.read('get_pending_recovery'),
      this.read('get_velocity'),
      this.read('receipt_count'),
    ]);
    const reports = await Promise.all(agents.map((a) => this.read('agent_report', { agent: a })));
    return { contractId: this.contractId, policy, approvers, agents: reports, freeze, recovery, pending, velocity, receipts };
  }

  async balance(token) {
    const tx = new TransactionBuilder(new Account(NULL_SOURCE, '0'), {
      fee: BASE_FEE,
      networkPassphrase: this.chain.passphrase,
    })
      .addOperation(new Contract(token).call('balance', nativeToScVal(this.contractId, { type: 'address' })))
      .setTimeout(60)
      .build();
    const sim = await this.chain.simulate(tx, 'balance');
    return scValToNative(sim.result.retval);
  }

  /** Decodes this contract's events out of a transaction result. */
  decodeEvents(events) {
    return events
      .map(rawContractEvent)
      .filter((e) => e.contractId === this.contractId)
      .map((e) => this.spec.parseEvent(e.topics, e.data))
      .filter(Boolean);
  }
}

/** Placeholder source for read-only simulation. */
const NULL_SOURCE = contract.NULL_ACCOUNT;

export function toRef(reference) {
  if (!reference) return Buffer.alloc(32);
  if (Buffer.isBuffer(reference) || reference instanceof Uint8Array) {
    if (reference.length !== 32) throw new Error('reference must be 32 bytes');
    return Buffer.from(reference);
  }
  if (/^[0-9a-f]{64}$/i.test(reference)) return Buffer.from(reference, 'hex');
  return crypto.createHash('sha256').update(String(reference)).digest();
}

function normalizeRequest(r) {
  return { token: r.token, to: r.to, amount: BigInt(r.amount), kind: r.kind, reference: toRef(r.reference) };
}

/** Sums SAC/SEP-41 `transfer` events of `token` from → to in simulation events. */
export function transfersIn(events, { token, from, to }) {
  let total = 0n;
  for (const d of events ?? []) {
    try {
      const e = rawContractEvent(d);
      if (e.contractId !== token) continue;
      const topics = e.topics.map(scValToNative);
      if (topics[0] !== 'transfer' || topics[1] !== from || topics[2] !== to) continue;
      const data = scValToNative(e.data);
      total += BigInt(typeof data === 'object' && data !== null ? data.amount : data);
    } catch {
      /* not a contract event */
    }
  }
  return total;
}

export { GryptError };
