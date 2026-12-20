// Policy dry-run (simulation only; nothing is signed or submitted).
import { StrKey } from '@stellar/stellar-sdk';
import { GryptError, parseKinds, toUnits } from '../sdk/index.js';
import { ctx, handle, networkOf, send } from './_shared.js';

async function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  let s = '';
  for await (const chunk of req) {
    s += chunk;
    if (s.length > 8192) throw new Error('body too large');
  }
  return s ? JSON.parse(s) : {};
}

export default handle(async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { cache: 0 });
  const b = await readJson(req);
  if (!StrKey.isValidEd25519PublicKey(b.agent ?? '') && !StrKey.isValidContract(b.agent ?? '')) throw new Error('agent must be a G… or C… address');
  if (!StrKey.isValidEd25519PublicKey(b.to ?? '') && !StrKey.isValidContract(b.to ?? '')) throw new Error('to must be a G… or C… address');
  const k = ctx(networkOf(req, b));
  if (!k.client) throw Object.assign(new Error(`no Grypt account on ${k.network} yet`), { code: 'NotDeployed' });
  const d = await k.client.canPay(b.agent, { token: k.token, to: b.to, amount: toUnits(String(b.amount)), kind: parseKinds(b.kind) });
  send(res, 200, { decision: d, explanation: d.allowed ? 'allowed' : new GryptError(d.code).message }, { cache: 0 });
});
