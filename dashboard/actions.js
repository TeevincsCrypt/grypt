// Dashboard actions, shared by the local server (signing with the keystore on
// disk) and the browser build (signing with the encrypted vault in the
// browser). Each takes a context `k` ({network, chain, keystore, client,
// token}) and a request body, and returns {label, hash, explorer, ...}.

import {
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
} from '../sdk/index.js';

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

export const actions = {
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

export const short = (a) => (String(a).length > 12 ? `${String(a).slice(0, 5)}…${String(a).slice(-4)}` : a);
