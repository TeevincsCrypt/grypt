// Grypt dashboard front end (no build step).

const params = new URLSearchParams(location.search);
if (params.get('token')) {
  sessionStorage.setItem('grypt-token', params.get('token'));
  history.replaceState(null, '', location.pathname);
}
const TOKEN = sessionStorage.getItem('grypt-token') ?? '';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 5)}…${a.slice(-4)}` : a ?? '');
const UNIT = 10_000_000n;
const fmt = (v) => {
  const n = BigInt(v ?? 0);
  const neg = n < 0n;
  const a = neg ? -n : n;
  const frac = (a % UNIT).toString().padStart(7, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${(a / UNIT).toLocaleString()}${frac ? '.' + frac : ''}`;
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
const KIND_BITS = { transfer: 1, x402: 2, 'mpp-charge': 4, 'mpp-session': 8 };
const kindNames = (bits) => Object.entries(KIND_BITS).filter(([, b]) => bits & b).map(([n]) => n);
const MODES = ['pq-only', 'hybrid', 'either'];
const STATUS = ['active', 'paused', 'revoked'];

let state = null;
let timeline = [];
let filter = 'all';

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-grypt-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function signers() {
  return { signers: [...document.querySelectorAll('#signer-list input:checked')].map((i) => i.value), sign: $('#scheme').value };
}

async function act(name, body, button) {
  const btns = button ? [button] : [];
  btns.forEach((b) => (b.disabled = true));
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
    btns.forEach((b) => (b.disabled = false));
  }
}

function toast(title, sub = '', kind = '', ms = 7000) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<div>${esc(title)}</div>${sub ? `<div class="t-sub">${sub}</div>` : ''}`;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

// ---------------------------------------------------------------------------
// render
// ---------------------------------------------------------------------------

function render() {
  const s = state;
  document.body.classList.toggle('readonly', !!s.readOnly);
  $('#network').textContent = s.readOnly ? `${s.network} · read-only` : s.network;
  const c = $('#contract');
  c.textContent = s.contractId;
  c.href = `${s.explorer}/contract/${s.contractId}`;
  const frozen = !!s.freeze;
  const pill = $('#state-pill');
  pill.className = `pill ${frozen ? 'bad' : s.pending ? 'warn' : 'ok'}`;
  pill.textContent = frozen ? `FROZEN — ${s.freeze.reason}` : s.pending ? 'RECOVERY PENDING' : 'Active';
  $('#freeze-btn').hidden = frozen;
  $('#unfreeze-btn').hidden = !frozen;

  renderSigners();
  renderTiles();
  renderAgents();
  renderPolicy();
  renderLimits();
  renderRecovery();
  renderAgentSelects();
}

function renderSigners() {
  const list = $('#signer-list');
  const prev = JSON.parse(localStorage.getItem('grypt-signers') ?? 'null');
  if (list.dataset.sig === JSON.stringify(state.local.approvers)) return;
  list.dataset.sig = JSON.stringify(state.local.approvers);
  list.innerHTML = state.local.approvers
    .map((a) => {
      const on = prev ? prev.includes(a.label) : true;
      const lvl = [a.pq ? `ML-DSA-${a.pq}` : null, a.ed ? 'Ed25519' : null].filter(Boolean).join('+');
      return `<label class="chip ${on ? 'on' : ''}"><input type="checkbox" value="${esc(a.label)}" ${on ? 'checked' : ''}/>#${a.id} ${esc(a.label)} <span class="lvl">${lvl}</span></label>`;
    })
    .join('');
  list.querySelectorAll('input').forEach((i) =>
    i.addEventListener('change', () => {
      i.parentElement.classList.toggle('on', i.checked);
      localStorage.setItem('grypt-signers', JSON.stringify(signers().signers));
    }),
  );
  const p = state.policy;
  $('#policy-hint').textContent = `admin ${p.admin_threshold}@${MODES[p.admin_mode]} · delegate ${p.delegate_threshold} · spend ${p.spend_threshold}@${MODES[p.spend_mode]} · freeze/revoke: any 1`;
}

function renderTiles() {
  const s = state;
  const active = s.agents.filter((a) => STATUS[a.delegation.status] === 'active').length;
  const spentToday = s.agents.reduce((acc, a) => acc + a.allowances.reduce((x, al) => x + BigInt(al.spent_today), 0n), 0n);
  const tiles = [
    ['Balance', `${fmt(s.balance)} XLM`, `asset ${short(s.token)}`],
    ['Agents', `${active} / ${s.agents.length}`, 'active / delegated'],
    ['Agent spend today', `${fmt(spentToday)} XLM`, 'all agents, rolling 24h'],
    ['Receipts', s.receipts, 'on-chain payment receipts'],
    ['Approvers', s.approvers.length, `${s.approvers.filter((a) => a.pq_level).length} with ML-DSA`],
    ['Recovery', s.recovery ? `${s.recovery.threshold}-of-${s.recovery.guardian_labels.length}` : 'off', s.recovery ? `PQ guardians · ${dur(s.recovery.delay_secs)} timelock` : 'not configured'],
  ];
  $('#tiles').innerHTML = tiles.map(([k, v, sub]) => `<div class="tile"><div class="k">${k}</div><div class="v">${esc(v)}</div><div class="s">${esc(sub)}</div></div>`).join('');
}

function meter(label, spent, cap) {
  const p = pct(spent, cap);
  return `<div class="meter"><div class="row-t"><span>${label}</span><b>${fmt(spent)} / ${fmt(cap)}</b></div><div class="bar"><i class="${p >= 100 ? 'full' : p >= 75 ? 'hot' : ''}" style="width:${Math.min(p, 100)}%"></i></div></div>`;
}

function renderAgents() {
  const s = state;
  if (!s.agents.length) {
    $('#agents').innerHTML = `<div class="empty">No agents yet. Delegate limited spending power with “+ Delegate”.</div>`;
    return;
  }
  $('#agents').innerHTML = s.agents
    .map((r) => {
      const d = r.delegation;
      const p = d.policy;
      const st = STATUS[d.status];
      const local = s.labels[d.agent];
      const stClass = st === 'active' ? (r.usable_now ? 'ok' : 'warn') : 'bad';
      const stText = st === 'active' && !r.usable_now ? 'outside validity window' : st;
      const recips = p.any_recipient ? 'any recipient' : p.recipients.map((x) => `<span class="mono" title="${esc(x)}">${esc(short(x))}</span>`).join(', ') || 'no recipients';
      const meters = r.allowances
        .map((a) => meter(`today · ${short(a.token)}`, a.spent_today, BigInt(a.spent_today) + BigInt(a.remaining_today)) + meter('lifetime', a.spent_total, BigInt(a.spent_total) + BigInt(a.remaining_total)))
        .join('');
      const perTx = r.allowances.map((a) => `${fmt(a.max_per_tx)}/tx`).join(', ');
      return `<div class="agent" data-agent="${esc(d.agent)}">
        <div class="agent-head">
          <span class="agent-name">${esc(p.label)}</span>
          ${local && local !== p.label ? `<span class="hint">key “${esc(local)}”</span>` : ''}
          <span class="pill ${stClass}">${esc(stText)}</span>
          <span class="hint">v${d.version}</span>
          <a class="mono" href="${s.explorer}/account/${d.agent}" target="_blank" rel="noopener">${esc(short(d.agent))}</a>
        </div>
        <div class="agent-meta">
          <span class="tags">${kindNames(p.payment_types).map((k) => `<span class="tag">${k}</span>`).join('')}</span>
          <span>${perTx}</span>
          <span>${p.max_txs_per_day ? `${r.txs_today}/${p.max_txs_per_day} payments today` : `${r.txs_today} payments today`}</span>
          <span>expires ${esc(when(p.valid_until))}</span>
          <span>to ${recips}</span>
          <span class="mono" title="sha256 of the policy XDR, stored on-chain">policy ${Buffer2hex(d.policy_hash).slice(0, 12)}…</span>
        </div>
        <div class="meters">${meters}</div>
        <div class="agent-actions rw">
          ${st === 'active' ? `<button class="btn small" data-do="pause">Pause</button>` : ''}
          ${st === 'paused' ? `<button class="btn small" data-do="resume">Resume</button>` : ''}
          ${st !== 'revoked' ? `<button class="btn small danger" data-do="revoke">Revoke now</button>` : ''}
          <button class="btn small ghost" data-do="edit">${st === 'revoked' ? 'Re-grant' : 'Modify policy'}</button>
        </div>
      </div>`;
    })
    .join('');
  document.querySelectorAll('.agent [data-do]').forEach((b) =>
    b.addEventListener('click', () => {
      const agent = b.closest('.agent').dataset.agent;
      const what = b.dataset.do;
      if (what === 'edit') return openDelegate(agent);
      if (what === 'revoke' && !confirm('Revoke this agent immediately? Any single approver can do this.')) return;
      act(`agent.${what}`, { agent }, b).catch(() => {});
    }),
  );
}

const Buffer2hex = (v) => (typeof v === 'string' ? v : Array.from(v ?? [], (x) => x.toString(16).padStart(2, '0')).join(''));

function renderPolicy() {
  const p = state.policy;
  $('#policy').innerHTML = `<dl class="kv">
    <dt>Admin ops</dt><dd>${p.admin_threshold} weight, ${MODES[p.admin_mode]}</dd>
    <dt>Delegations</dt><dd>${p.delegate_threshold} weight, ${MODES[p.admin_mode]}</dd>
    <dt>Human spend</dt><dd>${p.spend_threshold} weight, ${MODES[p.spend_mode]}</dd>
    <dt>Freeze / revoke</dt><dd>any single approver</dd>
  </dl>`;
  $('#approvers').innerHTML = state.approvers
    .map((a) => {
      const keys = [a.pq_level ? `ML-DSA-${a.pq_level}` : null, a.ed25519 ? 'Ed25519' : null].filter(Boolean).join(' + ');
      return `<li><span>#${a.id} ${esc(a.label)} <span class="hint">w${a.weight}</span></span><span class="keys">${keys}</span></li>`;
    })
    .join('');
}

function renderLimits() {
  const s = state;
  const rows = [];
  if (s.accountLimit) {
    const l = s.accountLimit;
    rows.push(`<dt>Per tx</dt><dd>${fmt(l.per_tx)} XLM</dd>`);
    rows.push(`<dt>Per ${dur(l.window_secs)}</dt><dd>${fmt(s.accountUsage?.amount ?? 0)} / ${fmt(l.per_window)} XLM used</dd>`);
  } else rows.push(`<dt>Spending</dt><dd>no account-wide limit</dd>`);
  if (s.velocity) rows.push(`<dt>Velocity</dt><dd>${s.velocityUsage?.count ?? 0} / ${s.velocity.max_txs} payments per ${dur(s.velocity.window_secs)}</dd>`);
  else rows.push(`<dt>Velocity</dt><dd>unlimited</dd>`);
  $('#limits').innerHTML = `<dl class="kv">${rows.join('')}</dl><p class="hint">Account limits bind agents and single-approver human spends; an admin quorum can escalate past them.</p>`;
}

function renderRecovery() {
  const s = state;
  if (!s.recovery) {
    $('#recovery').innerHTML = `<p class="hint">No guardians configured.</p>`;
    return;
  }
  const r = s.recovery;
  let html = `<dl class="kv">
    <dt>Guardians</dt><dd>${r.guardian_labels.map(esc).join(', ')}</dd>
    <dt>Threshold</dt><dd>${r.threshold} ML-DSA signatures</dd>
    <dt>Timelock</dt><dd>${dur(r.delay_secs)}</dd>
    <dt>Nonce</dt><dd>${r.nonce}</dd>
  </dl>`;
  if (s.pending) {
    const at = Number(s.pending.executable_at);
    const left = at - Date.now() / 1000;
    html += `<p class="pill warn" style="display:inline-block;margin-top:10px">Pending: ${s.pending.request.approvers.length} new approvers · ${left > 0 ? `executable in ${Math.ceil(left)}s` : 'executable now'}</p>
      <p class="hint">Any single approver can cancel during the timelock. Guardians sign the request digest with ML-DSA (context grypt:recovery:v1).</p>`;
  }
  $('#recovery').innerHTML = html;
  $('#rec-initiate').disabled = !!s.pending;
  $('#rec-cancel').disabled = !s.pending;
  $('#rec-finalize').disabled = !s.pending || Number(s.pending.executable_at) > Date.now() / 1000;
}

function renderAgentSelects() {
  const opts = state.local.agents.map((a) => `<option value="${esc(a.address)}">${esc(a.label)} (${esc(short(a.address))})</option>`).join('');
  const sel = $('#agent-select');
  const cur = sel.value;
  sel.innerHTML = `<option value="__new">+ new agent key…</option>${opts}<option value="__addr">external address…</option>`;
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
  const cp = $('#canpay-agent');
  const curCp = cp.value;
  cp.innerHTML = state.agents.map((r) => `<option value="${esc(r.delegation.agent)}">${esc(r.delegation.policy.label)}</option>`).join('');
  if (curCp) cp.value = curCp;
}

function renderTimeline() {
  const items = timeline.filter((e) => filter === 'all' || e.initiator === filter);
  if (!items.length) {
    $('#timeline').innerHTML = `<li><span></span><span class="hint">No events in the RPC retention window.</span></li>`;
    return;
  }
  $('#timeline').innerHTML = items
    .slice(0, 300)
    .map((e) => {
      const tag = e.initiator === 'anyone' ? (/guardian/.test(e.by ?? '') ? 'GUARDIANS' : 'ANYONE') : e.initiator.toUpperCase();
      const alert = /FROZEN|RECOVERY INITIATED/.test(e.summary);
      return `<li>
        <span class="who ${e.initiator}">${tag}</span>
        <div>
          <div class="ev-sum ${alert ? 'alert' : ''}">${esc(e.summary)}</div>
          <div class="ev-meta">
            ${e.by ? `<span>${esc(e.by)}</span>` : ''}
            <span>${esc(new Date(e.at).toLocaleString())}</span>
            <span>ledger ${e.ledger}</span>
            <a class="mono" href="${state?.explorer}/tx/${e.txHash}" target="_blank" rel="noopener">${esc(short(e.txHash))}</a>
          </div>
        </div>
      </li>`;
    })
    .join('');
}

// ---------------------------------------------------------------------------
// delegate form
// ---------------------------------------------------------------------------

function openDelegate(agent) {
  const panel = $('#delegate-panel');
  panel.hidden = false;
  const f = $('#delegate-form');
  const r = agent ? state.agents.find((x) => x.delegation.agent === agent) : null;
  f.dataset.mode = r && STATUS[r.delegation.status] !== 'revoked' ? 'update' : 'grant';
  $('#delegate-title').textContent = r ? (f.dataset.mode === 'update' ? `Modify ${r.delegation.policy.label}` : `Re-grant ${r.delegation.policy.label}`) : 'Delegate to an agent';
  $('#delegate-submit').textContent = f.dataset.mode === 'update' ? 'Sign & update policy' : 'Sign & delegate';
  const sel = $('#agent-select');
  if (agent) {
    if (![...sel.options].some((o) => o.value === agent)) sel.insertAdjacentHTML('beforeend', `<option value="${esc(agent)}">${esc(short(agent))}</option>`);
    sel.value = agent;
    sel.disabled = true;
  } else {
    sel.disabled = false;
    sel.value = state.local.agents.length ? state.local.agents[0].address : '__new';
  }
  if (r) {
    const p = r.delegation.policy;
    const a = p.assets[0];
    f.label.value = p.label;
    f.maxPerTx.value = fmt(a.max_per_tx).replace(/,/g, '');
    f.daily.value = fmt(a.daily_cap).replace(/,/g, '');
    f.total.value = fmt(a.total_cap).replace(/,/g, '');
    f.maxTxs.value = p.max_txs_per_day;
    f.recipients.value = p.recipients.join(', ');
    f.anyRecipient.checked = p.any_recipient;
    f.querySelectorAll('[name=kinds]').forEach((cb) => (cb.checked = !!(p.payment_types & KIND_BITS[cb.value])));
    const left = Number(p.valid_until) - Date.now() / 1000;
    f.expires.value = Number(p.valid_until) ? `${Math.max(1, Math.round(left / 86400))}d` : '';
  } else {
    f.label.value = state.local.agents.find((x) => x.address === sel.value)?.label ?? '';
  }
  syncNewAgentField();
  panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function syncNewAgentField() {
  const v = $('#agent-select').value;
  const lbl = $('#new-agent-label');
  lbl.hidden = v !== '__new' && v !== '__addr';
  lbl.firstChild.textContent = v === '__addr' ? 'Agent address (G… or C…)' : 'New agent label';
  lbl.querySelector('input').placeholder = v === '__addr' ? 'G…' : 'research-bot';
}

$('#agent-select').addEventListener('change', () => {
  syncNewAgentField();
  const a = state.local.agents.find((x) => x.address === $('#agent-select').value);
  if (a) $('#delegate-form').label.value = a.label;
});
$('#new-agent-btn').addEventListener('click', () => openDelegate(null));
$('#delegate-close').addEventListener('click', () => ($('#delegate-panel').hidden = true));

$('#delegate-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  const btn = $('#delegate-submit');
  let agent = $('#agent-select').value;
  try {
    if (agent === '__new') {
      const label = f.newLabel.value.trim() || f.label.value.trim();
      const created = await act('agent.create', { label }, btn);
      agent = created.address;
    } else if (agent === '__addr') {
      agent = f.newLabel.value.trim();
    }
    const body = {
      agent,
      label: f.label.value.trim(),
      maxPerTx: f.maxPerTx.value.trim(),
      daily: f.daily.value.trim(),
      total: f.total.value.trim(),
      maxTxs: Number(f.maxTxs.value || 0),
      recipients: f.recipients.value.split(','),
      anyRecipient: f.anyRecipient.checked,
      kinds: [...f.querySelectorAll('[name=kinds]:checked')].map((c) => c.value),
      expires: f.expires.value.trim(),
    };
    await act(f.dataset.mode === 'update' ? 'agent.update' : 'agent.grant', body, btn);
    $('#delegate-panel').hidden = true;
  } catch {
    /* toast already shown */
  }
});

// ---------------------------------------------------------------------------
// other controls
// ---------------------------------------------------------------------------

$('#freeze-btn').addEventListener('click', (e) => {
  const reason = prompt('Freeze reason (recorded on-chain):', 'suspicious agent behaviour');
  if (reason !== null) act('freeze', { reason }, e.target).catch(() => {});
});
$('#unfreeze-btn').addEventListener('click', (e) => act('unfreeze', {}, e.target).catch(() => {}));

$('#limit-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = ev.target;
  act('limit.set', { perTx: f.perTx.value, perWindow: f.perWindow.value, window: f.window.value }, f.querySelector('[type=submit]')).catch(() => {});
});
$('#limit-clear').addEventListener('click', (e) => act('limit.set', { clear: true }, e.target).catch(() => {}));
$('#velocity-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = ev.target;
  act('velocity.set', { maxTxs: f.maxTxs.value, window: f.window.value }, f.querySelector('[type=submit]')).catch(() => {});
});
$('#velocity-clear').addEventListener('click', (e) => act('velocity.set', { clear: true }, e.target).catch(() => {}));

$('#canpay-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  const out = $('#canpay-out');
  out.textContent = 'checking…';
  try {
    const r = await api('/api/action/agent.canPay', { agent: f.agent.value, to: f.to.value.trim(), amount: f.amount.value, kind: f.kind.value });
    out.innerHTML = r.decision.allowed
      ? `<span style="color:var(--ok)">ALLOWED</span> · ${fmt(r.decision.remaining_daily)} left today`
      : `<span style="color:var(--bad)">BLOCKED</span> · ${esc(r.explanation)}`;
  } catch (e) {
    out.textContent = e.message;
  }
});

$('#rec-initiate').addEventListener('click', (e) => {
  if (confirm('Simulate guardians proposing a fresh ML-DSA-65 approver set? Agents are revoked when it is finalized.')) act('recovery.initiate', {}, e.target).catch(() => {});
});
$('#rec-cancel').addEventListener('click', (e) => act('recovery.cancel', {}, e.target).catch(() => {}));
$('#rec-finalize').addEventListener('click', (e) => {
  if (confirm('Finalize recovery? The approver set is replaced by the recovered keys.')) act('recovery.finalize', {}, e.target).catch(() => {});
});

document.querySelectorAll('#filter button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('#filter button').forEach((x) => x.classList.toggle('on', x === b));
    filter = b.dataset.f;
    renderTimeline();
  }),
);

// ---------------------------------------------------------------------------

async function refresh() {
  try {
    state = await api('/api/overview');
    render();
  } catch (e) {
    const hint = /token/.test(e.message) ? 'Open the URL printed by `npm run dashboard` (it carries the token).' : esc(e.message);
    toast('Could not load account', hint, 'bad', 30000);
  }
  try {
    timeline = await api('/api/history');
    renderTimeline();
  } catch (e) {
    $('#timeline').innerHTML = `<li><span></span><span class="hint">${esc(e.message)}</span></li>`;
  }
}

refresh();
setInterval(refresh, 15000);
setInterval(() => state && renderRecovery(), 1000);
