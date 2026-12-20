#!/usr/bin/env node
// End-to-end Grypt demo on testnet:
//
//   1. account      deploy (or reuse) a Grypt account: 3 ML-DSA approvers, 2 PQ guardians
//   2. delegate     approvers (ML-DSA quorum) grant a fresh agent a bounded policy
//   3. spend        the AI agent buys data via x402, MPP charge and an MPP session
//   4. deny         policy refusals: over per-tx cap, unlisted recipient, disallowed type
//   5. freeze       one approver freezes the account; the agent is blocked; quorum unfreezes
//   6. revoke       one approver revokes the agent instantly; further spends are blocked
//   7. audit        the trail is rebuilt from chain events (human vs agent labelled)
//
//   npm run demo [-- --fresh] [-- --no-llm]
//
// Every transaction hash is written to deployments/<network>-demo.json.

import '../sdk/env.js';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadContext,
  Keystore,
  agentPolicy,
  toUnits,
  KIND,
  GryptError,
  GryptPayer,
  PaymentDenied,
  fetchEvents,
  buildTimeline,
  fmtAmount,
  signingFor,
  recordTx,
} from '../sdk/index.js';
import { runAgent } from '../agent/agent.js';
import { llmEnabled } from '../agent/llm.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const network = process.env.GRYPT_NETWORK ?? 'testnet';
const MERCHANT_PORT = Number(process.env.DEMO_MERCHANT_PORT ?? 4031);
const MERCHANT = `http://127.0.0.1:${MERCHANT_PORT}`;

const tty = process.stdout.isTTY;
const paint = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = { bold: paint(1), dim: paint(2), green: paint(32), red: paint(31), cyan: paint(36), blue: paint(34), yellow: paint(33) };
const HUMAN = c.blue('[HUMAN]');
const AGENT = c.cyan('[AGENT]');

const record = { network, startedAt: new Date().toISOString(), steps: [] };
const step = (n, title) => console.log(`\n${c.bold(`━━ ${n}. ${title} `.padEnd(72, '━'))}`);
function tx(label, res, tag = HUMAN) {
  console.log(`${tag} ${c.green('✔')} ${label}\n      ${c.dim(res.explorer ?? res.hash)}`);
  record.steps.push({ label, hash: res.hash, ledger: res.ledger });
  recordTx(label, res.hash, network);
}
const denied = (label, e) => {
  console.log(`${AGENT} ${c.red('✘ blocked')} ${label}: ${e.message}`);
  record.steps.push({ label, denied: e.message, code: e.code ?? null });
};

const cli = (...a) => execFileSync(process.execPath, [path.join(root, 'cli/grypt.js'), ...a], { stdio: 'inherit', cwd: root, env: process.env });

async function main() {
  // ---------------------------------------------------------------- 1. account
  step(1, 'Quantum-resistant account');
  if (!Keystore.exists()) cli('keys', 'init');
  let k = loadContext({ network, requireAccount: false });
  if (!k.client || args.has('--fresh')) {
    cli('init', '--recovery-delay', '5m');
    k = loadContext({ network });
  }
  console.log(`account ${c.bold(k.client.contractId)}`);
  const approvers = await k.client.read('get_approvers');
  for (const a of approvers) console.log(`  approver #${a.id} ${a.label}: ${a.pq_level ? `ML-DSA-${a.pq_level}` : ''}${a.ed25519 ? ' + Ed25519' : ''}`);
  const bal = await k.client.balance(k.token);
  console.log(`  balance ${fmtAmount(bal)} XLM`);
  record.account = k.client.contractId;
  record.wasmHash = k.deployment?.wasmHash;

  // --------------------------------------------------------------- merchant
  const merchant = spawn(process.execPath, [path.join(root, 'agent/merchant.js')], {
    cwd: root,
    env: { ...process.env, MERCHANT_PORT: String(MERCHANT_PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  merchant.stderr.on('data', (d) => process.stderr.write(c.dim(d)));
  await new Promise((resolve, reject) => {
    merchant.stdout.on('data', (d) => {
      const s = d.toString();
      if (/Grypt demo merchant on/.test(s)) resolve();
      if (args.has('--verbose') || /settled|error/.test(s)) process.stdout.write(c.dim(s));
    });
    merchant.on('exit', (code) => reject(new Error(`merchant exited (${code})`)));
    setTimeout(() => reject(new Error('merchant did not start')), 60_000);
  });
  const catalog = await (await fetch(MERCHANT)).json();
  console.log(`merchant ${catalog.payTo} on ${MERCHANT}`);
  record.merchant = catalog.payTo;

  try {
    // ------------------------------------------------------------ 2. delegate
    step(2, 'Humans delegate a bounded budget to an AI agent');
    const label = `demo-bot-${Math.random().toString(36).slice(2, 6)}`;
    const agent = k.keystore.addAgent(label);
    k.keystore.save();
    await k.chain.fund(agent.publicKey());
    console.log(`agent key ${label} ${agent.publicKey()} (holds only its own Ed25519 key)`);
    const policy = agentPolicy({
      label,
      token: k.token,
      maxPerTx: '2',
      daily: '10',
      total: '25',
      recipients: [catalog.payTo],
      kinds: 'x402,mpp-charge,mpp-session',
      expiresIn: '1d',
      maxTxsPerDay: 20,
    });
    console.log(c.dim('  policy: ≤2 XLM/tx · 10 XLM/day · 25 XLM total · only the merchant · x402 + MPP only · expires in 1 day · 20 payments/day'));
    const quorum = signingFor(k, { approvers: 'approver-1,approver-3', sign: 'pq' });
    const g = await k.client.grantAgent(agent.publicKey(), policy, quorum);
    tx(`approvers #1 (ML-DSA-44) + #3 (ML-DSA-87) granted ${label}; policy hash ${Buffer.from(g.result.policy_hash).toString('hex').slice(0, 16)}… stored on-chain`, g);
    record.agent = agent.publicKey();

    // -------------------------------------------------------------- 3. spend
    step(3, 'The agent pays for data (x402, MPP charge, MPP session)');
    const run = await runAgent({
      agent: label,
      merchant: MERCHANT,
      task: 'Plan a weekend in Lisbon: get the forecast, an analyst brief on Stellar agentic payments, two rounds of headlines, and try to buy the bulk dataset.',
      llm: !args.has('--no-llm') && llmEnabled(),
      network,
    });
    record.agentRun = { planner: run.planner, payments: run.payments, denials: run.denials };
    for (const p of run.payments) if (p.tx) record.steps.push({ label: `agent ${p.protocol} ${p.path}`, hash: p.tx });

    // --------------------------------------------------------------- 4. deny
    step(4, 'Policy refusals are explicit and nothing moves');
    const payer = new GryptPayer({ client: k.client, agent, keystore: k.keystore });
    const stranger = (await import('@stellar/stellar-sdk')).Keypair.random().publicKey();
    for (const [what, req] of [
      ['pay an address outside the whitelist', { to: stranger, amount: toUnits('1'), kind: KIND.X402 }],
      ['use a payment type the delegation excludes (plain transfer)', { to: catalog.payTo, amount: toUnits('1'), kind: KIND.TRANSFER }],
      ['exceed the 2 XLM per-transaction cap', { to: catalog.payTo, amount: toUnits('3'), kind: KIND.MPP_CHARGE }],
    ]) {
      try {
        await payer.precheck({ token: k.token, ...req });
        throw new Error('unexpectedly allowed');
      } catch (e) {
        if (!(e instanceof PaymentDenied)) throw e;
        denied(what, e);
      }
    }
    // The contract enforces the same rules when a policy-violating tx is submitted anyway.
    try {
      await k.client.pay(agent, { token: k.token, to: stranger, amount: toUnits('1'), kind: KIND.X402 });
    } catch (e) {
      denied('submitting the violating payment on-chain anyway', e);
    }

    // ------------------------------------------------------------- 5. freeze
    step(5, 'Emergency freeze by a single approver');
    const one = signingFor(k, { approvers: 'approver-2', sign: 'ed' }, false);
    tx('approver #2 froze the account (Ed25519 alone is enough to stop funds)', await k.client.freeze('demo: suspicious agent behaviour', one));
    try {
      await payer.fetch(`${MERCHANT}/api/forecast?city=Porto`);
    } catch (e) {
      denied('agent buys a forecast while frozen', e);
    }
    tx('approvers #1 + #3 unfroze the account (ML-DSA quorum required)', await k.client.unfreeze(quorum));

    // ------------------------------------------------------------- 6. revoke
    step(6, 'Instant revoke');
    tx(`approver #2 revoked ${label}`, await k.client.revokeAgent(agent.publicKey(), one));
    try {
      await payer.fetch(`${MERCHANT}/api/forecast?city=Porto`);
    } catch (e) {
      denied('revoked agent tries to pay', e);
    }

    // -------------------------------------------------------------- 7. audit
    step(7, 'Audit trail rebuilt from chain events');
    const report = await k.client.read('agent_report', { agent: agent.publicKey() });
    const events = await fetchEvents(k.client, { startLedger: record.steps.find((s) => s.ledger)?.ledger - 1 });
    const timeline = buildTimeline(events, { agentLabel: (a) => k.keystore.agentLabel(a) });
    for (const e of timeline) {
      const tag = { human: HUMAN, agent: AGENT, anyone: c.yellow('[ANYONE]') }[e.initiator];
      console.log(`${tag} ${e.summary} ${c.dim(e.by ? `— ${e.by}` : '')}`);
    }
    const a = report.allowances[0];
    console.log(`\n${c.bold('result')}: ${label} spent ${fmtAmount(a.spent_total)} XLM of 25 in ${report.txs_total} on-chain receipts; status revoked; ${record.steps.filter((s) => s.denied).length + run.denials.length} payments refused.`);
    record.summary = { spent: fmtAmount(a.spent_total), receipts: report.txs_total, events: timeline.length };
  } finally {
    merchant.kill();
    record.finishedAt = new Date().toISOString();
    const out = path.join(root, 'deployments', `${network}-demo.json`);
    fs.writeFileSync(out, JSON.stringify(record, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
    console.log(c.dim(`\nrun record: ${path.relative(root, out)}`));
  }
}

main().catch((e) => {
  console.error(c.red(`demo failed: ${e instanceof GryptError ? e.message : e.stack}`));
  process.exit(1);
});
