import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';

// The phone's keyboard and viewport (lib/appViewport.ts), the chat's anchoring above the composer
// (lib/chatScroll.ts), the request card a link names and the history the back swipe reads. The
// geometry itself is checked on the fixture in headless Chrome.
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' }, ssr: { noExternal: true },
  plugins: [{
    name: 'mobile-viewport-test', resolveId: (id) => id.endsWith('virtual:mobile-viewport') ? '\0mobile-viewport' : undefined,
    load: (id) => id === '\0mobile-viewport' ? `
      export { appViewport, trackAppViewport, KEYBOARD_MIN_HEIGHT } from ${JSON.stringify(`${src}lib/appViewport.ts`)};
      export { bottomAnchoredTop, NEAR_LATEST } from ${JSON.stringify(`${src}lib/chatScroll.ts`)};
      export { requestEntryId } from ${JSON.stringify(`${src}lib/runtimeRequests.ts`)};
      export { composerStacked } from ${JSON.stringify(`${src}lib/composerStack.ts`)};
      export { pushNavigation, replaceNavigation, viewBelow } from ${JSON.stringify(`${src}lib/navigation.ts`)};
      export { appRouteUrl, parseAppRoute } from ${JSON.stringify(`${src}../../shared/deep-link.mts`)};` : undefined,
  }],
  build: { ssr: 'virtual:mobile-viewport', write: false },
});
const dir = await mkdtemp(join(tmpdir(), 'bot-mobile-viewport-'));
const file = join(dir, 'entry.mjs');
await writeFile(file, entryChunk(bundle).code);
const lib = await import(pathToFileURL(file).href);
after(() => rm(dir, { recursive: true }));

const phone = { innerWidth: 390, innerHeight: 844, height: 844, offsetTop: 0, scale: 1, editing: false };

test('a Home Screen launch reserves the iOS status bar and keeps the device safe areas available', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const window = new Window();
  try {
    const doc = new window.DOMParser().parseFromString(html, 'text/html');
    const meta = (name: string) => doc.querySelector(`meta[name="${name}"]`)?.getAttribute('content');
    assert.equal(meta('apple-mobile-web-app-capable'), 'yes');
    assert.equal(meta('apple-mobile-web-app-status-bar-style'), 'default');
    assert.match(meta('viewport') ?? '', /viewport-fit=cover/);
  } finally { await window.happyDOM.close(); }
});

test('an iOS keyboard covers the page: the shell sits on what is left above it', () => {
  const tallest = new Map();
  assert.deepEqual(lib.appViewport(phone, tallest), { height: 844, top: 0, keyboard: false });
  // The layout viewport stays; the visual one shrinks and may scroll.
  assert.deepEqual(lib.appViewport({ ...phone, height: 508.4, offsetTop: 12.2, editing: true }, tallest), { height: 508, top: 12, keyboard: true });
});

test('an Android keyboard resizes the layout: still a keyboard, against the tallest height seen', () => {
  const tallest = new Map();
  lib.appViewport(phone, tallest);
  assert.equal(lib.appViewport({ ...phone, innerHeight: 520, height: 520, editing: true }, tallest).keyboard, true);
});

test('a shorter viewport without a text field focused is browser chrome, not a keyboard', () => {
  const tallest = new Map();
  lib.appViewport(phone, tallest);
  assert.equal(lib.appViewport({ ...phone, height: 500 }, tallest).keyboard, false, 'nothing focused');
  assert.equal(lib.appViewport({ ...phone, height: 844 - lib.KEYBOARD_MIN_HEIGHT + 1, editing: true }, tallest).keyboard, false, 'the toolbar showing');
});

test('pinch zoom leaves the shell alone, and a rotation starts its own baseline', () => {
  const tallest = new Map();
  lib.appViewport(phone, tallest);
  assert.equal(lib.appViewport({ ...phone, height: 400, scale: 2 }, tallest), null);
  assert.equal(lib.appViewport({ ...phone, height: 0 }, tallest), null, 'transient zero height on resume is ignored');
  assert.equal(lib.appViewport({ ...phone, height: Number.NaN }, tallest), null);
  const landscape = { innerWidth: 844, innerHeight: 390, height: 390, offsetTop: 0, scale: 1, editing: true };
  assert.equal(lib.appViewport(landscape, tallest).keyboard, false, 'landscape is shorter, not a keyboard');
  assert.equal(lib.appViewport({ ...landscape, height: 200 }, tallest).keyboard, true);
});

test('the tracker sizes the shell on a phone, marks the keyboard, and lets go on a wide window', async () => {
  const window = domWindow(new Window({ url: 'http://viewport.test', width: 390, height: 844 }));
  for (const key of ['HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  const visual = Object.assign(new window.EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: visual });
  let narrow = true;
  const query = Object.defineProperty(new window.EventTarget(), 'matches', { get: () => narrow });
  window.matchMedia = (() => query) as unknown as typeof window.matchMedia;
  const root = window.document.documentElement;
  const frame = () => new Promise((resolve) => window.requestAnimationFrame(resolve));
  const stop = lib.trackAppViewport(window);
  assert.equal(root.style.getPropertyValue('--app-height'), '844px');
  assert.equal(root.dataset.keyboard, undefined);

  const input = window.document.createElement('textarea');
  window.document.body.append(input);
  input.focus();
  Object.assign(visual, { height: 500, offsetTop: 0 });
  visual.dispatchEvent(new window.Event('resize'));
  await frame(); await frame();
  assert.equal(root.style.getPropertyValue('--app-height'), '500px');
  assert.equal(root.dataset.keyboard, 'open');

  // Resuming an installed app may restore a different viewport without resize or scroll.
  Object.assign(visual, { height: 510, offsetTop: 18 });
  window.dispatchEvent(new window.Event('pageshow'));
  await frame();
  assert.equal(root.style.getPropertyValue('--app-top'), '18px');
  assert.equal(root.style.getPropertyValue('--app-height'), '510px');
  Object.assign(visual, { height: 844, offsetTop: 0 });
  window.document.dispatchEvent(new window.Event('visibilitychange'));
  await frame();
  assert.equal(root.style.getPropertyValue('--app-top'), '0px');
  assert.equal(root.style.getPropertyValue('--app-height'), '844px');
  assert.equal(root.dataset.keyboard, undefined);

  narrow = false;
  query.dispatchEvent(new window.Event('change'));
  await frame(); await frame();
  assert.equal(root.style.getPropertyValue('--app-height'), '', 'a desktop window keeps its own layout');
  assert.equal(root.dataset.keyboard, undefined);

  narrow = true;
  query.dispatchEvent(new window.Event('change'));
  await frame(); await frame();
  stop();
  window.dispatchEvent(new window.Event('pageshow'));
  window.document.dispatchEvent(new window.Event('visibilitychange'));
  await frame();
  assert.equal(root.style.getPropertyValue('--app-height'), '', 'stopping clears the shell size');
  await window.happyDOM.close();
});

test('near the latest message the chat keeps its distance from the bottom when its height changes', () => {
  // 60px from the bottom; the keyboard takes 344px.
  assert.equal(lib.bottomAnchoredTop({ top: 1940, scrollHeight: 2800, clientHeight: 800 }, { scrollHeight: 2800, clientHeight: 456 }), 2284);
  assert.equal(lib.bottomAnchoredTop({ top: 2000, scrollHeight: 2800, clientHeight: 800 }, { scrollHeight: 2800, clientHeight: 456 }), 2344, 'at the bottom, stays at it');
  // Further up than NEAR_LATEST: the top holds.
  assert.equal(lib.bottomAnchoredTop({ top: 2000 - lib.NEAR_LATEST - 1, scrollHeight: 2800, clientHeight: 800 }, { scrollHeight: 2800, clientHeight: 456 }), null);
  assert.equal(lib.bottomAnchoredTop({ top: 1940, scrollHeight: 2800, clientHeight: 800 }, { scrollHeight: 2900, clientHeight: 800 }), null, 'new content is not a resize');
  assert.equal(lib.bottomAnchoredTop({ top: 0, scrollHeight: 300, clientHeight: 300 }, { scrollHeight: 300, clientHeight: 200 }), 100);
  assert.equal(lib.bottomAnchoredTop({ top: 400, scrollHeight: 2800, clientHeight: 800 }, { scrollHeight: 0, clientHeight: 0 }), null, 'a hidden scroller keeps its place');
});

test("a request link finds its card: the exact id first, then with or without the provider's prefix", () => {
  const item = (requestId) => ({ requestId });
  const entries = [
    { kind: 'message', id: 'm1' },
    { kind: 'approval', id: 'a1', item: item('codex:req-1') },
    { kind: 'question', id: 'q1', item: item('other'), request: { id: 'req-2' } },
    { kind: 'secret', id: 's1', item: item('req-3') },
    { kind: 'approval', id: 'a2', item: item('x-req-3') },
  ];
  assert.equal(lib.requestEntryId(entries, 'req-1'), 'a1');
  assert.equal(lib.requestEntryId(entries, 'req-2'), 'q1');
  assert.equal(lib.requestEntryId(entries, 'req-3'), 's1', 'an exact match beats a later suffix match');
  assert.equal(lib.requestEntryId(entries, 'missing'), null);
});

test('links: a room, a main thread, a side thread, a thread on another machine and a request card', () => {
  assert.equal(lib.appRouteUrl({ room: 'team-room', bot: 'alpha' }), '/?room=team-room');
  assert.equal(lib.appRouteUrl({ bot: 'alpha' }), '/?bot=alpha');
  assert.equal(lib.appRouteUrl({ bot: 'alpha', thread: 'side-1', request: 'r-1' }), '/?bot=alpha&thread=side-1&request=r-1');
  assert.equal(lib.appRouteUrl({ bot: 'alpha', thread: 't', environment: 'env-2' }), '/?bot=alpha&thread=t&environment=env-2');
  assert.equal(lib.appRouteUrl({ bot: 'alpha', thread: 't', environment: 'local' }), '/?bot=alpha&thread=t', 'this machine is implied');
  assert.equal(lib.appRouteUrl({ bot: 'alpha', environment: 'env-2' }), '/?bot=alpha', 'a machine needs a thread');
  assert.equal(lib.appRouteUrl({ bot: 'archived:old-main' }), '/?bot=archived%3Aold-main');
  assert.equal(lib.appRouteUrl({ bot: '../x' }), '/');
  for (const route of [{ bot: 'alpha', thread: 'side-1', environment: 'env-2', request: 'codex:r.1' }, { room: 'r1' }, { bot: 'archived:old-main' }]) {
    const parsed = lib.parseAppRoute(lib.appRouteUrl(route).slice(1));
    assert.deepEqual(Object.fromEntries(Object.entries(parsed).filter(([, v]) => v)), route, 'round trip');
  }
  assert.deepEqual(lib.parseAppRoute('?bot=alpha&environment=env-2&request=a%20b'), { bot: 'alpha', thread: null, environment: null, room: null, request: null });
});

test('each history entry records the screen beneath it, for the back swipe to show', async () => {
  const window = domWindow(new Window({ url: 'http://history.test/' }));
  for (const key of ['history', 'location']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  history.replaceState({ view: 'list' }, '', '/');
  lib.pushNavigation({ view: 'chat', slug: 'alpha', threadId: null });
  assert.equal(lib.viewBelow(history.state), 'list');
  assert.equal(location.search, '?bot=alpha');
  lib.replaceNavigation({ view: 'chat', slug: 'alpha', threadId: 'side-1' });
  assert.equal(lib.viewBelow(history.state), 'list', 'a rewrite keeps what it was opened over');
  lib.pushNavigation({ view: 'room', roomId: 'r1' });
  assert.equal(lib.viewBelow(history.state), 'chat');
  assert.equal(lib.viewBelow({ view: 'chat' }), null, 'an entry from an older build');
  assert.equal(lib.viewBelow({ under: 'nowhere' }), null);
  assert.equal(lib.viewBelow(null), null);
  await window.happyDOM.close();
});

test('dismissing the keyboard resets stuck scroll and settles delayed viewport changes', async () => {
  const window = domWindow(new Window({ url: 'http://viewport-settle.test', width: 430, height: 932 }));
  for (const key of ['HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  const visual = Object.assign(new window.EventTarget(), { height: 932, offsetTop: 0, scale: 1 });
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: visual });
  let scrollY = 0;
  const scrollCalls: Array<[number, number]> = [];
  Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scrollY });
  window.scrollTo = ((x: number, y: number) => {
    scrollCalls.push([x, y]);
    scrollY = y;
  }) as typeof window.scrollTo;
  const query = Object.defineProperty(new window.EventTarget(), 'matches', { get: () => true });
  window.matchMedia = (() => query) as unknown as typeof window.matchMedia;
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  window.setTimeout = ((fn: () => void) => { const id = nextTimer++; timers.set(id, fn); return id; }) as unknown as typeof window.setTimeout;
  window.clearTimeout = ((id: number) => { timers.delete(id); }) as unknown as typeof window.clearTimeout;
  const root = window.document.documentElement;
  const frame = () => new Promise((resolve) => window.requestAnimationFrame(resolve));
  const stop = lib.trackAppViewport(window);

  const input = window.document.createElement('textarea');
  window.document.body.append(input);
  input.focus();
  scrollY = 110;
  Object.assign(visual, { height: 560, offsetTop: 110 });
  visual.dispatchEvent(new window.Event('resize'));
  await frame();
  assert.equal(root.dataset.keyboard, 'open');
  assert.equal(scrollCalls.length, 0, 'does not reset scroll while editing with keyboard open');

  // Simulate iOS ignoring the first scrollTo mid-animation: the 300ms settle check retries once.
  let ignoreFirstScroll = true;
  window.scrollTo = ((x: number, y: number) => {
    scrollCalls.push([x, y]);
    if (ignoreFirstScroll) {
      ignoreFirstScroll = false;
      return;
    }
    scrollY = y;
  }) as typeof window.scrollTo;

  // Keyboard blurs while iOS is still mid-animation; a trailing settle re-reads final geometry.
  input.blur();
  window.dispatchEvent(new window.Event('focusout'));
  await frame();
  assert.deepEqual(scrollCalls, [[0, 0]], 'attempts scroll reset after keyboard dismiss');
  assert.equal(scrollY, 110, 'simulated mid-animation scrollTo was ignored by iOS');
  assert.equal(timers.size, 1, 'schedules one settle re-check after focusout');

  // Simulate iOS finishing keyboard animation after focusout without emitting visualViewport resize.
  Object.assign(visual, { height: 932, offsetTop: 0 });
  for (const run of [...timers.values()]) run();
  timers.clear();
  await frame();
  assert.deepEqual(scrollCalls, [[0, 0], [0, 0]], 'settle check retries scroll reset when first attempt was ignored');
  assert.equal(scrollY, 0);
  assert.equal(root.style.getPropertyValue('--app-top'), '0px');
  assert.equal(root.style.getPropertyValue('--app-height'), '932px');
  assert.equal(root.dataset.keyboard, undefined);

  // Focusing an iframe or <select> must never scroll the document back to 0 while its picker/keyboard is up.
  const select = window.document.createElement('select');
  const iframe = window.document.createElement('iframe');
  iframe.tabIndex = 0;
  window.document.body.append(select, iframe);
  for (const el of [select, iframe]) {
    scrollCalls.length = 0;
    scrollY = 95;
    el.focus();
    assert.equal(window.document.activeElement, el, `${el.tagName} receives focus`);
    window.dispatchEvent(new window.Event('pageshow'));
    await frame();
    assert.equal(scrollCalls.length, 0, `does not reset scroll while ${el.tagName} has focus`);
    el.blur();
  }

  // Resuming from Home Screen with stuck scroll (no active control) resets scrollY to 0.
  scrollCalls.length = 0;
  scrollY = 48;
  window.dispatchEvent(new window.Event('pageshow'));
  await frame();
  assert.deepEqual(scrollCalls, [[0, 0]], 'resets stuck scroll on Home Screen resume');
  assert.equal(scrollY, 0);

  // Orientation change also schedules a settle check, and stopping cancels pending timers.
  window.dispatchEvent(new window.Event('orientationchange'));
  assert.equal(timers.size, 1);
  stop();
  assert.equal(timers.size, 0, 'stop cancels pending settle timer');
  await window.happyDOM.close();
});

test('mobile overlays, sheets, and popovers respect visible viewport and safe-area insets without double-counting', async () => {
  const readSrc = (rel: string) => readFile(new URL(`../src/${rel}`, import.meta.url), 'utf8');
  const [mobileSettings, mobileCss, sideChatCss, imageViewerCss, computerCss, computerTsx, messageActionsCss, remoteAccessTsx, appTsx, pageCardCss, quoteCss, shareCss, cardsCss] = await Promise.all([
    readSrc('mobile-settings.css'),
    readSrc('styles/mobile.css'),
    readSrc('components/SideChat.css'),
    readSrc('components/ImageViewer.css'),
    readSrc('components/Computer.css'),
    readSrc('components/ComputerOverlay.tsx'),
    readSrc('components/ChatMessageActions.css'),
    readSrc('components/RemoteAccess.tsx'),
    readSrc('App.tsx'),
    readSrc('components/PageCard.css'),
    readSrc('components/QuoteSelectionSheet.css'),
    readSrc('components/share-sheet.css'),
    readSrc('styles/cards.css'),
  ]);

  // Portaled modals follow --app-top/--app-height, preserve top safe area on workspace-page-backdrop,
  // and inset horizontal safe areas inside the sheet itself (avoiding translucent landscape side strips).
  assert.match(mobileSettings, /\.bot-modal-backdrop\s*\{[^}]*top:\s*var\(--app-top,\s*0px\)/);
  assert.match(mobileSettings, /\.bot-modal-backdrop\s*\{[^}]*height:\s*var\(--app-height,\s*100dvh\)/);
  assert.match(mobileSettings, /\.bot-modal-backdrop\.workspace-page-backdrop\s*\{[^}]*padding:\s*var\(--dialog-top\)/);
  assert.match(mobileSettings, /\.bot-modal-backdrop\s*>\s*\[data-bot-modal\][^}]*padding-left:\s*env\(safe-area-inset-left,\s*0px\)/);
  assert.match(mobileCss, /\.workspace-page-backdrop\s+\.workspace-page-sheet\s*>\s*\.bot-modal-header\s*\{[^}]*min-height:\s*60px;/);

  // Search results do not double-count env(safe-area-inset-top) inside .bot-modal-backdrop, and keyboard trims bottom padding.
  assert.match(mobileCss, /\.search-results\s*\{[^}]*padding:\s*16px 8px 8px;/);
  assert.match(mobileCss, /html\[data-keyboard\]\s+\.search-field\s*\{[^}]*padding-bottom:\s*14px;/);
  assert.match(mobileCss, /html\[data-keyboard\]\s+\.vault-toolbar\s*\{[^}]*var\(--app-height,\s*100dvh\)/);
  assert.match(pageCardCss, /html\[data-keyboard\]\s+\.resource-composer\s*\{\s*padding-bottom:\s*12px;\s*\}/);
  assert.match(quoteCss, /html\[data-keyboard\]\s+\.quote-selection-footer\s*\{\s*padding-bottom:\s*12px;\s*\}/);
  assert.match(shareCss, /html\[data-keyboard\]\s+\.share-sheet\s+\.share-footer\s*\{\s*padding-bottom:\s*12px;\s*\}/);
  assert.match(cardsCss, /html\[data-keyboard\]\s+\.import-workspace-footer\s*\{\s*padding-bottom:\s*12px;\s*\}/);

  // SideChat sits inside #root (already top-safe-area padded) and uses the shared mobile breakpoint.
  assert.match(sideChatCss, /@media\s*\(max-width:\s*760px\),\s*\(pointer:\s*coarse\)\s*and\s*\(max-width:\s*1024px\)/);
  assert.match(sideChatCss, /\.side-chat-sheet\s*\{\s*inset:\s*44px 0 0 0;/);
  assert.doesNotMatch(sideChatCss.replace(/\/\*[\s\S]*?\*\//g, ''), /safe-area-inset-top/);

  // ImageViewer applies all 4 safe-area insets once on its outer shell without repeating horizontal insets on children.
  assert.match(imageViewerCss, /\.image-viewer\s*\{[^}]*env\(safe-area-inset-top,\s*0px\)\s+env\(safe-area-inset-right,\s*0px\)\s+env\(safe-area-inset-bottom,\s*0px\)\s+env\(safe-area-inset-left,\s*0px\)/);
  assert.match(imageViewerCss, /\.image-viewer-bar\s*\{[^}]*padding:\s*8px 8px 8px 16px;/);
  assert.match(imageViewerCss, /\.image-viewer-nav\[data-side="prev"\]\s*\{\s*left:\s*12px;\s*\}/);

  // ComputerOverlay fullscreen views reserve all 4 safe areas and follow --app-top/--app-height on mobile.
  assert.match(computerTsx, /paddingLeft:\s*"env\(safe-area-inset-left\)"/);
  assert.match(computerTsx, /paddingRight:\s*"env\(safe-area-inset-right\)"/);
  assert.match(computerCss, /\.computer-fullscreen\s*\{[^}]*height:\s*var\(--app-height,\s*100dvh\)/);
  assert.match(computerCss, /html\[data-keyboard\]\s+\.computer-fullscreen\s*\{[^}]*padding-bottom:\s*0/);

  // Mobile message action sheet tracks visible viewport and lifts above an open keyboard.
  assert.match(messageActionsCss, /max-height:\s*calc\(var\(--app-height,\s*100dvh\)\s*-\s*max\(32px,\s*env\(safe-area-inset-top,\s*0px\)\)\)/);
  assert.match(messageActionsCss, /html\[data-keyboard\]\s+\.chat-message-action-menu\[data-mobile="true"\]/);

  // UpdatePopover avoids 100vh/80vh and clears mobile safe-area insets.
  assert.doesNotMatch(remoteAccessTsx, /100vh|80vh/);
  assert.match(remoteAccessTsx, /env\(safe-area-inset-bottom,\s*0px\)/);
  assert.match(remoteAccessTsx, /var\(--app-height,\s*100dvh\)/);

  // Global toast clears the bottom home indicator.
  assert.match(appTsx, /bottom-\[calc\(1\.5rem\+env\(safe-area-inset-bottom,0px\)\)\]/);
});

test('the composer reserves real touch targets and caps drafts against the visible keyboard viewport', async () => {
  const css = await readFile(new URL('../src/styles/chat.css', import.meta.url), 'utf8');
  assert.match(css, /@media \(pointer: coarse\)[^{]*\{\s*\.composer-shell\s*\{\s*--composer-target: 44px/);
  const targets = css.match(/\.composer-shell :is\(([^{}]+)\)\s*\{([^}]+)\}/);
  assert.ok(targets);
  for (const selector of ['.composer-controls > button', '.composer-stop > button', '.composer-pending button']) {
    assert.ok(targets[1].includes(selector), selector);
  }
  assert.match(targets[2], /min-width: var\(--composer-target\)/);
  assert.match(targets[2], /min-height: var\(--composer-target\)/);
  // The composer is focused most of the time: a soft hairline, never a heavy outline; buttons keep the ring.
  assert.doesNotMatch(css, /\.composer-shell:focus-within[^{]*\{[^}]*outline/);
  assert.match(css, /\.composer-shell button:focus-visible\s*\{[^}]*outline: 2px solid/);
  assert.match(css, /\.composer-shell \.composer-pending button\.composer-remove-attachment\s*\{[^}]*width: 24px/);
  assert.match(css, /html\[data-keyboard\] \.composer-shell textarea\s*\{[^}]*max-height: min\(120px, var\(--app-height/);
});

test('on a phone a wrapped draft takes its own row above the actions, and stays there until cleared', async () => {
  const { composerStacked } = lib;
  assert.equal(composerStacked(false, '', 1), false);
  assert.equal(composerStacked(false, 'one line', 1), false);
  assert.equal(composerStacked(false, 'wraps at the narrow width', 2), true);
  assert.equal(composerStacked(false, 'a\nb', 1), true);
  // Hysteresis: the wider stacked column may unwrap the line, but the layout must not flip back.
  assert.equal(composerStacked(true, 'wraps at the narrow width', 1), true);
  assert.equal(composerStacked(true, '', 1), false);
  const css = await readFile(new URL('../src/styles/chat.css', import.meta.url), 'utf8');
  const narrow = css.match(/@media \(max-width: 760px\), \(pointer: coarse\) and \(max-width: 1024px\) \{\s*\.composer-controls\[data-stacked([\s\S]*?)\n\}/);
  assert.ok(narrow, 'stacked layout is limited to the mobile layout');
  assert.match(narrow[0], /\[data-stacked="true"\] \{ flex-wrap: wrap; \}/);
  assert.match(narrow[1], /\[data-stacked="true"\] textarea \{ order: -1; flex: 1 0 100%;/);
  assert.match(narrow[1], /\[data-stacked="true"\] > textarea \+ \* \{ margin-left: auto; \}/);
  assert.doesNotMatch(css.replace(narrow[0], ''), /data-stacked/);
  // The remove badge sits inside its chip, not floating above it.
  assert.match(css, /\.chat-pending-attachment > \.composer-remove-attachment \{ top: 50%; right: calc\(\(var\(--composer-target\) - 24px\) \/ 2\);/);
});
