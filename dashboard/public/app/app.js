// Grypt control plane (no build step). Boards for agents, payments and the
// audit trail, plus controls and recovery. Works in two modes:
//   local:     `npm run dashboard` (token from the printed URL, signs with local keys)
//   read-only: public deployment (DASHBOARD_READONLY=1 or Vercel); no keys, no writes

const params = new URLSearchParams(location.search);
if (params.get('token')) {
  sessionStorage.setItem('grypt-token', params.get('token'));
  history.replaceState(null, '', location.pathname + (params.get('network') ? `?network=${params.get('network')}` : '') + location.hash);
}
const TOKEN = sessionStorage.getItem('grypt-token') ?? '';
const NETWORKS = ['testnet', 'mainnet'];
let NETWORK = NETWORKS.includes(params.get('network')) ? params.get('network') : localStorage.getItem('grypt-network') ?? 'testnet';
if (!NETWORKS.includes(NETWORK)) NETWORK = 'testnet';
let networkInfo = [];

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 5)}…${a.slice(-4)}` : a ?? '');
const icon = (id, cls = 'i') => `<svg class="${cls}"><use href="#i-${id}"/></svg>`;
const UNIT = 10_000_000n;
const fmt = (v) => {
  const n = BigInt(v ?? 0);
  const neg = n < 0n;
  const a = neg ? -n : n;
  const frac = (a % UNIT).toString().padStart(7, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${(a / UNIT).toLocaleString('en-US')}${frac ? '.' + frac.slice(0, 2) : ''}`;
};
const pct = (part, whole) => (BigInt(whole) > 0n ? Number((BigInt(part) * 1000n) / BigInt(whole)) / 10 : 0);
const dur = (secs) => {
  const s = Number(secs);
  if (s % 86400 === 0) return `${s / 86400}d`;
  if (s % 3600 === 0) return `${s / 3600}h`;
  if (s % 60 === 0) return `${s / 60}m`;
  return `${s}s`;
};
const when = (unix) => (Number(unix) ? new Date(Number(unix) * 1000).toLocaleString() : 'never');
const ago = (ms) => {
  if (!ms) return '—';
  const d = (Date.now() - ms) / 1000;
  const fut = d < 0;
  const a = Math.abs(d);
  const t = a < 60 ? 'just now' : a < 3600 ? `${Math.floor(a / 60)}m` : a < 86400 ? `${Math.floor(a / 3600)}h` : a < 86400 * 60 ? `${Math.floor(a / 86400)}d` : `${Math.floor(a / 86400 / 30)}mo`;
  return t === 'just now' ? t : fut ? `in ${t}` : `${t} ago`;
};
const hex = (v) => (typeof v === 'string' ? v : Array.from(v ?? [], (x) => x.toString(16).padStart(2, '0')).join(''));
const KIND_BITS = { transfer: 1, x402: 2, 'mpp-charge': 4, 'mpp-session': 8 };
const KIND_LABEL = { transfer: 'Transfer', x402: 'x402', 'mpp-charge': 'MPP charge', 'mpp-session': 'MPP session' };
const KIND_COLOR = { transfer: '#f59e0b', x402: '#3b82f6', 'mpp-charge': '#a855f7', 'mpp-session': '#22c55e' };
const kindNames = (bits) => Object.entries(KIND_BITS).filter(([, b]) => bits & b).map(([n]) => n);
const kindOf = (bit) => Object.keys(KIND_BITS).find((k) => KIND_BITS[k] === Number(bit)) ?? 'transfer';
const MODES = ['pq-only', 'hybrid', 'either'];
const STATUS = ['active', 'paused', 'revoked'];
const PALETTE = [
  ['#fff1e6', '#ea580c'], ['#e8f0ff', '#2563eb'], ['#121216', '#ffffff'], ['#e8f7ee', '#15803d'],
  ['#fdecf5', '#db2777'], ['#f2ebff', '#7c3aed'], ['#fff8db', '#a16207'], ['#e6fbfb', '#0e7490'],
];
const avatar = (name, cls = '') => {
  const s = String(name ?? '?');
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const [bg, fg] = PALETTE[h % PALETTE.length];
  const letters = s.replace(/^[^a-z0-9]+/i, '').slice(0, 1).toUpperCase() || '?';
  return `<span class="av ${cls}" style="background:${bg};color:${fg}">${esc(letters)}</span>`;
};

let state = null;
let timeline = [];
let view = 'agents';
let query = '';
const prefs = JSON.parse(localStorage.getItem('grypt-prefs') ?? '{}');
const pref = (k, d) => prefs[`${view}.${k}`] ?? d;
const setPref = (k, v) => {
  prefs[`${view}.${k}`] = v;
  localStorage.setItem('grypt-prefs', JSON.stringify(prefs));
};

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function api(path, body) {
  const sep = path.includes('?') ? '&' : '?';
  const url = path === '/api/networks' ? path : `${path}${sep}network=${NETWORK}`;
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-grypt-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify({ network: NETWORK, ...body }) : undefined,
  });
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function signers() {
  return { signers: $$('#signer-list input:checked').map((i) => i.value), sign: $('#scheme').value };
}

async function act(name, body, button) {
  if (button) button.disabled = true;
  toast(`Signing ${name}…`, 'Building auth entries, signing with local keys, submitting');
  try {
    const out = await api(`/api/action/${name}`, { ...signers(), ...body });
    toast(`✔ ${out.label ?? name}`, out.hash ? `<a href="${state.explorer}/tx/${out.hash}" target="_blank" rel="noopener">${out.hash}</a>` : esc(out.address ?? ''), 'ok');
    await refresh();
    return out;
  } catch (e) {
    toast(`✘ ${name} failed`, esc(e.message), 'bad', 12000);
    throw e;
  } finally {
    if (button) button.disabled = false;
  }
}

function toast(title, sub = '', kind = '', ms = 7000) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<div>${esc(title)}</div>${sub ? `<div class="s">${sub}</div>` : ''}`;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

// ---------------------------------------------------------------------------
// derived data
// ---------------------------------------------------------------------------

const atMs = (e) => Date.parse(e.at) || 0;
const agentLabel = (addr) => state?.labels?.[addr] ?? short(addr);

function agentStage(r) {
  const st = STATUS[r.delegation.status];
  if (st !== 'active') return st;
  const until = Number(r.delegation.policy.valid_until);
  if (until && until * 1000 < Date.now()) return 'expired';
  return r.usable_now ? 'active' : 'expired';
}

function agentActivity(addr) {
  return timeline.filter((e) => e.receipt?.agent === addr || e.event?.startsWith?.('agent') && JSON.stringify(e).includes(addr) || (e.by ?? '').includes(short(addr)));
}

const matches = (...parts) => !query || parts.join(' ').toLowerCase().includes(query);

// ---------------------------------------------------------------------------
// shell
// ---------------------------------------------------------------------------

const VIEWS = {
  agents: { title: 'Agents', filter: [['all', 'All agents'], ['usable', 'Can spend now'], ['alerts', 'Near a cap']], group: [['status', 'Status'], ['protocol', 'Payment type']], sort: true },
  payments: { title: 'Payments', filter: [['all', 'All agents']], group: [['protocol', 'Protocol'], ['agent', 'Agent']], sort: true },
  activity: { title: 'Activity', filter: [['all', 'All events'], ['payments', 'Payments'], ['governance', 'Governance']], group: [['initiator', 'Initiator'], ['type', 'Event type']], sort: false },
  controls: { title: 'Controls' },
  recovery: { title: 'Post-quantum recovery' },
};

function setView(v) {
  view = VIEWS[v] ? v : 'agents';
  $$('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.v === view));
  const cfg = VIEWS[view];
  const live = state?.deployed !== false;
  $('#title').textContent = live ? cfg.title : `Set up ${NETWORK}`;
  const showTb = !!cfg.group && live;
  $('#toolbar').hidden = !showTb;
  if (showTb) {
    let filters = cfg.filter;
    if (view === 'payments' && state) filters = [['all', 'All agents'], ...state.agents.map((r) => [r.delegation.agent, r.delegation.policy.label])];
    $('#filter').innerHTML = filters.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
    $('#filter').value = filters.some(([v]) => v === pref('filter', 'all')) ? pref('filter', 'all') : 'all';
    $('#group').innerHTML = cfg.group.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
    $('#group').value = pref('group', cfg.group[0][0]);
    $('#tb-sort').hidden = !cfg.sort;
    $('#sort').value = pref('sort', 'recent');
  }
  closeMenu();
  renderBody();
}

$('#filter').addEventListener('change', (e) => (setPref('filter', e.target.value), renderBody()));
$('#group').addEventListener('change', (e) => (setPref('group', e.target.value), renderBody()));
$('#sort').addEventListener('change', (e) => (setPref('sort', e.target.value), renderBody()));
$('#q').addEventListener('input', (e) => ((query = e.target.value.trim().toLowerCase()), renderBody()));
window.addEventListener('hashchange', () => setView(location.hash.slice(1)));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') (closeMenu(), closeDrawer());
  if (e.key === '/' && document.activeElement.tagName !== 'INPUT') (e.preventDefault(), $('#q').focus());
});

function renderNetSwitch() {
  $$('#netswitch [data-net]').forEach((b) => {
    const n = b.dataset.net;
    b.classList.toggle('on', n === NETWORK);
    const info = networkInfo.find((x) => x.name === n);
    const dot = $('i', b);
    dot.className = info ? (info.deployed ? 'ok' : info.ready ? 'idle' : 'off') : '';
    b.title = !info
      ? n
      : info.deployed
        ? `${n}: Grypt account ${info.contractId}`
        : info.protocolVersion == null
          ? `${n}: RPC unreachable`
          : `${n}: protocol ${info.protocolVersion}, ${info.ready ? 'ready to deploy' : `Grypt needs protocol ${info.minProtocol}`}; no account deployed yet`;
  });
}

function switchNetwork(n) {
  if (n === NETWORK || !NETWORKS.includes(n)) return;
  NETWORK = n;
  localStorage.setItem('grypt-network', n);
  const u = new URL(location.href);
  u.searchParams.set('network', n);
  history.replaceState(null, '', u.pathname + u.search + u.hash);
  state = null;
  timeline = [];
  closeDrawer();
  $('#body').innerHTML = `<div class="skeleton">Loading ${esc(n)} from Soroban RPC…</div>`;
  renderNetSwitch();
  refresh();
}
$$('#netswitch [data-net]').forEach((b) => b.addEventListener('click', () => switchNetwork(b.dataset.net)));

function renderUndeployedShell() {
  const s = state;
  document.body.classList.toggle('readonly', !!s.readOnly);
  document.body.classList.add('undeployed');
  $('#acct-net').textContent = `${s.network[0].toUpperCase()}${s.network.slice(1)} · not deployed`;
  $('#acct-id').textContent = 'no account yet';
  $('#acct-id').title = '';
  $('#acct-link').removeAttribute('href');
  $('#freeze-btn').hidden = true;
  $('#unfreeze-btn').hidden = true;
  ['#n-agents', '#n-payments', '#n-activity', '#n-recovery'].forEach((id) => ($(id).textContent = ''));
  $('#side-agents').innerHTML = `<p class="side-note">Deploy a Grypt account on ${esc(s.network)} to delegate agents.</p>`;
  $('#signer-list').innerHTML = '';
  $('#signer-list').dataset.sig = '';
  const p = s.protocol ?? {};
  const dot = p.protocolVersion == null ? 'var(--red)' : s.ready ? 'var(--green)' : 'var(--amber)';
  $('#stats').innerHTML = [
    `<span class="stat"><span class="live" style="background:${dot}"></span>${esc(s.network)}</span>`,
    p.protocolVersion != null ? `<span class="stat">Protocol <b>${esc(p.protocolVersion)}</b></span>` : `<span class="stat">RPC unreachable</span>`,
    `<span class="stat">Grypt needs <b>${esc(p.minProtocol ?? 30)}+</b></span>`,
  ].join('');
  $('#banners').innerHTML = '';
  $('#banners').style.cssText = '';
  $('#side-note').innerHTML = `Switch to testnet for the live demo account. <a href="https://github.com/TeevincsCrypt/grypt#mainnet" target="_blank" rel="noopener">Mainnet guide</a>`;
}

function undeployedView() {
  const s = state;
  const p = s.protocol ?? {};
  const net = s.network;
  const flag = net === 'mainnet' ? ' --confirm-mainnet' : '';
  let status;
  if (p.protocolVersion == null) {
    status = `<div class="verdict no"><b>RPC unreachable</b> · ${esc(p.error ?? '')} <span class="mono">${esc(p.rpcUrl ?? '')}</span></div>`;
  } else if (s.ready) {
    status = `<div class="verdict ok"><b>Ready</b> · ${esc(net)} runs protocol ${esc(p.protocolVersion)}, which includes the ML-DSA host functions Grypt verifies signatures with.</div>`;
  } else {
    status = `<div class="verdict no"><b>Not yet</b> · ${esc(net)} runs protocol ${esc(p.protocolVersion)}. Grypt needs protocol ${esc(p.minProtocol)} (CAP-87 ML-DSA host functions); deploys unlock once validators vote the upgrade in.</div>`;
  }
  const local = s.local;
  const op = local?.operator;
  const steps = [
    [`Create ${net} keys (kept apart from the testnet demo keys)`, `GRYPT_OPERATOR_SECRET=S… npx grypt -n ${net} keys init`, local ? (local.hasKeys ? `done: ${local.keystore}` : 'not yet') : null],
    ['Fund the operator with real XLM (fees plus what you move in)', op ? `operator ${op.address}` : 'send XLM to the operator address that keys init prints', op ? (op.exists ? 'account found on-chain' : 'not funded yet') : null],
    ['Deploy the account (checks the protocol first)', `npx grypt -n ${net} init${flag} --fund 50`, null],
    ['Delegate to an agent', `npx grypt -n ${net} agent create research-bot --fund 2
npx grypt -n ${net} agent grant research-bot --max-per-tx 1 --daily 10 --total 50 --to G…`, null],
  ];
  const stepHtml = steps
    .map(([t, cmd, st]) => `<li><div><b>${esc(t)}</b>${st ? ` <span class="tag ${/done|found/.test(st) ? 'blue' : ''}">${esc(st)}</span>` : ''}</div><pre class="cmd">${esc(cmd)}</pre></li>`)
    .join('');
  const after = s.readOnly
    ? `After deploying, commit <code>deployments/${esc(net)}.json</code> and redeploy this site; the ${esc(net)} view then shows the live account.`
    : `Refresh after <code>init</code>: the dashboard picks up <code>deployments/${esc(net)}.json</code> automatically.`;
  const note = net === 'mainnet' ? 'Mainnet uses real XLM, so the account is deployed by its owner with their own funded keys, never by this public site.' : '';
  return `<div class="grid2">
    <section class="panel wide">
      <h3>No Grypt account on ${esc(net)} yet</h3>
      <p class="sub">The contract, SDK, CLI and this dashboard all support ${esc(net)}. ${note}</p>
      ${status}
    </section>
    <section class="panel wide">
      <h3>Deploy in four steps</h3>
      <p class="sub">Run these from a clone of the repo. Signing stays on your machine.</p>
      <ol class="steps">${stepHtml}</ol>
      <p class="hint" style="margin-top:12px">${after}</p>
    </section>
  </div>`;
}

function renderShell() {
  const s = state;
  if (!s.deployed) return renderUndeployedShell();
  document.body.classList.remove('undeployed');
  document.body.classList.toggle('readonly', !!s.readOnly);
  $('#acct-net').textContent = `${s.network[0].toUpperCase()}${s.network.slice(1)}${s.readOnly ? ' · read-only' : ' · signing'}`;
  $('#acct-id').textContent = short(s.contractId);
  $('#acct-id').title = s.contractId;
  $('#acct-link').href = `${s.explorer}/contract/${s.contractId}`;
  const frozen = !!s.freeze;
  $('#freeze-btn').hidden = frozen;
  $('#unfreeze-btn').hidden = !frozen;

  const payments = timeline.filter((e) => e.receipt);
  $('#n-agents').textContent = s.agents.length;
  $('#n-payments').textContent = payments.length;
  $('#n-activity').textContent = timeline.length;
  $('#n-recovery').textContent = s.pending ? '1 pending' : '';

  const dotFor = { active: '#22c55e', paused: '#f59e0b', revoked: '#ef4444', expired: '#a3a3ad' };
  $('#side-agents').innerHTML = s.agents.length
    ? s.agents
        .map((r) => `<button class="side-item" data-agent="${esc(r.delegation.agent)}">${avatar(r.delegation.policy.label)}${esc(r.delegation.policy.label)}<span class="st" style="background:${dotFor[agentStage(r)]}"></span></button>`)
        .join('')
    : `<p class="side-note">No agents yet.</p>`;
  $$('#side-agents [data-agent]').forEach((b) => b.addEventListener('click', () => openAgent(b.dataset.agent)));

  renderSigners();

  const active = s.agents.filter((r) => agentStage(r) === 'active').length;
  $('#stats').innerHTML = [
    `<span class="stat"><span class="live"></span>${esc(s.network)} live</span>`,
    `<span class="stat">Balance <b>${fmt(s.balance)} XLM</b></span>`,
    `<span class="stat">Agents <b>${active}/${s.agents.length}</b></span>`,
    `<span class="stat">Receipts <b>${esc(s.receipts)}</b></span>`,
  ].join('');

  const banners = [];
  if (frozen) banners.push(`<div class="banner frozen">${icon('snow')}<span><b>Account frozen</b>: ${esc(s.freeze.reason)}. Every agent and human spend is refused until an admin quorum unfreezes it.</span></div>`);
  if (s.pending) banners.push(`<div class="banner frozen">${icon('recovery')}<span><b>Recovery pending</b>: guardians proposed a new approver set. Any single approver can cancel during the timelock. <a href="#recovery"><u>Review</u></a></span></div>`);
  if (s.network === 'mainnet' && !s.readOnly) banners.push(`<div class="banner frozen">${icon('key')}<span><b>Mainnet</b>: every action here signs with your keys and moves real XLM.</span></div>`);
  if (s.readOnly) banners.push(`<div class="banner">${icon('key')}<span>Public read-only view of a live testnet account; every value is read from Soroban RPC. Signing runs locally with <code>npm run dashboard</code>, so approver ML-DSA keys never leave the operator's machine.</span></div>`);
  $('#banners').innerHTML = banners.join('');
  $('#banners').style.cssText = banners.length ? 'display:flex;flex-direction:column;gap:8px;padding:12px 0' : '';

  const p = s.policy;
  $('#side-note').innerHTML = `Admin ${p.admin_threshold} · delegate ${p.delegate_threshold} · spend ${p.spend_threshold} (${MODES[p.spend_mode]}). Freeze and revoke need any one approver. <a href="https://github.com/TeevincsCrypt/grypt" target="_blank" rel="noopener">Source</a>`;
}

function renderSigners() {
  const list = $('#signer-list');
  const sig = JSON.stringify(state.local.approvers);
  if (list.dataset.sig === sig) return;
  list.dataset.sig = sig;
  const prev = JSON.parse(localStorage.getItem('grypt-signers') ?? 'null');
  list.innerHTML = state.local.approvers
    .map((a) => {
      const on = prev ? prev.includes(a.label) : true;
      const lvl = [a.pq ? `ML-DSA-${a.pq}` : null, a.ed ? 'Ed' : null].filter(Boolean).join('+');
      return `<label class="signer"><input type="checkbox" value="${esc(a.label)}" ${on ? 'checked' : ''}/>${esc(a.label)}<span class="lvl">${lvl}</span></label>`;
    })
    .join('');
  $$('input', list).forEach((i) => i.addEventListener('change', () => localStorage.setItem('grypt-signers', JSON.stringify(signers().signers))));
}

// ---------------------------------------------------------------------------
// boards
// ---------------------------------------------------------------------------

function column({ key, name, color, items, total, drop }) {
  return `<section class="col" data-col="${esc(key)}">
    <div class="col-h"><span class="dot" style="background:${color}"></span><span class="name">${esc(name)}</span><span class="n">${items.length}</span>${total != null ? `<span class="total">${esc(total)}</span>` : ''}</div>
    <div class="cards" data-drop="${esc(key)}">${items.join('') || `<div class="empty-col">Nothing here</div>`}${drop ? `<div class="dropzone" data-zone="${esc(key)}">${esc(drop)}</div>` : ''}</div>
  </section>`;
}

function renderBody() {
  if (!state) return;
  const body = $('#body');
  if (!state.deployed) {
    body.innerHTML = undeployedView();
    return;
  }
  if (view === 'agents') body.innerHTML = agentsBoard();
  else if (view === 'payments') body.innerHTML = paymentsBoard();
  else if (view === 'activity') body.innerHTML = activityBoard();
  else if (view === 'controls') body.innerHTML = controlsView();
  else body.innerHTML = recoveryView();
  wireBody();
}

// --- agents -----------------------------------------------------------------

function agentCard(r) {
  const d = r.delegation;
  const p = d.policy;
  const a = r.allowances[0];
  const stage = agentStage(r);
  const last = agentActivity(d.agent)[0];
  const capToday = a ? BigInt(a.spent_today) + BigInt(a.remaining_today) : 0n;
  const used = a ? pct(a.spent_today, capToday) : 0;
  const hot = used >= 75;
  return `<article class="card ${stage === 'active' && hot ? 'alert' : ''}" data-agent="${esc(d.agent)}" ${!state.readOnly && stage !== 'revoked' ? 'draggable="true"' : ''}>
    <div class="card-top">${avatar(p.label)}<span class="card-name">${esc(p.label)}</span><span class="status ${stage}">${stage}</span>
      <button class="kebab" data-menu="${esc(d.agent)}" aria-label="Actions">${icon('dots')}</button></div>
    <div class="amount">${a ? `<b>${fmt(a.max_per_tx)} XLM</b> <span>/ tx · ${fmt(p.assets[0].daily_cap)} / day</span>` : '<span class="muted">no assets</span>'}</div>
    ${a ? `<div class="mini" title="${used}% of today's cap used"><i class="${used >= 100 ? 'full' : hot ? 'hot' : ''}" style="width:${Math.min(used, 100)}%"></i></div>` : ''}
    <hr />
    <div class="note ${last ? '' : 'dim'}">${esc(last ? last.summary : 'No on-chain activity yet.')}</div>
    <div class="card-foot"><span class="tags">${kindNames(p.payment_types).map((k) => `<span class="tag">${KIND_LABEL[k]}</span>`).join('')}</span>
      <span class="ago">${icon('clock')}${esc(last ? ago(atMs(last)) : ago(Number(d.updated_at) * 1000))}</span></div>
  </article>`;
}

function agentsBoard() {
  const f = pref('filter', 'all');
  const sort = pref('sort', 'recent');
  let list = state.agents.filter((r) => matches(r.delegation.policy.label, r.delegation.agent, kindNames(r.delegation.policy.payment_types).join(' ')));
  if (f === 'usable') list = list.filter((r) => agentStage(r) === 'active');
  if (f === 'alerts') list = list.filter((r) => r.allowances.some((a) => pct(a.spent_today, BigInt(a.spent_today) + BigInt(a.remaining_today)) >= 75));
  const spent = (r) => r.allowances.reduce((x, a) => x + BigInt(a.spent_total), 0n);
  list.sort((x, y) =>
    sort === 'name' ? x.delegation.policy.label.localeCompare(y.delegation.policy.label) : sort === 'spend' ? Number(spent(y) - spent(x)) : Number(y.delegation.updated_at) - Number(x.delegation.updated_at),
  );
  const sum = (rs) => `${fmt(rs.reduce((x, r) => x + spent(r), 0n))} XLM`;
  const ro = state.readOnly;
  let cols;
  if (pref('group', 'status') === 'protocol') {
    cols = Object.keys(KIND_BITS).map((k) => {
      const rs = list.filter((r) => r.delegation.policy.payment_types & KIND_BITS[k]);
      return { key: k, name: KIND_LABEL[k], color: KIND_COLOR[k], items: rs.map(agentCard), total: `${rs.length} allowed` };
    });
  } else {
    const def = [
      ['active', 'Active', '#22c55e', 'Resume'],
      ['paused', 'Paused', '#f59e0b', 'Pause'],
      ['expired', 'Expired', '#a3a3ad', null],
      ['revoked', 'Revoked', '#ef4444', 'Revoke'],
    ];
    cols = def.map(([key, name, color, drop]) => {
      const rs = list.filter((r) => agentStage(r) === key);
      return { key, name, color, items: rs.map(agentCard), total: sum(rs), drop: ro ? null : drop };
    });
  }
  const empty = !state.agents.length
    ? `<div class="empty-col" style="flex:0 0 272px;align-self:stretch;display:grid;place-items:center">No agents yet.${ro ? '' : ' Use “New delegation” to grant limited spending power.'}</div>`
    : '';
  return `<div class="board">${cols.map(column).join('')}${empty}</div>`;
}

// --- payments ---------------------------------------------------------------

function paymentCard(e) {
  const r = e.receipt;
  const k = kindOf(r.kind);
  const name = agentLabel(r.agent);
  return `<article class="card" data-tx="${esc(e.txHash)}" data-receipt="${esc(r.id)}">
    <div class="card-top">${avatar(name)}<span class="card-name">${esc(name)}</span><span class="tag">#${esc(r.id)}</span></div>
    <div class="amount"><b>${fmt(r.amount)} XLM</b> <span>→ <span class="mono">${esc(short(r.to))}</span></span></div>
    <hr />
    <div class="note">${esc(KIND_LABEL[k])}${Number(r.session_id) ? ` · session #${esc(r.session_id)}` : ''} · ref <span class="mono">${esc(String(r.reference ?? '').slice(0, 10))}…</span></div>
    <div class="card-foot"><span class="who">${fmt(r.remaining_daily)} left today</span><span class="ago">${icon('clock')}${esc(ago(atMs(e)))}</span></div>
  </article>`;
}

function paymentsBoard() {
  const f = pref('filter', 'all');
  let list = timeline.filter((e) => e.receipt && (f === 'all' || e.receipt.agent === f));
  list = list.filter((e) => matches(e.summary, e.by, e.receipt.to, e.txHash));
  if (pref('sort', 'recent') === 'spend') list.sort((x, y) => Number(BigInt(y.receipt.amount) - BigInt(x.receipt.amount)));
  if (pref('sort', 'recent') === 'name') list.sort((x, y) => agentLabel(x.receipt.agent).localeCompare(agentLabel(y.receipt.agent)));
  const sum = (es) => `${fmt(es.reduce((x, e) => x + BigInt(e.receipt.amount), 0n))} XLM`;
  let cols;
  if (pref('group', 'protocol') === 'agent') {
    const agents = [...new Set(list.map((e) => e.receipt.agent))];
    cols = agents.map((a, i) => {
      const es = list.filter((e) => e.receipt.agent === a);
      return { key: a, name: agentLabel(a), color: PALETTE[i % PALETTE.length][1], items: es.map(paymentCard), total: sum(es) };
    });
  } else {
    cols = Object.keys(KIND_BITS).map((k) => {
      const es = list.filter((e) => kindOf(e.receipt.kind) === k);
      return { key: k, name: KIND_LABEL[k], color: KIND_COLOR[k], items: es.map(paymentCard), total: sum(es) };
    });
  }
  if (!cols.length) return `<div class="board"><div class="empty-col" style="flex:0 0 320px">No payments in the archive or the RPC retention window.</div></div>`;
  return `<div class="board">${cols.map(column).join('')}</div>`;
}

// --- activity ---------------------------------------------------------------

const EVENT_GROUP = (e) => (e.receipt || /session|payment/.test(e.event) ? 'payments' : /agent/.test(e.event) ? 'agents' : /recovery|approver/.test(e.event) ? 'keys' : 'account');
const tagOf = (e) => (e.initiator === 'anyone' ? (/guardian/.test(e.by ?? '') ? 'guardians' : 'anyone') : e.initiator);
const humanize = (s) => String(s ?? '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

function eventCard(e, i) {
  const alert = /FROZEN|RECOVERY INITIATED|revoked/i.test(e.summary) && !/unfrozen/i.test(e.summary);
  const who = tagOf(e);
  return `<article class="card ${alert ? 'alert' : ''}" data-ev="${i}">
    <div class="card-top">${avatar(humanize(e.event))}<span class="card-name">${esc(humanize(e.event))}</span><span class="tag ${who === 'human' ? 'blue' : ''}">${esc(who)}</span></div>
    <hr />
    <div class="note">${esc(e.summary)}</div>
    <div class="card-foot"><span class="who">${esc(e.by ?? `ledger ${e.ledger}`)}</span><span class="ago">${icon('clock')}${esc(ago(atMs(e)))}</span></div>
  </article>`;
}

function activityBoard() {
  const f = pref('filter', 'all');
  const idx = timeline.map((e, i) => [e, i]).filter(([e]) => matches(e.summary, e.by, e.event, e.txHash));
  const filtered = idx.filter(([e]) => f === 'all' || (f === 'payments' ? EVENT_GROUP(e) === 'payments' : EVENT_GROUP(e) !== 'payments'));
  const CAP = 80;
  let cols;
  if (pref('group', 'initiator') === 'type') {
    const def = [['payments', 'Payments', '#22c55e'], ['agents', 'Delegations', '#a855f7'], ['account', 'Account controls', '#f59e0b'], ['keys', 'Keys & recovery', '#ec4899']];
    cols = def.map(([key, name, color]) => {
      const es = filtered.filter(([e]) => EVENT_GROUP(e) === key);
      return { key, name, color, items: es.slice(0, CAP).map(([e, i]) => eventCard(e, i)), total: `${es.length} events` };
    });
  } else {
    const def = [['human', 'Human', '#3b82f6'], ['agent', 'Agent', '#a855f7'], ['anyone', 'Guardians & anyone', '#ec4899']];
    cols = def.map(([key, name, color]) => {
      const es = filtered.filter(([e]) => e.initiator === key);
      return { key, name, color, items: es.slice(0, CAP).map(([e, i]) => eventCard(e, i)), total: `${es.length} events` };
    });
  }
  return `<div class="board">${cols.map(column).join('')}</div>`;
}

// --- controls ---------------------------------------------------------------

function meter(label, spent, cap) {
  const p = pct(spent, cap);
  return `<div class="meter"><div class="mt"><span>${esc(label)}</span><b>${fmt(spent)} / ${fmt(cap)}</b></div><div class="bar"><i style="width:${Math.min(p, 100)}%;${p >= 100 ? 'background:var(--red)' : p >= 75 ? 'background:var(--amber)' : ''}"></i></div></div>`;
}

function controlsView() {
  const s = state;
  const p = s.policy;
  const l = s.accountLimit;
  const approvers = s.approvers
    .map((a) => {
      const keys = [a.pq_level ? `ML-DSA-${a.pq_level}` : null, a.ed25519 ? 'Ed25519' : null].filter(Boolean);
      return `<li>${avatar(a.label, 'round')}<span>#${a.id} ${esc(a.label)} <span class="muted">w${a.weight}</span></span><span class="r tags">${keys.map((k) => `<span class="tag ${k.startsWith('ML') ? 'blue' : ''}">${k}</span>`).join('')}</span></li>`;
    })
    .join('');
  const agentOpts = s.agents.map((r) => `<option value="${esc(r.delegation.agent)}">${esc(r.delegation.policy.label)}</option>`).join('');
  const dep = s.deployment ?? {};
  return `<div class="grid2">
    <section class="panel">
      <h3>Signature policy</h3><p class="sub">Each action class needs its own approver weight and signature mode.</p>
      <dl class="kv">
        <dt>Admin ops</dt><dd>${p.admin_threshold} weight · ${MODES[p.admin_mode]}</dd>
        <dt>Delegations</dt><dd>${p.delegate_threshold} weight · ${MODES[p.admin_mode]}</dd>
        <dt>Human spend</dt><dd>${p.spend_threshold} weight · ${MODES[p.spend_mode]}</dd>
        <dt>Freeze / revoke</dt><dd>any single approver, either scheme</dd>
      </dl>
      <h3 style="margin-top:18px">Approvers</h3>
      <ul class="list">${approvers}</ul>
    </section>

    <section class="panel">
      <h3>Account limits</h3><p class="sub">Bind agents and single-approver human spends. An admin quorum can escalate past them.</p>
      ${l ? meter(`Spent this ${dur(l.window_secs)} window`, s.accountUsage?.amount ?? 0, l.per_window) : '<p class="muted">No account-wide limit.</p>'}
      <dl class="kv" style="margin-top:12px">
        <dt>Per transaction</dt><dd>${l ? `${fmt(l.per_tx)} XLM` : 'unlimited'}</dd>
        <dt>Velocity</dt><dd>${s.velocity ? `${s.velocityUsage?.count ?? 0} / ${s.velocity.max_txs} payments per ${dur(s.velocity.window_secs)}` : 'unlimited'}</dd>
      </dl>
      <form class="form rw" id="limit-form" style="margin-top:16px">
        <div class="fr">
          <label>Per tx<input name="perTx" inputmode="decimal" placeholder="${l ? fmt(l.per_tx).replace(/,/g, '') : '50'}" /></label>
          <label>Per window<input name="perWindow" inputmode="decimal" placeholder="${l ? fmt(l.per_window).replace(/,/g, '') : '100'}" /></label>
          <label>Window<input name="window" value="${l ? dur(l.window_secs) : '1d'}" /></label>
        </div>
        <div class="foot"><button class="btn sm" type="button" id="limit-clear">Clear limit</button><button class="btn sm solid" type="submit">Set limit</button></div>
      </form>
      <form class="form rw" id="velocity-form" style="margin-top:12px">
        <div class="fr">
          <label>Max payments<input name="maxTxs" inputmode="numeric" placeholder="${s.velocity?.max_txs ?? 30}" /></label>
          <label>Window<input name="window" value="${s.velocity ? dur(s.velocity.window_secs) : '1h'}" /></label>
        </div>
        <div class="foot"><button class="btn sm" type="button" id="velocity-clear">Clear velocity</button><button class="btn sm solid" type="submit">Set velocity</button></div>
      </form>
    </section>

    <section class="panel">
      <h3>Policy dry-run</h3><p class="sub">Simulates <code>can_pay</code> on-chain: the same checks the account runs at signing time.</p>
      <form class="form" id="canpay-form">
        <div class="fr">
          <label>Agent<select name="agent">${agentOpts}</select></label>
          <label>Type<select name="kind"><option value="x402">x402</option><option value="transfer">transfer</option><option value="mpp-charge">MPP charge</option><option value="mpp-session">MPP session</option></select></label>
        </div>
        <div class="fr">
          <label class="grow">Recipient<input name="to" class="mono" placeholder="G… or C…" value="${esc(s.agents[0]?.delegation.policy.recipients[0] ?? '')}" required /></label>
          <label>Amount<input name="amount" inputmode="decimal" value="1" required /></label>
        </div>
        <div class="foot"><span></span><button class="btn sm solid" type="submit">Check</button></div>
        <div id="canpay-out"></div>
      </form>
    </section>

    <section class="panel">
      <h3>Emergency stop</h3><p class="sub">Freezing blocks every agent and human spend. Any one approver can freeze; unfreezing needs the admin quorum.</p>
      <dl class="kv"><dt>State</dt><dd>${s.freeze ? `<span class="status revoked">frozen</span> ${esc(s.freeze.reason)}` : '<span class="status active">active</span>'}</dd></dl>
      <div class="actions rw" style="margin-top:14px">
        ${s.freeze ? `<button class="btn" data-global="unfreeze">Unfreeze account</button>` : `<button class="btn danger" data-global="freeze">${icon('snow')}Freeze account</button>`}
      </div>
      <h3 style="margin-top:20px">Deployment</h3>
      <dl class="kv" style="margin-top:8px">
        <dt>Contract</dt><dd><a class="mono" href="${s.explorer}/contract/${s.contractId}" target="_blank" rel="noopener">${esc(short(s.contractId))}</a></dd>
        <dt>Asset</dt><dd class="mono">${esc(short(s.token))} (XLM)</dd>
        ${dep.wasmHash ? `<dt>WASM</dt><dd class="mono" title="${esc(dep.wasmHash)}">${esc(dep.wasmHash.slice(0, 16))}…</dd>` : ''}
        ${dep.deployTx ? `<dt>Deploy tx</dt><dd><a class="mono" href="${s.explorer}/tx/${dep.deployTx}" target="_blank" rel="noopener">${esc(short(dep.deployTx))}</a></dd>` : ''}
      </dl>
    </section>
  </div>`;
}

function recoveryView() {
  const s = state;
  const r = s.recovery;
  if (!r) return `<div class="grid2"><section class="panel"><h3>Post-quantum recovery</h3><p class="muted">No guardians configured.</p></section></div>`;
  let pending = `<p class="muted">No recovery in progress.</p>`;
  if (s.pending) {
    const at = Number(s.pending.executable_at);
    const total = Number(r.delay_secs);
    const left = Math.max(0, at - Date.now() / 1000);
    const p = total ? Math.min(100, ((total - left) / total) * 100) : 100;
    pending = `<div class="verdict">${s.pending.request.approvers.length} new approver(s) proposed by guardians.</div>
      <div class="timelock"><i id="tl-bar" style="width:${p}%"></i></div>
      <div class="hint" id="tl-text">${left > 0 ? `Executable in ${Math.ceil(left)}s` : 'Timelock elapsed: executable now'}</div>`;
  }
  const guardians = r.guardian_labels
    .map((g, i) => `<li>${avatar(g, 'round')}<span>${esc(g)}</span><span class="r mono muted">${esc(hex(r.guardian_key_ids?.[i] ?? '').slice(0, 12))}…</span></li>`)
    .join('');
  return `<div class="grid2">
    <section class="panel">
      <h3>Guardians</h3><p class="sub">Guardians hold ML-DSA keys only and sign the recovery digest (context <code>grypt:recovery:v1</code>).</p>
      <dl class="kv"><dt>Threshold</dt><dd>${r.threshold} of ${r.guardian_labels.length} ML-DSA signatures</dd><dt>Timelock</dt><dd>${dur(r.delay_secs)}</dd><dt>Nonce</dt><dd>${esc(r.nonce)}</dd></dl>
      <ul class="list" style="margin-top:12px">${guardians}</ul>
    </section>
    <section class="panel">
      <h3>Recovery request</h3><p class="sub">Finalizing replaces the approver set and revokes every agent. Any single approver can cancel during the timelock.</p>
      ${pending}
      <div class="actions rw" style="margin-top:16px">
        <button class="btn" data-rec="initiate" ${s.pending ? 'disabled' : ''}>Guardians: initiate</button>
        <button class="btn" data-rec="cancel" ${s.pending ? '' : 'disabled'}>Cancel (1 approver)</button>
        <button class="btn solid" data-rec="finalize" ${s.pending && Number(s.pending.executable_at) <= Date.now() / 1000 ? '' : 'disabled'}>Finalize</button>
      </div>
    </section>
  </div>`;
}

// ---------------------------------------------------------------------------
// interactions
// ---------------------------------------------------------------------------

function wireBody() {
  const body = $('#body');
  $$('.card[data-agent]', body).forEach((c) => c.addEventListener('click', (e) => !e.target.closest('.kebab') && openAgent(c.dataset.agent)));
  $$('.card[data-receipt]', body).forEach((c) => c.addEventListener('click', () => openPayment(c.dataset.tx, c.dataset.receipt)));
  $$('.card[data-ev]', body).forEach((c) => c.addEventListener('click', () => openEvent(timeline[Number(c.dataset.ev)])));
  $$('[data-menu]', body).forEach((b) => b.addEventListener('click', (e) => (e.stopPropagation(), openMenu(b, b.dataset.menu))));
  $$('[data-global]', body).forEach((b) => b.addEventListener('click', () => globalAction(b.dataset.global, b)));
  $$('[data-rec]', body).forEach((b) => b.addEventListener('click', () => recoveryAction(b.dataset.rec, b)));
  wireDrag(body);

  const lf = $('#limit-form', body);
  if (lf) {
    lf.addEventListener('submit', (ev) => {
      ev.preventDefault();
      act('limit.set', { perTx: lf.perTx.value || lf.perTx.placeholder, perWindow: lf.perWindow.value || lf.perWindow.placeholder, window: lf.window.value }, $('[type=submit]', lf)).catch(() => {});
    });
    $('#limit-clear', body).addEventListener('click', (e) => act('limit.set', { clear: true }, e.currentTarget).catch(() => {}));
    const vf = $('#velocity-form', body);
    vf.addEventListener('submit', (ev) => {
      ev.preventDefault();
      act('velocity.set', { maxTxs: vf.maxTxs.value || vf.maxTxs.placeholder, window: vf.window.value }, $('[type=submit]', vf)).catch(() => {});
    });
    $('#velocity-clear', body).addEventListener('click', (e) => act('velocity.set', { clear: true }, e.currentTarget).catch(() => {}));
  }
  const cp = $('#canpay-form', body);
  if (cp) {
    if (body.dataset.cpAgent) cp.agent.value = body.dataset.cpAgent;
    cp.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const out = $('#canpay-out');
      out.className = 'verdict';
      out.textContent = 'Simulating can_pay…';
      try {
        const r = await api('/api/action/agent.canPay', { agent: cp.agent.value, to: cp.to.value.trim(), amount: cp.amount.value, kind: cp.kind.value });
        out.className = `verdict ${r.decision.allowed ? 'ok' : 'no'}`;
        out.innerHTML = r.decision.allowed ? `<b>ALLOWED</b> · ${fmt(r.decision.remaining_daily)} XLM left today${r.decision.remaining_total != null ? `, ${fmt(r.decision.remaining_total)} lifetime` : ''}` : `<b>BLOCKED</b> · ${esc(r.explanation)}`;
      } catch (e) {
        out.className = 'verdict no';
        out.textContent = e.message;
      }
    });
  }
}

const TRANSITIONS = { active: { paused: 'pause', revoked: 'revoke' }, paused: { active: 'resume', revoked: 'revoke' }, expired: { revoked: 'revoke', paused: 'pause' } };

function wireDrag(body) {
  let dragAgent = null;
  let from = null;
  $$('.card[draggable=true]', body).forEach((c) => {
    c.addEventListener('dragstart', (e) => {
      dragAgent = c.dataset.agent;
      from = c.closest('[data-col]').dataset.col;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragAgent);
      requestAnimationFrame(() => {
        c.classList.add('dragging');
        document.body.classList.add('dragging');
        $$('.dropzone', body).forEach((z) => (z.style.display = TRANSITIONS[from]?.[z.dataset.zone] ? '' : 'none'));
      });
    });
    c.addEventListener('dragend', () => {
      c.classList.remove('dragging');
      document.body.classList.remove('dragging');
      $$('.dropzone', body).forEach((z) => (z.style.display = '', z.classList.remove('hot')));
      $$('.cards', body).forEach((z) => z.classList.remove('drop-on'));
    });
  });
  $$('.cards[data-drop]', body).forEach((zone) => {
    const to = zone.dataset.drop;
    zone.addEventListener('dragover', (e) => {
      if (!dragAgent || !TRANSITIONS[from]?.[to]) return;
      e.preventDefault();
      zone.classList.add('drop-on');
      $('.dropzone', zone)?.classList.add('hot');
    });
    zone.addEventListener('dragleave', (e) => {
      if (zone.contains(e.relatedTarget)) return;
      zone.classList.remove('drop-on');
      $('.dropzone', zone)?.classList.remove('hot');
    });
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      const op = TRANSITIONS[from]?.[to];
      const agent = dragAgent;
      dragAgent = null;
      if (!op) return;
      agentAction(op, agent);
    });
  });
}

function agentAction(op, agent, button) {
  const label = agentLabel(agent);
  if (op === 'edit') return openDelegate(agent);
  if (op === 'revoke' && !confirm(`Revoke ${label} immediately? Any single approver can do this; it cannot be undone (re-grant creates a new delegation).`)) return;
  if (op === 'pause' && !confirm(`Pause ${label}? Its payments are refused until an approver resumes it.`)) return;
  act(`agent.${op}`, { agent }, button).catch(() => {});
}

function globalAction(op, button) {
  if (op === 'freeze') {
    const reason = prompt('Freeze reason (recorded on-chain):', 'suspicious agent behaviour');
    if (reason !== null) act('freeze', { reason }, button).catch(() => {});
  } else act('unfreeze', {}, button).catch(() => {});
}

function recoveryAction(op, button) {
  if (op === 'initiate' && !confirm('Simulate guardians proposing a fresh ML-DSA-65 approver set? Agents are revoked when it is finalized.')) return;
  if (op === 'finalize' && !confirm('Finalize recovery? The approver set is replaced by the recovered keys.')) return;
  act(`recovery.${op}`, {}, button).catch(() => {});
}

$('#freeze-btn').addEventListener('click', (e) => globalAction('freeze', e.currentTarget));
$('#unfreeze-btn').addEventListener('click', (e) => globalAction('unfreeze', e.currentTarget));
$('#new-btn').addEventListener('click', () => openDelegate(null));

// --- kebab menu ---------------------------------------------------------------

function openMenu(anchor, agent) {
  const r = state.agents.find((x) => x.delegation.agent === agent);
  const st = agentStage(r);
  const items = [['open', 'Open details']];
  if (!state.readOnly) {
    if (st === 'active' || st === 'expired') items.push(['pause', 'Pause']);
    if (st === 'paused') items.push(['resume', 'Resume']);
    items.push(['edit', st === 'revoked' ? 'Re-grant' : 'Modify policy']);
  }
  items.push(['dryrun', 'Dry-run a payment'], ['explorer', 'View on explorer']);
  if (!state.readOnly && st !== 'revoked') items.push(['revoke', 'Revoke now']);
  const m = $('#menu');
  m.innerHTML = items.map(([k, l]) => `<button data-k="${k}" class="${k === 'revoke' ? 'danger' : ''}">${esc(l)}</button>`).join('');
  m.hidden = false;
  const b = anchor.getBoundingClientRect();
  m.style.top = `${Math.min(b.bottom + 6, innerHeight - m.offsetHeight - 10)}px`;
  m.style.left = `${Math.max(10, b.right - m.offsetWidth)}px`;
  $$('button', m).forEach((btn) =>
    btn.addEventListener('click', () => {
      closeMenu();
      const k = btn.dataset.k;
      if (k === 'open') openAgent(agent);
      else if (k === 'explorer') window.open(`${state.explorer}/account/${agent}`, '_blank', 'noopener');
      else if (k === 'dryrun') {
        $('#body').dataset.cpAgent = agent;
        location.hash = '#controls';
      } else agentAction(k, agent);
    }),
  );
}
function closeMenu() {
  $('#menu').hidden = true;
}
document.addEventListener('click', (e) => !e.target.closest('#menu') && closeMenu());

// --- drawer -----------------------------------------------------------------

function openDrawer(head, bodyHtml) {
  $('#drawer-h').innerHTML = `${head}<button class="btn sm x" id="drawer-x" aria-label="Close">${icon('x')}</button>`;
  $('#drawer-b').innerHTML = bodyHtml;
  $('#drawer').dataset.agent = '';
  $('#drawer').classList.add('on');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#scrim').classList.add('on');
  $('#drawer-x').addEventListener('click', closeDrawer);
}
function closeDrawer() {
  $('#drawer').classList.remove('on');
  $('#drawer').setAttribute('aria-hidden', 'true');
  $('#scrim').classList.remove('on');
  $('#drawer').dataset.agent = '';
}
$('#scrim').addEventListener('click', closeDrawer);

const feedItem = (e) => `<li><span class="t">${esc(ago(atMs(e)))}</span><span>${esc(e.summary)} <a href="${state.explorer}/tx/${e.txHash}" target="_blank" rel="noopener" class="muted">${icon('ext')}</a></span></li>`;

function openAgent(agent) {
  const r = state.agents.find((x) => x.delegation.agent === agent);
  if (!r) return;
  const d = r.delegation;
  const p = d.policy;
  const st = agentStage(r);
  const local = state.labels[d.agent];
  const recips = p.any_recipient ? 'any recipient' : p.recipients.map((x) => `<span class="mono" title="${esc(x)}">${esc(short(x))}</span>`).join(', ') || 'none';
  const meters = r.allowances
    .map(
      (a) =>
        meter(`Today · resets ${ago(Number(a.window_resets_at) * 1000)}`, a.spent_today, BigInt(a.spent_today) + BigInt(a.remaining_today)) +
        '<div style="height:10px"></div>' +
        meter('Lifetime', a.spent_total, BigInt(a.spent_total) + BigInt(a.remaining_total)),
    )
    .join('');
  const feed = agentActivity(agent).slice(0, 12);
  openDrawer(
    `${avatar(p.label, 'lg')}<div><h2>${esc(p.label)}</h2><div class="row" style="gap:6px;margin-top:3px"><span class="status ${st}">${st}</span><span class="muted mono">${esc(short(d.agent))}</span><span class="muted">v${d.version}</span></div></div>`,
    `<section><h4>Allowance</h4>${meters}</section>
     <section><h4>Policy</h4><dl class="kv">
       ${local && local !== p.label ? `<dt>Local key</dt><dd>${esc(local)}</dd>` : ''}
       <dt>Max per tx</dt><dd>${r.allowances.map((a) => `${fmt(a.max_per_tx)} XLM`).join(', ')}</dd>
       <dt>Daily / total</dt><dd>${p.assets.map((a) => `${fmt(a.daily_cap)} / ${fmt(a.total_cap)} XLM`).join(', ')}</dd>
       <dt>Payments today</dt><dd>${r.txs_today}${p.max_txs_per_day ? ` / ${p.max_txs_per_day}` : ''} <span class="muted">(${r.txs_total} total)</span></dd>
       <dt>Payment types</dt><dd class="tags">${kindNames(p.payment_types).map((k) => `<span class="tag">${KIND_LABEL[k]}</span>`).join('')}</dd>
       <dt>Recipients</dt><dd>${recips}</dd>
       <dt>Valid</dt><dd>${Number(p.valid_from) ? `${esc(when(p.valid_from))} → ` : ''}${esc(when(p.valid_until))}</dd>
       <dt>Policy hash</dt><dd class="mono" title="sha256 of the policy XDR, stored on-chain">${esc(hex(d.policy_hash).slice(0, 24))}…</dd>
       <dt>Granted</dt><dd>${esc(when(d.created_at))}</dd>
     </dl></section>
     <section class="rw"><h4>Actions</h4><div class="actions" id="agent-actions">
       ${st === 'active' || st === 'expired' ? `<button class="btn sm" data-op="pause">Pause</button>` : ''}
       ${st === 'paused' ? `<button class="btn sm" data-op="resume">Resume</button>` : ''}
       <button class="btn sm primary" data-op="edit">${st === 'revoked' ? 'Re-grant' : 'Modify policy'}</button>
       ${st !== 'revoked' ? `<button class="btn sm danger" data-op="revoke">Revoke now</button>` : ''}
     </div></section>
     <section><h4>Recent activity</h4>${feed.length ? `<ul class="feed">${feed.map(feedItem).join('')}</ul>` : '<p class="muted">No activity in the archive or RPC window.</p>'}</section>
     <a class="btn sm" href="${state.explorer}/account/${d.agent}" target="_blank" rel="noopener" style="align-self:flex-start">${icon('ext')}View agent on explorer</a>`,
  );
  $('#drawer').dataset.agent = agent;
  $$('#agent-actions [data-op]').forEach((b) => b.addEventListener('click', () => agentAction(b.dataset.op, agent, b)));
}

function openPayment(tx, id) {
  const e = timeline.find((x) => x.txHash === tx && x.receipt?.id === id);
  if (!e) return;
  const r = e.receipt;
  const name = agentLabel(r.agent);
  openDrawer(
    `${avatar(name, 'lg')}<div><h2>${fmt(r.amount)} XLM</h2><div class="muted">receipt #${esc(r.id)} · ${esc(KIND_LABEL[kindOf(r.kind)])}</div></div>`,
    `<section><h4>Receipt (stored on-chain)</h4><dl class="kv">
      <dt>Agent</dt><dd>${esc(name)} <span class="mono muted">${esc(short(r.agent))}</span></dd>
      <dt>Recipient</dt><dd class="mono">${esc(short(r.to))}</dd>
      <dt>Protocol</dt><dd>${esc(KIND_LABEL[kindOf(r.kind)])}</dd>
      ${Number(r.session_id) ? `<dt>Session</dt><dd>#${esc(r.session_id)}</dd>` : ''}
      <dt>Reference</dt><dd class="mono" style="word-break:break-all">${esc(r.reference)}</dd>
      <dt>Left today</dt><dd>${fmt(r.remaining_daily)} XLM</dd>
      <dt>Left lifetime</dt><dd>${fmt(r.remaining_total)} XLM</dd>
      <dt>Time</dt><dd>${esc(new Date(atMs(e)).toLocaleString())}</dd>
      <dt>Ledger</dt><dd>${esc(e.ledger)}</dd>
    </dl></section>
    <a class="btn sm" href="${state.explorer}/tx/${e.txHash}" target="_blank" rel="noopener" style="align-self:flex-start">${icon('ext')}View transaction</a>`,
  );
}

function openEvent(e) {
  if (!e) return;
  if (e.receipt) return openPayment(e.txHash, e.receipt.id);
  openDrawer(
    `${avatar(humanize(e.event), 'lg')}<div><h2>${esc(humanize(e.event))}</h2><div class="muted">${esc(tagOf(e))} action · ledger ${esc(e.ledger)}</div></div>`,
    `<section><h4>Summary</h4><p style="margin:0">${esc(e.summary)}</p></section>
     <section><h4>Details</h4><dl class="kv">
       <dt>Initiator</dt><dd>${esc(tagOf(e))}</dd>
       ${e.by ? `<dt>Signed by</dt><dd>${esc(e.by)}</dd>` : ''}
       <dt>Time</dt><dd>${esc(new Date(atMs(e)).toLocaleString())}</dd>
       <dt>Transaction</dt><dd class="mono">${esc(short(e.txHash))}</dd>
     </dl></section>
     <a class="btn sm" href="${state.explorer}/tx/${e.txHash}" target="_blank" rel="noopener" style="align-self:flex-start">${icon('ext')}View transaction</a>`,
  );
}

// --- delegate form (drawer) ---------------------------------------------------

function openDelegate(agent) {
  const r = agent ? state.agents.find((x) => x.delegation.agent === agent) : null;
  const mode = r && STATUS[r.delegation.status] !== 'revoked' ? 'update' : 'grant';
  const title = r ? (mode === 'update' ? `Modify ${r.delegation.policy.label}` : `Re-grant ${r.delegation.policy.label}`) : 'New delegation';
  openDrawer(`${avatar(r?.delegation.policy.label ?? 'new', 'lg')}<div><h2>${esc(title)}</h2><div class="muted">Signed by the approvers selected in the sidebar</div></div>`, '');
  const f = $('#tpl-delegate').content.firstElementChild.cloneNode(true);
  $('#drawer-b').append(f);
  f.dataset.mode = mode;
  $('#delegate-submit', f).textContent = mode === 'update' ? 'Sign & update policy' : 'Sign & delegate';
  const sel = $('#agent-select', f);
  const opts = state.local.agents.map((a) => `<option value="${esc(a.address)}">${esc(a.label)} (${esc(short(a.address))})</option>`).join('');
  sel.innerHTML = `<option value="__new">+ new agent key…</option>${opts}<option value="__addr">external address…</option>`;
  if (agent) {
    if (![...sel.options].some((o) => o.value === agent)) sel.insertAdjacentHTML('beforeend', `<option value="${esc(agent)}">${esc(short(agent))}</option>`);
    sel.value = agent;
    sel.disabled = true;
  } else sel.value = state.local.agents.length ? state.local.agents[0].address : '__new';

  if (r) {
    const p = r.delegation.policy;
    const a = p.assets[0];
    const plain = (v) => fmt(v).replace(/,/g, '');
    f.label.value = p.label;
    f.maxPerTx.value = plain(a.max_per_tx);
    f.daily.value = plain(a.daily_cap);
    f.total.value = plain(a.total_cap);
    f.maxTxs.value = p.max_txs_per_day;
    f.recipients.value = p.recipients.join(', ');
    f.anyRecipient.checked = p.any_recipient;
    $$('[name=kinds]', f).forEach((cb) => (cb.checked = !!(p.payment_types & KIND_BITS[cb.value])));
    const left = Number(p.valid_until) - Date.now() / 1000;
    f.expires.value = Number(p.valid_until) ? `${Math.max(1, Math.round(left / 86400))}d` : '';
  } else {
    f.label.value = state.local.agents.find((x) => x.address === sel.value)?.label ?? '';
    const merchant = state.agents.flatMap((x) => x.delegation.policy.recipients)[0];
    if (merchant) f.recipients.value = merchant;
  }

  const sync = () => {
    const v = sel.value;
    const lbl = $('#new-agent-label', f);
    lbl.hidden = v !== '__new' && v !== '__addr';
    $('#fund-agent-label', f).hidden = v !== '__new' || NETWORK === 'testnet';
    $('span', lbl).textContent = v === '__addr' ? 'Agent address (G… or C…)' : 'New agent label';
    f.newLabel.placeholder = v === '__addr' ? 'G…' : 'research-bot';
  };
  sel.addEventListener('change', () => {
    sync();
    const a = state.local.agents.find((x) => x.address === sel.value);
    if (a) f.label.value = a.label;
  });
  sync();

  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#delegate-submit', f);
    let target = sel.value;
    try {
      if (target === '__new') {
        const label = f.newLabel.value.trim() || f.label.value.trim();
        const created = await act('agent.create', { label, fund: NETWORK === 'testnet' ? 0 : f.fundXlm.value.trim() }, btn);
        target = created.address;
      } else if (target === '__addr') target = f.newLabel.value.trim();
      await act(
        mode === 'update' ? 'agent.update' : 'agent.grant',
        {
          agent: target,
          label: f.label.value.trim(),
          maxPerTx: f.maxPerTx.value.trim(),
          daily: f.daily.value.trim(),
          total: f.total.value.trim(),
          maxTxs: Number(f.maxTxs.value || 0),
          recipients: f.recipients.value.split(','),
          anyRecipient: f.anyRecipient.checked,
          kinds: $$('[name=kinds]:checked', f).map((c) => c.value),
          expires: f.expires.value.trim(),
        },
        btn,
      );
      closeDrawer();
    } catch {
      /* toast already shown */
    }
  });
}

// ---------------------------------------------------------------------------
// data loop
// ---------------------------------------------------------------------------

async function refresh() {
  if (!networkInfo.length) {
    api('/api/networks')
      .then((n) => {
        networkInfo = n;
        renderNetSwitch();
      })
      .catch(() => {});
  }
  const net = NETWORK;
  const [o, h] = await Promise.allSettled([api('/api/overview'), api('/api/history')]);
  if (o.status === 'fulfilled') state = o.value;
  else {
    const msg = o.reason?.message ?? 'unknown error';
    const hint = /token/.test(msg) ? 'Open the URL printed by <code>npm run dashboard</code> (it carries the session token).' : esc(msg);
    if (!state) $('#body').innerHTML = `<div class="skeleton">Could not load the account.<br/><span class="hint">${hint}</span></div>`;
    toast('Could not load account', hint, 'bad', 20000);
    return;
  }
  if (net !== NETWORK) return; // switched networks while loading
  if (h.status === 'fulfilled') timeline = h.value;
  renderShell();
  const openAgentId = $('#drawer').dataset.agent;
  if (document.activeElement?.closest?.('form')) return; // don't clobber a form being edited
  setView(location.hash.slice(1) || view);
  if (openAgentId && $('#drawer').classList.contains('on')) openAgent(openAgentId);
}

renderNetSwitch();
refresh();
setInterval(refresh, 20000);
setInterval(() => {
  if (!state?.pending || view !== 'recovery') return;
  const left = Math.max(0, Number(state.pending.executable_at) - Date.now() / 1000);
  const total = Number(state.recovery.delay_secs) || 1;
  const bar = $('#tl-bar');
  if (bar) bar.style.width = `${Math.min(100, ((total - left) / total) * 100)}%`;
  const txt = $('#tl-text');
  if (txt) txt.textContent = left > 0 ? `Executable in ${Math.ceil(left)}s` : 'Timelock elapsed: executable now';
  const fin = $('[data-rec=finalize]');
  if (fin && left <= 0) fin.disabled = false;
}, 1000);
