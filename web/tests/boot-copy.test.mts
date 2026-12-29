import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { buildOnce, entryChunk } from './support.mts';
import { fileURLToPath } from 'node:url';

globalThis.localStorage = { getItem: () => null, setItem() {} } as unknown as Storage;
globalThis.location = new URL('http://boot-copy.test/') as unknown as Location;
globalThis.window = { setInterval() {}, clearInterval() {}, addEventListener() {} } as unknown as typeof window;
globalThis.document = { addEventListener() {}, visibilityState: 'visible' } as unknown as Document;

const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', plugins: [{ name: 'boot-copy', resolveId: (id) => id.endsWith('virtual:boot-copy') ? '\0boot-copy' : undefined, load: (id) => id === '\0boot-copy' ? `export * from ${JSON.stringify(src + 'store.ts')}; export { t3 } from ${JSON.stringify(src + 'lib/t3.ts')}; export { api } from ${JSON.stringify(src + 'lib/api.ts')}; export * from ${JSON.stringify(src + 'lib/threadCache.ts')};` : undefined }], ssr: { noExternal: true }, build: { ssr: 'virtual:boot-copy', write: false } });
const entry = entryChunk(bundle);
const app = await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString('base64')}`);
const { useApp, t3, api, boot, resetBootForTest, writeBoot, resetCacheForTest } = app;

let sessionCalls = 0;
let sessionAnswer: () => Promise<{ authenticated: boolean; passwordRequired?: boolean; accessLogin?: boolean }> = async () => ({ authenticated: true });
let liveSettings = { userName: 'From the gateway', timezone: 'UTC', autoReview: true, theme: 'dark', sections: [], rules: { alwaysAsk: [], allowWithoutAsking: [] } };
let stateListener: (state: string) => void = () => {};
t3.onState = (fn: (state: string) => void) => { stateListener = fn; return () => {}; };
t3.onReconnect = () => () => {};
t3.connect = () => {};
t3.stream = () => ({ cancel() {}, done: new Promise(() => {}), live: () => false });
t3.call = async () => ({ providers: [] });
api.session = () => { sessionCalls++; return sessionAnswer(); };
api.config = async () => ({ botsRoot: '/bots' });
// Like any network read, the settings take a moment: the copy paints first.
api.settings = async () => { await new Promise((resolve) => setImmediate(resolve)); return liveSettings; };
api.bots = async () => [bot];
api.botIdentities = async () => [];
const fetched: string[] = [];
globalThis.fetch = async (input: RequestInfo | URL) => { fetched.push(String(input)); return Response.json([]); };
after(() => { globalThis.fetch = fetch; });

const settle = () => new Promise((resolve) => setImmediate(resolve));
const copySettings = { userName: 'From the copy', timezone: 'UTC', autoReview: true, theme: 'dark', sections: [], rules: { alwaysAsk: [], allowWithoutAsking: [] } };
const bot = { slug: 'alpha', name: 'Alpha', label: 'Test Bot', primary: true, hidden: false, pinned: false, mainThreadId: 'thread-alpha', projectId: 'project-alpha', workspaceRoot: '/bots/alpha', createdAt: '2026-01-01T00:00:00Z' };
const keepCopy = () => writeBoot({ botsRoot: '/bots', executorUrl: null, settings: copySettings as never, bots: [bot], historical: [] });
const setOnline = (online: boolean) => Object.defineProperty(globalThis.navigator, "onLine", { configurable: true, value: online });

test('with nothing kept, an unreachable gateway still says it could not load', async () => {
  setOnline(false);
  sessionAnswer = async () => { throw new TypeError('Failed to fetch'); };
  await boot();
  assert.equal(useApp.getState().auth, 'error', 'there is nothing to show, so the app says so');
  assert.equal(useApp.getState().offline, false);
});

test('a copy paints at once, and the gateway asked behind it goes live', async () => {
  sessionCalls = 0;
  resetCacheForTest();
  resetBootForTest();
  setOnline(true);
  sessionAnswer = async () => ({ authenticated: true });
  await keepCopy();
  const started = Date.now();
  await boot();
  assert.ok(Date.now() - started < 500, 'no launch waits for the network');
  assert.equal(useApp.getState().auth, 'ready');
  assert.equal(useApp.getState().settings?.userName, 'From the copy', 'the copy is what the first frame shows');
  assert.equal(useApp.getState().offline, false, 'a copy is not an offline claim while the browser has a network');
  await settle();
  await settle();
  assert.equal(sessionCalls, 1, 'the gateway is still asked, once');
  assert.equal(useApp.getState().settings?.userName, 'From the gateway', 'and its answer replaces the copy');
});

test('a gateway that never answers does not hold the screen, and does not claim offline', async () => {
  sessionCalls = 0;
  resetBootForTest();
  setOnline(true);
  sessionAnswer = () => new Promise<never>(() => {});
  await keepCopy();
  const started = Date.now();
  await boot();
  const waited = Date.now() - started;
  assert.ok(waited < 500, `opened after ${waited}ms, not after the fetch timeout`);
  assert.equal(useApp.getState().auth, 'ready');
  assert.equal(useApp.getState().offline, false, 'a slow gateway is not a dead one');
  assert.equal(useApp.getState().settings?.userName, 'From the copy');
});

test('with the network gone, the copy is all there is and the app says so', async () => {
  sessionCalls = 0;
  resetBootForTest();
  setOnline(false);
  sessionAnswer = async () => { throw new TypeError('Failed to fetch'); };
  await keepCopy();
  await boot();
  assert.equal(useApp.getState().offline, true, 'the browser already knew there is no network');
  assert.equal(useApp.getState().auth, 'ready');
});

test('a password that changed elsewhere wins over the copy', async () => {
  sessionCalls = 0;
  resetBootForTest();
  setOnline(true);
  // Answered a beat later, so the first frame is the copy and the answer is the change.
  sessionAnswer = () => new Promise((resolve) => setTimeout(() => resolve({ authenticated: false, passwordRequired: true, accessLogin: false }), 30));
  await keepCopy();
  await boot();
  assert.equal(useApp.getState().auth, 'ready', 'the copy paints first');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(useApp.getState().auth, 'password', 'and the gateway answer takes over');
  assert.equal(await app.readBoot(), null, 'whoever signs in next is not shown what the last session kept');
});

test('a warm launch still asks for the Vault and the machines it does not cache', async () => {
  resetBootForTest();
  sessionAnswer = async () => ({ authenticated: true });
  await keepCopy();
  fetched.length = 0;
  await boot();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(fetched.some((url) => url.includes('/api/vault')), 'the copy paints the first frame, but the Vault is still asked for');
  assert.ok(fetched.some((url) => url.includes('/api/machines')), 'and neither are the linked machines');
});

test('the room the URL names is opened once, not again when the gateway answers', async () => {
  resetBootForTest();
  resetCacheForTest();
  sessionAnswer = async () => ({ authenticated: true });
  globalThis.location = new URL('http://boot-copy.test/?room=r1') as unknown as Location;
  await keepCopy();
  const at = '2026-01-01T00:00:00Z';
  await app.writeRoom({ id: 'r1', name: 'Design review', description: '', guidance: '', section: null, pinned: false, createdAt: at, settings: { mode: 'panel', defaultResponder: 'lead', lead: 'alpha', model: 'inherit', mentionPolicy: 'anywhere', allowCrossMentions: true, maxWaves: 3, maxReplies: 10, memberTimeoutMin: 10, turnDeadlineMin: 20, notifications: true }, members: [], formerMembers: [], turns: [{ id: 'turn-1', at, text: 'Look at this', mentions: [], replyTo: null, status: 'done', runs: [] }] });
  fetched.length = 0;
  await boot();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const roomFetches = fetched.filter((url) => url === '/api/rooms/r1');
  assert.equal(roomFetches.length, 1, 'asking the gateway again does not close and reopen what is on screen');
});

test("a notification for a Bot the copy predates opens once the gateway's roster has it", async () => {
  resetBootForTest();
  resetCacheForTest();
  sessionAnswer = async () => ({ authenticated: true });
  const fresh = { ...bot, slug: 'newcomer', name: 'Newcomer', primary: false, mainThreadId: 'thread-new' };
  api.bots = async () => [bot, fresh];
  globalThis.location = new URL('http://boot-copy.test/?bot=newcomer&thread=side-1&request=req-1') as unknown as Location;
  try {
    await keepCopy();
    await boot();
    assert.notEqual(useApp.getState().selected, 'newcomer', 'the copy has never heard of it');
    // The page rewrites the address to what it shows before the gateway answers.
    globalThis.location = new URL('http://boot-copy.test/') as unknown as Location;
    await settle();
    await settle();
    const state = useApp.getState();
    assert.equal(state.selected, 'newcomer');
    assert.equal(state.selectedThreadId, 'side-1');
    assert.deepEqual(state.requestFocus, { thread: 'side-1', request: 'req-1' });
  } finally {
    api.bots = async () => [bot];
    globalThis.location = new URL('http://boot-copy.test/') as unknown as Location;
  }
});

test('signing out refuses the saves that are still on their way', async () => {
  resetCacheForTest();
  const view = { v: 1, key: 'thread-signout', savedAt: Date.now(), thread: null, items: [{ id: 'm1', text: 'kept' }], runs: [], requests: [], subagents: [], historyCursor: null, hasMoreHistory: false };
  await app.writeView(view);
  assert.ok(await app.readView('thread-signout'), 'the transcript was kept');
  await app.forgetDeviceCopy();
  assert.equal(await app.readView('thread-signout'), null, 'signing out forgets it');
  // A debounced save or a pagehide flush lands after the erase; it must not bring the transcript back.
  await app.writeView(view);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(await app.readView('thread-signout'), null, 'nothing on screen is saved after signing out');
});

test('a copy past its sign-in lifetime is never painted', async () => {
  resetCacheForTest();
  const old = { v: 1, key: 'thread-old', savedAt: Date.now() - 31 * 24 * 60 * 60 * 1000, thread: null, items: [{ id: 'm1', text: 'old' }], runs: [], requests: [], subagents: [], historyCursor: null, hasMoreHistory: false };
  await app.writeView(old);
  assert.equal(await app.readView('thread-old'), null);
});

test('a deleted conversation leaves no copy behind', async () => {
  resetCacheForTest();
  resetBootForTest();
  const view = { v: 1, key: 'thread-gone', savedAt: Date.now(), thread: null, items: [{ id: 'm1', text: 'kept' }], runs: [], requests: [], subagents: [], historyCursor: null, hasMoreHistory: false };
  await app.writeView(view);
  await app.writeView({ ...view, key: 'thread-stays' });
  app.forgetThreadCopy(['thread-gone']);
  await settle();
  assert.equal(await app.readView('thread-gone'), null);
  assert.ok(await app.readView('thread-stays'), 'only that conversation goes');
  // A save another tab queued before the deletion lands afterwards: it must not bring the transcript back.
  await app.writeView(view);
  assert.equal(await app.readView('thread-gone'), null, 'a deleted conversation stays deleted');
});

test('a conversation too big for its budget even after trimming is not kept', async () => {
  resetCacheForTest();
  const view = { v: 1, key: 'thread-huge', savedAt: Date.now(), thread: null, items: [{ id: 'm1', text: 'x'.repeat(3 * 1024 * 1024) }], runs: [], requests: [], subagents: [], historyCursor: null, hasMoreHistory: false };
  await app.writeView(view);
  assert.equal(await app.readView('thread-huge'), null);
});

test('a request card painted from the saved copy cannot be answered', async () => {
  useApp.setState({ threadData: { 'thread-saved': { items: {}, runs: {}, requests: {}, subagents: {}, loaded: true, stale: true } } });
  let dispatched = 0;
  const dispatch = t3.dispatch;
  t3.dispatch = async () => { dispatched++; };
  try {
    await assert.rejects(app.respondRequest('thread-saved', 'request-1', 'accept'), /saved copy/);
    await assert.rejects(app.answerQuestion('thread-saved', 'request-1', { layout: 'compact' }), /saved copy/);
    assert.equal(dispatched, 0, 'nothing reaches T3 from a copy');
  } finally { t3.dispatch = dispatch; }
});

test('a deletion marker that ages out stops every tab saving instead of letting a deleted copy back', async () => {
  resetCacheForTest();
  const view = { v: 1, key: 'thread-deleted-long-ago', savedAt: Date.now(), thread: null, items: [{ id: 'm1', text: 'gone' }], runs: [], requests: [], subagents: [], historyCursor: null, hasMoreHistory: false };
  await app.forgetRecords(['view:thread-deleted-long-ago'], { deleted: true });
  for (let index = 0; index < 500; index++) await app.forgetRecords([`view:other-${index}`], { deleted: true });
  // An unrelated save prunes the oldest marker, the one that guarded this conversation.
  await app.writeView({ ...view, key: 'thread-unrelated' });
  await app.writeView(view);
  assert.equal(await app.readView('thread-deleted-long-ago'), null, 'the queued save of a deleted conversation still lands nowhere');
});

test('a share survives a copy whose session expired: it opens after signing in, even with the URL rewritten', async () => {
  const id = '6f1d4e2a-3b5c-4d7e-8f90-1a2b3c4d5e6f';
  const stored = new Map<string, string>();
  globalThis.sessionStorage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value), removeItem: (key: string) => void stored.delete(key) } as unknown as Storage;
  globalThis.history = { state: null, replaceState: (_state: unknown, _title: string, url: string) => { globalThis.location = new URL(url, 'http://boot-copy.test/') as unknown as Location; } } as unknown as History;
  globalThis.location = new URL(`http://boot-copy.test/?share=${id}`) as unknown as Location;
  resetBootForTest();
  resetCacheForTest();
  useApp.setState({ dialog: null });
  sessionAnswer = () => new Promise((resolve) => setTimeout(() => resolve({ authenticated: false, passwordRequired: true, accessLogin: false }), 30));
  await keepCopy();
  await boot();
  assert.equal(new URL(String(globalThis.location)).searchParams.get('share'), null, 'the id leaves the URL before anything renders');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(useApp.getState().auth, 'password');
  assert.equal(useApp.getState().dialog, null, 'nothing opens before the session is known');
  // Signing in reloads the app on a URL that no longer names the share.
  resetBootForTest();
  sessionAnswer = async () => ({ authenticated: true });
  await keepCopy();
  await boot();
  await settle(); await settle();
  assert.deepEqual(useApp.getState().dialog, { kind: 'share', id });
  assert.equal(stored.size, 0, 'the held share is opened once');
});

test('a share opened on the Work page stays open once the session is known', async () => {
  const id = '7a2e5f3b-4c6d-4e8f-9a01-2b3c4d5e6f70';
  const stored = new Map<string, string>();
  globalThis.sessionStorage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value), removeItem: (key: string) => void stored.delete(key) } as unknown as Storage;
  globalThis.history = { state: null, replaceState: (_state: unknown, _title: string, url: string) => { globalThis.location = new URL(url, 'http://boot-copy.test/') as unknown as Location; } } as unknown as History;
  globalThis.location = new URL(`http://boot-copy.test/?page=work&share=${id}`) as unknown as Location;
  resetBootForTest();
  resetCacheForTest();
  useApp.setState({ dialog: null });
  sessionAnswer = async () => ({ authenticated: true });
  await keepCopy();
  await boot();
  await settle(); await settle();
  assert.equal(useApp.getState().page, 'work');
  assert.deepEqual(useApp.getState().dialog, { kind: 'share', id }, 'opening Work does not close the sheet the share opened');
});

test('without sessionStorage the share stays in the URL, so a sign-in reload still has it', async () => {
  const id = '8b3f6a4c-5d7e-4f90-8b12-3c4d5e6f7081';
  globalThis.sessionStorage = { getItem: () => null, setItem: () => { throw new DOMException('full', 'QuotaExceededError'); }, removeItem() {} } as unknown as Storage;
  globalThis.location = new URL(`http://boot-copy.test/?share=${id}`) as unknown as Location;
  resetBootForTest();
  resetCacheForTest();
  useApp.setState({ dialog: null });
  sessionAnswer = async () => ({ authenticated: false, passwordRequired: true, accessLogin: false });
  await keepCopy();
  await boot();
  await settle(); await settle();
  assert.equal(new URL(String(globalThis.location)).searchParams.get('share'), id);
});

test("the gateway's settings are confirmed as soon as they arrive, even if the roster read fails", async () => {
  resetBootForTest();
  resetCacheForTest();
  globalThis.location = new URL('http://boot-copy.test/') as unknown as Location;
  setOnline(true);
  sessionAnswer = async () => ({ authenticated: true });
  const bots = api.bots;
  api.bots = async () => { throw new Error('HTTP 503'); };
  try {
    await keepCopy();
    await boot();
    assert.equal(useApp.getState().settingsConfirmed, false, 'the copy alone is not confirmed');
    await settle();
    await settle();
    assert.equal(useApp.getState().settingsConfirmed, true, 'a 503 from /api/bots does not throw the settings away');
    assert.equal(useApp.getState().settings?.userName, 'From the gateway');
    assert.equal(useApp.getState().bots.alpha?.name, 'Alpha', 'the roster stays the copy');
  } finally {
    api.bots = bots;
  }
});

test('a socket that opens while the settings are still unconfirmed asks for them again, online or not', async () => {
  resetBootForTest();
  resetCacheForTest();
  globalThis.location = new URL('http://boot-copy.test/') as unknown as Location;
  setOnline(true);
  sessionAnswer = async () => ({ authenticated: true });
  const settings = api.settings;
  api.settings = async () => { throw new Error('HTTP 503'); };
  try {
    await keepCopy();
    await boot();
    await settle();
    await settle();
    assert.equal(useApp.getState().settingsConfirmed, false);
    assert.equal(useApp.getState().offline, false, 'the app never claimed to be offline');
    api.settings = settings;
    stateListener('open');
    await settle();
    await settle();
    assert.equal(useApp.getState().settingsConfirmed, true);
    assert.equal(useApp.getState().settings?.userName, 'From the gateway');
  } finally {
    api.settings = settings;
  }
});
