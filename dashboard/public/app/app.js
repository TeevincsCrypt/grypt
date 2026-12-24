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
// accounts held in this browser (no terminal needed)
// ---------------------------------------------------------------------------

// A local signing server (`npm run dashboard`, with a token) uses its own
// keystore. Everywhere else visitors can create an account whose keys are
// generated and encrypted in the browser (web/ → /app/web/grypt-web.js).
const BROWSER_OK = !TOKEN;
const hasLocalVault = (n) => !!localStorage.getItem(`grypt-vault:${n}`);
const defaultAccount = (n) => localStorage.getItem(`grypt-acct:${n}`) ?? (hasLocalVault(n) || n === 'mainnet' ? 'mine' : 'demo');
let ACCOUNT = !BROWSER_OK ? 'demo' : ['mine', 'demo'].includes(params.get('account')) ? params.get('account') : defaultAccount(NETWORK);
let gateBusy = false;
let webP = null;
const webMod = () => (webP ??= import('/app/web/grypt-web.js'));
const cap = (s) => `${s[0].toUpperCase()}${s.slice(1)}`;

function download(name, data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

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
  if (ACCOUNT === 'mine' && path !== '/api/networks') return browserApi(path, body);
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

/** Same endpoints as the server, answered in the browser for "My account". */
async function browserApi(path, body) {
  const w = await webMod();
  if (path.startsWith('/api/overview')) return w.overview(NETWORK);
  if (path.startsWith('/api/history')) return w.history(NETWORK);
  const m = /^\/api\/action\/([\w.]+)$/.exec(path);
  if (m) return w.action(NETWORK, m[1], body ?? {});
  throw new Error(`unknown endpoint ${path}`);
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
  const live = state?.deployed !== false && !state?.gate;
  $('#title').textContent = state?.gate ? (state.gate === 'create' ? 'Create your account' : 'Unlock your account') : live ? cfg.title : `Set up ${NETWORK}`;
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
  if (BROWSER_OK) ACCOUNT = defaultAccount(n);
  renderAcctSwitch();
  const u = new URL(location.href);
  u.searchParams.set('network', n);
  if (BROWSER_OK) u.searchParams.set('account', ACCOUNT);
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
      ${BROWSER_OK ? `<p style="margin:12px 0 0"><a class="btn solid sm" href="#" data-acct-link="mine">Create an account in your browser</a> <span class="hint">No terminal needed.</span></p>` : ''}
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
  if (s.gate) return renderGateShell();
  if (!s.deployed) return renderUndeployedShell();
  document.body.classList.remove('undeployed');
  document.body.classList.toggle('readonly', !!s.readOnly);
  $('#acct-net').textContent = `${cap(s.network)}${s.browser ? ' · your account' : s.readOnly ? ' · demo, read-only' : ' · signing'}`;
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
  if (s.browser && !s.browser.backedUpAt) banners.push(`<div class="banner frozen">${icon('key')}<span><b>Save a backup</b>: your keys exist only in this browser. If you clear it or lose this device, the account is gone. <button class="btn sm" data-key="backup">Download backup</button></span></div>`);
  if (s.readOnly) banners.push(`<div class="banner">${icon('key')}<span>You're viewing the public demo account (read-only, live on testnet). ${BROWSER_OK ? `Want your own? <a href="#" data-acct-link="mine"><u>Create one in your browser</u></a>: it takes about 20 seconds, no install.` : 'Signing runs locally with <code>npm run dashboard</code>.'}</span></div>`);
  $('#banners').innerHTML = banners.join('');
  $('#banners').style.cssText = banners.length ? 'display:flex;flex-direction:column;gap:8px;padding:12px 0' : '';
  $$('#banners [data-acct-link]').forEach((a) => a.addEventListener('click', (e) => (e.preventDefault(), switchAccount(a.dataset.acctLink))));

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

// --- "My account": create / unlock (keys in this browser) ---------------------

function renderAcctSwitch() {
  const el = $('#acctswitch');
  el.hidden = !BROWSER_OK;
  $$('[data-acct]', el).forEach((b) => b.classList.toggle('on', b.dataset.acct === ACCOUNT));
}

function switchAccount(a) {
  if (a === ACCOUNT) return;
  ACCOUNT = a;
  localStorage.setItem(`grypt-acct:${NETWORK}`, a);
  const u = new URL(location.href);
  u.searchParams.set('account', a);
  history.replaceState(null, '', u.pathname + u.search + u.hash);
  state = null;
  timeline = [];
  closeDrawer();
  $('#body').innerHTML = `<div class="skeleton">Loading…</div>`;
  renderAcctSwitch();
  refresh();
}
$$('#acctswitch [data-acct]').forEach((b) => b.addEventListener('click', () => switchAccount(b.dataset.acct)));

function renderGateShell() {
  const s = state;
  document.body.classList.remove('readonly');
  document.body.classList.add('undeployed');
  $('#acct-net').textContent = `${cap(s.network)} · ${s.gate === 'create' ? 'no account yet' : 'locked'}`;
  $('#acct-id').textContent = s.info?.contractId ? short(s.info.contractId) : 'your account';
  $('#acct-id').title = s.info?.contractId ?? '';
  const n = networkInfo.find((x) => x.name === s.network);
  if (s.info?.contractId && n) $('#acct-link').href = `${n.explorer}/contract/${s.info.contractId}`;
  else $('#acct-link').removeAttribute('href');
  $('#freeze-btn').hidden = true;
  $('#unfreeze-btn').hidden = true;
  ['#n-agents', '#n-payments', '#n-activity', '#n-recovery'].forEach((id) => ($(id).textContent = ''));
  $('#side-agents').innerHTML = `<p class="side-note">${s.gate === 'create' ? 'Your agents appear here once the account exists.' : 'Unlock to see your agents.'}</p>`;
  $('#signer-list').innerHTML = '';
  $('#signer-list').dataset.sig = '';
  $('#stats').innerHTML = `<span class="stat"><span class="live" style="background:var(--green)"></span>${esc(s.network)}</span><span class="stat">${icon('key')}Keys stay in this browser</span>`;
  $('#banners').innerHTML = '';
  $('#banners').style.cssText = '';
  $('#side-note').innerHTML = `Keys are created and encrypted on this device; only signed transactions leave it. <a href="/guide/">Guide</a>`;
}

const CREATE_STEPS = (main) => [
  ['protocol', 'Check the network supports post-quantum signatures'],
  ['keys', 'Create and encrypt your keys'],
  ['operator', main ? 'Check the wallet that pays fees' : 'Get free testnet XLM for fees'],
  ['code', 'Find the Grypt contract code on-chain'],
  ['deploy', 'Deploy your account'],
  ['fund', 'Move XLM into the account'],
];

function createView() {
  const net = NETWORK;
  const main = net === 'mainnet';
  const ni = networkInfo.find((x) => x.name === net);
  // Unknown protocol (RPC unreachable from here) is a warning, not a block:
  // the create flow checks the protocol itself as its first step.
  const notReady = ni && !ni.ready && ni.protocolVersion != null;
  const unknown = ni && !ni.ready && ni.protocolVersion == null;
  const leftover = state.info?.stored;
  const status = notReady
    ? `<div class="verdict no" style="margin-bottom:14px"><b>Not available yet</b> · ${esc(net)} ${ni.protocolVersion == null ? 'RPC is unreachable' : `runs protocol ${esc(ni.protocolVersion)}; Grypt needs ${esc(ni.minProtocol)}`}.</div>`
    : unknown ? `<div class="verdict" style="margin-bottom:14px">Could not reach ${esc(net)} RPC just now. You can still try; the first step checks the network again.</div>`
    : '';
  const wallet = main
    ? `<div class="walletrow"><button class="btn" type="button" id="wallet-btn">${icon('key')}Connect Freighter</button><span class="hint" id="wallet-info">Freighter pays the network fees and any XLM you move in. Your Grypt keys stay in this browser.</span></div>`
    : '';
  return `<div class="grid2">
    <section class="panel wide">
      <h3>Create your Grypt account on ${esc(net)}</h3>
      <p class="sub">No terminal and nothing to install. Your keys are created on this device and encrypted with a password only you know. ${main ? 'Fees are paid from your Freighter wallet.' : 'Testnet XLM is free.'}</p>
      ${status}
      ${leftover ? `<div class="verdict" style="margin-bottom:14px">An unfinished setup was found in this browser. <button class="btn sm" type="button" data-gate="restart">Start over</button></div>` : ''}
      <form class="form" id="create-form" ${notReady ? 'inert' : ''}>
        ${wallet}
        <div class="fr">
          <label>Password<input name="pw" type="password" autocomplete="new-password" minlength="8" required placeholder="at least 8 characters" /></label>
          <label>Repeat password<input name="pw2" type="password" autocomplete="new-password" required /></label>
        </div>
        <div class="fr">
          <label>Move into the account (XLM)<input name="fund" inputmode="decimal" value="${main ? '5' : '100'}" /></label>
          <label>Recovery waiting period<select name="delay"><option value="1h">1 hour</option><option value="1d" selected>1 day</option><option value="7d">7 days</option></select></label>
        </div>
        ${main ? `<label class="chk"><input type="checkbox" name="ack" required /> I understand this creates a live account with real XLM, and the contract has not had a security audit.</label>` : ''}
        <p class="hint">There is no password reset. Write it down, and download the backup file once the account exists.</p>
        <div class="foot"><span class="hint">${main ? 'About 0.75 XLM to deploy, plus ~28 XLM once if the contract code is not on mainnet yet.' : 'Takes about 20 seconds.'}</span><button class="btn solid" type="submit" id="create-btn">Create account</button></div>
      </form>
      <ol class="progress" id="create-steps" hidden>${CREATE_STEPS(main).map(([k, t]) => `<li data-step="${k}"><i></i><span>${esc(t)}</span><em></em></li>`).join('')}</ol>
    </section>
    <section class="panel">
      <h3>What you get</h3>
      <ul class="bul">
        <li><b>3 approvers</b> with post-quantum ML-DSA keys (two also with Ed25519). Granting budgets needs 2 of them; freezing needs 1.</li>
        <li><b>2 recovery guardians</b> and a waiting period during which any approver can cancel a recovery.</li>
        <li><b>A live dashboard</b> to create agents, give them budgets, pause, revoke and freeze, all signed in this browser.</li>
      </ul>
      <p class="hint" style="margin-top:10px">All keys sit in this browser for convenience. To put approvers on separate devices, export to the CLI later.</p>
    </section>
    <section class="panel">
      <h3>Already have an account?</h3>
      <p class="sub">Restore it from the backup file you downloaded.</p>
      <label class="btn" for="restore-file">Choose backup file</label><input type="file" id="restore-file" accept=".json,application/json" hidden />
      <p class="hint" style="margin-top:14px">Want to look around first? Switch to <a href="#" data-acct-link="demo">Demo</a>. Prefer the command line? <a href="/guide/#part-2-run-your-own-grypt-account-on-testnet">Use the CLI</a>.</p>
    </section>
  </div>`;
}

function unlockView() {
  const id = state.info?.contractId;
  return `<div class="grid2">
    <section class="panel">
      <h3>Unlock your account</h3>
      <p class="sub">Account <span class="mono">${esc(short(id))}</span> is stored encrypted in this browser.</p>
      <form class="form" id="unlock-form">
        <label>Password<input name="pw" type="password" autocomplete="current-password" required /></label>
        <div class="foot"><span></span><button class="btn solid" type="submit">Unlock</button></div>
      </form>
    </section>
    <section class="panel">
      <h3>Other options</h3>
      <p class="sub">The backup file is encrypted with the same password.</p>
      <div class="actions"><button class="btn sm" data-key="backup">Download backup</button><button class="btn sm danger" data-gate="forget">Remove from this browser</button></div>
      <p class="hint" style="margin-top:12px">Removing deletes the keys from this browser only. Without a backup file they are gone for good.</p>
    </section>
  </div>`;
}

function gateView() {
  return state.gate === 'create' ? createView() : unlockView();
}

function wireGate() {
  const body = $('#body');
  $$('[data-acct-link]', body).forEach((a) => a.addEventListener('click', (e) => (e.preventDefault(), switchAccount(a.dataset.acctLink))));
  $$('[data-gate]', body).forEach((b) => b.addEventListener('click', () => gateAction(b.dataset.gate)));
  const rf = $('#restore-file', body);
  rf?.addEventListener('change', async () => {
    const file = rf.files?.[0];
    if (!file) return;
    try {
      const w = await webMod();
      w.importBackup(await file.text(), NETWORK);
      toast('✔ Backup restored', 'Enter its password to unlock.', 'ok');
      state = null;
      refresh();
    } catch (e) {
      toast('✘ Could not restore', esc(e.message), 'bad');
    }
  });
  const uf = $('#unlock-form', body);
  if (uf) {
    uf.pw.focus();
    uf.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = $('[type=submit]', uf);
      btn.disabled = true;
      btn.textContent = 'Unlocking…';
      try {
        const w = await webMod();
        await w.unlock(NETWORK, uf.pw.value);
        state = null;
        await refresh();
      } catch (e) {
        toast('✘ Could not unlock', esc(e.message), 'bad');
        btn.disabled = false;
        btn.textContent = 'Unlock';
        uf.pw.select();
      }
    });
  }
  const cf = $('#create-form', body);
  if (!cf) return;
  const main = NETWORK === 'mainnet';
  $('#wallet-btn', cf)?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const w = await webMod();
      const addr = await w.connectWallet(NETWORK);
      const bal = await w.accountBalance(NETWORK, addr);
      cf.dataset.wallet = addr;
      $('#wallet-info', cf).innerHTML = `Fee payer <span class="mono">${esc(short(addr))}</span> · ${bal == null ? '<b>no mainnet account yet: send XLM to it first</b>' : `${fmt(bal)} XLM`}`;
      btn.innerHTML = `${icon('key')}Wallet connected`;
    } catch (err) {
      toast('✘ Wallet', esc(err.message), 'bad', 12000);
      btn.disabled = false;
    }
  });
  cf.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (cf.pw.value.length < 8) return toast('Password too short', 'Use at least 8 characters.', 'bad');
    if (cf.pw.value !== cf.pw2.value) return toast('Passwords differ', 'Type the same password twice.', 'bad');
    if (main && !cf.dataset.wallet) return toast('Connect Freighter first', 'On mainnet your wallet pays the fees.', 'bad');
    const btn = $('#create-btn', cf);
    const list = $('#create-steps', body);
    btn.disabled = true;
    btn.textContent = 'Creating…';
    list.hidden = false;
    gateBusy = true;
    const onStep = (k, st, detail) => {
      const li = $(`[data-step="${k}"]`, list);
      if (!li) return;
      li.className = st;
      $('em', li).textContent = detail ?? '';
    };
    try {
      const w = await webMod();
      await w.createAccount({ network: NETWORK, password: cf.pw.value, fund: cf.fund.value.trim() || '0', recoveryDelay: cf.delay.value, walletAddress: cf.dataset.wallet || null, onStep });
      toast('✔ Your Grypt account is live', 'Next: download the backup, then create your first agent.', 'ok', 10000);
      gateBusy = false;
      state = null;
      location.hash = '#agents';
      await refresh();
    } catch (e) {
      gateBusy = false;
      const cur = $('#create-steps li.run', body);
      if (cur) cur.className = 'fail';
      toast('✘ Could not create the account', esc(e.message), 'bad', 15000);
      btn.disabled = false;
      btn.textContent = 'Try again';
      const w = await webMod();
      if (!w.loadRecord(NETWORK)?.contractId) w.forget(NETWORK);
    }
  });
}

async function gateAction(op) {
  const w = await webMod();
  if (op === 'restart' || op === 'forget') {
    const msg =
      op === 'restart'
        ? 'Discard the unfinished setup in this browser?'
        : `Remove this ${NETWORK} account's keys from this browser? Without a backup file they cannot be recovered.`;
    if (!confirm(msg)) return;
    if (op === 'forget' && !confirm('Last check: have you downloaded the backup file?')) return;
    w.lock();
    w.forget(NETWORK);
    state = null;
    refresh();
  }
}

/** Key actions for "My account" (Controls panel, backup banner, unlock page). */
async function keyAction(op, button) {
  const w = await webMod();
  try {
    if (op === 'backup') {
      const b = w.exportBackup(NETWORK);
      download(`grypt-${NETWORK}-backup-${(b.record?.contractId ?? 'account').slice(0, 8)}.json`, b);
      w.markBackedUp(NETWORK);
      toast('✔ Backup downloaded', 'It is encrypted with your password. Keep it somewhere safe, off this computer.', 'ok', 9000);
      if (state?.browser) state.browser.backedUpAt = new Date().toISOString();
      if (state && !state.gate) (renderShell(), renderBody());
    } else if (op === 'cli') {
      if (!confirm('This downloads your keys UNENCRYPTED, for use with the grypt CLI. Anyone with the file controls the account. Continue?')) return;
      const f = w.exportCliFiles(NETWORK);
      download('keystore.json', f.keystore);
      if (f.deployment) download(`${NETWORK}.json`, f.deployment);
      toast('✔ CLI files downloaded', `Put keystore.json in ${NETWORK === 'testnet' ? '.grypt/' : `.grypt/${NETWORK}/`} and ${NETWORK}.json in deployments/ of a grypt clone.`, 'ok', 15000);
    } else if (op === 'lock') {
      w.lock();
      state = null;
      closeDrawer();
      refresh();
    } else if (op === 'forget') gateAction('forget');
  } catch (e) {
    toast(`✘ ${op} failed`, esc(e.message), 'bad');
  } finally {
    if (button) button.disabled = false;
  }
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-key]');
  if (b) keyAction(b.dataset.key, b);
});

function keysPanel() {
  const b = state.browser;
  if (!b) return '';
  return `<section class="panel">
      <h3>Your keys</h3><p class="sub">Stored encrypted in this browser. Only signed transactions leave it.</p>
      <dl class="kv">
        <dt>Fee payer</dt><dd><span class="mono" title="${esc(b.operator)}">${esc(short(b.operator))}</span> <span class="muted">${b.feePayer === 'freighter' ? '(Freighter)' : '(in this browser)'}</span></dd>
        <dt>Fee payer balance</dt><dd id="fp-bal">…</dd>
        <dt>Backup</dt><dd>${b.backedUpAt ? `saved ${esc(ago(Date.parse(b.backedUpAt)))}` : '<b style="color:var(--red)">not saved yet</b>'}</dd>
      </dl>
      <form class="form" id="addfund-form" style="margin-top:14px">
        <div class="fr"><label>Move XLM from the fee payer into the account<input name="amount" inputmode="decimal" value="${NETWORK === 'testnet' ? '50' : '1'}" /></label></div>
        <div class="foot"><span></span><button class="btn sm solid" type="submit">Move in</button></div>
      </form>
      <div class="actions" style="margin-top:14px">
        <button class="btn sm" data-key="backup">Download backup</button>
        <button class="btn sm" data-key="cli">Export for the CLI</button>
        <button class="btn sm" data-key="lock">Lock</button>
        <button class="btn sm danger" data-key="forget">Remove from browser</button>
      </div>
    </section>`;
}

function wireKeysPanel(body) {
  const f = $('#addfund-form', body);
  if (!f) return;
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    act('fund', { amount: f.amount.value.trim() }, $('[type=submit]', f)).catch(() => {});
  });
  webMod()
    .then((w) => w.accountBalance(NETWORK, state.browser.operator))
    .then((v) => ($('#fp-bal') ? ($('#fp-bal').textContent = v == null ? 'account not found' : `${fmt(v)} XLM`) : null))
    .catch(() => ($('#fp-bal') ? ($('#fp-bal').textContent = 'unavailable') : null));
}

async function revealAgent(agent, btn) {
  const w = await webMod();
  const a = w.agentSecret(NETWORK, agent);
  const pre = $('#agent-snippet');
  if (!a) {
    pre.hidden = false;
    pre.textContent = 'This agent key is not held in this browser (it was added by address).';
    return;
  }
  if (!confirm(`Show the secret key of ${a.label}? Whoever has it can spend within this agent's budget.`)) return;
  btn.hidden = true;
  pre.hidden = false;
  pre.textContent = `# 1. In your agent's project
npm install github:TeevincsCrypt/grypt

# 2. Environment (keep the secret out of git)
GRYPT_NETWORK=${NETWORK}
GRYPT_ACCOUNT=${state.contractId}
GRYPT_AGENT_SECRET=${a.secret}

// 3. Pay for HTTP 402 (x402 / MPP) resources within the budget
import { Chain, GryptClient, GryptPayer, Keypair } from 'grypt';

const client = new GryptClient({ contractId: process.env.GRYPT_ACCOUNT, chain: new Chain(process.env.GRYPT_NETWORK) });
const payer = new GryptPayer({ client, agent: Keypair.fromSecret(process.env.GRYPT_AGENT_SECRET) });
const { data, payment } = await payer.fetch('https://api.example.com/paid-endpoint');`;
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
  if (state.gate) {
    body.innerHTML = gateView();
    wireGate();
    return;
  }
  if (!state.deployed) {
    body.innerHTML = undeployedView();
    $$('[data-acct-link]', body).forEach((a) => a.addEventListener('click', (e) => (e.preventDefault(), switchAccount(a.dataset.acctLink))));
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
    ${keysPanel()}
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
  wireKeysPanel(body);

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
     ${state.browser && NETWORK === 'testnet' && st !== 'revoked' && state.local.agents.some((x) => x.address === d.agent) ? `<section id="shop-box"><h4>Try a payment</h4><p class="muted" style="margin:0 0 10px">Have this agent buy from the Grypt test shop, a small paid API on testnet. The agent pays over x402 with its own key, and your account checks the policy before any XLM moves.</p><div id="shop-allow" class="muted" style="margin-bottom:10px">Checking the shop…</div><div class="actions"><button class="btn sm primary" data-shop="forecast" disabled>Buy a forecast · 0.25 XLM</button><button class="btn sm" data-shop="dataset" disabled>Try the bulk dataset · 5 XLM</button></div><div id="shop-result"></div></section>` : ''}
     ${state.browser ? `<section><h4>Connect your agent</h4><p class="muted" style="margin:0 0 10px">Your agent program signs its payments with this agent's key. The account refuses anything outside the policy above.</p><button class="btn sm" id="reveal-secret">${icon('key')}Show setup and secret key</button><pre class="cmd" id="agent-snippet" hidden></pre></section>` : ''}
     <section><h4>Recent activity</h4>${feed.length ? `<ul class="feed">${feed.map(feedItem).join('')}</ul>` : '<p class="muted">No activity in the archive or RPC window.</p>'}</section>
     <a class="btn sm" href="${state.explorer}/account/${d.agent}" target="_blank" rel="noopener" style="align-self:flex-start">${icon('ext')}View agent on explorer</a>`,
  );
  $('#drawer').dataset.agent = agent;
  $$('#agent-actions [data-op]').forEach((b) => b.addEventListener('click', () => agentAction(b.dataset.op, agent, b)));
  $('#reveal-secret')?.addEventListener('click', (e) => revealAgent(agent, e.currentTarget));
  if ($('#shop-box')) {
    wireShop(agent, r);
    if (shopLast?.agent === agent) $('#shop-result').innerHTML = shopLast.html;
  }
}

// --- test shop: watch an agent pay (testnet, browser accounts) ---------------

let shopInfo = null;
function loadShop() {
  if (!shopInfo) {
    shopInfo = webMod()
      .then((w) => w.shopCatalog('testnet'))
      .catch((e) => {
        shopInfo = null;
        throw e;
      });
  }
  return shopInfo;
}

async function wireShop(agent, r) {
  const p = r.delegation.policy;
  const box = $('#shop-box');
  const allow = $('#shop-allow', box);
  let shop;
  try {
    shop = await loadShop();
  } catch (e) {
    allow.textContent = `The test shop is unavailable: ${e.message}`;
    return;
  }
  if (!box.isConnected) return;
  const okRecipient = p.any_recipient || p.recipients.includes(shop.payTo);
  const okKind = !!(p.payment_types & KIND_BITS.x402);
  if (okRecipient && okKind) {
    allow.innerHTML = `Shop address <span class="mono" title="${esc(shop.payTo)}">${esc(short(shop.payTo))}</span> · allowed by this policy.`;
  } else {
    const missing = [!okRecipient && 'the shop is not one of its recipients', !okKind && 'x402 is not one of its payment types'].filter(Boolean).join(', and ');
    allow.innerHTML = `<div class="verdict" style="margin-bottom:8px">This agent can't pay the shop yet: ${esc(missing)}. Try anyway to see the refusal, or allow the shop (a policy update signed by your approvers).</div><button class="btn sm" id="shop-allow-btn">Allow the test shop</button>`;
    $('#shop-allow-btn', allow).addEventListener('click', () => openDelegate(agent, { addRecipient: shop.payTo }));
  }
  $$('[data-shop]', box).forEach((b) => {
    b.disabled = false;
    b.addEventListener('click', () => buyFromShop(agent, b.dataset.shop));
  });
}

// The last test-shop result per agent survives the periodic refresh, which re-renders the drawer.
let shopLast = null;
let shopBusy = false;

async function buyFromShop(agent, item) {
  const out = $('#shop-result');
  shopBusy = true;
  shopLast = null;
  $$('[data-shop]').forEach((b) => (b.disabled = true));
  out.innerHTML = `<div class="verdict" style="margin-top:10px">Checking the policy, signing as the agent, paying…</div>`;
  let res;
  try {
    res = await (await webMod()).tryPayment(NETWORK, agent, item);
  } catch (e) {
    out.innerHTML = `<div class="verdict no" style="margin-top:10px"><b>Payment failed</b> · ${esc(e.message)}</div>`;
    $$('[data-shop]').forEach((b) => (b.disabled = false));
    shopBusy = false;
    return;
  }
  let html;
  if (res.paid) {
    const days = (res.data?.days ?? []).slice(0, 3).map((d) => `${esc(d.date.slice(5))} ${esc(d.high_c)}°/${esc(d.low_c)}°`).join(' · ');
    const link = res.hash ? ` <a href="${state.explorer}/tx/${res.hash}" target="_blank" rel="noopener">View transaction</a>` : '';
    html = `<div class="verdict ok" style="margin-top:10px"><b>✔ Paid ${esc(res.amount)} XLM</b> · the shop delivered ${item === 'forecast' ? `the Lisbon forecast: ${days}` : 'the dataset'}.${link}<br><span class="muted">The receipt is on-chain, and the allowance above now counts it.</span></div>`;
    toast(`✔ ${res.label}`, res.hash ? `<a href="${state.explorer}/tx/${res.hash}" target="_blank" rel="noopener">${res.hash}</a>` : '', 'ok');
  } else {
    html = `<div class="verdict no" style="margin-top:10px"><b>✘ Refused by your account</b> · ${esc(res.reason)}<br><span class="muted">Nothing was spent: the policy check runs before any transaction is built.</span></div>`;
  }
  shopLast = { agent, html };
  shopBusy = false;
  await refresh();
  if (out.isConnected) out.innerHTML = html;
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

function openDelegate(agent, { addRecipient = null } = {}) {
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
    if (addRecipient) {
      if (!p.any_recipient && !p.recipients.includes(addRecipient)) f.recipients.value = [...p.recipients, addRecipient].join(', ');
      const x = $('[name=kinds][value=x402]', f);
      if (x) x.checked = true;
    }
  } else {
    f.label.value = state.local.agents.find((x) => x.address === sel.value)?.label ?? '';
    const merchant = state.agents.flatMap((x) => x.delegation.policy.recipients)[0];
    if (merchant) f.recipients.value = merchant;
    else if (state.browser && NETWORK === 'testnet') {
      // A brand-new account: suggest the test shop so the agent can try a payment.
      loadShop()
        .then((shop) => {
          if (!f.recipients.value.trim()) f.recipients.value = shop.payTo;
          f.recipients.title = 'The Grypt test shop on testnet. Replace it or add addresses, separated by commas.';
        })
        .catch(() => {});
    }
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
  if (gateBusy) return; // creating an account: keep the progress view
  if (ACCOUNT === 'mine') {
    let w;
    try {
      w = await webMod();
    } catch (e) {
      $('#body').innerHTML = `<div class="skeleton">Could not load the in-browser wallet.<br/><span class="hint">${esc(e.message)}</span></div>`;
      return;
    }
    if (net !== NETWORK || ACCOUNT !== 'mine') return;
    const info = w.info(NETWORK);
    const gate = !info.stored || !info.contractId ? 'create' : !info.unlocked ? 'unlock' : null;
    if (gate) {
      if (state?.gate === gate && state.network === NETWORK) return; // don't clobber a form being typed in
      state = { gate, network: NETWORK, info };
      timeline = [];
      renderShell();
      setView(location.hash.slice(1) || view);
      return;
    }
  }
  const [o, h] = await Promise.allSettled([api('/api/overview'), api('/api/history')]);
  if (o.status === 'fulfilled') state = o.value;
  else {
    const msg = o.reason?.message ?? 'unknown error';
    const hint = /token/.test(msg) ? 'Open the URL printed by <code>npm run dashboard</code> (it carries the session token).' : esc(msg);
    if (!state) $('#body').innerHTML = `<div class="skeleton">Could not load the account.<br/><span class="hint">${hint}</span></div>`;
    toast('Could not load account', hint, 'bad', 20000);
    return;
  }
  if (net !== NETWORK || (ACCOUNT === 'mine') !== !!state?.browser) return; // switched while loading
  if (h.status === 'fulfilled') timeline = h.value;
  renderShell();
  const openAgentId = $('#drawer').dataset.agent;
  if (document.activeElement?.closest?.('form')) return; // don't clobber a form being edited
  setView(location.hash.slice(1) || view);
  if (openAgentId && $('#drawer').classList.contains('on') && !shopBusy) {
    const scroll = $('#drawer-b').scrollTop;
    openAgent(openAgentId);
    $('#drawer-b').scrollTop = scroll;
  }
}

renderNetSwitch();
renderAcctSwitch();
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
