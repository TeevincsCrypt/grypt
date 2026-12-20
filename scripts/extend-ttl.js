#!/usr/bin/env node
// Extends the on-chain lifetime (TTL) of a Grypt account: the shared WASM
// code entry, the contract instance (which holds instance storage), and every
// persistent record (approvers, delegations, usage counters, recovery config,
// receipts, sessions). Permissionless: any funded account can pay the rent.
//
//   node scripts/extend-ttl.js [--days 100] [--network testnet] [--dry-run]
//
// Rent is charged on the extension delta and a transaction fee is a uint32,
// so large extensions of the 65 KB code entry are applied in steps.

import '../sdk/env.js';
import {
  Address,
  Contract,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { loadContext, fmtAmount } from '../sdk/index.js';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const DAYS = Number(opt('days', '100'));
const DRY = argv.includes('--dry-run');
const LEDGERS_PER_DAY = 17_280;
const MAX_FEE = 4_000_000_000; // stay under the uint32 fee ceiling
const STEP_DAYS = 30;

const k = loadContext({ network: opt('network', process.env.GRYPT_NETWORK ?? 'testnet') });
const server = k.chain.server;
const source = k.keystore.operatorKeypair();
const contract = new Address(k.client.contractId).toScAddress();

// ---- keys ----------------------------------------------------------------

const sym = (s) => xdr.ScVal.scvSymbol(s);
const addr = (a) => nativeToScVal(a, { type: 'address' });
const dataKey = (variant, ...args) => xdr.ScVal.scvVec([sym(variant), ...args]);
// The XDR layer exposes enum members as either factory methods or values.
const D = xdr.ContractDataDurability;
const PERSISTENT = typeof D.persistent === 'function' ? D.persistent() : D.persistent;
const persistent = (key) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability: PERSISTENT }));
const u32 = (n) => nativeToScVal(Number(n), { type: 'u32' });
const u64 = (n) => nativeToScVal(BigInt(n), { type: 'u64' });

async function collectKeys() {
  const keys = [
    { name: 'wasm code', key: xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(k.deployment.wasmHash, 'hex') })) },
    { name: 'contract instance', key: persistent(xdr.ScVal.scvLedgerKeyContractInstance()) },
  ];
  const add = (name, key) => keys.push({ name, key: persistent(key) });

  const [approvers, agents, receipts] = await Promise.all([
    k.client.read('get_approvers'),
    k.client.read('list_agents'),
    k.client.read('receipt_count'),
  ]);
  for (const a of approvers) add(`approver #${a.id}`, dataKey('Approver', u32(a.id)));
  add('recovery config', dataKey('Recovery'));
  add('pending recovery', dataKey('PendingRecovery'));
  add('agent list', dataKey('Agents'));

  const tokens = new Set([k.token]);
  for (const agent of agents) {
    add(`delegation ${agent.slice(0, 5)}`, dataKey('Agent', addr(agent)));
    add(`tx usage ${agent.slice(0, 5)}`, dataKey('AgentTxUsage', addr(agent)));
    const report = await k.client.read('agent_report', { agent });
    for (const rule of report?.delegation.policy.assets ?? []) {
      tokens.add(rule.token);
      add(`asset usage ${agent.slice(0, 5)}`, dataKey('AgentAssetUsage', addr(agent), addr(rule.token)));
    }
  }
  for (const t of tokens) {
    add(`account limit ${t.slice(0, 5)}`, dataKey('AccountLimit', addr(t)));
    add(`account usage ${t.slice(0, 5)}`, dataKey('AccountUsage', addr(t)));
  }
  for (let id = 1n; id <= BigInt(receipts); id++) add(`receipt #${id}`, dataKey('Receipt', u64(id)));
  // Sessions are numbered from 1; probe until a gap.
  for (let id = 1n; ; id++) {
    const s = await k.client.read('get_session', { id });
    if (!s) break;
    add(`session #${id}`, dataKey('Session', u64(id)));
  }
  return keys;
}

// ---- extension -------------------------------------------------------------

async function liveEntries(keys) {
  const out = [];
  for (let i = 0; i < keys.length; i += 100) {
    const batch = keys.slice(i, i + 100);
    const res = await server.getLedgerEntries(...batch.map((b) => b.key));
    const byKey = new Map(res.entries.map((e) => [e.key.toXDR('base64'), e.liveUntilLedgerSeq]));
    for (const b of batch) {
      const until = byKey.get(b.key.toXDR('base64'));
      if (until !== undefined) out.push({ ...b, until });
    }
  }
  return out;
}

async function extend(entries, extendTo, label) {
  const account = await server.getAccount(source.publicKey());
  const data = new SorobanDataBuilder().setReadOnly(entries.map((e) => e.key)).build();
  const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: k.chain.passphrase })
    .addOperation(Operation.extendFootprintTtl({ extendTo }))
    .setSorobanData(data)
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  const fee = Number(prepared.fee);
  if (fee > MAX_FEE) throw new Error(`fee ${fee} exceeds ceiling; reduce the step`);
  console.log(`  ${label}: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} → +${(extendTo / LEDGERS_PER_DAY).toFixed(1)}d, fee ${fmtAmount(fee)} XLM`);
  if (DRY) return null;
  prepared.sign(source);
  const res = await k.chain.send(prepared, `extend ${label}`);
  console.log(`    tx ${res.explorer}`);
  return res;
}

async function balance(address) {
  const tx = new TransactionBuilder(await server.getAccount(source.publicKey()), { fee: '100', networkPassphrase: k.chain.passphrase })
    .addOperation(new Contract(k.chain.nativeToken).call('balance', addr(address)))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  return scValToNative(sim.result.retval);
}

const keys = await collectKeys();
let live = await liveEntries(keys);
const latest = (await server.getLatestLedger()).sequence;
const target = latest + DAYS * LEDGERS_PER_DAY;
console.log(`account ${k.client.contractId}: ${live.length} live entries (of ${keys.length} candidate keys)`);
console.log(`operator balance ${fmtAmount(await balance(source.publicKey()))} XLM; target ledger ${target} (≈${DAYS} days)`);

const hashes = [];
// The code entry is large: step it up so each tx stays under the fee ceiling.
const code = live.find((e) => e.name === 'wasm code');
if (code) {
  let until = code.until;
  while (until < target) {
    const next = Math.min(target, until + STEP_DAYS * LEDGERS_PER_DAY);
    const res = await extend([code], next - latest, `wasm code (to ≈${((next - latest) / LEDGERS_PER_DAY).toFixed(0)}d)`);
    if (res) hashes.push(res.hash);
    until = next;
    if (DRY) break;
  }
}
// Everything else in one or a few transactions (small entries).
const rest = live.filter((e) => e.name !== 'wasm code' && e.until < target);
for (let i = 0; i < rest.length; i += 40) {
  const res = await extend(rest.slice(i, i + 40), target - latest, `account data ${i / 40 + 1}`);
  if (res) hashes.push(res.hash);
}

if (!DRY) {
  live = await liveEntries(keys);
  const now = (await server.getLatestLedger()).sequence;
  const min = Math.min(...live.map((e) => e.until));
  console.log(`\nall ${live.length} entries live until ≥ ledger ${min} (≈${((min - now) / LEDGERS_PER_DAY).toFixed(1)} days, ~${new Date(Date.now() + (min - now) * 5000).toISOString().slice(0, 10)})`);
  console.log(`operator balance ${fmtAmount(await balance(source.publicKey()))} XLM`);
}
