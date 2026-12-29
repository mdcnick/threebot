import assert from 'node:assert/strict';
import { test, after, beforeEach } from 'node:test';
import { buildOnce, entryChunk } from './support.mts';
import { fileURLToPath } from 'node:url';

// The real store and thread stream handling, with a scripted T3 stream and a controllable frame clock.
globalThis.localStorage = { getItem: () => null, setItem() {} } as unknown as Storage;
globalThis.location = new URL('http://thread-streaming.test') as unknown as Location;
globalThis.window = { setInterval() {}, clearInterval() {}, setTimeout: () => 0, addEventListener() {} } as unknown as typeof window;
globalThis.document = { addEventListener() {}, visibilityState: 'visible' } as unknown as Document;

const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', plugins: [{ name: 'thread-streaming', resolveId: (id) => id.endsWith('virtual:thread-streaming') ? '\0thread-streaming' : undefined, load: (id) => id === '\0thread-streaming' ? `export * from ${JSON.stringify(src + 'store.ts')}; export { PREFETCH_HOLD_MS, flushCache } from ${JSON.stringify(src + 'store/threadsSlice.ts')}; export { readView } from ${JSON.stringify(src + 'lib/threadCache.ts')}; export { prefetchIntent, HOVER_INTENT_MS } from ${JSON.stringify(src + 'lib/prefetchIntent.ts')}; export { t3 } from ${JSON.stringify(src + 'lib/t3.ts')}; export { api } from ${JSON.stringify(src + 'lib/api.ts')};` : undefined }], ssr: { noExternal: true }, build: { ssr: 'virtual:thread-streaming', write: false } });
const app = await import(`data:text/javascript;base64,${Buffer.from(entryChunk(bundle).code).toString('base64')}`);
const { useApp, t3, api, watchThread, prefetchBotThread, flushThreadItems, readView, prefetchIntent, HOVER_INTENT_MS, PREFETCH_HOLD_MS } = app;

const streams = new Map<string, { receive: (it: unknown) => void; cancelled: boolean; fail: (error: Error) => void }>();
let opened: string[] = [];
const metaCalls: string[] = [];
t3.onState = () => () => {};
t3.onReconnect = () => () => {};
t3.connect = () => {};
t3.stream = (tag: string, payload: { threadId?: string }, receive: (it: unknown) => void) => {
  let fail = (_error: Error) => {};
  const done = new Promise<void>((_resolve, reject) => { fail = reject; });
  const stream = { receive, cancelled: false, fail: (error: Error) => fail(error) };
  if (tag === 'orchestration.subscribeThread') { streams.set(payload.threadId!, stream); opened.push(payload.threadId!); }
  return { cancel() { stream.cancelled = true; }, done, live: () => !stream.cancelled };
};
t3.call = async () => ({ providers: [] });
api.session = async () => ({ authenticated: true });
api.config = async () => ({}); api.settings = async () => ({}); api.bots = async () => []; api.botIdentities = async () => [];
globalThis.fetch = async () => Response.json([]);
await app.boot();
api.threadMeta = async (threadId: string) => { metaCalls.push(threadId); return { reactions: {}, voiceCalls: [] }; };
after(() => { t3.stream = () => ({ cancel() {}, done: new Promise(() => {}), live: () => false }); });

// One frame clock for every test: frames run only when a test says so.
let frames: (() => void)[] = [];
globalThis.requestAnimationFrame = ((callback: () => void) => frames.push(callback)) as unknown as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame = ((id: number) => { frames[id - 1] = () => {}; }) as unknown as typeof cancelAnimationFrame;
const runFrame = () => { const due = frames; frames = []; for (const frame of due) frame(); };

const shell = (id: string) => ({ id, title: id, status: 'running', lineage: { parentThreadId: null, rootThreadId: id }, updatedAt: '2026-01-01T00:00:00Z' });
const delta = (id: string, text: string) => ({ kind: 'event', event: { type: 'turn-item.updated', payload: { id, threadId: 'root', runId: 'run-1', type: 'assistant_message', status: 'inProgress', streaming: true, ordinal: 1, text, updatedAt: '2026-01-01T00:00:00Z' } } });
const run = (status: string) => ({ kind: 'event', event: { type: 'run.updated', payload: { id: 'run-1', ordinal: 1, status, createdAt: '2026-01-01T00:00:00Z' } } });
const snapshot = (items: unknown[]) => ({ kind: 'snapshot', snapshotSequence: 1, projection: { thread: shell('root'), turnItems: items, runs: [], runtimeRequests: [], subagents: [] } });
function countUpdates() {
  let count = 0;
  const stop = useApp.subscribe((state: { threadData: unknown }, previous: { threadData: unknown }) => { if (state.threadData !== previous.threadData) count++; });
  return { get count() { return count; }, stop };
}

beforeEach(() => { flushThreadItems(); frames = []; useApp.setState({ threadData: {}, offline: false }); });

test('a burst of streaming deltas lands as one store update per frame', () => {
  const stop = watchThread('root');
  streams.get('root')!.receive(snapshot([]));
  const updates = countUpdates();
  for (let i = 1; i <= 50; i++) streams.get('root')!.receive(delta('m1', 'x'.repeat(i)));
  streams.get('root')!.receive(delta('m2', 'second'));
  assert.equal(updates.count, 0, 'nothing commits between frames');
  assert.equal(frames.length, 1, 'one frame is asked for, however many deltas arrive');
  runFrame();
  assert.equal(updates.count, 1, '51 deltas, one update');
  const items = useApp.getState().threadData.root.items;
  assert.equal(items.m1.text, 'x'.repeat(50), 'the latest delta of each item wins');
  assert.equal(items.m2.text, 'second');
  runFrame();
  assert.equal(updates.count, 1, 'an empty frame commits nothing');
  updates.stop();
  stop();
});

test('a run finishing lands pending deltas first, at once and in order', () => {
  const stop = watchThread('root');
  streams.get('root')!.receive(snapshot([]));
  const seen: [string | undefined, string | undefined][] = [];
  const unsubscribe = useApp.subscribe((state: { threadData: Record<string, { items: Record<string, { text: string }>; runs: Record<string, { status: string }> }> }) => {
    const data = state.threadData.root;
    seen.push([data?.items.m1?.text, data?.runs['run-1']?.status]);
  });
  streams.get('root')!.receive(delta('m1', 'Final answer'));
  streams.get('root')!.receive(run('completed'));
  // No frame has run: the run's end did not wait for one.
  assert.deepEqual(seen, [['Final answer', undefined], ['Final answer', 'completed']], 'the text lands before the run ends, never after');
  unsubscribe();
  stop();
});

test('a snapshot, a request, leaving the chat and saving all land pending deltas immediately', () => {
  let stop = watchThread('root');
  streams.get('root')!.receive(snapshot([]));
  streams.get('root')!.receive(delta('m1', 'before snapshot'));
  streams.get('root')!.receive(snapshot([{ id: 'm9', type: 'assistant_message', ordinal: 9, text: 'fresh', updatedAt: '2026-01-01T00:00:00Z' }]));
  assert.deepEqual(Object.keys(useApp.getState().threadData.root.items), ['m9'], 'the snapshot replaces what came before it, not the other way round');
  streams.get('root')!.receive(delta('m9', 'fresh and more'));
  streams.get('root')!.receive({ kind: 'event', event: { type: 'runtime-request.updated', payload: { id: 'r1', status: 'pending' } } });
  assert.equal(useApp.getState().threadData.root.items.m9.text, 'fresh and more', 'a runtime request lands the text before it');
  streams.get('root')!.receive(delta('m9', 'last words'));
  stop();
  assert.equal(useApp.getState().threadData.root.items.m9.text, 'last words', 'unsubscribing does not drop the last delta');
  stop = watchThread('root');
  streams.get('root')!.receive(delta('m9', 'saved'));
  app.flushCache();
  assert.equal(useApp.getState().threadData.root.items.m9.text, 'saved', 'saving the copy saves the latest text');
  stop();
});

test('without animation frames (a hidden tab) a timer still lands the deltas', async () => {
  const stop = watchThread('root');
  streams.get('root')!.receive(snapshot([]));
  streams.get('root')!.receive(delta('m1', 'hidden tab'));
  assert.equal(useApp.getState().threadData.root.items.m1, undefined);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(useApp.getState().threadData.root.items.m1.text, 'hidden tab');
  frames = [];
  stop();
});

test('prefetching a Bot opens its conversation once, skips what is open or offline, and lets go later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  opened = []; metaCalls.length = 0;
  const bot = { slug: 'ada', name: 'Ada', mainThreadId: 'ada-main' };
  assert.equal(prefetchBotThread(bot), true);
  assert.equal(prefetchBotThread(bot), false, 'a second hover reuses the first prefetch');
  assert.deepEqual(opened, ['ada-main'], 'one stream');
  void app.loadThreadMeta('ada-main');
  assert.deepEqual(metaCalls, ['ada-main'], 'one metadata read, though the opening chat asks again while it is in flight');
  // Opening the chat takes the same stream; the prefetch letting go leaves it open.
  const stopChat = watchThread('ada-main');
  assert.deepEqual(opened, ['ada-main'], 'the click finds the stream already open');
  t.mock.timers.tick(PREFETCH_HOLD_MS);
  assert.equal(streams.get('ada-main')!.cancelled, false, 'the open chat keeps it');
  assert.equal(prefetchBotThread(bot), false, 'an open chat needs no prefetch');
  stopChat();
  assert.equal(streams.get('ada-main')!.cancelled, true);
  // Unopened: the prefetch lets go on its own.
  const other = { slug: 'bo', name: 'Bo', mainThreadId: 'bo-main' };
  assert.equal(prefetchBotThread(other), true);
  t.mock.timers.tick(PREFETCH_HOLD_MS);
  assert.equal(streams.get('bo-main')!.cancelled, true, 'an unopened prefetch is released');
  useApp.setState({ offline: true });
  assert.equal(prefetchBotThread({ slug: 'cy', name: 'Cy', mainThreadId: 'cy-main' }), false, 'offline fetches nothing');
  assert.equal(prefetchBotThread({ slug: 'new', name: 'New', mainThreadId: null }), false, 'a Bot without a conversation has nothing to fetch');
  assert.deepEqual(opened, ['ada-main', 'bo-main']);
});

test('hover intent waits a moment, a pass-over fetches nothing and a touch fetches at once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let starts = 0;
  const intent = prefetchIntent(() => starts++);
  intent.enter('mouse');
  t.mock.timers.tick(HOVER_INTENT_MS - 1);
  intent.leave();
  t.mock.timers.tick(HOVER_INTENT_MS);
  assert.equal(starts, 0, 'passing over a row is not intent');
  intent.enter('mouse');
  intent.enter('mouse');
  t.mock.timers.tick(HOVER_INTENT_MS);
  assert.equal(starts, 1, 'resting on it is, once');
  intent.enter('touch');
  t.mock.timers.tick(HOVER_INTENT_MS);
  assert.equal(starts, 1, 'a touch pointer entering waits for the touch itself');
  intent.touch();
  assert.equal(starts, 2, 'a touch starts at once');
});

test('opening a Bot from the sidebar lands its pending streamed text at once', () => {
  const stop = watchThread('root');
  streams.get('root')!.receive(snapshot([]));
  streams.get('root')!.receive(delta('m1', 'streamed before the switch'));
  app.select('someone-else');
  assert.equal(useApp.getState().threadData.root.items.m1.text, 'streamed before the switch', 'no frame needed');
  stop();
});

test('a prefetch skips linked-only machines and fails quietly; an opened chat still reports failures', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  useApp.setState({ machines: [{ environmentId: 'env-linked', label: 'Linked', local: false, route: 'linked', status: 'online', lastSeenAt: null }] });
  opened = [];
  assert.equal(prefetchBotThread({ slug: 'far', name: 'Far', mainThreadId: 'far-main', environmentId: 'env-linked' }), false);
  assert.deepEqual(opened, [], 'nothing is streamed from a machine the app only links to');
  useApp.setState({ machines: [], toast: null });
  assert.equal(prefetchBotThread({ slug: 'dee', name: 'Dee', mainThreadId: 'dee-main' }), true);
  streams.get('dee-main')!.fail(new Error('stream broke'));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(useApp.getState().toast, null, 'a hover that fails says nothing');
  assert.notEqual(useApp.getState().threadData['dee-main']?.loaded, true, 'and paints nothing as loaded');
  const failed = streams.get('dee-main');
  const stopChat = watchThread('dee-main');
  assert.notEqual(streams.get('dee-main'), failed, 'opening the chat subscribes afresh');
  t.mock.timers.tick(PREFETCH_HOLD_MS);
  assert.equal(streams.get('dee-main')!.cancelled, false, "the failed prefetch letting go leaves the chat's stream alone");
  stopChat();
  const stop = watchThread('eve-main');
  streams.get('eve-main')!.fail(new Error('chat stream broke'));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(useApp.getState().toast, 'chat stream broke', 'an opened chat still says so');
  stop();
});

test('synchronized clears stale state and flushes replayed async question events in either arrival order', () => {
  let stop = watchThread('root');
  streams.get('root')!.receive(snapshot([]));
  // Simulate cached/stale state before a sequence-based reconnect replay.
  useApp.setState((s: { threadData: Record<string, Record<string, unknown>> }) => ({
    threadData: { ...s.threadData, root: { ...s.threadData.root, stale: true } },
  }));
  stop();

  stop = watchThread('root');
  // Order 1: turn-item.updated arrives before runtime-request.updated during replay.
  streams.get('root')!.receive({
    kind: 'event',
    sequence: 2,
    event: { type: 'turn-item.updated', payload: { id: 'q1', threadId: 'root', runId: 'run-1', type: 'user_input_request', status: 'completed', responseMode: 'message', requestId: 'req-1', ordinal: 2, updatedAt: '2026-01-01T00:00:01Z' } },
  });
  streams.get('root')!.receive({
    kind: 'event',
    sequence: 3,
    event: { type: 'runtime-request.updated', payload: { id: 'req-1', kind: 'user_input', status: 'pending', responseCapability: { type: 'message' } } },
  });
  // Order 2: runtime-request.updated arrives before turn-item.updated, followed by synchronized.
  streams.get('root')!.receive({
    kind: 'event',
    sequence: 4,
    event: { type: 'runtime-request.updated', payload: { id: 'req-2', kind: 'user_input', status: 'pending', responseCapability: { type: 'message' } } },
  });
  streams.get('root')!.receive({
    kind: 'event',
    sequence: 5,
    event: { type: 'turn-item.updated', payload: { id: 'q2', threadId: 'root', runId: 'run-1', type: 'user_input_request', status: 'completed', responseMode: 'message', requestId: 'req-2', ordinal: 3, updatedAt: '2026-01-01T00:00:02Z' } },
  });
  streams.get('root')!.receive({ kind: 'synchronized' });

  const data = useApp.getState().threadData.root;
  assert.equal(data.loaded, true);
  assert.equal(data.loadError, false);
  assert.equal(data.stale, false, 'synchronized marks replayed thread live');
  assert.equal(data.items.q1?.requestId, 'req-1');
  assert.equal(data.items.q2?.requestId, 'req-2');
  assert.equal(data.requests['req-1']?.status, 'pending');
  assert.equal(data.requests['req-2']?.status, 'pending');
  stop();
});

test('saved bounded view persists and restores offWindowItemIds across cache hydration', async () => {
  const stop = watchThread('cached-offwindow');
  streams.get('cached-offwindow')!.receive({
    kind: 'snapshot',
    snapshotSequence: 10,
    historyCursor: 'c1',
    hasMoreHistory: true,
    projection: {
      thread: shell('cached-offwindow'),
      visibleTurnItems: [{ item: { id: 'm3', runId: 'run-3', ordinal: 3, type: 'assistant_message', status: 'completed', text: 'Recent' } }],
      turnItems: [{ id: 'q1', runId: 'run-1', ordinal: 1, type: 'user_input_request', status: 'completed', responseMode: 'message', requestId: 'req-1' }],
      runtimeRequests: [{ id: 'req-1', kind: 'user_input', status: 'pending', responseCapability: { type: 'message' } }],
      runs: [{ id: 'run-1', ordinal: 1, status: 'completed' }, { id: 'run-3', ordinal: 3, status: 'running' }],
      subagents: [],
    },
  });
  app.flushCache();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const saved = await readView('cached-offwindow');
  assert.deepEqual(saved?.offWindowItemIds, ['q1']);
  stop();

  // Reopen with empty in-memory threadData so hydrateThread paints from cache.
  useApp.setState({ threadData: {} });
  const stop2 = watchThread('cached-offwindow');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const hydrated = useApp.getState().threadData['cached-offwindow'];
  assert.equal(hydrated?.stale, true);
  assert.deepEqual(hydrated?.offWindowItemIds, ['q1']);
  stop2();
});
