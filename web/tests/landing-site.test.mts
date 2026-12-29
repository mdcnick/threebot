// The static site at threebot.dev (web/public/welcome, assembled by .github/workflows/landing.yml): every page's
// canonical URL, structured data and local links, the sitemap and robots.txt, the calls to action, and the files
// the workflow publishes. Reads the files only; nothing is built or served.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { landingPath } from '../../server/exposure.mts';
import { assertSafeSvgContent } from '../../scripts/catalog-svg.mts';
import { currentVersion } from '../../server/release.mts';

const site = fileURLToPath(new URL('../public/welcome/', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string) => readFileSync(site + file, 'utf8');
// Like assert.match, but names the pattern instead of printing the whole page when it fails.
const has = (text: string, pattern: RegExp, where: string) => assert.ok(pattern.test(text), `${where}: expected ${pattern}`);
const lacks = (text: string, pattern: RegExp, where: string) => assert.ok(!pattern.test(text), `${where}: unexpected ${pattern}`);

// Each page, by the URL it is published at.
const PAGES: Record<string, string> = {
  'https://threebot.dev/': 'index.html',
  'https://threebot.dev/docs/': 'docs/index.html',
  'https://threebot.dev/roadmap/': 'roadmap/index.html',
  'https://threebot.dev/catalog/': 'catalog/index.html',
  'https://threebot.dev/vs/grok-bot/': 'vs/grok-bot/index.html',
  'https://threebot.dev/vs/openclaw/': 'vs/openclaw/index.html',
  'https://threebot.dev/hermes/': 'hermes/index.html',
  'https://threebot.dev/stats/': 'stats/index.html',
};
const VS_PAGES = ['vs/grok-bot/index.html', 'vs/openclaw/index.html'];
const RELEASES = 'https://github.com/swk-tools/threebot/releases/latest';
const SOURCE = 'https://github.com/swk-tools/threebot';

const jsonLd = (html: string) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
const types = (html: string) => jsonLd(html).flatMap((doc) => (doc['@graph'] ?? [doc]).flatMap((node: { '@type': string | string[] }) => node['@type']));

// The workflow copies welcome/ to the site root and to /welcome/, so a site path maps back to a file in welcome/.
const fileFor = (url: string) => {
  let file = url.replace(/[?#].*$/, '').replace(/^\/welcome\//, '/').slice(1);
  if (file === '' || file.endsWith('/')) file += 'index.html';
  return file;
};
// Built by the workflow (npm run build:ball), not checked in.
const BUILT = new Set(['img/ball.js']);

for (const [url, file] of Object.entries(PAGES)) {
  test(`${url} names itself canonical, with valid structured data and working local links`, () => {
    const html = read(file);
    has(html, new RegExp(`<link rel="canonical" href="${url.replace(/[.]/g, '\\.')}"\\s*/?>`), file);
    has(html, /<link rel="icon" href="\/welcome\/img\/favicon-32\.png"/, file);
    assert.ok(jsonLd(html).length > 0, 'has JSON-LD');
    // The workflow writes the latest release into this exact shape; anything else would silently go stale.
    const versions = html.match(/"softwareVersion": "[^"]*"/g) ?? [];
    assert.ok(versions.length > 0 && versions.every((v) => /"softwareVersion": "\d+\.\d+\.\d+"/.test(v)), `softwareVersion in ${file}`);
    for (const [, ref] of html.matchAll(/(?:href|src|poster)="(\/[^"]*)"/g)) {
      const target = fileFor(ref);
      if (!BUILT.has(target)) assert.ok(existsSync(site + target), `${file} links to ${ref}, but ${target} is missing`);
    }
    for (const [, id] of html.matchAll(/<use href="#([^"]+)"/g)) has(html, new RegExp(`id="${id}"`), `${file} uses #${id}`);
    lacks(html, /raw\.githubusercontent\.com|RokaSwK\/threebot/, `${file} points installs and links at threebot.dev and swk-tools`);
    lacks(html, /Star on GitHub/, file);
  });
}

test('the landing page also works where the gateway serves it at /welcome/: it links only to what the gateway serves', () => {
  // Every other page lives only on threebot.dev, so the landing page names it by its full URL.
  for (const [, ref] of read('index.html').matchAll(/(?:href|src|poster)="(\/[^"]*)"/g)) {
    assert.ok(landingPath(ref.replace(/[?#].*$/, '')), `index.html links to ${ref}, which the gateway does not serve; use https://threebot.dev${ref}`);
  }
});

test('At Home plays on demand with its own poster and English captions, without shipping the film in app updates', () => {
  const html = read('index.html');
  const film = html.match(/<video[^>]*data-video[^>]*>[\s\S]*?<\/video>/)?.[0] ?? '';
  has(film, /controls playsinline preload="none"/, 'launch film');
  has(film, /poster="\/welcome\/img\/film-poster\.webp\?v=3"/, 'launch poster');
  const source = film.match(/<source src="([^"]+)"/)?.[1];
  assert.equal(source, 'https://nist.al/films/media/threebot-at-home.mp4');
  has(film, /<track kind="captions"[^>]+srclang="en"[^>]+src="\/welcome\/img\/at-home\.vtt"/, 'captions');
  const track = read('img/at-home.vtt');
  assert.ok(track.startsWith('WEBVTT') && track.includes('--> 00:00:36.000'));
  assert.ok(!existsSync(site + 'img/film.mp4'));
  const workflow = readFileSync(repo + '.github/workflows/landing.yml', 'utf8');
  assert.ok(workflow.includes(`source_url="${source}"`) && workflow.includes('sha256sum --check'));
  assert.ok(workflow.includes('/welcome/img/film.mp4?v=5|g" _site/index.html _site/welcome/index.html'));
  lacks(html, /House Vibes|film\.mp4\?v=4/, 'retired cut');
});

test('the landing page describes the app and answers the common questions', () => {
  const html = read('index.html');
  const app = jsonLd(html).flatMap((doc) => doc['@graph'] ?? [doc]).find((node) => [node['@type']].flat().includes('SoftwareApplication'));
  assert.equal(app.codeRepository, SOURCE);
  assert.ok(app.featureList.length >= 8);
  assert.ok(types(html).includes('FAQPage'));
});

test('the comparison pages carry an app and an FAQ, and are linked from the landing page and docs', () => {
  for (const page of VS_PAGES) {
    const found = types(read(page));
    assert.ok(found.includes('SoftwareApplication') && found.includes('FAQPage'), `${page} has ${found}`);
  }
  for (const page of ['index.html', 'docs/index.html']) {
    has(read(page), /href="(https:\/\/threebot\.dev)?\/catalog\/"/, page);
    has(read(page), /href="(https:\/\/threebot\.dev)?\/vs\/grok-bot\/"/, page);
    has(read(page), /href="(https:\/\/threebot\.dev)?\/vs\/openclaw\/"/, page);
    has(read(page), /href="(https:\/\/threebot\.dev)?\/hermes\/"/, page);
    has(read(page), /href="(https:\/\/threebot\.dev)?\/roadmap\/"/, page);
  }
  // The landing page's #compare section links every comparison page from its .vs-links bar.
  const vsLinks = read('index.html').match(/<p class="vs-links[^"]*">([\s\S]*?)<\/p>/)?.[1] ?? '';
  for (const slug of ['grok-bot', 'openclaw']) has(vsLinks, new RegExp(`href="https://threebot\\.dev/vs/${slug}/"`), `.vs-links ${slug}`);
  // Each comparison page links the other two, in its footer and its closing "See also".
  for (const page of VS_PAGES) {
    const html = read(page);
    const footer = html.match(/<footer[\s\S]*?<\/footer>/)?.[0] ?? '';
    const see = html.match(/<p class="see">([\s\S]*?)<\/p>/)?.[1] ?? '';
    has(footer, /href="\/hermes\/"/, `${page} footer links /hermes/`);
    for (const slug of ['grok-bot', 'openclaw']) {
      if (page === `vs/${slug}/index.html`) continue;
      has(footer, new RegExp(`href="/vs/${slug}/"`), `${page} footer links /vs/${slug}/`);
      has(see, new RegExp(`href="/vs/${slug}/"`), `${page} see-also links /vs/${slug}/`);
    }
  }
});

test('the comparison tables describe the current release and stay honest', () => {
  const version = currentVersion(repo);
  for (const page of ['index.html', ...VS_PAGES]) {
    const table = read(page).match(/<div class="compare[^"]*">([\s\S]*?)<\/table>/)?.[1] ?? '';
    // The column names the release it describes; the deploy keeps that label on the latest release.
    has(table, /<th scope="col" class="us">[\s\S]*?Threebot <small class="ver">v\d+\.\d+\.\d+<\/small>/, `${page} labels the Threebot column with a version`);
    assert.ok(table.includes(`Threebot <small class="ver">v${version}</small>`), `${page} labels the column with package.json's ${version} (node scripts/sync-docs.mts)`);
    has(table, /Opt-in Nightly every 4 hours/, `${page} release cadence`);
    has(table, /Windows <code>\.exe<\/code>[\s\S]*?1&ndash;3 step first run/, `${page} install & first run`);
    has(table, /Settings &rarr; Apps/, `${page} unified Settings → Apps`);
    has(table, /18 brand-logo connectors/, `${page} brand-logo catalog`);
    lacks(table, /wallpaper|\/compact/i, `${page} drops cut features`);
  }
  for (const page of VS_PAGES) {
    const html = read(page);
    assert.ok(html.includes(`"softwareVersion": "${version}"`), `${page} carries package.json's ${version} (node scripts/sync-docs.mts)`);
    has(html, /<code>\.bot\/skills\/<\/code>/, `${page} cross-harness skills`);
    has(html, /8 (?:built-in )?languages/, `${page} languages`);
    has(html, /HTML and Mermaid/, `${page} visualizations`);
    // The installers run `threebot up` themselves now.
    lacks(html, /install\.sh \| sh &amp;&amp; threebot up|install\.ps1 \| iex; threebot up/, `${page} one-command install`);
    lacks(html, /trash|terrible|worse than/i, `${page} stays neutral`);
  }
});

test('the Hermes page leads with the standalone Hermes gateway GUI (zero T3 Code) and keeps migration separate', () => {
  const html = read('hermes/index.html');
  has(html, /<link rel="stylesheet" href="\/vs\/vs\.css" \/>/, 'shares the comparison pages\' design system');
  has(html, /<meta property="og:image" content="https:\/\/threebot\.dev\/welcome\/img\/og\.png\?v=2" \/>/, 'uses updated v2 social card');
  has(html, /<h1>A GUI for your Hermes gateways\. <span class="dim">Zero T3 Code required\.<\/span><\/h1>/, 'hero title');
  const hero = html.match(/<div class="cta">([\s\S]*?)<\/div>/)?.[1] ?? '';
  has(hero, /href="#connect"[^>]*>[\s\S]*?Connect a Hermes gateway/, 'hero Connect CTA');
  has(hero, /href="\/docs\/migrate-from-hermes\/"[^>]*>[\s\S]*?Migrate into T3-backed Threebot/, 'hero migration secondary CTA');
  // Standalone branch install & zero T3 Code workflow (#316 / feat/hermes-client).
  has(html, /https:\/\/github\.com\/swk-tools\/threebot\/pull\/316/, 'tracks #316');
  has(html, /git clone -b feat\/hermes-client https:\/\/github\.com\/swk-tools\/threebot\r?\ncd threebot\r?\nnpm run setup\r?\nnode -e "[^\n]*BOT_PASSWORD=[^\n]*"\r?\nnpm start<\/code>/, 'standalone clone/setup/start commands set a password before the first start');
  // That branch predates 1ea8343 (DNS rebinding, forged Tailscale headers): the page must not lead anyone into it open.
  has(html, /id="branch-security"[\s\S]*?don't turn on Tailscale in it[\s\S]*?1ea8343844d8b898300be28966516ff68c49f1dd/, 'says what the branch lacks');
  has(html, /not Tailscale yet/, 'the phone setup points away from Tailscale');
  lacks(html, /Remote access<\/b> \(Tailscale/, 'never recommends Tailscale on that branch');
  has(html, /API_SERVER_KEY=&lt;16\+ random chars&gt;/, 'Hermes API key setup');
  has(html, /API_SERVER_HOST=0\.0\.0\.0/, 'remote API_SERVER_HOST option');
  has(html, /127\.0\.0\.1:8642/, 'default Hermes gateway address');
  has(html, /<code>node scripts\/hermes-mock\.mts<\/code>/, 'local mock gateway option');
  has(html, /http:\/\/127\.0\.0\.1:3780/, 'Threebot local URL');
  has(html, /Connect a Hermes gateway<\/b> \(or open <b>Settings &rarr; Hermes<\/b>\)/, 'UI connect path');
  has(html, /\/p\/&lt;profile&gt;/, 'multiplexed profile support');
  has(html, /approval &amp; clarify cards/, 'interactive approval and clarify cards');
  has(html, /fallback card/, 'fallback cards');
  has(html, /model picker/, 'model picker');
  has(html, /state\.db/, 'read-only discovery never opens state.db');
  // Must not advertise the T3 Code installer scripts on the standalone Hermes GUI page.
  lacks(html, /threebot\.dev\/install\.sh|threebot\.dev\/install\.ps1/, 'no T3 Code installer commands on /hermes/');
  // Separate migration section linking to /docs/migrate-from-hermes/.
  has(html, /Want to migrate from Hermes into T3 Code-backed Threebot instead\?/, 'dedicated migration section');
  has(html, /href="\/docs\/migrate-from-hermes\/"[^>]*>[\s\S]*?Read the Hermes migration guide/, 'migration guide CTA');
  has(html, /"@type": "HowTo"/, 'HowTo structured data');
});

test('the landing page ships an interactive Model Picker with latest Claude, Codex, Gemini and Meta models', () => {
  const html = read('index.html');
  has(html, /data-mp-sheet/, 'interactive model picker sheet');
  has(html, /id="i-gemini"/, 'Gemini symbol');
  has(html, /id="i-meta"/, 'Meta symbol');
  for (const model of [
    'Claude Opus 5.5', 'Claude Sonnet 5.5', 'Claude Fable 5.2', 'Claude Haiku 5.5',
    'GPT-6.2 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna',
    'Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Gemini 4 Carbon', 'Gemini 4 Argon',
    'Muse Wonder', 'Muse Spark 1.3', 'Muse Ember 1.1',
  ]) has(html, new RegExp(model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `model ${model}`);
  lacks(html, /model-sheet\.webp/, 'static model-sheet image replaced');
  lacks(html, /Claude Opus 4\.|Claude Fable 5\.[01]\b|Claude Opus 5(?!\.5)\b|GPT-[45]\b|Gemini [23]\b/, 'no legacy models');
  has(html, /Google Gemini/, 'Google Gemini listed');
  has(html, /Meta Muse Code/, 'Meta Muse Code listed');
});

test('the roadmap page shows upcoming Soon™ work and dated shipped releases with live stars', () => {
  const html = read('roadmap/index.html');
  // Reject noncanonical row markup (e.g. single-quoted data-status) so nothing slips past the counter or guards.
  const allArticles = [...html.matchAll(/<article\b[^>]*>/g)];
  const rows = [...html.matchAll(/<article class="rm-row([^"]*)" data-status="(upcoming|shipped)">/g)];
  assert.equal(rows.length, allArticles.length, 'every roadmap <article> uses canonical double-quoted class="rm-row..." data-status="upcoming|shipped"');
  const statuses = rows.map((match) => match[2]);
  for (const filter of ['all', 'upcoming', 'shipped']) {
    const count = statuses.filter((status) => filter === 'all' || status === filter).length;
    assert.ok(count > 0);
    assert.ok(html.includes(`data-count-${filter}>${count}</span>`), `static ${filter} count matches the timeline`);
  }
  for (const path of ['labels/help%20wanted', 'blob/main/CONTRIBUTING.md', 'issues/new?template=proposal.yml']) {
    assert.ok(html.includes(`href="https://github.com/swk-tools/threebot/${path}"`), path);
  }
  has(html, /data-filter="upcoming"/, 'upcoming filter');
  has(html, /data-filter="shipped"/, 'shipped filter');
  has(html, /Soon&trade;/, 'Soon™ badge');
  has(html, /https:\/\/github\.com\/swk-tools\/threebot\/releases\/tag\/v0\.1\.40/, 'v0.1.40 release link');
  has(html, /https:\/\/github\.com\/swk-tools\/threebot\/releases\/tag\/v0\.1\.0/, 'v0.1.0 release link');
  has(html, /<span data-star-count>\d+(?:\.\d+)?[KMBT]?<\/span>/, 'roadmap star badge');
  has(html, /https:\/\/api\.github\.com\/repos\/swk-tools\/threebot["']/, 'roadmap live star fetch');
  // The timeline draws its spine from the first row to the last: one is-first (the first upcoming item), one is-last (v0.1.0).
  assert.deepEqual(rows.filter((r) => /is-first/.test(r[1])).map((r) => r.index), [rows[0].index]);
  assert.deepEqual(rows.filter((r) => /is-last/.test(r[1])).map((r) => r.index), [rows.at(-1)?.index]);
  assert.equal(rows[0][2], 'upcoming');
  assert.ok(html.slice(rows.at(-1)?.index).includes('releases/tag/v0.1.0"'), 'v0.1.0 closes the timeline');
  // Every upcoming row comes before every shipped one.
  assert.ok(rows.findIndex((r) => r[2] === 'shipped') > rows.findLastIndex((r) => r[2] === 'upcoming'));
});

test('the roadmap and the landing page follow release-notes/ and lead with what is next', () => {
  const roadmap = read('roadmap/index.html');
  const landing = read('index.html');
  // Every stable release since the notes began has a row, newest first, and the newest is also on the landing page.
  const notes = readdirSync(repo + 'release-notes')
    .map((name) => /^v(\d+)\.(\d+)\.(\d+)\.md$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .sort((a, b) => Number(b[1]) - Number(a[1]) || Number(b[2]) - Number(a[2]) || Number(b[3]) - Number(a[3]))
    .map((m) => `${m[1]}.${m[2]}.${m[3]}`);
  const shipped = roadmap.slice(roadmap.indexOf('<!-- sync:shipped-releases:start -->'), roadmap.indexOf('<!-- sync:shipped-releases:end -->'));
  assert.deepEqual([...shipped.matchAll(/releases\/tag\/v(\d+\.\d+\.\d+)/g)].map((m) => m[1]), notes, 'run node scripts/sync-docs.mts');
  const recent = landing.slice(landing.indexOf('<!-- sync:recent-releases:start -->'), landing.indexOf('<!-- sync:recent-releases:end -->'));
  assert.deepEqual([...recent.matchAll(/releases\/tag\/v(\d+\.\d+\.\d+)/g)].map((m) => m[1]), notes.slice(0, 3));
  lacks(shipped + recent, /\*\*|\]\(|href="#"/, 'release rows render Markdown, not raw asterisks or link syntax');
  assert.ok(roadmap.includes(`"softwareVersion": "${currentVersion(repo)}"`) && landing.includes(`<b data-release-name>Threebot ${currentVersion(repo)}</b>`));

  // What is next: assert each Upcoming card individually with exact URL boundaries so wrong links cannot pass.
  const upcomingCards = [...roadmap.matchAll(/<article class="rm-row[^"]*" data-status="upcoming">[\s\S]*?<\/article>/g)].map((m) => m[0]);
  assert.equal(upcomingCards.length, 4, 'roadmap has 4 Upcoming cards');
  const cardByHeading = (title: string) => {
    const found = upcomingCards.find((card) => card.includes(`<h3>${title}</h3>`));
    assert.ok(found, `roadmap Upcoming has card "${title}"`);
    return found;
  };
  has(cardByHeading('Topics: several named conversations per Bot'), /href="https:\/\/github\.com\/swk-tools\/threebot\/issues\/443"[\s\S]*?@juavazmor/, 'roadmap #443');
  has(cardByHeading('Sandboxed desktop per Bot'), /href="https:\/\/github\.com\/swk-tools\/threebot\/issues\/37"[\s\S]*?one shared VM or one per Bot/, 'roadmap #37');
  has(cardByHeading('Standalone Hermes gateway client'), /href="https:\/\/github\.com\/swk-tools\/threebot\/pull\/316"/, 'roadmap #316');
  has(cardByHeading('Compact read-only Bot Details overview'), /href="https:\/\/github\.com\/swk-tools\/threebot\/issues\/335"/, 'roadmap #335');

  const comingSoonStart = landing.indexOf('Coming Soon&trade;');
  const recentStart = landing.indexOf('Recently shipped');
  assert.ok(comingSoonStart >= 0 && recentStart > comingSoonStart, 'landing page has Coming Soon before Recently shipped');
  const upcomingLanding = landing.slice(comingSoonStart, recentStart);
  const comingSoonCards = [...upcomingLanding.matchAll(/<li class="rm-mini">[\s\S]*?<\/li>/g)].map((m) => m[0]);
  assert.equal(comingSoonCards.length, 4, 'landing page has 4 Coming Soon cards');
  has(comingSoonCards[0], /Topics: several named conversations per Bot[\s\S]*?@juavazmor[\s\S]*?href="https:\/\/github\.com\/swk-tools\/threebot\/issues\/443"/, 'landing #443');
  has(comingSoonCards[1], /Sandboxed desktop per Bot[\s\S]*?one shared VM or one per Bot[\s\S]*?href="https:\/\/github\.com\/swk-tools\/threebot\/issues\/37"/, 'landing #37');
  has(comingSoonCards[2], /Standalone Hermes gateway client[\s\S]*?href="https:\/\/github\.com\/swk-tools\/threebot\/pull\/316"/, 'landing #316');
  has(comingSoonCards[3], /Compact read-only Bot Details overview[\s\S]*?href="https:\/\/github\.com\/swk-tools\/threebot\/issues\/335"[\s\S]*?href="https:\/\/github\.com\/swk-tools\/threebot\/labels\/help%20wanted"[^>]*>help wanted<\/a>/, 'landing #335');

  const upcomingRoadmap = upcomingCards.join('\n');
  for (const [label, html] of [['roadmap Upcoming', upcomingRoadmap], ['landing Coming Soon', upcomingLanding]] as const) {
    lacks(html, /Redesign the model &amp; effort selector|issues\/365(?=["'#\s/]|$)/, `${label}: #365 shipped in v0.1.56`);
    lacks(html, /Filter project tasks by owner/, `${label}: Projects owner filter shipped in v0.1.56`);
    lacks(html, /1Password as an optional Vault source/, `${label}: 1Password shipped in v0.1.62`);
    lacks(html, /Keyboard shortcuts cheat sheet modal|issues\/528(?=["'#\s/]|$)|pull\/531(?=["'#\s/]|$)/, `${label}: #528 shipped in v0.1.63`);
    lacks(html, /Export a Bot or Room conversation as Markdown|issues\/529(?=["'#\s/]|$)/, `${label}: #529 shipped in v0.1.63`);
    lacks(html, /Collapse completed one-shot routines|issues\/530(?=["'#\s/]|$)/, `${label}: #530 shipped in v0.1.63`);
  }
  lacks(landing, /Multi-machine phase 2|remote project Bots/, 'remote project Bots shipped long ago');

  // Guard against drift: no issue or PR shipped in ROADMAP.md or release-notes/ (or known-shipped history) may stay in Upcoming.
  const roadmapMd = readFileSync(repo + 'ROADMAP.md', 'utf8').replace(/\r\n?/g, '\n');
  const shippedMdStart = roadmapMd.indexOf('## Recently shipped');
  const howShipStart = roadmapMd.indexOf('## How changes ship');
  assert.ok(shippedMdStart >= 0 && howShipStart > shippedMdStart, 'ROADMAP.md has Recently shipped before How changes ship');
  const shippedMd = roadmapMd.slice(shippedMdStart, howShipStart);
  const upcomingMd = roadmapMd.slice(0, shippedMdStart);
  // Durable shipped issue IDs whose release-notes file only names their PR (survives ROADMAP.md rolling its 10-release window).
  const shippedNumbers = new Set<string>(['365', '506']);
  for (const [, id] of shippedMd.replace(/\btoward\s+\[#\d+\]\([^)]*\)/gi, '').matchAll(/github\.com\/swk-tools\/threebot\/(?:issues|pull)\/(\d+)/g)) {
    shippedNumbers.add(id);
  }
  for (const ver of notes) {
    const note = readFileSync(`${repo}release-notes/v${ver}.md`, 'utf8').replace(/\r\n?/g, '\n').replace(/\btoward\s+#\d+\b/gi, '');
    for (const [, id] of note.matchAll(/#(\d+)\b/g)) shippedNumbers.add(id);
  }
  for (const known of ['365', '348', '370', '373', '381', '506', '515', '528', '529', '530']) {
    assert.ok(shippedNumbers.has(known), `shipped-item extractor covers #${known}`);
  }
  for (const [label, html] of [['roadmap/index.html', upcomingRoadmap], ['index.html', upcomingLanding]] as const) {
    for (const [, kind, id] of html.matchAll(/github\.com\/swk-tools\/threebot\/(issues|pull)\/(\d+)/g)) {
      assert.ok(!shippedNumbers.has(id), `${label} Upcoming still links shipped ${kind}/${id}`);
    }
    for (const [, urlId, textId] of html.matchAll(/href="https:\/\/github\.com\/swk-tools\/threebot\/(?:issues|pull)\/(\d+)"[^>]*>(?:PR\s+)?#(\d+)<\/a>/g)) {
      assert.equal(urlId, textId, `${label} Upcoming link #${textId} points to /${urlId}`);
    }
  }
  // Check every link anywhere in ROADMAP.md above Recently shipped, ignoring explicit historical "shipped in [#N]" context (e.g. #370 on #335).
  const activeUpcomingMd = upcomingMd.replace(/\bshipped in \[#\d+\]\([^)]*\)/gi, '');
  for (const [, kind, id] of activeUpcomingMd.matchAll(/github\.com\/swk-tools\/threebot\/(issues|pull)\/(\d+)/g)) {
    assert.ok(!shippedNumbers.has(id), `ROADMAP.md still lists shipped ${kind}/${id} above Recently shipped`);
  }
  for (const ref of ['issues/443', 'issues/335', 'pull/316', 'issues/37']) {
    has(upcomingMd, new RegExp(`https://github\\.com/swk-tools/threebot/${ref}\\)`), `ROADMAP.md links ${ref}`);
  }
});

test('every call to action offers Download and the GitHub source', () => {
  for (const file of ['index.html', ...VS_PAGES]) {
    const ctas = [...read(file).matchAll(/<div class="cta[^"]*">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
    assert.ok(ctas.length >= 2, `${file} has a hero and a closing call to action`);
    for (const cta of ctas) {
      has(cta, new RegExp(`href="${RELEASES}"[^>]*>[\\s\\S]*?Download`), file);
      has(cta, new RegExp(`href="${SOURCE}"[^>]*>[\\s\\S]*?View (?:source )?on GitHub`), file);
    }
  }
});

test('the landing page leads with Download and shows the GitHub star count in the nav and both GitHub CTAs', () => {
  const html = read('index.html');
  const counts = [...html.matchAll(/<span data-star-count>(\d+(?:\.\d+)?[KMBT]?)<\/span>/g)];
  assert.equal(counts.length, 3, 'nav, hero CTA, and closing CTA each carry a star count');
  has(html, new RegExp(`<nav[\\s\\S]*?href="${SOURCE}"[^>]*>[\\s\\S]*?GitHub[\\s\\S]*?data-star-count[\\s\\S]*?</nav>`), 'nav GitHub button');
  has(html, new RegExp(`<nav[\\s\\S]*?<a class="btn sm[^"]*" href="${RELEASES}"[^>]*>Download</a>[\\s\\S]*?</nav>`), 'nav Download button');
  const ctas = [...html.matchAll(/<div class="cta[^"]*">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
  assert.equal(ctas.length, 2, 'index.html has a hero and a closing CTA');
  for (const cta of ctas) {
    has(cta, new RegExp(`href="${SOURCE}"[^>]*>[\\s\\S]*?View on GitHub[\\s\\S]*?data-star-count`), 'index.html CTA');
  }
  has(html, /https:\/\/api\.github\.com\/repos\/swk-tools\/threebot["']/, 'live star count fetch');
  // Download and the star count come straight after the lede, before the install box, so they sit above the fold.
  const hero = html.slice(html.indexOf('<header class="hero"'), html.indexOf('</header>'));
  const [heroCta, heroInstall] = [hero.indexOf('<div class="cta'), hero.indexOf('id="install"')];
  assert.ok(heroCta >= 0 && heroCta < heroInstall, 'the hero CTA comes before the install box');
});

test('the sitemap and robots.txt list every page', () => {
  const urls = [...read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const docGuideUrls = readdirSync(site + 'docs', { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(`${site}docs/${entry.name}/index.html`))
    .map((entry) => `https://threebot.dev/docs/${entry.name}/`);
  assert.deepEqual(
    urls.sort(),
    [...Object.keys(PAGES), ...docGuideUrls, 'https://threebot.dev/llms.txt', 'https://threebot.dev/llms-full.txt'].sort(),
  );
  const robots = read('robots.txt');
  assert.match(robots, /^Allow: \/$/m);
  assert.match(robots, /^Sitemap: https:\/\/threebot\.dev\/sitemap\.xml$/m);
  assert.match(robots, /llms\.txt/);
  assert.match(robots, /llms-full\.txt/);
});

const catalog = () => JSON.parse(read('catalog/index.json'));

test('the catalog directory ships a valid bundled threebot-catalog-v1 index with a safe brand icon per connector', () => {
  const index = catalog();
  assert.equal(index.schemaVersion, 'threebot-catalog-v1');
  assert.equal(index.catalogRepo, 'swk-tools/threebot-catalog');
  assert.ok(index.connectors.length >= 18 && index.templates.length >= 14, 'all connectors and templates are bundled');
  assert.equal(index.counts.connectors, index.connectors.length);
  assert.equal(index.counts.templates, index.templates.length);
  for (const c of index.connectors) {
    assert.equal(c.schemaVersion, 'threebot-connector-v1', c.id);
    assert.ok(index.categories.connectors.includes(c.category), `${c.id} category`);
    assert.match(c.iconUrl, new RegExp(`^https://raw\\.githubusercontent\\.com/swk-tools/threebot-catalog/main/v1/icons/${c.id}\\.svg$`));
    const svg = read(`catalog/icons/${c.id}.svg`);
    has(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `icons/${c.id}.svg`);
    assert.doesNotThrow(() => assertSafeSvgContent(svg, `icons/${c.id}.svg`));
  }
  // The deploy publishes a fetched icon only if this allowlist accepts it; these slip past a simple blocklist.
  for (const bad of [
    '<svg viewBox="0 0 1 1" onload ="alert(1)"></svg>',
    "<svg viewBox='0 0 1 1'><use href='//evil.example/x.svg#a'/></svg>",
    '<svg viewBox="0 0 1 1"><image href="#a"/></svg>',
  ]) assert.throws(() => assertSafeSvgContent(bad), bad);
  for (const t of index.templates) {
    assert.equal(t.schemaVersion, 'threebot-template-v2', t.id);
    assert.ok(index.categories.templates.includes(t.category), `${t.id} category`);
    assert.equal(t.starterPrompts.length, 3, t.id);
    for (const id of t.recommendedConnectors) assert.ok(index.connectors.some((c) => c.id === id), `${t.id} recommends a catalog connector ${id}`);
  }
});

test('the catalog page browses connectors and templates and submits through GitHub with a schema and secret guard', () => {
  const html = read('catalog/index.html');
  // Data: relative ./index.json so it works at /catalog/ and /welcome/catalog/, and nothing from a CDN.
  has(html, /new URL\("index\.json", location\.href\)/, 'loads ./index.json');
  lacks(html, /<script[^>]+src="(?!\/welcome\/img\/(?:count|install-box)\.js")|<link[^>]+stylesheet[^>]+https?:/, 'no external runtime dependencies');
  has(html, /`icons\/\$\{c\.id\}\.svg`/, 'renders bundled brand icons');
  has(html, /referrerpolicy: "no-referrer"/, 'icons load without a referrer');
  // Browse: tabs with counts, search, category and trust filters, shareable URLs.
  has(html, /role="tab"[^>]*data-tab="connectors"[\s\S]*?MCP Connectors[\s\S]*?data-count="connectors">18</, 'connectors tab');
  has(html, /role="tab"[^>]*data-tab="templates"[\s\S]*?Bot Templates[\s\S]*?data-count="templates">14</, 'templates tab');
  has(html, /type="search"[^>]*data-search/, 'search input');
  has(html, /data-trust-value="official"[\s\S]*?Official Verified[\s\S]*?data-trust-value="community"[\s\S]*?Reviewed Community/, 'trust filter');
  has(html, /params\.get\("tab"\)[\s\S]*params\.get\("q"\)/, 'tab and q query parameters');
  has(html, /Copy config[\s\S]*Copy JSON[\s\S]*Download \.json/, 'copy and download actions');
  has(html, /T3 Code, Claude, Codex, Cursor, Antigravity, OpenCode & ACP/, 'harness compatibility');
  // Submit: both schemas, PR and issue links, URL length fallback, and the secret/PII guard.
  has(html, /href="#submit" data-open-submit[^>]*>[\s\S]*?Submit to Catalog/, 'Submit to Catalog button');
  has(html, /threebot-connector-v1[\s\S]*threebot-template-v2/, 'both schema versions');
  has(html, /\$\{REPO\}\/new\/main\?filename=/, 'PR link via github.com/.../new/main?filename=');
  has(html, /\$\{REPO\}\/issues\/new\?` \+ new URLSearchParams/, 'issue link');
  for (const field of ['template: "submit-connector.yml"', 'url_or_command:', 'docs_url:', 'icon_url:', 'template: "submit-template.yml"', 'summary: j.tagline']) {
    assert.ok(html.includes(field), `issue form prefill ${field}`);
  }
  has(html, /const REPO = "https:\/\/github\.com\/swk-tools\/threebot-catalog"/, 'catalog repo');
  has(html, /const PR_LIMIT = 6500/, 'long JSON goes through the clipboard');
  has(html, /prefilled\.length > PR_LIMIT/, 'the limit is measured on the encoded link, not the raw JSON');
  lacks(html, /window\.open\([^)]*noopener/, 'window.open keeps its return value, so a successful open does not also navigate this tab');
  for (const pattern of ['PRIVATE KEY', 'sk-', 'gh[pousr]_', 'github_pat_', 'xox', 'AKIA', 'AIza', 'Bearer', 'Email address', 'Phone number']) {
    assert.ok(html.includes(pattern), `secret guard covers ${pattern}`);
  }
  has(html, /const privateHost = /, 'blocks private and loopback hosts');
  has(html, /stdioCommands: \["npx", "uvx", "node", "python", "python3", "deno", "bunx", "docker"\]/, 'stdio command allowlist');
  has(html, /id="c-icon"[^>]*type="url"/, 'optional connector icon URL');
});

// Pages whose nav must surface Catalog, Roadmap and Docs on phones, with the CSS that styles their nav.
const NAV_PAGES: Record<string, string> = {
  'index.html': 'index.html', 'roadmap/index.html': 'roadmap/index.html', 'catalog/index.html': 'catalog/index.html',
  'vs/grok-bot/index.html': 'vs/vs.css', 'vs/openclaw/index.html': 'vs/vs.css', 'hermes/index.html': 'vs/vs.css',
  'docs/index.html': 'docs/index.html', 'docs/catalog-templates/index.html': 'docs/catalog-templates/index.html',
  'stats/index.html': 'stats/index.html',
};
test('every page links Catalog, Roadmap and Docs in its nav and keeps them on phones (no hidden nav at 760px)', () => {
  for (const [page, cssFile] of Object.entries(NAV_PAGES)) {
    const nav = read(page).match(/<nav class="nav"[\s\S]*?<\/nav>/)?.[0] ?? '';
    const links = nav.match(/<div class="links">([\s\S]*?)<\/div>/)?.[1] ?? '';
    for (const [label, path] of [['Catalog', 'catalog'], ['Roadmap', 'roadmap'], ['Docs', 'docs']]) {
      has(links, new RegExp(`<a href="(https://threebot\\.dev)?/${path}/"(?![^>]*class="opt")[^>]*>${label}</a>`), `${page} nav ${label} (not optional)`);
    }
    const css = read(cssFile);
    const phone = css.slice(css.indexOf('@media (max-width: 760px)'));
    assert.ok(css.includes('@media (max-width: 760px)'), `${cssFile} has a phone layout`);
    lacks(phone.slice(0, phone.indexOf('\n}')), /\.nav \.links \{ display: none; \}|\.nav a:not\(\.brand\):not\(\.btn\) \{ display: none; \}/, `${cssFile} keeps nav links on phones`);
    has(phone, /\.nav \.links \{ order: 9; flex: 1 0 100%;[^}]*overflow-x: auto;/, `${cssFile} puts the links on their own scrollable row`);
  }
  // Footers name the catalog too.
  for (const page of ['index.html', 'roadmap/index.html', 'catalog/index.html', 'docs/index.html', ...VS_PAGES]) {
    const footer = read(page).match(/<footer[\s\S]*?<\/footer>/)?.[0] ?? '';
    has(footer, /href="(https:\/\/threebot\.dev)?\/catalog\/"/, `${page} footer links the catalog`);
  }
  has(read('index.html'), /class="catalog-link" href="https:\/\/threebot\.dev\/catalog\/"/, 'landing page body links the catalog');
  has(read('docs/catalog-templates/index.html'), /href="https:\/\/threebot\.dev\/catalog\/"/, 'the catalog guide links the directory');
});

test('llms.txt and llms-full.txt document the catalog directory, its source repo and every comparison page', () => {
  for (const file of ['llms.txt', 'llms-full.txt']) {
    has(read(file), /https:\/\/threebot\.dev\/catalog\//, file);
    has(read(file), /swk-tools\/threebot-catalog/, file);
    for (const slug of ['grok-bot', 'openclaw']) has(read(file), new RegExp(`https://threebot\\.dev/vs/${slug}/`), `${file} ${slug}`);
  }
  for (const file of ['llms.txt', 'llms-full.txt']) {
    has(read(file), /https:\/\/threebot\.dev\/hermes\//, `${file} links the Hermes page`);
    has(read(file), /https:\/\/threebot\.dev\/docs\/migrate-from-hermes\//, `${file} links the Hermes agent guide`);
  }
  has(read('llms.txt'), /## Hermes Agent\r?\n\r?\n- \[Threebot for Hermes \(standalone GUI\)\]/, 'llms.txt Hermes Agent section');
  has(read('llms-full.txt'), /### Threebot for Hermes \(standalone GUI & migration\)[\s\S]*?zero T3 Code[\s\S]*?never read/, 'llms-full.txt Hermes section');
  has(read('llms-full.txt'), /\*\*Can I use Threebot with Hermes Agent \(standalone GUI or migration\)\?\*\*/, 'llms-full.txt Hermes FAQ');
  has(read('llms-full.txt'), /# Migrate from Hermes Agent[\s\S]*?request_secret/, 'llms-full.txt carries the whole agent guide');
});

test('catalog cards deep-link and copy a shareable link, and ?submit= lands in the Submit form with a paste box', () => {
  const html = read('catalog/index.html');
  // Deep links: ?tab=<tab>&item=<id> (and #template-<id> / #connector-<id>) open, highlight and scroll to one card.
  has(html, /const SITE = "https:\/\/threebot\.dev\/catalog\/"/, 'shared links point at the public directory');
  has(html, /params\.get\("item"\)/, 'item query parameter');
  has(html, /#\(template\|connector\)-/, 'card hash deep links');
  has(html, /if \(state\.item\) p\.set\("item", state\.item\)/, 'the item stays in the URL until you browse away');
  has(html, /const focusItem = \(\) => \{[\s\S]*?card\.classList\.add\("linked"\)[\s\S]*?more\.open = true[\s\S]*?scrollIntoView/, 'opens, highlights and scrolls to the linked card');
  has(html, /\.card\.linked \{/, 'linked card style');
  // A Copy link button on every connector and template card.
  has(html, /const itemLink = \(tab, id\) => `\$\{SITE\}\?` \+ new URLSearchParams\(\{ tab, item: id \}\)/, 'item link builder');
  has(html, /linkBtn\("connectors", c\.id, c\.name\)/, 'connector cards copy a link');
  has(html, /linkBtn\("templates", t\.id, t\.name\)/, 'template cards copy a link');
  has(html, /"Copy link"/, 'Copy link label');
  has(html, /<symbol id="i-link"/, 'link icon');
  // ?submit=template|connector or #submit opens the form; from the app, the paste box opens with the JSON ready.
  has(html, /const ask = params\.get\("submit"\)/, 'submit query parameter');
  has(html, /ask === "template" \|\| ask === "connector"/, 'submit kind preset');
  has(html, /<details class="importer" data-importer>[\s\S]*?Paste JSON to fill the form[\s\S]*?data-import-text[\s\S]*?data-import-fill[\s\S]*?data-import-paste/, 'paste/import box in the Submit form');
  has(html, /j\.schemaVersion === "threebot-template-v2"\) fillTemplate\(j\)[\s\S]*?j\.schemaVersion === "threebot-connector-v1"\) fillConnector\(j\)/, 'imports both schemas');
  has(html, /!i\.closest\("\[data-importer\]"\)/, 'the secret guard scans the filled fields, not the raw paste box');
  // Routine gates survive an import (and can be written by hand), validated like the catalog does.
  has(html, /name: "r-gate"[\s\S]*?name: "r-gate-timeout"/, 'routine gate fields');
  has(html, /prefill\.gateScript[\s\S]*?prefill\.gateTimeoutSeconds/, 'import keeps routine gates');
  has(html, /if \(gate\) r\.gateScript = gate;[\s\S]*?gate script needs 3–600 characters[\s\S]*?gate timeout must be 1–60 whole seconds/, 'gates are serialized and validated');
  has(html, /Settings → Apps → Browse/, 'connector cards point at Settings → Apps');
  lacks(html, /Settings → MCP servers → Browse Catalog|Settings &rarr; MCP servers/, 'no pre-#295 settings path');
});

test('the deploy workflow publishes the pages, the llms files and both installers', () => {
  const workflow = readFileSync(repo + '.github/workflows/landing.yml', 'utf8');
  for (const line of [
    'cp -R web/public/welcome/vs _site/vs',
    'cp -R web/public/welcome/hermes _site/hermes',
    'cp -R web/public/welcome/stats _site/stats',
    'cp -R web/public/welcome/docs _site/docs',
    'cp -R web/public/welcome/roadmap _site/roadmap',
    'cp -R web/public/welcome/catalog _site/catalog',
    'cp web/public/welcome/llms.txt _site/llms.txt',
    'cp web/public/welcome/llms-full.txt _site/llms-full.txt',
    'cp install.sh _site/install.sh',
    'cp install.ps1 _site/install.ps1',
    'cp web/src/landing/sw-reset.js _site/sw.js',
  ]) assert.ok(workflow.includes(line), line);
  assert.match(workflow, /_site\/vs\/\*\/index\.html/, 'the release version is written into the comparison pages too');
  assert.match(workflow, /<small class=\\"ver\\">v\$version<\/small>[^\n]*_site\/vs\/\*\/index\.html/, 'the comparison tables carry the latest release label');
  assert.match(workflow, /softwareVersion[^\n]*_site\/hermes\/index\.html _site\/welcome\/hermes\/index\.html/, 'the release version is written into the Hermes page too');
  assert.match(workflow, /_site\/roadmap\/index\.html/, 'the release version and stars are written into the roadmap page too');
  assert.match(workflow, /data-star-count/, 'the live star count is written into the landing page on deploy');
  assert.match(workflow, /sed -i "s\|\\"softwareVersion\\"[^\n]*_site\/catalog\/index\.html _site\/welcome\/catalog\/index\.html/, 'the release version is written into the catalog page');
  assert.match(workflow, /data-star-count>\$label[^\n]*_site\/catalog\/index\.html _site\/welcome\/catalog\/index\.html/, 'the star count is written into the catalog page');
  assert.ok(existsSync(repo + 'install.ps1') && existsSync(repo + 'install.sh'));
  // The live catalog: refreshed on catalog_updated dispatches and daily, validated before it replaces the snapshot.
  assert.match(workflow, /repository_dispatch:\s*\n\s*types: \[catalog_updated\]/, 'catalog_updated dispatch trigger');
  assert.match(workflow, /schedule:\s*\n\s*- cron: "[^"]+"/, 'daily cron trigger');
  assert.ok(workflow.includes('https://raw.githubusercontent.com/swk-tools/threebot-catalog/main/v1/index.json'), 'fetches the live catalog');
  assert.match(workflow, /j\.schemaVersion === "threebot-catalog-v1"[\s\S]*j\.connectors\.length > 0[\s\S]*j\.templates\.length > 0/, 'validates the live catalog before using it');
  assert.ok(workflow.includes('cp "$live" _site/catalog/index.json') && workflow.includes('cp "$live" _site/welcome/catalog/index.json'), 'writes both catalog copies');
  assert.match(workflow, /keeping the bundled snapshot/, 'falls back to the bundled snapshot');
  assert.ok(workflow.includes('v1/icons/$id.svg'), 'syncs connector icons');
  assert.ok(workflow.includes('node scripts/catalog-svg.mts "$icon"'), 'fetched icons pass the catalog SVG allowlist');
  assert.ok(workflow.indexOf('Write in the live catalog') < workflow.indexOf('upload-pages-artifact'), 'the catalog is written before upload');
  for (const file of ['llms.txt', 'llms-full.txt']) assert.match(read(file), /threebot\.dev\/install\.sh/);
});

test('the task guides answer "daily GitHub digest" and "T3 Code from your phone" directly and are linked from every entry point', () => {
  const guides = {
    'github-daily-digest': {
      title: 'Schedule a daily GitHub repo digest with a self-hosted Bot',
      serp: 'Daily GitHub Repo Digest Bot on T3 Code — Threebot Docs',
      source: 'docs/github-daily-digest.md',
      questions: 4,
    },
    'phone-access': {
      title: 'Use T3 Code from your phone with a self-hosted Bot',
      serp: 'Use T3 Code Bots From Your Phone \\(Self-Hosted\\) — Threebot',
      source: 'docs/phone-access.md',
      questions: 5,
    },
  } as const;
  const landing = read('index.html');
  const hub = read('docs/index.html');
  const llms = read('llms.txt');
  const full = read('llms-full.txt');
  const sitemap = read('sitemap.xml');
  for (const [slug, { title, serp, source, questions }] of Object.entries(guides)) {
    const url = `https://threebot.dev/docs/${slug}/`;
    const page = read(`docs/${slug}/index.html`);
    // The search result title is curated (short enough not to be cut); the page and llms.txt keep the guide's H1.
    has(page, new RegExp(`<title>${serp}</title>`), `${slug} title`);
    has(page, new RegExp(`<h1>${title}</h1>`), `${slug} heading`);
    // Its FAQ section becomes FAQPage data, question for question.
    const faqPage = jsonLd(page).flatMap((doc) => doc['@graph'] ?? [doc]).find((node: { '@type': string }) => node['@type'] === 'FAQPage');
    assert.equal(faqPage?.mainEntity.length, questions, `${slug} FAQPage`);
    for (const { name, acceptedAnswer } of faqPage.mainEntity) {
      assert.ok(page.includes(`>${name.replace(/&/g, '&amp;').replace(/'/g, '&#39;')}</h3>`), `${slug} shows "${name}" on the page`);
      assert.ok(acceptedAnswer.text.length > 40 && !/[`*[\]]/.test(acceptedAnswer.text), `${slug} answer is plain text`);
    }
    has(page, new RegExp(`<link rel="canonical" href="${url.replace(/[.]/g, '\\.')}"`), `${slug} canonical`);
    // A complete, front-loaded sentence: the summary is the guide's first paragraph, and a long one gets clipped with "…".
    has(page, /<meta name="description" content="[^"…]{60,200}[.!?]"/, `${slug} description is one short complete sentence`);
    has(page, /<meta property="og:description" content="[^"…]{60,200}[.!?]"/, `${slug} social description is complete`);
    has(page, /<h2 id="short-answer">Short answer<\/h2>/, `${slug} leads with a short answer`);
    has(page, /<a class="btn" href="\/#install">Install Threebot<\/a>/, `${slug} offers the install as the first step`);
    has(sitemap, new RegExp(`<loc>${url.replace(/[.]/g, '\\.')}</loc>`), `sitemap lists ${slug}`);
    assert.ok(landing.includes(`href="${url}"`), `the landing FAQ links ${slug}`);
    assert.ok(hub.includes(`href="/docs/${slug}/"`), `the docs hub links ${slug}`);
    assert.ok(llms.includes(`[${title}](${url})`), `llms.txt lists ${slug}`);
    assert.ok(full.includes(url), `llms-full.txt links ${slug}`);
    assert.ok(existsSync(repo + source), `${source} is the canonical source`);
  }
  // The landing FAQ answers both questions in the page and in its FAQPage data.
  const faq = jsonLd(landing).flatMap((doc) => doc['@graph'] ?? [doc]).find((node: { '@type': string }) => node['@type'] === 'FAQPage');
  const names = faq.mainEntity.map((q: { name: string }) => q.name);
  for (const question of ['Can I use T3 Code from my phone?', 'Can a Bot send me a daily GitHub repo digest?']) {
    assert.ok(names.includes(question), `FAQPage has "${question}"`);
    assert.ok(landing.includes(`<h3>${question}</h3>`), `the visible FAQ has "${question}"`);
  }
  // The digest guide is a working recipe: read-only prompt, example output, quiet days, and honest limits.
  const digest = readFileSync(repo + 'docs/github-daily-digest.md', 'utf8');
  has(digest, /Read only\..*\r?\nNever comment, review, label, assign, merge, close, push, re-run jobs or edit anything\./, 'digest prompt is read-only');
  has(digest, /ends with \(pass\)/, 'digest prompt passes quietly');
  has(digest, /routine_progress_read[\s\S]*routine_progress_save/, 'digest prompt keeps its place');
  has(digest, /## What a digest looks like/, 'digest shows an example');
  has(digest, /made-up repository/, 'the example is labeled as an example');
  has(digest, /"Read only" is an instruction, not a sandbox/, 'digest is honest about permissions');
  // The phone guide routes to the existing platform and remote-access guides instead of repeating them.
  const phone = readFileSync(repo + 'docs/phone-access.md', 'utf8');
  for (const link of ['mobile-ios.md', 'mobile-android.md', 'cloudflare-access.md', 'self-hosting.md#reaching-it-from-your-phone']) {
    assert.ok(phone.includes(`(${link}`), `phone guide links ${link}`);
  }
  has(phone, /Get Threebot for mobile/, 'phone guide names the QR dialog');
  for (const guide of ['mobile-ios.md', 'mobile-android.md', 'self-hosting.md']) {
    assert.ok(readFileSync(repo + 'docs/' + guide, 'utf8').includes('(phone-access.md)'), `${guide} points to the phone guide`);
  }
  assert.ok(readFileSync(repo + 'docs/routines.md', 'utf8').includes('(github-daily-digest.md)'), 'routines.md points to the digest');
});

test('the subscriptions and 24/7 routines guides answer their questions directly and are linked from every entry point', () => {
  const guides = {
    'existing-subscriptions': { title: 'Use Claude, Codex &amp; Gemini Subscriptions in Self-Hosted Bots', llms: 'Use your existing Claude, Codex & Gemini subscriptions with self-hosted bots' },
    'home-server-routines': { title: 'AI Routines 24/7 on a Mac mini, Home Server or TrueNAS', llms: 'Run scheduled AI routines 24/7 on a Mac mini, home server, or TrueNAS' },
  } as const;
  const landing = read('index.html');
  const openclaw = read('vs/openclaw/index.html');
  const hub = read('docs/index.html');
  const llms = read('llms.txt');
  const full = read('llms-full.txt');
  const sitemap = read('sitemap.xml');
  for (const [slug, { title, llms: llmsTitle }] of Object.entries(guides)) {
    const url = `https://threebot.dev/docs/${slug}/`;
    const page = read(`docs/${slug}/index.html`);
    has(page, new RegExp(`<title>${title}</title>`), `${slug} title`);
    has(page, new RegExp(`<link rel="canonical" href="${url.replace(/[.]/g, '\\.')}" />`), `${slug} canonical`);
    has(page, /<meta name="description" content="[^"…]{60,200}[.!?]"/, `${slug} description is one short complete sentence`);
    has(page, /<h2 id="short-answer">Short answer<\/h2>/, `${slug} leads with a short answer`);
    has(page, /<a class="btn" href="\/#install">Install Threebot<\/a>/, `${slug} offers the install as the first step`);
    lacks(page, /<meta name="robots"[^>]*noindex/, `${slug} is indexable`);
    has(sitemap, new RegExp(`<loc>${url.replace(/[.]/g, '\\.')}</loc>`), `sitemap lists ${slug}`);
    assert.ok(landing.includes(`href="${url}"`), `the landing FAQ links ${slug}`);
    assert.ok(openclaw.includes(`href="/docs/${slug}/"`), `/vs/openclaw/ links ${slug}`);
    assert.ok(hub.includes(`href="/docs/${slug}/"`), `the docs hub links ${slug}`);
    assert.ok(llms.includes(`[${llmsTitle}](${url})`), `llms.txt lists ${slug}`);
    assert.ok(full.includes(`- Web URL: ${url}`) && full.includes(`See ${url}`), `llms-full.txt carries and answers ${slug}`);
    assert.ok(existsSync(`${repo}docs/${slug}.md`), `docs/${slug}.md is the canonical source`);
    // A TechArticle, its breadcrumb and an FAQPage whose questions are the ones on the page.
    const graph = jsonLd(page).flatMap((doc) => doc['@graph'] ?? [doc]);
    const article = graph.find((node) => node['@type'] === 'TechArticle');
    assert.equal(article.url, url);
    assert.equal(article.mainEntityOfPage, url);
    assert.ok(article.headline.length <= 110 && article.description.length >= 60, `${slug} article headline and description`);
    assert.ok(graph.some((node) => node['@type'] === 'BreadcrumbList'), `${slug} breadcrumb`);
    const faq = graph.find((node) => node['@type'] === 'FAQPage');
    assert.ok(faq?.mainEntity.length >= 4, `${slug} FAQPage`);
    for (const { name, acceptedAnswer } of faq.mainEntity) {
      assert.ok(page.includes(`>${name.replace(/&/g, '&amp;').replace(/'/g, '&#39;')}</h3>`), `${slug} shows "${name}" on the page`);
      assert.ok(acceptedAnswer.text.length > 40 && !/[`*[\]]/.test(acceptedAnswer.text), `${slug} answer is plain text`);
    }
  }
  const subs = readFileSync(repo + 'docs/existing-subscriptions.md', 'utf8');
  for (const word of ['Claude Code', 'Codex', 'Antigravity', 'Backup model', 'Fallback Model Chain', '~/.threebot', 'terms']) assert.ok(subs.includes(word), `subscriptions guide covers ${word}`);
  const home = readFileSync(repo + 'docs/home-server-routines.md', 'utf8');
  for (const word of ['Mac mini', 'linger', 'TrueNAS', 'freshSession', 'Zero-Token Gate Script', 'Push notifications', '(pass)']) assert.ok(home.includes(word), `24/7 guide covers ${word}`);
  // Each guide's FAQ is the same on the landing page, in its visible list and its FAQPage data.
  const landingFaq = jsonLd(landing).flatMap((doc) => doc['@graph'] ?? [doc]).find((node: { '@type': string }) => node['@type'] === 'FAQPage');
  for (const { name } of landingFaq.mainEntity) assert.ok(landing.includes(`<h3>${name}</h3>`), `the visible FAQ has "${name}"`);
  assert.ok(!/kinbot/i.test(sitemap + llms + full + hub), 'no Kinbot page comes back');
});

test('every page in the sitemap has a search title and description that fit a search result without being cut', () => {
  const pages = [...read('sitemap.xml').matchAll(/<loc>https:\/\/threebot\.dev\/([^<]*)<\/loc>/g)].map((m) => m[1]).filter((path) => path === '' || path.endsWith('/'));
  assert.ok(pages.length >= 30, 'the sitemap lists the site');
  const text = (value: string) => value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const titles = new Set<string>();
  for (const path of pages) {
    const html = read(`${path}index.html`);
    const titleTags = html.match(/<title>[^<]*<\/title>/g) ?? [];
    const descriptionTags = html.match(/<meta name="description" content="[^"]*" \/>/g) ?? [];
    assert.equal(titleTags.length, 1, `/${path} has one <title>`);
    assert.equal(descriptionTags.length, 1, `/${path} has one meta description`);
    const title = text(titleTags[0].slice('<title>'.length, -'</title>'.length));
    const description = text(descriptionTags[0].slice('<meta name="description" content="'.length, -'" />'.length));
    assert.ok(title.length >= 20 && title.length <= 68, `/${path} title is ${title.length} characters: "${title}"`);
    assert.ok(!titles.has(title), `/${path} title is unique`);
    titles.add(title);
    assert.ok(description.length >= 80 && description.length <= 170, `/${path} description is ${description.length} characters`);
    // A complete sentence, never one clipped mid-word with an ellipsis.
    assert.ok(/[.!?]$/.test(description) && !/(…|\.\.\.)$/.test(description), `/${path} description ends a sentence: "${description}"`);
  }
});

test('high-intent guides answer their own FAQ, and every FAQPage matches the questions on the page', () => {
  const graphOf = (html: string) => jsonLd(html).flatMap((doc) => doc['@graph'] ?? [doc]);
  const shown = (html: string, name: string) => [name, name.replace(/&/g, '&amp;').replace(/'/g, '&#39;')].some((text) => html.includes(`>${text}</h3>`) || html.includes(`>${text}</h2>`));
  const expected: Record<string, number> = {
    'cloudflare-access': 5, mcp: 4, 'existing-subscriptions': 7, 'home-server-routines': 7, 'multi-provider-fallback': 5,
    'phone-access': 5, 'github-daily-digest': 4,
  };
  for (const [slug, count] of Object.entries(expected)) {
    const faq = graphOf(read(`docs/${slug}/index.html`)).find((node) => node['@type'] === 'FAQPage');
    assert.equal(faq?.mainEntity.length, count, `${slug} FAQPage`);
  }
  // Whichever page carries FAQPage data, each question is shown on the page with a plain-text answer.
  const pages = [...read('sitemap.xml').matchAll(/<loc>https:\/\/threebot\.dev\/([^<]*)<\/loc>/g)].map((m) => m[1]).filter((path) => path === '' || path.endsWith('/'));
  let checked = 0;
  for (const path of pages) {
    const html = read(`${path}index.html`);
    for (const faq of graphOf(html).filter((node) => node['@type'] === 'FAQPage')) {
      checked++;
      for (const { name, acceptedAnswer } of faq.mainEntity) {
        assert.ok(shown(html, name), `/${path} shows "${name}"`);
        assert.ok(acceptedAnswer.text.length > 40 && !/[`*<>]|\]\(/.test(acceptedAnswer.text), `/${path} answer to "${name}" is plain text`);
      }
    }
  }
  assert.ok(checked >= 10, 'FAQPage data on the guides, comparisons, stats and the landing page');
});

test('the multi-provider fallback guide is published, findable and linked from its neighbours', () => {
  const url = 'https://threebot.dev/docs/multi-provider-fallback/';
  const page = read('docs/multi-provider-fallback/index.html');
  has(page, /<title>Route Bots Across Claude, Codex &amp; Gemini With Fallback Chains<\/title>/, 'title');
  has(page, /<h1>Route self-hosted AI Bots across Claude, Codex, Gemini and local models<\/h1>/, 'heading');
  has(page, /<link rel="canonical" href="https:\/\/threebot\.dev\/docs\/multi-provider-fallback\/" \/>/, 'canonical');
  has(page, /<h2 id="short-answer">Short answer<\/h2>/, 'leads with a short answer');
  assert.ok(read('sitemap.xml').includes(`<loc>${url}</loc>`), 'sitemap');
  assert.ok(read('llms.txt').includes(`[Route self-hosted AI Bots across Claude, Codex, Gemini and local models](${url})`), 'llms.txt');
  assert.ok(read('llms-full.txt').includes(`- Web URL: ${url}`) && read('llms-full.txt').includes(`See ${url}.`), 'llms-full.txt carries and answers it');
  assert.ok(read('docs/index.html').includes('href="/docs/multi-provider-fallback/"'), 'the docs hub links it');
  const guide = readFileSync(repo + 'docs/multi-provider-fallback.md', 'utf8');
  for (const fact of ['up to **6 models** from up to **3 providers**', 'Two accounts on one provider count as one provider', 'Backup model', 'freshSession', '200 lines or 8,000 characters', 'Zero-Token Gate Script']) {
    assert.ok(guide.includes(fact), `the guide states ${fact}`);
  }
  assert.ok(!/\b9\d ?%|90%\+/.test(guide), 'no cache hit rate the public data does not measure');
  for (const doc of ['existing-subscriptions.md', 'harnesses.md']) {
    assert.ok(readFileSync(repo + 'docs/' + doc, 'utf8').includes('(multi-provider-fallback.md)'), `${doc} links the guide`);
  }
  assert.ok(read('stats/index.html').includes('href="/docs/multi-provider-fallback/"'), '/stats/ links the guide');
});

test('every docs, comparison, catalog, roadmap and stats page offers Quick install in its header, pointing at an install box on the page', () => {
  const pages = [...read('sitemap.xml').matchAll(/<loc>https:\/\/threebot\.dev\/([^<]*)<\/loc>/g)].map((m) => m[1])
    .filter((path) => /^(docs|vs|catalog|roadmap|stats)\//.test(path));
  assert.ok(pages.length >= 30, 'docs, comparisons, catalog, roadmap and stats');
  for (const path of pages) {
    const html = read(`${path}index.html`);
    const nav = html.match(/<nav class="nav"[\s\S]*?<\/nav>/)?.[0] ?? '';
    const pills = [...nav.matchAll(/<a class="btn sm (?:soft|ghost) qi" href="#([a-z-]+)" data-quick-install><span class="qi-long">Quick install<\/span><span class="qi-short">Install<\/span><\/a>/g)];
    assert.equal(pills.length, 1, `/${path} has one Quick install pill in its header`);
    assert.equal(html.split('data-quick-install').length - 1, 1, `/${path} has no other Quick install`);
    const target = pills[0][1];
    if (path.startsWith('vs/')) {
      assert.equal(target, 'install', `/${path} jumps to its install section`);
      has(html, /<section id="install"[^>]*>[\s\S]*?<code>curl -fsSL https:\/\/threebot\.dev\/install\.sh \| sh<\/code>/, `/${path} install section`);
    } else {
      assert.equal(target, 'install-box', `/${path} jumps to the install box`);
      has(html, /<aside class="ib" id="install-box" data-install-box aria-labelledby="ib-title">/, `/${path} install box carries the id`);
    }
  }
  const css = read('img/install-box.css');
  has(css, /\.qi-short \{ display: none; \}[\s\S]*@media \(max-width: 960px\) \{\s*\.qi-long \{ display: none; \}\s*\.qi-short \{ display: inline; \}/, 'install-box.css swaps to the short label on small phones');
  has(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.ib:target \{ animation: none;/, 'the arrival highlight respects reduced motion');
  has(read('vs/vs.css'), /\.qi-short \{ display: none; \}/, 'vs.css styles the pill');
  // The pill is a plain same-page link: count.js only counts links to the home page's #install, so it adds no event.
  const box = read('img/install-box.js');
  assert.equal(box.match(/threebotCount/g)?.length, 2, 'the box still reports only install_copy');
});

test('every sitemap page loads count.js, parses its structured data and links no swk.tools address', () => {
  const pages = [...read('sitemap.xml').matchAll(/<loc>https:\/\/threebot\.dev\/([^<]*)<\/loc>/g)].map((m) => m[1]).filter((path) => path === '' || path.endsWith('/'));
  for (const path of pages) {
    const html = read(`${path}index.html`);
    assert.equal(html.split('<script src="/welcome/img/count.js" defer></script>').length - 1, 1, `/${path} loads count.js once`);
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.ok(blocks.length >= 1, `/${path} has structured data`);
    for (const [, json] of blocks) assert.doesNotThrow(() => JSON.parse(json), `/${path} JSON-LD parses`);
    assert.ok(!/https?:\/\/[^"'\s<>]*swk\.tools/.test(html), `/${path} links no swk.tools address`);
  }
  // The only swk.tools address on the public site is count.js's own collector.
  const count = read('img/count.js');
  assert.deepEqual([...count.matchAll(/https?:\/\/[^"'\s]*swk\.tools[^"'\s]*/g)].map((m) => m[0]), ['https://events.swk.tools/v1/count']);
});

test('the README links the live stats and the top guides and comparisons', () => {
  const readme = readFileSync(repo + 'README.md', 'utf8');
  const bar = readme.slice(0, readme.indexOf('![The ball looking over'));
  has(bar, /<a href="https:\/\/threebot\.dev\/stats\/">Live Stats<\/a>/, 'top link bar');
  has(bar, /<a href="https:\/\/threebot\.dev\/stats\/"><img src="https:\/\/img\.shields\.io\/badge\/[^"]*style=flat-square" alt="Open telemetry: live stats" \/><\/a>/, 'flat-square badge');
  const guides = readme.slice(readme.indexOf('## Guides & comparisons'), readme.indexOf('## Find your way around'));
  assert.ok(readme.indexOf('## Run it') < readme.indexOf('## Guides & comparisons'), 'right after Run it');
  for (const url of ['https://threebot.dev/vs/openclaw/', 'https://threebot.dev/docs/existing-subscriptions/', 'https://threebot.dev/docs/multi-provider-fallback/', 'https://threebot.dev/docs/home-server-routines/', 'https://threebot.dev/docs/cloudflare-access/']) {
    assert.ok(guides.includes(`](${url})`), `README guides list links ${url}`);
  }
});

test('every docs guide carries a TechArticle and breadcrumb, and the landing page a clean SoftwareApplication', () => {
  for (const entry of readdirSync(site + 'docs', { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const html = read(`docs/${entry.name}/index.html`);
    const graph = jsonLd(html).flatMap((doc) => doc['@graph'] ?? [doc]);
    const url = `https://threebot.dev/docs/${entry.name}/`;
    assert.equal(graph.find((node) => node['@type'] === 'TechArticle')?.url, url, `${entry.name} TechArticle`);
    const crumbs = graph.find((node) => node['@type'] === 'BreadcrumbList')?.itemListElement ?? [];
    assert.deepEqual(crumbs.map((item: { item: string }) => item.item), ['https://threebot.dev/', 'https://threebot.dev/docs/', url], `${entry.name} breadcrumb`);
    has(html, new RegExp(`<link rel="canonical" href="${url.replace(/[.]/g, '\\.')}" />`), `${entry.name} canonical`);
    assert.ok(html.lastIndexOf('<script type="application/ld+json">') < html.indexOf('</head>'), `${entry.name} JSON-LD stays in the head`);
  }
  const app = jsonLd(read('index.html')).flatMap((doc) => doc['@graph'] ?? [doc]).find((node) => [node['@type']].flat().includes('SoftwareApplication'));
  assert.equal(app['@id'], 'https://threebot.dev/#app');
  assert.equal(app.license, 'https://opensource.org/licenses/MIT');
  assert.equal(app.isAccessibleForFree, true);
  assert.deepEqual(app.offers, { '@type': 'Offer', price: '0', priceCurrency: 'USD' });
  for (const os of ['macOS', 'Linux', 'Windows']) assert.ok(app.operatingSystem.includes(os), `operatingSystem lists ${os}`);
  assert.equal(app.downloadUrl, RELEASES);
});
