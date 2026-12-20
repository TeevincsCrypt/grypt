// Landing page: live numbers and receipts from the public read-only API.
// Fails quietly when the API needs a token (local signing dashboard).

const UNIT = 10_000_000n;
const fmt = (v) => {
  const n = BigInt(v ?? 0);
  const frac = (n % UNIT).toString().padStart(7, '0').replace(/0+$/, '').slice(0, 2);
  return `${(n / UNIT).toLocaleString('en-US')}${frac ? '.' + frac : ''}`;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 5)}…${a.slice(-4)}` : a ?? '');
const ago = (ms) => {
  const a = Math.max(0, (Date.now() - ms) / 1000);
  return a < 60 ? 'just now' : a < 3600 ? `${Math.floor(a / 60)}m ago` : a < 86400 ? `${Math.floor(a / 3600)}h ago` : `${Math.floor(a / 86400)}d ago`;
};
const KINDS = { 1: 'transfer', 2: 'x402', 4: 'mpp-charge', 8: 'mpp-session' };
const PALETTE = [['#fff1e6', '#ea580c'], ['#e8f0ff', '#2563eb'], ['#f2ebff', '#7c3aed'], ['#e8f7ee', '#15803d'], ['#fdecf5', '#db2777']];
const av = (name) => {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const [bg, fg] = PALETTE[h % PALETTE.length];
  return `<span class="av" style="background:${bg};color:${fg}">${esc(name[0]?.toUpperCase() ?? '?')}</span>`;
};
const set = (k, v) => {
  const el = document.querySelector(`[data-k="${k}"]`);
  if (el) el.textContent = v;
};

async function get(path) {
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function load() {
  const [o, h] = await Promise.allSettled([get('/api/overview'), get('/api/history')]);
  const labels = o.status === 'fulfilled' ? o.value.labels ?? {} : {};
  if (o.status === 'fulfilled') {
    const s = o.value;
    set('balance', `${fmt(s.balance)} XLM`);
    set('receipts', String(s.receipts));
    set('agents', String(s.agents.length));
  }
  const board = document.getElementById('live-board');
  if (h.status !== 'fulfilled') {
    board.querySelectorAll('.cards').forEach((c) => (c.innerHTML = `<div class="empty">Open the dashboard to see live receipts.</div>`));
    return;
  }
  const timeline = h.value;
  set('events', String(timeline.length));
  const payments = timeline.filter((e) => e.receipt);
  for (const col of board.querySelectorAll('.cards')) {
    const kind = col.dataset.kind;
    const list = payments.filter((e) => KINDS[e.receipt.kind] === kind);
    const total = list.reduce((x, e) => x + BigInt(e.receipt.amount), 0n);
    board.querySelector(`[data-total="${kind}"]`).textContent = `${fmt(total)} XLM`;
    col.innerHTML = list.length
      ? list
          .slice(0, 3)
          .map((e, i) => {
            const r = e.receipt;
            const name = labels[r.agent] ?? short(r.agent);
            return `<a class="card" style="animation-delay:${i * 80}ms" href="/app/#payments" title="Receipt #${esc(r.id)}">
              <div class="card-top">${av(name)}<b>${esc(name)}</b><span class="pill">#${esc(r.id)}</span></div>
              <p class="amt"><em>${fmt(r.amount)} XLM</em> → <span class="mono" style="font-size:13px">${esc(short(r.to))}</span></p>
              <div class="meta"><span>${fmt(r.remaining_daily)} XLM left today</span><span>${esc(ago(Date.parse(e.at)))}</span></div>
            </a>`;
          })
          .join('')
      : `<div class="empty">No ${esc(kind)} receipts yet.</div>`;
  }
}

load();
