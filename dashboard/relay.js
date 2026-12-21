// Pass-through used by the browser build: forwards Soroban JSON-RPC calls and
// testnet friendbot requests, so a page served from this site can reach the
// network without depending on each RPC provider's CORS policy. Requests are
// already signed in the browser; the relay never sees a key and only forwards
// a fixed list of public RPC methods.

import { NETWORKS, NETWORK_NAMES, rpcUrlFor } from '../sdk/index.js';

export const RPC_METHODS = new Set([
  'getHealth',
  'getNetwork',
  'getVersionInfo',
  'getLatestLedger',
  'getFeeStats',
  'getLedgerEntries',
  'getEvents',
  'getTransaction',
  'simulateTransaction',
  'sendTransaction',
]);

const MAX_BODY = 512 * 1024; // a WASM upload is ~90 KB of base64

export class RelayError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function networkName(n) {
  if (!NETWORK_NAMES.includes(n)) throw new RelayError(400, `unknown network "${n}"`);
  return n;
}

/** Forwards one JSON-RPC request (no batches). Returns {status, text}. */
export async function relayRpc(network, raw) {
  const n = networkName(network);
  if (raw.length > MAX_BODY) throw new RelayError(413, 'request too large');
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    throw new RelayError(400, 'invalid JSON');
  }
  if (Array.isArray(msg) || !RPC_METHODS.has(msg?.method)) throw new RelayError(400, `method not allowed: ${msg?.method}`);
  const res = await fetch(rpcUrlFor(n), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? 1, method: msg.method, params: msg.params }),
  });
  return { status: res.status, text: await res.text() };
}

/** Funds a testnet account through friendbot. Returns {status, text}. */
export async function relayFriendbot(network, addr) {
  const n = networkName(network);
  const fb = NETWORKS[n].friendbot;
  if (!fb) throw new RelayError(400, `no friendbot on ${n}`);
  if (!/^G[A-Z2-7]{55}$/.test(addr ?? '')) throw new RelayError(400, 'addr must be a G… address');
  const res = await fetch(`${fb}?addr=${encodeURIComponent(addr)}`);
  return { status: res.status, text: await res.text() };
}
