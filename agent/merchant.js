#!/usr/bin/env node
// Demo merchant: a paid HTTP API that accepts x402 and MPP (charge + session)
// payments on Stellar. It is its own x402 facilitator (pays settlement fees)
// and redeems MPP session vouchers on-chain.
//
//   npm run merchant            # http://localhost:4021
//
// Paid endpoints
//   GET /api/forecast?city=      x402 exact          0.25 XLM
//   GET /api/research?topic=     MPP charge          1.00 XLM  (LLM-written brief)
//   GET /api/news?topic=&n=      MPP session         0.10 XLM per request
//   GET /api/dataset             x402 exact          5.00 XLM  (exceeds typical agent caps)
// Free endpoints
//   GET  /                       catalog
//   GET  /payments               payments this merchant has accepted
//   POST /mpp/sessions/settle    {account, sessionId} → claim latest voucher + close
//
// Env: MERCHANT_SECRET (else .grypt/merchant.json is created and funded),
//      MERCHANT_PORT (4021), GRYPT_NETWORK (testnet), GROQ_API_KEY (optional).

import '../sdk/env.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { Chain, PaymentGate, loadDeployment, toUnits, fmtAmount } from '../sdk/index.js';
import { groqChat } from './llm.js';

const network = process.env.GRYPT_NETWORK ?? 'testnet';
const port = Number(process.env.MERCHANT_PORT ?? 4021);
const chain = new Chain(network);
const deployment = loadDeployment(network) ?? {};
const token = process.env.MERCHANT_TOKEN ?? deployment.token ?? chain.nativeToken;

const payee = await merchantKeypair();
const gate = new PaymentGate({
  chain,
  payee,
  token,
  realm: `grypt-demo-merchant@${network}`,
  trustedWasmHashes: [process.env.GRYPT_WASM_HASH ?? deployment.wasmHash].filter(Boolean),
});

const PRICES = {
  forecast: toUnits('0.25'),
  research: toUnits('1'),
  news: toUnits('0.1'),
  dataset: toUnits('5'),
};

const catalog = () => ({
  merchant: 'Grypt demo data market',
  network,
  payTo: payee.publicKey(),
  asset: token,
  services: [
    { path: '/api/forecast?city=Lisbon', protocol: 'x402', price: fmtAmount(PRICES.forecast), description: '7-day weather forecast for a city' },
    { path: '/api/research?topic=stellar', protocol: 'mpp-charge', price: fmtAmount(PRICES.research), description: 'analyst brief on a topic (LLM-written)' },
    { path: '/api/news?topic=stellar', protocol: 'mpp-session', price: fmtAmount(PRICES.news), unit: 'request', description: 'streaming headlines, pay per request via session vouchers' },
    { path: '/api/dataset', protocol: 'x402', price: fmtAmount(PRICES.dataset), description: 'bulk historical dataset' },
  ],
});

// ---------------------------------------------------------------------------
// content
// ---------------------------------------------------------------------------

function forecast(city) {
  // Deterministic synthetic forecast (demo data; no upstream weather API).
  let seed = [...city].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) % 1000) / 1000;
  const base = 6 + rnd() * 12;
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(Date.now() + i * 86400e3).toISOString().slice(0, 10);
    const hi = Math.round(base + rnd() * 4);
    return { date: d, high_c: hi, low_c: hi - 4 - Math.round(rnd() * 5), rain_pct: Math.round(rnd() * 100) };
  });
  return { city, source: 'grypt-demo synthetic model', days };
}

async function research(topic) {
  const text = await groqChat(
    [
      { role: 'system', content: 'You are a concise financial-technology analyst. Write a 120-word brief with 3 bullet takeaways.' },
      { role: 'user', content: `Brief on: ${topic}` },
    ],
    { maxTokens: 1200 },
  ).catch(() => null);
  return {
    topic,
    brief:
      text ??
      `Brief on ${topic}: adoption is driven by low fees and fast finality; key risks are liquidity fragmentation and regulatory change; watch stablecoin volume and developer activity. (offline template — set up Groq for LLM-written briefs)`,
    generated_by: text ? 'groq' : 'template',
  };
}

const HEADLINES = [
  'Soroban protocol upgrade lands on testnet',
  'Post-quantum signatures arrive in smart accounts',
  'Agentic payments volume doubles quarter over quarter',
  'Stablecoin settlement times fall below five seconds',
  'Developers adopt x402 for pay-per-call APIs',
  'Wallets add policy-bound spending for AI assistants',
  'Anchors expand fiat on-ramps across new corridors',
  'Machine payments protocol sessions cut per-request fees',
];
let newsCursor = 0;
function news(topic, n) {
  const items = Array.from({ length: n }, () => HEADLINES[newsCursor++ % HEADLINES.length]);
  return { topic, items: items.map((title, i) => ({ id: newsCursor - n + i, title })) };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/plain' : 'application/json',
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'www-authenticate, payment-receipt, x-payment-response, payment-required',
    ...headers,
  });
  res.end(data);
}

async function readBody(req) {
  let s = '';
  for await (const chunk of req) s += chunk;
  return s ? JSON.parse(s) : {};
}

/** x402-protected handler. */
async function x402(req, res, url, amount, description, produce) {
  const resource = `${url.origin}${url.pathname}`;
  const header = req.headers['x-payment'] ?? req.headers['payment-signature'];
  // Requirements are stateless except for the reference nonce; the reference
  // only labels the receipt, the amount/payTo/asset are enforced on settle.
  const requirement = gate.x402Requirement({ resource, amount, description });
  if (!header) {
    const c = gate.x402Challenge(requirement);
    return send(res, 402, c.body, c.headers);
  }
  try {
    const paid = await gate.x402Settle(header, requirement);
    log('x402', paid);
    return send(res, 200, await produce(), { 'X-PAYMENT-RESPONSE': paid.responseHeader });
  } catch (e) {
    const c = gate.x402Challenge(requirement, e.message);
    return send(res, 402, c.body, c.headers);
  }
}

/** MPP-protected handler (charge or session intent). */
async function mpp(req, res, url, intent, amount, description, produce, extra = {}) {
  const auth = req.headers.authorization;
  if (auth && /^Payment\s/i.test(auth)) {
    try {
      const { receipt, receiptHeader } = await gate.mppVerify(auth, { amount, resource: url.pathname });
      log(`mpp-${intent}`, receipt);
      return send(res, 200, await produce(), { 'Payment-Receipt': receiptHeader });
    } catch (e) {
      const { header } = gate.mppChallenge({ intent, amount, description, ...extra });
      return send(res, 402, { error: e.message }, { 'WWW-Authenticate': header });
    }
  }
  const { header } = gate.mppChallenge({ intent, amount, description, ...extra });
  return send(res, 402, { error: 'payment required', intent }, { 'WWW-Authenticate': header });
}

function log(kind, p) {
  const who = p.agent ? `agent ${p.agent.slice(0, 5)}…` : p.payer?.slice(0, 5) + '…';
  const where = p.hash ? `tx ${p.hash}` : p.sessionId !== undefined ? `session #${p.sessionId} voucher Σ${fmtAmount(BigInt(p.cumulative))}` : '';
  console.log(`[merchant] ${new Date().toISOString()} ${kind.padEnd(11)} +${fmtAmount(BigInt(p.amount))} XLM from ${who} ${where}`);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? `localhost:${port}`}`);
  try {
    if (req.method === 'OPTIONS') return send(res, 204, '');
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, catalog());
    if (req.method === 'GET' && url.pathname === '/payments') return send(res, 200, gate.ledger);
    if (req.method === 'GET' && url.pathname === '/api/forecast') {
      const city = url.searchParams.get('city') ?? 'Lisbon';
      return x402(req, res, url, PRICES.forecast, `7-day forecast for ${city}`, () => forecast(city));
    }
    if (req.method === 'GET' && url.pathname === '/api/dataset') {
      return x402(req, res, url, PRICES.dataset, 'bulk historical dataset', () => ({ rows: 100000, note: 'dataset delivered' }));
    }
    if (req.method === 'GET' && url.pathname === '/api/research') {
      const topic = url.searchParams.get('topic') ?? 'stellar';
      return mpp(req, res, url, 'charge', PRICES.research, `analyst brief: ${topic}`, () => research(topic));
    }
    if (req.method === 'GET' && url.pathname === '/api/news') {
      const topic = url.searchParams.get('topic') ?? 'stellar';
      const n = Math.min(Number(url.searchParams.get('n') ?? 2), 5);
      return mpp(req, res, url, 'session', PRICES.news, `headlines: ${topic}`, () => news(topic, n), {
        suggestedDeposit: PRICES.news * 10n,
      });
    }
    if (req.method === 'POST' && url.pathname === '/mpp/sessions/settle') {
      const { account, sessionId } = await readBody(req);
      const out = await gate.settleSession(account, sessionId);
      console.log(`[merchant] settled session #${sessionId}: claimed ${fmtAmount(out.claimed)} XLM ${out.claimTx ?? ''}`);
      return send(res, 200, out);
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[merchant] error', e);
    return send(res, 500, { error: e.message });
  }
});

server.listen(port, () => {
  console.log(`[merchant] Grypt demo merchant on http://localhost:${port} (${network})`);
  console.log(`[merchant] payTo ${payee.publicKey()} · asset ${token}`);
});

async function merchantKeypair() {
  if (process.env.MERCHANT_SECRET) return Keypair.fromSecret(process.env.MERCHANT_SECRET);
  const dir = path.dirname(process.env.GRYPT_KEYSTORE ?? path.resolve('.grypt/keystore.json'));
  const file = path.join(dir, 'merchant.json');
  if (fs.existsSync(file)) return Keypair.fromSecret(JSON.parse(fs.readFileSync(file, 'utf8')).secret);
  const kp = Keypair.random();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ secret: kp.secret() }, null, 2), { mode: 0o600 });
  if (chain.net.friendbot) await chain.fund(kp.publicKey());
  console.log(`[merchant] created and funded merchant account ${kp.publicKey()}`);
  return kp;
}
