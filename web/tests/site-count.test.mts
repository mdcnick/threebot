// The threebot.dev aggregate counter (web/public/welcome/img/count.js): what it may send, when it stays silent,
// and that every public page loads it once and says so in its footer. The script runs in a VM with a fake
// window, so nothing is fetched.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const site = fileURLToPath(new URL('../public/welcome/', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const source = readFileSync(site + 'img/count.js', 'utf8');

const EVENTS = ['view', 'install_copy', 'install_link', 'download', 'github'];
const PAGES = ['home', 'docs', 'phone', 'mobile', 'routines', 'digest', 'hosting', 'compare', 'catalog', 'roadmap', 'other'];
const SOURCES = ['google', 'bing', 'other_search', 'chatgpt', 'perplexity', 'claude', 'gemini', 'copilot', 'other_ai', 'github', 'x', 'reddit', 'hn', 'youtube', 'linkedin', 'other', 'direct', 'internal'];

type Api = {
  pageOf: (path: string) => string;
  sourceOf: (referrer: string, search: string, ownHost: string) => string;
  eventForLink: (href: string, ownHost: string, page: string) => string;
  enabled: (win: unknown) => boolean;
  ENDPOINT: string;
};
const api = (() => {
  const module = { exports: {} as Api };
  vm.runInNewContext(source, { module, URL, URLSearchParams });
  return module.exports;
})();

class FakeElement {
  href: string;
  constructor(href = '') { this.href = href; }
  closest(selector: string) { return selector === 'a[href]' && this.href ? this : null; }
}

/** Run the script as a browser would, on `href`, and return what it sent. */
function visit(href: string, { referrer = '', dnt = undefined as string | undefined, gpc = false, framed = false, twice = false } = {}) {
  const url = new URL(href);
  const calls: Array<{ url: string; init: RequestInit & { body: string } }> = [];
  const listeners: Array<(e: { target: unknown }) => void> = [];
  const win: Record<string, unknown> = {
    location: { protocol: url.protocol, hostname: url.hostname, pathname: url.pathname, search: url.search },
    navigator: { doNotTrack: dnt, globalPrivacyControl: gpc },
    fetch: (u: string, init: RequestInit & { body: string }) => { calls.push({ url: u, init }); return Promise.resolve(); },
  };
  win.self = win;
  win.top = framed ? {} : win;
  const document = { referrer, addEventListener: (type: string, fn: (e: { target: unknown }) => void) => { if (type === 'click') listeners.push(fn); } };
  const context = { window: win, document, URL, URLSearchParams, Element: FakeElement };
  vm.runInNewContext(source, context);
  if (twice) vm.runInNewContext(source, context);
  const click = (link: string) => { for (const fn of listeners) fn({ target: new FakeElement(link) }); };
  const counter = win.threebotCount as (event: string) => void;
  return { calls, click, counter, bodies: () => calls.map((c) => JSON.parse(c.init.body)) };
}

test('pages map to the fixed page groups, with or without the /welcome/ prefix', () => {
  const cases: Record<string, string> = {
    '/': 'home', '/welcome/': 'home', '/docs/': 'docs', '/docs/themes/': 'docs',
    '/docs/github-daily-digest/': 'digest', '/docs/routines/': 'routines',
    '/docs/phone-access/': 'phone', '/docs/mobile-ios/': 'mobile', '/docs/mobile-android/': 'mobile',
    '/docs/self-hosting/': 'hosting', '/docs/cloudflare-access/': 'hosting', '/docs/home-server-routines/': 'hosting',
    '/docs/existing-subscriptions/': 'docs', '/welcome/docs/home-server-routines/': 'hosting', '/stats/': 'other',
    '/vs/grok-bot/': 'compare', '/vs/openclaw/': 'compare', '/catalog/': 'catalog', '/welcome/catalog/': 'catalog',
    '/roadmap/': 'roadmap', '/hermes/': 'other', '/nope': 'other',
  };
  for (const [path, page] of Object.entries(cases)) assert.equal(api.pageOf(path), page, path);
});

test('the source is worked out in the browser and is always one of the fixed values, never a host', () => {
  const own = 'threebot.dev';
  const cases: Array<[string, string, string]> = [
    ['https://www.google.com/', '', 'google'], ['https://www.google.co.uk/', '', 'google'],
    ['https://gemini.google.com/app', '', 'gemini'], ['https://www.bing.com/search?q=x', '', 'bing'],
    ['https://duckduckgo.com/', '', 'other_search'], ['https://chatgpt.com/', '', 'chatgpt'],
    ['https://www.perplexity.ai/', '', 'perplexity'], ['https://claude.ai/chat/x', '', 'claude'],
    ['https://copilot.microsoft.com/', '', 'copilot'], ['https://poe.com/', '', 'other_ai'],
    ['https://github.com/swk-tools/threebot', '', 'github'], ['https://t.co/abc', '', 'x'],
    ['https://old.reddit.com/r/x', '', 'reddit'], ['https://news.ycombinator.com/item?id=1', '', 'hn'],
    ['https://youtu.be/x', '', 'youtube'], ['https://www.linkedin.com/feed/', '', 'linkedin'],
    ['https://example.org/blog', '', 'other'], ['', '', 'direct'],
    ['https://threebot.dev/docs/', '', 'internal'], ['https://threebot.dev/', '?utm_source=chatgpt.com', 'internal'],
    ['', '?utm_source=chatgpt.com', 'chatgpt'], ['', '?utm_source=Perplexity', 'perplexity'],
    ['https://example.org/', '?utm_source=newsletter', 'other'], ['', '?utm_source=<script>', 'direct'],
    ['not a url', '', 'direct'],
  ];
  for (const [referrer, search, expected] of cases) {
    const got = api.sourceOf(referrer, search, own);
    assert.equal(got, expected, `${referrer} ${search}`);
    assert.ok(SOURCES.includes(got), got);
  }
});

test('only app downloads, the repository itself and the install steps (from another page) count as clicks', () => {
  const cases: Record<string, string> = {
    'https://github.com/swk-tools/threebot/releases/latest': 'download',
    'https://github.com/swk-tools/threebot/releases/download/v0.1.53/Threebot-Setup-0.1.53.exe': 'download',
    'https://github.com/swk-tools/threebot': 'github',
    'https://github.com/swk-tools/threebot/': 'github',
    'https://github.com/swk-tools/threebot/blob/main/PRIVACY.md#the-threebotdev-website': '',
    'https://github.com/swk-tools/threebot/pull/316': '',
    'https://github.com/swk-tools/threebot/releases': '',
    'https://github.com/pingdotgg/t3code': '',
    'https://threebot.dev/docs/': '',
    'mailto:x@example.com': '',
  };
  for (const [href, event] of Object.entries(cases)) assert.equal(api.eventForLink(href, 'threebot.dev', 'digest'), event, href);
  // The guides send readers to the install steps on the home page; that hand-off is the only same-site click counted.
  assert.equal(api.eventForLink('https://threebot.dev/#install', 'threebot.dev', 'digest'), 'install_link');
  assert.equal(api.eventForLink('https://threebot.dev/welcome/#install', 'threebot.dev', 'phone'), 'install_link');
  assert.equal(api.eventForLink('https://threebot.dev/#install', 'threebot.dev', 'home'), '', "not the home page's own anchors");
  assert.equal(api.eventForLink('https://threebot.dev/#faq', 'threebot.dev', 'digest'), '');
  assert.equal(api.eventForLink('https://threebot.dev/docs/#install', 'threebot.dev', 'phone'), '', 'the docs hub install section is not the home page');
  assert.equal(api.eventForLink('https://evil.example/#install', 'threebot.dev', 'phone'), '');
});

test('on https://threebot.dev it sends one view, as a credential-less, referrer-less text/plain POST of exactly three enums', () => {
  const run = visit('https://threebot.dev/docs/github-daily-digest/?utm_source=chatgpt.com&secret=1', { referrer: '' });
  assert.equal(run.calls.length, 1);
  const [{ url, init }] = run.calls;
  assert.equal(url, 'https://events.swk.tools/v1/count');
  assert.equal(init.method, 'POST');
  assert.equal(init.mode, 'cors');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.keepalive, true);
  assert.equal(init.referrerPolicy, 'no-referrer');
  assert.deepEqual(JSON.parse(JSON.stringify(init.headers)), { 'Content-Type': 'text/plain' }); // headers come from the VM's realm
  assert.equal(init.body, JSON.stringify({ event: 'view', page: 'digest', source: 'chatgpt' }));
  const body = JSON.parse(init.body);
  assert.deepEqual(Object.keys(body), ['event', 'page', 'source']);
  assert.ok(EVENTS.includes(body.event) && PAGES.includes(body.page) && SOURCES.includes(body.source));
});

test('each action counts once per page load, and a second copy of the script never double counts', () => {
  const run = visit('https://threebot.dev/', { referrer: 'https://www.google.com/', twice: true });
  run.click('https://github.com/swk-tools/threebot/releases/latest');
  run.click('https://github.com/swk-tools/threebot/releases/download/v1/Threebot-Setup-1.exe');
  run.click('https://github.com/swk-tools/threebot');
  run.click('https://github.com/swk-tools/threebot/blob/main/README.md');
  run.click('https://threebot.dev/#install');
  run.counter('install_copy');
  run.counter('install_copy');
  run.counter('made_up');
  assert.deepEqual(run.bodies(), [
    { event: 'view', page: 'home', source: 'google' },
    { event: 'download', page: 'home', source: 'google' },
    { event: 'github', page: 'home', source: 'google' },
    { event: 'install_copy', page: 'home', source: 'google' },
  ]);
});

test("a guide counts its hand-off to the install steps once, with only the guide's page group and source", () => {
  const run = visit('https://threebot.dev/docs/phone-access/', { referrer: 'https://www.perplexity.ai/search/abc' });
  run.click('https://threebot.dev/#install');
  run.click('https://threebot.dev/#install');
  run.click('https://threebot.dev/docs/mobile-ios/');
  assert.deepEqual(run.bodies(), [
    { event: 'view', page: 'phone', source: 'perplexity' },
    { event: 'install_link', page: 'phone', source: 'perplexity' },
  ]);
  for (const call of run.calls) assert.ok(!/#install|threebot\.dev|perplexity\.ai/.test(call.url), 'nothing is propagated in the request URL');
  const digest = readFileSync(site + 'docs/github-daily-digest/index.html', 'utf8');
  assert.ok(digest.includes('href="/#install"') && digest.includes('href="https://threebot.dev/#install"'), 'the guides link to the install steps');
});

test('it sends nothing with Do Not Track or Global Privacy Control, in a frame, or anywhere but https://threebot.dev', () => {
  const silent = [
    visit('https://threebot.dev/', { dnt: '1' }),
    visit('https://threebot.dev/', { gpc: true }),
    visit('https://threebot.dev/', { framed: true }),
    visit('http://threebot.dev/'),
    visit('https://www.threebot.dev/'),
    visit('http://127.0.0.1:3780/welcome/'),
    visit('https://bot.example.com/welcome/'),
    visit('https://my-box.tailnet.ts.net/welcome/'),
    visit('http://localhost:8765/docs/'),
  ];
  for (const run of silent) {
    run.click('https://github.com/swk-tools/threebot');
    run.counter('install_copy');
    assert.equal(run.calls.length, 0);
    assert.equal(typeof run.counter, 'function', 'pages can still call it safely');
  }
});

test('a failing request never surfaces an error or blocks the page', async () => {
  const win: Record<string, unknown> = {
    location: { protocol: 'https:', hostname: 'threebot.dev', pathname: '/', search: '' },
    navigator: {},
    fetch: () => Promise.reject(new Error('offline')),
  };
  win.self = win; win.top = win;
  vm.runInNewContext(source, { window: win, document: { referrer: '', addEventListener() {} }, URL, URLSearchParams, Element: FakeElement });
  const thrower: Record<string, unknown> = { ...win, fetch: () => { throw new Error('blocked'); } };
  thrower.self = thrower; thrower.top = thrower;
  assert.doesNotThrow(() => vm.runInNewContext(source, { window: thrower, document: { referrer: '', addEventListener() {} }, URL, URLSearchParams, Element: FakeElement }));
  await new Promise((r) => setTimeout(r, 10));
});

const PUBLIC_PAGES = [
  'index.html', 'docs/index.html', 'docs/github-daily-digest/index.html', 'docs/phone-access/index.html', 'docs/routines/index.html',
  'catalog/index.html', 'roadmap/index.html', 'vs/grok-bot/index.html', 'vs/openclaw/index.html', 'hermes/index.html', 'stats/index.html',
];

test('every public page loads the counter once and discloses it in the footer', () => {
  for (const file of PUBLIC_PAGES) {
    const html = readFileSync(site + file, 'utf8');
    assert.equal(html.split('<script src="/welcome/img/count.js" defer></script>').length - 1, 1, `${file} loads count.js once`);
    const footer = html.slice(html.indexOf('<footer'), html.indexOf('</footer>'));
    assert.match(footer, /counts anonymous visits, with no cookies \(<a href="https:\/\/github\.com\/swk-tools\/threebot\/blob\/main\/PRIVACY\.md#the-threebotdev-website"/, `${file} footer`);
    assert.ok(!/events\.threebot\.dev/.test(html), `${file} never names events.threebot.dev`);
  }
  // Install copies are reported only after the clipboard write succeeds.
  for (const file of ['index.html', 'vs/grok-bot/index.html', 'vs/openclaw/index.html', 'hermes/index.html']) {
    assert.match(readFileSync(site + file, 'utf8'), /await navigator\.clipboard\.writeText\([^)]*\);[^\n]*window\.threebotCount\?\.\("install_copy"\)/, `${file} counts a copied install command`);
  }
  const privacy = readFileSync(repo + 'PRIVACY.md', 'utf8');
  assert.match(privacy, /^## The threebot\.dev website$/m);
  for (const word of ['install_link', 'phone', 'Do Not Track', 'Global Privacy Control', 'events.swk.tools', 'no referrer', 'IDs']) assert.ok(privacy.includes(word), `PRIVACY.md mentions ${word}`);
  assert.ok(!/events\.threebot\.dev/.test(source + privacy + readFileSync(repo + 'scripts/sync-docs.mts', 'utf8')), 'no events.threebot.dev anywhere');
});

// Every HTML page in the sitemap, as its file under welcome/.
const sitemapPages = () => [...readFileSync(site + 'sitemap.xml', 'utf8').matchAll(/<loc>https:\/\/threebot\.dev(\/[^<]*)<\/loc>/g)]
  .map((m) => m[1])
  .filter((path) => path.endsWith('/'))
  .map((path) => ({ path, file: `${path.slice(1)}index.html` }));

test('every page in the sitemap loads the counter once and maps to a page group the collector accepts', () => {
  const pages = sitemapPages();
  assert.ok(pages.length >= 30, 'the sitemap lists the site');
  for (const { path, file } of pages) {
    const html = readFileSync(site + file, 'utf8');
    assert.equal(html.split('<script src="/welcome/img/count.js" defer></script>').length - 1, 1, `${file} loads count.js once`);
    assert.ok(PAGES.includes(api.pageOf(path)), `${path} -> ${api.pageOf(path)} is in the collector's allowlist`);
  }
});

test('the inline install box copies a command, counts it only through count.js, and keeps nothing', () => {
  const box = readFileSync(site + 'img/install-box.js', 'utf8');
  // The same contract as the home page: a copy counts only after the clipboard write succeeds.
  assert.match(box, /await navigator\.clipboard\.writeText\([^\n]*\);[^\n]*window\.threebotCount\?\.\("install_copy"\)/);
  assert.equal(box.match(/threebotCount/g)?.length, 2, 'one call (and the header comment), install_copy only');
  assert.ok(!/fetch\(|XMLHttpRequest|sendBeacon|localStorage|sessionStorage|indexedDB|document\.cookie|events\.swk\.tools/.test(box), 'no requests, storage or cookies');
  const pages = sitemapPages().filter(({ path }) => /^\/(docs|catalog|roadmap|stats)\//.test(path));
  assert.ok(pages.length >= 26, 'docs, catalog, roadmap and stats pages');
  for (const { file } of pages) {
    const html = readFileSync(site + file, 'utf8');
    assert.equal(html.split('data-install-box').length - 1, 1, `${file} has one install box`);
    const aside = html.slice(html.indexOf('<aside class="ib"'), html.indexOf('</aside>', html.indexOf('<aside class="ib"')));
    assert.ok(aside.includes('<code>curl -fsSL https://threebot.dev/install.sh | sh</code>'), `${file} macOS and Linux command`);
    assert.ok(aside.includes('<code>irm https://threebot.dev/install.ps1 | iex</code>'), `${file} Windows command`);
    assert.equal(aside.split('data-ib-copy').length - 1, 2, `${file} a Copy button per command`);
    // count.js counts these clicks itself: the release as "download", the home page's steps as "install_link".
    assert.ok(aside.includes('href="https://github.com/swk-tools/threebot/releases/latest"'), `${file} latest release link`);
    assert.equal(api.eventForLink('https://github.com/swk-tools/threebot/releases/latest', 'threebot.dev', 'docs'), 'download');
    assert.ok(aside.includes('href="/#install"'), `${file} links the install steps`);
    assert.ok(html.includes('<link rel="stylesheet" href="/welcome/img/install-box.css" />'), `${file} box styles`);
    const script = html.indexOf('<script src="/welcome/img/install-box.js" defer></script>');
    assert.ok(script > 0 && script < html.indexOf('<script src="/welcome/img/count.js" defer></script>'), `${file} box script, before count.js`);
  }
});

test('the Google Search Console and Bing Webmaster Tools proofs are published verbatim at the site root, uncounted and unlisted', () => {
  // Exact bytes: no trailing newline, a tab before <user>.
  assert.equal(readFileSync(site + 'googledb55644e5764a378.html', 'utf8'), 'google-site-verification: googledb55644e5764a378.html');
  assert.equal(readFileSync(site + 'BingSiteAuth.xml', 'utf8').replace(/\r\n/g, '\n'), '<?xml version="1.0"?>\n<users>\n\t<user>425AE3493216E58E9ABF371E92E89836</user>\n</users>');
  const workflow = readFileSync(repo + '.github/workflows/landing.yml', 'utf8');
  assert.match(workflow, /cp web\/public\/welcome\/googledb55644e5764a378\.html _site\/googledb55644e5764a378\.html/);
  assert.match(workflow, /cp web\/public\/welcome\/BingSiteAuth\.xml _site\/BingSiteAuth\.xml/);
  const sitemap = readFileSync(site + 'sitemap.xml', 'utf8');
  assert.ok(!/google[0-9a-f]+\.html|BingSiteAuth/.test(sitemap), 'not in the sitemap');
  const head = readFileSync(site + 'index.html', 'utf8').split('</head>')[0];
  assert.match(head, /<meta name="google-site-verification" content="Kn0xrl7pFbAYy3NZLUPVzDrbXQvQJNoNC6C_GlqFyYA" \/>/);
  assert.match(head, /<meta name="msvalidate\.01" content="425AE3493216E58E9ABF371E92E89836" \/>/);
});

test('the IndexNow ownership proof is a bare 32-character hex value published at the site root', () => {
  assert.match(readFileSync(site + 'indexnow.txt', 'utf8'), /^[0-9a-f]{32}$/);
  assert.match(readFileSync(repo + '.github/workflows/landing.yml', 'utf8'), /cp web\/public\/welcome\/indexnow\.txt _site\/indexnow\.txt/);
});
