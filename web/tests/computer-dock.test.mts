import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow } from './support.mts';

// The docked Computer: room checks, follow and pin, the control round trip with focus kept in
// chat, collapse without closing the tab, the phone return path, and the stream's own messages.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'https://dock.test/' }));
for (const key of ['window', 'document', 'navigator', 'location', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof IntersectionObserver;
const resizes = new Map<Element, () => void>();
globalThis.ResizeObserver = class {
  readonly callback: () => void;
  constructor(callback: () => void) { this.callback = callback; }
  observe(element: Element) { resizes.set(element, this.callback); }
  disconnect() { for (const [el, callback] of resizes) if (callback === this.callback) resizes.delete(el); }
} as unknown as typeof ResizeObserver;
let narrow = false;
const dprListeners = new Set<() => void>();
globalThis.matchMedia = ((query: string) => ({
  get matches() { return narrow; },
  addEventListener(_type: string, listener: () => void) { if (query.includes('resolution:')) dprListeners.add(listener); },
  removeEventListener(_type: string, listener: () => void) { dprListeners.delete(listener); },
})) as unknown as typeof matchMedia;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const sockets = [];
class Socket {
  static OPEN = 1; static CLOSED = 3; readyState = 1; messages = [];
  url: string;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;
  constructor(url: string) { this.url = url; sockets.push(this); }
  send(value) { this.messages.push(JSON.parse(value)); }
  close() { if (this.readyState === 3) return; this.readyState = 3; queueMicrotask(() => this.onclose?.({ code: 1000 })); }
  receive(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
}
globalThis.WebSocket = Socket as unknown as typeof WebSocket;
const directory = await mkdtemp(join(tmpdir(), 'bot-computer-dock-'));
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' }, ssr: { noExternal: true },
  plugins: [{ name: 'computer-dock-test', resolveId: id => id.endsWith('virtual:computer-dock') ? '\0computer-dock' : undefined,
    load: id => id === '\0computer-dock' ? `
export { createElement, Fragment, act } from 'react'; export { createRoot } from 'react-dom/client';
export * from ${JSON.stringify(src + 'lib/computerDock.ts')};
export { ComputerOverlay } from ${JSON.stringify(src + 'components/ComputerOverlay.tsx')};
export { ComputerDock, ComputerReturnButton } from ${JSON.stringify(src + 'components/ComputerDock.tsx')};
export { ComputerScreen } from ${JSON.stringify(src + 'components/Computer.tsx')};
export { useApp } from ${JSON.stringify(src + 'store.ts')};
export { t3 } from ${JSON.stringify(src + 'lib/t3.ts')};` : undefined }],
  build: { ssr: 'virtual:computer-dock', write: false, rollupOptions: { output: { entryFileNames: 'entry.mjs', chunkFileNames: '[name]-[hash].mjs' } } } });
for (const output of bundle.output) { const path = join(directory, output.fileName); await mkdir(dirname(path), { recursive: true }); await writeFile(path, output.type === 'chunk' ? output.code : output.source); }
const api = await import(pathToFileURL(join(directory, 'entry.mjs')).href);
const { createElement: h, act, createRoot, useApp, useComputerDock, t3, ComputerOverlay, ComputerDock, ComputerReturnButton, ComputerScreen } = api;
const flush = () => new Promise(resolve => setImmediate(resolve));
const settle = fn => act(async () => { await fn(); for (let i = 0; i < 4; i++) await flush(); });
const deferred = () => { let resolve: (value?: unknown) => void, reject: (reason?: unknown) => void; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };
const tab = (tabId, extra = {}) => ({ threadId: 'thread', tabId, runtime: 'server', profileId: 'default', navStatus: { _tag: 'Success', title: `Page ${tabId}`, url: `https://${tabId}.test/` }, ...extra });
const event = (type, revision, snapshot) => ({ type, threadId: 'thread', tabId: snapshot.tabId, revision, serverEpoch: 'server-a', createdAt: '2026-01-01T00:00:00Z', snapshot });
const bot = { slug: 'lab', name: 'Lab Bot', shape: 'circle', color: 'blue', mainThreadId: 'thread' };
const tabParam = socket => new URL(socket.url).searchParams.get('tabId');
const interactiveParam = socket => new URL(socket.url).searchParams.get('interactive');

let root, host, calls, stream, restore: () => void;
function mockT3(initial = [tab('a')]) {
  calls = []; const subscriptions = [];
  const originalCall = t3.call, originalStream = t3.stream;
  t3.call = async (tag, payload) => { calls.push({ tag, payload }); return { sessions: initial, revision: 1, serverEpoch: 'server-a' }; };
  t3.stream = (tag, payload, receive) => { const done = deferred(); const sub = { tag, receive, done: done.promise, cancel() {} }; subscriptions.push(sub); return sub; };
  stream = value => subscriptions.at(-1).receive(value);
  restore = () => { t3.call = originalCall; t3.stream = originalStream; };
}
/** The app's wide layout: a chat with a composer, then the dock, inside `.app-main`. */
function Shell({ width }: { width: number }) {
  const dialog = useApp(s => s.dialog);
  return h('div', null,
    h('main', { className: 'app-main', ref: element => { if (element) element.getBoundingClientRect = () => ({ width, height: 800, left: 0, top: 0, right: width, bottom: 800, x: 0, y: 0 }); } },
      h('section', null, h('textarea', { 'aria-label': 'Message' }), h(ComputerReturnButton, { bot })),
      h(ComputerDock, { bot, threadId: 'thread' })),
    dialog?.kind === 'computer' && h(ComputerOverlay, { slug: dialog.slug }));
}
const button = text => [...host.querySelectorAll('button')].find(element => element.textContent === text || element.getAttribute('aria-label') === text);
const composer = () => host.querySelector('[aria-label="Message"]');
async function openShell(width = 1280) {
  await settle(() => root.render(h(Shell, { width })));
  composer().focus();
  composer().value = 'Half-written draft';
  await settle(() => useApp.setState({ dialog: { kind: 'computer', slug: 'lab' } }));
}

beforeEach(() => {
  sockets.length = 0; narrow = false; localStorage.clear();
  useComputerDock.setState({ slug: null, collapsed: false, expanded: false, width: 480, zoom: 'fit', tabs: {}, opened: {} });
  useApp.setState({ bots: { lab: bot }, selected: 'lab', selectedThreadId: null, threads: {}, page: null, detailsOpen: false, dialog: null, settings: null });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await settle(() => root.unmount()); restore?.(); restore = undefined; document.body.replaceChildren(); });
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });

test('follow, pin, sizes and frame caps are plain decisions', () => {
  const a = api.followTab([tab('a')].map(value => ({ ...value, status: 'Success', url: 'https://a.test/' })), null, null);
  assert.equal(a.tabId, 'a');
  const tabs = (b = 'https://b.test/', title = 'B') => [{ tabId: 'a', status: 'Success', url: 'https://a.test/', title: 'A' }, { tabId: 'b', status: 'Success', url: b, title }];
  const opened = api.followTab(tabs(), a.signatures, 'a');
  assert.equal(opened.tabId, 'b', 'a tab the Bot opens is followed');
  assert.equal(api.followTab(tabs('https://b.test/', 'Renamed'), opened.signatures, 'a').tabId, 'a', 'a title update alone does not move the view');
  assert.equal(api.followTab([tabs()[0], { ...tabs()[0], tabId: 'b', status: 'Loading' }], opened.signatures, 'b').tabId, 'b');
  const navigated = api.followTab([{ ...tabs()[0], url: 'https://a.test/next' }, tabs()[1]], opened.signatures, 'b');
  assert.equal(navigated.tabId, 'a', 'navigating an earlier tab moves the view to it');
  assert.equal(api.followTab([], navigated.signatures, 'a').tabId, null);
  assert.equal(api.dockWidth('9999'), 1200); assert.equal(api.dockWidth(10), 360); assert.equal(api.dockWidth('junk'), 480);
  assert.equal(api.canDock(739), false); assert.equal(api.canDock(740), true);
  assert.equal(api.dockMaxWidth(1000), 620); assert.equal(api.dockMaxWidth(500), 360);
  assert.deepEqual(api.frameCapFor({ width: 500, height: 300 }, { width: 1280, height: 800 }, 'fit', 2), { maxWidth: 1000, maxHeight: 600 });
  assert.deepEqual(api.frameCapFor({ width: 500, height: 300 }, { width: 1280, height: 800 }, 'actual', 2), { maxWidth: 2560, maxHeight: 1600 });
  assert.deepEqual(api.frameCapFor({ width: 2560, height: 1440 }, { width: 1280, height: 800 }, 'fit', 2), { maxWidth: 5120, maxHeight: 2880 });
  assert.deepEqual(api.frameCapFor({ width: 4000, height: 3000 }, { width: 1280, height: 800 }, 'fit', 9), { maxWidth: 7680, maxHeight: 4320 });
});

test('opening docks beside chat, keeps the draft and focus in the composer, and only watches', async () => {
  mockT3();
  await openShell();
  assert.equal(useApp.getState().dialog, null, 'no full-screen dialog when the chat has room');
  assert.equal(useComputerDock.getState().slug, 'lab');
  assert.equal(host.querySelector('[role="dialog"]'), null);
  assert.ok(host.querySelector('[role="region"][aria-label="Lab Bot’s computer"]'));
  assert.equal(document.activeElement, composer()); assert.equal(composer().value, 'Half-written draft');
  const watcher = sockets.at(-1);
  assert.equal(interactiveParam(watcher), 'false'); assert.equal(tabParam(watcher), 'a'); assert.deepEqual(watcher.messages, []);
  assert.equal(button('Return to Lab Bot’s computer'), undefined, 'no return icon while the panel is beside the chat');
  // Keys typed in chat never reach the page.
  await settle(() => composer().dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'a', code: 'KeyA' })));
  assert.deepEqual(watcher.messages, []);
  assert.deepEqual(calls.map(call => call.tag), ['preview.list']);
});

test('a narrow main area keeps the full-screen viewer', async () => {
  mockT3();
  await openShell(700);
  assert.deepEqual(useApp.getState().dialog, { kind: 'computer', slug: 'lab' });
  assert.equal(useComputerDock.getState().slug, null);
  assert.ok(host.querySelector('[role="dialog"][aria-modal="true"]'));
});

test('a full-screen viewer keeps a single feed and the same control button when the window widens', async () => {
  mockT3();
  api.dockComputer(bot.slug);
  await openShell(700);
  assert.deepEqual(calls.map(call => call.tag), ['preview.list'], 'no speculative dock request at rail width');
  await settle(() => root.render(h(Shell, { width: 1280 })));
  await settle(() => resizes.get(host.querySelector('.app-main'))?.());
  assert.equal(host.querySelectorAll('.computer-view').length, 1);
  assert.equal(sockets.filter(socket => socket.readyState === 1).length, 1);
  assert.ok(host.querySelector('[role="dialog"]'));
  const take = button('Take control');
  take.focus();
  await settle(() => take.click());
  await settle(() => sockets.at(-1).receive({ type: 'control', controller: 'you', canOperate: true }));
  assert.equal(document.activeElement === button('Hand back'), true);
  await settle(() => button('Hand back').click());
  assert.equal(document.activeElement === take, true);
  await settle(() => button('Back to conversation').click());
  assert.ok(host.querySelector('.computer-dock .computer-view'));
  assert.equal(sockets.filter(socket => socket.readyState === 1).length, 1);
  assert.equal(composer().value, 'Half-written draft');
});

test('opening the same dock again keeps its tab, control and live connections', async () => {
  mockT3();
  await openShell();
  await settle(() => button('Take control').click());
  const socket = sockets.at(-1);
  await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
  const address = host.querySelector('[aria-label="Browser address"]');
  assert.ok(address);
  const opened = sockets.length;
  await settle(() => useApp.setState({ dialog: { kind: 'computer', slug: bot.slug } }));
  assert.equal(useApp.getState().dialog, null);
  assert.equal(sockets.length, opened);
  assert.equal(socket.readyState, 1);
  assert.deepEqual(calls.map(call => call.tag), ['preview.list']);
  assert.ok(host.querySelector('[data-controlling]'));
  assert.equal(host.querySelector('[aria-label="Browser address"]') === address, true);
});

test('losing control returns focus from a removed field without reclaiming control or stealing chat focus', async () => {
  mockT3();
  await openShell();
  await settle(() => button('Take control').click());
  const socket = sockets.at(-1);
  const transfer = (controller: string) => settle(() => socket.receive({ type: 'control', controller, canOperate: true }));
  await transfer('you');
  const buttonBefore = button('Hand back');
  host.querySelector('[aria-label="Browser address"]').focus();
  await transfer('another-viewer');
  assert.equal(host.querySelector('[aria-label="Browser address"]'), null);
  assert.equal(document.activeElement === buttonBefore, true);
  assert.ok(!socket.messages.some(message => message.type === 'takeControl'));
  await transfer('you');
  composer().focus();
  await transfer('another-viewer');
  assert.equal(document.activeElement === composer(), true);
});

test('clicking the divider without dragging keeps a saved width larger than the current space', async () => {
  mockT3();
  api.setComputerWidth(740);
  await openShell(840);
  const divider = host.querySelector('[role="separator"]');
  assert.equal(divider.getAttribute('aria-valuenow'), '460');
  const pointer = (type, x) => divider.dispatchEvent(new window.PointerEvent(type, { bubbles: true, isPrimary: true, button: 0, clientX: x }));
  await settle(() => { pointer('pointerdown', 320); pointer('pointerup', 320); });
  assert.equal(localStorage.getItem('bot.computer.width'), '740');
  await settle(() => { pointer('pointerdown', 320); pointer('pointermove', 360); pointer('pointerup', 360); });
  assert.equal(localStorage.getItem('bot.computer.width'), '420');
});

test('the view follows the Bot’s tabs until pinned, and holds its tab while you are in control', async () => {
  mockT3();
  await openShell();
  await settle(() => stream(event('opened', 2, tab('b'))));
  assert.equal(host.querySelector('select').value, 'b'); assert.equal(tabParam(sockets.at(-1)), 'b');
  assert.match(host.textContent, /Following Lab Bot/);
  // Pin a by choosing it; the Bot moving on doesn't take the view along.
  await settle(() => { const select = host.querySelector('select'); select.value = 'a'; select.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await settle(() => stream(event('navigated', 3, tab('b', { navStatus: { _tag: 'Loading', title: 'Next', url: 'https://b.test/next' } }))));
  assert.equal(host.querySelector('select').value, 'a'); assert.match(host.textContent, /Pinned tab/);
  assert.equal(button('Pin this tab').getAttribute('aria-pressed'), 'true');
  await settle(() => button('Pin this tab').click());
  assert.equal(host.querySelector('select').value, 'b', 'unpinning follows the Bot again');
  // Take control, fill a field, and hand back: the tab and the composer draft survive.
  const take = button('Take control');
  take.focus();
  await settle(() => take.click());
  let socket = sockets.at(-1);
  assert.equal(interactiveParam(socket), 'true');
  await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
  assert.match(host.textContent, /You're in control/);
  assert.ok(host.querySelector('[data-controlling]'));
  assert.equal(host.querySelector('[aria-label="Type on computer"]'), null, 'no touch keyboard panel in the dock with a fine pointer');
  await settle(() => stream(event('opened', 4, tab('c'))));
  assert.equal(host.querySelector('select').value, 'b', 'control holds the tab even when the Bot opens another');
  assert.equal(sockets.at(-1), socket);
  await settle(() => button('Back').click());
  await settle(() => button('Reload').click());
  assert.deepEqual(socket.messages.filter(message => message.type !== 'takeControl'), [{ type: 'history', delta: -1 }, { type: 'reload' }]);
  const handBack = button('Hand back');
  assert.equal(handBack, take, 'one control button, so focus stays on it');
  await settle(() => handBack.click());
  assert.equal(socket.messages.at(-1).type, 'releaseControl');
  assert.equal(interactiveParam(sockets.at(-1)), 'false');
  assert.equal(host.querySelector('select').value, 'c', 'after hand back the view follows the Bot again');
  assert.equal(document.activeElement, button('Take control'));
  assert.equal(composer().value, 'Half-written draft');
  assert.ok(useComputerDock.getState().tabs.thread, 'the shown tab is remembered for the next open');
});

test('back, forward and reload are only offered in control; watching sends nothing', async () => {
  mockT3();
  await openShell();
  assert.equal(button('Back'), undefined); assert.equal(button('Reload'), undefined);
  assert.equal(host.querySelector('[aria-label="Browser address"]'), null);
});

test('the divider resizes from the keyboard, expand widens, and collapse stops the stream without closing the tab', async () => {
  mockT3();
  await openShell(1280);
  const divider = host.querySelector('[role="separator"]');
  assert.equal(divider.getAttribute('aria-valuenow'), '480'); assert.equal(divider.getAttribute('aria-valuemax'), '900');
  await settle(() => divider.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' })));
  assert.equal(host.querySelector('[role="separator"]').getAttribute('aria-valuenow'), '496');
  assert.equal(localStorage.getItem('bot.computer.width'), '496');
  await settle(() => button('Expand panel').click());
  assert.equal(host.querySelector('.computer-dock').style.width, '900px');
  const watcher = sockets.at(-1), count = sockets.length;
  await settle(() => button('Hide panel').click());
  assert.equal(watcher.readyState, 3); assert.equal(sockets.length, count);
  assert.ok(host.querySelector('.computer-dock-rail'));
  assert.ok(!calls.some(call => call.tag === 'preview.close'), 'the browser tab stays open');
  assert.equal(document.activeElement === composer() || document.activeElement === document.body || host.contains(document.activeElement), true);
  await settle(() => button('Show Lab Bot’s computer').click());
  assert.equal(interactiveParam(sockets.at(-1)), 'false'); assert.equal(sockets.length, count + 1);
  await settle(() => button('Close panel').click());
  assert.equal(host.querySelector('.computer-dock, .computer-dock-rail'), null);
  assert.equal(useComputerDock.getState().opened.lab, undefined);
});

test('on a phone, closing the viewer leaves a quiet way back to the same tab and chat', async () => {
  mockT3([tab('a'), tab('b')]);
  narrow = true;
  await openShell();
  assert.ok(host.querySelector('[role="dialog"]'));
  await settle(() => { const select = host.querySelector('select'); select.value = 'a'; select.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await settle(() => button('Back to conversation').click());
  assert.equal(host.querySelector('[role="dialog"]'), null);
  assert.equal(composer().value, 'Half-written draft', 'the chat stayed mounted underneath');
  const back = button('Return to Lab Bot’s computer'); assert.ok(back);
  await settle(() => back.click());
  assert.equal(host.querySelector('select').value, 'a', 'the pinned tab comes back with the viewer');
});

test('the panel reports a live preview only after decode and reserves ownership for a server grant', async () => {
  mockT3();
  await openShell();
  const status = () => host.querySelector('footer [role="status"]').textContent;
  const socket = sockets.at(-1);
  assert.match(host.textContent, /Connecting…/);
  assert.doesNotMatch(status(), /Live/);
  assert.match(host.querySelector('select').title, /https:\/\/a.test/);
  await settle(() => socket.onmessage({ data: new Blob(['jpeg']) }));
  assert.doesNotMatch(status(), /Live/);
  await settle(() => host.querySelector('.computer-screen img').onload());
  assert.match(status(), /Watching.*Live/);
  await settle(() => useApp.setState({ threads: { thread: { id: 'thread', pendingRuntimeRequest: { id: 'question', kind: 'user_input', blocking: true } } },
    threadData: { thread: { items: { card: { type: 'user_input_request', requestId: 'question', questions: [{ id: 'login', question: 'Sign in to continue', options: [] }] } } } } }));
  assert.match(status(), /Needs you/);
  assert.equal(sockets.length, 1);
  await settle(() => button('Take control').click());
  assert.match(status(), /Requesting control/);
  const controller = sockets.at(-1);
  await settle(() => controller.receive({ type: 'control', controller: 'you', canOperate: true }));
  assert.equal(status(), "You're in control");
  await settle(() => controller.onclose({ code: 1006 }));
  assert.match(status(), /Disconnected/);
  assert.equal(host.querySelector('[data-controlling]'), null);
  assert.ok(button('Reconnect browser'));
});

test('the full-screen viewer recovers from a failed listing and opens a tab from empty', async () => {
  narrow = true;
  mockT3([]);
  const first = deferred();
  let lists = 0;
  let opened = null;
  t3.call = async tag => {
    if (tag === 'preview.open') { opened = tab(opened ? 'b' : 'a'); return opened; }
    assert.equal(tag, 'preview.list');
    if (++lists === 1) return first.promise;
    return { sessions: opened ? [opened] : [], revision: lists, serverEpoch: 'server-a' };
  };
  await openShell();
  assert.match(host.textContent, /Checking browser/);
  await settle(() => first.reject(new Error('unformatted RPC failure')));
  assert.match(host.querySelector('[role="alert"]').textContent, /Browser unavailable/);
  assert.match(host.querySelector('.computer-notice p').textContent, /unformatted RPC failure/);
  await settle(() => button('Retry').click());
  assert.match(host.textContent, /No browser tabs open/);
  await settle(() => button('Open browser').click());
  assert.equal(interactiveParam(sockets.at(-1)), 'false');
  await settle(() => sockets.at(-1).onclose({ code: 4404 }));
  assert.match(host.textContent, /This page was closed/);
  assert.ok(button('Take control').disabled);
  const reopen = host.querySelector('.computer-notice button');
  assert.equal(reopen.textContent, 'Open browser tab');
  await settle(() => reopen.click());
  assert.equal(tabParam(sockets.at(-1)), 'b');
  assert.equal(button('Take control').disabled, false);
});

test('a dropped feed reconnects while watching, keeps the last frame, and stops when the page is hidden', async () => {
  const screen = document.createElement('div'); document.body.append(screen); const screenRoot = createRoot(screen);
  try {
    await settle(() => screenRoot.render(h(ComputerScreen, { threadId: 'thread', tabId: 'a', interactive: false })));
    let socket = sockets.at(-1);
    socket.onopen?.();
    await settle(() => socket.receive({ type: 'frameCapSupported' }));
    await settle(() => socket.onclose({ code: 1006 }));
    assert.match(screen.textContent, /Reconnecting/);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 650)); await flush(); });
    assert.notEqual(sockets.at(-1), socket, 'a new watcher after the backoff');
    socket = sockets.at(-1);
    // Denied connections are not retried.
    socket.onopen?.();
    await settle(() => socket.onclose({ code: 4403 }));
    assert.match(screen.textContent, /cannot watch or control/);
    await settle(() => [...screen.querySelectorAll('button')].find(element => element.textContent === 'Reconnect browser').click());
    socket = sockets.at(-1);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    const count = sockets.length;
    await settle(() => document.dispatchEvent(new window.Event('visibilitychange')));
    assert.equal(socket.readyState, 3, 'nothing streams to a hidden page'); assert.equal(sockets.length, count);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    await settle(() => document.dispatchEvent(new window.Event('visibilitychange')));
    assert.equal(sockets.length, count + 1);
  } finally { await settle(() => screenRoot.unmount()); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); }
});

test('control pauses frames while hidden instead of dropping control, and frame caps wait for T3 support', async () => {
  const screen = document.createElement('div'); document.body.append(screen); const screenRoot = createRoot(screen);
  try {
    await settle(() => screenRoot.render(h(ComputerScreen, { threadId: 'thread', tabId: 'a', interactive: true })));
    const socket = sockets.at(-1);
    const box = screen.querySelector('img').parentElement;
    box.getBoundingClientRect = () => ({ width: 640, height: 400, left: 0, top: 0, right: 640, bottom: 400, x: 0, y: 0, toJSON: () => ({}) });
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    assert.equal(socket.messages.filter(message => message.type === 'frameCap').length, 0, 'no frameCap before T3 offers it');
    await settle(() => socket.receive({ type: 'frameCapSupported' }));
    const caps = socket.messages.filter(message => message.type === 'frameCap');
    assert.equal(caps.length, 1); assert.equal(caps[0].maxWidth, Math.round(640 * Math.max(1, window.devicePixelRatio || 1)));
    const initial = box.getBoundingClientRect();
    box.getBoundingClientRect = () => ({ ...initial, width: 360, right: 360 });
    await settle(async () => { resizes.get(box)(); await new Promise(resolve => setTimeout(resolve, 180)); });
    const smaller = socket.messages.filter(message => message.type === 'frameCap').at(-1);
    assert.equal(smaller.maxWidth, Math.round(360 * Math.max(1, window.devicePixelRatio || 1)));
    assert.equal(smaller.maxHeight, caps[0].maxHeight);
    assert.deepEqual(socket.messages.filter(message => message.type === 'resize').at(-1), { type: 'resize', width: 360, height: 400 }, 'frameCap and the Fit viewport move together but independently');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    await settle(() => document.dispatchEvent(new window.Event('visibilitychange')));
    assert.equal(socket.readyState, 1); assert.deepEqual(socket.messages.at(-1), { type: 'pause' });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    await settle(() => document.dispatchEvent(new window.Event('visibilitychange')));
    assert.deepEqual(socket.messages.at(-1), { type: 'resume' });
    // Control lost to a dropped connection is not reclaimed on its own.
    const count = sockets.length;
    socket.onopen?.();
    await settle(() => socket.onclose({ code: 1006 }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 650)); await flush(); });
    assert.equal(sockets.length, count);
  } finally { await settle(() => screenRoot.unmount()); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); }
});

test('high-DPI initial maxWidth/maxHeight opens sharp on mount and updates frameCap on resize, zoom, and DPR change', async () => {
  const screen = document.createElement('div'); document.body.append(screen); const screenRoot = createRoot(screen);
  const originalDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
  const originalRect = window.HTMLElement.prototype.getBoundingClientRect;
  let boxSize = { width: 900, height: 600 };
  let dpr = 2;
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => dpr });
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.querySelector?.(':scope > img')) return { ...boxSize, left: 0, top: 0, right: boxSize.width, bottom: boxSize.height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    return originalRect.call(this);
  };
  try {
    await settle(() => screenRoot.render(h(ComputerScreen, { threadId: 'thread', tabId: 'a', interactive: true, zoom: 'fit' })));
    const socket = sockets.at(-1);
    const url = new URL(socket.url);
    assert.equal(url.searchParams.get('maxWidth'), '1800');
    assert.equal(url.searchParams.get('maxHeight'), '1200');
    assert.equal(url.searchParams.get('quality'), null);

    // Matching initial cap does not trigger a redundant frameCap restart when frameCapSupported arrives.
    await settle(() => socket.receive({ type: 'frameCapSupported' }));
    assert.equal(socket.messages.filter(m => m.type === 'frameCap').length, 0);

    // Enlarging the panel immediately bumps frameCap in device pixels.
    const box = screen.querySelector('img').parentElement;
    boxSize = { width: 1200, height: 750 };
    await settle(async () => { resizes.get(box)?.(); await new Promise(resolve => setTimeout(resolve, 180)); });
    assert.deepEqual(socket.messages.at(-1), { type: 'frameCap', maxWidth: 2400, maxHeight: 1500 });

    // Switching to Actual zoom uses the remote viewport × DPR.
    await settle(() => socket.receive({ type: 'viewport', width: 1440, height: 900 }));
    await settle(() => screenRoot.render(h(ComputerScreen, { threadId: 'thread', tabId: 'a', interactive: true, zoom: 'actual' })));
    assert.deepEqual(socket.messages.at(-1), { type: 'frameCap', maxWidth: 2880, maxHeight: 1800 });

    // Moving from a 2x Retina display to a 1.5x display updates frameCap via the DPR media query.
    dpr = 1.5;
    await settle(() => { for (const listener of [...dprListeners]) listener(); });
    assert.deepEqual(socket.messages.at(-1), { type: 'frameCap', maxWidth: 2160, maxHeight: 1350 });
    assert.equal(dprListeners.size, 1, 'DPR listener re-armed without leaking');

    // Moving to a 1x monitor drops frameCap further.
    dpr = 1;
    await settle(() => { for (const listener of [...dprListeners]) listener(); });
    assert.deepEqual(socket.messages.at(-1), { type: 'frameCap', maxWidth: 1440, maxHeight: 900 });
  } finally {
    await settle(() => screenRoot.unmount());
    assert.equal(dprListeners.size, 0, 'DPR listener cleaned up on unmount');
    window.HTMLElement.prototype.getBoundingClientRect = originalRect;
    if (originalDpr) Object.defineProperty(window, 'devicePixelRatio', originalDpr);
    else Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
  }
});

test('Fit in control sizes the page to the screen, debounced and deduped, and hands the Bot its own size back before releasing', async () => {
  const screen = document.createElement('div'); document.body.append(screen); const screenRoot = createRoot(screen);
  const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); await flush(); });
  const resizesSent = socket => socket.messages.filter(message => message.type === 'resize');
  const render = (props: Record<string, unknown>) => settle(() => screenRoot.render(h(ComputerScreen, { threadId: 'thread', tabId: 'a', interactive: true, zoom: 'fit', ...props })));
  let size = { width: 640, height: 400 };
  try {
    await render({});
    let socket = sockets.at(-1);
    const box = screen.querySelector('img').parentElement;
    box.getBoundingClientRect = () => ({ ...size, left: 0, top: 0, right: size.width, bottom: size.height, x: 0, y: 0, toJSON: () => ({}) });
    // T3 grants control before it reports the viewport: nothing is sized until the page's own size is known.
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await wait(180);
    assert.deepEqual(resizesSent(socket), []);
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    assert.deepEqual(resizesSent(socket), [], 'waits for layout after the address bar appears');
    await wait(180);
    assert.deepEqual(resizesSent(socket), [{ type: 'resize', width: 640, height: 400 }]);
    await settle(() => socket.receive({ type: 'viewport', width: 640, height: 400 }));
    await wait(180);
    assert.equal(resizesSent(socket).length, 1, 'the same size is not sent twice');
    // A divider drag sends one resize for where it stops.
    for (const width of [620, 600, 580]) { size = { width, height: 380 }; resizes.get(box)(); await wait(40); }
    assert.equal(resizesSent(socket).length, 1);
    await wait(180);
    assert.deepEqual(resizesSent(socket).at(-1), { type: 'resize', width: 580, height: 380 });
    assert.equal(resizesSent(socket).length, 2);
    await settle(() => socket.receive({ type: 'viewport', width: 580, height: 380 }));
    // Too small to be a page, and clamped to T3's largest viewport.
    size = { width: 90, height: 380 }; resizes.get(box)(); await wait(180);
    assert.equal(resizesSent(socket).length, 2);
    size = { width: 5000, height: 3000 }; resizes.get(box)(); await wait(180);
    assert.deepEqual(resizesSent(socket).at(-1), { type: 'resize', width: 3840, height: 2160 });
    await settle(() => socket.receive({ type: 'viewport', width: 3840, height: 2160 }));
    // Hand back: the page's size from before control goes first, and release waits for T3 to apply it.
    await render({ interactive: false });
    assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
    assert.ok(!socket.messages.some(message => message.type === 'releaseControl'));
    assert.equal(socket.readyState, 1);
    const watcher = sockets.at(-1);
    assert.notEqual(watcher, socket); assert.equal(interactiveParam(watcher), 'false');
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    assert.deepEqual(socket.messages.slice(-2).map(message => message.type), ['resize', 'releaseControl']);
    assert.equal(socket.readyState, 3);
    // Watching never sizes the page, even when T3 says this viewer could operate.
    await settle(() => watcher.receive({ type: 'control', controller: 'unclaimed', canOperate: true }));
    await settle(() => watcher.receive({ type: 'viewport', width: 1280, height: 800 }));
    resizes.get(box)?.(); await wait(180);
    assert.deepEqual(resizesSent(watcher), []);
    // Actual size never sizes the page.
    await render({ zoom: 'actual' });
    socket = sockets.at(-1);
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    resizes.get(box)?.(); await wait(180);
    assert.deepEqual(resizesSent(socket), []);
    // Back to Fit while in control sizes it; leaving without T3's answer still releases, after a bounded wait.
    size = { width: 700, height: 500 };
    await render({ zoom: 'fit' });
    assert.equal(sockets.at(-1), socket, 'zoom keeps the connection');
    await wait(180);
    assert.deepEqual(resizesSent(socket), [{ type: 'resize', width: 700, height: 500 }]);
    await settle(() => socket.receive({ type: 'viewport', width: 700, height: 500 }));
    await settle(() => screenRoot.unmount());
    assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
    assert.equal(socket.readyState, 1);
    await wait(1050);
    assert.equal(socket.messages.at(-1).type, 'releaseControl'); assert.equal(socket.readyState, 3);
  } finally { await settle(() => screenRoot.unmount()); }
});

test('a session that never sized the page releases at once, and losing control mid-session never resizes or reclaims', async () => {
  const screen = document.createElement('div'); document.body.append(screen); let screenRoot = createRoot(screen);
  const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); await flush(); });
  let size = { width: 640, height: 400 };
  try {
    await settle(() => screenRoot.render(h(ComputerScreen, { threadId: 'thread', tabId: 'a', interactive: true })));
    let socket = sockets.at(-1);
    const box = screen.querySelector('img').parentElement;
    box.getBoundingClientRect = () => ({ ...size, left: 0, top: 0, right: size.width, bottom: size.height, x: 0, y: 0, toJSON: () => ({}) });
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await settle(() => socket.receive({ type: 'control', controller: 'another-viewer', canOperate: true }));
    await wait(180);
    assert.deepEqual(socket.messages.filter(message => message.type === 'resize'), [], 'a pending resize is dropped with control');
    assert.ok(!socket.messages.some(message => message.type === 'takeControl'));
    // A screen already the page's size sends nothing, so hand back has nothing to restore.
    size = { width: 1280, height: 800 };
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await wait(180);
    assert.deepEqual(socket.messages.filter(message => message.type === 'resize'), []);
    await settle(() => screenRoot.unmount());
    assert.equal(socket.messages.at(-1).type, 'releaseControl'); assert.equal(socket.readyState, 3);
    // A fixed-size tab ignores the resize and never answers: hand back still restores, then releases after the bounded wait.
    size = { width: 640, height: 400 };
    screenRoot = createRoot(screen);
    await settle(() => screenRoot.render(h(ComputerScreen, { threadId: 'thread', tabId: 'a', interactive: true })));
    socket = sockets.at(-1);
    screen.querySelector('img').parentElement.getBoundingClientRect = box.getBoundingClientRect;
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await wait(180);
    assert.deepEqual(socket.messages.filter(message => message.type === 'resize'), [{ type: 'resize', width: 640, height: 400 }]);
    await settle(() => screenRoot.unmount());
    assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
    assert.equal(socket.readyState, 1);
    await wait(1050);
    assert.equal(socket.messages.at(-1).type, 'releaseControl'); assert.equal(socket.readyState, 3);
  } finally { await settle(() => screenRoot.unmount()); }
});

/** A ComputerScreen with a measurable box, T3's first viewport and control. */
async function controlledScreen(props: Record<string, unknown> = {}, size = { width: 640, height: 400 }) {
  const screen = document.createElement('div'); document.body.append(screen); const screenRoot = createRoot(screen);
  const render = (extra: Record<string, unknown>) => settle(() => screenRoot.render(h(ComputerScreen, { threadId: 'thread', tabId: 'a', interactive: true, zoom: 'fit', ...props, ...extra })));
  await render({});
  const box = screen.querySelector('img').parentElement;
  box.getBoundingClientRect = () => ({ ...size, left: 0, top: 0, right: size.width, bottom: size.height, x: 0, y: 0, toJSON: () => ({}) });
  return { screenRoot, box, render, size };
}
const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); await flush(); });
const resizesOf = socket => socket.messages.filter(message => message.type === 'resize');
const controllers = () => sockets.filter(socket => interactiveParam(socket) === 'true');

test('a retake right after hand back waits for the old controller to restore, release and close, on the answer and both timeout paths', async () => {
  const { screenRoot, render } = await controlledScreen();
  try {
    let socket = sockets.at(-1);
    const sizeIt = async () => {
      await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
      await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
      await wait(180);
      assert.deepEqual(resizesOf(socket), [{ type: 'resize', width: 640, height: 400 }]);
      await settle(() => socket.receive({ type: 'viewport', width: 640, height: 400 }));
    };
    await sizeIt();
    // Hand back, then take control again at once: no second controller while the first still owns the tab.
    await render({ interactive: false });
    assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
    await render({ interactive: true });
    assert.equal(controllers().length, 1);
    assert.equal(interactiveParam(sockets.at(-1)), 'false'); assert.equal(sockets.at(-1).readyState, 3, 'the watcher in between closed');
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    assert.deepEqual(socket.messages.slice(-2).map(message => message.type), ['resize', 'releaseControl']);
    assert.equal(socket.readyState, 3);
    assert.equal(controllers().length, 2, 'the retake opens once the old socket has closed');
    socket = controllers().at(-1);
    // If T3 still names another viewer before it ever granted control here, ask again once the tab is free.
    await settle(() => socket.receive({ type: 'control', controller: 'another-viewer', canOperate: true }));
    assert.deepEqual(socket.messages, []);
    await settle(() => socket.receive({ type: 'control', controller: 'unclaimed', canOperate: true }));
    await settle(() => socket.receive({ type: 'control', controller: 'agent', canOperate: true }));
    assert.deepEqual(socket.messages, [{ type: 'takeControl' }], 'asked once');
    await sizeIt();
    // Restore timeout: T3 never answers the restore. The retake still opens, after release, within the bounded wait.
    await render({ interactive: false });
    await render({ interactive: true });
    await wait(500);
    assert.equal(controllers().length, 2);
    assert.ok(!socket.messages.some(message => message.type === 'releaseControl'));
    await wait(600);
    assert.equal(socket.messages.at(-1).type, 'releaseControl'); assert.equal(socket.readyState, 3);
    assert.equal(controllers().length, 3);
    socket = controllers().at(-1);
    // Close timeout: the old socket never reports closing. The retake still opens after the bounded wait.
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    socket.close = function () { this.readyState = 3; };
    await render({ interactive: false });
    assert.equal(socket.messages.at(-1).type, 'releaseControl', 'nothing to restore: release at once');
    await render({ interactive: true });
    await wait(500);
    assert.equal(controllers().length, 3);
    await wait(600);
    assert.equal(controllers().length, 4);
    assert.equal(controllers().filter(item => item.readyState === 1).length, 1, 'never two controllers open');
  } finally { await settle(() => screenRoot.unmount()); }
});

test('hand back during a resize T3 has not answered yet still restores the page’s size', async () => {
  const { screenRoot, render } = await controlledScreen();
  try {
    const socket = sockets.at(-1);
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await wait(180);
    assert.deepEqual(resizesOf(socket), [{ type: 'resize', width: 640, height: 400 }]);
    // T3 is still applying it: the page reports its old size, but the resize will land.
    await render({ interactive: false });
    assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
    assert.equal(socket.readyState, 1);
    await settle(() => socket.receive({ type: 'viewport', width: 640, height: 400 }));
    assert.equal(socket.messages.at(-1).type, 'resize', 'the in-flight resize landing is not the restore');
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    assert.deepEqual(socket.messages.slice(-2).map(message => message.type), ['resize', 'releaseControl']);
    assert.equal(socket.readyState, 3);
  } finally { await settle(() => screenRoot.unmount()); }
});

test('hand back waits for the restore’s own answer, not an earlier report of the same size', async () => {
  const { screenRoot, render, box, size } = await controlledScreen();
  try {
    const socket = sockets.at(-1);
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await wait(180);
    await settle(() => socket.receive({ type: 'viewport', width: 640, height: 400 }));
    // The screen grows back to 1280x800, then shrinks to 720x450, before T3 answers either.
    size.width = 1280; size.height = 800; resizes.get(box)(); await wait(180);
    size.width = 720; size.height = 450; resizes.get(box)(); await wait(180);
    assert.deepEqual(resizesOf(socket), [{ type: 'resize', width: 640, height: 400 }, { type: 'resize', width: 1280, height: 800 }, { type: 'resize', width: 720, height: 450 }]);
    await render({ interactive: false });
    assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
    // T3's answer to the earlier 1280x800 resize: the 720x450 resize and the restore are still queued.
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    assert.ok(!socket.messages.some(message => message.type === 'releaseControl'), 'an earlier report of the restore size is not its answer');
    assert.equal(socket.readyState, 1);
    await settle(() => socket.receive({ type: 'viewport', width: 720, height: 450 }));
    assert.ok(!socket.messages.some(message => message.type === 'releaseControl'));
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    assert.deepEqual(socket.messages.slice(-2).map(message => message.type), ['resize', 'releaseControl']);
    assert.equal(socket.readyState, 3);
  } finally { await settle(() => screenRoot.unmount()); }
});

test('Fit, Actual, Fit in one session sizes only in Fit and hands back the size from before control', async () => {
  const { screenRoot, render, size } = await controlledScreen();
  try {
    const socket = sockets.at(-1);
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await wait(180);
    await settle(() => socket.receive({ type: 'viewport', width: 640, height: 400 }));
    await render({ zoom: 'actual' });
    size.width = 700; size.height = 500;
    resizes.get(screen().querySelector('img').parentElement)?.(); await wait(180);
    assert.deepEqual(resizesOf(socket), [{ type: 'resize', width: 640, height: 400 }], 'Actual sends nothing');
    await render({ zoom: 'fit' });
    await wait(180);
    assert.deepEqual(resizesOf(socket).at(-1), { type: 'resize', width: 700, height: 500 });
    assert.equal(resizesOf(socket).length, 2);
    await settle(() => socket.receive({ type: 'viewport', width: 700, height: 500 }));
    await settle(() => screenRoot.unmount());
    assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    assert.equal(socket.messages.at(-1).type, 'releaseControl');
  } finally { await settle(() => screenRoot.unmount()); }
  function screen() { return document.body.lastElementChild; }
});

test('at 125% page zoom, hand back restores the page’s own pixels, not its layout size', async () => {
  mockT3([tab('a', { zoomFactor: 1.25 })]);
  await openShell();
  await settle(() => button('Take control').click());
  const socket = sockets.at(-1);
  const box = host.querySelector('img').parentElement;
  box.getBoundingClientRect = () => ({ width: 640, height: 400, left: 0, top: 0, right: 640, bottom: 400, x: 0, y: 0, toJSON: () => ({}) });
  // T3 reports layout size: a 1280x800 page at 125% lays out at 1024x640.
  await settle(() => socket.receive({ type: 'viewport', width: 1024, height: 640 }));
  await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
  await wait(180);
  assert.deepEqual(resizesOf(socket), [{ type: 'resize', width: 640, height: 400 }]);
  await settle(() => socket.receive({ type: 'viewport', width: 512, height: 320 }));
  await settle(() => button('Hand back').click());
  assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 }, 'not 1024x640');
  assert.equal(socket.readyState, 1);
  await settle(() => socket.receive({ type: 'viewport', width: 1024, height: 640 }));
  assert.equal(socket.messages.at(-1).type, 'releaseControl'); assert.equal(socket.readyState, 3);
});

test('collapse, close, and switching the Computer tab while in control each restore the viewport before releasing', async () => {
  const startControlled = async (tabList = [tab('a')]) => {
    mockT3(tabList);
    await openShell();
    await settle(() => button('Take control').click());
    const socket = sockets.at(-1);
    const box = host.querySelector('img').parentElement;
    box.getBoundingClientRect = () => ({ width: 640, height: 400, left: 0, top: 0, right: 640, bottom: 400, x: 0, y: 0, toJSON: () => ({}) });
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await wait(180);
    assert.deepEqual(resizesOf(socket), [{ type: 'resize', width: 640, height: 400 }]);
    await settle(() => socket.receive({ type: 'viewport', width: 640, height: 400 }));
    return socket;
  };

  // (1) Collapse dock while in control.
  let socket = await startControlled();
  await settle(() => button('Hide panel').click());
  assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
  assert.equal(socket.readyState, 1);
  await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
  assert.deepEqual(socket.messages.slice(-2).map(message => message.type), ['resize', 'releaseControl']);
  assert.equal(socket.readyState, 3);
  await settle(() => root.unmount()); root = createRoot(host);

  // (2) Close dock while in control.
  socket = await startControlled();
  await settle(() => button('Close panel').click());
  assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
  assert.equal(socket.readyState, 1);
  await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
  assert.deepEqual(socket.messages.slice(-2).map(message => message.type), ['resize', 'releaseControl']);
  assert.equal(socket.readyState, 3);
  await settle(() => root.unmount()); root = createRoot(host);

  // (3) Switch to another Computer tab while in control.
  socket = await startControlled([tab('a'), tab('b', { active: false })]);
  await settle(() => { const select = host.querySelector('select'); select.value = 'b'; select.dispatchEvent(new window.Event('change', { bubbles: true })); });
  assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
  assert.equal(socket.readyState, 1);
  await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
  assert.deepEqual(socket.messages.slice(-2).map(message => message.type), ['resize', 'releaseControl']);
  assert.equal(socket.readyState, 3);
});

test('disconnect and reconnect while in control still restores the original viewport, including 1px differences at 100% zoom', async () => {
  // (1) Transient disconnect after Fit resize: reconnecting + handing back still restores 1280x800.
  const { screenRoot, render, size } = await controlledScreen();
  try {
    const first = sockets.at(-1);
    await settle(() => first.receive({ type: 'viewport', width: 1280, height: 800 }));
    await settle(() => first.receive({ type: 'control', controller: 'you', canOperate: true }));
    await wait(180);
    assert.deepEqual(resizesOf(first), [{ type: 'resize', width: 640, height: 400 }]);
    await settle(() => first.receive({ type: 'viewport', width: 640, height: 400 }));
    // Socket drops unexpectedly while in control.
    await settle(() => first.close());
    // Reconnect and take control again while page is still at 640x400.
    await settle(() => [...document.body.querySelectorAll('button')].find(b => b.textContent === 'Reconnect browser')?.click());
    const second = sockets.at(-1);
    assert.notEqual(second, first);
    await settle(() => second.receive({ type: 'viewport', width: 640, height: 400 }));
    await settle(() => second.receive({ type: 'control', controller: 'you', canOperate: true }));
    await render({ interactive: false });
    assert.deepEqual(second.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
    await settle(() => second.receive({ type: 'viewport', width: 1280, height: 800 }));
    assert.deepEqual(second.messages.slice(-2).map(message => message.type), ['resize', 'releaseControl']);
    assert.equal(second.readyState, 3);
  } finally { await settle(() => screenRoot.unmount()); }

  // (2) At 100% zoom, a 1px width difference (1279x800 vs 1280x800) still restores cleanly.
  const exact = await controlledScreen();
  try {
    exact.size.width = 1279; exact.size.height = 800;
    const socket = sockets.at(-1);
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await wait(180);
    assert.deepEqual(resizesOf(socket), [{ type: 'resize', width: 1279, height: 800 }]);
    await settle(() => socket.receive({ type: 'viewport', width: 1279, height: 800 }));
    await exact.render({ interactive: false });
    assert.deepEqual(socket.messages.at(-1), { type: 'resize', width: 1280, height: 800 });
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    assert.deepEqual(socket.messages.slice(-2).map(message => message.type), ['resize', 'releaseControl']);
  } finally { await settle(() => exact.screenRoot.unmount()); }
});
