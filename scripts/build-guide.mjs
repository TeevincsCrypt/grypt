// Renders docs/GUIDE.md into the site page dashboard/public/guide/index.html.
// Run after editing the guide: npm run build:guide
import { readFileSync, writeFileSync } from 'node:fs';
import { Marked } from 'marked';

const root = new URL('..', import.meta.url);
const md = readFileSync(new URL('docs/GUIDE.md', root), 'utf8');
const REPO = 'https://github.com/TeevincsCrypt/grypt';

// GitHub-style heading ids, so links like #part-2-… work on both GitHub and the site.
const slug = (t) => t.toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z]+;|&#\d+;/g, '').replace(/[^\w\- ]+/g, '').trim().replace(/ /g, '-');
const fixHref = (h) => h.replace(/^\.\.\/README\.md/, REPO).replace(/^\.\.\//, `${REPO}/blob/main/`);

const marked = new Marked({
  renderer: {
    heading({ tokens, depth }) {
      const text = this.parser.parseInline(tokens);
      return `<h${depth} id="${slug(text)}">${text}</h${depth}>\n`;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const h = fixHref(href);
      const ext = /^https?:/.test(h) ? ' target="_blank" rel="noopener"' : '';
      return `<a href="${h}"${title ? ` title="${title}"` : ''}${ext}>${text}</a>`;
    },
  },
});

let body = marked.parse(md.replace(/^# .*\n/, ''));
body = body.replace(/<table>/g, '<div class="table"><table>').replace(/<\/table>/g, '</table></div>');
const lede = body.match(/^<p>[\s\S]*?<\/p>/)[0];
body = body.slice(lede.length);

const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Getting started · Grypt</title>
  <meta name="description" content="A step-by-step guide to Grypt: explore the live demo, run your own quantum-resistant agent account on Stellar testnet, let an AI agent spend from it, and move to mainnet." />
  <meta property="og:title" content="Getting started with Grypt" />
  <meta property="og:image" content="/assets/app-board.jpg" />
  <meta name="theme-color" content="#0e0e11" />
  <link rel="icon" href="/assets/favicon.svg" type="image/svg+xml" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/landing.css" />
  <link rel="stylesheet" href="/guide/guide.css" />
</head>
<body>
  <header class="nav">
    <a class="brand" href="/"><img class="brand-logo" src="/assets/logo.svg" alt="" width="33" height="22" />grypt</a>
    <nav class="links">
      <a href="/">Home</a>
      <a href="/guide/" aria-current="page">Guide</a>
      <a href="${REPO}" target="_blank" rel="noopener">GitHub</a>
    </nav>
    <a class="btn dark" href="/app/">Open dashboard <span aria-hidden="true">→</span></a>
  </header>

  <main class="guide">
    <div class="guide-head">
      <div class="eyebrow"><span class="pulse-dot"></span>Guide · about 20 minutes</div>
      <h1>Getting started with Grypt</h1>
      ${lede.replace('<p>', '<p class="lede">')}
    </div>
    <article class="doc">
${body}
    </article>
  </main>

  <footer class="foot">
    <span>grypt · quantum-resistant agent accounts on Stellar</span>
    <span><a href="${REPO}/blob/main/docs/GUIDE.md" target="_blank" rel="noopener">This guide on GitHub</a> · Apache-2.0</span>
  </footer>
</body>
</html>
`;
writeFileSync(new URL('dashboard/public/guide/index.html', root), html);
console.log('wrote dashboard/public/guide/index.html');
