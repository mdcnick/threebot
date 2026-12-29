import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import {
  botNamespace, buildRetainPayload, endpointCarriesNamespace, externalMemoryBotConfig, externalMemorySettings, externalMemorySettingsPatch,
  namespaceConflict, retainDestinationFingerprint, retainEnabled, retainEndpoint, type ExternalMemorySettings, type RetainPayload,
} from '../shared/external-memory.mts';
import { collectRetainedTurns, createExternalMemoryWorker, deliverRetain, previewRetainCall, type RetainProjection } from './external-memory.mts';
import { callRetainTool, listRetainTools, suggestRetainMapping } from './mcp-retain.mts';
import { createExternalMemoryRoutes } from './routes/external-memory.mts';
import { blockedAddress, pinnedFetch } from './external-fetch.mts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Wait for `done`, by a deadline rather than a count of short sleeps, which a loaded CI runner stretches. */
async function until(done: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline && !(await done());) await sleep(25);
}
const webhook = (patch: Partial<ExternalMemorySettings> = {}): ExternalMemorySettings => externalMemorySettings({ provider: 'http-webhook', endpoint: 'http://127.0.0.1:9/remember', ...patch });
const mcp = (patch: Partial<ExternalMemorySettings> = {}): ExternalMemorySettings => externalMemorySettings({ provider: 'mcp', endpoint: 'http://127.0.0.1:9/mcp', tool: 'retain', textArgument: 'content', ...patch });
const bot = (slug: string, externalMemory?: Record<string, unknown>) => ({ slug, name: slug[0].toUpperCase() + slug.slice(1), projectId: `project-${slug}`, mainThreadId: `thread-${slug}`, externalMemory });
/** A Bot that has opted in and confirmed the destination these settings describe. */
const approvedBot = (slug: string, settings: ExternalMemorySettings, extra: Record<string, unknown> = {}) => {
  const namespace = (extra.namespace as string) ?? `bot:${slug}`;
  return bot(slug, { enabled: true, ...extra, namespace, approval: retainDestinationFingerprint(settings, namespace) });
};

/** Workers each test stops, and waits for, before its folder goes: node:test runs after-hooks in the order they were added. */
const stopFirst = new WeakMap<TestContext, Array<() => Promise<void>>>();
async function dir(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'external-memory-test-'));
  const workers: Array<() => Promise<void>> = [];
  stopFirst.set(t, workers);
  t.after(async () => {
    // A worker still marking a sent turn writes into this folder; Windows then refuses to remove it (ENOTEMPTY).
    await Promise.all(workers.map((stop) => stop()));
    // A removal that still loses the race is left to the OS: cleanup never fails an otherwise passing test.
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  });
  return root;
}
/** Stop this worker when the test ends, and before its folder is removed. */
function stopAfter(t: TestContext, worker: { stop(): Promise<void> }) {
  const workers = stopFirst.get(t);
  if (workers) workers.push(() => worker.stop());
  else t.after(() => worker.stop());
}

/** One completed run with a secret requested inside it, which must never be retained. */
const SECRET_KEY = `sk-${'a'.repeat(24)}`;
const projection = (runAt = '2026-12-12T10:00:00.000Z', runId = 'run-1'): RetainProjection => ({
  runs: [{ id: runId, status: 'completed', startedAt: runAt, requestedAt: runAt }],
  turnItems: [
    { type: 'user_message', runId, text: `Deploy it; my key is ${SECRET_KEY}.` },
    { type: 'dynamic_tool', runId, toolName: 'request_secret', text: 'hunter2-should-never-travel' },
    { type: 'assistant_message', runId, text: 'Deployed.\n\u0007 password: hunter2pass' },
    { type: 'assistant_message', runId: 'other-run', text: 'not this turn' },
  ],
});

test('the payload carries the turn, and recognizable secrets and control characters never do', () => {
  const apiKey = `sk-${'z'.repeat(24)}`;
  const githubToken = `ghp_${'a'.repeat(36)}`;
  const payload = buildRetainPayload({
    bot: { slug: 'scout', name: 'Scout' }, namespace: 'bot:scout', threadId: 'thread-scout', runId: 'run-1', occurredAt: '2026-12-12T10:00:00Z',
    messages: [
      { role: 'user', text: `key ${apiKey} and ${githubToken}` },
      { role: 'assistant', text: 'ok\u0007 password: hunter2pass\nAPI_KEY="abcdef123456"' },
      { role: 'assistant', text: '   ' },
    ],
  });
  assert.equal(payload.version, 1);
  assert.equal(payload.turnId, 'thread-scout:run-1');
  assert.equal(payload.messages.length, 2, 'an empty message is dropped');
  const sent = JSON.stringify(payload);
  for (const secret of [apiKey, githubToken, 'hunter2pass', 'abcdef123456']) assert.ok(!sent.includes(secret), `${secret} is masked`);
  assert.ok(sent.includes('[REDACTED]'), 'a mask is what replaces it');
  assert.ok(!sent.includes('\u0007'));
  assert.match(payload.text, /^User: .+\n\nAssistant: /u);
});

test('a turn longer than the budget keeps its newest messages and stays bounded', () => {
  const messages = Array.from({ length: 60 }, (_, index) => ({ role: 'user' as const, text: `${index}: ${'x'.repeat(2_000)}` }));
  const payload = buildRetainPayload({ bot: { slug: 'a', name: 'A' }, namespace: 'bot:a', threadId: 'thread-a', runId: 'run', occurredAt: '2026-12-12T10:00:00Z', messages });
  assert.ok(payload.text.length <= 16_000 + 32, `bounded: ${payload.text.length}`);
  assert.match(payload.messages.at(-1)!.text, /^59: /u, 'the newest message survives');
});

test('each Bot has an explicit namespace, and two Bots cannot share one', () => {
  assert.equal(botNamespace('scout', {}), 'bot:scout');
  assert.equal(botNamespace('scout', { namespace: 'work' }), 'work');
  assert.deepEqual(externalMemoryBotConfig({ enabled: true, autoRetain: false, namespace: 'bad namespace!' }), { enabled: true, autoRetain: false });
  assert.equal(retainEnabled({ enabled: true }), true, 'enabling is enough; autoRetain only opts out');
  assert.equal(retainEnabled({ enabled: true, autoRetain: false }), false);
  assert.equal(retainEnabled({ autoRetain: true }), false, 'a Bot that never enabled retain stays off');
  const bots = [
    { slug: 'a', externalMemory: { enabled: true, namespace: 'shared' } },
    { slug: 'b', externalMemory: { enabled: true, namespace: 'bot:b' } },
    { slug: 'c', externalMemory: { enabled: false, namespace: 'shared' } },
  ];
  assert.equal(namespaceConflict(bots, 'b', 'shared'), 'a');
  assert.equal(namespaceConflict(bots, 'b', 'bot:b'), null, 'a Bot does not conflict with itself');
  assert.equal(namespaceConflict(bots, 'c', 'shared'), 'a', 'a disabled Bot may not take a namespace in use');
});

test('settings keep off safe and refuse a URL that carries a credential', () => {
  const off = externalMemorySettingsPatch({ provider: 'none', endpoint: 'https://example.com/hook', timeoutMs: 4000 });
  assert.ok('settings' in off);
  assert.equal(off.settings.provider, 'none');
  assert.equal(off.settings.endpoint, '', 'off keeps no endpoint');
  assert.ok('message' in externalMemorySettingsPatch({ provider: 'hindsight' }));
  assert.ok('message' in externalMemorySettingsPatch({ provider: 'http-webhook', endpoint: 'https://user:pass@example.com/hook' }));
  assert.ok('message' in externalMemorySettingsPatch({ provider: 'mcp', endpoint: 'https://example.com/mcp', tool: '' }));
  assert.equal(externalMemorySettings({ provider: 'mcp', endpoint: 'file:///etc/passwd' }).provider, 'none', 'an unusable saved value falls back to off');
});

test('disabled is nothing at all: no subscription, no projection read, no send', async (t) => {
  const root = await dir(t);
  let streams = 0, reads = 0, sends = 0;
  const client = { stream() { streams++; return { cancel() {}, done: new Promise(() => {}) }; }, async call() { reads++; return projection(); } };
  const worker = createExternalMemoryWorker({
    rpc: async () => client, file: join(root, 'state.json'), vault: { get: async () => null },
    getSettings: async () => ({ externalMemory: { provider: 'none' } }), listBots: async () => [bot('alpha', { enabled: true })],
    now: () => '2026-12-12T09:00:00.000Z', retryMs: 5,
  });
  stopAfter(t, worker);
  assert.equal(await worker.refresh(), false);
  assert.equal(streams, 0);
  assert.equal(reads, 0);
  assert.equal(sends, 0);

  // A provider with no Bot opt-in is just as quiet.
  const second = createExternalMemoryWorker({
    rpc: async () => client, file: join(root, 'state.json'), vault: { get: async () => null },
    getSettings: async () => ({ externalMemory: webhook() }), listBots: async () => [bot('alpha')],
    now: () => '2026-12-12T09:00:00.000Z', retryMs: 5,
  });
  stopAfter(t, second);
  assert.equal(await second.refresh(), false);
  assert.equal(streams, 0);
});

test('a completed turn is sent once, with no secret, and a repeated read sends nothing', async (t) => {
  const root = await dir(t);
  const sent: RetainPayload[] = [];
  let listener: ((event: unknown) => void) | null = null;
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listener = onItem;
      queueMicrotask(() => onItem({ kind: 'snapshot', snapshot: { threads: [{ id: 'thread-alpha', projectId: 'project-alpha', updatedAt: 't0' }] } }));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call() { return projection(); },
  };
  const worker = createExternalMemoryWorker({
    rpc: async () => client, file: join(root, 'state.json'), vault: { get: async () => null },
    getSettings: async () => ({ externalMemory: webhook() }), listBots: async () => [approvedBot('alpha', webhook())],
    now: () => '2026-12-12T09:00:00.000Z', retryMs: 5,
    fetchImpl: (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response('', { status: 200 }); }) as typeof fetch,
  });
  stopAfter(t, worker);
  assert.equal(await worker.refresh(), true);
  await worker.recordEnabled('alpha');
  listener!({ kind: 'thread.updated', thread: { id: 'thread-alpha', projectId: 'project-alpha', updatedAt: 't1' } });
  await until(() => sent.length !== 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].namespace, 'bot:alpha');
  assert.ok(!JSON.stringify(sent[0]).includes('hunter2-should-never-travel'), 'request_secret text is never retained');
  assert.ok(!JSON.stringify(sent[0]).includes('not this turn'), 'another run stays out');
  assert.ok(worker.hasRetained('thread-alpha:run-1'));

  listener!({ kind: 'thread.updated', thread: { id: 'thread-alpha', projectId: 'project-alpha', updatedAt: 't2' } });
  await sleep(150);
  assert.equal(sent.length, 1, 'the same turn is never sent twice');
  assert.ok((await readFile(join(root, 'state.json'), 'utf8')).includes('thread-alpha:run-1'));
});

test('two updates for one thread while a send is in flight still send the turn once', async (t) => {
  const root = await dir(t);
  const sent: RetainPayload[] = [];
  let listener: ((event: unknown) => void) | null = null;
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listener = onItem;
      queueMicrotask(() => onItem({ kind: 'snapshot', snapshot: { threads: [{ id: 'thread-alpha', projectId: 'project-alpha', updatedAt: 't0' }] } }));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call() { return projection(); },
  };
  const worker = createExternalMemoryWorker({
    rpc: async () => client, file: join(root, 'state.json'), vault: { get: async () => null },
    getSettings: async () => ({ externalMemory: webhook() }), listBots: async () => [approvedBot('alpha', webhook())],
    now: () => '2026-12-12T09:00:00.000Z', retryMs: 5,
    // A provider slow enough that the second update is read while the first send is still out.
    fetchImpl: (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); await sleep(60); return new Response('', { status: 200 }); }) as typeof fetch,
  });
  stopAfter(t, worker);
  assert.equal(await worker.refresh(), true);
  await worker.recordEnabled('alpha');
  listener!({ kind: 'thread.updated', thread: { id: 'thread-alpha', projectId: 'project-alpha', updatedAt: 't1' } });
  await sleep(5);
  listener!({ kind: 'thread.updated', thread: { id: 'thread-alpha', projectId: 'project-alpha', updatedAt: 't2' } });
  await sleep(250);
  assert.equal(sent.length, 1, 'a turn already being sent is not sent again');
  assert.ok(worker.hasRetained('thread-alpha:run-1'));
});

test('a history read before the worker started is never backfilled', async (t) => {
  const root = await dir(t);
  let sent = 0;
  let listener: ((event: unknown) => void) | null = null;
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listener = onItem;
      queueMicrotask(() => onItem({ kind: 'snapshot', snapshot: { threads: [{ id: 'thread-alpha', projectId: 'project-alpha', updatedAt: 't0' }] } }));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call() { return projection(); },
  };
  const worker = createExternalMemoryWorker({
    rpc: async () => client, file: join(root, 'state.json'), vault: { get: async () => null },
    getSettings: async () => ({ externalMemory: webhook() }), listBots: async () => [approvedBot('alpha', webhook())],
    now: () => '2026-12-12T11:00:00.000Z', retryMs: 5,
    fetchImpl: (async () => { sent++; return new Response('', { status: 200 }); }) as typeof fetch,
  });
  stopAfter(t, worker);
  await worker.refresh();
  listener!({ kind: 'thread.updated', thread: { id: 'thread-alpha', projectId: 'project-alpha', updatedAt: 't1' } });
  await sleep(150);
  assert.equal(sent, 0, 'a turn that ended before retain started is left alone');
});

/** A worker over one fake T3 stream, so a test can drive the exact event the gateway sees. */
function harness({ root, nowIso, bots, settings, runAt = '2026-12-12T10:00:00.000Z', runId = 'run-1', fetchImpl }: {
  root: string; nowIso: () => string; bots: any[]; settings: ExternalMemorySettings; runAt?: string; runId?: string; fetchImpl?: typeof fetch;
}) {
  const sent: RetainPayload[] = [];
  const reads: string[] = [];
  let listener: ((event: unknown) => void) | null = null;
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listener = onItem;
      queueMicrotask(() => onItem({ kind: 'snapshot', snapshot: { threads: [] } }));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call(_tag: string, payload: { threadId: string }) { reads.push(payload.threadId); return projection(runAt, runId); },
  };
  const worker = createExternalMemoryWorker({
    rpc: async () => client, file: join(root, 'state.json'), vault: { get: async () => null },
    getSettings: async () => ({ externalMemory: settings }),
    listBots: async () => bots.map((candidate) => candidate.externalMemory?.enabled && !candidate.externalMemory.approval
      ? { ...candidate, externalMemory: { ...candidate.externalMemory, namespace: candidate.externalMemory.namespace ?? `bot:${candidate.slug}`, approval: retainDestinationFingerprint(settings, candidate.externalMemory.namespace ?? `bot:${candidate.slug}`) } }
      : candidate),
    now: nowIso, retryMs: 5,
    fetchImpl: fetchImpl ?? ((async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response('', { status: 200 }); }) as typeof fetch),
  });
  return { worker, sent, reads, emit: (event: unknown) => listener!(event), update: (threadId: string, at: string) => listener!({ kind: 'thread.updated', thread: { id: threadId, projectId: 'project-alpha', updatedAt: at } }) };
}

test('eligibility uses the loaded start time, not the clock at the moment of the check', async (t) => {
  const root = await dir(t);
  // The worker starts at 09:00 and the turn completes at 10:00; by the time the check runs the clock
  // has moved to 11:00. Reading `now()` there (the old bug) drops the turn and never writes the file.
  let clock = '2026-12-12T09:00:00.000Z';
  const h = harness({ root, nowIso: () => clock, bots: [bot('alpha', { enabled: true })], settings: webhook() });
  stopAfter(t, h.worker);
  assert.equal(await h.worker.refresh(), true);
  await h.worker.recordEnabled('alpha');
  clock = '2026-12-12T11:00:00.000Z';
  h.update('thread-alpha', 't1');
  await until(() => h.sent.length !== 0);
  assert.equal(h.sent.length, 1, 'a turn that finished after retain started goes out');
  // The send and the mark are two steps: wait for the watermark to reach disk, not just for the send.
  let persisted: any = null;
  await until(async () => {
    persisted = JSON.parse(await readFile(join(root, 'state.json'), 'utf8').catch(() => 'null'));
    return persisted?.watermarks?.alpha === '2026-12-12T10:00:00.000Z';
  });
  assert.equal(persisted.version, 3);
  assert.equal(persisted.watermarks.alpha, '2026-12-12T10:00:00.000Z');
  assert.equal(persisted.notBefore.alpha, '2026-12-12T09:00:00.000Z', 'the lower bound is the moment this Bot opted in');
});

test('the per-Bot watermark keeps an evicted turn from being sent again', async (t) => {
  const root = await dir(t);
  // `retained` was trimmed: only the watermark remembers that this Bot is already up to 10:00.
  await writeFile(join(root, 'state.json'), JSON.stringify({ version: 3, since: '2026-12-12T09:00:00.000Z', watermarks: { alpha: '2026-12-12T10:00:00.000Z' }, notBefore: { alpha: '2026-12-12T09:00:00.000Z' }, retained: [] }));
  const old = harness({ root, runAt: '2026-12-12T09:30:00.000Z', nowIso: () => '2026-12-12T11:00:00.000Z', bots: [bot('alpha', { enabled: true })], settings: webhook() });
  stopAfter(t, old.worker);
  assert.equal(await old.worker.refresh(), true);
  old.update('thread-alpha', 't1');
  await sleep(150);
  assert.equal(old.sent.length, 0, 'a turn at or before the watermark is not sent again');

  // A turn after the watermark still goes out.
  const fresh = harness({ root, runId: 'run-2', runAt: '2026-12-12T10:30:00.000Z', nowIso: () => '2026-12-12T11:00:00.000Z', bots: [bot('alpha', { enabled: true })], settings: webhook() });
  stopAfter(t, fresh.worker);
  assert.equal(await fresh.worker.refresh(), true);
  fresh.update('thread-alpha', 't2');
  await until(() => fresh.sent.length !== 0);
  assert.equal(fresh.sent.length, 1);
  assert.equal(fresh.sent[0].runId, 'run-2');
});

test('a Bot that opts in later is not sent turns from before it did', async (t) => {
  const root = await dir(t);
  const sent: RetainPayload[] = [];
  let clock = '2026-12-12T09:00:00.000Z';
  let runAt = '2026-12-12T10:00:00.000Z';
  const runId = 'run-1';
  let listener: ((event: unknown) => void) | null = null;
  const settings = webhook();
  const alpha = approvedBot('alpha', settings);
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listener = onItem;
      queueMicrotask(() => onItem({ kind: 'snapshot', snapshot: { threads: [] } }));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call() {
      return { runs: [{ id: runId, status: 'completed', startedAt: runAt, requestedAt: runAt }], turnItems: [{ type: 'user_message', runId, text: 'hi' }] };
    },
  };
  const worker = createExternalMemoryWorker({
    rpc: async () => client, file: join(root, 'state.json'), vault: { get: async () => null },
    getSettings: async () => ({ externalMemory: settings }),
    // Beta only opts in at 11:00; Alpha was already on at 09:00.
    listBots: async () => [alpha, { ...approvedBot('beta', settings), mainThreadId: 'thread-beta' }],
    now: () => clock, retryMs: 5,
    fetchImpl: (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response('', { status: 200 }); }) as typeof fetch,
  });
  stopAfter(t, worker);
  assert.equal(await worker.refresh(), true);
  await worker.recordEnabled('alpha');
  clock = '2026-12-12T11:00:00.000Z';
  await worker.recordEnabled('beta');

  listener!({ kind: 'thread.updated', thread: { id: 'thread-beta', projectId: 'project-beta', updatedAt: 'b1' } });
  await sleep(150);
  assert.equal(sent.length, 0, 'Beta did not opt in until 11:00, so its 10:00 turn stays out');

  runAt = '2026-12-12T11:30:00.000Z';
  listener!({ kind: 'thread.updated', thread: { id: 'thread-beta', projectId: 'project-beta', updatedAt: 'b2' } });
  await until(() => sent.length !== 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].bot.slug, 'beta');
  assert.equal(sent[0].occurredAt, '2026-12-12T11:30:00.000Z');
});

test('a changed machine-wide destination pauses an enabled Bot until it is confirmed again', async (t) => {
  const root = await dir(t);
  const sent: RetainPayload[] = [];
  let settings = webhook();
  let runId = 'run-1';
  let listener: ((event: unknown) => void) | null = null;
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listener = onItem;
      queueMicrotask(() => onItem({ kind: 'snapshot', snapshot: { threads: [] } }));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call() { return { runs: [{ id: runId, status: 'completed', startedAt: '2026-12-12T12:00:00.000Z' }], turnItems: [{ type: 'user_message', runId, text: 'hi' }] }; },
  };
  let alpha = approvedBot('alpha', settings);
  const worker = createExternalMemoryWorker({
    rpc: async () => client, file: join(root, 'state.json'), vault: { get: async () => null },
    getSettings: async () => ({ externalMemory: settings }), listBots: async () => [alpha],
    now: () => '2026-12-12T12:00:00.000Z', retryMs: 5, logger: () => {},
    fetchImpl: (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response('', { status: 200 }); }) as typeof fetch,
  });
  stopAfter(t, worker);
  await worker.refresh();
  await worker.recordEnabled('alpha');

  listener!({ kind: 'thread.updated', thread: { id: 'thread-alpha', projectId: 'project-alpha', updatedAt: 't1' } });
  await until(() => sent.length !== 0);
  assert.equal(sent.length, 1, 'the approved destination receives the turn');

  // Someone edits the machine-wide endpoint from another Bot's tab.
  settings = webhook({ endpoint: 'http://127.0.0.1:9/other' });
  runId = 'run-2';
  listener!({ kind: 'thread.updated', thread: { id: 'thread-alpha', projectId: 'project-alpha', updatedAt: 't2' } });
  await sleep(200);
  assert.equal(sent.length, 1, 'a Bot is paused rather than re-pointed at a destination nobody previewed');

  // Its owner previews and confirms the new destination.
  alpha = approvedBot('alpha', settings);
  runId = 'run-3';
  listener!({ kind: 'thread.updated', thread: { id: 'thread-alpha', projectId: 'project-alpha', updatedAt: 't3' } });
  await until(() => sent.length !== 1);
  assert.equal(sent.length, 2);
});

test('only the Bot main conversation is retained, not side chats or subagent threads', async (t) => {
  const root = await dir(t);
  const h = harness({ root, nowIso: () => '2026-12-12T09:00:00.000Z', bots: [bot('alpha', { enabled: true })], settings: webhook() });
  stopAfter(t, h.worker);
  await h.worker.refresh();
  await h.worker.recordEnabled('alpha');
  h.update('thread-side-chat', 't1');
  await sleep(120);
  assert.deepEqual(h.reads, [], 'a thread in the same project that is not the main conversation is never read');
  assert.equal(h.sent.length, 0);
});

test('endpoints refuse link-local and metadata addresses, and non-loopback plain http', () => {
  for (const endpoint of ['http://169.254.169.254/latest', 'http://[::ffff:169.254.169.254]/', 'http://metadata.google.internal/', 'http://fd00:ec2::254/']) {
    assert.ok('message' in externalMemorySettingsPatch({ provider: 'http-webhook', endpoint }), endpoint);
    assert.equal(externalMemorySettings({ provider: 'http-webhook', endpoint }).provider, 'none', endpoint);
  }
  assert.ok('message' in externalMemorySettingsPatch({ provider: 'http-webhook', endpoint: 'http://192.168.1.20:8765/remember' }), 'plain http off this machine is refused');
  assert.ok('settings' in externalMemorySettingsPatch({ provider: 'http-webhook', endpoint: 'https://memory.example.com/remember' }));
  assert.ok('settings' in externalMemorySettingsPatch({ provider: 'mcp', endpoint: 'https://memory.example.com/mcp/{namespace}/', tool: 'retain', textArgument: 'content' }), 'a namespace in the path is allowed');
});

test('a namespace in the server URL fills per Bot and needs no argument', () => {
  const settings = mcp({ endpoint: 'https://memory.example.com/banks/{namespace}/mcp' });
  assert.equal(endpointCarriesNamespace(settings.endpoint), true);
  assert.equal(retainEndpoint(settings.endpoint, 'bot:alpha'), 'https://memory.example.com/banks/bot%3Aalpha/mcp');
  const shown = previewRetainCall({ settings, bot: { slug: 'alpha', name: 'Alpha' }, namespace: 'bot:alpha', hasCredential: false });
  assert.equal(shown!.url, 'https://memory.example.com/banks/bot%3Aalpha/mcp');
  assert.deepEqual(Object.keys(shown!.arguments!), ['content'], 'no namespace argument when the URL carries it');
});

test('a dead or slow provider never throws and never blocks a turn', async () => {
  const unreachable = await deliverRetain({ settings: webhook(), payload: buildRetainPayload({ bot: { slug: 'a', name: 'A' }, namespace: 'bot:a', threadId: 't', runId: 'r', occurredAt: '2026-12-12T10:00:00Z', messages: [{ role: 'user', text: 'hi' }] }), fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch });
  assert.deepEqual(unreachable, { ok: false, error: 'ECONNREFUSED' });

  const hanging = (async () => new Promise<Response>(() => {})) as typeof fetch;
  const started = Date.now();
  const timedOut = await deliverRetain({
    settings: webhook({ timeoutMs: 500 }), fetchImpl: hanging,
    payload: buildRetainPayload({ bot: { slug: 'a', name: 'A' }, namespace: 'bot:a', threadId: 't', runId: 'r', occurredAt: '2026-12-12T10:00:00Z', messages: [{ role: 'user', text: 'hi' }] }),
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error, 'timeout');
  assert.ok(Date.now() - started < 3_000, 'the send gave up on its own timeout');

  const failing = await deliverRetain({ settings: webhook(), payload: buildRetainPayload({ bot: { slug: 'a', name: 'A' }, namespace: 'bot:a', threadId: 't', runId: 'r', occurredAt: '2026-12-12T10:00:00Z', messages: [] }), fetchImpl: (async () => new Response('', { status: 500 })) as typeof fetch });
  assert.deepEqual(failing, { ok: false, error: 'HTTP 500' });
});

test('the MCP save tool and text argument come from the server’s own tools/list', async (t) => {
  const bodies: any[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const message = JSON.parse(String(init.body));
    bodies.push(message);
    if (message.method === 'initialize') return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'session-1' } });
    if (message.method === 'notifications/initialized') return new Response('', { status: 202 });
    if (message.method === 'tools/list') return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [
      { name: 'recall', description: 'Search', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { name: 'retain', description: 'Save', inputSchema: { type: 'object', properties: { content: { type: 'string' }, collection: { type: 'string' } }, required: ['content'] } },
    ] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (message.method === 'tools/call') return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('', { status: 404 });
  }) as typeof fetch;
  const request = { endpoint: 'http://127.0.0.1:9/mcp', headers: {}, timeoutMs: 2_000, fetchImpl };

  const tools = await listRetainTools(request);
  assert.deepEqual(tools.map((tool) => tool.name), ['recall', 'retain']);
  assert.deepEqual(suggestRetainMapping(tools), { tool: 'retain', textArgument: 'content' });

  await callRetainTool(request, 'retain', { content: 'User: hi', collection: 'bot:alpha' });
  const call = bodies.find((message) => message.method === 'tools/call');
  assert.deepEqual(call.params, { name: 'retain', arguments: { content: 'User: hi', collection: 'bot:alpha' } });
});

test('an MCP send puts the text and this Bot’s namespace in the configured arguments', async () => {
  const sent: any[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const message = JSON.parse(String(init.body));
    if (message.method === 'tools/call') sent.push(message.params);
    const result = message.method === 'tools/list' ? { tools: [] } : {};
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const payload = buildRetainPayload({ bot: { slug: 'alpha', name: 'Alpha' }, namespace: 'work', threadId: 't', runId: 'r', occurredAt: '2026-12-12T10:00:00Z', messages: [{ role: 'user', text: 'hi' }] });
  const result = await deliverRetain({ settings: mcp({ namespaceArgument: 'collection' }), payload, fetchImpl });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(sent[0], { name: 'retain', arguments: { content: payload.text, collection: 'work' } });
});

test('a delivery to a bank-in-path server goes to this Bot’s own path', async () => {
  const urls: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const message = JSON.parse(String(init.body));
    if (message.method === 'tools/call') urls.push(String(url));
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const payload = buildRetainPayload({ bot: { slug: 'alpha', name: 'Alpha' }, namespace: 'threebot-tester', threadId: 't', runId: 'r', occurredAt: '2026-12-12T10:00:00Z', messages: [{ role: 'user', text: 'hi' }] });
  const configured = mcp({ endpoint: 'http://127.0.0.1:9/mcp/{namespace}/' });
  const shown = previewRetainCall({ settings: configured, bot: { slug: 'alpha', name: 'Alpha' }, namespace: 'threebot-tester', hasCredential: false });
  assert.equal(shown!.url, 'http://127.0.0.1:9/mcp/threebot-tester/', 'the preview names the non-default namespace');
  const result = await deliverRetain({ settings: configured, payload, fetchImpl });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(urls, [shown!.url], 'what was previewed is the URL that receives the turn');
});

test('the preview shows the exact call, with the token masked and never read from the Vault here', () => {
  const shown = previewRetainCall({ settings: webhook({ credentialId: 'vault-1' }), bot: { slug: 'alpha', name: 'Alpha' }, namespace: 'bot:alpha', hasCredential: true });
  assert.equal(shown!.transport, 'http-webhook');
  assert.equal(shown!.url, 'http://127.0.0.1:9/remember');
  assert.equal(shown!.headers.authorization, 'Bearer [Vault token]');
  assert.equal(shown!.body!.namespace, 'bot:alpha');
  assert.match(shown!.note, /may run its own model/u);
  const mcpShown = previewRetainCall({ settings: mcp({ namespaceArgument: 'collection' }), bot: { slug: 'alpha', name: 'Alpha' }, namespace: 'bot:alpha', hasCredential: false });
  assert.equal(mcpShown!.tool, 'retain');
  assert.deepEqual(Object.keys(mcpShown!.arguments!), ['content', 'collection']);
  assert.equal(previewRetainCall({ settings: externalMemorySettings(undefined), bot: { slug: 'a', name: 'A' }, namespace: 'bot:a', hasCredential: false }), null);
});

test('the routes refuse to enable retain before a preview, and keep two Bots apart', async (t) => {
  const root = await dir(t);
  const settingsPath = join(root, 'settings.json');
  let saved: ExternalMemorySettings = webhook({ credentialId: 'vault-1' });
  await writeFile(settingsPath, JSON.stringify({ externalMemory: saved }));
  const bots: any[] = [bot('alpha'), bot('beta')];
  const routes = createExternalMemoryRoutes({
    settingsStore: {
      settingsPath,
      getSettings: async () => ({ externalMemory: saved }),
      settingsOrDefaults: async () => ({ externalMemory: saved }),
    },
    listBots: async () => bots.map((entry) => ({ ...entry, externalMemory: bots.find((candidate) => candidate.slug === entry.slug)!.externalMemory })) as any,
    getBot: async (slug: string) => bots.find((entry) => entry.slug === slug) ?? null,
    saveBot: async (slug: string, patch: Record<string, unknown>) => {
      const target = bots.find((entry) => entry.slug === slug)!;
      Object.assign(target, patch);
      return target;
    },
    vault: { get: async () => ({ password: 'vault-secret-value' }), list: async () => [
      { id: 'vault-1', type: 'login', title: 'Memory token', hasPassword: true, botCanRead: true },
      { id: 'vault-2', type: 'login', title: 'Bank password', hasPassword: true, botCanRead: false },
    ] },
    worker: { refresh: async () => true, recordEnabled: async () => "2026-12-12T09:00:00.000Z" },
    send: (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); },
    readBody: async (req: any) => JSON.parse(await new Promise<string>((resolve, reject) => { let data = ''; req.on('data', (chunk: Buffer) => { data += chunk; }); req.on('end', () => resolve(data || '{}')); req.on('error', reject); })),
    requireJson: () => {},
  });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${base}${path}`, { ...init, headers: init.body ? { 'content-type': 'application/json' } : undefined });
    return { status: response.status, body: await response.json() };
  };

  const state = await api('/api/memory/external?slug=alpha');
  assert.equal(state.status, 200);
  assert.equal(state.body.settings.provider, 'http-webhook');
  assert.equal(state.body.bot.namespace, 'bot:alpha');
  assert.deepEqual(state.body.credentials, [{ id: 'vault-1', title: 'Memory token' }], 'only a Vault login the owner marked readable is offered, and only by id and label');

  // A namespace typed while retain is off is kept, so the preview describes where turns would go.
  const named = await api('/api/bots/alpha/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: false, namespace: 'shared' }) });
  assert.equal(named.status, 200);
  assert.equal(named.body.bot.namespace, 'shared');
  assert.equal((await api('/api/memory/external?slug=alpha')).body.bot.namespace, 'shared', 'the typed namespace is stored while retain is off');

  const shown = await api('/api/memory/external/preview', { method: 'POST', body: JSON.stringify({ slug: 'alpha' }) });
  assert.equal(shown.status, 200);
  assert.equal(shown.body.preview.headers.authorization, 'Bearer [Vault token]');
  assert.equal(shown.body.preview.body.namespace, 'shared', 'the preview names the namespace that will receive the turn');
  assert.ok(!JSON.stringify(shown.body).includes('vault-secret-value'), 'the Vault token is never in the preview');

  const early = await api('/api/bots/alpha/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: true }) });
  assert.equal(early.status, 409, 'a Bot cannot be enabled before the call is shown');

  const enabled = await api('/api/bots/alpha/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: true, confirm: true, confirmation: shown.body.confirmation, namespace: 'shared' }) });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.bot.namespace, 'shared');

  const betaPreview = await api('/api/memory/external/preview', { method: 'POST', body: JSON.stringify({ slug: 'beta' }) });
  const taken = await api('/api/bots/beta/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: true, confirm: true, confirmation: betaPreview.body.confirmation, namespace: 'shared' }) });
  assert.equal(taken.status, 409);
  assert.match(taken.body.error, /already writes to shared/u);

  const off = await api('/api/bots/alpha/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: false }) });
  assert.equal(off.status, 200);
  assert.equal(off.body.bot.enabled, false);
});

test('the pinned fetch refuses link-local and plain http off this machine, and works on loopback', async (t) => {
  for (const address of ['169.254.169.254', '::ffff:169.254.169.254', 'fd00:ec2::254', 'fe80::1']) assert.equal(blockedAddress(address), true, address);
  assert.equal(blockedAddress('10.0.0.5'), false);
  await assert.rejects(() => pinnedFetch('http://169.254.169.254/latest'), /link-local|Plain http/u);
  await assert.rejects(() => pinnedFetch('http://192.168.1.20:8765/x'), /Plain http/u);

  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ auth: req.headers.authorization ?? null })); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as AddressInfo).port;
  const response = await pinnedFetch(`http://localhost:${port}/remember`, { method: 'POST', headers: { authorization: 'Bearer token' }, body: '{}' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { auth: 'Bearer token' }, 'the header travels, and the host resolves through the pin');
});

test('the destination matrix: what keeps a Bot approved and what pauses it', async (t) => {
  const root = await dir(t);
  const settingsPath = join(root, 'settings.json');
  let saved: ExternalMemorySettings = webhook({ credentialId: 'vault-1' });
  const write = async (next: ExternalMemorySettings) => { saved = next; await writeFile(settingsPath, JSON.stringify({ externalMemory: next })); };
  await write(saved);
  const bots: any[] = [bot('alpha')];
  const routes = createExternalMemoryRoutes({
    // The route writes settings.json, so the store must read it back, like the real one does.
    settingsStore: {
      settingsPath,
      getSettings: async () => JSON.parse(await readFile(settingsPath, 'utf8')),
      settingsOrDefaults: async () => JSON.parse(await readFile(settingsPath, 'utf8')),
    },
    listBots: async () => bots as any,
    getBot: async (slug: string) => bots.find((entry) => entry.slug === slug) ?? null,
    saveBot: async (slug: string, patch: Record<string, unknown>) => { const target = bots.find((entry) => entry.slug === slug)!; Object.assign(target, patch); return target; },
    vault: { get: async () => ({ password: 'token' }), list: async () => [{ id: 'vault-1', type: 'login', title: 'Token', hasPassword: true, botCanRead: true }] },
    worker: { refresh: async () => true, recordEnabled: async () => "2026-12-12T09:00:00.000Z" },
    send: (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); },
    readBody: async (req: any) => JSON.parse(await new Promise<string>((resolve, reject) => { let data = ''; req.on('data', (chunk: Buffer) => { data += chunk; }); req.on('end', () => resolve(data || '{}')); req.on('error', reject); })),
    requireJson: () => {},
  });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${base}${path}`, { ...init, headers: init.body ? { 'content-type': 'application/json' } : undefined });
    return { status: response.status, body: await response.json() };
  };
  const approved = async () => (await api('/api/memory/external?slug=alpha')).body.bot.approved;
  const confirmation = async () => (await api('/api/memory/external/preview', { method: 'POST', body: JSON.stringify({ slug: 'alpha' }) })).body.confirmation as string;
  const enable = async (namespace = 'bot:alpha') => api('/api/bots/alpha/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: true, confirm: true, confirmation: await confirmation(), namespace }) });

  assert.equal((await enable()).status, 200);
  assert.equal(await approved(), true, 'the confirmed destination is approved');

  // A timeout is not where text goes: it must not ask for a new confirmation.
  await api('/api/memory/external', { method: 'PUT', body: JSON.stringify({ settings: { ...saved, timeoutMs: 9000 } }) });
  assert.equal(await approved(), true, 'a timeout-only edit keeps the approval');

  await api('/api/memory/external', { method: 'PUT', body: JSON.stringify({ settings: { ...saved, endpoint: 'https://memory.example.com/other' } }) });
  assert.equal(await approved(), false, 'another endpoint pauses the Bot');

  await api('/api/memory/external', { method: 'PUT', body: JSON.stringify({ settings: { ...saved, endpoint: webhook().endpoint } }) });
  assert.equal(await approved(), false, 'even back at the old endpoint, the approval stays retired');

  await api('/api/memory/external', { method: 'PUT', body: JSON.stringify({ settings: mcp({ credentialId: 'vault-1' }) }) });
  assert.equal(await approved(), false, 'switching webhook to MCP is a different destination');

  // Off carries no approval over to a later destination.
  const off = await api('/api/bots/alpha/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: false, namespace: 'bot:alpha' }) });
  assert.equal(off.body.bot.approved, false);
  const noConfirm = await api('/api/bots/alpha/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: true, namespace: 'bot:alpha' }) });
  assert.equal(noConfirm.status, 409, 'turning it back on needs a fresh preview');
  assert.equal((await enable()).status, 200);
  assert.equal(await approved(), true);
});

test('saving a namespace never confirms, and machine-wide off -> on retires approvals', async (t) => {
  const root = await dir(t);
  const settingsPath = join(root, 'settings.json');
  await writeFile(settingsPath, JSON.stringify({ externalMemory: webhook({ credentialId: null }) }));
  const bots: any[] = [bot('alpha')];
  const routes = createExternalMemoryRoutes({
    settingsStore: {
      settingsPath,
      getSettings: async () => JSON.parse(await readFile(settingsPath, 'utf8')),
      settingsOrDefaults: async () => JSON.parse(await readFile(settingsPath, 'utf8')),
    },
    listBots: async () => bots as any,
    getBot: async (slug: string) => bots.find((entry) => entry.slug === slug) ?? null,
    saveBot: async (slug: string, patch: Record<string, unknown>) => { const target = bots.find((entry) => entry.slug === slug)!; Object.assign(target, patch); return target; },
    vault: { get: async () => ({ password: 'token' }), list: async () => [] },
    worker: { refresh: async () => true, recordEnabled: async () => "2026-12-12T09:00:00.000Z" },
    send: (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); },
    readBody: async (req: any) => JSON.parse(await new Promise<string>((resolve, reject) => { let data = ''; req.on('data', (chunk: Buffer) => { data += chunk; }); req.on('end', () => resolve(data || '{}')); req.on('error', reject); })),
    requireJson: () => {},
  });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${base}${path}`, { ...init, headers: init.body ? { 'content-type': 'application/json' } : undefined });
    return { status: response.status, body: await response.json() };
  };
  const approved = async () => (await api('/api/memory/external?slug=alpha')).body.bot.approved;
  const confirmation = async () => (await api('/api/memory/external/preview', { method: 'POST', body: JSON.stringify({ slug: 'alpha' }) })).body.confirmation as string;

  await api('/api/bots/alpha/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: true, confirm: true, confirmation: await confirmation(), namespace: 'bot:alpha' }) });
  assert.equal(await approved(), true);

  // A namespace edit is a save, not a confirmation: the new one is stored but the Bot waits.
  const edited = await api('/api/bots/alpha/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: true, confirm: false, namespace: 'work' }) });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.bot.namespace, 'work');
  assert.equal(edited.body.bot.approved, false, 'saving a namespace leaves the Bot paused');

  await api('/api/bots/alpha/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: true, confirm: true, confirmation: await confirmation(), namespace: 'work' }) });
  assert.equal(await approved(), true);

  // Machine-wide: off, then back to the same destination — the old approval must not come back.
  await api('/api/memory/external', { method: 'PUT', body: JSON.stringify({ settings: { provider: 'none', timeoutMs: 5000 } }) });
  await api('/api/memory/external', { method: 'PUT', body: JSON.stringify({ settings: webhook({ credentialId: null }) }) });
  assert.equal(await approved(), false, 'restoring the same destination after Off needs a new confirmation');

  await api('/api/bots/alpha/external-memory', { method: 'PUT', body: JSON.stringify({ enabled: true, confirm: true, confirmation: await confirmation(), namespace: 'work' }) });
  assert.equal(await approved(), true);
});

/** A worker over one Bot, so a restore case can seed the state file and the Bot's own approval. */
async function restoreWorker({ root, state, botConfig, nowIso, runAt, runId, sent }: {
  root: string; state: Record<string, unknown>; botConfig: Record<string, unknown>; nowIso: () => string; runAt: string; runId: string; sent: RetainPayload[];
}) {
  await writeFile(join(root, 'state.json'), JSON.stringify(state));
  let listener: ((event: unknown) => void) | null = null;
  const settings = webhook();
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listener = onItem;
      queueMicrotask(() => onItem({ kind: 'snapshot', snapshot: { threads: [] } }));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call() {
      return { runs: [{ id: runId, status: 'completed', startedAt: runAt, requestedAt: runAt }], turnItems: [{ type: 'user_message', runId, text: 'hi' }] };
    },
  };
  const worker = createExternalMemoryWorker({
    rpc: async () => client, file: join(root, 'state.json'), vault: { get: async () => null },
    getSettings: async () => ({ externalMemory: settings }),
    listBots: async () => [{ ...approvedBot('beta', settings), mainThreadId: 'thread-beta', externalMemory: botConfig }],
    now: nowIso, retryMs: 5, logger: () => {},
    fetchImpl: (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response('', { status: 200 }); }) as typeof fetch,
  });
  await worker.refresh();
  return { worker, update: (at: string) => listener!({ kind: 'thread.updated', thread: { id: 'thread-beta', projectId: 'project-beta', updatedAt: at } }) };
}

test('a worker state file that lost this Bot’s cutoff does not send its older turn', async (t) => {
  const root = await dir(t);
  const settings = webhook();
  const namespace = 'bot:beta';
  const botConfig = { enabled: true, namespace, approval: retainDestinationFingerprint(settings, namespace), approvedAt: '2026-12-12T11:00:00.000Z' };
  const sent: RetainPayload[] = [];
  // The file predates Beta (only Alpha is in it): the missing key must not fall back to Alpha's start.
  const h = await restoreWorker({ root, sent, botConfig, runAt: '2026-12-12T10:00:00.000Z', runId: 'run-lost', nowIso: () => '2026-12-12T11:00:00.000Z',
    state: { version: 3, since: '2026-12-12T09:00:00.000Z', watermarks: {}, notBefore: { alpha: '2026-12-12T09:00:00.000Z' }, retained: [] } });
  stopAfter(t, h.worker);
  h.update('b1');
  await sleep(200);
  assert.equal(sent.length, 0, 'a turn from before Beta opted in stays private even without its worker key');
});

test('an older backup of the state file cannot re-open turns from before a re-enable', async (t) => {
  const root = await dir(t);
  const settings = webhook();
  const namespace = 'bot:beta';
  // Beta opted in again at 11:00 (the Bot keeps that), but the restored worker file still says 09:00.
  const botConfig = { enabled: true, namespace, approval: retainDestinationFingerprint(settings, namespace), approvedAt: '2026-12-12T11:00:00.000Z' };
  const sent: RetainPayload[] = [];
  const h = await restoreWorker({ root, sent, botConfig, runAt: '2026-12-12T10:00:00.000Z', runId: 'run-stale', nowIso: () => '2026-12-12T12:00:00.000Z',
    state: { version: 3, since: '2026-12-12T09:00:00.000Z', watermarks: {}, notBefore: { beta: '2026-12-12T09:00:00.000Z' }, retained: [] } });
  stopAfter(t, h.worker);
  h.update('b1');
  await sleep(200);
  assert.equal(sent.length, 0, 'the approval time wins over the stale worker key');
});

test('an unchanged approval is not re-gated when the worker restarts', async (t) => {
  const root = await dir(t);
  const settings = webhook();
  const namespace = 'bot:beta';
  const botConfig = { enabled: true, namespace, approval: retainDestinationFingerprint(settings, namespace), approvedAt: '2026-12-12T09:00:00.000Z' };
  const sent: RetainPayload[] = [];
  const h = await restoreWorker({ root, sent, botConfig, runAt: '2026-12-12T10:00:00.000Z', runId: 'run-ok', nowIso: () => '2026-12-12T12:00:00.000Z',
    state: { version: 3, since: '2026-12-12T09:00:00.000Z', watermarks: {}, notBefore: { beta: '2026-12-12T09:00:00.000Z' }, retained: [] } });
  stopAfter(t, h.worker);
  h.update('b1');
  await until(() => sent.length !== 0);
  assert.equal(sent.length, 1, 'a Bot that was already on keeps delivering after a restart');
  assert.equal(sent[0].runId, 'run-ok');
});
