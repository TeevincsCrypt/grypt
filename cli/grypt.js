#!/usr/bin/env node
// grypt — control plane CLI for Grypt quantum-resistant smart accounts.
//
// Human actions are signed locally with ML-DSA (+ Ed25519 in hybrid mode)
// approver keys from the keystore; agent actions are signed with the agent's
// own key. Every on-chain action prints its transaction and explorer link and
// is labelled [HUMAN] or [AGENT].

import fs from 'node:fs';
import { Command, Option } from 'commander';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import {
  Approver,
  Guardian,
  Keystore,
  GryptClient,
  Chain,
  loadContext,
  saveDeployment,
  recordTx,
  agentPolicy,
  toUnits,
  parseDuration,
  fetchEvents,
  buildTimeline,
  fmtAmount,
  short,
  jsonBig,
  KIND,
  KIND_NAMES,
  parseKinds,
  kindsToNames,
  SIG_MODE,
  SIG_MODE_NAMES,
  AGENT_STATUS,
  GryptError,
  DEFAULT_WASM,
} from '../sdk/index.js';

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = {
  dim: paint(2),
  bold: paint(1),
  green: paint(32),
  red: paint(31),
  yellow: paint(33),
  cyan: paint(36),
  magenta: paint(35),
};
const HUMAN = c.cyan('[HUMAN]');
const AGENT = c.magenta('[AGENT]');

const program = new Command();
program
  .name('grypt')
  .description('Quantum-resistant smart accounts with policy-bound AI agent delegation on Stellar')
  .option('-n, --network <network>', 'network', process.env.GRYPT_NETWORK || 'testnet')
  .option('--account <C...>', 'Grypt account contract id (default: deployments/<network>.json)')
  .option('--json', 'machine-readable output');

const ctx = (requireAccount = true) => {
  const o = program.opts();
  return loadContext({ network: o.network, contractId: o.account, requireAccount });
};

const approverOptions = (cmd) =>
  cmd
    .option('-a, --approvers <labels>', 'approvers who sign (comma-separated labels or ids; default: all)')
    .addOption(new Option('--sign <schemes>', 'schemes each approver signs with').choices(['both', 'pq', 'ed']).default('both'));

const signing = (k, opts, fallbackAll = true) => ({
  source: k.keystore.operatorKeypair(),
  approvers: opts.approvers ? k.keystore.selectApprovers(opts.approvers) : fallbackAll ? k.keystore.approvers : [k.keystore.approvers[0]],
  use: { pq: opts.sign !== 'ed', ed: opts.sign !== 'pq' },
});

function done(label, res, k, tag = HUMAN) {
  if (program.opts().json) return console.log(JSON.stringify({ label, ...res }, jsonBig, 2));
  console.log(`${tag} ${c.green('✔')} ${label}`);
  console.log(c.dim(`   tx ${res.hash}  (ledger ${res.ledger})`));
  console.log(c.dim(`   ${res.explorer}`));
  recordTx(label, res.hash, k.network);
}

function resolveAgent(k, selector) {
  if (StrKey.isValidEd25519PublicKey(selector) || StrKey.isValidContract(selector)) return selector;
  return k.keystore.agentKeypair(selector).publicKey();
}

async function syncApproverIds(k) {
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

// ---------------------------------------------------------------------------
// keys
// ---------------------------------------------------------------------------

const keys = program.command('keys').description('manage the local keystore (.grypt/keystore.json)');

keys
  .command('init')
  .description('generate operator, approver and guardian keys')
  .option('--approvers <n>', 'number of approvers', '3')
  .option('--levels <list>', 'ML-DSA level per approver (cycled)', '44,65,87')
  .option('--classic <list>', 'approver indexes (1-based) that also get an Ed25519 key', '1,2')
  .option('--guardians <n>', 'number of recovery guardians', '2')
  .option('--force', 'overwrite an existing keystore')
  .action(async (o) => {
    if (Keystore.exists() && !o.force) throw new Error('keystore exists (use --force to overwrite)');
    const k = ctx(false);
    const ks = new Keystore(k.keystore.file, {});
    const operator = Keypair.random();
    ks.operator = operator.secret();
    const levels = o.levels.split(',').map(Number);
    const classic = new Set(o.classic.split(',').filter(Boolean).map(Number));
    for (let i = 1; i <= Number(o.approvers); i++) {
      ks.approvers.push(Approver.generate({ label: `approver-${i}`, level: levels[(i - 1) % levels.length], ed: classic.has(i) }));
    }
    for (let i = 1; i <= Number(o.guardians); i++) ks.guardians.push(Guardian.generate(`guardian-${i}`));
    ks.save();
    console.log(`${c.green('✔')} keystore written to ${ks.file}`);
    console.log(`  operator   ${operator.publicKey()}`);
    for (const a of ks.approvers) console.log(`  ${a.label}  ML-DSA-${a.pq.level}${a.ed ? ' + Ed25519 (hybrid)' : ''}  key ${a.pq.keyId.slice(0, 16)}…`);
    for (const g of ks.guardians) console.log(`  ${g.label}  ML-DSA-${g.key.level} (recovery)`);
    if (k.chain.net.friendbot) {
      await k.chain.fund(operator.publicKey());
      console.log(c.dim(`  operator funded by friendbot`));
    }
  });

keys
  .command('list')
  .description('show keystore contents (public parts only)')
  .action(() => {
    const k = ctx(false);
    const ks = k.keystore;
    console.log(`operator: ${ks.operator ? Keypair.fromSecret(ks.operator).publicKey() : '-'}`);
    for (const a of ks.approvers) console.log(`approver #${a.id ?? '?'} ${a.label}: ${a.kind} ${a.pq ? `ML-DSA-${a.pq.level} ${a.pq.keyId.slice(0, 16)}…` : ''} ${a.ed ? a.ed.publicKey() : ''}`);
    for (const g of ks.guardians) console.log(`guardian ${g.label}: ML-DSA-${g.key.level} ${g.key.keyId.slice(0, 16)}…`);
    for (const a of ks.agents) console.log(`agent ${a.label}: ${Keypair.fromSecret(a.secret).publicKey()}`);
  });

// ---------------------------------------------------------------------------
// init / status / fund
// ---------------------------------------------------------------------------

program
  .command('init')
  .description('deploy a new Grypt account (uploads the WASM if needed)')
  .option('--admin-threshold <n>', 'weight needed for admin operations', '2')
  .option('--delegate-threshold <n>', 'weight needed to grant/update agents', '2')
  .option('--spend-threshold <n>', 'weight needed for human spends', '1')
  .addOption(new Option('--admin-mode <mode>', 'signature mode for admin/delegation').choices(['pq-only', 'hybrid']).default('pq-only'))
  .addOption(new Option('--spend-mode <mode>', 'signature mode for spends').choices(['pq-only', 'hybrid', 'either']).default('either'))
  .option('--recovery-threshold <n>', 'guardian signatures needed for recovery', '2')
  .option('--recovery-delay <dur>', 'recovery timelock (e.g. 10m, 24h)', '10m')
  .option('--fund <xlm>', 'XLM to move from the operator into the account', '200')
  .option('--wasm-hash <hex>', 'reuse an already uploaded WASM')
  .action(async (o) => {
    const k = ctx(false);
    const ks = k.keystore;
    const operator = ks.operatorKeypair();
    await k.chain.fund(operator.publicKey()).catch(() => {});
    let wasmHash = o.wasmHash ? Buffer.from(o.wasmHash, 'hex') : null;
    if (!wasmHash) {
      console.log(c.dim('uploading contract WASM…'));
      const up = await GryptClient.upload(k.chain, operator, fs.readFileSync(DEFAULT_WASM));
      wasmHash = up.wasmHash;
      console.log(c.dim(`  wasm ${wasmHash.toString('hex')} (tx ${up.hash})`));
    }
    const mode = (m) => SIG_MODE_NAMES.indexOf(m);
    const policy = {
      admin_mode: mode(o.adminMode),
      admin_threshold: Number(o.adminThreshold),
      delegate_threshold: Number(o.delegateThreshold),
      spend_mode: mode(o.spendMode),
      spend_threshold: Number(o.spendThreshold),
    };
    console.log(c.dim('deploying Grypt account…'));
    const dep = await GryptClient.deploy(k.chain, {
      operator,
      approvers: ks.approvers,
      policy,
      wasmHash,
      recovery: ks.guardians.length
        ? { guardians: ks.guardians, threshold: Number(o.recoveryThreshold), delaySecs: parseDuration(o.recoveryDelay) }
        : undefined,
    });
    ks.save();
    saveDeployment(
      {
        network: k.network,
        contractId: dep.contractId,
        wasmHash: wasmHash.toString('hex'),
        token: k.chain.nativeToken,
        tokenSymbol: 'XLM',
        operator: operator.publicKey(),
        deployTx: dep.hash,
        startLedger: dep.ledger,
        deployedAt: new Date().toISOString(),
        transactions: [{ label: 'deploy Grypt account', hash: dep.hash, at: new Date().toISOString() }],
      },
      k.network,
    );
    console.log(`${HUMAN} ${c.green('✔')} Grypt account ${c.bold(dep.contractId)}`);
    console.log(c.dim(`   ${dep.explorer}`));
    if (Number(o.fund) > 0) {
      const client = new GryptClient({ contractId: dep.contractId, chain: k.chain });
      const res = await transferIn(k.chain, operator, client.contractId, toUnits(o.fund));
      console.log(`${c.green('✔')} funded with ${o.fund} XLM ${c.dim(res.hash)}`);
      recordTx(`fund account ${o.fund} XLM`, res.hash, k.network);
    }
  });

async function transferIn(chain, from, to, amount) {
  const { Contract, nativeToScVal } = await import('@stellar/stellar-sdk');
  const op = new Contract(chain.nativeToken).call(
    'transfer',
    nativeToScVal(from.publicKey(), { type: 'address' }),
    nativeToScVal(to, { type: 'address' }),
    nativeToScVal(amount, { type: 'i128' }),
  );
  const tx = await chain.build(from.publicKey(), op);
  return chain.prepareAndSend(tx, from, 'fund');
}

program
  .command('fund <xlm>')
  .description('move XLM from the operator into the Grypt account')
  .action(async (xlm) => {
    const k = ctx();
    const res = await transferIn(k.chain, k.keystore.operatorKeypair(), k.client.contractId, toUnits(xlm));
    console.log(`${c.green('✔')} funded ${xlm} XLM ${c.dim(res.explorer)}`);
  });

program
  .command('status')
  .description('account overview: policy, approvers, agents and remaining limits')
  .action(async () => {
    const k = ctx();
    const s = await k.client.status();
    const bal = await k.client.balance(k.token);
    if (program.opts().json) return console.log(JSON.stringify({ ...s, balance: bal }, jsonBig, 2));
    console.log(c.bold(`Grypt account ${s.contractId}`) + c.dim(`  (${k.network})`));
    console.log(`  balance      ${fmtAmount(bal)} XLM`);
    console.log(`  state        ${s.freeze ? c.red(`FROZEN since ${new Date(Number(s.freeze.since) * 1000).toISOString()}: ${s.freeze.reason}`) : c.green('active')}`);
    const p = s.policy;
    console.log(`  policy       admin ${p.admin_threshold} @ ${SIG_MODE_NAMES[p.admin_mode]} · delegate ${p.delegate_threshold} @ ${SIG_MODE_NAMES[p.admin_mode]} · spend ${p.spend_threshold} @ ${SIG_MODE_NAMES[p.spend_mode]}`);
    if (s.velocity) console.log(`  velocity     ${s.velocity.max_txs} payments / ${s.velocity.window_secs}s`);
    const lim = await k.client.read('get_account_limit', { token: k.token });
    if (lim) {
      const u = await k.client.read('get_account_usage', { token: k.token });
      console.log(`  acct limit   ${fmtAmount(lim.per_tx)}/tx · ${fmtAmount(lim.per_window)} per ${lim.window_secs}s (used ${fmtAmount(u.amount)})`);
    }
    console.log(c.bold('\n  Approvers'));
    for (const a of s.approvers) {
      const keysDesc = [a.pq_level ? `ML-DSA-${a.pq_level}` : null, a.ed25519 ? 'Ed25519' : null].filter(Boolean).join(' + ');
      console.log(`   #${a.id} ${a.label.padEnd(14)} weight ${a.weight}  ${keysDesc}`);
    }
    if (s.recovery) console.log(c.dim(`   recovery: ${s.recovery.threshold}-of-${s.recovery.guardian_labels.length} ML-DSA guardians, ${s.recovery.delay_secs}s timelock`));
    if (s.pending) console.log(c.yellow(`   RECOVERY PENDING — executable at ${new Date(Number(s.pending.executable_at) * 1000).toISOString()}`));
    console.log(c.bold('\n  Agents'));
    if (!s.agents.length) console.log(c.dim('   none'));
    for (const r of s.agents) printAgent(k, r);
    console.log(c.dim(`\n  ${s.receipts} receipts on chain`));
  });

function printAgent(k, r) {
  const d = r.delegation;
  const p = d.policy;
  const label = k.keystore.agentLabel(d.agent);
  const status = AGENT_STATUS[d.status];
  const st = status === 'active' ? (r.usable_now ? c.green(status) : c.yellow(`${status} (outside validity window)`)) : c.red(status);
  console.log(`   ${c.bold(p.label)} ${label && label !== p.label ? c.dim(`[${label}]`) : ''} ${d.agent}  ${st}  v${d.version}`);
  console.log(c.dim(`     policy ${Buffer.from(d.policy_hash).toString('hex').slice(0, 16)}… · types ${kindsToNames(p.payment_types).join(',')} · ${p.any_recipient ? 'any recipient' : `${p.recipients.length} whitelisted recipients`}${p.valid_until ? ` · expires ${new Date(Number(p.valid_until) * 1000).toISOString()}` : ''}${p.max_txs_per_day ? ` · ${p.max_txs_per_day} tx/day` : ''}`));
  for (const a of r.allowances) {
    console.log(`     ${short(a.token)}: ${fmtAmount(a.max_per_tx)}/tx · today ${fmtAmount(a.spent_today)} spent, ${fmtAmount(a.remaining_today)} left · lifetime ${fmtAmount(a.spent_total)} spent, ${fmtAmount(a.remaining_total)} left`);
  }
  console.log(c.dim(`     ${r.txs_today} payments today, ${r.txs_total} total`));
}

// ---------------------------------------------------------------------------
// agents
// ---------------------------------------------------------------------------

const agent = program.command('agent').description('delegate, inspect and revoke agents');

agent
  .command('create <label>')
  .description('generate an agent key pair in the keystore (and fund it on testnet)')
  .action(async (label) => {
    const k = ctx(false);
    const kp = k.keystore.addAgent(label);
    k.keystore.save();
    if (k.chain.net.friendbot) await k.chain.fund(kp.publicKey());
    console.log(`${c.green('✔')} agent ${label}: ${kp.publicKey()}`);
  });

const policyOptions = (cmd) =>
  cmd
    .requiredOption('--max-per-tx <amount>', 'max amount per payment')
    .requiredOption('--daily <amount>', 'cap per rolling 24h')
    .requiredOption('--total <amount>', 'lifetime cap')
    .option('--to <addresses>', 'allowed recipients (comma-separated)')
    .option('--any-recipient', 'allow any recipient')
    .option('--kinds <list>', 'payment types: transfer,x402,mpp-charge,mpp-session or all', 'all')
    .option('--expires <dur>', 'validity (e.g. 7d); default no expiry')
    .option('--max-txs <n>', 'max payments per day (0 = unlimited)', '0')
    .option('--label <label>', 'policy label')
    .option('--token <C...>', 'asset contract (default XLM SAC)');

const buildPolicy = (k, sel, o) =>
  agentPolicy({
    label: o.label ?? k.keystore.agents.find((a) => a.label === sel)?.label ?? 'agent',
    token: o.token ?? k.token,
    maxPerTx: o.maxPerTx,
    daily: o.daily,
    total: o.total,
    recipients: o.to ? o.to.split(',').map((s) => s.trim()) : [],
    anyRecipient: !!o.anyRecipient,
    kinds: o.kinds,
    expiresIn: o.expires,
    maxTxsPerDay: o.maxTxs,
  });

approverOptions(policyOptions(agent.command('grant <agent>').description('delegate spending power to an agent (label or address)'))).action(async (sel, o) => {
  const k = ctx();
  const addr = resolveAgent(k, sel);
  const res = await k.client.grantAgent(addr, buildPolicy(k, sel, o), signing(k, o));
  done(`grant agent ${sel} (${short(addr)}) v${res.result.version}`, res, k);
});

approverOptions(policyOptions(agent.command('update <agent>').description('replace an agent policy'))).action(async (sel, o) => {
  const k = ctx();
  const addr = resolveAgent(k, sel);
  const res = await k.client.updateAgent(addr, buildPolicy(k, sel, o), signing(k, o));
  done(`update agent ${sel} → v${res.result.version}`, res, k);
});

for (const [name, fn, desc] of [
  ['revoke', 'revokeAgent', 'instantly revoke an agent (single approver)'],
  ['pause', 'pauseAgent', 'pause an agent (single approver)'],
  ['resume', 'resumeAgent', 'resume a paused agent (delegate quorum)'],
]) {
  approverOptions(agent.command(`${name} <agent>`).description(desc)).action(async (sel, o) => {
    const k = ctx();
    const addr = resolveAgent(k, sel);
    const res = await k.client[fn](addr, signing(k, o, name === 'resume'));
    done(`${name} agent ${sel}`, res, k);
  });
}

agent
  .command('show <agent>')
  .description('delegation and remaining limits')
  .action(async (sel) => {
    const k = ctx();
    const r = await k.client.read('agent_report', { agent: resolveAgent(k, sel) });
    if (!r) throw new Error('no delegation for this agent');
    if (program.opts().json) return console.log(JSON.stringify(r, jsonBig, 2));
    printAgent(k, r);
  });

agent
  .command('list')
  .description('list delegations')
  .action(async () => {
    const k = ctx();
    for (const a of await k.client.read('list_agents')) printAgent(k, await k.client.read('agent_report', { agent: a }));
  });

// ---------------------------------------------------------------------------
// agent-side execution
// ---------------------------------------------------------------------------

const kindOpt = new Option('--kind <kind>', 'payment kind').choices(['transfer', 'x402', 'mpp-charge']).default('transfer');

program
  .command('pay <agent> <to> <amount>')
  .description('execute a payment AS the agent (signed by the agent key)')
  .addOption(kindOpt)
  .option('--ref <text|hex>', 'payment reference (hashed unless 32-byte hex)')
  .option('--token <C...>', 'asset contract')
  .action(async (sel, to, amount, o) => {
    const k = ctx();
    const agentKp = k.keystore.agentKeypair(sel);
    const req = { token: o.token ?? k.token, to, amount: toUnits(amount), kind: parseKinds(o.kind), reference: o.ref };
    const res = await k.client.pay(agentKp, req);
    const r = res.result;
    done(`agent ${sel} paid ${amount} to ${short(to)} (${o.kind}) receipt #${r.id}`, res, k, AGENT);
    if (!program.opts().json) console.log(c.dim(`   remaining today ${fmtAmount(r.remaining_daily)} · lifetime ${fmtAmount(r.remaining_total)}`));
  });

program
  .command('can-pay <agent> <to> <amount>')
  .description('dry-run a payment against the agent policy (no fees)')
  .addOption(kindOpt)
  .option('--token <C...>', 'asset contract')
  .action(async (sel, to, amount, o) => {
    const k = ctx();
    const d = await k.client.canPay(resolveAgent(k, sel), { token: o.token ?? k.token, to, amount: toUnits(amount), kind: parseKinds(o.kind) });
    if (program.opts().json) return console.log(JSON.stringify(d, jsonBig));
    if (d.allowed) console.log(`${c.green('ALLOWED')} remaining today ${fmtAmount(d.remaining_daily)}, lifetime ${fmtAmount(d.remaining_total)}`);
    else console.log(`${c.red('BLOCKED')} ${new GryptError(d.code).message}`);
  });

// ---------------------------------------------------------------------------
// human spend, limits, policy, approvers
// ---------------------------------------------------------------------------

approverOptions(program.command('send <to> <amount>').description('human transfer out of the account')).option('--token <C...>').action(async (to, amount, o) => {
  const k = ctx();
  const s = signing(k, o, false);
  const res = await k.client.transfer(o.token ?? k.token, to, toUnits(amount), s);
  done(`human sent ${amount} to ${short(to)}`, res, k);
});

const limit = program.command('limit').description('account-wide spending limits');
approverOptions(limit.command('set <perTx> <perWindow>').option('--window <dur>', 'window length', '1d').option('--token <C...>')).action(async (perTx, perWindow, o) => {
  const k = ctx();
  const l = { per_tx: toUnits(perTx), per_window: toUnits(perWindow), window_secs: BigInt(parseDuration(o.window)) };
  const res = await k.client.setAccountLimit(o.token ?? k.token, l, signing(k, o));
  done(`account limit ${perTx}/tx, ${perWindow}/${o.window}`, res, k);
});
approverOptions(limit.command('clear').option('--token <C...>')).action(async (o) => {
  const k = ctx();
  done('account limit cleared', await k.client.setAccountLimit(o.token ?? k.token, null, signing(k, o)), k);
});

const velocity = program.command('velocity').description('account-wide velocity control');
approverOptions(velocity.command('set <maxTxs> <window>')).action(async (maxTxs, window, o) => {
  const k = ctx();
  const res = await k.client.setVelocity({ max_txs: Number(maxTxs), window_secs: BigInt(parseDuration(window)) }, signing(k, o));
  done(`velocity ${maxTxs} payments / ${window}`, res, k);
});
approverOptions(velocity.command('clear')).action(async (o) => {
  const k = ctx();
  done('velocity cleared', await k.client.setVelocity(null, signing(k, o)), k);
});

approverOptions(
  program
    .command('policy')
    .description('change the signature policy')
    .requiredOption('--admin-threshold <n>')
    .requiredOption('--delegate-threshold <n>')
    .requiredOption('--spend-threshold <n>')
    .addOption(new Option('--admin-mode <mode>').choices(['pq-only', 'hybrid']).default('pq-only'))
    .addOption(new Option('--spend-mode <mode>').choices(['pq-only', 'hybrid', 'either']).default('either')),
).action(async (o) => {
  const k = ctx();
  const policy = {
    admin_mode: SIG_MODE_NAMES.indexOf(o.adminMode),
    admin_threshold: Number(o.adminThreshold),
    delegate_threshold: Number(o.delegateThreshold),
    spend_mode: SIG_MODE_NAMES.indexOf(o.spendMode),
    spend_threshold: Number(o.spendThreshold),
  };
  done('signature policy updated', await k.client.setPolicy(policy, signing(k, o)), k);
});

const approver = program.command('approver').description('manage approvers');
approverOptions(
  approver
    .command('add <label>')
    .option('--level <n>', 'ML-DSA level 44/65/87', '65')
    .option('--hybrid', 'also generate an Ed25519 key')
    .option('--weight <n>', 'weight', '1'),
).action(async (label, o) => {
  const k = ctx();
  const signers = signing(k, o);
  const a = Approver.generate({ label, level: Number(o.level), ed: !!o.hybrid, weight: Number(o.weight) });
  const res = await k.client.addApprover(a, signers);
  a.id = res.result;
  k.keystore.approvers.push(a);
  k.keystore.save();
  done(`approver #${a.id} ${label} added (ML-DSA-${o.level}${o.hybrid ? ' + Ed25519' : ''})`, res, k);
});
approverOptions(approver.command('remove <id>')).action(async (id, o) => {
  const k = ctx();
  const res = await k.client.removeApprover(Number(id), signing(k, o));
  k.keystore.approvers = k.keystore.approvers.filter((a) => String(a.id) !== String(id));
  k.keystore.save();
  done(`approver #${id} removed`, res, k);
});

// ---------------------------------------------------------------------------
// freeze & recovery
// ---------------------------------------------------------------------------

approverOptions(program.command('freeze <reason...>').description('emergency freeze (any single approver)')).action(async (reason, o) => {
  const k = ctx();
  done(`account frozen: ${reason.join(' ')}`, await k.client.freeze(reason.join(' '), signing(k, o, false)), k);
});

approverOptions(program.command('unfreeze').description('lift a freeze (admin quorum)')).action(async (o) => {
  const k = ctx();
  done('account unfrozen', await k.client.unfreeze(signing(k, o)), k);
});

const recovery = program.command('recovery').description('post-quantum guardian recovery');

recovery
  .command('status')
  .action(async () => {
    const k = ctx();
    const [cfg, pending] = await Promise.all([k.client.read('get_recovery'), k.client.read('get_pending_recovery')]);
    if (program.opts().json) return console.log(JSON.stringify({ config: cfg, pending }, jsonBig, 2));
    if (!cfg) return console.log('recovery not configured');
    console.log(`guardians    ${cfg.threshold}-of-${cfg.guardian_labels.length}, timelock ${cfg.delay_secs}s, nonce ${cfg.nonce}`);
    cfg.guardian_labels.forEach((l, i) => console.log(`   [${i}] ${l}  key ${short(Buffer.from(cfg.guardian_key_ids[i]).toString('hex'))}`));
    if (!pending) return console.log('pending      none');
    const at = Number(pending.executable_at);
    const ready = at <= Date.now() / 1000;
    console.log(`pending      digest ${short(Buffer.from(pending.digest).toString('hex'))} signed by guardians ${pending.guardians.join(',')}`);
    console.log(`             ${ready ? c.green('executable now') : c.yellow(`executable at ${new Date(at * 1000).toISOString()}`)}`);
    const levels = pending.request.approvers.map((a) => `${a.label} (${a.keys.tag}${a.keys.values[0]?.level ? ' ML-DSA-' + a.keys.values[0].level : ''})`);
    console.log(`             new approvers: ${levels.join(', ')}; agents ${pending.request.revoke_agents ? 'revoked' : 'kept'}`);
  });

recovery
  .command('initiate')
  .description('guardians propose a fresh approver set (generated locally)')
  .option('--approvers <n>', 'number of new approvers', '2')
  .option('--level <n>', 'ML-DSA level', '65')
  .option('--keep-agents', 'do not revoke agents on completion')
  .option('--guardians <labels>', 'guardians who sign (default: all)')
  .action(async (o) => {
    const k = ctx();
    const ks = k.keystore;
    const fresh = Array.from({ length: Number(o.approvers) }, (_, i) =>
      Approver.generate({ label: `recovered-${i + 1}`, level: Number(o.level), ed: true }),
    );
    const n = fresh.length;
    const request = {
      approvers: fresh.map((a) => a.toInput()),
      policy: { admin_mode: SIG_MODE.Hybrid, admin_threshold: Math.min(2, n), delegate_threshold: Math.min(2, n), spend_mode: SIG_MODE.Either, spend_threshold: 1 },
      revoke_agents: !o.keepAgents,
    };
    const chosen = o.guardians ? o.guardians.split(',').map((l) => ks.guardians.findIndex((g) => g.label === l.trim())) : ks.guardians.map((_, i) => i);
    const res = await k.client.initiateRecovery(request, chosen.map((i) => ks.guardians[i]), { source: ks.operatorKeypair(), indices: chosen });
    fs.writeFileSync(ks.file.replace(/keystore\.json$/, 'pending-recovery.json'), JSON.stringify(fresh.map((a) => a.toJSON()), null, 2), { mode: 0o600 });
    done(`recovery initiated by guardians ${chosen.join(',')} — executable at ${new Date(Number(res.result.executable_at) * 1000).toISOString()}`, res, k, c.yellow('[GUARDIANS]'));
  });

approverOptions(recovery.command('cancel').description('cancel a pending recovery (any single approver)')).action(async (o) => {
  const k = ctx();
  done('recovery cancelled', await k.client.cancelRecovery(signing(k, o, false)), k);
});

recovery
  .command('finalize')
  .description('complete a recovery after its timelock (anyone)')
  .action(async () => {
    const k = ctx();
    const ks = k.keystore;
    const res = await k.client.finalizeRecovery({ source: ks.operatorKeypair() });
    const pendingFile = ks.file.replace(/keystore\.json$/, 'pending-recovery.json');
    if (fs.existsSync(pendingFile)) {
      ks.approvers = JSON.parse(fs.readFileSync(pendingFile, 'utf8')).map((a) => new Approver(a));
      fs.unlinkSync(pendingFile);
      await syncApproverIds(k);
    }
    done('recovery finalized — new approvers installed', res, k, c.yellow('[ANYONE]'));
  });

// ---------------------------------------------------------------------------
// audit
// ---------------------------------------------------------------------------

program
  .command('history')
  .description('reconstruct the audit trail from chain events')
  .option('--start-ledger <n>', 'first ledger to scan')
  .option('--limit <n>', 'show the last N actions', '50')
  .action(async (o) => {
    const k = ctx();
    const start = o.startLedger ? Number(o.startLedger) : k.deployment?.startLedger;
    const events = await fetchEvents(k.client, { startLedger: start });
    const timeline = buildTimeline(events, { agentLabel: (a) => k.keystore.agentLabel(a) });
    if (program.opts().json) return console.log(JSON.stringify(timeline, jsonBig, 2));
    for (const t of timeline.slice(-Number(o.limit))) {
      const tag = t.initiator === 'agent' ? AGENT : t.initiator === 'human' ? HUMAN : c.yellow('[ANYONE]');
      console.log(`${c.dim(t.at?.slice(0, 19) ?? '')} ${tag} ${t.summary}${t.by ? c.dim(` — ${t.by}`) : ''}`);
      console.log(c.dim(`    ledger ${t.ledger} tx ${t.txHash}`));
    }
    if (!timeline.length) console.log(c.dim('no events in the RPC retention window'));
  });

program
  .command('receipt <id>')
  .description('fetch a stored payment receipt')
  .action(async (id) => {
    const k = ctx();
    const r = await k.client.read('get_receipt', { id: BigInt(id) });
    if (!r) throw new Error('receipt not found');
    console.log(JSON.stringify({ ...r, kind_name: KIND_NAMES[r.kind], initiator: r.agent ? 'agent' : 'human' }, jsonBig, 2));
  });

program.parseAsync(process.argv).catch((e) => {
  if (program.opts().json) console.error(JSON.stringify({ error: e.message, code: e.code ?? null }));
  else console.error(`${c.red('✘')} ${e.message}`);
  process.exit(1);
});

export { KIND, Chain };
