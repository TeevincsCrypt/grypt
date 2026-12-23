// Grypt test shop: a tiny paid API on testnet so anyone can watch their agent
// pay, without running a merchant. It sells over x402 ("exact" scheme) and is
// its own facilitator: it re-sources the agent's signed payment, checks by
// simulation that the price reaches the shop, and submits it.
//
//   GET /api/shop?network=testnet                  catalog (free)
//   GET /api/shop?network=testnet&item=forecast    0.25 XLM, x402
//   GET /api/shop?network=testnet&item=dataset     5 XLM, x402 (above most caps)
//
// The shop's key comes from SHOP_SECRET (or MERCHANT_SECRET); locally it falls
// back to .grypt/merchant.json, the demo merchant's keystore.

import fs from 'node:fs';
import path from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { Chain, PaymentGate, toUnits, fmtAmount } from '../sdk/index.js';

export class ShopError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const SHOP_ITEMS = {
  forecast: { price: toUnits('0.25'), title: 'Weather forecast', description: '7-day forecast for a city' },
  dataset: { price: toUnits('5'), title: 'Bulk dataset', description: '10 years of hourly weather history' },
};

/** Deterministic synthetic forecast (demo data; no upstream weather API). */
export function forecast(city) {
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

function shopKeypair() {
  const secret = process.env.SHOP_SECRET || process.env.MERCHANT_SECRET;
  if (secret) return Keypair.fromSecret(secret.trim());
  const file = path.join(process.env.GRYPT_HOME ?? '.grypt', 'merchant.json');
  if (fs.existsSync(file)) return Keypair.fromSecret(JSON.parse(fs.readFileSync(file, 'utf8')).secret);
  return null;
}

let gate = null;
function shopGate() {
  if (!gate) {
    const payee = shopKeypair();
    if (!payee) throw new ShopError(503, 'the test shop is not configured on this server (set SHOP_SECRET)');
    const chain = new Chain('testnet');
    gate = new PaymentGate({ chain, payee, token: chain.nativeToken, realm: 'grypt-test-shop' });
  }
  return gate;
}

const catalog = (g) => ({
  shop: 'Grypt test shop',
  network: 'testnet',
  payTo: g.address,
  asset: g.token,
  protocol: 'x402',
  items: Object.entries(SHOP_ITEMS).map(([id, it]) => ({ id, title: it.title, description: it.description, price: fmtAmount(it.price) })),
});

/**
 * Handles one shop request. `payment` is the X-PAYMENT header, if any.
 * Returns {status, headers, body}.
 */
export async function shopRequest({ network = 'testnet', item, city, payment, resource }) {
  if (network !== 'testnet') throw new ShopError(404, 'the test shop runs on testnet only');
  const g = shopGate();
  if (!item) return { status: 200, headers: {}, body: catalog(g) };
  const it = SHOP_ITEMS[item];
  if (!it) throw new ShopError(404, `no item ${item}`);

  const requirement = g.x402Requirement({ resource, amount: it.price, description: `${it.title}: ${it.description}` });
  if (!payment) {
    const c = g.x402Challenge(requirement);
    return { status: c.status, headers: c.headers, body: c.body };
  }
  let settled;
  try {
    settled = await g.x402Settle(payment, requirement);
  } catch (e) {
    // Two settlements at once can race for the shop account's sequence number.
    if (!/txBadSeq/i.test(e.message)) throw new ShopError(402, `payment not accepted: ${e.message}`);
    settled = await g.x402Settle(payment, requirement).catch((e2) => {
      throw new ShopError(402, `payment not accepted: ${e2.message}`);
    });
  }
  if (g.ledger.length > 100) g.ledger.splice(0, g.ledger.length - 100);
  const body =
    item === 'forecast'
      ? forecast(String(city || 'Lisbon').slice(0, 40))
      : { rows: 87600, note: 'demo dataset', sample: forecast('Reykjavik').days.slice(0, 2) };
  return { status: 200, headers: { 'X-PAYMENT-RESPONSE': settled.responseHeader }, body: { ...body, paid: { hash: settled.hash, amount: fmtAmount(settled.amount) } } };
}
