// Records pitch slides in sync with the narration: node rec_pitch.cjs <dir> <scene:slide>...
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const [dirName, ...scenes] = process.argv.slice(2);
const DIR = path.join(__dirname, 'rec', dirName);
fs.rmSync(DIR, { recursive: true, force: true }); fs.mkdirSync(DIR, { recursive: true });
const timing = JSON.parse(fs.readFileSync(path.join(__dirname, 'vo/timing.json')));
const now = () => Date.now() / 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const meta = { frames: [], anchors: {}, zones: [], events: [], start: 0, end: 0 };
(async () => {
  const b = await chromium.launch();
  const p = await (await b.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1.2 })).newPage();
  await p.goto('file://' + path.join(__dirname, 'pitch.html'));
  await p.evaluate(() => document.fonts.ready);
  const s = await p.context().newCDPSession(p);
  let n = 0;
  s.on('Page.screencastFrame', (f) => {
    const file = `f${String(n++).padStart(6, '0')}.jpg`;
    fs.writeFileSync(path.join(DIR, file), Buffer.from(f.data, 'base64'));
    meta.frames.push([f.metadata.timestamp, file]);
    s.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  });
  await s.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
  await sleep(300);
  meta.start = now();
  for (const spec of scenes) {
    const [id, slide] = spec.split(':');
    await p.evaluate(([i]) => show(i, -1), [slide]);
    meta.events.push({ t: now(), type: 'whoosh' });
    await sleep(500);
    timing[id].lines.forEach(() => {});
    for (let i = 0; i < timing[id].lines.length; i++) {
      await p.evaluate(([sl, st]) => show(sl, st), [slide, i]);
      meta.anchors[`${id}_${i}`] = now();
      await sleep((timing[id].lines[i] + 0.3) * 1000);
    }
    await sleep(500);
  }
  await sleep(id => 0);
  meta.end = now();
  await s.send('Page.stopScreencast');
  fs.writeFileSync(path.join(DIR, 'meta.json'), JSON.stringify(meta, null, 1));
  console.log(dirName, 'frames', meta.frames.length, 'secs', (meta.end - meta.start).toFixed(1));
  await b.close();
})();
