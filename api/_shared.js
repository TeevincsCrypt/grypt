// Shared helpers for the Vercel functions: a public, read-only view of the
// Grypt account in deployments/<network>.json. No keystore is ever loaded
// here and no transaction is ever signed.

import { loadContext, jsonBig, NETWORK_NAMES } from '../sdk/index.js';

export const defaultNetwork = process.env.GRYPT_NETWORK ?? 'testnet';

/** Network from `?network=` (or a POST body), restricted to the known ones. */
export function networkOf(req, body = null) {
  const q = new URL(req.url, 'http://x').searchParams.get('network');
  const n = body?.network || q || defaultNetwork;
  if (!NETWORK_NAMES.includes(n)) {
    const e = new Error(`unknown network "${n}" (use ${NETWORK_NAMES.join(' or ')})`);
    e.code = 'BadNetwork';
    throw e;
  }
  return n;
}

export const ctx = (network = defaultNetwork) => loadContext({ network, requireAccount: false });

export function send(res, status, body, { cache = 15 } = {}) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.setHeader('x-content-type-options', 'nosniff');
  // Cache at the edge to protect the public RPC from bursts.
  if (status === 200 && cache) res.setHeader('cache-control', `public, s-maxage=${cache}, stale-while-revalidate=${cache * 4}`);
  else res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body, jsonBig));
}

export const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    console.error(e);
    send(res, e.code ? 422 : 502, { error: e.message, code: e.code ?? null }, { cache: 0 });
  }
};
