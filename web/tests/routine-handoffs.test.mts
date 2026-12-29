import assert from 'node:assert/strict';
import { test, after, beforeEach, afterEach } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';
const channels: MessageChannel[] = []; globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'http://routine-handoffs.test' }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame', 'IntersectionObserver']) Object.defineProperty(globalThis, key, { configurable: true, value: (window as unknown as Record<string, unknown>)[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window); (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL('../src/', import.meta.url));
const entry = `export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client';
export {Details, RoutineDetail, RoutineRow} from ${JSON.stringify(src + 'components/Details.tsx')};
export {notifyRoutineHandoffs} from ${JSON.stringify(src + 'store/events.ts')};
export {BotHandoffsActivity} from ${JSON.stringify(src + 'components/RoutineHandoffs.tsx')};
export {routineHandoffSummary, handoffStatus, readRoutineHandoffs} from ${JSON.stringify(src + 'lib/routineHandoffs.ts')};
export {useApp} from ${JSON.stringify(src + 'store.ts')}; export {t3} from ${JSON.stringify(src + 'lib/t3.ts')};`;
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' }, plugins: [{ name: 'routine-handoffs-tests', resolveId: (id: string) => id.endsWith('virtual:routine-handoffs') ? '\0routine-handoffs' : undefined, load: (id: string) => id === '\0routine-handoffs' ? entry : undefined }], ssr: { noExternal: true }, build: { ssr: 'virtual:routine-handoffs', write: false, rollupOptions: { output: { codeSplitting: false } } } });
const temp = await mkdtemp(join(tmpdir(), 'bot-routine-handoffs-tests-')); const file = join(temp, 'test.mjs'); await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, Details, notifyRoutineHandoffs, RoutineDetail, RoutineRow, BotHandoffsActivity, routineHandoffSummary, handoffStatus, readRoutineHandoffs, useApp, t3 } = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(temp, { recursive: true, force: true }); });

const model = { instanceId: 'provider', model: 'example', options: [] };
const scout = { slug: 'scout', name: 'Scout', projectId: 'project', mainThreadId: 'thread-scout', model, environmentId: 'local', color: 'teal', shape: 'sphere' };
const ledger = { slug: 'ledger', name: 'Ledger', projectId: 'project-2', mainThreadId: 'thread-ledger', model, environmentId: 'local', color: 'amber', shape: 'blob' };
const task = { id: 'routine-1', title: 'Hourly inbox sweep', prompt: 'Sweep', enabled: true, schedule: { type: 'interval', amount: 1, unit: 'hours' }, projectId: 'project', threadId: 'thread-scout', modelSelection: model, runtimeMode: 'auto', interactionMode: 'default', runCount: 3, lastRunAt: '2026-12-16T09:00:00Z', lastRunStatus: 'succeeded', lastRunError: null, nextRunAt: null };
const group = (patch: Record<string, unknown> = {}) => ({
  id: 'h_0123456789abcdef0123', originBotSlug: 'scout', recipientBotSlug: 'ledger', routineId: 'routine-1', routineTitle: 'Hourly inbox sweep', key: 'invoice-1042',
  lastAsked: 'Is invoice 1042 approved?', lastAskedAt: '2026-12-16T07:00:00.000Z',
  lastAnswer: 'Not yet: waiting on finance.', lastAnsweredAt: '2026-12-16T07:05:00.000Z', answeredRequestId: 'r_0000000000000001', answeredEvidenceRev: 'rev-1',
  latestRequestId: 'r_0000000000000001', lastWokeRev: 'rev-1', lastEvidenceRev: 'rev-1', lastChangeSummary: 'Finance was cc’d.', lastWokeAt: '2026-12-16T07:00:00.000Z', lastUpdatedAt: '2026-12-16T09:00:00.000Z',
  counts: { woke: 1, skipped_unchanged: 2, record_only: 0, answered: 1, failed: 0 },
  events: [
    { at: '2026-12-16T07:00:00.000Z', kind: 'woke', evidenceRev: 'rev-1', requestId: 'r_0000000000000001', text: 'Is invoice 1042 approved?' },
    { at: '2026-12-16T07:05:00.000Z', kind: 'answered', evidenceRev: 'rev-1', requestId: 'r_0000000000000001', text: 'Not yet: waiting on finance.' },
    { at: '2026-12-16T08:00:00.000Z', kind: 'skipped_unchanged', evidenceRev: 'rev-1' },
    { at: '2026-12-16T09:00:00.000Z', kind: 'skipped_unchanged', evidenceRev: 'rev-1' },
  ],
  createdAt: '2026-12-16T07:00:00.000Z',
  ...patch,
});
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let root: { render(node: unknown): void; unmount(): void }, host: HTMLElement, fetches: string[], handoffReply: () => Promise<Response>;
beforeEach(() => {
  fetches = [];
  handoffReply = async () => reply({ handoffs: [group()], bots: { scout: { slug: 'scout', name: 'Scout' }, ledger: { slug: 'ledger', name: 'Ledger' } } });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input); fetches.push(url);
    if (url.startsWith('/api/routine-handoffs?')) return handoffReply();
    if (url.startsWith('/api/routine-history')) return reply({ rows: [], observingSince: '2026-01-01T00:00:00Z', incomplete: false, observing: true });
    if (url.endsWith('/progress')) return reply({ available: true, status: 'ok', routineId: 'routine-1', progress: null, updatedAt: null, bytes: 0, maxBytes: 8192 });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  t3.call = async () => ({}); t3.dispatch = async () => ({ sequence: 1 });
  useApp.setState({ bots: { scout, ledger }, threads: {}, machines: null, tasks: [structuredClone(task)], detailsTab: 'details', routineAlerts: {}, routineFocus: null, selected: null, exchangeBotSlug: null, settings: { ...useApp.getState().settings, timezone: 'UTC' } });
  host = document.createElement('main'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const button = (text: string) => [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === text);
const renderDetail = async () => { await act(async () => root.render(h(RoutineDetail, { bot: scout, task, onBack() {}, onEdit() {} }))); await settle(); };

test('a routine with handoffs shows who asked whom, the last ask and answer, what changed, counts and a timeline', async () => {
  await renderDetail();
  assert.ok(fetches.includes('/api/routine-handoffs?routineId=routine-1'));
  const text = host.textContent ?? '';
  assert.match(text, /Bot handoffs/);
  const card = host.querySelector('article[id="routine-handoff-h_0123456789abcdef0123"]')!;
  assert.ok(card, 'the group has its own focusable card');
  assert.equal(card.getAttribute('aria-label'), 'Scout to Ledger, item invoice-1042');
  assert.match(card.textContent!, /Item invoice-1042/);
  assert.match(card.textContent!, /Last asked · .*2026/);
  assert.match(card.textContent!, /Is invoice 1042 approved\?/);
  assert.match(card.textContent!, /Not yet: waiting on finance\./);
  assert.match(card.textContent!, /What changed · evidence rev-1/);
  assert.match(card.textContent!, /Finance was cc’d\./);
  assert.match(card.textContent!, /Answered/);
  assert.match(card.textContent!, /1 wake · 2 skipped unchanged · 1 answer/);
  const toggle = button('Show timeline (4)')!;
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  await act(async () => toggle.click());
  assert.equal(button('Hide timeline')!.getAttribute('aria-expanded'), 'true');
  const items = [...card.querySelectorAll('ol li')].map((li) => li.textContent);
  assert.equal(items.length, 4);
  assert.match(items[0]!, /^Skipped: nothing changed/, 'newest first');
  assert.match(items.at(-1)!, /^Woke Ledger/);
});

test('an unconfirmed wake says a resend retries it; links open the exchange and the other Bot', async () => {
  handoffReply = async () => reply({ handoffs: [group({ lastAnswer: undefined, lastAnsweredAt: undefined, answeredRequestId: undefined, lastFailure: { at: '2026-12-16T09:00:00.000Z', evidenceRev: 'rev-2', reason: 'unconfirmed' }, counts: { woke: 1, skipped_unchanged: 0, record_only: 0, answered: 0, failed: 1 }, events: [{ at: '2026-12-16T09:00:00.000Z', kind: 'failed', evidenceRev: 'rev-2', reason: 'unconfirmed' }] })], bots: {} });
  await renderDetail();
  const card = host.querySelector('article')!;
  assert.match(card.textContent!, /No answer recorded yet\./);
  assert.match(card.textContent!, /Not confirmed/);
  assert.match(card.textContent!, /The wake for evidence rev-2 isn't confirmed yet\. Sending it again retries the same message, so Ledger can't get it twice\./);
  assert.doesNotMatch(card.textContent!, /next run/i, 'no promise about a next run');
  await act(async () => button('Show timeline (1)')!.click());
  assert.match(card.querySelector('ol')!.textContent!, /Delivery not confirmed/);
  await act(async () => button('Open exchange')!.click());
  assert.equal(useApp.getState().selected, 'scout');
  assert.equal(useApp.getState().exchangeBotSlug, 'ledger');
  await act(async () => button('Open Ledger')!.click());
  assert.equal(useApp.getState().selected, 'ledger');
});

test('a refused wake says it was refused, not that it will be retried', async () => {
  handoffReply = async () => reply({ handoffs: [group({ lastFailure: { at: '2026-12-16T09:00:00.000Z', evidenceRev: 'rev-3', reason: 'refused' }, events: [{ at: '2026-12-16T09:00:00.000Z', kind: 'failed', evidenceRev: 'rev-3', reason: 'refused' }] })], bots: {} });
  await renderDetail();
  const card = host.querySelector('article')!;
  assert.match(card.textContent!, /Refused/);
  assert.match(card.textContent!, /Not delivered: Ledger's conversation refused the wake for evidence rev-3\./);
  await act(async () => button('Show timeline (1)')!.click());
  assert.match(card.querySelector('ol')!.textContent!, /Refused: not delivered/);
});

test('Bots on different machines get no empty exchange: only the recipient is linked', async () => {
  useApp.setState({ bots: { scout, ledger: { ...ledger, activeEnvironmentId: 'env-remote' } } });
  await renderDetail();
  assert.equal(button('Open exchange'), undefined);
  assert.ok(button('Open Ledger'));
});

test('an ambiguous (not yet linked) routine of the Bot still shows its handoffs', async () => {
  const nova = { ...ledger, slug: 'nova', name: 'Nova', projectId: 'project', mainThreadId: 'thread-nova' };
  const shared = { ...task, threadId: null, threadMode: 'new_thread' };
  useApp.setState({ bots: { scout, ledger, nova }, tasks: [shared] });
  await act(async () => root.render(h(RoutineDetail, { bot: scout, task: shared, onBack() {}, onEdit() {} })));
  await settle();
  assert.ok(host.querySelector('article[id="routine-handoff-h_0123456789abcdef0123"]'), 'handoffs are shown for an ambiguous routine');
});

test('a ledger change from the gateway refreshes the open handoffs', async () => {
  await renderDetail();
  const before = fetches.filter((url) => url.startsWith('/api/routine-handoffs?')).length;
  handoffReply = async () => reply({ handoffs: [group({ lastAnswer: 'Approved now.' })], bots: {} });
  await act(async () => { notifyRoutineHandoffs(); await new Promise((resolve) => setTimeout(resolve, 300)); });
  await settle();
  assert.equal(fetches.filter((url) => url.startsWith('/api/routine-handoffs?')).length, before + 1);
  assert.match(host.querySelector('article')!.textContent!, /Approved now\./);
});

test('no handoffs, or an older gateway without the route, keeps the section out of the routine', async () => {
  handoffReply = async () => reply({ handoffs: [], bots: {} });
  await renderDetail();
  assert.ok(!(host.textContent ?? '').includes('Bot handoffs'));
  await act(async () => root.unmount());
  root = createRoot(host);
  handoffReply = async () => new Response('{}', { status: 404 });
  await renderDetail();
  assert.ok(!(host.textContent ?? '').includes('Bot handoffs'));
  assert.deepEqual(await readRoutineHandoffs({ routineId: 'x' }), { handoffs: [], bots: {} });
});

test('a handoff link focuses its group once, then the request is spent', async () => {
  useApp.setState({ routineFocus: { slug: 'scout', routineId: 'routine-1', handoffId: 'h_0123456789abcdef0123' } });
  await renderDetail();
  assert.equal(document.activeElement?.id, 'routine-handoff-h_0123456789abcdef0123');
  assert.equal(useApp.getState().routineFocus, null);
});

test('the routine row carries a concise badge; each Bot\'s Activity lists both sides and opens the sending routine', async () => {
  await act(async () => root.render(h(RoutineRow, { task, onOpen() {}, handoffs: [group()], botSlug: 'scout' })));
  assert.match(host.textContent!, /1 handoff · 2 wakes saved/);
  await act(async () => root.render(h(RoutineRow, { task, onOpen() {}, handoffs: [group()], botSlug: 'ledger' })));
  assert.ok(!host.textContent!.includes('handoff'), 'only the sending Bot\'s routine shows the badge');

  await act(async () => root.render(h(BotHandoffsActivity, { bot: ledger })));
  await settle();
  assert.ok(fetches.includes('/api/routine-handoffs?bot=ledger'));
  assert.match(host.textContent!, /Routine handoffs/);
  assert.match(host.textContent!, /From Scout · Hourly inbox sweep/);
  await act(async () => root.render(h(BotHandoffsActivity, { bot: scout })));
  await settle();
  const row = [...host.querySelectorAll('button')].find((el) => el.textContent!.includes('Sent → Ledger'))!;
  assert.ok(row);
  assert.match(row.getAttribute('aria-label')!, /Sent → Ledger, Hourly inbox sweep, item invoice-1042: Answered\. Open the routine\./);
  await act(async () => row.click());
  assert.deepEqual(useApp.getState().routineFocus, { slug: 'scout', routineId: 'routine-1', handoffId: 'h_0123456789abcdef0123' });
  assert.equal(useApp.getState().selected, 'scout');
  assert.equal(useApp.getState().detailsOpen, true);
});

test('summary and status helpers match answers to the latest request, not to times', () => {
  const answered = group();
  // Answered later than the latest ask, but to an older request: still waiting.
  const waiting = group({ id: 'h_1', key: 'b', latestRequestId: 'r_0000000000000002', answeredRequestId: 'r_0000000000000001', lastAnsweredAt: '2026-12-16T08:30:00.000Z' });
  // Answered before a clock skew made the ask look later: still answered.
  const skewed = group({ id: 'h_3', key: 'd', lastAnsweredAt: '2026-12-16T06:00:00.000Z' });
  const recorded = group({ id: 'h_2', key: 'c', lastAsked: undefined, lastAskedAt: undefined, lastAnswer: undefined, lastAnsweredAt: undefined, latestRequestId: undefined, answeredRequestId: undefined, counts: { woke: 0, skipped_unchanged: 0, record_only: 3, answered: 0, failed: 0 } });
  const refused = group({ id: 'h_4', key: 'e', lastFailure: { at: '2026-12-16T09:00:00.000Z', evidenceRev: 'x', reason: 'refused' } });
  const unconfirmed = group({ id: 'h_5', key: 'f', lastFailure: { at: '2026-12-16T09:00:00.000Z', evidenceRev: 'x', reason: 'unconfirmed' } });
  assert.equal(handoffStatus(answered), 'answered');
  assert.equal(handoffStatus(waiting), 'waiting');
  assert.equal(handoffStatus(skewed), 'answered');
  assert.equal(handoffStatus(recorded), 'recorded');
  assert.equal(handoffStatus(refused), 'refused');
  assert.equal(handoffStatus(unconfirmed), 'unconfirmed');
  assert.deepEqual(routineHandoffSummary([answered, waiting, recorded], 'routine-1', 'scout'), { groups: 3, skipped: 7, waiting: 1, failed: 0 });
});

test('Activity shows a load failure with Retry instead of hiding it', async () => {
  handoffReply = async () => reply({ error: 'boom' }, 500);
  await act(async () => root.render(h(BotHandoffsActivity, { bot: scout })));
  await settle();
  assert.match(host.textContent!, /Couldn't load routine handoffs\./);
  handoffReply = async () => reply({ handoffs: [group()], bots: {} });
  await act(async () => button('Retry')!.click());
  await settle();
  assert.ok(!host.textContent!.includes("Couldn't load"));
  assert.match(host.textContent!, /Sent → Ledger/);
});

const renderDetails = async () => { await act(async () => root.render(h(Details, { bot: useApp.getState().bots[useApp.getState().selected ?? 'scout'], threadId: 'thread-scout' }))); await settle(); };

test('end to end: an Activity link waits for routines that are still loading, then focuses the handoff in its routine', async () => {
  useApp.setState({ tasks: [] });
  await act(async () => root.render(h(BotHandoffsActivity, { bot: ledger })));
  await settle();
  const row = [...host.querySelectorAll('button')].find((el) => el.textContent!.includes('From Scout'))!;
  await act(async () => row.click());
  assert.equal(useApp.getState().selected, 'scout');
  await renderDetails();
  assert.match(host.textContent!, /Handoff history/);
  assert.match(host.textContent!, /Loading the routine…/);
  assert.ok(useApp.getState().routineFocus, 'the request waits for the routine');
  assert.ok(host.querySelector('article[id="routine-handoff-h_0123456789abcdef0123"]'), 'its handoffs are already listed');

  // T3's routines arrive late: the routine's own page opens with the handoff in view.
  await act(async () => useApp.setState({ tasks: [structuredClone(task)] }));
  await settle();
  assert.ok(!host.textContent!.includes('Handoff history'));
  assert.match(host.textContent!, /Hourly inbox sweep/);
  assert.equal(document.activeElement?.id, 'routine-handoff-h_0123456789abcdef0123');
  assert.equal(useApp.getState().routineFocus, null);
});

test('end to end: a deleted or unlinked routine shows its handoff history instead of nothing', async () => {
  useApp.setState({ tasks: [{ ...structuredClone(task), id: 'another-routine' }] });
  await act(async () => root.render(h(BotHandoffsActivity, { bot: ledger })));
  await settle();
  await act(async () => [...host.querySelectorAll('button')].find((el) => el.textContent!.includes('From Scout'))!.click());
  await renderDetails();
  assert.match(host.textContent!, /Handoff history/);
  assert.match(host.textContent!, /This routine isn't available: it may have been deleted, or it isn't linked to Scout\./);
  assert.match(host.textContent!, /Hourly inbox sweep/, 'the routine title comes from its handoffs');
  assert.equal(document.activeElement?.id, 'routine-handoff-h_0123456789abcdef0123');
  assert.equal(useApp.getState().routineFocus, null);
  await act(async () => button('Back')!.click());
  await settle();
  assert.ok(!host.textContent!.includes('Handoff history'), 'Back leaves the history');
});
