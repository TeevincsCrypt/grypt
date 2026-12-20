// Read models for the dashboard, shared by the local server (with keystore)
// and the public read-only deployment (no keys at all, e.g. on Vercel).

import fs from 'node:fs';
import { Keypair } from '@stellar/stellar-sdk';
import { fetchEvents, buildTimeline, loadTimelineArchive, mergeTimelines, loadContext, NETWORK_NAMES } from '../sdk/index.js';

const keyOf = (secret) => Keypair.fromSecret(secret).publicKey();

/**
 * Account overview. With `readOnly`, nothing from the local keystore is
 * included and labels come from on-chain data only.
 */
export async function overview(k, { readOnly = false } = {}) {
  if (!k.client) return undeployed(k, { readOnly });
  const [status, balance, limit, usage, velocityUsage] = await Promise.all([
    k.client.status(),
    k.client.balance(k.token),
    k.client.read('get_account_limit', { token: k.token }),
    k.client.read('get_account_usage', { token: k.token }),
    k.client.read('get_velocity_usage'),
  ]);
  const ks = k.keystore;
  const onchainLabels = Object.fromEntries(status.agents.map((r) => [r.delegation.agent, r.delegation.policy.label]));
  return {
    deployed: true,
    readOnly,
    network: k.network,
    explorer: k.chain.net.explorer,
    contractId: k.client.contractId,
    token: k.token,
    balance,
    ...status,
    accountLimit: limit,
    accountUsage: usage,
    velocityUsage,
    labels: readOnly ? onchainLabels : { ...onchainLabels, ...Object.fromEntries(ks.agents.map((a) => [keyOf(a.secret), a.label])) },
    local: readOnly
      ? { approvers: [], guardians: [], agents: [], pendingRecoveryKeys: false }
      : {
          approvers: ks.approvers.map((a) => ({ id: a.id, label: a.label, pq: a.pq?.level ?? null, ed: !!a.ed })),
          guardians: ks.guardians.map((g) => g.label),
          agents: ks.agents.map((a) => ({ label: a.label, address: keyOf(a.secret) })),
          pendingRecoveryKeys: fs.existsSync(ks.file.replace(/keystore\.json$/, 'pending-recovery.json')),
        },
    deployment: {
      wasmHash: k.deployment?.wasmHash,
      deployTx: k.deployment?.deployTx,
      transactions: (k.deployment?.transactions ?? []).slice(-25),
    },
  };
}

/** Labelled audit timeline (newest first), rebuilt from chain events. */
export async function history(k, { readOnly = false } = {}) {
  if (!k.client) return [];
  const events = await fetchEvents(k.client, { startLedger: k.deployment?.startLedger });
  const policyLabels = new Map();
  for (const e of events) {
    if (/agent_?granted/i.test(e.name) && e.data?.agent) policyLabels.set(e.data.agent, e.data.policy?.label);
  }
  const agentLabel = (a) => (readOnly ? undefined : k.keystore.agentLabel(a)) ?? policyLabels.get(a);
  // Public RPC keeps ~7 days of events; older entries come from the archive
  // written by scripts/snapshot-history.js.
  const live = buildTimeline(events, { agentLabel });
  return mergeTimelines(loadTimelineArchive(k.network), live).reverse();
}

async function protocolOf(chain) {
  try {
    return await chain.networkInfo();
  } catch (e) {
    return { network: chain.network, protocolVersion: null, minProtocol: chain.net.minProtocol, rpcUrl: chain.rpcUrl, error: e.message };
  }
}

/**
 * State of a network with no Grypt account yet: whether its protocol can run
 * Grypt (ML-DSA host functions) and, locally, whether keys are ready to deploy.
 */
export async function undeployed(k, { readOnly = false } = {}) {
  const info = await protocolOf(k.chain);
  const ks = k.keystore;
  let operator = null;
  if (!readOnly && ks.operator) {
    const pub = keyOf(ks.operator);
    operator = { address: pub, exists: await k.chain.accountExists(pub) };
  }
  return {
    deployed: false,
    readOnly,
    network: k.network,
    explorer: k.chain.net.explorer,
    protocol: info,
    ready: info.protocolVersion != null && info.protocolVersion >= info.minProtocol,
    local: readOnly ? null : { hasKeys: ks.approvers.length > 0, keystore: ks.file, operator },
  };
}

/** Every network with its deployment status (for the network switcher). */
export async function networks({ readOnly = false, defaultNetwork = 'testnet' } = {}) {
  return Promise.all(
    NETWORK_NAMES.map(async (name) => {
      const k = loadContext({ network: name, requireAccount: false });
      const info = await protocolOf(k.chain);
      return {
        name,
        default: name === defaultNetwork,
        deployed: !!k.client,
        contractId: k.client?.contractId ?? null,
        explorer: k.chain.net.explorer,
        protocolVersion: info.protocolVersion,
        minProtocol: info.minProtocol,
        ready: info.protocolVersion != null && info.protocolVersion >= info.minProtocol,
        error: info.error ?? null,
        ...(readOnly ? {} : { hasKeys: k.keystore.approvers.length > 0 }),
      };
    }),
  );
}
