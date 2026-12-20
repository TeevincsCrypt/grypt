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
import {
  loadContext,
  NETWORK_NAMES,
  recordTx,
  agentPolicy,
  toUnits,
  parseDuration,
  parseKinds,
  signingFor,
  resolveAgent,
  transferIn,
  initiateRecovery,
  finalizeRecovery,
  GryptError,
  jsonBig,
} from '../sdk/index.js';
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
// actions (each returns {label, hash, explorer, ...})
// ---------------------------------------------------------------------------

function policyFrom(k, b) {
  return agentPolicy({
    label: b.label || 'agent',
    token: b.token || k.token,
    maxPerTx: b.maxPerTx,
    daily: b.daily,
    total: b.total,
    recipients: (b.recipients ?? []).map((s) => s.trim()).filter(Boolean),
    anyRecipient: !!b.anyRecipient,
    kinds: b.kinds?.length ? b.kinds.join(',') : 'all',
    expiresIn: b.expires || null,
    maxTxsPerDay: b.maxTxs || 0,
  });
}

const sign = (k, b, fallbackAll = true) => signingFor(k, { approvers: b.signers, sign: b.sign ?? 'both' }, fallbackAll);

const actions = {
  async 'agent.create'(k, b) {
    if (!/^[\w.-]{1,32}$/.test(b.label ?? '')) throw new Error('label: 1-32 letters, digits, ._-');
    const kp = k.keystore.addAgent(b.label);
    k.keystore.save();
    if (k.chain.net.friendbot) await k.chain.fund(kp.publicKey()).catch(() => {});
    else if (Number(b.fund) > 0 && !(await k.chain.accountExists(kp.publicKey()))) {
      // No friendbot: the operator creates the agent's account (agents pay their own fees).
      const res = await k.chain.createAccount(k.keystore.operatorKeypair(), kp.publicKey(), String(b.fund));
      return { ...res, label: `created agent ${b.label} with ${b.fund} XLM`, address: kp.publicKey() };
    }
    return { label: `created agent key ${b.label}`, address: kp.publicKey() };
  },
  async 'agent.grant'(k, b) {
    const addr = resolveAgent(k, b.agent);
    const res = await k.client.grantAgent(addr, policyFrom(k, b), sign(k, b));
    return { ...res, label: `granted ${b.label || b.agent} (v${res.result.version})` };
  },
  async 'agent.update'(k, b) {
    const addr = resolveAgent(k, b.agent);
    const res = await k.client.updateAgent(addr, policyFrom(k, b), sign(k, b));
    return { ...res, label: `updated ${b.label || b.agent} → v${res.result.version}` };
  },
  async 'agent.revoke'(k, b) {
    return { ...(await k.client.revokeAgent(resolveAgent(k, b.agent), sign(k, b, false))), label: `revoked ${short(b.agent)}` };
  },
  async 'agent.pause'(k, b) {
    return { ...(await k.client.pauseAgent(resolveAgent(k, b.agent), sign(k, b, false))), label: `paused ${short(b.agent)}` };
  },
  async 'agent.resume'(k, b) {
    return { ...(await k.client.resumeAgent(resolveAgent(k, b.agent), sign(k, b))), label: `resumed ${short(b.agent)}` };
  },
  async 'agent.canPay'(k, b) {
    const d = await k.client.canPay(resolveAgent(k, b.agent), { token: k.token, to: b.to, amount: toUnits(b.amount), kind: parseKinds(b.kind) });
    return { decision: d, explanation: d.allowed ? 'allowed' : new GryptError(d.code).message };
  },
  async freeze(k, b) {
    return { ...(await k.client.freeze(b.reason || 'frozen from dashboard', sign(k, b, false))), label: 'account frozen' };
  },
  async unfreeze(k, b) {
    return { ...(await k.client.unfreeze(sign(k, b))), label: 'account unfrozen' };
  },
  async 'limit.set'(k, b) {
    const limit = b.clear ? null : { per_tx: toUnits(b.perTx), per_window: toUnits(b.perWindow), window_secs: BigInt(parseDuration(b.window || '1d')) };
    return { ...(await k.client.setAccountLimit(k.token, limit, sign(k, b))), label: b.clear ? 'account limit cleared' : `account limit ${b.perTx}/tx, ${b.perWindow}/${b.window || '1d'}` };
  },
  async 'velocity.set'(k, b) {
    const v = b.clear ? null : { max_txs: Number(b.maxTxs), window_secs: BigInt(parseDuration(b.window || '1h')) };
    return { ...(await k.client.setVelocity(v, sign(k, b))), label: b.clear ? 'velocity cleared' : `velocity ${b.maxTxs}/${b.window || '1h'}` };
  },
  async fund(k, b) {
    return { ...(await transferIn(k.chain, k.keystore.operatorKeypair(), k.client.contractId, toUnits(b.amount))), label: `funded ${b.amount} XLM` };
  },
  async 'recovery.initiate'(k, b) {
    const res = await initiateRecovery(k, { count: b.count || 2, level: b.level || 65, keepAgents: !!b.keepAgents, guardians: b.guardians });
    return { ...res, label: `recovery initiated by guardians ${res.guardians.join(',')}`, initiator: 'guardians' };
  },
  async 'recovery.cancel'(k, b) {
    return { ...(await k.client.cancelRecovery(sign(k, b, false))), label: 'recovery cancelled' };
  },
  async 'recovery.finalize'(k) {
    return { ...(await finalizeRecovery(k)), label: 'recovery finalized', initiator: 'anyone' };
  },
};

const short = (a) => (String(a).length > 12 ? `${String(a).slice(0, 5)}…${String(a).slice(-4)}` : a);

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
    if (s.length > 64 * 1024) throw new Error('body too large');
  }
  return s ? JSON.parse(s) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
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
