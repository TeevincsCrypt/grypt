// Soroban JSON-RPC relay for the in-browser accounts (see dashboard/relay.js).
import { relayRpc, RelayError } from '../dashboard/relay.js';

async function readRaw(req) {
  if (typeof req.body === 'string') return req.body;
  if (req.body && typeof req.body === 'object') return JSON.stringify(req.body);
  let s = '';
  for await (const chunk of req) s += chunk;
  return s;
}

export default async function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  try {
    if (req.method !== 'POST') throw new RelayError(405, 'POST only');
    const network = new URL(req.url, 'http://x').searchParams.get('network') ?? 'testnet';
    const out = await relayRpc(network, await readRaw(req));
    res.statusCode = out.status;
    res.setHeader('content-type', 'application/json');
    res.end(out.text);
  } catch (e) {
    res.statusCode = e instanceof RelayError ? e.status : 502;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: e.message } }));
  }
}
