// Records the Grypt walkthrough with a CDP screencast (real testnet transactions).
// Writes rec/walk/meta.json with frame timestamps, voice anchors, speed zones and sound events.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'rec', 'walk');
const BASE = process.env.BASE ?? 'http://127.0.0.1:4061';
const EXPLORER = process.env.EXPLORER !== '0';
const timing = JSON.parse(fs.readFileSync(path.join(__dirname, 'vo/timing.json')));
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });

const now = () => Date.now() / 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const meta = { frames: [], anchors: {}, zones: [], events: [], start: 0, end: 0 };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---- screencast ----------------------------------------------------------------
let session = null, n = 0;
async function attach(page) {
  if (session) { await session.send('Page.stopScreencast').catch(() => {}); await session.detach().catch(() => {}); }
  const s = await page.context().newCDPSession(page);
  session = s;
  s.on('Page.screencastFrame', (f) => {
    const file = `f${String(n++).padStart(6, '0')}.jpg`;
    fs.writeFileSync(path.join(DIR, file), Buffer.from(f.data, 'base64'));
    meta.frames.push([f.metadata.timestamp, file]);
    s.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  });
  await s.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: 1600, maxHeight: 900, everyNthFrame: 1 });
}

// ---- fake cursor ------------------------------------------------------------------
function cursorInit() {
  const mk = () => {
    if (document.getElementById('__cur')) return;
    const c = document.createElement('div');
    c.id = '__cur';
    c.innerHTML = '<svg width="26" height="26" viewBox="0 0 28 28"><path d="M5 3 L5 22 L10 17 L13.5 25 L17 23.5 L13.5 16 L20.5 16 Z" fill="#111" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/></svg>';
    c.style.cssText = 'position:fixed;left:0;top:0;width:26px;height:26px;z-index:2147483647;pointer-events:none;transform:translate(-100px,-100px);filter:drop-shadow(0 2px 3px rgba(0,0,0,.35))';
    document.documentElement.appendChild(c);
    document.addEventListener('mousemove', (e) => { c.style.transform = `translate(${e.clientX - 5}px,${e.clientY - 3}px)`; }, true);
    document.addEventListener('mousedown', (e) => {
      const r = document.createElement('div');
      r.style.cssText = `position:fixed;left:${e.clientX - 20}px;top:${e.clientY - 20}px;width:40px;height:40px;border-radius:50%;background:rgba(35,84,203,.35);z-index:2147483646;pointer-events:none;transform:scale(.3);transition:transform .45s ease-out,opacity .45s ease-out`;
      document.documentElement.appendChild(r);
      requestAnimationFrame(() => { r.style.transform = 'scale(1.6)'; r.style.opacity = '0'; });
      setTimeout(() => r.remove(), 600);
    }, true);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mk); else mk();
}

let cx = 720, cy = 460;
async function moveTo(page, x, y, ms = 600) {
  const steps = Math.max(10, Math.round(ms / 16));
  const sx = cx, sy = cy;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    await page.mouse.move(sx + (x - sx) * e, sy + (y - sy) * e);
    await sleep(ms / steps);
  }
  cx = x; cy = y;
}
async function reveal(page, sel) {
  const el = page.locator(sel).first();
  await el.waitFor({ state: 'visible', timeout: 60000 });
  const inView = await el.evaluate((e) => { const r = e.getBoundingClientRect(); return r.top >= 60 && r.bottom <= innerHeight - 40; });
  if (!inView) { await el.evaluate((e) => e.scrollIntoView({ behavior: 'smooth', block: 'center' })); await sleep(850); }
  return el;
}
async function hover(page, sel, ms = 650) {
  const el = await reveal(page, sel);
  const b = await el.boundingBox();
  await moveTo(page, b.x + Math.min(b.width / 2, 160), b.y + b.height / 2, ms);
  return el;
}
async function click(page, sel, { ms = 650, pause = 220 } = {}) {
  await hover(page, sel, ms);
  await sleep(pause);
  meta.events.push({ t: now(), type: 'click' });
  await page.mouse.down(); await sleep(70); await page.mouse.up();
}
async function type(page, sel, text, { delay = 60 } = {}) {
  await click(page, sel, { ms: 500, pause: 120 });
  await page.keyboard.press('Control+A'); await page.keyboard.press('Backspace');
  await page.keyboard.type(text, { delay });
}
const anchor = (k) => { meta.anchors[k] = now(); log('anchor', k); };
let zoneT = null;
const zoneOn = () => { zoneT = now(); };
const zoneOff = () => { if (zoneT) meta.zones.push([zoneT, now()]); zoneT = null; };
// keep the scene on screen at least as long as its narration
const holdScene = async (id, extra = 0.6) => {
  const t0 = meta.anchors[`${id}_0`];
  const left = t0 + timing[id].total + extra - now();
  if (left > 0) await sleep(left * 1000);
};
const resultText = (p) => p.evaluate(() => (document.querySelector('#shop-result')?.textContent ?? '').replace(/\s+/g, ' ').trim());
// wait until #shop-result shows a new verdict (different from what it showed before the click)
let lastVerdict = '';
const waitResult = async (p) => {
  await p.waitForFunction((prev) => { const t = (document.querySelector('#shop-result')?.textContent ?? '').replace(/\s+/g, ' ').trim(); return /Refused|Paid|failed/.test(t) && t !== prev; }, lastVerdict, { timeout: 180000 });
  lastVerdict = await resultText(p);
};

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1440, height: 810 }, deviceScaleFactor: 1600 / 1440, acceptDownloads: true });
  await ctx.addInitScript(cursorInit);
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  p.on('dialog', (d) => d.accept());

  await p.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await p.mouse.move(cx, cy);
  await sleep(400);
  await attach(p);
  meta.start = now();
  await sleep(700);

  // w1: landing -> create
  anchor('w1_0');
  await sleep(1200);
  await click(p, 'a[href="/app/?account=mine"]', { ms: 900, pause: 400 });
  await p.waitForSelector('#create-form', { timeout: 60000 });
  await p.mouse.move(cx, cy);
  await holdScene('w1', 0.4);

  // w2: password + create
  anchor('w2_0');
  await sleep(600);
  await type(p, '#create-form [name=pw]', 'correct horse battery', { delay: 55 });
  await type(p, '#create-form [name=pw2]', 'correct horse battery', { delay: 55 });
  await sleep(500);
  await click(p, '#create-btn');
  await sleep(1500);
  anchor('w2_1');
  zoneOn();
  await p.waitForSelector('[data-col]', { timeout: 240000 });
  zoneOff();
  log('account', await p.textContent('#acct-id'));
  meta.events.push({ t: now(), type: 'ok' });
  await sleep(800);

  // w3: backup
  anchor('w3_0');
  await sleep(1800);
  const dl = p.waitForEvent('download').catch(() => null);
  await click(p, '[data-key=backup]', { ms: 800 });
  await dl;
  await holdScene('w3', 0.2);

  // w4: delegate
  anchor('w4_0');
  await click(p, '#new-btn');
  await p.waitForSelector('#delegate-form');
  await sleep(900);
  await type(p, '#delegate-form [name=newLabel]', 'shop-bot', { delay: 80 });
  await type(p, '#delegate-form [name=label]', 'shop-bot', { delay: 50 });
  anchor('w4_1');
  await type(p, '#delegate-form [name=maxPerTx]', '1', { delay: 90 });
  await type(p, '#delegate-form [name=daily]', '5', { delay: 90 });
  await type(p, '#delegate-form [name=total]', '20', { delay: 90 });
  await hover(p, '#delegate-form [name=recipients]', 700);
  await sleep(900);
  await hover(p, '#delegate-form [name=expires]', 600);
  await sleep(600);
  await click(p, '#delegate-submit');
  anchor('w4_2');
  zoneOn();
  await p.waitForFunction(() => document.querySelectorAll('.card[data-agent]').length > 0, null, { timeout: 180000 });
  zoneOff();
  meta.events.push({ t: now(), type: 'ok' });
  await sleep(1400);

  // w5: agent drawer
  anchor('w5_0');
  await click(p, '.card[data-agent]', { ms: 800 });
  await p.waitForSelector('#shop-box');
  await sleep(1200);
  await p.locator('#drawer .drawer-body, #drawer').first().evaluate(() => {});
  await holdScene('w5', 0.2);

  // w6: buy a forecast
  anchor('w6_0');
  await p.waitForSelector('[data-shop=forecast]:not([disabled])', { timeout: 60000 });
  await hover(p, '#shop-box', 900);
  await sleep(1500);
  await click(p, '[data-shop=forecast]');
  anchor('w6_1');
  zoneOn();
  await waitResult(p);
  zoneOff();
  const paid = await resultText(p);
  log('forecast:', paid);
  meta.events.push({ t: now(), type: /Paid/.test(paid) ? 'ok' : 'no' });
  anchor('w6_2');
  await sleep(300);
  await hover(p, '#shop-result', 700);
  const hash = await p.evaluate(() => document.querySelector('#shop-result a[href*="/tx/"]')?.href.split('/tx/')[1] ?? null);
  meta.paidHash = hash;
  log('hash', hash);
  await sleep(2600);

  // w7: refused dataset
  anchor('w7_0');
  await p.waitForSelector('[data-shop=dataset]:not([disabled])', { timeout: 60000 });
  await sleep(400);
  await click(p, '[data-shop=dataset]');
  await sleep(1500);
  zoneOn();
  await waitResult(p);
  zoneOff();
  log('dataset:', await resultText(p));
  meta.events.push({ t: now(), type: 'no' });
  anchor('w7_1');
  await hover(p, '#shop-result', 700);
  await sleep(4500);

  // w8: payments board -> receipt -> explorer
  anchor('w8_0');
  await click(p, '#drawer-x', { ms: 500 });
  await sleep(300);
  await click(p, '#nav a[data-v=payments]', { ms: 800 });
  await p.waitForSelector('.card[data-receipt]', { timeout: 60000 });
  await sleep(1200);
  await click(p, '.card[data-receipt]', { ms: 800 });
  await sleep(1600);
  anchor('w8_1');
  const txBtn = '#drawer a.btn[href*="/tx/"]';
  await hover(p, txBtn, 700);
  await sleep(700);
  if (EXPLORER) {
    const pop = ctx.waitForEvent('page');
    meta.events.push({ t: now(), type: 'click' });
    await p.mouse.down(); await sleep(70); await p.mouse.up();
    const ep = await pop;
    await ep.waitForLoadState('domcontentloaded');
    await ep.mouse.move(cx, cy);
    await attach(ep);
    zoneOn();
    await ep.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {});
    await ep.waitForFunction(() => /successful/i.test(document.body.innerText) && /invoke/i.test(document.body.innerText), null, { timeout: 60000 }).catch(() => log('explorer text wait timed out'));
    zoneOff();
    await sleep(800);
    anchor('w8_2');
    await hover(ep, 'text=Successful', 800);
    await sleep(900);
    const op = await ep.locator('text=invoked contract').first().boundingBox();
    await moveTo(ep, 1357, op.y + op.height / 2, 900);
    await sleep(250);
    meta.events.push({ t: now(), type: 'click' });
    await ep.mouse.down(); await sleep(70); await ep.mouse.up();
    await sleep(1200);
    await moveTo(ep, 760, 470, 600);
    for (let i = 0; i < 4; i++) { await ep.mouse.wheel(0, 70); await sleep(260); }
    await sleep(1500);
    await hover(ep, 'text=/raised event.*payment/', 700).catch(() => {});
    await sleep(1800);
    await hover(ep, 'text=credited to account', 700).catch(() => {});
    await sleep(1500);
    meta.explorerText = (await ep.evaluate(() => document.body.innerText)).slice(0, 5000);
    await ep.screenshot({ path: path.join(__dirname, 'explorer-check.png') });
    await holdScene('w8', 0.3);
    await attach(p);
    await ep.close();
    await p.bringToFront();
    await sleep(300);
  } else {
    await sleep(6000);
  }

  // w9: activity board
  anchor('w9_0');
  await click(p, '#drawer-x', { ms: 500 });
  await sleep(300);
  await click(p, '#nav a[data-v=activity]', { ms: 700 });
  await sleep(2500);
  await holdScene('w9', 0.4);

  // w10: freeze, refused, unfreeze
  anchor('w10_0');
  await click(p, '#freeze-btn', { ms: 900 });
  zoneOn();
  await p.waitForSelector('#unfreeze-btn:not([hidden])', { timeout: 180000 });
  zoneOff();
  meta.events.push({ t: now(), type: 'ok' });
  await sleep(1000);
  await click(p, '#nav a[data-v=agents]', { ms: 600 });
  await sleep(700);
  await click(p, '.card[data-agent]', { ms: 700 });
  await p.waitForSelector('[data-shop=forecast]:not([disabled])', { timeout: 60000 });
  await sleep(500);
  await click(p, '[data-shop=forecast]');
  zoneOn();
  await waitResult(p);
  zoneOff();
  log('frozen forecast:', await resultText(p));
  meta.events.push({ t: now(), type: 'no' });
  anchor('w10_1');
  await hover(p, '#shop-result', 600);
  await sleep(2500);
  await click(p, '#drawer-x', { ms: 500 });
  await click(p, '#unfreeze-btn', { ms: 800 });
  zoneOn();
  await p.waitForSelector('#freeze-btn:not([hidden])', { timeout: 180000 }).catch(() => log('unfreeze timeout'));
  zoneOff();
  meta.events.push({ t: now(), type: 'ok' });
  await sleep(2000);
  meta.end = now();
  await session.send('Page.stopScreencast').catch(() => {});
  meta.errors = errs;
  fs.writeFileSync(path.join(DIR, 'meta.json'), JSON.stringify(meta, null, 1));
  log('frames', meta.frames.length, 'secs', (meta.end - meta.start).toFixed(1), 'errors', errs);
  await b.close();
})().catch((e) => { console.error('FAIL', e); fs.writeFileSync(path.join(DIR, 'meta.json'), JSON.stringify(meta, null, 1)); process.exit(1); });
