const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch();
  const p = await (await b.newContext({ viewport: { width: 1920, height: 1080 } })).newPage();
  const v = {
    landing: '<b>grypt.vercel.app</b>',
    app: '<b>grypt.vercel.app</b><span>/app/?account=mine</span>',
    explorer: '<b>stellar.expert</b><span>/explorer/testnet/tx/640953bf779d…</span>',
  };
  for (const [k, u] of Object.entries(v)) {
    await p.goto('file://' + __dirname + '/chrome.html?u=' + encodeURIComponent(u));
    await p.evaluate(() => document.fonts.ready);
    await p.screenshot({ path: `chrome-${k}.png` });
  }
  await b.close();
})();
