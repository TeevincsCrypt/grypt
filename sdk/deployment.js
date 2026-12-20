// Deployment records (deployments/<network>.json) and policy builders.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KIND, parseKinds, UNIT } from './constants.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function deploymentPath(network = 'testnet') {
  return process.env.GRYPT_DEPLOYMENT || path.join(ROOT, 'deployments', `${network}.json`);
}

export function loadDeployment(network = 'testnet') {
  const p = deploymentPath(network);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
}

export function saveDeployment(record, network = 'testnet') {
  const p = deploymentPath(network);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const prev = loadDeployment(network) ?? {};
  const next = { ...prev, ...record, updatedAt: new Date().toISOString() };
  fs.writeFileSync(p, JSON.stringify(next, null, 2) + '\n');
  return next;
}

/** Appends a labelled transaction to the deployment record (proof of activity). */
export function recordTx(label, hash, network = 'testnet') {
  const d = loadDeployment(network) ?? {};
  const txs = d.transactions ?? [];
  txs.push({ label, hash, at: new Date().toISOString() });
  return saveDeployment({ transactions: txs }, network);
}

/** Parses a decimal token amount ("1.5") into base units (7 decimals). */
export function toUnits(v, decimals = 7) {
  if (typeof v === 'bigint') return v;
  const s = String(v).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`invalid amount "${v}"`);
  const [i, f = ''] = s.split('.');
  if (f.length > decimals) throw new Error(`too many decimals in "${v}"`);
  return BigInt(i) * 10n ** BigInt(decimals) + BigInt(f.padEnd(decimals, '0') || '0');
}

/** Parses "30m" / "12h" / "7d" / "3600" (seconds) into seconds. */
export function parseDuration(v) {
  const m = /^(\d+)\s*([smhd]?)$/.exec(String(v).trim());
  if (!m) throw new Error(`invalid duration "${v}"`);
  return Number(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
}

/**
 * Builds an `AgentPolicy` value from friendly options.
 *
 * @example
 * agentPolicy({ label: 'research-bot', token, maxPerTx: '2', daily: '10', total: '50',
 *               recipients: [merchant], kinds: 'x402,mpp-charge', expiresIn: '7d' })
 */
export function agentPolicy({
  label,
  token,
  assets,
  maxPerTx,
  daily,
  total,
  recipients = [],
  anyRecipient = false,
  kinds = KIND.ALL,
  validFrom = 0,
  expiresIn = null,
  validUntil = 0,
  maxTxsPerDay = 0,
}) {
  const now = Math.floor(Date.now() / 1000);
  const rules = assets ?? [{ token, maxPerTx, daily, total }];
  return {
    label,
    assets: rules.map((r) => ({
      token: r.token,
      max_per_tx: toUnits(r.maxPerTx),
      daily_cap: toUnits(r.daily),
      total_cap: toUnits(r.total),
    })),
    recipients,
    any_recipient: anyRecipient,
    payment_types: parseKinds(kinds),
    valid_from: BigInt(validFrom),
    valid_until: BigInt(expiresIn ? now + parseDuration(expiresIn) : validUntil),
    max_txs_per_day: Number(maxTxsPerDay),
  };
}

export { UNIT };
