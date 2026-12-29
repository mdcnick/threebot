import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { buildOnce, entryChunk } from './support.mts';
import { fileURLToPath } from "node:url";

globalThis.localStorage = { getItem: () => null, setItem() {} } as unknown as Storage;
globalThis.location = new URL('http://thread-state.test') as unknown as Location;
globalThis.window = { setInterval() {}, clearInterval() {} } as unknown as typeof window;
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', plugins: [{ name: 'thread-state',
  resolveId: id => id.endsWith('virtual:thread-state') ? '\0thread-state' : undefined,
  load: id => id === '\0thread-state' ? `export * from ${JSON.stringify(src + 'store.ts')}; export { loadedRunFloor, supplementSubagents } from ${JSON.stringify(src + 'lib/threadFamily.ts')}; export { t3 } from ${JSON.stringify(src + 'lib/t3.ts')}; export { api } from ${JSON.stringify(src + 'lib/api.ts')};` : undefined,
}], ssr: { noExternal: true }, build: { ssr: 'virtual:thread-state', write: false } });
const entry = entryChunk(bundle);
const { boot, useApp, t3, api, loadThreadFamily, loadOlderMessages, watchThread, conversationStatus, botStatus, botThreadStatus, loadedRunFloor, supplementSubagents } = await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString('base64')}`);
const streams = new Map(); const payloads = new Map(); let reconnect;
t3.onState = () => () => {};
t3.onReconnect = fn => { reconnect = fn; return () => {}; };
t3.connect = () => {};
t3.stream = (tag, payload, receive) => { streams.set(tag, receive); payloads.set(tag, payload); return { cancel() {}, done: new Promise(() => {}), live: () => false }; };
t3.call = async tag => tag === 'server.getConfig' ? { providers: [] } : { threads: [] };
api.session = async () => ({ authenticated: true }); api.config = async () => ({}); api.settings = async () => ({}); api.bots = async () => []; api.botIdentities = async () => [];
globalThis.fetch = async () => Response.json([]);
await boot(); reconnect();
const root = { id: 'root', title: 'Root', status: 'completed', lineage: { parentThreadId: null }, updatedAt: '2026-01-01T00:00:00Z' };
const child = { id: 'child', title: 'Child', status: 'idle', lineage: { parentThreadId: 'root', relationshipToParent: 'subagent' }, settledOverride: null, settledAt: null, updatedAt: root.updatedAt };
const shell = snapshot => streams.get('orchestration.subscribeShell')({ kind: 'snapshot', snapshot: { projects: [], threads: snapshot } });
after(() => { shell([]); });

test('family children survive omitted shell snapshots and concurrent reads share one request', async () => {
  let resolve, calls = 0;
  t3.call = (tag) => { assert.equal(tag, 'orchestration.getThreadFamily'); calls++; return new Promise(done => { resolve = done; }); };
  const first = loadThreadFamily('root'), second = loadThreadFamily('root');
  assert.equal(calls, 1); resolve({ threads: [root, child] }); await Promise.all([first, second]);
  shell([root]); assert.equal(useApp.getState().threads.child.id, 'child');
  shell([]); assert.equal(useApp.getState().threads.child.id, 'child'); assert.equal(useApp.getState().threads.root, undefined, 'an empty authoritative shell removes absent roots');
  streams.get('orchestration.subscribeShell')({ kind: 'thread.removed', threadId: 'child' });
  assert.equal(useApp.getState().threads.child, undefined);
});

test('T3 workflow steps stay out of the thread store, like T3 keeps them out of its lists', () => {
  const step = { ...root, id: 'step', title: 'Step', lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: 'step', workflowStep: true }, workflowRun: { environmentId: 'e', runId: 'run', workflow: 'w', step: 'a' } };
  shell([root, step]);
  assert.equal(useApp.getState().threads.root?.id, 'root');
  assert.equal(useApp.getState().threads.step, undefined, 'a snapshot leaves steps out');
  streams.get('orchestration.subscribeShell')({ kind: 'thread.updated', location: 'active', thread: { ...step, status: 'running' } });
  assert.equal(useApp.getState().threads.step, undefined, 'an update does not bring one in');
  shell([]);
});

test('a Bot keeps its main thread through a shell snapshot that omits it', () => {
  useApp.setState({ bots: { money: { slug: 'money', mainThreadId: 'root' } }, threads: { root } });
  shell([]);
  assert.equal(useApp.getState().threads.root?.id, 'root');
  streams.get('orchestration.subscribeShell')({ kind: 'thread.removed', threadId: 'root' });
  assert.equal(useApp.getState().threads.root, undefined, 'an explicit removal still wins');
  useApp.setState({ bots: {} });
});

test('subagent snapshot and updates resolve native idle children without a turn-item resend', () => {
  useApp.setState({ threads: { root, child } });
  const stop = watchThread('root'); const receive = streams.get('orchestration.subscribeThread');
  const agent = { id: 'agent', childThreadId: 'child', status: 'running', updatedAt: root.updatedAt };
  t3.call = async () => ({ threads: [root, child] });
  receive({ kind: 'snapshot', projection: { thread: root, turnItems: [], runs: [], subagents: [agent] } });
  assert.equal(conversationStatus('child'), 'running');
  receive({ kind: 'event', event: { type: 'subagent.updated', payload: { ...agent, status: 'completed', updatedAt: '2026-01-02T00:00:00Z' } } });
  assert.equal(conversationStatus('child'), 'completed'); stop();
});

test('settled and unsettled lifecycle events reach Details state and settled Bots are done', () => {
  useApp.setState({ threads: { root } });
  const stop = watchThread('root'); const receive = streams.get('orchestration.subscribeThread');
  receive({ kind: 'event', event: { type: 'thread.settled', payload: { ...root, settledOverride: 'settled', settledAt: root.updatedAt, unsettledAt: null } } });
  assert.equal(conversationStatus('root'), 'completed'); assert.equal(botStatus({ mainThreadId: 'root' }), 'done');
  receive({ kind: 'event', event: { type: 'thread.unsettled', payload: { ...root, status: 'idle', settledOverride: 'active', settledAt: null, unsettledAt: '2026-01-02T00:00:00Z' } } });
  assert.equal(conversationStatus('root'), 'idle'); assert.equal(botStatus({ mainThreadId: 'root' }), 'idle'); stop();
});

test('a settled Bot whose last reply was never read stays unread', () => {
  const settled = { ...root, settledOverride: 'settled', settledAt: '2026-01-09T00:00:00Z', latestRunCompletedAt: '2026-01-02T00:00:00Z', lastVisitedAt: '2026-01-01T00:00:00Z' };
  useApp.setState({ threads: { root: settled }, selected: null });
  assert.equal(botStatus({ slug: 'money', mainThreadId: 'root' }), 'unread');
  useApp.setState({ threads: { root: { ...settled, lastVisitedAt: '2026-01-03T00:00:00Z' } } });
  assert.equal(botStatus({ slug: 'money', mainThreadId: 'root' }), 'done');
});

test('with Beta → Settle Bot threads on, a settled Bot reads as idle, not finished', () => {
  const settled = { ...root, settledOverride: 'settled', settledAt: '2026-01-09T00:00:00Z', latestRunCompletedAt: '2026-01-02T00:00:00Z', lastVisitedAt: '2026-01-03T00:00:00Z' };
  useApp.setState({ threads: { root: settled }, selected: null, settings: { beta: { projects: false, settleBotThreads: true } } as never });
  assert.equal(botStatus({ slug: 'money', mainThreadId: 'root' }), 'idle');
  useApp.setState({ settings: { beta: { projects: false, settleBotThreads: false } } as never });
  assert.equal(botStatus({ slug: 'money', mainThreadId: 'root' }), 'done');
  useApp.setState({ settings: null as never });
});

test('with Beta → Settle Bot threads on, Details reads a settled main thread as idle and a settled subagent as done', () => {
  const settled = { ...root, settledOverride: 'settled', settledAt: '2026-01-09T00:00:00Z' };
  useApp.setState({ threads: { root: settled }, settings: { beta: { projects: false, settleBotThreads: true } } as never });
  assert.equal(botThreadStatus({ mainThreadId: 'root' }, 'root'), 'idle');
  assert.equal(botThreadStatus({ mainThreadId: 'other' }, 'root'), 'completed');
  useApp.setState({ settings: null as never });
  assert.equal(botThreadStatus({ mainThreadId: 'root' }, 'root'), 'completed');
});

test('a long thread opens bounded, resumes from its last sequence, and loads older rows by cursor', async () => {
  useApp.setState({ threads: { root } });
  let stop = watchThread('root');
  assert.equal(payloads.get('orchestration.subscribeThread').acceptBoundedSnapshot, true);
  assert.equal(payloads.get('orchestration.subscribeThread').afterSequence, undefined, 'a first open takes a snapshot');
  const item = (id, text) => ({ id, type: 'assistant_message', text });
  streams.get('orchestration.subscribeThread')({ kind: 'snapshot', snapshotSequence: 10, historyCursor: 'c1', hasMoreHistory: true, projection: { thread: root, visibleTurnItems: [{ item: item('new', 'recent') }], runs: [], subagents: [] } });
  assert.deepEqual([useApp.getState().threadData.root.hasMoreHistory, useApp.getState().threadData.root.historyCursor], [true, 'c1']);
  streams.get('orchestration.subscribeThread')({ kind: 'event', sequence: 12, event: { type: 'turn-item.updated', payload: item('newer', 'live') } });
  stop();
  stop = watchThread('root');
  assert.equal(payloads.get('orchestration.subscribeThread').afterSequence, 12, 'reopening replays events after the last one seen');
  const requested = [];
  globalThis.fetch = async (url) => { requested.push(String(url)); return Response.json({ items: [{ item: item('old', 'older') }], nextCursor: null, hasMoreHistory: false }); };
  assert.equal(await loadOlderMessages('root'), true);
  assert.match(requested[0], /\/t3\/api\/orchestration\/threads\/root\/history\?cursor=c1$/);
  const data = useApp.getState().threadData.root;
  assert.deepEqual(Object.keys(data.items).sort(), ['new', 'newer', 'old']);
  assert.equal(data.hasMoreHistory, false);
  assert.equal(await loadOlderMessages('root'), false, 'nothing more to load');
  globalThis.fetch = async () => Response.json([]);
  stop();
});

test('rooms read whole histories, and a history page from an older snapshot is dropped', async () => {
  useApp.setState({ threads: { root } });
  const stop = watchThread('room-member', false);
  assert.equal(payloads.get('orchestration.subscribeThread').acceptBoundedSnapshot, undefined);
  stop();
  const stopRoot = watchThread('root');
  const receive = streams.get('orchestration.subscribeThread');
  receive({ kind: 'snapshot', snapshotSequence: 20, historyCursor: 'c2', hasMoreHistory: true, projection: { thread: root, visibleTurnItems: [{ item: { id: 'x', type: 'assistant_message', text: 'x' } }], turnItems: [{ id: 'stop', type: 'run_interrupt_request' }], runs: [], subagents: [] } });
  assert.ok(useApp.getState().threadData.root.items.stop, 'interrupt requests kept only in turnItems survive');
  let answer;
  globalThis.fetch = () => new Promise<Response>((resolve) => { answer = resolve; });
  const pending = loadOlderMessages('root');
  receive({ kind: 'snapshot', snapshotSequence: 30, historyCursor: 'c3', hasMoreHistory: true, projection: { thread: root, visibleTurnItems: [], runs: [], subagents: [] } });
  answer(Response.json({ items: [{ item: { id: 'stale', type: 'assistant_message', text: 's' } }], nextCursor: null, hasMoreHistory: false }));
  assert.equal(await pending, true, 'the next call can load the right page');
  assert.equal(useApp.getState().threadData.root.items.stale, undefined);
  assert.equal(useApp.getState().threadData.root.historyCursor, 'c3', 'the newer snapshot keeps its cursor');
  globalThis.fetch = async () => Response.json([]);
  stopRoot();
});

test('a room opened on a thread its chat already reads bounded reopens it with the whole history', async () => {
  useApp.setState({ threads: { root } });
  const stopChat = watchThread('shared');
  assert.equal(payloads.get('orchestration.subscribeThread').acceptBoundedSnapshot, true);
  const bounded = streams.get('orchestration.subscribeThread');
  bounded({ kind: 'snapshot', snapshotSequence: 5, historyCursor: 'c', hasMoreHistory: true, projection: { thread: root, visibleTurnItems: [], runs: [], subagents: [] } });
  const stopRoom = watchThread('shared', false);
  const reopened = payloads.get('orchestration.subscribeThread');
  assert.equal(reopened.acceptBoundedSnapshot, undefined, 'the room gets a full snapshot');
  assert.equal(reopened.afterSequence, undefined, 'a partial thread is not resumed from its bounded sequence');
  const full = streams.get('orchestration.subscribeThread');
  full({ kind: 'snapshot', snapshotSequence: 6, projection: { thread: root, visibleTurnItems: [{ item: { id: 'old', threadId: 'shared', type: 'assistant_message', text: 'a' } }], runs: [], subagents: [] } });
  bounded({ kind: 'snapshot', snapshotSequence: 6, historyCursor: 'c', hasMoreHistory: true, projection: { thread: root, visibleTurnItems: [], runs: [], subagents: [] } });
  assert.ok(useApp.getState().threadData.shared.items.old, 'a late frame from the replaced bounded stream is ignored');
  assert.equal(useApp.getState().threadData.shared.hasMoreHistory, false);
  stopRoom();
  stopChat();
});

test('a history page keeps the rows a side chat inherits from its parent', async () => {
  useApp.setState({ threads: { root } });
  const stop = watchThread('root');
  streams.get('orchestration.subscribeThread')({ kind: 'snapshot', snapshotSequence: 40, historyCursor: 'c4', hasMoreHistory: true, projection: { thread: root, visibleTurnItems: [], runs: [], subagents: [] } });
  globalThis.fetch = async () => Response.json({ items: [{ visibility: 'local', item: { id: 'mine', threadId: 'root', type: 'assistant_message', text: 'a' } }, { visibility: 'inherited', sourceThreadId: 'parent', item: { id: 'inherited', threadId: 'parent', type: 'assistant_message', text: 'b' } }, { item: { threadId: 'root', type: 'assistant_message' } }], nextCursor: null, hasMoreHistory: false });
  assert.equal(await loadOlderMessages('root'), true);
  const items = useApp.getState().threadData.root.items;
  assert.ok(items.mine);
  assert.ok(items.inherited, 'T3 keeps the parent threadId on rows a fork inherits');
  assert.equal(Object.keys(items).length, 2, 'a row without an id is dropped');
  globalThis.fetch = async () => Response.json([]);
  stop();
});

test('bounded snapshots retain off-window pending questions and approvals without suffix collisions or lowering loadedRunFloor', async () => {
  useApp.setState({ threads: { root } });
  const stop = watchThread('root');
  const receive = streams.get('orchestration.subscribeThread');
  receive({
    kind: 'snapshot',
    snapshotSequence: 50,
    historyCursor: 'c5',
    hasMoreHistory: true,
    projection: {
      thread: root,
      visibleTurnItems: [
        { item: { id: 'recent-msg', runId: 'run-3', ordinal: 30, type: 'assistant_message', status: 'completed', text: 'Working ahead', startedAt: '2026-01-01T00:03:00Z' } },
      ],
      turnItems: [
        { id: 'q-async', runId: 'run-1', ordinal: 10, type: 'user_input_request', status: 'completed', responseMode: 'message', requestId: 'req-async', startedAt: '2026-01-01T00:01:00Z' },
        { id: 'q-suffix-collision', runId: 'run-1', ordinal: 11, type: 'user_input_request', status: 'completed', responseMode: 'message', requestId: 'req-1' },
        { id: 'a-pending', runId: 'run-3', ordinal: 29, type: 'approval_request', status: 'waiting', requestId: 'req-approval' },
        { id: 'a-legacy-suffix', runId: 'run-3', ordinal: 28, type: 'approval_request', status: 'waiting', requestId: 'req-legacy' },
        { id: 'q-old-resolved', runId: 'run-1', ordinal: 5, type: 'user_input_request', status: 'completed', responseMode: 'message', requestId: 'req-old' },
        { id: 'q-old-no-req', runId: 'run-1', ordinal: 6, type: 'user_input_request', status: 'completed', responseMode: 'message', requestId: 'req-missing' },
        { id: 'q-answered', runId: 'run-1', ordinal: 7, type: 'user_input_request', status: 'completed', responseMode: 'message', requestId: 'req-answered', questionAnswer: { requestId: 'req-answered', answers: { a: 'b' } } },
        { id: 'q-not-resumable', runId: 'run-1', ordinal: 8, type: 'user_input_request', status: 'completed', responseMode: 'message', requestId: 'req-dead' },
        { id: 'a-old', runId: 'run-1', ordinal: 9, type: 'approval_request', status: 'completed', requestId: 'req-approval-old' },
      ],
      runtimeRequests: [
        { id: 'req-async', kind: 'user_input', status: 'pending', responseCapability: { type: 'message' } },
        { id: 'other-provider:req-1', kind: 'user_input', status: 'pending', responseCapability: { type: 'message' } },
        { id: 'req-approval', kind: 'command', status: 'pending', responseCapability: { type: 'live' } },
        { id: 'canonical:req-legacy', kind: 'command', status: 'pending', responseCapability: { type: 'live' } },
        { id: 'req-old', kind: 'user_input', status: 'resolved', responseCapability: { type: 'message' } },
        { id: 'req-answered', kind: 'user_input', status: 'pending', responseCapability: { type: 'message' } },
        { id: 'req-dead', kind: 'user_input', status: 'pending', responseCapability: { type: 'not_resumable' } },
        { id: 'req-approval-old', kind: 'command', status: 'resolved', responseCapability: { type: 'live' } },
      ],
      runs: [
        { id: 'run-1', ordinal: 1, status: 'completed' },
        { id: 'run-2', ordinal: 2, status: 'completed' },
        { id: 'run-3', ordinal: 3, status: 'running' },
      ],
      subagents: [
        { id: 'sub-run-2', runId: 'run-2', status: 'completed', title: 'Old helper', startedAt: '2026-01-01T00:02:00Z', updatedAt: '2026-01-01T00:02:10Z' },
      ],
    },
  });
  const data = useApp.getState().threadData.root;
  assert.deepEqual(Object.keys(data.items).sort(), ['a-legacy-suffix', 'a-pending', 'q-async', 'recent-msg']);
  assert.deepEqual([...(data.offWindowItemIds ?? [])].sort(), ['a-legacy-suffix', 'a-pending', 'q-async']);
  const loaded = Object.values(data.items);
  const floor = loadedRunFloor(loaded, data.runs, data.hasMoreHistory === true, data.offWindowItemIds);
  assert.equal(floor, 3, 'retained off-window question from run 1 does not lower loadedRunFloor');
  const supplemented = supplementSubagents(loaded, Object.values(data.subagents), 'root', floor, data.offWindowItemIds);
  assert.equal(supplemented.some((i) => i.id === 'subagent-record:sub-run-2'), false, 'off-window run-2 subagent is not pulled into run-3 window');

  // Loading older history that contains q-async clears it from offWindowItemIds.
  globalThis.fetch = async () => Response.json({ items: [{ item: { id: 'q-async', runId: 'run-1', ordinal: 10, type: 'user_input_request', status: 'completed', responseMode: 'message', requestId: 'req-async' } }], nextCursor: null, hasMoreHistory: false });
  assert.equal(await loadOlderMessages('root'), true);
  assert.equal(useApp.getState().threadData.root.offWindowItemIds?.includes('q-async') ?? false, false);
  globalThis.fetch = async () => Response.json([]);
  stop();
});
