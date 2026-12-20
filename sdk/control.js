// Control-plane operations shared by the CLI and the dashboard: signer
// selection, funding, agent resolution and the guardian recovery flow.

import fs from 'node:fs';
import { Contract, StrKey, nativeToScVal } from '@stellar/stellar-sdk';
import { Approver } from './keys.js';
import { SIG_MODE } from './constants.js';

/** Invocation options for approver-signed calls. */
export function signingFor(k, { approvers, sign = 'both' } = {}, fallbackAll = true) {
  const list = Array.isArray(approvers) ? approvers.join(',') : approvers;
  return {
    source: k.keystore.operatorKeypair(),
    approvers: list ? k.keystore.selectApprovers(list) : fallbackAll ? k.keystore.approvers : [k.keystore.approvers[0]],
    use: { pq: sign !== 'ed', ed: sign !== 'pq' },
  };
}

/** Accepts an agent label from the keystore or a G…/C… address. */
export function resolveAgent(k, selector) {
  if (StrKey.isValidEd25519PublicKey(selector) || StrKey.isValidContract(selector)) return selector;
  return k.keystore.agentKeypair(selector).publicKey();
}

/** Moves native XLM from a classic account into `to` (e.g. the Grypt account). */
export async function transferIn(chain, from, to, amount) {
  const op = new Contract(chain.nativeToken).call(
    'transfer',
    nativeToScVal(from.publicKey(), { type: 'address' }),
    nativeToScVal(to, { type: 'address' }),
    nativeToScVal(BigInt(amount), { type: 'i128' }),
  );
  const tx = await chain.build(from.publicKey(), op);
  return chain.prepareAndSend(tx, from, 'fund');
}

/** Re-maps keystore approvers to on-chain ids (by key) and drops stale ones. */
export async function syncApproverIds(k) {
  const onchain = await k.client.read('get_approvers');
  for (const a of k.keystore.approvers) {
    const match = onchain.find(
      (o) =>
        (a.pq && o.pq_key_id && Buffer.from(o.pq_key_id).toString('hex') === a.pq.keyId) ||
        (!a.pq && a.ed && o.ed25519 && Buffer.from(o.ed25519).equals(a.ed.rawPublicKey())),
    );
    a.id = match ? match.id : null;
  }
  k.keystore.approvers = k.keystore.approvers.filter((a) => a.id != null);
  k.keystore.save();
}

const pendingFile = (k) => k.keystore.file.replace(/keystore\.json$/, 'pending-recovery.json');

/**
 * Guardians propose a fresh approver set generated locally. The new keys are
 * kept in `pending-recovery.json` until the recovery is finalized.
 */
export async function initiateRecovery(k, { count = 2, level = 65, keepAgents = false, guardians } = {}) {
  const ks = k.keystore;
  const fresh = Array.from({ length: Number(count) }, (_, i) =>
    Approver.generate({ label: `recovered-${i + 1}`, level: Number(level), ed: true }),
  );
  const n = fresh.length;
  const request = {
    approvers: fresh.map((a) => a.toInput()),
    policy: {
      admin_mode: SIG_MODE.Hybrid,
      admin_threshold: Math.min(2, n),
      delegate_threshold: Math.min(2, n),
      spend_mode: SIG_MODE.Either,
      spend_threshold: 1,
    },
    revoke_agents: !keepAgents,
  };
  const chosen = guardians?.length
    ? guardians.map((l) => {
        const i = ks.guardians.findIndex((g) => g.label === String(l).trim());
        if (i < 0) throw new Error(`unknown guardian ${l}`);
        return i;
      })
    : ks.guardians.map((_, i) => i);
  const res = await k.client.initiateRecovery(
    request,
    chosen.map((i) => ks.guardians[i]),
    { source: ks.operatorKeypair(), indices: chosen },
  );
  fs.writeFileSync(pendingFile(k), JSON.stringify(fresh.map((a) => a.toJSON()), null, 2), { mode: 0o600 });
  return { ...res, guardians: chosen };
}

/** Completes a recovery after its timelock and installs the new approvers. */
export async function finalizeRecovery(k) {
  const ks = k.keystore;
  const res = await k.client.finalizeRecovery({ source: ks.operatorKeypair() });
  const file = pendingFile(k);
  if (fs.existsSync(file)) {
    ks.approvers = JSON.parse(fs.readFileSync(file, 'utf8')).map((a) => new Approver(a));
    fs.unlinkSync(file);
    await syncApproverIds(k);
  }
  return res;
}
