import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, afterEach, beforeEach, test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';
import { fileURLToPath } from "node:url";

// Real React lifecycle with controlled scroll metrics. Browser geometry and
// native scrolling still require the real fixture comparison.
const window = domWindow(new Window({ url: 'http://chat-scroll.test', width: 390, height: 844 }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'localStorage', 'location', 'requestAnimationFrame', 'cancelAnimationFrame', 'IntersectionObserver']) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
class FakeResizeObserver {
  callback: (entries: ResizeObserverEntry[]) => void; targets = new Set<Element>();
  constructor(callback: (entries: ResizeObserverEntry[]) => void) { this.callback = callback; }
  observe(target: Element) { this.targets.add(target); observers.add(this); }
  disconnect() { observers.delete(this); }
}
const observers = new Set<FakeResizeObserver>();
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
let height = 1000;
let viewportHeight = 300;
const tops = new WeakMap();
Object.defineProperties(window.HTMLElement.prototype, {
  scrollHeight: { configurable: true, get() { return this.classList.contains('chat-scroller') ? height : 0; } },
  clientHeight: { configurable: true, get() { return this.classList.contains('chat-scroller') ? viewportHeight : 0; } },
  scrollTop: {
    configurable: true, get() { return tops.get(this) ?? 0; },
    set(value) { tops.set(this, this.classList.contains('chat-scroller') ? Math.max(0, Math.min(value, height - viewportHeight)) : value); },
  },
});
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' },
  plugins: [{
    name: 'chat-scroll-test', enforce: 'pre', resolveId: (id) => id.endsWith('virtual:chat-scroll') ? '\0chat-scroll' : undefined,
    load: (id) => id === '\0chat-scroll' ? `
      export { Chat } from ${JSON.stringify(src + 'components/Chat.tsx')};
      export { BOTTOM_TOLERANCE, isAtBottom, isLayoutInducedScroll } from ${JSON.stringify(src + 'lib/chatScroll.ts')};
      export { useApp } from ${JSON.stringify(src + 'store.ts')};
      export { t3 } from ${JSON.stringify(src + 'lib/t3.ts')};
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';` : undefined,
    // Counters: Markdown parses and the characters they read, and row renders (every message row draws its time).
    transform: (code, id) => id.replaceAll('\\', '/').endsWith('/components/RichMarkdown.tsx') ? code.replace(/export function RichMarkdown\([\s\S]*?\)\s*\{/, '$& globalThis.markdownParses = (globalThis.markdownParses ?? 0) + 1; globalThis.markdownChars = (globalThis.markdownChars ?? 0) + children.length;')
      : (id.replaceAll('\\', '/').endsWith('/components/ChatRows.tsx') || id.replaceAll('\\', '/').endsWith('/components/Cards.tsx')) ? code.replace('export function MessageTime({ at, align = "start", className }: { at: string; align?: "start" | "end"; className?: string }) {', '$& globalThis.rowRenders = (globalThis.rowRenders ?? 0) + 1;') : undefined,
  }], ssr: { noExternal: true }, build: { ssr: 'virtual:chat-scroll', write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const entry = entryChunk(bundle);
assert.ok(entry);
const directory = await mkdtemp(join(tmpdir(), 'bot-chat-scroll-'));
const filename = join(directory, 'components.mjs'); await writeFile(filename, entry.code);
const { Chat, BOTTOM_TOLERANCE, isAtBottom, isLayoutInducedScroll, useApp, t3, createElement: h, act, createRoot } = await import(pathToFileURL(filename).href);
let host, root, alpha, beta, childId, data, counter = 0;
const message = (id, ordinal = 1) => ({ id, ordinal, type: 'assistant_message', text: '```js\nconst example = "wide";\n```\n\n| A | B |\n| --- | --- |\n| x | y |', status: 'completed', updatedAt: '2026-01-01T00:00:00Z' });
const projection = (id) => ({ loaded: true, items: { [id]: message(id) }, requests: {}, runs: {} });
beforeEach(() => {
  const suffix = ++counter;
  alpha = { slug: 'alpha', name: 'Alpha', mainThreadId: `alpha-${suffix}`, workspaceRoot: '/generic/alpha', color: 'teal', shape: 'sphere', projectId: 'project-alpha' };
  beta = { ...alpha, slug: 'beta', name: 'Beta', mainThreadId: `beta-${suffix}` };
  childId = `child-${suffix}`;
  data = { [alpha.mainThreadId]: projection(`parent-${suffix}`), [beta.mainThreadId]: projection(`beta-${suffix}`), [childId]: projection(`child-${suffix}`) };
  t3.stream = () => ({ cancel() {}, done: Promise.resolve() });
  t3.call = async () => ({ entries: [], threads: [], sessions: [] });
  globalThis.fetch = async () => { throw new Error('Unexpected HTTP'); };
  useApp.setState({ bots: { alpha, beta }, historicalBots: {}, threads: {}, threadData: data, tasks: [], providers: [], projects: {}, selected: 'alpha', selectedThreadId: null, exchangeBotSlug: null, detailsOpen: false, vault: [], settings: { userName: '', sections: [], theme: 'system' } });
  localStorage.clear(); height = 1000; viewportHeight = 300;
  host = document.createElement('main'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); assert.equal(observers.size, 0, 'resize observers released'); });
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });
const render = async (bot = alpha, threadId = bot.mainThreadId, keyed = false) => act(async () => root.render(h(Chat, { key: keyed ? bot.slug : 'chat', bot, threadId })));
const scroller = () => host.querySelector('.chat-scroller');
const position = () => [scroller().scrollTop, host.querySelector('pre').scrollLeft, host.querySelector('.md-table-scroll').scrollLeft];
async function scroll(target, top, left = target.scrollLeft) { await act(async () => { target.scrollTop = top; target.scrollLeft = left; target.dispatchEvent(new window.Event('scroll')); }); }
/** A nested vertical scroller (100px tall, 500px of content) at the given offset inside parent. */
function innerScroller(parent, top, overscroll = '') {
  const inner = document.createElement('div');
  inner.style.overflowY = 'auto';
  if (overscroll) inner.style.setProperty('overscroll-behavior-y', overscroll);
  Object.defineProperty(inner, 'scrollHeight', { configurable: true, value: 500 });
  Object.defineProperty(inner, 'clientHeight', { configurable: true, value: 100 });
  inner.scrollTop = top;
  parent.append(inner);
  return inner;
}
async function readAt(top, code = 110, table = 70) { await scroll(scroller(), top); await scroll(host.querySelector('pre'), 0, code); await scroll(host.querySelector('.md-table-scroll'), 0, table); }

test('the conversation title toggles Details and its actions menu retains computer and sharing', async () => {
  await render();
  const title = host.querySelector('.chat-title')!;
  assert.equal(title.getAttribute('aria-expanded'), 'false');
  await act(async () => title.click());
  assert.equal(useApp.getState().detailsOpen, true);
  assert.equal(title.getAttribute('aria-expanded'), 'true');
  await act(async () => title.click());
  assert.equal(useApp.getState().detailsOpen, false);
  await act(async () => host.querySelector('[aria-label="Conversation actions"]')!.click());
  const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  for (const action of ['Open computer', 'Copy Bot link', 'Create a copy', 'Share as Template']) {
    assert.ok(items.some(item => item.textContent.trim() === action), action);
  }
  await act(async () => items.find(item => item.textContent.trim() === 'Open computer')!.click());
  assert.deepEqual(useApp.getState().dialog, { kind: 'computer', slug: alpha.slug });
  await act(async () => useApp.setState({ dialog: null }));
});

test('a browser screenshot opens the live Computer without losing the original image or chat position', async () => {
  const id = alpha.mainThreadId;
  const item = { ...message('screen', 2), type: 'dynamic_tool', toolName: 'preview_screenshot', outputImages: [{ type: 'image' }] };
  data[id].items.screen = item;
  const original = t3.call;
  t3.call = async (method, ...rest) => method === 'assets.createUrl' ? { relativeUrl: '/images/screen.jpg' } : original(method, ...rest);
  useApp.setState({dialog: null, threadData: data});
  await render();
  await readAt(270);
  const before = position();
  const liveButton = () => [...host.querySelectorAll('button')].find(button => button.textContent.trim() === 'Open computer');
  assert.ok(host.querySelector('img[src$="/images/screen.jpg"]'));
  assert.ok(liveButton());
  await act(async () => liveButton().click());
  assert.deepEqual(useApp.getState().dialog, { kind: 'computer', slug: alpha.slug });
  await act(async () => useApp.setState({dialog: null}));
  assert.deepEqual(position(), before);
  await act(async () => useApp.setState({ threadData: { ...data, [id]: { ...data[id], stale: true } } }));
  assert.ok(!liveButton(), 'a saved copy cannot open a live page');
  assert.ok(host.querySelector('img[src$="/images/screen.jpg"]'));
});

test('opening a large child bounds rendered history and earlier messages remain reachable', async () => {
  const items = Object.fromEntries(Array.from({ length: 750 }, (_, index) => {
    const value = { ...message(`history-${index}`, index), text: `Message ${index}` };
    return [value.id, value];
  }));
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items, runs: {}, requests: {} } } }));
  await render(alpha, childId);
  assert.ok(host.querySelectorAll('[data-chat-entry]').length <= 20, 'opening does not mount and parse the entire transcript');
  assert.match(host.textContent, /Message 749/);
  assert.doesNotMatch(host.textContent, /Message 0\b/);
  const earlier = () => [...host.querySelectorAll('button')].find(button => button.textContent.includes('Load earlier'));
  assert.ok(earlier());
  await scroll(scroller(), 40);
  await act(async () => { earlier().click(); height += 500; });
  assert.equal(scroller().scrollTop, 540, 'prepending preserves the reading position');
  assert.ok(host.querySelectorAll('[data-chat-entry]').length <= 40);
  const count = host.querySelectorAll('[data-chat-entry]').length;
  await render(beta); await render(alpha, childId);
  assert.equal(host.querySelectorAll('[data-chat-entry]').length, count, 'return preserves expanded history');
  while (earlier()) await act(async () => earlier().click());
  assert.equal(host.querySelector('[data-chat-entry="history-0"] [data-message-body]')?.textContent, 'Message 0');
  assert.match(host.textContent, /Message 749/);
});

test('an entry that arrives between messages leaves a reader above it where they were', async () => {
  const items = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`mid-${index}`, { ...message(`mid-${index}`, index * 2), text: `Message ${index}` }]));
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items, runs: {}, requests: {} } } }));
  await render(alpha, childId);
  await scroll(scroller(), 40);
  const inserted = { ...message('mid-between', 9), text: 'Between' };
  await act(async () => { useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items: { ...items, [inserted.id]: inserted }, runs: {}, requests: {} } } }); height += 200; });
  assert.ok(host.querySelector('[data-chat-entry="mid-between"]'));
  assert.equal(scroller().scrollTop, 40);
});

test('an earlier message from the same day keeps the reader in place though the day divider changes', async () => {
  const day = (id, ordinal, at) => [id, { ...message(id, ordinal), text: id, createdAt: at, startedAt: at, updatedAt: at }];
  const first = Array.from({ length: 6 }, (_, index) => day(`day1-${index}`, index, '2026-01-01T12:00:00Z'));
  const second = Array.from({ length: 19 }, (_, index) => day(`day2-${index}`, 20 + index, '2026-01-03T12:00:00Z'));
  const items = Object.fromEntries([...first, ...second]);
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items, runs: {}, requests: {} } } }));
  await render(alpha, childId);
  assert.equal(host.querySelector('[data-chat-entry]')?.getAttribute('data-chat-entry'), 'date-day2-0', 'the day divider is the first entry shown');
  await scroll(scroller(), 40);
  const [id, earlier] = day('day2-earlier', 10, '2026-01-03T12:00:00Z');
  await act(async () => { useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items: { ...items, [id]: earlier }, runs: {}, requests: {} } } }); height += 100; });
  assert.equal(host.querySelector('[data-chat-entry]')?.getAttribute('data-chat-entry'), 'date-day2-earlier');
  assert.equal(scroller().scrollTop, 140);
});

test('scrolling up loads earlier messages until one load fails, and the button tries again', async (t) => {
  const seen = new Set<() => void>();
  const install = (value: unknown) => Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, value });
  const original = globalThis.IntersectionObserver;
  t.after(() => install(original));
  install(class {
    notify: () => void;
    constructor(callback: IntersectionObserverCallback) { this.notify = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
    observe() { seen.add(this.notify); } unobserve() {} disconnect() { seen.delete(this.notify); }
  });
  const reachTop = () => act(async () => { for (const notify of [...seen]) notify(); });
  const rows = (from, to) => Array.from({ length: to - from }, (_, index) => ({ ...message(`row-${from + index}`, from + index), text: `Message ${from + index}` }));
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items: Object.fromEntries(rows(100, 130).map((row) => [row.id, row])), runs: {}, requests: {}, hasMoreHistory: true, historyCursor: 'page-1' } } }));
  const requests = [];
  let failing = true;
  globalThis.fetch = async (url) => {
    if (!String(url).includes('/history')) throw new Error('Unexpected HTTP');
    requests.push(url);
    if (failing) throw new Error('Unreachable');
    return new Response(JSON.stringify({ items: rows(90, 100).map((item) => ({ item })), hasMoreHistory: false }));
  };
  const count = () => host.querySelectorAll('[data-chat-entry]').length;
  await render(alpha, childId);
  await reachTop();
  assert.equal(count(), 20, 'a chat at its latest message loads nothing by itself');
  await scroll(scroller(), 40);
  await reachTop();
  assert.ok(count() > 20, 'mounted from what is already here');
  assert.equal(requests.length, 0);
  await reachTop(); await reachTop(); await reachTop();
  assert.equal(requests.length, 1, 'a failed load is not repeated by scrolling');
  failing = false;
  await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent.includes('Load earlier')).click());
  await reachTop();
  assert.equal(requests.length, 2);
  assert.match(host.textContent, /Message 90/);
});

test('earlier messages that arrive after switching chats leave the new chat at its latest message', async () => {
  const rows = (from, to) => Object.fromEntries(Array.from({ length: to - from }, (_, index) => [`row-${from + index}`, message(`row-${from + index}`, from + index)]));
  const long = { ...projection(alpha.mainThreadId), items: rows(0, 30) };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: long, [childId]: { ...long, items: rows(100, 110), hasMoreHistory: true, historyCursor: 'page-1' } } }));
  let answer;
  globalThis.fetch = (url) => new Promise<Response>((resolve) => { if (String(url).includes('/history')) answer = resolve; });
  await render(alpha, childId);
  await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent.includes('Load earlier')).click());
  await render(alpha);
  await act(async () => { answer(new Response(JSON.stringify({ items: Object.values(rows(90, 100)).map((item) => ({ item })), hasMoreHistory: false }))); await new Promise((resolve) => setTimeout(resolve)); });
  assert.equal(host.querySelectorAll('[data-chat-entry]').length, 20);
});

test('a page loaded by scrolling one chat does not move the chat opened meanwhile', async () => {
  const rows = (from, to) => Object.fromEntries(Array.from({ length: to - from }, (_, index) => [`row-${from + index}`, message(`row-${from + index}`, from + index)]));
  const long = { ...projection(alpha.mainThreadId), items: rows(0, 30) };
  const frames = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: long, [childId]: { ...long, items: rows(100, 110), hasMoreHistory: true, historyCursor: 'page-1' } } }));
  let answer;
  globalThis.fetch = (url) => new Promise<Response>((resolve) => { if (String(url).includes('/history')) answer = resolve; });
  height = 9000; viewportHeight = 800;
  await render(alpha, childId);
  await scroll(scroller(), 3000); await scroll(scroller(), 500);
  await frames();
  assert.ok(answer, 'scrolling up asked for the earlier page');
  height = 5000;
  await render(alpha);
  await frames();
  assert.equal(scroller().scrollTop, 4200, 'the other chat opens at its latest message');
  await act(async () => { answer(new Response(JSON.stringify({ items: Object.values(rows(90, 100)).map((item) => ({ item })), hasMoreHistory: false }))); });
  await frames();
  assert.equal(scroller().scrollTop, 4200);
});

test('switching away and back to the same chat ignores the stale earlier-page scroll anchor', async () => {
  const rows = (from, to) => Object.fromEntries(Array.from({ length: to - from }, (_, index) => [`row-${from + index}`, message(`row-${from + index}`, from + index)]));
  const long = { ...projection(alpha.mainThreadId), items: rows(0, 30) };
  const frames = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: long, [childId]: { ...long, items: rows(100, 110), hasMoreHistory: true, historyCursor: 'page-1' } } }));
  let answer;
  globalThis.fetch = (url) => new Promise<Response>((resolve) => { if (String(url).includes('/history')) answer = resolve; });
  height = 9000; viewportHeight = 800;
  await render(alpha, childId);
  await scroll(scroller(), 3000); await scroll(scroller(), 500);
  await frames();
  assert.ok(answer, 'scrolling up asked for the earlier page');
  height = 2000;
  await render(alpha);
  await render(alpha, childId);
  await frames();
  assert.equal(scroller().scrollTop, 500, 'reopened chat restores its scroll offset');
  await act(async () => { answer(new Response(JSON.stringify({ items: Object.values(rows(90, 100)).map((item) => ({ item })), hasMoreHistory: false }))); });
  await frames();
  assert.equal(scroller().scrollTop, 500, 'stale A->B->A fetch does not jump the reopened chat to top');
});

test('a long chat shows the day of its latest messages before earlier ones are loaded', async () => {
  const items = Object.fromEntries(Array.from({ length: 30 }, (_, index) => {
    const value = { ...message(`day-${index}`, index), text: `Message ${index}` };
    return [value.id, value];
  }));
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items, runs: {}, requests: {} } } }));
  await render(alpha, childId);
  assert.doesNotMatch(host.textContent, /Message 0\b/, 'the day\'s first message is not mounted');
  const dividers = [...host.querySelectorAll('time')].filter((time) => !time.closest('[data-chat-entry]'));
  assert.deepEqual(dividers.map((time) => time.dateTime), ['2026-01-01T00:00:00Z']);
});

test('reactions on your message sit above its time instead of over it', async () => {
  const sent = { id: 'sent', ordinal: 2, type: 'user_message', messageId: 'sent', text: 'Hello', status: 'completed', startedAt: '2026-01-01T09:30:00Z', updatedAt: '2026-01-01T09:30:00Z' };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { loaded: true, items: { sent }, runs: {}, requests: {} } }, threadMeta: { [alpha.mainThreadId]: { reactions: { sent: ['👍'] }, voiceCalls: [] } } }));
  await render();
  const entry = host.querySelector('[data-chat-entry="sent"]');
  const reactions = entry.querySelector('.chat-reactions'), time = entry.querySelector('time[datetime="2026-01-01T09:30:00Z"]');
  assert.ok(reactions && time);
  // Chips pull up over whatever is above them, so the time has to come after them.
  assert.ok(reactions.compareDocumentPosition(time) & window.Node.DOCUMENT_POSITION_FOLLOWING);
});

test('unchanged messages are not reparsed on shell events or identical Bot polling', async () => {
  globalThis.markdownParses = 0;
  await render();
  const parsed = globalThis.markdownParses;
  assert.ok(parsed > 0, 'observing the real Markdown renderer');
  await act(async () => useApp.setState({ threads: { other: { id: 'other' } }, bots: { alpha: { ...alpha }, beta: { ...beta } } }));
  assert.equal(globalThis.markdownParses, parsed);
  await act(async () => useApp.setState({ bots: { alpha: { ...alpha, name: 'Renamed' }, beta } }));
  assert.ok(globalThis.markdownParses > parsed, 'changed mention names invalidate Markdown');
});

for (const keyed of [false, true]) test(`return to a Bot restores transcript and code/table positions (${keyed ? 'remount' : 'reuse'})`, async () => {
  await render(alpha, alpha.mainThreadId, keyed); await readAt(40);
  await render(beta, beta.mainThreadId, keyed); await readAt(90, 25, 15);
  await render(alpha, alpha.mainThreadId, keyed);
  assert.deepEqual(position(), [40, 110, 70]);
  await render(beta, beta.mainThreadId, keyed); assert.deepEqual(position(), [90, 25, 15]);
});

test('parent and child retain independent scroll positions in the same Chat', async () => {
  await render(); const original = scroller(); await readAt(40);
  await render(alpha, childId); assert.equal(scroller(), original); await readAt(250, 55, 35);
  await render(); assert.deepEqual(position(), [40, 110, 70]);
  await render(alpha, childId); assert.deepEqual(position(), [250, 55, 35]);
});

test('return waits for the transcript and does not overwrite saved positions with loading scroll events', async () => {
  await render(); await readAt(400); await render(beta);
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { loaded: false, items: {}, runs: {}, requests: {} } } }));
  await render(); await scroll(scroller(), 0);
  await act(async () => useApp.setState({ threadData: data }));
  assert.deepEqual(position(), [400, 110, 70]);
});

test('new content follows the bottom only while the reader is following latest', async () => {
  await render(); assert.equal(scroller().scrollTop, 700);
  await readAt(40);
  height = 1200;
  const next = { ...data[alpha.mainThreadId], items: { ...data[alpha.mainThreadId].items, extra: message('extra', 2) } };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: next } }));
  assert.equal(scroller().scrollTop, 40);
  assert.ok(host.querySelector('[aria-label="Scroll to latest"]'));
  await scroll(scroller(), 900);
  height = 1400;
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { ...next, items: { ...next.items, last: message('last', 3) } } } }));
  assert.equal(scroller().scrollTop, 1100);
});

test('delayed content restores a clamped position without mistaking programmatic scroll for reader input', async () => {
  await render(); await readAt(400); await render(beta);
  height = 320; await render(); assert.equal(scroller().scrollTop, 20);
  await act(async () => scroller().dispatchEvent(new window.Event('scroll')));
  height = 1000;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.deepEqual(position(), [400, 110, 70]);
  await scroll(scroller(), 8);
  height = 1200;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.equal(scroller().scrollTop, 8, 'later content does not undo the reader scroll');
});

test('switching apps while a reopened chat waits for images still lands on the saved reading position', async () => {
  await render(); await readAt(400); await render(beta);
  height = 320; await render(); assert.equal(scroller().scrollTop, 20);
  await act(async () => window.dispatchEvent(new window.Event('pagehide')));
  await act(async () => window.dispatchEvent(new window.Event('pageshow')));
  height = 1000;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.equal(scroller().scrollTop, 400, 'the pending restoration carries on after coming back');
});

test('a genuine near-bottom reading offset survives return and new content', async () => {
  await render(); await readAt(660); await render(beta); await render();
  assert.deepEqual(position(), [660, 110, 70]);
  height = 1200;
  const next = { ...data[alpha.mainThreadId], items: { ...data[alpha.mainThreadId].items, extra: message('extra', 2) } };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: next } }));
  assert.equal(scroller().scrollTop, 660);
});

test('viewport-only height changes keep bottom followers at latest and leave readers in place', async () => {
  await render(); assert.equal(scroller().scrollTop, 700);
  const resizeViewport = async (height) => act(async () => {
    viewportHeight = height;
    // A viewport resize does not resize the intrinsic transcript contents.
    for (const observer of observers) if (observer.targets.has(scroller())) observer.callback([]);
  });
  await resizeViewport(200); assert.equal(scroller().scrollTop, 800);
  await readAt(40); await resizeViewport(100); assert.equal(scroller().scrollTop, 40);
});

test('a layout clamp before ResizeObserver delivery cannot replace the saved reading position', async () => {
  await render(); await readAt(660); await render(beta); await render();
  height = 900;
  await scroll(scroller(), 660); // Browser clamps to600 before notifying resize.
  height = 1000;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.deepEqual(position(), [660, 110, 70]);
});

test('explicit wheel input cancels pending restoration even during a layout change', async () => {
  await render(); await readAt(660); await render(beta); await render();
  height = 900;
  await act(async () => scroller().dispatchEvent(new window.Event('wheel', { bubbles: true })));
  await scroll(scroller(), 500);
  height = 1000;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.equal(scroller().scrollTop, 500);
});

test('focusing the chat after changing time zone updates labels and their day groups together', async () => {
  const previousZone = process.env.TZ;
  const early = { ...message('early', 1), updatedAt: '2026-01-01T05:00:00Z' };
  const late = { ...message('late', 2), updatedAt: '2026-01-01T09:00:00Z' };
  const dayDividers = () => [...host.querySelectorAll('div > time')].map((time) => time.dateTime);
  const earlyTime = () => host.querySelector('[data-chat-entry="early"] button > time');
  const expected = () => new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }).format(new Date(early.updatedAt));
  try {
    process.env.TZ = 'Europe/Madrid';
    await act(async () => useApp.setState({
      threadData: { ...data, [alpha.mainThreadId]: { loaded: true, items: { early, late }, runs: {}, requests: {} } },
    }));
    await render();
    assert.deepEqual(dayDividers(), [early.updatedAt]);
    assert.equal(earlyTime().textContent, expected());

    process.env.TZ = 'America/Los_Angeles';
    await act(async () => window.dispatchEvent(new window.Event('focus')));
    assert.deepEqual(dayDividers(), [early.updatedAt, late.updatedAt]);
    assert.equal(earlyTime().textContent, expected());
  } finally {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

test('jump to a quoted message reveals its exact hidden origin and moves focus', async () => {
  const origin = { threadId: childId, itemId: 'target-0', replyPart: true };
  const items = Object.fromEntries(Array.from({ length: 30 }, (_, index) => {
    const value = { ...message(`target-${index}`, index), text: 'Repeated text' };
    return [value.id, value];
  }));
  items.answer = { ...message('answer', 40), type: 'user_message', text: `<reply-context data-origin="${encodeURIComponent(JSON.stringify(origin))}">\nRepeated text\n</reply-context>\n\nAnswer` };
  useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items, runs: {}, requests: {} } } });
  const seen = [];
  const previous = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = function () { seen.push(this.dataset.chatEntry); };
  try {
    await render(alpha, childId);
    assert.equal(Boolean(host.querySelector('[data-chat-entry="target-0"]')), false);
    const jump = host.querySelector('[aria-description="Jump to quoted message"]');
    assert.ok(jump);
    await act(async () => { jump.click(); await Promise.resolve(); });
    assert.deepEqual(seen, ['target-0']);
    assert.equal(document.activeElement?.getAttribute('data-chat-entry'), 'target-0');
    assert.match(host.textContent, /Original message reached/);
  } finally { window.HTMLElement.prototype.scrollIntoView = previous; }
});

test('a jump result clears itself so the next identical result is announced again', async () => {
  const answer = { ...message('answer', 60), type: 'user_message', text: `<reply-context data-origin="${encodeURIComponent(JSON.stringify({ threadId: childId, itemId: 'deleted', replyPart: true }))}">\nGone words\n</reply-context>\n\nAnswer` };
  useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items: { answer }, runs: {}, requests: {}, hasMoreHistory: false } } });
  await render(alpha, childId);
  const chip = host.querySelector('[aria-description="Jump to quoted message"]');
  assert.ok(chip);
  await act(async () => { chip.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  assert.match(host.textContent, /Original message unavailable/);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1100)); });
  assert.doesNotMatch(host.textContent, /Original message unavailable/, 'the settled status clears for the next jump');
  await act(async () => { chip.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  assert.match(host.textContent, /Original message unavailable/, 'the repeated result is announced again');
});

test('jump loads older pages by identity and announces an unavailable origin', async () => {
  const quote = (itemId) => `<reply-context data-origin="${encodeURIComponent(JSON.stringify({ threadId: childId, itemId, replyPart: true }))}">\nSame words\n</reply-context>\n\nAnswer`;
  const answer = { ...message('answer', 50), type: 'user_message', text: quote('older-target') };
  const missing = { ...message('missing-answer', 51), type: 'user_message', text: quote('deleted') };
  useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items: { answer, 'missing-answer': missing }, runs: {}, requests: {}, hasMoreHistory: true, historyCursor: 'older' } } });
  let requests = 0;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/history/); requests++;
    return new Response(JSON.stringify({ items: [{ item: { ...message('older-target', 1), text: 'Same words' } }], hasMoreHistory: false }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const previous = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = function () {};
  try {
    await render(alpha, childId);
    const buttons = [...host.querySelectorAll('[aria-description="Jump to quoted message"]')];
    assert.equal(buttons.length, 2);
    await act(async () => { buttons[0].click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.equal(requests, 1);
    assert.equal(document.activeElement?.getAttribute('data-chat-entry'), 'older-target');
    await act(async () => { buttons[1].click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.match(host.textContent, /Original message unavailable/);
  } finally { window.HTMLElement.prototype.scrollIntoView = previous; }
});

test('streaming the last message re-renders only its row and re-parses only its live block', async () => {
  const older = Array.from({ length: 6 }, (_, index) => ({ ...message(`older-${index}`, index + 1), text: `Message ${index}\n\n- one\n- two\n\n\`\`\`ts\nconst n = ${index};\n\`\`\`` }));
  const finished = Array.from({ length: 12 }, (_, index) => `Paragraph ${index} with **bold** and a [link](https://example.com/${index}).`).join('\n\n') + '\n\n```js\nconst done = true;\n```';
  const live = (tail: string) => ({ id: 'live', ordinal: 10, type: 'assistant_message', text: `${finished}\n\n${tail}`, status: 'inProgress', streaming: true, updatedAt: '2026-01-01T00:00:00Z' });
  const items = Object.fromEntries(older.map((item) => [item.id, item]));
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { loaded: true, items: { ...items, live: live('Writ') }, runs: {}, requests: {} } } }));
  globalThis.markdownParses = 0;
  await render();
  assert.equal(host.querySelectorAll('[data-chat-entry="live"] .md p').length, 13, 'finished paragraphs and the live one');
  for (const tail of ['Writing', 'Writing more', 'Writing more text']) {
    const [parses, chars, rows] = [globalThis.markdownParses, globalThis.markdownChars, globalThis.rowRenders ?? 0];
    await act(async () => useApp.setState((s) => ({ threadData: { ...s.threadData, [alpha.mainThreadId]: { ...s.threadData[alpha.mainThreadId], items: { ...s.threadData[alpha.mainThreadId].items, live: live(tail) } } } })));
    assert.equal(globalThis.markdownParses - parses, 1, 'one token parses one block');
    assert.equal(globalThis.markdownChars - chars, tail.length, 'only the live block is read again, not the finished ones');
    assert.equal((globalThis.rowRenders ?? 0) - rows, 1, `only the streaming row re-renders, not the ${older.length} before it`);
  }
  assert.equal(host.querySelector('[data-chat-entry="live"] .md').lastElementChild.textContent, 'Writing more text');
  // Once finished, the message is one Markdown document again, with the same result.
  const streamed = host.querySelector('[data-chat-entry="live"] .md').innerHTML.replace(/>\s+</g, '><');
  await act(async () => useApp.setState((s) => ({ threadData: { ...s.threadData, [alpha.mainThreadId]: { ...s.threadData[alpha.mainThreadId], items: { ...s.threadData[alpha.mainThreadId].items, live: { ...live('Writing more text'), status: 'completed', streaming: false } } } } })));
  assert.equal(host.querySelector('[data-chat-entry="live"] .md').innerHTML.replace(/>\s+</g, '><'), streamed);
});

test('the activity line says the live step, with no timer and without re-rendering the transcript', async () => {
  const run = { id: 'run-1', ordinal: 1, status: 'running', requestedAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z' };
  const step = (id, ordinal, fields) => ({ id, ordinal, runId: run.id, status: 'running', updatedAt: '2026-01-01T00:00:00Z', ...fields });
  const items = { ...data[alpha.mainThreadId].items, search: step('search', 2, { type: 'web_search' }) };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { ...data[alpha.mainThreadId], items, runs: { [run.id]: run } } } }));
  const intervals = [];
  const setInterval = window.setInterval;
  window.setInterval = ((callback: () => void, ms: number) => { intervals.push({ callback, ms }); return 0; }) as unknown as typeof window.setInterval;
  try {
    await render();
    const label = () => host.querySelector('.chat-activity-label')?.textContent;
    assert.equal(label(), 'Searching the web');
    assert.equal(intervals.filter((interval) => interval.ms < 10_000).length, 0, 'no phrase rotates on a timer');
    globalThis.rowRenders = 0;
    const next = { ...items, search: { ...items.search, status: 'completed' }, command: step('command', 3, { type: 'command_execution', title: 'rm -rf /tmp/private-token' }) };
    await act(async () => useApp.setState((s) => ({ threadData: { ...s.threadData, [alpha.mainThreadId]: { ...s.threadData[alpha.mainThreadId], items: next } } })));
    assert.equal(label(), 'Running a command', 'the line follows the live step');
    assert.doesNotMatch(host.querySelector('.chat-activity').textContent, /private-token/, 'raw tool data stays out of the line');
    assert.equal(globalThis.rowRenders, 0, 'no message row re-rendered');
  } finally {
    window.setInterval = setInterval;
  }
});

test('the activity details open on demand and close with Escape', async () => {
  const run = { id: 'run-1', ordinal: 1, status: 'running', requestedAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z' };
  const items = {
    ...data[alpha.mainThreadId].items,
    edit: { id: 'edit', ordinal: 2, runId: run.id, type: 'file_change', fileName: '/generic/alpha/notes/plan.md', status: 'completed', updatedAt: '2026-01-01T00:00:00Z' },
    search: { id: 'search', ordinal: 3, runId: run.id, type: 'web_search', status: 'running', updatedAt: '2026-01-01T00:00:00Z' },
  };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { ...data[alpha.mainThreadId], items, runs: { [run.id]: run } } } }));
  await render();
  const toggle = host.querySelector('.chat-activity-toggle');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(host.querySelector('.chat-activity-details'), null, 'details stay closed until asked for');
  await act(async () => toggle.click());
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  const details = document.getElementById(toggle.getAttribute('aria-controls'));
  assert.ok(details, 'the toggle controls the details');
  assert.match(details.textContent, /Recent steps/);
  assert.match(details.textContent, /Editing files/);
  assert.match(details.textContent, /plan\.md/);
  assert.match(details.textContent, /Searching the web, In progress/);
  assert.match(details.textContent, /Running for \d+:\d{2}/);
  await act(async () => details.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, toggle, 'focus returns to the toggle');
});

test('the activity line moves to waiting for you, and a saved copy never claims progress', async () => {
  const run = { id: 'run-1', ordinal: 1, status: 'waiting', requestedAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z' };
  const shell = { id: alpha.mainThreadId, title: 'Alpha', status: 'waiting', activeRunId: run.id, latestRunId: run.id, pendingRuntimeRequest: { id: 'approval-1', kind: 'approval', blocking: true }, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: alpha.mainThreadId }, archivedAt: null, lastVisitedAt: null, latestVisibleMessage: null, latestUserMessageAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
  await act(async () => useApp.setState({ threads: { [alpha.mainThreadId]: shell }, threadData: { ...data, [alpha.mainThreadId]: { ...data[alpha.mainThreadId], runs: { [run.id]: run } } } }));
  await render();
  const line = () => host.querySelector('.chat-activity');
  assert.equal(line()?.dataset.phase, 'waiting-user');
  assert.equal(host.querySelector('.chat-activity-label').textContent, 'Waiting for you');
  assert.equal(host.querySelector('.chat-activity-label.shimmer-text'), null, 'waiting does not animate');
  assert.match(host.querySelector('.chat-activity [role="status"]').textContent, /Waiting for you/, 'the transition is announced');
  await act(async () => useApp.setState((s) => ({ threads: {}, threadData: { ...s.threadData, [alpha.mainThreadId]: { ...s.threadData[alpha.mainThreadId], stale: true, runs: { [run.id]: { ...run, status: 'running' } } } } })));
  assert.equal(line()?.dataset.phase, 'catching-up');
  assert.equal(host.querySelector('.chat-activity-label').textContent, 'Checking on progress…');
  await act(async () => useApp.setState((s) => ({ threadData: { ...s.threadData, [alpha.mainThreadId]: { ...s.threadData[alpha.mainThreadId], stale: false, runs: { [run.id]: { ...run, status: 'completed' } } } } })));
  assert.equal(line(), null, 'a finished run leaves no line');
});

test('an idle chat shows no activity line and opens no extra stream', async () => {
  const opened = [];
  t3.stream = (tag, payload) => { opened.push(JSON.stringify([tag, payload])); return { cancel() {}, done: Promise.resolve() }; };
  await render();
  assert.equal(host.querySelector('.chat-activity'), null);
  assert.equal(new Set(opened).size, opened.length, 'every stream the idle chat holds is opened once');
});

test('day dividers relabel after midnight though no message changed', async () => {
  const RealDate = Date;
  const today = { ...message('today', 1), updatedAt: new RealDate().toISOString() };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { loaded: true, items: { today }, runs: {}, requests: {} } } }));
  await render();
  const divider = () => host.querySelector(`time[datetime="${today.updatedAt}"]`)?.textContent;
  assert.equal(divider(), 'Today');
  const shift = 24 * 60 * 60 * 1000;
  globalThis.Date = class extends RealDate {
    constructor(...args: ConstructorParameters<typeof Date>) { if (args.length) super(...args); else super(RealDate.now() + shift); }
    static now() { return RealDate.now() + shift; }
  } as DateConstructor;
  try {
    await act(async () => window.dispatchEvent(new window.Event('focus')));
    assert.equal(divider(), 'Yesterday');
  } finally {
    globalThis.Date = RealDate;
  }
});

test('isAtBottom and isLayoutInducedScroll distinguish iOS subpixel/layout shifts from upward user scrolls', () => {
  assert.equal(BOTTOM_TOLERANCE, 2);
  // 3x DPR iPhone fractional clamping (1.67px shy of integer scrollHeight - clientHeight) is still at bottom.
  assert.equal(isAtBottom({ scrollTop: 698.33, scrollHeight: 1000, clientHeight: 300 }), true);
  // Rubber-band overscroll past the bottom is still at bottom.
  assert.equal(isAtBottom({ scrollTop: 725, scrollHeight: 1000, clientHeight: 300 }), true);
  // Deliberately scrolled up beyond tolerance is not at bottom.
  assert.equal(isAtBottom({ scrollTop: 695, scrollHeight: 1000, clientHeight: 300 }), false);

  // Following latest with restoring: false: height grows before ResizeObserver and scroll stays at previous bottom.
  assert.equal(
    isLayoutInducedScroll(
      { top: 700, scrollHeight: 1000, clientHeight: 300, restoring: false, followLatest: true },
      { scrollTop: 698.5, scrollHeight: 1500, clientHeight: 300 },
    ),
    true,
  );
  // Same height growth, but user actively scrolled up away from previous bottom -> deliberate user scroll.
  assert.equal(
    isLayoutInducedScroll(
      { top: 700, scrollHeight: 1000, clientHeight: 300, restoring: false, followLatest: true },
      { scrollTop: 500, scrollHeight: 1500, clientHeight: 300 },
    ),
    false,
  );
  // Short chat that did not overflow yet grows on hydration while scrollTop is still 0 -> layout-induced.
  assert.equal(
    isLayoutInducedScroll(
      { top: 0, scrollHeight: 200, clientHeight: 300, restoring: false, followLatest: true },
      { scrollTop: 0, scrollHeight: 1600, clientHeight: 300 },
    ),
    true,
  );
  // Not following latest and not restoring: content growth never hijacks a deliberate reading position.
  assert.equal(
    isLayoutInducedScroll(
      { top: 400, scrollHeight: 1000, clientHeight: 300, restoring: false, followLatest: false },
      { scrollTop: 400, scrollHeight: 1500, clientHeight: 300 },
    ),
    false,
  );
});

test('followLatest stays pinned when scrollHeight grows while restoring is false and a scroll event fires before ResizeObserver', async () => {
  await render();
  assert.equal(scroller().scrollTop, 700);
  // Touching/tapping or returning to bottom clears restoring while keeping followLatest true.
  await act(async () => scroller().dispatchEvent(new window.Event('touchstart', { bubbles: true })));
  await act(async () => scroller().dispatchEvent(new window.Event('pointerdown', { bubbles: true })));
  // New content or rich blocks expand scrollHeight, and iOS emits a scroll event before ResizeObserver runs.
  height = 1600;
  await act(async () => scroller().dispatchEvent(new window.Event('scroll')));
  assert.equal(scroller().scrollTop, 1300, 'non-user scroll during height growth re-pins to latest');
  assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null);
  // Subsequent content growth still follows latest.
  height = 2000;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.equal(scroller().scrollTop, 1700);
});

test('iOS subpixel DPR clamping within 2px keeps followLatest engaged across touches, scroll events, and new messages', async () => {
  await render();
  assert.equal(scroller().scrollTop, 700);
  // Simulate 3x DPR clamping where scrollTop lands 1.67px short of scrollHeight - clientHeight.
  await scroll(scroller(), 698.33);
  assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null, 'subpixel offset stays pinned at bottom');
  // Tapping inside the chat at that subpixel offset must not disengage followLatest.
  await act(async () => scroller().dispatchEvent(new window.Event('touchstart', { bubbles: true })));
  assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null);
  // When a new reply arrives, the scroller still pins to the latest message.
  height = 1500;
  const next = { ...data[alpha.mainThreadId], items: { ...data[alpha.mainThreadId].items, reply: message('reply', 2) } };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: next } }));
  assert.equal(scroller().scrollTop, 1200);
  assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null);
});

test('coalesced async scroll events after a programmatic write do not cancel restoration', async () => {
  await render();
  await readAt(400);
  await render(beta);
  height = 320;
  await render();
  assert.equal(scroller().scrollTop, 20);
  // Dispatch two coalesced async scroll events at the clamped offset (including fractional drift).
  await act(async () => scroller().dispatchEvent(new window.Event('scroll')));
  await act(async () => { scroller().scrollTop = 19.5; scroller().dispatchEvent(new window.Event('scroll')); });
  height = 1000;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.deepEqual(position(), [400, 110, 70], 'both coalesced scroll events were ignored as programmatic');
});

test('background resume re-pins bottom followers and never yanks a scrolled-up reader, with or without new replies', async () => {
  let visibility: DocumentVisibilityState = 'visible';
  const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  const visual = new window.EventTarget();
  const originalVisual = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: visual });
  try {
    await render();
    assert.equal(scroller().scrollTop, 700);
    // Clear restoring via a tap while remaining at the bottom.
    await act(async () => scroller().dispatchEvent(new window.Event('touchstart', { bubbles: true })));

    // 1. Background resume WITHOUT new messages, including OS scroll events while hidden, after pagehide
    // while visibility still reads visible, and after a tap with no scroll movement just after pageshow.
    visibility = 'hidden';
    await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
    // OS scroll reset while hidden (unchanged geometry) must not drop followLatest.
    await scroll(scroller(), 320);
    visibility = 'visible';
    await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
    assert.equal(scroller().scrollTop, 700, 'visibilitychange resume re-pins bottom follower');
    // pagehide while visibilityState still reads 'visible' must protect against OS scroll before pageshow.
    await act(async () => window.dispatchEvent(new window.Event('pagehide')));
    await scroll(scroller(), 320);
    await act(async () => window.dispatchEvent(new window.Event('pageshow')));
    assert.equal(scroller().scrollTop, 700, 'pagehide-suspended scroll drift is repaired on pageshow');
    // A tap with slight horizontal pointer jitter just after pageshow must not drop resume drift protection.
    await act(async () => scroller().dispatchEvent(new window.Event('touchstart', { bubbles: true })));
    await act(async () => scroller().dispatchEvent(Object.assign(new window.Event('pointerdown', { bubbles: true }), { clientX: 100, clientY: 200, buttons: 1 })));
    await act(async () => scroller().dispatchEvent(Object.assign(new window.Event('pointermove', { bubbles: true }), { clientX: 101, clientY: 200, buttons: 1 })));
    // A descendant-canceled wheel event right after pageshow must also keep resume drift protection active.
    const childNode = host.querySelector('[data-chat-entry]')!;
    const cancelWheel = (e: Event) => e.preventDefault();
    childNode.addEventListener('wheel', cancelWheel);
    try {
      await act(async () => childNode.dispatchEvent(Object.assign(new window.Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -40, deltaMode: 0 })));
    } finally {
      childNode.removeEventListener('wheel', cancelWheel);
    }
    // A horizontal-only wheel gesture (e.g. scrolling a Markdown table) right after pageshow also keeps resume protection.
    await act(async () => host.querySelector('.md-table-scroll')!.dispatchEvent(Object.assign(new window.Event('wheel', { bubbles: true }), { deltaX: 60, deltaY: 0, deltaMode: 0 })));
    // Pressing Home/ArrowUp inside an editable input (e.g. a table filter) right after pageshow also keeps resume protection.
    const filterInput = document.createElement('input');
    host.querySelector('.chat-messages')!.append(filterInput);
    try {
      await act(async () => filterInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true })));
    } finally {
      filterInput.remove();
    }
    await scroll(scroller(), 280);
    assert.equal(scroller().scrollTop, 700, 'post-pageshow tap jitter, canceled wheel, horizontal wheel, and editable keydown keep resume drift protection');
    assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null);

    // 2. pageshow / bfcache resume WITH a new reply arriving while away.
    viewportHeight = 340;
    height = 1800;
    const reply = { ...data[alpha.mainThreadId], items: { ...data[alpha.mainThreadId].items, away: message('away', 2) } };
    await act(async () => {
      useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: reply } });
      window.dispatchEvent(new window.Event('pageshow'));
    });
    assert.equal(scroller().scrollTop, 1460, 'pageshow resume pins new reply at bottom');
    assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null);

    // visualViewport resize without ResizeObserver still pins bottom followers.
    viewportHeight = 260;
    await act(async () => visual.dispatchEvent(new window.Event('resize')));
    assert.equal(scroller().scrollTop, 1540);

    // 3. A reader scrolled up into history is never yanked to the latest reply by resume or new replies;
    // like any page, they keep wherever the browser left them (its own anchoring follows layout meanwhile).
    await act(async () => scroller().dispatchEvent(new window.Event('touchmove', { bubbles: true })));
    await scroll(scroller(), 250);
    assert.ok(host.querySelector('[aria-label="Scroll to latest"]'));
    visibility = 'hidden';
    await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
    await scroll(scroller(), 120);
    height = 2400;
    const reply2 = { ...reply, items: { ...reply.items, away2: message('away2', 3) } };
    visibility = 'visible';
    await act(async () => {
      useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: reply2 } });
      document.dispatchEvent(new window.Event('visibilitychange'));
      window.dispatchEvent(new window.Event('pageshow'));
    });
    assert.equal(scroller().scrollTop, 120, 'a scrolled-up reader keeps the browser position and is not yanked to the bottom');
    assert.ok(host.querySelector('[aria-label="Scroll to latest"]'));
    height = 2600;
    await act(async () => { for (const observer of observers) observer.callback([]); });
    assert.equal(scroller().scrollTop, 120, 'and later growth leaves them there');

    // 4. A reader 120px above the latest message with the keyboard open, backgrounded; the keyboard closes
    // while away (the taller viewport clamps scrollTop). They come back the same 120px above it.
    height = 1000;
    viewportHeight = 300;
    await act(async () => { for (const observer of observers) observer.callback([]); });
    await scroll(scroller(), 580);
    await act(async () => window.dispatchEvent(new window.Event('pagehide')));
    viewportHeight = 500;
    scroller().scrollTop = 500;
    await act(async () => { for (const observer of observers) observer.callback([]); });
    await act(async () => window.dispatchEvent(new window.Event('pageshow')));
    assert.equal(scroller().scrollTop, 380, 'the gap above the latest message survives the keyboard closing in the background');
    height = 1100;
    await act(async () => { for (const observer of observers) observer.callback([]); });
    assert.equal(scroller().scrollTop, 380, 'and a streamed reply does not move the reader');

    // 5. The same, with the resize (and the clamp's scroll event) only delivered after coming back.
    height = 1000;
    viewportHeight = 300;
    await act(async () => { for (const observer of observers) observer.callback([]); });
    await scroll(scroller(), 580);
    await act(async () => window.dispatchEvent(new window.Event('pagehide')));
    viewportHeight = 500;
    scroller().scrollTop = 500;
    await act(async () => window.dispatchEvent(new window.Event('pageshow')));
    await act(async () => scroller().dispatchEvent(new window.Event('scroll')));
    await act(async () => { for (const observer of observers) observer.callback([]); });
    assert.equal(scroller().scrollTop, 380, 'a late resize still keeps the gap above the latest message');
    assert.ok(host.querySelector('[aria-label="Scroll to latest"]'), 'and the reader is not turned into a follower');
    height = 1100;
    await act(async () => { for (const observer of observers) observer.callback([]); });
    assert.equal(scroller().scrollTop, 380);
  } finally {
    if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility);
    else delete (document as unknown as Record<string, unknown>).visibilityState;
    if (originalVisual) Object.defineProperty(window, 'visualViewport', originalVisual);
    else delete (window as unknown as Record<string, unknown>).visualViewport;
  }
});

test('simultaneous viewport resize does not override upward user scroll, search reveal, or mounted quote jumps', async () => {
  // 1. Upward wheel gesture during simultaneous clientHeight change wins even when ResizeObserver runs before scroll.
  await render();
  assert.equal(scroller().scrollTop, 700);
  await act(async () => scroller().dispatchEvent(Object.assign(new window.Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -280, deltaMode: 0 })));
  scroller().scrollTop = 420;
  viewportHeight = 350;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.equal(scroller().scrollTop, 420, 'ResizeObserver before queued scroll honors pending wheel movement');
  await act(async () => scroller().dispatchEvent(new window.Event('scroll')));
  assert.equal(scroller().scrollTop, 420, 'upward wheel scroll wins over simultaneous viewport resize');
  assert.ok(host.querySelector('[aria-label="Scroll to latest"]'));

  // 2. Search reveal during simultaneous viewport resize wins even when ResizeObserver runs before scroll.
  await render(beta);
  viewportHeight = 300;
  height = 1000;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.equal(scroller().scrollTop, 700);
  await act(async () => scroller().dispatchEvent(new window.Event('chat-search-reveal')));
  scroller().scrollTop = 240;
  viewportHeight = 350;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.equal(scroller().scrollTop, 240, 'ResizeObserver before queued scroll preserves search reveal destination');
  await act(async () => scroller().dispatchEvent(new window.Event('scroll')));
  assert.equal(scroller().scrollTop, 240);

  // 3. Quote jump to an already-mounted entry in a shorter chat survives simultaneous viewport resize without bottom-anchoring.
  const origin = { threadId: childId, itemId: 'mounted-target', replyPart: true };
  const items = {
    'mounted-target': { ...message('mounted-target', 1), text: 'Quoted text' },
    answer: { ...message('answer', 2), type: 'user_message', text: `<reply-context data-origin="${encodeURIComponent(JSON.stringify(origin))}">\nQuoted text\n</reply-context>\n\nReply` },
  };
  viewportHeight = 300;
  height = 600;
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items, runs: {}, requests: {} } } }));
  await render(alpha, childId);
  assert.equal(scroller().scrollTop, 300);
  const previous = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = function () {
    scroller().scrollTop = 240;
    viewportHeight = 350;
    for (const observer of observers) observer.callback([]);
    scroller().dispatchEvent(new window.Event('scroll'));
  };
  try {
    const jump = host.querySelector('[aria-description="Jump to quoted message"]');
    assert.ok(jump);
    await act(async () => { jump.click(); await Promise.resolve(); });
    assert.equal(scroller().scrollTop, 240, 'mounted quote jump disengages followLatest and holds at 240 without bottom-anchoring to 190');
    await act(async () => { for (const observer of observers) observer.callback([]); });
    assert.equal(scroller().scrollTop, 240, 'subsequent ResizeObserver does not shift mounted quote jump');
    assert.ok(host.querySelector('[aria-label="Scroll to latest"]'));

    // 4. Tapping a quote in a chat that already fits in the viewport keeps followLatest enabled for the next reply.
    const shortThread = `short-${counter}`;
    const shortOrigin = { threadId: shortThread, itemId: 'short-target', replyPart: true };
    const shortItems = {
      'short-target': { ...message('short-target', 1), text: 'Short quote' },
      'short-answer': { ...message('short-answer', 2), type: 'user_message', text: `<reply-context data-origin="${encodeURIComponent(JSON.stringify(shortOrigin))}">\nShort quote\n</reply-context>\n\nReply` },
    };
    height = 200;
    viewportHeight = 300;
    await act(async () => useApp.setState({ threadData: { ...data, [shortThread]: { loaded: true, items: shortItems, runs: {}, requests: {} } } }));
    await render(alpha, shortThread);
    assert.equal(scroller().scrollTop, 0);
    window.HTMLElement.prototype.scrollIntoView = function () {}; // Already fits; scroll position stays 0.
    const shortJump = host.querySelector('[aria-description="Jump to quoted message"]');
    assert.ok(shortJump);
    await act(async () => { shortJump.click(); await Promise.resolve(); });
    assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null, 'quote jump in a non-overflowing chat keeps followLatest on');
    height = 900;
    await act(async () => useApp.setState({ threadData: { ...data, [shortThread]: { loaded: true, items: { ...shortItems, next: message('short-next', 3) }, runs: {}, requests: {} } } }));
    assert.equal(scroller().scrollTop, 600, 'next reply after short-chat quote jump still follows to latest');
  } finally {
    window.HTMLElement.prototype.scrollIntoView = previous;
  }
});

test('delayed programmatic scroll events and viewport resizes while clamped never corrupt a saved reading offset', async () => {
  await render();
  await readAt(400);
  await render(beta);
  height = 320;
  viewportHeight = 300;
  // Simulate the browser already clamping the reused scroller to 20 before write() runs.
  scroller().scrollTop = 20;
  await render();
  assert.equal(scroller().scrollTop, 20);

  // Wait longer than 150ms before delivering the pre-clamped programmatic scroll event.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  await act(async () => scroller().dispatchEvent(new window.Event('scroll')));
  assert.ok(host.querySelector('[aria-label="Scroll to latest"]'), 'delayed pre-clamped scroll event must not flip followLatest to true');

  // Viewport resize AND transcript update while still clamped at 20 must not overwrite saved view.top (400) with 120.
  const originalRect = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('chat-scroller')) {
      return { top: 0, bottom: viewportHeight, left: 0, right: 390, width: 390, height: viewportHeight, x: 0, y: 0, toJSON() {} } as DOMRect;
    }
    if (this.hasAttribute('data-chat-entry')) {
      const top = 100 - scroller().scrollTop;
      return { top, bottom: top + 50, left: 0, right: 390, width: 390, height: 50, x: 0, y: top, toJSON() {} } as DOMRect;
    }
    return originalRect.call(this);
  };
  try {
    viewportHeight = 200;
    await act(async () => { for (const observer of observers) observer.callback([]); });
    assert.equal(scroller().scrollTop, 120, 'clamped display moves with temporary viewport');
    // Transcript update while still clamped must not record/apply a reading anchor at 120.
    const expanded = { ...data[alpha.mainThreadId], items: { ...data[alpha.mainThreadId].items, extra: message('extra', 2) } };
    await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: expanded } }));

    // Once the full transcript finishes laying out, the original saved offset (400) is restored.
    height = 1100;
    await act(async () => { for (const observer of observers) observer.callback([]); });
    assert.equal(scroller().scrollTop, 400, 'original saved offset survives delayed pre-clamped scroll, clamped resize, and transcript update');

    // A viewport growth that FIRST causes a clamp while restoring must also preserve the saved offset (400) across transcript updates.
    await render(beta);
    height = 720;
    viewportHeight = 300;
    await render();
    assert.equal(scroller().scrollTop, 400);
    viewportHeight = 700; // maxTop becomes 20 < 400
    await act(async () => { for (const observer of observers) observer.callback([]); });
    assert.equal(scroller().scrollTop, 20);
    const expanded2 = { ...expanded, items: { ...expanded.items, extra2: message('extra2', 3) } };
    await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: expanded2 } }));
    height = 1400;
    await act(async () => { for (const observer of observers) observer.callback([]); });
    assert.equal(scroller().scrollTop, 400, 'saved offset survives a resize that first triggers clamping and a transcript update');

    // Prepending an older message while clamped at 20 with a simultaneous viewport shrink (700 -> 300)
    // must restore to saved + prepended (400 + 100 = 500), not bottom-anchor to 520.
    await render(beta);
    height = 720;
    viewportHeight = 700;
    await render();
    assert.equal(scroller().scrollTop, 20);
    const prepended = { ...expanded2, items: { earlier: message('earlier', 0), ...expanded2.items } };
    height = 820;
    viewportHeight = 300;
    await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: prepended } }));
    assert.equal(scroller().scrollTop, 500, 'prepending while clamped with simultaneous viewport shrink restores 500 instead of 520');
  } finally {
    window.HTMLElement.prototype.getBoundingClientRect = originalRect;
  }
});

test('equally sized bounded live snapshot shifting forward keeps the reader anchor entry mounted and preserves its viewport offset', async () => {
  const mkItems = (from: number, to: number) => Object.fromEntries(
    Array.from({ length: to - from }, (_, index) => {
      const id = `msg-${from + index}`;
      return [id, { ...message(id, from + index), text: `Message ${from + index}` }];
    }),
  );
  // Mock deterministic 50px row geometry so getBoundingClientRect reflects actual mounted row offsets.
  const originalRect = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('chat-scroller')) {
      return { top: 0, bottom: viewportHeight, left: 0, right: 390, width: 390, height: viewportHeight, x: 0, y: 0, toJSON() {} } as DOMRect;
    }
    if (this.hasAttribute('data-chat-entry')) {
      const all = Array.from(host.querySelectorAll('[data-chat-entry]'));
      const index = all.indexOf(this);
      const top = index * 50 - scroller().scrollTop;
      return { top, bottom: top + 50, left: 0, right: 390, width: 390, height: 50, x: 0, y: top, toJSON() {} } as DOMRect;
    }
    return originalRect.call(this);
  };
  try {
    height = 1500;
    viewportHeight = 300;
    // Stale cached snapshot has 30 items: msg-0..msg-29 (last 20 mounted: msg-10..msg-29; msg-15 is index 5 -> y=250).
    await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: true, items: mkItems(0, 30), runs: {}, requests: {} } } }));
    await render(alpha, childId);
    // Scroll to 275 so msg-15 (at y=250) sits at -25px from the top of the scroller.
    await scroll(scroller(), 275);
    const msg15Before = host.querySelector('[data-chat-entry="msg-15"]')!.getBoundingClientRect().top;
    assert.equal(msg15Before, -25);

    // Bounded live snapshot has the exact same length (30) shifted forward to msg-13..msg-42 (msg-15 moves to index 2).
    await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: mkItems(13, 43), runs: {}, requests: {} } } }));
    const msg15 = host.querySelector('[data-chat-entry="msg-15"]');
    assert.ok(msg15, 'message being read remains mounted in DOM');
    assert.equal(msg15.getBoundingClientRect().top, -25, 'retained anchor row preserves its exact viewport offset across stale-to-live shift');

    // Pending wheel scroll right before another snapshot shift (before queued scroll event) preserves the wheeled offset.
    await act(async () => scroller().dispatchEvent(new window.Event('wheel', { bubbles: true })));
    scroller().scrollTop += 50; // msg-15 moves from -25px to -75px before queued scroll event arrives.
    assert.equal(host.querySelector('[data-chat-entry="msg-15"]')!.getBoundingClientRect().top, -75);
    await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: mkItems(14, 44), runs: {}, requests: {} } } }));
    assert.equal(host.querySelector('[data-chat-entry="msg-15"]')!.getBoundingClientRect().top, -75, 'pending wheel offset is preserved across snapshot shift');

    // Non-scrolling Shift keypress before native browser scroll anchoring must NOT cause double correction.
    await scroll(scroller(), 75); // msg-15 (index 1, y=50) sits at 50 - 75 = -25px.
    assert.equal(host.querySelector('[data-chat-entry="msg-15"]')!.getBoundingClientRect().top, -25);
    await act(async () => scroller().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Shift', bubbles: true })));
    // Simulate removing msg-14 (50px above msg-15) while native scroll anchoring simultaneously reduces scrollTop by 50 -> 25.
    await act(async () => {
      scroller().scrollTop = 25;
      useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: mkItems(15, 45), runs: {}, requests: {} } } });
    });
    assert.equal(host.querySelector('[data-chat-entry="msg-15"]')!.getBoundingClientRect().top, -25, 'Shift keypress + native scroll anchoring is not double-corrected');

    // A +50px wheel scroll and -50px native anchoring cancelling in scrollTop still preserves the wheeled -75px offset.
    await scroll(scroller(), 125); // msg-17 (index 2, y=100) sits at -25px.
    assert.equal(host.querySelector('[data-chat-entry="msg-17"]')!.getBoundingClientRect().top, -25);
    await act(async () => scroller().dispatchEvent(Object.assign(new window.Event('wheel', { bubbles: true }), { deltaY: 50, deltaMode: 0 })));
    // Wheel +50 -> 175, then native anchoring -50 for removed msg-15 -> 125 (net scrollTop delta = 0, msg-17 now at -75px).
    await act(async () => {
      scroller().scrollTop = 125;
      useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: mkItems(16, 46), runs: {}, requests: {} } } });
    });
    assert.equal(host.querySelector('[data-chat-entry="msg-17"]')!.getBoundingClientRect().top, -75, 'real pixel wheel offset survives cancelling native anchoring adjustment');

    // Consecutive wheel events where scrollTop already moved after the first do not double-count the first delta.
    await scroll(scroller(), 125); // msg-18 (index 2, y=100) sits at -25px.
    await act(async () => scroller().dispatchEvent(Object.assign(new window.Event('wheel', { bubbles: true }), { deltaY: 50, deltaMode: 0 })));
    scroller().scrollTop = 175; // First wheel moved scrollTop to 175 before second wheel arrives.
    await act(async () => scroller().dispatchEvent(Object.assign(new window.Event('wheel', { bubbles: true }), { deltaY: 50, deltaMode: 0 })));
    scroller().scrollTop = 225; // Second wheel moved scrollTop to 225.
    await act(async () => {
      // Snapshot removes msg-16 (-50px) with no native anchoring: scrollTop should shift -50 -> 175, not stay at 225.
      useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: mkItems(17, 47), runs: {}, requests: {} } } });
    });
    assert.equal(scroller().scrollTop, 175, 'consecutive wheel events do not double-count prior movement');

    // Ctrl+wheel zoom gesture must not be counted as transcript scroll movement during native anchoring.
    await scroll(scroller(), 125);
    await act(async () => scroller().dispatchEvent(Object.assign(new window.Event('wheel', { bubbles: true }), { deltaY: 50, deltaMode: 0, ctrlKey: true })));
    await act(async () => {
      scroller().scrollTop = 75; // Native anchoring compensated -50px for removed msg-17.
      useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: mkItems(18, 48), runs: {}, requests: {} } } });
    });
    assert.equal(scroller().scrollTop, 75, 'Ctrl+wheel zoom leaves native-anchored scrollTop untouched');

    // A wheel delta that clamps at the bottom boundary only counts the actually available travel (+25px, not +50px).
    await scroll(scroller(), 1175); // maxTop = 1500 - 300 = 1200 -> only 25px available below.
    await act(async () => scroller().dispatchEvent(Object.assign(new window.Event('wheel', { bubbles: true }), { deltaY: 50, deltaMode: 0 })));
    await act(async () => {
      // Wheel clamped at 1200 (+25px), then native anchoring compensated -50px -> 1150.
      scroller().scrollTop = 1150;
      useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: mkItems(19, 49), runs: {}, requests: {} } } });
    });
    assert.equal(scroller().scrollTop, 1150, 'clamped bottom wheel delta leaves native-anchored scrollTop at 1150');

    // A wheel event canceled via preventDefault() after capture phase (in bubble phase) is not counted as applied.
    await scroll(scroller(), 175);
    const canceledWheel = Object.assign(new window.Event('wheel', { bubbles: true, cancelable: true }), { deltaY: 50, deltaMode: 0 });
    const childEl = host.querySelector('[data-chat-entry]')!;
    const prevent = (e: Event) => e.preventDefault();
    childEl.addEventListener('wheel', prevent);
    try {
      await act(async () => childEl.dispatchEvent(canceledWheel));
      assert.equal(canceledWheel.defaultPrevented, true);
      await act(async () => {
        useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: mkItems(20, 50), runs: {}, requests: {} } } });
      });
      assert.equal(scroller().scrollTop, 125, 'canceled wheel event does not prevent snapshot anchor correction');
    } finally {
      childEl.removeEventListener('wheel', prevent);
    }

    // A wheel a nested scroller takes (it can still scroll that way) never moved the transcript and is not counted.
    await scroll(scroller(), 175);
    const inner = innerScroller(host.querySelector('[data-chat-entry]')!, 50);
    await act(async () => inner.dispatchEvent(Object.assign(new window.Event('wheel', { bubbles: true, cancelable: true }), { deltaY: 60, deltaMode: 0 })));
    await act(async () => {
      useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: mkItems(21, 51), runs: {}, requests: {} } } });
    });
    assert.equal(scroller().scrollTop, 125, 'a wheel taken by a nested scroller does not shift the reading anchor');
    inner.remove();

    // A touch fling still moving the transcript (its scroll events not yet delivered) when a reply is
    // appended below: nothing above the anchor moved, so the reader is not pulled back.
    await act(async () => scroller().dispatchEvent(new window.Event('touchstart', { bubbles: true })));
    scroller().scrollTop = 100;
    await act(async () => {
      useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: mkItems(21, 52), runs: {}, requests: {} } } });
    });
    assert.equal(scroller().scrollTop, 100, 'a fling is not undone by a reply appended below');

    // A touch drag 30px toward older messages in the same frame as the browser's own scroll anchoring
    // (-50px for the row removed above): the browser already kept the reader's place; no second correction.
    const originalCSS = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
    Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { supports: (property: string) => property === 'overflow-anchor' } });
    try {
      await scroll(scroller(), 175);
      const rows = () => Array.from(host.querySelectorAll('[data-chat-entry]')) as HTMLElement[];
      const read = rows()[3]!.getAttribute('data-chat-entry');
      assert.equal(rows()[3]!.getBoundingClientRect().top, -25);
      const finger = (type: string, y: number) => act(async () => {
        const event = new window.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'touches', { value: [{ clientX: 50, clientY: y }] });
        scroller().dispatchEvent(event);
      });
      await finger('touchstart', 100);
      await finger('touchmove', 130);
      // Two rows above go; once the rest all fit, a day divider takes one row back: net one row (50px) above.
      const removed = [rows()[1]!.getAttribute('data-chat-entry'), rows()[2]!.getAttribute('data-chat-entry')];
      const remaining = Object.fromEntries(Object.entries(mkItems(21, 52)).filter(([key]) => !removed.includes(key)));
      await act(async () => {
        scroller().scrollTop = 175 - 30 - 50;
        useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: remaining, runs: {}, requests: {} } } });
      });
      const row = host.querySelector(`[data-chat-entry="${read}"]`)!;
      assert.equal(row.getBoundingClientRect().top, 5, 'the reader sits 30px further back, not snapped 50px forward');
      assert.equal(scroller().scrollTop, 95);

      // Same with a line-mode wheel (its pixels are known only from scrollTop's change).
      await scroll(scroller(), 175);
      const lineRead = rows()[3]!.getAttribute('data-chat-entry');
      assert.equal(rows()[3]!.getBoundingClientRect().top, -25);
      await act(async () => scroller().dispatchEvent(Object.assign(new window.Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -1, deltaMode: 1 })));
      const lineRemoved = [rows()[1]!.getAttribute('data-chat-entry'), rows()[2]!.getAttribute('data-chat-entry')];
      const lineRemaining = Object.fromEntries(Object.entries(remaining).filter(([key]) => !lineRemoved.includes(key)));
      await act(async () => {
        scroller().scrollTop = 175 - 30 - 100;
        useApp.setState({ threadData: { ...data, [childId]: { loaded: true, stale: false, items: lineRemaining, runs: {}, requests: {} } } });
      });
      assert.equal(host.querySelector(`[data-chat-entry="${lineRead}"]`)!.getBoundingClientRect().top, 5, 'a line-mode wheel is not double-corrected either');
    } finally {
      if (originalCSS) Object.defineProperty(globalThis, 'CSS', originalCSS);
      else delete (globalThis as Record<string, unknown>).CSS;
    }
  } finally {
    window.HTMLElement.prototype.getBoundingClientRect = originalRect;
  }
});

test('cold launch cached snapshot hydrating to live messages and late-loading images stays pinned unless user scrolled up', async () => {
  const id = alpha.mainThreadId;
  const cached = { loaded: true, stale: true, items: { m1: message('m1', 1) }, runs: {}, requests: {} };
  height = 500;
  await act(async () => useApp.setState({ threadData: { ...data, [id]: cached } }));
  await render();
  assert.equal(scroller().scrollTop, 200);

  // User taps while cached snapshot is painted (does not scroll up).
  await act(async () => scroller().dispatchEvent(new window.Event('touchstart', { bubbles: true })));

  // Live snapshot replaces cached copy with more messages and transitions stale: true -> false.
  height = 1400;
  const live = { loaded: true, stale: false, items: { m1: message('m1', 1), m2: message('m2', 2), m3: message('m3', 3) }, runs: {}, requests: {} };
  await act(async () => useApp.setState({ threadData: { ...data, [id]: live } }));
  assert.equal(scroller().scrollTop, 1100, 'stale-to-live hydration keeps bottom follower at latest');

  // Late-loading image expands transcript height and dispatches a non-bubbling load event.
  height = 1900;
  const img = document.createElement('img');
  host.querySelector('.chat-messages')!.append(img);
  await act(async () => img.dispatchEvent(new window.Event('load', { bubbles: false })));
  assert.equal(scroller().scrollTop, 1600, 'capture-phase image load re-pins bottom follower');
  assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null);

  // Now verify a reader who scrolled up on a cached copy is NOT yanked down when live history or images load.
  const childCached = { loaded: true, stale: true, items: { c1: message('c1', 1), c2: message('c2', 2) }, runs: {}, requests: {} };
  height = 1000;
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: childCached } }));
  await render(alpha, childId);
  await scroll(scroller(), 180);
  height = 1800;
  const childLive = { loaded: true, stale: false, items: { c1: message('c1', 1), c2: message('c2', 2), c3: message('c3', 3) }, runs: {}, requests: {} };
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: childLive } }));
  assert.equal(scroller().scrollTop, 180, 'scrolled-up reader stays in place across stale-to-live hydration');
  const childImg = document.createElement('img');
  host.querySelector('.chat-messages')!.append(childImg);
  height = 2200;
  await act(async () => childImg.dispatchEvent(new window.Event('load', { bubbles: false })));
  assert.equal(scroller().scrollTop, 180, 'late image load does not yank a scrolled-up reader');
});

test('deliberate scroll-up disengages followLatest even if scrollHeight grows in the same frame', async () => {
  await render();
  assert.equal(scroller().scrollTop, 700);
  // User starts scrolling up via wheel/touch while scrollHeight also grows before ResizeObserver.
  await act(async () => scroller().dispatchEvent(new window.Event('wheel', { bubbles: true })));
  await act(async () => scroller().dispatchEvent(new window.Event('touchstart', { bubbles: true })));
  height = 1600;
  await scroll(scroller(), 420);
  assert.equal(scroller().scrollTop, 420);
  assert.ok(host.querySelector('[aria-label="Scroll to latest"]'));
  // ResizeObserver and new messages must respect the disengaged reading position.
  height = 2000;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.equal(scroller().scrollTop, 420);
});

test('an upward gesture is not swallowed when anchoring for content growing above moves scrollTop down in the same frame', async () => {
  // Pure classification: anchoring +500 and wheel -100 net to +400, past the previous bottom but short of the new one.
  const before = { top: 700, scrollHeight: 1000, clientHeight: 300, restoring: false, followLatest: true };
  const after = { scrollTop: 1100, scrollHeight: 1500, clientHeight: 300 };
  assert.equal(isLayoutInducedScroll(before, after), true, 'without a gesture this is content growth');
  assert.equal(isLayoutInducedScroll({ ...before, upwardIntent: true }, after), false, 'an upward gesture means the reader left');
  assert.equal(isLayoutInducedScroll({ ...before, upwardIntent: true }, { ...after, scrollTop: 1200 }), true, 'still at the new bottom: not left');

  const wheel = (deltaY) => act(async () => scroller().dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY })));
  const resize = () => act(async () => { for (const observer of observers) observer.callback([]); });
  const jump = () => host.querySelector('[aria-label="Scroll to latest"]');

  // Wheel up while 500px arrive above the reader: the scroll event reports 700 + 500 - 100.
  await render();
  assert.equal(scroller().scrollTop, 700);
  await wheel(-100);
  height = 1500;
  await scroll(scroller(), 1100);
  assert.equal(scroller().scrollTop, 1100, 'the wheel is not undone by snapping to the new bottom at 1200');
  assert.ok(jump(), 'the reader left the latest message');
  height = 1800;
  await resize();
  assert.equal(scroller().scrollTop, 1100, 'later growth leaves the reader where they went');
  await act(async () => root.unmount()); root = createRoot(host); height = 1000;

  // Anchoring cancels the wheel exactly (no scroll event); ResizeObserver must still not snap.
  alpha = { ...alpha, mainThreadId: `${alpha.mainThreadId}-net-zero` };
  data[alpha.mainThreadId] = projection(`net-zero-${counter}`);
  useApp.setState({ bots: { alpha, beta }, threadData: { ...data } });
  await render();
  assert.equal(scroller().scrollTop, 700);
  await wheel(-500);
  height = 1500;
  await resize();
  assert.equal(scroller().scrollTop, 700, 'a wheel cancelled out by anchoring still leaves the latest message');
  assert.ok(jump());
  await act(async () => root.unmount()); root = createRoot(host); height = 1000;

  // A touch drag (finger moving down the screen) is an upward gesture too.
  alpha = { ...alpha, mainThreadId: `${alpha.mainThreadId}-touch` };
  data[alpha.mainThreadId] = projection(`touch-${counter}`);
  useApp.setState({ bots: { alpha, beta }, threadData: { ...data } });
  await render();
  const touch = (type, y, x = 50) => act(async () => {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: [{ clientX: x, clientY: y }] });
    scroller().dispatchEvent(event);
  });
  await touch('touchstart', 100);
  await touch('touchmove', 140);
  height = 1500;
  await scroll(scroller(), 1160);
  assert.equal(scroller().scrollTop, 1160, 'the drag is not undone');
  assert.ok(jump());
  await act(async () => root.unmount()); root = createRoot(host); height = 1000;

  // Not upward gestures: a sideways swipe on a table drifting a few px down, a pinch, a wheel that a
  // nested scroller still at its top keeps (overscroll-behavior: contain), and one it can still take.
  const notLeaving = [
    ['sideways swipe', async () => { await touch('touchstart', 100); await touch('touchmove', 104, 110); await touch('touchmove', 104, 170); }],
    ['contained nested scroller at its top', async () => {
      const inner = innerScroller(host.querySelector('[data-chat-entry]'), 0, 'contain');
      await act(async () => inner.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 })));
      inner.remove();
    }],
    ['Shift+wheel over a table (sideways; Chromium on Windows reports deltaY)', async () => {
      await act(async () => host.querySelector('.md-table-scroll').dispatchEvent(Object.assign(new window.Event('wheel', { bubbles: true, cancelable: true }), { shiftKey: true, deltaX: 0, deltaY: -100, deltaMode: 0 })));
    }],
    ['sideways trackpad swipe over a table', async () => {
      await act(async () => host.querySelector('.md-table-scroll').dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: 80, deltaY: -5 })));
    }],
    ['nested scroller that can still scroll up', async () => {
      const inner = innerScroller(host.querySelector('[data-chat-entry]'), 40);
      await act(async () => inner.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 })));
      inner.remove();
    }],
  ] as const;
  for (const [name, gesture] of notLeaving) {
    alpha = { ...alpha, mainThreadId: `${alpha.mainThreadId}-x` };
    data[alpha.mainThreadId] = projection(`x-${counter}-${name.length}`);
    useApp.setState({ bots: { alpha, beta }, threadData: { ...data } });
    await render();
    assert.equal(scroller().scrollTop, 700);
    await gesture();
    height = 1500;
    await scroll(scroller(), 700);
    assert.equal(scroller().scrollTop, 1200, `${name}: growth below still re-pins the follower`);
    assert.equal(jump(), null, name);
    await act(async () => root.unmount()); root = createRoot(host); height = 1000;
  }
  // A two-finger pinch moving down is not a scroll either.
  alpha = { ...alpha, mainThreadId: `${alpha.mainThreadId}-pinch` };
  data[alpha.mainThreadId] = projection(`pinch-${counter}`);
  useApp.setState({ bots: { alpha, beta }, threadData: { ...data } });
  await render();
  const pinch = (type, y) => act(async () => {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: [{ clientX: 50, clientY: y }, { clientX: 150, clientY: y + 80 }] });
    scroller().dispatchEvent(event);
  });
  await pinch('touchstart', 100);
  await pinch('touchmove', 160);
  height = 1500;
  await scroll(scroller(), 700);
  assert.equal(scroller().scrollTop, 1200, 'a pinch does not leave the latest message');
  await act(async () => root.unmount()); root = createRoot(host); height = 1000;

  // Controls: a downward wheel, or an upward one that has gone stale, still re-pins on growth.
  alpha = { ...alpha, mainThreadId: `${alpha.mainThreadId}-controls` };
  data[alpha.mainThreadId] = projection(`controls-${counter}`);
  useApp.setState({ bots: { alpha, beta }, threadData: { ...data } });
  await render();
  await wheel(100);
  height = 1500;
  await scroll(scroller(), 700);
  assert.equal(scroller().scrollTop, 1200, 'a downward wheel does not leave the latest message');
  assert.equal(jump(), null);
  await wheel(-100);
  await new Promise((resolve) => setTimeout(resolve, 400));
  height = 1800;
  await scroll(scroller(), 1200);
  assert.equal(scroller().scrollTop, 1500, 'an old upward wheel that never moved the transcript does not count');
  assert.equal(jump(), null);
});

test('a follower stays at the latest reply when a live snapshot replaces a row above and native anchoring moves scrollTop up', async () => {
  const id = alpha.mainThreadId;
  const snapshot = (from, to) => Object.fromEntries(Array.from({ length: to - from }, (_, index) => {
    const value = { ...message(`live-${from + index}`, from + index), text: `Live ${from + index}` };
    return [value.id, value];
  }));
  // Opened from cache: a stale bounded snapshot, followed at the latest reply.
  await act(async () => useApp.setState({ threadData: { ...data, [id]: { loaded: true, stale: true, items: snapshot(0, 10), runs: {}, requests: {} } } }));
  await render();
  assert.equal(scroller().scrollTop, 700);
  // The live snapshot drops the oldest row (100px) and adds a taller reply: the transcript grows by 50px
  // and the browser's scroll anchoring moves scrollTop up by the removed 100px, before any scroll event.
  await act(async () => {
    height = 1050;
    scroller().scrollTop = 600;
    useApp.setState({ threadData: { ...data, [id]: { loaded: true, stale: false, items: snapshot(1, 11), runs: {}, requests: {} } } });
  });
  assert.equal(scroller().scrollTop, 750, 'hydrating from cache re-pins to the latest reply');
  assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null);
  // The same when a capped live window shifts forward as the next reply arrives.
  await act(async () => {
    height = 1100;
    scroller().scrollTop = 650;
    useApp.setState({ threadData: { ...data, [id]: { loaded: true, stale: false, items: snapshot(2, 12), runs: {}, requests: {} } } });
  });
  assert.equal(scroller().scrollTop, 800, 'a live window shifting forward keeps following');
  assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null);
  const finger = (type, y) => act(async () => {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: [{ clientX: 50, clientY: y }] });
    scroller().dispatchEvent(event);
  });
  // A swipe toward newer replies (finger moving up) cannot move a follower past the bottom: still following.
  await finger('touchstart', 200);
  await finger('touchmove', 160);
  await act(async () => {
    height = 1150;
    scroller().scrollTop = 750;
    useApp.setState({ threadData: { ...data, [id]: { loaded: true, stale: false, items: snapshot(3, 13), runs: {}, requests: {} } } });
  });
  assert.equal(scroller().scrollTop, 850, 'a swipe toward newer replies does not detach the follower');
  assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null);
  // A reader swiping toward older messages (finger moving down) in that frame still leaves the latest reply.
  await finger('touchstart', 100);
  await finger('touchmove', 140);
  await act(async () => {
    height = 1200;
    scroller().scrollTop = 600;
    useApp.setState({ threadData: { ...data, [id]: { loaded: true, stale: false, items: snapshot(4, 14), runs: {}, requests: {} } } });
  });
  assert.equal(scroller().scrollTop, 600, 'a fresh upward swipe is still respected');
  assert.ok(host.querySelector('[aria-label="Scroll to latest"]'));
});

for (const variant of ['alone', 'after a streamed reply below', 'after earlier messages arrive above', 'inside the message being read', 'finishing while the chat is hidden'] as const) test(`an image loading above a scrolled-up reader while returning from the background keeps their message in view (${variant})`, async () => {
  const item = (index: number) => ({ ...message(`pic-${index}`, index), text: `Pic ${index}` });
  const items = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`pic-${index}`, item(index)]));
  const id = alpha.mainThreadId;
  let grown = 0; // Extra height of an image above the reader: in the second row, or inside the row being read.
  let early = 0; // Extra height of the first row (a later live snapshot re-rendering it).
  const insideRead = variant === 'inside the message being read' || variant === 'finishing while the chat is hidden';
  const firstMoved = insideRead ? 7 : 2;
  const originalRect = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('chat-scroller')) return { top: 0, bottom: viewportHeight, left: 0, right: 390, width: 390, height: viewportHeight, x: 0, y: 0, toJSON() {} } as DOMRect;
    if (this.hasAttribute('data-chat-entry')) {
      const index = Array.from(host.querySelectorAll('[data-chat-entry]')).indexOf(this);
      const top = index * 50 + (index >= 1 ? early : 0) + (index >= firstMoved ? grown : 0) - scroller().scrollTop;
      const rowHeight = 50 + (index === firstMoved - 1 && insideRead ? grown : 0);
      return { top, bottom: top + rowHeight, left: 0, right: 390, width: 390, height: rowHeight, x: 0, y: top, toJSON() {} } as DOMRect;
    }
    return originalRect.call(this);
  };
  let visibility: DocumentVisibilityState = 'visible';
  const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  try {
    height = 1500;
    await act(async () => useApp.setState({ threadData: { ...data, [id]: { loaded: true, items, runs: {}, requests: {} } } }));
    await render();
    await scroll(scroller(), 310);
    const reading = () => (Array.from(host.querySelectorAll('[data-chat-entry]')) as HTMLElement[]).find((node) => node.getBoundingClientRect().bottom >= 0)!;
    const read = reading().getAttribute('data-chat-entry');
    const offset = reading().getBoundingClientRect().top;
    visibility = 'hidden';
    await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
    if (variant === 'finishing while the chat is hidden') {
      // The image finishes while the app is in the background; the browser's anchoring follows it.
      grown = 200;
      height += 200;
      scroller().scrollTop = 510;
      await act(async () => { for (const observer of observers) observer.callback([]); });
    }
    visibility = 'visible';
    await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
    let expected = 510;
    if (variant === 'finishing while the chat is hidden') {
      assert.equal(scroller().scrollTop, 510, 'back from the background at the paragraph, not the old pixel offset');
      assert.equal(host.querySelector(`[data-chat-entry="${read}"]`)!.getBoundingClientRect().top, offset - 200);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
      assert.equal(scroller().scrollTop, 510);
      // Well after resume, a live snapshot makes the first row 50px taller; native anchoring follows it.
      await act(async () => {
        early = 50;
        height += 50;
        scroller().scrollTop = 560;
        useApp.setState({ threadData: { ...data, [id]: { loaded: true, items: { ...items, 'pic-0': { ...items['pic-0'], text: 'Pic 0, edited' } }, runs: {}, requests: {} } } });
      });
      assert.equal(scroller().scrollTop, 560, 'a later update does not pull the reader back by the image height');
      return;
    }
    assert.equal(scroller().scrollTop, 310);
    if (variant === 'after a streamed reply below') {
      await act(async () => useApp.setState({ threadData: { ...data, [id]: { loaded: true, items: { ...items, 'pic-29': { ...items['pic-29'], text: 'Pic 29, streaming…' } }, runs: {}, requests: {} } } }));
      assert.equal(scroller().scrollTop, 310);
    } else if (variant === 'after earlier messages arrive above') {
      // One more earlier row mounts above (50px): the transcript moves the reader down by it, once.
      await act(async () => {
        height = 1550;
        useApp.setState({ threadData: { ...data, [id]: { loaded: true, items: { 'pic--1': item(-1), ...items }, runs: {}, requests: {} } } });
      });
      assert.equal(scroller().scrollTop, 360);
      expected = 560;
    }
    // During the settle window an image above loads (+200px); native anchoring keeps the reader's message in view.
    grown = 200;
    height += 200;
    scroller().scrollTop = expected;
    await act(async () => host.querySelector('[data-chat-entry]')!.dispatchEvent(new window.Event('load', { bubbles: false })));
    await act(async () => scroller().dispatchEvent(new window.Event('scroll')));
    assert.equal(scroller().scrollTop, expected, 'the saved offset follows the message, not the old pixel offset');
    // Growth inside the row being read moves its top edge up by the image; the paragraph stays put.
    const inside = insideRead ? grown : 0;
    assert.equal(host.querySelector(`[data-chat-entry="${read}"]`)!.getBoundingClientRect().top, offset - inside);
    // And after the settle window it is still where the reader left it.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    assert.equal(scroller().scrollTop, expected);
  } finally {
    window.HTMLElement.prototype.getBoundingClientRect = originalRect;
    if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility);
    else delete (document as unknown as Record<string, unknown>).visibilityState;
  }
});

test('an image loading above a reader without native scroll anchoring is not re-applied by a later reply', async () => {
  const items = Object.fromEntries(Array.from({ length: 30 }, (_, index) => {
    const value = { ...message(`img-${index}`, index), text: `Img ${index}` };
    return [value.id, value];
  }));
  const id = alpha.mainThreadId;
  let grown = 0;
  const originalRect = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('chat-scroller')) return { top: 0, bottom: viewportHeight, left: 0, right: 390, width: 390, height: viewportHeight, x: 0, y: 0, toJSON() {} } as DOMRect;
    if (this.hasAttribute('data-chat-entry')) {
      const index = Array.from(host.querySelectorAll('[data-chat-entry]')).indexOf(this);
      const top = index * 50 + (index >= 2 ? grown : 0) - scroller().scrollTop;
      return { top, bottom: top + 50, left: 0, right: 390, width: 390, height: 50, x: 0, y: top, toJSON() {} } as DOMRect;
    }
    return originalRect.call(this);
  };
  try {
    height = 1500;
    await act(async () => useApp.setState({ threadData: { ...data, [id]: { loaded: true, items, runs: {}, requests: {} } } }));
    await render();
    await scroll(scroller(), 410);
    // An image above the viewport finishes (+220px); with no native anchoring (Safari 26) the reader stays at 410.
    grown = 220;
    height = 1720;
    await act(async () => { for (const observer of observers) observer.callback([]); });
    assert.equal(scroller().scrollTop, 410);
    // Later, the last reply updates below the reader.
    await act(async () => useApp.setState({ threadData: { ...data, [id]: { loaded: true, items: { ...items, 'img-29': { ...items['img-29'], text: 'Img 29, updated' } }, runs: {}, requests: {} } } }));
    assert.equal(scroller().scrollTop, 410, 'the earlier image is not corrected for again');
  } finally {
    window.HTMLElement.prototype.getBoundingClientRect = originalRect;
  }
});

test('a streamed reply while the keyboard closes keeps a near-latest reader the same distance from the bottom', async () => {
  const items = Object.fromEntries(Array.from({ length: 30 }, (_, index) => {
    const value = { ...message(`row-${index}`, index), text: `Row ${index}` };
    return [value.id, value];
  }));
  const id = alpha.mainThreadId;
  const originalRect = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('chat-scroller')) return { top: 0, bottom: viewportHeight, left: 0, right: 390, width: 390, height: viewportHeight, x: 0, y: 0, toJSON() {} } as DOMRect;
    if (this.hasAttribute('data-chat-entry')) {
      const index = Array.from(host.querySelectorAll('[data-chat-entry]')).indexOf(this);
      const top = index * 50 - scroller().scrollTop;
      return { top, bottom: top + 50, left: 0, right: 390, width: 390, height: 50, x: 0, y: top, toJSON() {} } as DOMRect;
    }
    return originalRect.call(this);
  };
  try {
    await act(async () => useApp.setState({ threadData: { ...data, [id]: { loaded: true, items, runs: {}, requests: {} } } }));
    await render();
    assert.equal(scroller().scrollTop, 700);
    // Reading 40px above the latest message, keyboard open.
    await scroll(scroller(), 660);
    assert.ok(host.querySelector('[aria-label="Scroll to latest"]'));
    // The keyboard closes (taller viewport clamps scrollTop to 600) as a streamed reply updates the last row.
    viewportHeight = 400;
    scroller().scrollTop = 600;
    await act(async () => useApp.setState({ threadData: { ...data, [id]: { loaded: true, items: { ...items, 'row-29': { ...items['row-29'], text: 'Row 29, streaming…' } }, runs: {}, requests: {} } } }));
    assert.equal(scroller().scrollTop, 560, 'still 40px from the bottom, not the clamp saved as reader movement');
  } finally {
    window.HTMLElement.prototype.getBoundingClientRect = originalRect;
  }
});

test('gestures a nested scroller takes keep resume protection and an in-flight jump to latest', async () => {
  let visibility: DocumentVisibilityState = 'visible';
  const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  const touch = (target, type, y) => act(async () => {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: [{ clientX: 50, clientY: y }] });
    target.dispatchEvent(event);
  });
  try {
    await render();
    assert.equal(scroller().scrollTop, 700);
    // Back from the background: a drag inside a contained log (at its top) right away stays in the log...
    visibility = 'hidden';
    await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
    visibility = 'visible';
    await act(async () => document.dispatchEvent(new window.Event('visibilitychange')));
    const log = innerScroller(host.querySelector('[data-chat-entry]'), 0, 'contain');
    await touch(log, 'touchstart', 100);
    await touch(log, 'touchmove', 140);
    // ...so a resume scroll reset that follows is still repaired.
    await scroll(scroller(), 320);
    assert.equal(scroller().scrollTop, 700, 'resume drift is repaired after a drag the log kept');
    assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null);
    log.remove();
    // A sideways trackpad swipe over a table (a little vertical drift) right after resume keeps protection too.
    await act(async () => host.querySelector('.md-table-scroll').dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: 80, deltaY: -5 })));
    await scroll(scroller(), 320);
    assert.equal(scroller().scrollTop, 700, 'resume drift is repaired after a sideways table swipe');
  } finally {
    if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility);
    else delete (document as unknown as Record<string, unknown>).visibilityState;
  }

  // A wheel a nested scroller takes does not interrupt a smooth jump to latest (after the resume settle window).
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
  await scroll(scroller(), 150);
  const targets: Array<{ top?: number; behavior?: ScrollBehavior }> = [];
  const el = scroller()!;
  el.scrollTo = ((options: ScrollToOptions) => { targets.push({ top: options.top, behavior: options.behavior }); }) as typeof el.scrollTo;
  await act(async () => (host.querySelector('[aria-label="Scroll to latest"]') as HTMLElement).click());
  await scroll(el, 400);
  const inner = innerScroller(host.querySelector('[data-chat-entry]'), 40);
  await act(async () => inner.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 })));
  inner.remove();
  assert.deepEqual(targets.at(-1), { top: 1000, behavior: 'smooth' }, 'the jump keeps animating');
  assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null, 'and still follows latest');
  // A touch inside a contained log, and a drag the log keeps while the jump moves on, leave it running.
  const log = innerScroller(host.querySelector('[data-chat-entry]'), 0, 'contain');
  await touch(log, 'touchstart', 100);
  assert.deepEqual(targets.at(-1), { top: 1000, behavior: 'smooth' }, 'touching the log does not stop the jump');
  await touch(log, 'touchmove', 102);
  assert.deepEqual(targets.at(-1), { top: 1000, behavior: 'smooth' }, 'finger jitter in the log does not stop the jump');
  el.scrollTop = 500;
  await touch(log, 'touchmove', 160);
  assert.deepEqual(targets.at(-1), { top: 1000, behavior: 'smooth' }, 'a drag the log keeps does not stop the jump');
  log.remove();
  await scroll(el, 700);
  await act(async () => el.dispatchEvent(new window.Event('scrollend')));
  assert.equal(el.scrollTop, 700);
  assert.equal(host.querySelector('[aria-label="Scroll to latest"]'), null);

  // Once the reader's touch has moved the transcript (against a jump), the pan is the transcript's even
  // if the finger then heads where a nested scroller could go.
  await scroll(el, 150);
  await act(async () => (host.querySelector('[aria-label="Scroll to latest"]') as HTMLElement).click());
  await scroll(el, 500);
  const trace = innerScroller(host.querySelector('[data-chat-entry]'), 0);
  await touch(trace, 'touchstart', 100);
  el.scrollTop = 480;
  await touch(trace, 'touchmove', 80);
  trace.remove();
  assert.deepEqual(targets.at(-1), { top: 480, behavior: 'auto' }, 'the reader\'s drag stops the jump');
  assert.ok(host.querySelector('[aria-label="Scroll to latest"]'));
});

test('jump-to-latest button handles smooth scroll progress, mid-jump growth, and user interruption', async () => {
  await render();
  await scroll(scroller(), 150);
  const jumpButton = () => host.querySelector('[aria-label="Scroll to latest"]');
  assert.ok(jumpButton());

  const targets: Array<{ top?: number; behavior?: ScrollBehavior }> = [];
  const el = scroller()!;
  el.scrollTo = ((options: ScrollToOptions) => { targets.push({ top: options.top, behavior: options.behavior }); }) as typeof el.scrollTo;

  await act(async () => jumpButton()!.click());
  assert.equal(jumpButton(), null, 'jump button hides immediately and engages followLatest');
  assert.deepEqual(targets.at(-1), { top: 1000, behavior: 'smooth' });

  // Intermediate downward frames during smooth scroll keep followLatest engaged.
  await scroll(el, 450);
  assert.equal(jumpButton(), null);
  // Content grows mid-jump: smooth target updates to the new bottom.
  height = 1400;
  await scroll(el, 700);
  assert.equal(targets.at(-1)?.top, 1400);
  assert.equal(jumpButton(), null);
  // Smooth scroll stops slightly short and fires scrollend: snaps cleanly to the true bottom.
  el.scrollTop = 1094;
  await act(async () => el.dispatchEvent(new window.Event('scrollend')));
  assert.equal(el.scrollTop, 1100);
  assert.equal(jumpButton(), null);

  // Interrupting a subsequent smooth jump with touchstart cancels native animation and hands control back immediately.
  await scroll(el, 200);
  assert.ok(jumpButton());
  await act(async () => jumpButton()!.click());
  await scroll(el, 400);
  await act(async () => el.dispatchEvent(new window.Event('touchstart', { bubbles: true })));
  assert.deepEqual(targets.at(-1), { top: 400, behavior: 'auto' }, 'interruption stops the native smooth scroll animation at the current offset');
  assert.ok(jumpButton(), 'touching mid-jump cancels smooth jump and restores jump button');
  height = 1800;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.equal(el.scrollTop, 400, 'subsequent layout growth respects the interrupted position');

  // Stale-to-live hydration during an in-flight smooth jump preserves the jump fallback when scrollend is absent.
  const id = alpha.mainThreadId;
  await act(async () => useApp.setState({ threadData: { ...data, [id]: { ...data[id], stale: true } } }));
  await scroll(el, 300);
  assert.ok(jumpButton());
  await act(async () => jumpButton()!.click());
  await scroll(el, 500);
  height = 2000;
  await act(async () => useApp.setState({ threadData: { ...data, [id]: { ...data[id], stale: false } } }));
  // Wait past JUMP_SETTLE_MS (600ms) with no scrollend dispatched: fallback completes the jump cleanly.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
  assert.equal(el.scrollTop, 1700, 'jump fallback completes smoothly even after stale-to-live hydration without scrollend');
  assert.equal(jumpButton(), null);

  // Search reveal and thread switching also stop any active native smooth-scroll animation.
  await scroll(el, 200);
  await act(async () => jumpButton()!.click());
  await scroll(el, 400);
  await act(async () => el.dispatchEvent(new window.Event('chat-search-reveal')));
  assert.deepEqual(targets.at(-1), { top: 400, behavior: 'auto' }, 'search reveal stops active native smooth scroll');

  await render(beta);
  await scroll(el, 400);
  await render(alpha);
  await scroll(el, 200);
  await act(async () => jumpButton()!.click());
  await scroll(el, 400);
  await render(beta);
  assert.deepEqual(targets.at(-1), { top: 400, behavior: 'auto' }, 'switching threads on a reused scroller stops active native smooth scroll');

  // Even during the final 2px before scrollend, search reveal or switching to an unloaded thread stops native smooth scroll.
  await render(alpha);
  height = 1000;
  viewportHeight = 300;
  await scroll(el, 200);
  await act(async () => jumpButton()!.click());
  await scroll(el, 699); // Within BOTTOM_TOLERANCE of 700, before scrollend fires.
  await act(async () => el.dispatchEvent(new window.Event('chat-search-reveal')));
  assert.deepEqual(targets.at(-1), { top: 699, behavior: 'auto' }, 'search reveal stops native smooth scroll even in the final 2px');

  await scroll(el, 200);
  await act(async () => jumpButton()!.click());
  await scroll(el, 699);
  await act(async () => useApp.setState({ threadData: { ...data, [beta.mainThreadId]: { loaded: false, items: {}, runs: {}, requests: {} } } }));
  await render(beta);
  assert.deepEqual(targets.at(-1), { top: 699, behavior: 'auto' }, 'switching to an unloaded thread stops native smooth scroll even in the final 2px');
});
