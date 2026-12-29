import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow } from './support.mts';
import { fileURLToPath } from "node:url";
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'https://bot.example/' }));
for (const key of ['window', 'document', 'navigator', 'location', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const sockets = [];
class Socket {
  static OPEN = 1; static CLOSED = 3; readyState = 1; messages = [];
  url: string;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string | Blob | ArrayBuffer }) => void;
  /** Sockets of this tab whose close T3 had not finished when this one opened. */
  unclosedAtOpen: number;
  closed = false;
  constructor(url: string) { this.url = url; this.unclosedAtOpen = sockets.filter(item => !item.closed && item.url === url).length; sockets.push(this); }
  send(value) { this.messages.push(JSON.parse(value)); }
  close() { if (this.readyState === 3) return; this.readyState = 3; queueMicrotask(() => { this.closed = true; this.onclose?.({ code: 1000 }); }); }
  receive(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
}
globalThis.WebSocket = Socket as unknown as typeof WebSocket;
const directory = await mkdtemp(join(tmpdir(), 'bot-computer-controls-'));
const source = fileURLToPath(new URL('../src/components/Computer.tsx', import.meta.url));
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' }, ssr: { noExternal: true },
  plugins: [{ name: 'computer-test', resolveId: id => id.endsWith('virtual:computer-test') ? '\0computer-test' : undefined,
    load: id => id === '\0computer-test' ? `export { createElement, act, StrictMode } from 'react'; export { createRoot } from 'react-dom/client'; export { ComputerScreen } from ${JSON.stringify(source)};` : undefined }],
  build: { ssr: 'virtual:computer-test', write: false, rollupOptions: { output: { entryFileNames: 'entry.mjs', chunkFileNames: '[name]-[hash].mjs' } } } });
for (const output of bundle.output) { const path = join(directory, output.fileName); await mkdir(dirname(path), { recursive: true }); await writeFile(path, output.type === 'chunk' ? output.code : output.source); }
const { createElement: h, act, StrictMode, createRoot, ComputerScreen } = await import(pathToFileURL(join(directory, 'entry.mjs')).href);
let root, host, image, socket;
const flush = () => new Promise(resolve => setImmediate(resolve));
const settle = async fn => act(async () => { fn(); await flush(); });
const inputs = () => socket.messages.filter(message => !['ack', 'takeControl', 'releaseControl'].includes(message.type));
/** A frame decoded on this socket: pointer input maps through it. Its ack is left out of `messages`. */
async function decode(target = socket) {
  await settle(() => target.onmessage({ data: new Blob(['frame'], { type: 'image/jpeg' }) }));
  await settle(() => image.onload?.());
  const ack = target.messages.findLastIndex(message => message.type === 'ack');
  if (ack >= 0) target.messages.splice(ack, 1);
}
/** T3's first viewport, then (unless `frame` is false) a decoded frame, on the newest socket. */
async function render(interactive = true, extra: Record<string, unknown> = {}, frame = true) {
  await settle(() => root.render(h(ComputerScreen, { threadId: 'thread', tabId: 'tab', interactive, ...extra })));
  socket = sockets.at(-1); image = host.querySelector('img');
  image.getBoundingClientRect = () => ({ left: 10, top: 20, width: 400, height: 400 });
  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 1600 });
  Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 1000 });
  await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
  if (frame) await decode();
}
const control = (controller = 'you', canOperate = true) => settle(() => socket.receive({ type: 'control', controller, canOperate, generation: 1, dialog: null }));
async function pointer(type, x, y, options: PointerEventInit & { timeStamp?: number } = {}) {
  const { timeStamp, ...init } = options;
  const event = new window.PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true, pointerType: 'mouse', button: 0, buttons: type === 'pointerdown' ? 1 : 0, ...init });
  if (timeStamp !== undefined) Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  await settle(() => image.dispatchEvent(event));
}
function makeWheel(x: number, y: number, init: WheelEventInit = {}) {
  const event = new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: init.deltaX ?? 0, deltaY: init.deltaY ?? 0, deltaMode: init.deltaMode ?? 0 });
  Object.defineProperties(event, {
    clientX: { configurable: true, value: x },
    clientY: { configurable: true, value: y },
    altKey: { configurable: true, value: Boolean(init.altKey) },
    ctrlKey: { configurable: true, value: Boolean(init.ctrlKey) },
    metaKey: { configurable: true, value: Boolean(init.metaKey) },
    shiftKey: { configurable: true, value: Boolean(init.shiftKey) },
  });
  return event;
}
async function wheel(x: number, y: number, init: WheelEventInit = {}) {
  const event = makeWheel(x, y, init);
  await settle(() => image.dispatchEvent(event));
  return event;
}
beforeEach(() => { sockets.length = 0; host = document.createElement('main'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await settle(() => root.unmount()); document.body.replaceChildren(); });
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });

test('pointer coordinates use the contained frame and never hit letterboxing', async () => {
  await render(); await control();
  await pointer('pointerdown', 110, 145); await pointer('pointerup', 110, 145);
  assert.deepEqual(inputs().map(({ action, x, y }) => ({ action, x, y })), [{ action: 'down', x: 320, y: 160 }, { action: 'up', x: 320, y: 160 }]);
  socket.messages.length = 0;
  await pointer('pointerdown', 110, 40); await pointer('pointerup', 110, 40);
  assert.equal(inputs().length, 0);
});

test('Watching and unacknowledged control never forward input', async () => {
  await render(); await control('agent');
  await pointer('pointerdown', 110, 145);
  await settle(() => image.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'a', code: 'KeyA' })));
  assert.equal(inputs().length, 0);
  assert.equal(socket.messages.filter(message => message.type === 'takeControl').length, 1);
  await control(); await pointer('pointerdown', 110, 145);
  assert.equal(inputs().length, 1);
  await settle(() => root.render(h(ComputerScreen, { threadId: 'thread', tabId: 'tab', interactive: false })));
  const watcher = sockets.at(-1); socket = watcher; await control('you');
  image = host.querySelector('img'); await pointer('pointerdown', 110, 145);
  assert.equal(inputs().length, 0); assert.equal(watcher.messages.length, 0);
});

test('touch tap clicks once, touch pan scrolls scaled pixels, and cancellation releases a mouse press', async () => {
  await render(); await control();
  await pointer('pointerdown', 110, 145, { pointerType: 'touch' }); await pointer('pointerup', 110, 145, { pointerType: 'touch' });
  assert.deepEqual(inputs().filter(message => message.type === 'mouse').map(message => message.action), ['move', 'down', 'up']);
  await settle(() => image.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, clientX: 110, clientY: 145, buttons: 1 })));
  assert.equal(inputs().filter(message => message.action === 'down').length, 1);
  socket.messages.length = 0;
  await pointer('pointerdown', 110, 245, { pointerType: 'touch' });
  await pointer('pointermove', 110, 220, { pointerType: 'touch' }); await pointer('pointerup', 110, 220, { pointerType: 'touch' });
  assert.deepEqual(inputs().map(({ type, deltaX, deltaY }) => ({ type, deltaX, deltaY })), [{ type: 'wheel', deltaX: 0, deltaY: 80 }]);
  socket.messages.length = 0;
  await pointer('pointerdown', 110, 145); await pointer('pointercancel', 110, 40);
  assert.deepEqual(inputs().map(message => [message.action, message.buttons, message.x, message.y]), [['down', 1, 320, 160], ['up', 0, 320, 160]]);
});

test('native mobile text entry sends composed text once and explicit keys use the server protocol', async () => {
  await render(); await control();
  const input = host.querySelector('[aria-label="Type on computer"]'); assert.ok(input);
  await settle(() => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, 'Café 👋'); input.dispatchEvent(new window.Event('input', { bubbles: true })); });
  assert.equal(inputs().length, 0);
  await settle(() => input.closest('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
  assert.deepEqual(inputs(), [{ type: 'text', text: 'Café 👋' }]);
  assert.equal(input.value, '');
  await settle(() => [...host.querySelectorAll('button')].find(button => button.textContent === 'Enter').click());
  assert.deepEqual(inputs().slice(1).map(({ type, action, key, code, keyCode }) => ({ type, action, key, code, keyCode })), [{ type: 'key', action: 'down', key: 'Enter', code: 'Enter', keyCode: 13 }, { type: 'key', action: 'up', key: 'Enter', code: 'Enter', keyCode: 13 }]);
  await control('another-viewer'); assert.equal(host.querySelector('[aria-label="Type on computer"]'), null);
});

test('portrait frames, wheel units, held keys, and disconnect preserve correct input state', async () => {
  await render(); await control();
  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 500 });
  Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 1000 });
  await pointer('pointerdown', 160, 120); await pointer('pointerup', 160, 120);
  assert.deepEqual(inputs().map(({ x, y }) => ({ x, y })), [{ x: 320, y: 200 }, { x: 320, y: 200 }]);
  await pointer('pointerdown', 40, 120); assert.equal(inputs().length, 2);
  await wheel(160, 120, { deltaY: 3, deltaMode: 1 });
  assert.deepEqual(inputs().at(-1), { type: 'wheel', x: 320, y: 200, deltaX: 0, deltaY: 48, modifiers: 0 });
  await settle(() => image.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'Shift', code: 'ShiftLeft', shiftKey: true, keyCode: 16 })));
  await pointer('pointerdown', 160, 120);
  await settle(() => image.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })));
  assert.deepEqual(inputs().slice(-2).map(message => [message.type, message.action, message.buttons ?? message.key]), [['mouse', 'up', 0], ['key', 'up', 'Shift']]);
  await settle(() => root.unmount());
  assert.equal(socket.messages.at(-1).type, 'releaseControl');
  assert.equal(socket.readyState, 3);
});

test('read-only capability never claims control; binary frames acknowledge immediately and never after unmount', async () => {
  await render(true, {}, false); await control('unclaimed', false);
  assert.equal(socket.messages.length, 0);
  assert.equal(host.querySelector('input'), null);
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL, revoked = [];
  URL.createObjectURL = () => 'blob:test-frame'; URL.revokeObjectURL = url => revoked.push(url);
  try {
    await settle(() => socket.onmessage({ data: new Blob(['frame'], { type: 'image/jpeg' }) }));
    assert.deepEqual(socket.messages, [{ type: 'ack' }]);
    await settle(() => image.onload());
    assert.deepEqual(socket.messages, [{ type: 'ack' }]);
    await settle(() => root.unmount());
    // Hand back detaches the stream's handlers; a late frame finds none, or one that ignores it.
    await settle(() => socket.onmessage?.({ data: new Blob(['late'], { type: 'image/jpeg' }) }));
    await settle(() => image.onload?.());
    assert.deepEqual(socket.messages, [{ type: 'ack' }]);
    assert.deepEqual(revoked, ['blob:test-frame']);
  } finally { URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

test('0-byte LATENCY_PROBE frames ack immediately without setting img.src or leaking URLs, and subsequent JPEGs render and ack', async () => {
  await render(true, {}, false); await control('unclaimed', false);
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  const created: string[] = [], revoked: string[] = [];
  let seq = 0;
  URL.createObjectURL = () => { const url = `blob:frame-${++seq}`; created.push(url); return url; };
  URL.revokeObjectURL = url => revoked.push(url);
  try {
    // T3 sends [0-byte LATENCY_PROBE, JPEG] when PreviewFrameWindow is idle.
    await settle(() => socket.onmessage({ data: new Blob([]) }));
    assert.deepEqual(socket.messages, [{ type: 'ack' }]);
    assert.equal(created.length, 0);
    assert.equal(image.getAttribute('src'), null);

    // Also handle 0-byte ArrayBuffer probes.
    await settle(() => socket.onmessage({ data: new ArrayBuffer(0) }));
    assert.equal(socket.messages.length, 2);
    assert.equal(created.length, 0);
    assert.equal(image.getAttribute('src'), null);

    // Subsequent JPEG frame is immediately acked and renders cleanly.
    await settle(() => socket.onmessage({ data: new Blob(['jpeg-1'], { type: 'image/jpeg' }) }));
    assert.deepEqual(socket.messages, [{ type: 'ack' }, { type: 'ack' }, { type: 'ack' }]);
    assert.deepEqual(created, ['blob:frame-1']);
    assert.equal(image.src, 'blob:frame-1');
    await settle(() => image.onload());
    assert.equal(socket.messages.length, 3);

    // Second [probe, JPEG] pair works without disturbing the displayed frame during the probe.
    await settle(() => socket.onmessage({ data: new Blob([]) }));
    assert.equal(socket.messages.length, 4);
    assert.equal(image.src, 'blob:frame-1');
    await settle(() => socket.onmessage({ data: new Blob(['jpeg-2'], { type: 'image/jpeg' }) }));
    assert.equal(socket.messages.length, 5);
    assert.equal(image.src, 'blob:frame-2');
    await settle(() => image.onload());
    assert.deepEqual(revoked, ['blob:frame-1']);

    await settle(() => root.unmount());
    assert.deepEqual(revoked, ['blob:frame-1', 'blob:frame-2']);
  } finally { URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

test('rapid frame bursts and decode errors ack every binary message once, avoid decode starvation, and revoke every object URL cleanly', async () => {
  await render(true, {}, false); await control('unclaimed', false);
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  const created: string[] = [], revoked: string[] = [];
  let seq = 0;
  URL.createObjectURL = () => { const url = `blob:burst-${++seq}`; created.push(url); return url; };
  URL.revokeObjectURL = url => revoked.push(url);
  try {
    // 4 frames arrive faster than img.onload can decode: every binary message is acked immediately,
    // frame 1 stays decoding (no starvation) while only the newest waiting frame (frame 4) is kept.
    for (let i = 1; i <= 4; i++) {
      await settle(() => socket.onmessage({ data: new Blob([`frame-${i}`], { type: 'image/jpeg' }) }));
    }
    assert.equal(socket.messages.filter(m => m.type === 'ack').length, 4);
    assert.deepEqual(created, ['blob:burst-1']);
    assert.equal(image.src, 'blob:burst-1');

    // Frame 1 finishes decoding and immediately drains the queued newest frame (frame 4).
    await settle(() => image.onload());
    assert.equal(socket.messages.filter(m => m.type === 'ack').length, 4);
    assert.deepEqual(created, ['blob:burst-1', 'blob:burst-2']);
    assert.equal(image.src, 'blob:burst-2');

    // Frame 4 finishes decoding and revokes frame 1.
    await settle(() => image.onload());
    assert.deepEqual(revoked, ['blob:burst-1']);

    // Corrupt frame 5 arrives: acked immediately, onerror revokes its URL and restores the last good frame.
    await settle(() => socket.onmessage({ data: new Blob(['corrupt'], { type: 'image/jpeg' }) }));
    assert.equal(socket.messages.filter(m => m.type === 'ack').length, 5);
    assert.equal(image.src, 'blob:burst-3');
    await settle(() => image.onerror());
    assert.deepEqual(revoked, ['blob:burst-1', 'blob:burst-3']);
    assert.equal(image.src, 'blob:burst-2');

    // Frame 6 arrives while frame 5 was already cleared; if a reconnect/tab switch cancels an in-flight decode,
    // cleanup revokes the pending URL and keeps the last good frame intact.
    await settle(() => socket.onmessage({ data: new Blob(['in-flight'], { type: 'image/jpeg' }) }));
    assert.equal(socket.messages.filter(m => m.type === 'ack').length, 6);
    assert.equal(image.src, 'blob:burst-4');
    await settle(() => root.render(h(ComputerScreen, { threadId: 'thread', tabId: 'tab-2', interactive: true })));
    assert.equal(image.src, 'blob:burst-2');
    assert.deepEqual(revoked, ['blob:burst-1', 'blob:burst-3', 'blob:burst-4']);

    await settle(() => root.unmount());
    assert.deepEqual(revoked.toSorted(), created.toSorted());
  } finally { URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

test('vertical and horizontal wheel scrolling handles pixel/line/page modes, trackpad rAF coalescing, and Fit vs Actual zoom', async () => {
  await render(); await control();
  // Pixel, line, and page modes (without rAF: immediate dispatch).
  const pixelEvent = await wheel(110, 145, { deltaX: -12, deltaY: 64, deltaMode: 0, shiftKey: true });
  assert.equal(pixelEvent.defaultPrevented, true);
  assert.deepEqual(inputs().at(-1), { type: 'wheel', x: 320, y: 160, deltaX: -12, deltaY: 64, modifiers: 8 });

  await wheel(110, 145, { deltaX: 2, deltaY: -3, deltaMode: 1 });
  assert.deepEqual(inputs().at(-1), { type: 'wheel', x: 320, y: 160, deltaX: 32, deltaY: -48, modifiers: 0 });

  await wheel(110, 145, { deltaY: 1, deltaMode: 2 });
  assert.deepEqual(inputs().at(-1), { type: 'wheel', x: 320, y: 160, deltaX: 0, deltaY: 800, modifiers: 0 });

  // Letterboxing rejects wheel and does not preventDefault.
  socket.messages.length = 0;
  const letterboxEvent = await wheel(110, 40, { deltaY: 100 });
  assert.equal(letterboxEvent.defaultPrevented, false);
  assert.equal(inputs().length, 0);

  // Trackpad high-frequency wheel burst coalesces per animation frame, flushes on reversal and before clicks.
  const origRaf = globalThis.requestAnimationFrame, origCaf = globalThis.cancelAnimationFrame;
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRaf = 1;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { const id = nextRaf++; rafQueue.set(id, cb); return id; }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => { rafQueue.delete(id); }) as typeof cancelAnimationFrame;
  const flushRaf = () => settle(() => { const pending = [...rafQueue.values()]; rafQueue.clear(); for (const cb of pending) cb(16); });
  try {
    await wheel(110, 145, { deltaY: 4 });
    await wheel(110, 145, { deltaY: 6 });
    await wheel(110, 145, { deltaX: 3, deltaY: 10 });
    assert.equal(inputs().length, 0, 'burst is coalesced until the animation frame');
    await flushRaf();
    assert.deepEqual(inputs(), [{ type: 'wheel', x: 320, y: 160, deltaX: 3, deltaY: 20, modifiers: 0 }]);

    // Direction reversal flushes the previous direction immediately before queueing the opposite scroll.
    socket.messages.length = 0;
    await wheel(110, 145, { deltaY: 15 });
    await wheel(110, 145, { deltaY: -8 });
    assert.deepEqual(inputs(), [{ type: 'wheel', x: 320, y: 160, deltaX: 0, deltaY: 15, modifiers: 0 }]);
    await flushRaf();
    assert.deepEqual(inputs(), [
      { type: 'wheel', x: 320, y: 160, deltaX: 0, deltaY: 15, modifiers: 0 },
      { type: 'wheel', x: 320, y: 160, deltaX: 0, deltaY: -8, modifiers: 0 },
    ]);

    // Click flushes any pending wheel delta ahead of pointerdown to preserve ordering.
    socket.messages.length = 0;
    await wheel(110, 145, { deltaY: 12 });
    await pointer('pointerdown', 110, 145);
    await pointer('pointerup', 110, 145);
    assert.deepEqual(inputs().map(m => m.type), ['wheel', 'mouse', 'mouse']);
    assert.equal(inputs()[0].deltaY, 12);

    // Losing control cancels any pending queued wheel without sending it.
    socket.messages.length = 0;
    await wheel(110, 145, { deltaY: 25 });
    await control('agent');
    await flushRaf();
    assert.equal(inputs().length, 0);

    // Touch pan coalesces during pointermove (including clamped past the frame edge) and flushes on pointerup.
    await control('you');
    socket.messages.length = 0;
    await pointer('pointerdown', 110, 245, { pointerType: 'touch' });
    await pointer('pointermove', 110, 220, { pointerType: 'touch' });
    await pointer('pointermove', 110, 10, { pointerType: 'touch' }); // past top letterbox edge -> clamped
    assert.equal(inputs().length, 0, 'touch pan coalesces until rAF or pointerup');
    await pointer('pointerup', 110, 10, { pointerType: 'touch' });
    assert.equal(inputs().length, 1);
    assert.equal(inputs()[0].type, 'wheel');
    assert.equal(inputs()[0].y, 0);
    assert.ok(inputs()[0].deltaY > 80);

    // Unmount cancels any pending queued wheel without sending it.
    socket.messages.length = 0;
    await wheel(110, 145, { deltaY: 30 });
    await settle(() => root.unmount());
    await flushRaf();
    assert.equal(inputs().filter(m => m.type === 'wheel').length, 0);
    root = createRoot(host);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
  }

  // Actual zoom mode still forwards wheel scrolling over the remote page and cancels container scroll.
  await render(true, { zoom: 'actual' }); await control();
  image.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 800 });
  const actualEvent = await wheel(640, 400, { deltaY: 120 });
  assert.equal(actualEvent.defaultPrevented, true);
  assert.deepEqual(inputs().at(-1), { type: 'wheel', x: 640, y: 400, deltaX: 0, deltaY: 120, modifiers: 0 });

  // Non-finite wheel coordinates and deltas are ignored safely.
  socket.messages.length = 0;
  await wheel(Number.NaN, 400, { deltaY: 50 });
  await wheel(640, 400, { deltaY: Number.NaN });
  assert.equal(inputs().length, 0);
});

test('keyboard scrolling keys and Enter text forward cleanly while controlling', async () => {
  await render(); await control();
  for (const [key, code, keyCode] of [['ArrowDown', 'ArrowDown', 40], ['PageDown', 'PageDown', 34], [' ', 'Space', 32], ['Enter', 'Enter', 13]] as const) {
    await settle(() => image.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, code, keyCode })));
    await settle(() => image.dispatchEvent(new window.KeyboardEvent('keyup', { bubbles: true, cancelable: true, key, code, keyCode })));
  }
  await settle(() => image.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'a', code: 'KeyA', keyCode: 65, ctrlKey: true })));
  const downs = inputs().filter(m => m.type === 'key' && m.action === 'down');
  const ups = inputs().filter(m => m.type === 'key' && m.action === 'up');
  assert.deepEqual(downs.map(({ key, code, keyCode, text }) => ({ key, code, keyCode, text })), [
    { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, text: undefined },
    { key: 'PageDown', code: 'PageDown', keyCode: 34, text: undefined },
    { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
    { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
    { key: 'a', code: 'KeyA', keyCode: 65, text: undefined },
  ]);
  assert.ok(ups.every(m => m.text === undefined), 'keyup never carries text');
});

const editor = () => host.querySelector('[aria-label="Type on computer"]');
const editText = value => settle(() => {
  const field = editor(); assert.ok(field);
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value);
  field.dispatchEvent(new window.Event('input', { bubbles: true }));
});
const submitText = () => settle(() => editor().closest('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
const paste = text => settle(() => {
  const event = new window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
  image.dispatchEvent(event);
});
const clickAt = async (x, y, time, init = {}) => { await pointer('pointerdown', x, y, { ...init, timeStamp: time }); await pointer('pointerup', x, y, { ...init, timeStamp: time + 10 }); await pointer('lostpointercapture', x, y, { ...init, timeStamp: time + 11 }); };
const clickCounts = () => inputs().filter(message => ['down', 'up'].includes(message.action)).map(message => message.clickCount);

test('mouse and touch double/triple clicks retain the same click count on press and release', async () => {
  await render(); await control();
  await clickAt(110, 145, 1000); await clickAt(110, 145, 1200); await clickAt(111, 145, 1400);
  assert.deepEqual(clickCounts(), [1, 1, 2, 2, 3, 3]);
  socket.messages.length = 0;
  await clickAt(110, 145, 3000, { pointerType: 'touch' }); await clickAt(110, 145, 3200, { pointerType: 'touch' });
  assert.deepEqual(clickCounts(), [1, 1, 2, 2]);
});

test('multi-click sequence resets on time, movement, button, drag, cancellation, and tab switch', async () => {
  await render(); await control();
  await clickAt(110, 145, 1000); await clickAt(110, 145, 1200);
  await clickAt(110, 145, 1800); await clickAt(120, 145, 2000);
  await clickAt(120, 145, 2200, { button: 2, buttons: 2 });
  assert.deepEqual(clickCounts(), [1, 1, 2, 2, 1, 1, 1, 1, 1, 1]);
  socket.messages.length = 0;
  await pointer('pointerdown', 120, 145, { timeStamp: 2400, button: 2, buttons: 2 });
  await pointer('pointermove', 140, 145, { timeStamp: 2410, button: 2, buttons: 2 });
  await pointer('pointerup', 140, 145, { timeStamp: 2420, button: 2 });
  await clickAt(140, 145, 2600, { button: 2, buttons: 2 });
  assert.deepEqual(clickCounts(), [2, 2, 1, 1]);
  await pointer('pointerdown', 140, 145, { timeStamp: 2800, button: 2, buttons: 2 });
  await pointer('pointercancel', 140, 145, { timeStamp: 2810 });
  await clickAt(140, 145, 3000, { button: 2, buttons: 2 });
  assert.deepEqual(clickCounts().slice(-4), [2, 2, 1, 1]);
  await settle(() => root.render(h(ComputerScreen, { threadId: 'thread', tabId: 'other-tab', interactive: true })));
  socket = sockets.at(-1); image = host.querySelector('img'); await control();
  await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 })); await decode();
  await clickAt(140, 145, 3200, { button: 2, buttons: 2 }); assert.deepEqual(clickCounts(), [1, 1]);
});

// The counter follows the OS locale (es-ES writes 10.001, en-US 10,001, fr-FR 10 001): never assume the
// machine is en-US. Accept this process's own formatting, or the digits with any grouping separator.
const GROUP = "[.,\\u00a0\\u202f\\u2019' ]?";
const overLimitCount = (text: string) =>
  text.includes(`${(10_001).toLocaleString()} / ${(10_000).toLocaleString()}`) || new RegExp(`10${GROUP}001 / 10${GROUP}000`).test(text);

test('over-limit text stays complete until edited within the server limit, including emoji boundaries', async () => {
  await render(); await control(); const oversized = `${'a'.repeat(9999)}👋`;
  await editText(oversized); await submitText();
  assert.equal(inputs().length, 0); assert.equal(editor().value, oversized);
  assert.equal(editor().getAttribute('aria-invalid'), 'true'); assert.ok(overLimitCount(host.textContent), host.textContent);
  const send = [...host.querySelectorAll('button')].find(button => button.textContent === 'Send'); assert.equal(send.disabled, true);
  const valid = `${'a'.repeat(9998)}👋`; await editText(valid); await submitText();
  assert.deepEqual(inputs(), [{ type: 'text', text: valid }]); assert.equal(editor().value, '');
});

test('direct paste preserves oversized text in the editor rather than sending a truncated value', async () => {
  await render(); await control(); const oversized = `${'a'.repeat(9999)}👋`;
  await paste(oversized); assert.equal(inputs().length, 0); assert.equal(editor().value, oversized);
  await editText('Unsent draft\n'); await paste(oversized);
  assert.equal(editor().value, `Unsent draft\n${oversized}`); assert.equal(inputs().length, 0);
});

test('text remains editable when the socket closes or ownership changes before the next render', async () => {
  await render(); await control(); await editText('Keep this text');
  socket.readyState = 3; await submitText();
  assert.equal(editor().value, 'Keep this text'); assert.equal(inputs().length, 0);
  socket.readyState = 1;
  await act(async () => {
    socket.receive({ type: 'control', canOperate: true, controller: 'another-viewer', generation: 2, dialog: null });
    editor().closest('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
  });
  assert.equal(editor().value, 'Keep this text'); assert.equal(inputs().length, 0);
  await control(); await submitText(); assert.deepEqual(inputs(), [{ type: 'text', text: 'Keep this text' }]);
});

test('socket send failures preserve the complete draft and rejected direct paste', async () => {
  await render(); await control(); await editText('Keep\nthis 👋');
  const send = socket.send; socket.send = () => { throw new Error('Socket unavailable'); };
  await submitText(); assert.equal(editor().value, 'Keep\nthis 👋'); assert.equal(inputs().length, 0);
  assert.match(host.textContent, /Text wasn't sent/);
  await paste(' plus pasted text'); assert.equal(editor().value, 'Keep\nthis 👋 plus pasted text'); assert.equal(inputs().length, 0);
  socket.send = send; await submitText();
  assert.deepEqual(inputs(), [{ type: 'text', text: 'Keep\nthis 👋 plus pasted text' }]); assert.equal(editor().value, '');
});

test('browser address navigation requires ownership and validates the URL without losing edits', async () => {
  await render();
  assert.equal(host.querySelector('[aria-label="Browser address"]'), null);
  await control();
  const address = host.querySelector('[aria-label="Browser address"]');
  const edit = value => settle(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(address), 'value').set.call(address, value);
    address.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  const submit = () => settle(() => address.closest('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
  await edit('javascript:alert(1)'); await submit();
  assert.equal(inputs().length, 0); assert.equal(address.value, 'javascript:alert(1)'); assert.equal(address.getAttribute('aria-invalid'), 'true');
  await edit('example.test/path'); await submit();
  assert.deepEqual(inputs(), [{ type: 'navigate', url: 'https://example.test/path' }]);
  socket.messages.length = 0;
  await act(async () => {
    socket.receive({ type: 'control', canOperate: true, controller: 'another-viewer', generation: 2 });
    address.closest('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await flush();
  });
  assert.equal(inputs().length, 0);
});

test('mouse moves coalesce to the newest per animation frame and always land before presses, releases, keys and wheel', async () => {
  const origRaf = globalThis.requestAnimationFrame, origCaf = globalThis.cancelAnimationFrame;
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRaf = 1;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { const id = nextRaf++; rafQueue.set(id, cb); return id; }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => { rafQueue.delete(id); }) as typeof cancelAnimationFrame;
  const flushRaf = () => settle(() => { const pending = [...rafQueue.values()]; rafQueue.clear(); for (const cb of pending) cb(16); });
  const summary = () => inputs().map(({ type, action, x, buttons, button }) => type === 'mouse' ? `${action}:${x}:${buttons}${action === 'move' ? '' : `:${button}`}` : type === 'key' ? `key-${action}` : type);
  try {
    await render(); await control();
    // Hover: three moves in one frame send only the last, once the frame runs.
    await pointer('pointermove', 60, 145); await pointer('pointermove', 85, 145); await pointer('pointermove', 110, 145);
    assert.deepEqual(inputs(), []);
    await flushRaf();
    assert.deepEqual(summary(), ['move:320:0']);
    await flushRaf();
    assert.equal(inputs().length, 1, 'no repeat once flushed');
    // A press sends the pending move first, at the place the pointer stopped.
    socket.messages.length = 0;
    await pointer('pointermove', 210, 145); await pointer('pointerdown', 210, 145);
    assert.deepEqual(summary(), ['move:640:0', 'down:640:1:left']);
    // Drag moves coalesce too; a second button mid-drag flushes the move before its own press.
    await pointer('pointermove', 240, 145, { buttons: 1 }); await pointer('pointermove', 260, 145, { buttons: 1 });
    assert.equal(inputs().length, 2);
    await pointer('pointermove', 270, 145, { buttons: 3 });
    assert.deepEqual(summary().slice(2), ['move:800:1', 'down:832:3:right']);
    await flushRaf();
    assert.deepEqual(summary().slice(4), ['move:832:3']);
    await pointer('pointermove', 290, 145, { buttons: 3 });
    await pointer('pointerup', 290, 145);
    assert.deepEqual(summary().slice(5), ['move:896:3', 'up:896:2:left', 'up:896:0:right']);
    // Keys and wheel flush a pending move ahead of themselves.
    socket.messages.length = 0;
    await pointer('pointermove', 110, 145);
    await settle(() => image.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'a', code: 'KeyA', keyCode: 65 })));
    await settle(() => image.dispatchEvent(new window.KeyboardEvent('keyup', { bubbles: true, cancelable: true, key: 'a', code: 'KeyA', keyCode: 65 })));
    assert.deepEqual(summary(), ['move:320:0', 'key-down', 'key-up']);
    socket.messages.length = 0;
    await pointer('pointermove', 210, 145); await wheel(210, 145, { deltaY: 10 });
    await flushRaf();
    assert.deepEqual(summary(), ['move:640:0', 'wheel']);
    // Losing control, blur and unmount drop a pending move without sending it.
    socket.messages.length = 0;
    await pointer('pointermove', 110, 145); await control('agent'); await flushRaf();
    assert.deepEqual(inputs(), []);
    await control();
    await pointer('pointermove', 110, 145);
    await settle(() => image.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })));
    await flushRaf();
    assert.deepEqual(inputs(), []);
    await pointer('pointermove', 110, 145);
    await settle(() => root.unmount()); await flushRaf();
    assert.deepEqual(inputs(), []);
    root = createRoot(host);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
  }
});

test('take control and hand back on the same tab keep the last frame dimmed, never claim from a watcher, and clear typed state', async () => {
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  let seq = 0;
  URL.createObjectURL = () => `blob:keep-${++seq}`; URL.revokeObjectURL = () => {};
  const screen = (props: Record<string, unknown>) => settle(() => root.render(h(ComputerScreen, { threadId: 'thread', tabId: 'tab', url: 'https://start.test/', ...props })));
  const interactiveParam = value => new URL(value.url).searchParams.get('interactive');
  try {
    await screen({ interactive: false });
    const watcher = sockets.at(-1); image = host.querySelector('img');
    assert.equal(interactiveParam(watcher), 'false');
    await settle(() => watcher.onmessage({ data: new Blob(['frame'], { type: 'image/jpeg' }) }));
    await settle(() => image.onload());
    assert.ok(!image.className.includes('opacity-0')); assert.ok(!image.className.includes('opacity-40'));
    // Take control: same image, same frame, dimmed while the controlling feed connects.
    await screen({ interactive: true });
    socket = sockets.at(-1);
    assert.notEqual(socket, watcher); assert.equal(watcher.readyState, 3); assert.deepEqual(watcher.messages, [{ type: 'ack' }]);
    assert.equal(interactiveParam(socket), 'true');
    assert.equal(host.querySelector('img'), image); assert.equal(image.src, 'blob:keep-1');
    assert.ok(image.className.includes('opacity-40')); assert.ok(!image.className.includes('opacity-0'));
    assert.equal(host.querySelector('[role="status"]'), null, 'no spinner over a kept frame');
    await control();
    await editText('Unsent draft');
    const address = host.querySelector('[aria-label="Browser address"]');
    await settle(() => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(address), 'value').set.call(address, 'javascript:x'); address.dispatchEvent(new window.Event('input', { bubbles: true })); });
    await settle(() => address.closest('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
    assert.ok(host.querySelector('[role="alert"]'));
    // Hand back: the frame stays, the watcher reconnects read-only, and nothing typed survives.
    await screen({ interactive: false });
    assert.equal(socket.messages.at(-1).type, 'releaseControl');
    const back = sockets.at(-1);
    assert.equal(interactiveParam(back), 'false'); assert.deepEqual(back.messages, []);
    assert.equal(host.querySelector('img'), image); assert.ok(!image.className.includes('opacity-0'));
    assert.equal(host.querySelector('[role="alert"]'), null);
    await screen({ interactive: true }); socket = sockets.at(-1); await control();
    assert.equal(editor().value, '');
    assert.equal(host.querySelector('[aria-label="Browser address"]').value, 'https://start.test/');
    // Another tab never shows this tab's frame.
    await screen({ interactive: true, tabId: 'other' });
    assert.ok(host.querySelector('img').className.includes('opacity-0'));
  } finally { URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

test('pointer input waits for this socket’s viewport and a decoded frame drawn at the page’s current size; keys and the kept frame do not', async () => {
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  let seq = 0;
  URL.createObjectURL = () => `blob:ready-${++seq}`; URL.revokeObjectURL = () => {};
  const screen = (interactive: boolean) => settle(() => root.render(h(ComputerScreen, { threadId: 'thread', tabId: 'tab', interactive })));
  const fit = () => {
    image = host.querySelector('img');
    image.getBoundingClientRect = () => ({ left: 10, top: 20, width: 400, height: 400 });
    Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 1600 });
    Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 1000 });
  };
  const click = async () => { await pointer('pointerdown', 110, 145); await pointer('pointerup', 110, 145); };
  const clicks = () => inputs().filter(message => message.type === 'mouse').map(({ action, x, y }) => `${action}:${x}:${y}`);
  try {
    // A watcher's frame stays on screen through take control, but it maps nothing for the new socket.
    await screen(false); fit();
    const watcher = sockets.at(-1);
    await settle(() => watcher.receive({ type: 'viewport', width: 1280, height: 800 })); await decode(watcher);
    await screen(true); fit(); socket = sockets.at(-1);
    assert.ok(image.naturalWidth > 0 && !image.className.includes('opacity-0'), 'the kept frame still shows');
    await control();
    await click();
    assert.deepEqual(clicks(), [], 'control alone, over a kept frame, sends no pointer input');
    await settle(() => image.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'a', code: 'KeyA', keyCode: 65 })));
    await settle(() => image.dispatchEvent(new window.KeyboardEvent('keyup', { bubbles: true, cancelable: true, key: 'a', code: 'KeyA', keyCode: 65 })));
    assert.deepEqual(inputs().map(message => `${message.type}:${message.action}`), ['key:down', 'key:up'], 'keys need no frame');
    socket.messages.length = 0;
    // A frame before the viewport: still waits for the viewport. A different size then waits for a frame at it.
    await decode();
    await click();
    assert.deepEqual(clicks(), []);
    await settle(() => socket.receive({ type: 'viewport', width: 1000, height: 500 }));
    await click();
    assert.deepEqual(clicks(), [], 'a frame drawn before the size changed maps nothing');
    Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 1000 });
    Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 500 });
    await decode();
    await click();
    assert.deepEqual(clicks(), ['down:250:63', 'up:250:63']);
    // A Fit resize to another shape reports the new size before its frame arrives: nothing lands through the old frame.
    socket.messages.length = 0;
    await settle(() => socket.receive({ type: 'viewport', width: 600, height: 600 }));
    await click(); await wheel(110, 145, { deltaY: 10 });
    assert.deepEqual(inputs(), []);
    Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 1000 });
    Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 1000 });
    await decode();
    await click();
    assert.deepEqual(clicks(), ['down:150:188', 'up:150:188']);
    // A frame drawn at the new size can arrive before its viewport message; a static page may send no other.
    socket.messages.length = 0;
    Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 1600 });
    Object.defineProperty(image, 'naturalHeight', { configurable: true, value: 1000 });
    await decode();
    await settle(() => socket.receive({ type: 'viewport', width: 800, height: 500 }));
    await click();
    assert.deepEqual(clicks(), ['down:200:100', 'up:200:100']);
    // The same shape at another size is another layout: nothing lands until a frame drawn at it decodes.
    socket.messages.length = 0;
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await click();
    assert.deepEqual(clicks(), [], 'a frame of the same shape drawn at the old size maps nothing');
    await decode();
    await click();
    assert.deepEqual(clicks(), ['down:320:160', 'up:320:160']);
  } finally { URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

test('a frame that arrived before a size change and decodes after it maps nothing; an unchanged size keeps input ready', async () => {
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  let seq = 0;
  URL.createObjectURL = () => `blob:fresh-${++seq}`; URL.revokeObjectURL = () => {};
  const click = async () => { await pointer('pointerdown', 110, 145); await pointer('pointerup', 110, 145); };
  const clicks = () => inputs().filter(message => message.type === 'mouse').map(({ action, x, y }) => `${action}:${x}:${y}`);
  const natural = (width: number, height: number) => {
    Object.defineProperty(image, 'naturalWidth', { configurable: true, value: width });
    Object.defineProperty(image, 'naturalHeight', { configurable: true, value: height });
  };
  try {
    await render(); await control();
    await click();
    assert.deepEqual(clicks(), ['down:320:160', 'up:320:160']);
    // An old 1600x1000 frame is still decoding when T3 reports 600x600: its late decode maps nothing.
    socket.messages.length = 0;
    await settle(() => socket.onmessage({ data: new Blob(['old'], { type: 'image/jpeg' }) }));
    await settle(() => socket.receive({ type: 'viewport', width: 600, height: 600 }));
    await settle(() => image.onload());
    await click(); await wheel(110, 145, { deltaY: 10 });
    assert.deepEqual(inputs().filter(message => message.type !== 'ack'), [], 'the late old-size decode stays gated');
    // A frame that arrived after the report was drawn at the new size.
    natural(1000, 1000);
    await decode();
    await click();
    assert.deepEqual(clicks(), ['down:150:188', 'up:150:188']);
    // 1280x800 to 640x400 keeps the shape but lays the page out again: gated until a replacement decodes.
    socket.messages.length = 0;
    natural(1600, 1000);
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await decode();
    await click();
    assert.deepEqual(clicks(), ['down:320:160', 'up:320:160']);
    socket.messages.length = 0;
    await settle(() => socket.receive({ type: 'viewport', width: 640, height: 400 }));
    await click();
    assert.deepEqual(clicks(), [], 'same shape, new size: no click through the old frame');
    await decode();
    await click();
    assert.deepEqual(clicks(), ['down:160:80', 'up:160:80']);
    // A report of the size the page already has changes nothing: input stays ready at once.
    socket.messages.length = 0;
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await decode();
    socket.messages.length = 0;
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await click();
    assert.deepEqual(clicks(), ['down:320:160', 'up:320:160']);
    // A resized square frame arriving BEFORE its viewport report must not map clicks through the old 1280x800 coordinates.
    socket.messages.length = 0;
    natural(1000, 1000);
    await decode();
    await click();
    assert.deepEqual(clicks(), [], 'mismatched frame before viewport report stays gated');
    await settle(() => socket.receive({ type: 'viewport', width: 600, height: 600 }));
    await click();
    assert.deepEqual(clicks(), ['down:150:188', 'up:150:188'], 'unlocks immediately with new coordinates once report arrives');
    // Static-page same-aspect resize: early replacement frame beats viewport and no further frame arrives.
    // Clicks wait briefly for a newer frame, then unlock instead of deadlocking forever.
    socket.messages.length = 0;
    natural(1600, 1000);
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    await decode();
    socket.messages.length = 0;
    await settle(() => socket.receive({ type: 'viewport', width: 640, height: 400 }));
    await click();
    assert.deepEqual(clicks(), [], 'same-aspect resize stays gated right after report');
    await new Promise(resolve => setTimeout(resolve, 420));
    await click();
    assert.deepEqual(clicks(), ['down:160:80', 'up:160:80'], 'static same-aspect page unlocks after settle instead of deadlocking');
    // A wrong-aspect frame never unlocks on settle.
    socket.messages.length = 0;
    await settle(() => socket.receive({ type: 'viewport', width: 600, height: 600 }));
    await new Promise(resolve => setTimeout(resolve, 420));
    await click();
    assert.deepEqual(clicks(), [], 'wrong-aspect frame stays gated even after settle');
  } finally { URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

test('a decode that finishes after the socket closed keeps the failure and its Reconnect button', async () => {
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:late'; URL.revokeObjectURL = () => {};
  const reconnect = () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Reconnect browser');
  try {
    await render(true, {}, false); await control();
    await settle(() => socket.onmessage({ data: new Blob(['frame'], { type: 'image/jpeg' }) }));
    await settle(() => socket.close());
    assert.ok(reconnect(), 'the closed socket shows Reconnect');
    await settle(() => image.onload?.());
    assert.ok(reconnect(), 'the late decode does not hide it');
    assert.ok(image.className.includes('opacity-40'), 'the frame shows dimmed, not live');
  } finally { URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

test('wheel and moves keep their order: move, wheel, move, and a wheel mid-drag lands before a button change', async () => {
  const origRaf = globalThis.requestAnimationFrame, origCaf = globalThis.cancelAnimationFrame;
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRaf = 1;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { const id = nextRaf++; rafQueue.set(id, cb); return id; }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => { rafQueue.delete(id); }) as typeof cancelAnimationFrame;
  const flushRaf = () => settle(() => { const pending = [...rafQueue.values()]; rafQueue.clear(); for (const cb of pending) cb(16); });
  const summary = () => inputs().map(({ type, action, x, buttons, button, deltaY }) => type === 'mouse' ? `${action}:${x}:${buttons}${action === 'move' ? '' : `:${button}`}` : `${type}:${deltaY}`);
  try {
    await render(); await control();
    await pointer('pointermove', 60, 145); await wheel(110, 145, { deltaY: 10 }); await pointer('pointermove', 210, 145);
    assert.deepEqual(summary(), ['move:160:0', 'wheel:10'], 'each flushes the other on arrival');
    await flushRaf();
    assert.deepEqual(summary(), ['move:160:0', 'wheel:10', 'move:640:0']);
    // Mid drag: a wheel between moves, then a second button, then the drag goes on.
    socket.messages.length = 0;
    await pointer('pointerdown', 210, 145);
    await pointer('pointermove', 240, 145, { buttons: 1 });
    await wheel(240, 145, { deltaY: 20 });
    await pointer('pointermove', 250, 145, { buttons: 3 });
    assert.deepEqual(summary(), ['down:640:1:left', 'move:736:1', 'wheel:20', 'down:768:3:right']);
    await flushRaf();
    await pointer('pointerup', 250, 145);
    assert.deepEqual(summary().slice(4), ['move:768:3', 'up:768:2:left', 'up:768:0:right']);
    assert.equal(rafQueue.size, 0);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
  }
});

test('StrictMode’s double effect closes its first controlling socket before the second opens, and still releases on unmount', async () => {
  const interactiveSockets = () => sockets.filter(item => new URL(item.url).searchParams.get('interactive') === 'true');
  await settle(() => root.render(h(StrictMode, null, h(ComputerScreen, { threadId: 'thread', tabId: 'strict', interactive: true }))));
  await settle(() => {});
  assert.equal(interactiveSockets().length, 2);
  const [first, second] = interactiveSockets();
  assert.equal(first.readyState, 3); assert.equal(second.readyState, 1);
  assert.deepEqual(first.messages, [], 'the discarded socket never asks for control or releases it');
  assert.equal(second.unclosedAtOpen, 0, 'the second opened only after the first had closed');
  socket = second;
  await control('unclaimed');
  assert.deepEqual(second.messages, [{ type: 'takeControl' }]);
  await control();
  await settle(() => root.unmount());
  assert.equal(second.messages.at(-1).type, 'releaseControl'); assert.equal(second.readyState, 3);
  root = createRoot(host);
  // Watching never waits on anything.
  sockets.length = 0;
  await settle(() => root.render(h(StrictMode, null, h(ComputerScreen, { threadId: 'thread', tabId: 'strict', interactive: false }))));
  assert.equal(sockets.length, 2); assert.equal(sockets[0].readyState, 3); assert.equal(sockets[1].readyState, 1);
  assert.equal(new URL(sockets[1].url).searchParams.get('interactive'), 'false');
});

test('a viewport change drops queued rAF mouse moves and wheels so stale coordinates are never sent', async () => {
  const origRaf = globalThis.requestAnimationFrame, origCaf = globalThis.cancelAnimationFrame;
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRaf = 1;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { const id = nextRaf++; rafQueue.set(id, cb); return id; }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => { rafQueue.delete(id); }) as typeof cancelAnimationFrame;
  const flushRaf = () => settle(() => { const pending = [...rafQueue.values()]; rafQueue.clear(); for (const cb of pending) cb(16); });
  try {
    await render(); await control();
    // Queue a mouse move mapped against the 1280x800 viewport, then shrink the viewport before rAF fires.
    await pointer('pointermove', 210, 145);
    assert.equal(rafQueue.size, 1);
    await settle(() => socket.onmessage({ data: JSON.stringify({ type: 'viewport', width: 320, height: 200 }) }));
    assert.equal(rafQueue.size, 0, 'queued rAF move is cancelled when viewport size changes');
    await flushRaf();
    assert.deepEqual(inputs(), [], 'no stale coordinates sent after resize');
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
  }
});
