#!/usr/bin/env node
// Grypt control plane: a local web dashboard over the SDK.
//
//   npm run dashboard            # http://127.0.0.1:4020/app/?token=…
//
// Approver ML-DSA/Ed25519 keys never leave this machine: the server signs
// with the local keystore and only the signed transaction goes to the RPC.
// It binds to loopback and every API call must carry the per-launch token
// printed at startup (blocks cross-site requests from other pages).

import '../sdk/env.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadContext, NETWORK_NAMES, recordTx, GryptError, jsonBig } from '../sdk/index.js';
import { actions } from './actions.js';
import { relayRpc, relayFriendbot, RelayError } from './relay.js';
import { shopRequest, ShopError } from './shop.js';
import { overview as readOverview, history as readHistory, networks as readNetworks } from './readmodel.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const port = Number(process.env.DASHBOARD_PORT ?? 4020);
const host = process.env.DASHBOARD_HOST ?? '127.0.0.1';
const token = process.env.DASHBOARD_TOKEN ?? crypto.randomBytes(16).toString('hex');
const defaultNetwork = process.env.GRYPT_NETWORK ?? 'testnet';
// Read-only mode: no keystore access, no actions, no token (public view).
const readOnly = /^(1|true|yes)$/i.test(process.env.DASHBOARD_READONLY ?? '');

// The UI can switch networks; each network has its own deployment record
// (deployments/<network>.json) and keystore (.grypt/[<network>/]keystore.json).
const ctx = (network) => loadContext({ network, requireAccount: false });
const networkOf = (url) => {
  const n = url.searchParams.get('network') || defaultNetwork;
  if (!NETWORK_NAMES.includes(n)) throw new Error(`unknown network "${n}"`);
  return n;
};

const json = (v) => JSON.stringify(v, jsonBig);

// ---------------------------------------------------------------------------
// read models
// ---------------------------------------------------------------------------

const historyCache = new Map(); // network -> {at, data}
async function history(network) {
  const hit = historyCache.get(network);
  if (hit && Date.now() - hit.at < 8000) return hit.data;
  const data = await readHistory(ctx(network), { readOnly });
  historyCache.set(network, { at: Date.now(), data });
  return data;
}


// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon' };

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(type === 'application/json' ? json(body) : body);
}

async function readBody(req) {
  let s = '';
  for await (const chunk of req) {
    s += chunk;
    if (s.length > 512 * 1024) throw new Error('body too large');
  }
  return s ? JSON.parse(s) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === '/api/rpc' || url.pathname === '/api/friendbot') {
      // Relay for accounts whose keys live in the browser (no dashboard token:
      // it carries only public, already-signed requests).
      try {
        const net = url.searchParams.get('network') ?? 'testnet';
        const out =
          url.pathname === '/api/rpc'
            ? req.method === 'POST'
              ? await relayRpc(net, JSON.stringify(await readBody(req)))
              : (() => { throw new RelayError(405, 'POST only'); })()
            : await relayFriendbot(net, url.searchParams.get('addr'));
        return send(res, out.status, out.text, 'application/json; charset=utf-8');
      } catch (e) {
        return send(res, e instanceof RelayError ? e.status : 502, { error: e.message });
      }
    }
    if (url.pathname === '/api/shop') {
      // Test shop (payment-gated by x402, so no dashboard token).
      try {
        if (req.method !== 'GET') throw new ShopError(405, 'GET only');
        const q = url.searchParams;
        const out = await shopRequest({ network: q.get('network') ?? 'testnet', item: q.get('item'), city: q.get('city'), payment: req.headers['x-payment'], resource: url.toString() });
        res.writeHead(out.status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...out.headers });
        return res.end(json(out.body));
      } catch (e) {
        return send(res, e instanceof ShopError ? e.status : 500, { error: e.message });
      }
    }
    if (url.pathname.startsWith('/api/')) {
      if (!readOnly && req.headers['x-grypt-token'] !== token) return send(res, 401, { error: 'missing or invalid dashboard token' });
      if (req.method === 'GET' && url.pathname === '/api/networks') return send(res, 200, await readNetworks({ readOnly, defaultNetwork }));
      const network = networkOf(url);
      if (req.method === 'GET' && url.pathname === '/api/overview') return send(res, 200, await readOverview(ctx(network), { readOnly }));
      if (req.method === 'GET' && url.pathname === '/api/history') return send(res, 200, await history(network));
      const m = /^\/api\/action\/([\w.]+)$/.exec(url.pathname);
      if (req.method === 'POST' && readOnly && m?.[1] !== 'agent.canPay') return send(res, 403, { error: 'read-only dashboard: run `npm run dashboard` locally to sign actions' });
      if (req.method === 'POST' && m && actions[m[1]]) {
        const k = ctx(network);
        const body = await readBody(req);
        if (!k.client && m[1] !== 'agent.create') throw new Error(`no Grypt account on ${network} yet: deploy one with \`grypt -n ${network} init --confirm-mainnet\``);
        const out = await actions[m[1]](k, body);
        if (out.hash) recordTx(out.label, out.hash, network);
        historyCache.delete(network);
        console.log(`[dashboard] ${m[1]} → ${out.label}${out.hash ? ' ' + out.hash : ''}`);
        const { events: _e, returnValue: _r, ...slim } = out;
        return send(res, 200, slim);
      }
      return send(res, 404, { error: 'unknown endpoint' });
    }
    if (url.pathname === '/app') {
      res.writeHead(302, { location: `/app/${url.search}` });
      return res.end();
    }
    let full = path.join(publicDir, path.normalize(decodeURIComponent(url.pathname)).replace(/^[/\\]+/, ''));
    if (!full.startsWith(publicDir)) return send(res, 404, 'not found', 'text/plain');
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) full = path.join(full, 'index.html');
    if (!fs.existsSync(full)) return send(res, 404, 'not found', 'text/plain');
    return send(res, 200, fs.readFileSync(full), MIME[path.extname(full)] ?? 'application/octet-stream');
  } catch (e) {
    const code = e instanceof GryptError ? 422 : 500;
    console.error(`[dashboard] ${url.pathname}: ${e.message}`);
    return send(res, code, { error: e.message, code: e.code ?? null });
  }
});

server.listen(port, host, () => {
  console.log(`[dashboard] Grypt control plane (default network: ${defaultNetwork}; switch in the UI)`);
  console.log(readOnly ? `[dashboard] read-only view on http://${host}:${port}/app/` : `[dashboard] open http://${host}:${port}/app/?token=${token}`);
});
