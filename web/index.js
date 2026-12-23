// Grypt in the browser: create, unlock and operate a Grypt account with no
// terminal. Bundled by scripts/build-web.mjs into
// dashboard/public/app/web/grypt-web.js and loaded on demand by the dashboard.
//
// Keys are generated on the device and kept in an encrypted vault (vault.js).
// Transactions are built and signed here, then submitted through the site's
// RPC relay (/api/rpc), which only forwards public JSON-RPC calls.
// On mainnet the fee payer is the user's Freighter wallet.

import { Keypair, contract, Contract, Account, TransactionBuilder, BASE_FEE, nativeToScVal, scValToNative } from '@stellar/stellar-sdk';
import * as freighter from '@stellar/freighter-api';
import {
  Chain,
  GryptClient,
  Keystore,
  Approver,
  Guardian,
  NETWORKS,
  SIG_MODE,
  setDefaultSpec,
  transferIn,
  toUnits,
  parseDuration,
  GryptPayer,
  PaymentDenied,
  fmtAmount,
} from '../sdk/index.js';
import { overview as readOverview, history as readHistory } from '../dashboard/readmodel.js';
import { actions } from '../dashboard/actions.js';
import { SPEC_ENTRIES, WASM_HASH } from './spec.generated.js';
import { Vault, hasVault, loadRecord, saveRecord, exportBackup, importBackup, forget } from './vault.js';

setDefaultSpec(new contract.Spec(SPEC_ENTRIES));

export { hasVault, loadRecord, exportBackup, importBackup, forget, WASM_HASH };

const origin = () => globalThis.location?.origin ?? 'http://127.0.0.1:4020';

/** A Chain that talks to the network through this site's relay. */
export function browserChain(network) {
  return new Chain(network, {
    rpcUrl: `${origin()}/api/rpc?network=${network}`,
    friendbot: NETWORKS[network].friendbot ? `${origin()}/api/friendbot?network=${network}` : null,
  });
}

// ---------------------------------------------------------------------------
// wallet (mainnet fee payer)
// ---------------------------------------------------------------------------

/** Fee payer backed by Freighter: the browser never sees the wallet's secret. */
export function walletSigner(address) {
  return {
    wallet: 'freighter',
    publicKey: () => address,
    async signTransaction(txXdr, networkPassphrase) {
      const r = await freighter.signTransaction(txXdr, { networkPassphrase, address });
      if (r.error) throw new Error(`wallet refused to sign: ${r.error.message ?? r.error}`);
      return r.signedTxXdr;
    },
  };
}

/** Connects Freighter and checks it is on the expected network. Returns the address. */
export async function connectWallet(network) {
  const c = await freighter.isConnected();
  if (!c.isConnected) throw new Error('Freighter is not installed: get it at freighter.app, then reload this page');
  const access = await freighter.requestAccess();
  if (access.error) throw new Error(`wallet: ${access.error.message ?? access.error}`);
  const net = await freighter.getNetworkDetails();
  if (!net.error && net.networkPassphrase && net.networkPassphrase !== NETWORKS[network].passphrase) {
    throw new Error(`Freighter is set to ${net.network}; switch it to ${network === 'mainnet' ? 'Mainnet (Public)' : 'Testnet'}`);
  }
  return access.address;
}

/** XLM balance of a classic account in stroops, or null if it does not exist. */
export async function accountBalance(network, address) {
  const chain = browserChain(network);
  if (!(await chain.accountExists(address))) return null;
  const tx = new TransactionBuilder(new Account(address, '0'), { fee: BASE_FEE, networkPassphrase: chain.passphrase })
    .addOperation(new Contract(chain.nativeToken).call('balance', nativeToScVal(address, { type: 'address' })))
    .setTimeout(30)
    .build();
  const sim = await chain.simulate(tx, 'balance');
  return BigInt(scValToNative(sim.result.retval));
}

// ---------------------------------------------------------------------------
// keystore backed by the vault
// ---------------------------------------------------------------------------

class BrowserKeystore extends Keystore {
  constructor(vault) {
    const d = vault.data;
    super(`browser:${vault.network}`, d.keystore ?? {});
    this.vault = vault;
    this.walletAddress = d.walletAddress ?? null;
    this.pending = (d.pendingRecovery ?? null)?.map((a) => new Approver(a)) ?? null;
  }

  toJSON() {
    return super.toJSON();
  }

  save() {
    return this.vault.save({
      keystore: this.toJSON(),
      walletAddress: this.walletAddress,
      pendingRecovery: this.pending ? this.pending.map((a) => a.toJSON()) : null,
    });
  }

  operatorKeypair() {
    if (this.walletAddress) return walletSigner(this.walletAddress);
    return super.operatorKeypair();
  }

  get operatorAddress() {
    return this.walletAddress ?? (this.operator ? Keypair.fromSecret(this.operator).publicKey() : null);
  }

  hasPendingRecovery() {
    return !!this.pending;
  }
  savePendingRecovery(list) {
    this.pending = list;
    this.save();
  }
  takePendingRecovery() {
    const p = this.pending;
    this.pending = null;
    this.save();
    return p;
  }
}

// ---------------------------------------------------------------------------
// session: an unlocked account
// ---------------------------------------------------------------------------

let session = null; // { network, vault, keystore, k }

function contextFor(network, keystore) {
  const record = loadRecord(network);
  const chain = browserChain(network);
  const client = record?.contractId ? new GryptClient({ contractId: record.contractId, chain }) : null;
  return { network, chain, keystore, deployment: record, client, token: record?.token ?? chain.nativeToken };
}

export const unlocked = (network) => session?.network === network;

export async function unlock(network, password) {
  const vault = await Vault.unlock(network, password);
  const keystore = new BrowserKeystore(vault);
  session = { network, vault, keystore, k: contextFor(network, keystore) };
  return info(network);
}

export function lock() {
  session = null;
}

function need(network) {
  if (!unlocked(network)) throw new Error('account is locked: enter your password');
  return session;
}

/** Public facts about the stored account (no secrets). */
export function info(network) {
  const rec = loadRecord(network);
  const s = unlocked(network) ? session : null;
  return {
    network,
    stored: hasVault(network),
    unlocked: !!s,
    contractId: rec?.contractId ?? null,
    createdAt: rec?.createdAt ?? null,
    backedUpAt: rec?.backedUpAt ?? null,
    feePayer: rec?.feePayer ?? null,
    operator: s?.keystore.operatorAddress ?? rec?.operator ?? null,
  };
}

/** Dashboard read model for the unlocked account (same shape as /api/overview). */
export async function overview(network) {
  const { k } = need(network);
  const o = await readOverview(k, { readOnly: false });
  return { ...o, browser: info(network), local: { ...o.local, keystore: undefined } };
}

export async function history(network) {
  const { k } = need(network);
  return readHistory(k, { readOnly: false });
}

/** Runs a dashboard action, signing in the browser. */
export async function action(network, name, body) {
  const { k, keystore } = need(network);
  const fn = actions[name];
  if (!fn) throw new Error(`unknown action ${name}`);
  if (!k.client && name !== 'agent.create') throw new Error('no account deployed yet');
  const out = await fn(k, body);
  if (out.hash) {
    const rec = loadRecord(network) ?? {};
    rec.transactions = [...(rec.transactions ?? []), { label: out.label, hash: out.hash, at: new Date().toISOString() }].slice(-50);
    saveRecord(network, rec);
    k.deployment = rec;
  }
  await keystore.vault.writing;
  const { events: _e, returnValue: _r, ...slim } = out;
  return slim;
}

/** Secret of an agent key held in the vault (for connecting the agent program). */
export function agentSecret(network, address) {
  const { keystore } = need(network);
  const a = keystore.agents.find((x) => Keypair.fromSecret(x.secret).publicKey() === address);
  return a ? { label: a.label, secret: a.secret } : null;
}

// ---------------------------------------------------------------------------
// test shop: watch an agent pay over x402 (testnet)
// ---------------------------------------------------------------------------

/** The test shop's catalog: its address (payTo), asset and items. */
export async function shopCatalog(network) {
  const r = await fetch(`${origin()}/api/shop?network=${network}`);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error ?? `test shop answered ${r.status}`);
  return body;
}

/**
 * Has the agent buy `item` from the test shop, signing with its own key.
 * Returns {paid: true, ...} or {paid: false, reason} when the policy refuses.
 */
export async function tryPayment(network, address, item) {
  const { k } = need(network);
  const a = agentSecret(network, address);
  if (!a) throw new Error('this agent key is not held in this browser');
  const payer = new GryptPayer({ client: k.client, agent: Keypair.fromSecret(a.secret), prefer: ['x402'] });
  const url = `${origin()}/api/shop?network=${network}&item=${encodeURIComponent(item)}&city=Lisbon`;
  try {
    const { data, payment } = await payer.fetch(url);
    const hash = payment?.merchantReceipt?.transaction ?? data?.paid?.hash ?? null;
    const label = `${a.label} paid ${fmtAmount(payment.amount)} XLM to the test shop (x402)`;
    if (hash) {
      const rec = loadRecord(network) ?? {};
      rec.transactions = [...(rec.transactions ?? []), { label, hash, at: new Date().toISOString() }].slice(-50);
      saveRecord(network, rec);
      k.deployment = rec;
    }
    return { paid: true, label, hash, amount: fmtAmount(payment.amount), data, remaining: payment.decision };
  } catch (e) {
    if (e instanceof PaymentDenied) return { paid: false, code: e.code, reason: e.message };
    throw e;
  }
}

/** Plain keystore + deployment record, for moving the account to the CLI. */
export function exportCliFiles(network) {
  const { keystore } = need(network);
  const rec = loadRecord(network);
  return {
    keystore: keystore.toJSON(),
    deployment: rec && {
      network,
      contractId: rec.contractId,
      wasmHash: rec.wasmHash,
      token: rec.token,
      tokenSymbol: 'XLM',
      operator: keystore.operatorAddress,
      deployTx: rec.deployTx,
      startLedger: rec.startLedger,
      deployedAt: rec.createdAt,
      transactions: rec.transactions ?? [],
    },
  };
}

export function markBackedUp(network) {
  const rec = loadRecord(network);
  if (rec) saveRecord(network, { ...rec, backedUpAt: new Date().toISOString() });
}

// ---------------------------------------------------------------------------
// create an account
// ---------------------------------------------------------------------------

/**
 * Creates keys, deploys a Grypt account and funds it, reporting each step.
 *
 * @param {object} o
 * @param {'testnet'|'mainnet'} o.network
 * @param {string} o.password - encrypts the vault
 * @param {string|number} o.fund - XLM to move into the account
 * @param {string} [o.recoveryDelay] - guardian recovery timelock, e.g. '1d'
 * @param {string} [o.walletAddress] - mainnet: Freighter address paying fees
 * @param {(step: string, status: 'run'|'done'|'skip', detail?: string) => void} [o.onStep]
 */
export async function createAccount({ network, password, fund, recoveryDelay = '1d', walletAddress = null, onStep = () => {} }) {
  if (hasVault(network)) throw new Error(`this browser already holds a ${network} account: forget it first (after saving a backup)`);
  const chain = browserChain(network);
  const net = NETWORKS[network];
  if (!net.friendbot && !walletAddress) throw new Error(`${network} needs a wallet to pay fees`);

  onStep('protocol', 'run');
  const p = await chain.assertProtocol();
  onStep('protocol', 'done', `protocol ${p.protocolVersion}`);

  // 1. keys, encrypted before anything touches the network
  onStep('keys', 'run');
  const data = { keystore: {}, walletAddress, pendingRecovery: null };
  const vault = await Vault.create(network, password, data);
  const ks = new BrowserKeystore(vault);
  if (!walletAddress) ks.operator = Keypair.random().secret();
  const levels = [44, 65, 87];
  for (let i = 1; i <= 3; i++) ks.approvers.push(Approver.generate({ label: `approver-${i}`, level: levels[i - 1], ed: i <= 2 }));
  for (let i = 1; i <= 2; i++) ks.guardians.push(Guardian.generate(`guardian-${i}`));
  await ks.save();
  const operator = ks.operatorKeypair();
  saveRecord(network, { network, feePayer: walletAddress ? 'freighter' : 'key', operator: operator.publicKey(), createdAt: new Date().toISOString(), transactions: [] });
  onStep('keys', 'done', '3 approvers (ML-DSA-44/65/87, two hybrid), 2 guardians');

  // 2. fee payer
  onStep('operator', 'run');
  if (net.friendbot) {
    await chain.fund(operator.publicKey());
    onStep('operator', 'done', `${short(operator.publicKey())} funded by friendbot`);
  } else {
    if (!(await chain.accountExists(operator.publicKey()))) throw new Error(`wallet ${operator.publicKey()} has no ${network} account yet: fund it first`);
    onStep('operator', 'done', `wallet ${short(operator.publicKey())}`);
  }

  // 3. contract code: shared by every Grypt account, uploaded once per network
  onStep('code', 'run');
  if (await chain.codeExists(WASM_HASH)) onStep('code', 'skip', 'already on-chain, reused');
  else {
    const wasm = new Uint8Array(await (await fetch(`${origin()}/assets/grypt_account.wasm`)).arrayBuffer());
    const up = await GryptClient.upload(chain, operator, Buffer.from(wasm));
    if (up.wasmHash.toString('hex') !== WASM_HASH) throw new Error('uploaded code hash mismatch');
    onStep('code', 'done', `uploaded (tx ${short(up.hash)})`);
  }

  // 4. deploy
  onStep('deploy', 'run');
  const dep = await GryptClient.deploy(chain, {
    operator,
    approvers: ks.approvers,
    policy: { admin_mode: SIG_MODE.PqOnly, admin_threshold: 2, delegate_threshold: 2, spend_mode: SIG_MODE.Either, spend_threshold: 1 },
    wasmHash: Buffer.from(WASM_HASH, 'hex'),
    recovery: { guardians: ks.guardians, threshold: 2, delaySecs: parseDuration(recoveryDelay) },
  });
  await ks.save(); // approver ids
  const record = {
    ...loadRecord(network),
    contractId: dep.contractId,
    wasmHash: WASM_HASH,
    token: chain.nativeToken,
    deployTx: dep.hash,
    startLedger: dep.ledger,
    transactions: [{ label: 'deploy Grypt account', hash: dep.hash, at: new Date().toISOString() }],
  };
  saveRecord(network, record);
  onStep('deploy', 'done', short(dep.contractId));

  // 5. fund
  if (Number(fund) > 0) {
    onStep('fund', 'run');
    const res = await transferIn(chain, operator, dep.contractId, toUnits(String(fund)));
    record.transactions.push({ label: `fund account ${fund} XLM`, hash: res.hash, at: new Date().toISOString() });
    saveRecord(network, record);
    onStep('fund', 'done', `${fund} XLM`);
  } else onStep('fund', 'skip', 'no XLM moved in');

  session = { network, vault, keystore: ks, k: contextFor(network, ks) };
  return info(network);
}

/** Moves more XLM from the fee payer into the account. */
export async function fundAccount(network, amount) {
  return action(network, 'fund', { amount: String(amount) });
}

const short = (a) => (a && a.length > 14 ? `${a.slice(0, 5)}…${a.slice(-4)}` : a ?? '');
