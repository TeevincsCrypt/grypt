// Audit trail reconstruction from chain events.
//
// Every state change of a Grypt account emits an event, so the full history
// (approvals, delegations, spends, freezes, recoveries) can be rebuilt from
// `getEvents` alone. Events are grouped per transaction and each action is
// labelled with its initiator:
//
//   human  – authorized by approver signatures (`human_authorized` in the tx)
//   agent  – executed by a delegated agent (payment / session events)
//   anyone – permissionless steps (recovery initiation by guardians,
//            finalization, voucher claims by the payee)

import { kindsToNames, KIND_NAMES, SIG_MODE_NAMES, AGENT_STATUS } from './constants.js';

/**
 * Fetches and decodes all events of the account from `startLedger`.
 * (Public RPC nodes retain roughly the last 7 days of events; use an archive
 * RPC / indexer for older history.)
 */
export async function fetchEvents(client, { startLedger, maxPages = 400 } = {}) {
  const server = client.chain.server;
  if (!startLedger) {
    const latest = await server.getLatestLedger();
    startLedger = Math.max(latest.sequence - 120_000, 1);
  }
  const filters = [{ type: 'contract', contractIds: [client.contractId] }];
  const out = [];
  let req = { startLedger, filters, limit: 200 };
  for (let page = 0; page < maxPages; page++) {
    let res;
    try {
      res = await server.getEvents(req);
    } catch (e) {
      // startLedger outside the node's retention window: clamp to the oldest ledger
      const m = /ledger range: (\d+) -/.exec(e?.message ?? '');
      if (m && page === 0) {
        req = { startLedger: Number(m[1]), filters, limit: 200 };
        res = await server.getEvents(req);
      } else throw e;
    }
    for (const e of res.events) {
      let parsed;
      try {
        parsed = client.spec.parseEvent(e.topic, e.value);
      } catch {
        parsed = null;
      }
      if (!parsed) continue;
      out.push({
        id: e.id,
        ledger: e.ledger,
        at: e.ledgerClosedAt,
        txHash: e.txHash,
        name: parsed.name,
        data: parsed.data,
      });
    }
    // RPC scans a bounded ledger range per request and always returns a
    // cursor; keep paging until the cursor reaches the chain tip.
    if (!res.cursor || cursorLedger(res.cursor) >= res.latestLedger) break;
    if (res.events.length === 0 && req.cursor === res.cursor) break;
    req = { filters, cursor: res.cursor, limit: 200 };
  }
  return out;
}

/** Ledger sequence encoded in an RPC event cursor (TOID high 32 bits). */
function cursorLedger(cursor) {
  try {
    return Number(BigInt(String(cursor).split('-')[0]) >> 32n);
  } catch {
    return Infinity;
  }
}

/** Groups events into transactions and labels each with its initiator. */
export function buildTimeline(events, { agentLabel = () => undefined } = {}) {
  const byTx = new Map();
  for (const e of events) {
    if (!byTx.has(e.txHash)) byTx.set(e.txHash, []);
    byTx.get(e.txHash).push(e);
  }
  const timeline = [];
  for (const [txHash, evs] of byTx) {
    const auth = evs.find((e) => snake(e.name) === 'human_authorized');
    for (const e of evs) {
      if (snake(e.name) === 'human_authorized') continue;
      const entry = describe(e, auth, agentLabel);
      timeline.push({ ...entry, txHash, ledger: e.ledger, at: e.at, event: snake(e.name) });
    }
    if (auth && evs.length === 1) {
      timeline.push({ ...describe(auth, auth, agentLabel), txHash, ledger: auth.ledger, at: auth.at, event: 'human_authorized' });
    }
  }
  return timeline.sort((a, b) => a.ledger - b.ledger);
}

const snake = (n) => n.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

const fmtApprovals = (auth) =>
  auth
    ? `approvers ${auth.data.approvers.join(',')} (${SIG_MODE_NAMES[auth.data.mode]}, ${auth.data.pq_verified} ML-DSA / ${auth.data.ed25519_verified} Ed25519 sigs)`
    : '';

export function fmtAmount(v, decimals = 7) {
  const n = BigInt(v);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const base = 10n ** BigInt(decimals);
  const frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${abs / base}${frac ? '.' + frac : ''}`;
}

function describe(e, auth, agentLabel) {
  const d = e.data;
  const human = { initiator: 'human', by: fmtApprovals(auth) };
  const name = (a) => (agentLabel(a) ? `${agentLabel(a)} (${short(a)})` : short(a));
  switch (snake(e.name)) {
    case 'account_initialized':
      return { initiator: 'human', by: 'deployer', summary: `account created with ${d.approvers} approvers` };
    case 'human_authorized':
      return { ...human, summary: `approved ${d.class} operation` };
    case 'approver_added':
      return { ...human, summary: `approver #${d.id} "${d.label}" added (weight ${d.weight}, ${d.has_pq ? 'ML-DSA' : ''}${d.has_pq && d.has_ed25519 ? '+' : ''}${d.has_ed25519 ? 'Ed25519' : ''})` };
    case 'approver_removed':
      return { ...human, summary: `approver #${d.id} removed` };
    case 'policy_updated':
      return { ...(auth ? human : { initiator: 'anyone' }), summary: `signature policy: admin ${d.policy.admin_threshold}@${SIG_MODE_NAMES[d.policy.admin_mode]}, delegate ${d.policy.delegate_threshold}, spend ${d.policy.spend_threshold}@${SIG_MODE_NAMES[d.policy.spend_mode]}` };
    case 'account_limit_set':
      return { ...human, summary: d.limit ? `account limit ${short(d.token)}: ${fmtAmount(d.limit.per_tx)}/tx, ${fmtAmount(d.limit.per_window)}/${d.limit.window_secs}s` : `account limit removed for ${short(d.token)}` };
    case 'velocity_set':
      return { ...human, summary: d.velocity ? `velocity: ${d.velocity.max_txs} payments / ${d.velocity.window_secs}s` : 'velocity limit removed' };
    case 'frozen':
      return { ...human, summary: `ACCOUNT FROZEN: ${d.reason}` };
    case 'unfrozen':
      return { ...(auth ? human : { initiator: 'anyone', by: 'recovery' }), summary: 'account unfrozen' };
    case 'agent_granted':
      return { ...human, summary: `delegated to agent ${name(d.agent)} v${d.version} "${d.policy.label}" [${kindsToNames(d.policy.payment_types).join(',')}] policy ${Buffer.from(d.policy_hash).toString('hex').slice(0, 12)}…` };
    case 'agent_updated':
      return { ...human, summary: `agent ${name(d.agent)} policy updated to v${d.version}` };
    case 'agent_status_changed':
      return { ...(auth ? human : { initiator: 'anyone', by: 'recovery' }), summary: `agent ${name(d.agent)} → ${AGENT_STATUS[d.status]}` };
    case 'payment': {
      const r = d.receipt;
      const who = r.agent ? { initiator: 'agent', by: name(r.agent) } : human;
      return { ...who, summary: `paid ${fmtAmount(r.amount)} to ${short(r.to)} via ${KIND_NAMES[r.kind]} (receipt #${r.id})`, receipt: r };
    }
    case 'session_opened':
      return { initiator: 'agent', by: name(d.agent), summary: `MPP session #${d.session.id} opened: ${fmtAmount(d.session.deposit)} for ${short(d.session.payee)}` };
    case 'session_closed':
      return { initiator: 'anyone', by: short(d.closed_by), summary: `MPP session #${d.session_id} closed (claimed ${fmtAmount(d.claimed)}, released ${fmtAmount(d.released)})` };
    case 'recovery_configured':
      return { ...human, summary: `recovery: ${d.threshold}-of-${d.guardians} ML-DSA guardians, ${d.delay_secs}s timelock` };
    case 'recovery_initiated':
      return { initiator: 'anyone', by: `guardians ${d.guardians.join(',')}`, summary: `RECOVERY INITIATED (nonce ${d.nonce}), executable at ${new Date(Number(d.executable_at) * 1000).toISOString()}` };
    case 'recovery_cancelled':
      return { ...human, summary: `recovery ${d.nonce} cancelled` };
    case 'recovery_finalized':
      return { initiator: 'anyone', summary: `recovery ${d.nonce} finalized: ${d.approvers} new approvers, ${d.agents_revoked} agents revoked` };
    case 'upgraded':
      return { ...human, summary: `contract upgraded to ${Buffer.from(d.wasm_hash).toString('hex').slice(0, 12)}…` };
    default:
      return { initiator: auth ? 'human' : 'anyone', summary: `${e.name} ${JSON.stringify(d, jsonBig)}` };
  }
}

export const short = (a) => (typeof a === 'string' && a.length > 12 ? `${a.slice(0, 5)}…${a.slice(-4)}` : String(a));
/** JSON.stringify replacer: bigint → string, bytes → hex (reads the raw value, before Buffer#toJSON). */
export function jsonBig(key, v) {
  const raw = this && typeof this === 'object' ? this[key] : v;
  if (typeof raw === 'bigint') return raw.toString();
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString('hex');
  return v;
}

// ---------------------------------------------------------------------------
// timeline archive (outlives the RPC event retention window)
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function timelineArchivePath(network = 'testnet') {
  return path.join(ROOT, 'deployments', `${network}-timeline.json`);
}

/** Archived timeline entries (oldest first), or [] if none (or if the archive is for another account). */
export function loadTimelineArchive(network = 'testnet', contractId = null) {
  const p = timelineArchivePath(network);
  if (!fs.existsSync(p)) return [];
  const a = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (contractId && a.contractId && a.contractId !== contractId) return [];
  return a.entries ?? [];
}

/** Merges timelines (oldest first), de-duplicating identical events. */
export function mergeTimelines(...lists) {
  const seen = new Map();
  for (const e of lists.flat()) {
    const key = `${e.txHash}|${e.event}|${e.summary}`;
    if (!seen.has(key)) seen.set(key, JSON.parse(JSON.stringify(e, jsonBig)));
  }
  return [...seen.values()].sort((a, b) => a.ledger - b.ledger);
}
