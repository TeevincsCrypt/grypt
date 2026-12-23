// Grypt test shop on testnet (see dashboard/shop.js): lets visitors watch an
// agent pay over x402 straight from the dashboard.
import { shopRequest, ShopError } from '../dashboard/shop.js';

export default async function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-type', 'application/json');
  try {
    if (req.method !== 'GET') throw new ShopError(405, 'GET only');
    const url = new URL(req.url, `https://${req.headers.host ?? 'grypt.vercel.app'}`);
    const q = url.searchParams;
    const out = await shopRequest({
      network: q.get('network') ?? 'testnet',
      item: q.get('item'),
      city: q.get('city'),
      payment: req.headers['x-payment'],
      resource: url.toString(),
    });
    for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
    res.statusCode = out.status;
    res.end(JSON.stringify(out.body));
  } catch (e) {
    res.statusCode = e instanceof ShopError ? e.status : 500;
    res.end(JSON.stringify({ error: e.message }));
  }
}
