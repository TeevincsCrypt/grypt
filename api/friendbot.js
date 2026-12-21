// Testnet friendbot relay for the in-browser accounts (see dashboard/relay.js).
import { relayFriendbot, RelayError } from '../dashboard/relay.js';

export default async function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  try {
    const u = new URL(req.url, 'http://x').searchParams;
    const out = await relayFriendbot(u.get('network') ?? 'testnet', u.get('addr'));
    res.statusCode = out.status;
    res.setHeader('content-type', 'application/json');
    res.end(out.text);
  } catch (e) {
    res.statusCode = e instanceof RelayError ? e.status : 502;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: e.message }));
  }
}
