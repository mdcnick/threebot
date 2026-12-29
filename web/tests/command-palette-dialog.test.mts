// The Cmd+K palette as people use it: what an empty query offers, `>` command mode, ranking, gated and
// contextual actions, and the keyboard.
import assert from 'node:assert/strict';
import { test, after, beforeEach, afterEach } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'http://palette.test', width: 1280, height: 800, settings: { device: { prefersReducedMotion: 'reduce' } } }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'localStorage', 'location', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'IntersectionObserver', 'ResizeObserver', 'getComputedStyle', 'matchMedia']) Object.defineProperty(globalThis, key, { configurable: true, value: typeof window[key] === 'function' && (key === 'getComputedStyle' || key === 'matchMedia') ? window[key].bind(window) : window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getClientRects = () => [{ width: 32, height: 32 }] as unknown as DOMRectList;
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' }, plugins: [{ name: 'palette', resolveId: id => id.endsWith('virtual:palette') ? '\0palette' : undefined, load: id => id === '\0palette' ? `export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client'; export { SearchDialog } from ${JSON.stringify(src + 'components/SearchDialog.tsx')}; export { WorkRows } from ${JSON.stringify(src + 'components/useWorkOverview.ts')}; export { setKeyboardShortcutsMode } from ${JSON.stringify(src + 'lib/shortcuts.ts')}; export * from ${JSON.stringify(src + 'store.ts')}; export { environmentT3, t3, threadKey } from ${JSON.stringify(src + 'lib/t3.ts')};` : undefined }], ssr: { noExternal: true }, build: { ssr: 'virtual:palette', write: false, rollupOptions: { output: { codeSplitting: false } } } });
const directory = await mkdtemp(path.join(tmpdir(), 'bot-palette-test-'));
await writeFile(path.join(directory, 'entry.mjs'), entryChunk(bundle).code);
const { createElement: h, act, createRoot, SearchDialog, WorkRows, setKeyboardShortcutsMode, useApp, environmentT3, t3, threadKey } = await import(pathToFileURL(path.join(directory, 'entry.mjs')).href);

const bot = { slug: 'sample', name: 'Sample', projectId: 'project', mainThreadId: 'main', shape: 'blob', color: 'blue', createdAt: '2026-01-01', workspaceRoot: '/fixture', notifications: true };
const quiet = { ...bot, slug: 'quiet', name: 'Quiet', projectId: 'quiet-project', mainThreadId: 'quiet-main' };
const shell = (id: string, updatedAt: string) => ({ id, projectId: 'project', title: 'Conversation', status: 'completed', activityRunStatus: null, pendingRuntimeRequest: null, settledOverride: null, settledAt: null, archivedAt: null, snoozedUntil: null, lineage: { parentThreadId: null, rootThreadId: id }, updatedAt });
const model = { instanceId: 'codex', model: 'gpt-fast' };
const providers = [{ instanceId: 'codex', driver: 'codex', displayName: 'Codex', models: [{ slug: 'gpt-fast', name: 'GPT Fast' }, { slug: 'gpt-deep', name: 'GPT Deep' }] }];
const routine = { id: 'routine-1', title: 'Watch prices', prompt: 'Check the price list', enabled: true, schedule: { type: 'interval', everyMs: 3_600_000 }, projectId: 'project', threadId: null, workspaceStrategy: { type: 'root' }, modelSelection: model, runtimeMode: 'auto', interactionMode: 'default', runCount: 1, lastRunAt: null, lastRunStatus: null, lastRunError: null, nextRunAt: null };
let root, host, calls;

beforeEach(() => {
  calls = [];
  localStorage.clear();
  setKeyboardShortcutsMode('auto');
  useApp.setState({
    searchSession: { query: '', filter: 'All', index: 0, scrollTop: 0 }, dialog: 'search', bots: { sample: bot, quiet }, historicalBots: {}, rooms: {},
    threads: { main: shell('main', '2026-01-02T00:00:00Z'), 'quiet-main': shell('quiet-main', '2026-01-01T00:00:00Z') }, previews: {}, projects: {}, providers, providerModelPreferences: {},
    selected: null, selectedThreadId: null, page: null, routineAlerts: {}, machines: null, searchResultRevision: 0, focusMode: false, detailsOpen: false, detailsTab: 'details', sidebarCompact: false, settings: { sections: [] }, tasks: [], toast: null,
    runtimeFeatures: { ...useApp.getState().runtimeFeatures, sideChats: false },
  });
  t3.call = async (tag, payload) => {
    calls.push({ tag, payload });
    if (tag === 'scheduledTasks.runNow') return { task: { ...routine, runCount: 2 } };
    return tag === 'orchestration.searchThreads' ? { matches: [] } : { entries: [], truncated: false };
  };
  t3.dispatch = async (command) => { calls.push({ tag: 'dispatch', payload: command }); return { sequence: 1 }; };
  globalThis.fetch = async () => Response.json({ configured: false });
  host = document.createElement('main'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true, force: true }); });

const open = () => act(async () => root.render(h(SearchDialog)));
const input = () => document.querySelector<HTMLInputElement>('.search-dialog input');
const type = (value: string) => act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input(), value); input().dispatchEvent(new window.Event('input', { bubbles: true })); });
const key = (name: string, init: KeyboardEventInit = {}) => act(async () => { input().dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init })); });
const options = () => [...document.querySelectorAll<HTMLElement>('[role=option]')];
const titles = () => options().map((option) => option.querySelector('span > span').textContent);
const headers = () => [...document.querySelectorAll('.search-results > [aria-hidden=true]')].map((header) => header.textContent);
const pressed = () => document.querySelector('.search-filters [aria-pressed=true]')?.textContent;

test('an empty query offers what needs you, recent Bots and quick actions with shortcut badges', async () => {
  const waiting = (id: string, title: string, updatedAt: string, parent: string | null, extra = {}) => ({ ...shell(id, updatedAt), title, pendingRuntimeRequest: { id: `${id}-request` }, lineage: { parentThreadId: parent, rootThreadId: parent ?? id }, ...extra });
  useApp.setState({ threads: { ...useApp.getState().threads,
    'side-1': waiting('side-1', 'Approve the deploy', '2026-01-03T00:00:00Z', 'main'),
    // Same project as Sample, but started from Quiet's chat: Work's owner is Quiet.
    'side-2': waiting('side-2', 'Pick a date', '2026-01-02T12:00:00Z', 'quiet-main'),
    old: waiting('old', 'Archived ask', '2026-01-04T00:00:00Z', 'main', { archivedAt: '2026-01-04' }),
    orphan: waiting('orphan', 'Nobody owns this', '2026-01-05T00:00:00Z', null),
  } });
  await open();
  assert.deepEqual(headers(), ['Needs you', 'Recent Bots', 'Quick actions']);
  const list = titles();
  assert.deepEqual(list.slice(0, 2), ['Approve the deploy', 'Pick a date'], 'archived and ownerless asks stay out');
  assert.match(options()[1].textContent, /Quiet/, 'owned by the Bot whose chat started it, not by project');
  assert.deepEqual(list.slice(2, 4), ['Sample', 'Quiet'], 'most recently active Bot first');
  for (const action of ['Open Work', 'New Bot', 'Open Settings', 'Toggle sidebar']) assert.ok(list.includes(action), `quick action ${action}`);
  assert.ok(!list.includes('Open Memory'), 'no Bot is open, so no Bot actions');
  const newBot = options().find((option) => option.textContent.includes('New Bot'));
  assert.equal(newBot.querySelector('.rounded-md'), null, 'shortcut badge hidden in regular browser tabs by default');
  await act(async () => setKeyboardShortcutsMode('always'));
  const newBotWithShortcuts = options().find((option) => option.textContent.includes('New Bot'));
  assert.match(newBotWithShortcuts.querySelector('.rounded-md').textContent, /^(⌘N|Ctrl\+N)$/);
  assert.equal(options().find((option) => option.textContent.includes('Open Work')).textContent.includes('2 waiting for you'), true);
  await key('Enter');
  assert.equal(useApp.getState().selectedThreadId, 'side-1', 'Enter opens the waiting thread');
  assert.equal(useApp.getState().dialog, null);
});

test('a proposed draft waits among what needs you, counts, and opens its Bot chat', async () => {
  const draft = { id: 'draft:one', title: 'Kit', bot: quiet, inApp: true, group: 'needs', status: 'Needs you', request: { kind: 'draft', state: 'draft' }, at: '2026-01-02T12:00:00Z', startedAt: null, endedAt: null };
  const other = { ...draft, id: 'child', title: 'On another machine', request: { kind: 'inline', id: 'r' } };
  useApp.setState({ selected: 'sample', selectedThreadId: 'side', threads: { ...useApp.getState().threads, main: { ...shell('main', '2026-01-03T00:00:00Z'), title: 'Approve the deploy', pendingRuntimeRequest: { id: 'r' } } } });
  await act(async () => root.render(h(WorkRows.Provider, { value: [draft, other] }, h(SearchDialog))));
  assert.deepEqual(titles().slice(0, 2), ['Approve the deploy', 'Message to Kit'], 'newest first, and only drafts come from Work');
  assert.equal(options().find((option) => option.textContent.includes('Open Work')).textContent.includes('2 waiting for you'), true);
  await key('ArrowDown'); await key('Enter');
  const { selected, selectedThreadId, dialog } = useApp.getState();
  assert.deepEqual({ selected, selectedThreadId, dialog }, { selected: 'quiet', selectedThreadId: null, dialog: null });
});

test('> switches to commands only, ranks multi-word matches, and runs the action', async () => {
  await open();
  await type('> new bot');
  assert.equal(pressed(), 'Actions');
  assert.ok(options().every((option) => option.textContent.endsWith('Action')), 'only actions in command mode');
  assert.equal(titles()[0], 'New Bot');
  await key('Enter');
  assert.equal(useApp.getState().dialog, 'new-bot');
});

test('the palette reaches templates, new routines and the active Bot computer directly', async () => {
  useApp.setState({ selected: bot.slug });
  await open();
  await type('> browse templates');
  assert.equal(titles()[0], 'Browse Templates');
  await type('> new routine');
  assert.equal(titles()[0], 'New routine');
  await type('> open computer');
  assert.equal(titles()[0], 'Open computer');
  await key('Enter');
  assert.deepEqual(useApp.getState().dialog, { kind: 'computer', slug: bot.slug });
});

test('searching and opening a file stay on its Bot machine even when thread IDs coincide', async () => {
  const linked = { ...quiet, environmentId: 'desk', mainThreadId: bot.mainThreadId, workspaceRoot: '/other' };
  const remote: { tag: string; payload: any }[] = [];
  environmentT3('desk').call = async (tag, payload) => {
    remote.push({ tag, payload });
    if (tag === 'projects.searchEntries') return { entries: [{ path: 'report.txt', kind: 'file' }], truncated: false };
    return { relativeUrl: '/files/report.txt' };
  };
  const pending = { ...linked, slug: 'pending', mainThreadId: null, workspaceRoot: '/unplaced' };
  useApp.setState({ machines: [{ environmentId: 'desk', route: 'direct' }], bots: { sample: bot, quiet: linked, pending }, searchSession: { query: 'report', filter: 'Files', index: 0, scrollTop: 0 } });
  await open();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 270)); });
  assert.deepEqual(calls.filter(c => c.tag === 'projects.searchEntries').map(c => c.payload.cwd), ['/fixture']);
  assert.deepEqual(remote.filter(c => c.tag === 'projects.searchEntries').map(c => c.payload.cwd), ['/other']);
  assert.equal(titles()[0], 'report.txt');
  await key('Enter');
  for (let i = 0; i < 30 && !remote.some(c => c.tag === 'assets.createUrl'); i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  }
  const grant = remote.find(c => c.tag === 'assets.createUrl');
  assert.equal(grant?.payload.resource.path, 'report.txt');
  assert.equal(grant?.payload.resource.threadId, bot.mainThreadId);
  assert.ok(!calls.some(c => c.tag === 'assets.createUrl'));
});

test('typing ranks actions alongside Bots, best section first', async () => {
  await open();
  await type('dark');
  assert.equal(headers()[0], 'Actions');
  assert.equal(titles()[0], document.documentElement.classList.contains('dark') ? 'Switch to light theme' : 'Switch to dark theme');
  await type('quie');
  assert.equal(headers()[0], 'Bots');
  assert.equal(titles()[0], 'Quiet');
});

test('Tab and Shift+Tab cycle the filters; leaving Actions drops the > prefix', async () => {
  await open();
  await key('Tab');
  assert.equal(pressed(), 'Actions');
  await key('Tab', { shiftKey: true });
  assert.equal(pressed(), 'All');
  await type('>sett');
  assert.equal(pressed(), 'Actions');
  await key('Tab');
  assert.equal(pressed(), 'Bots');
  assert.equal(input().value, 'sett');
  assert.equal(document.activeElement, input(), 'focus stays in the field');
});

test('Open Projects appears only when the Projects beta is on', async () => {
  await open();
  await type('>projects');
  assert.ok(!titles().includes('Open Projects'));
  await act(async () => useApp.setState({ settings: { sections: [], beta: { projects: true } }, settingsConfirmed: true }));
  assert.equal(titles()[0], 'Open Projects');
  await key('Enter');
  assert.equal(useApp.getState().page, 'projects');
});

test('Focus is available from the palette without keyboard shortcuts', async () => {
  useApp.setState({ selected: 'sample', detailsOpen: true });
  await open();
  await type('>focus');
  assert.equal(titles()[0], 'Enter Focus mode');
  await key('Enter');
  const state = useApp.getState();
  assert.deepEqual([state.dialog, state.focusMode, state.detailsOpen], [null, true, false]);
});

test('Bot actions appear only while a Bot is open and act on that Bot', async () => {
  useApp.setState({ selected: 'sample', runtimeFeatures: { ...useApp.getState().runtimeFeatures, sideChats: true } });
  await open();
  await type('>');
  assert.equal(headers()[0], 'Sample');
  for (const action of ['Switch model…', 'Show Details drawer', 'Open Details', 'Open Memory', 'Open Library', 'Open Instructions', 'Start side chat', 'Copy Bot link']) assert.ok(titles().includes(action), action);
  assert.ok(!titles().includes('Back to main chat'), 'already on the main chat');
  await type('>memory');
  await key('Enter');
  const state = useApp.getState();
  assert.deepEqual([state.dialog, state.detailsOpen, state.detailsTab], [null, true, 'memory']);
  // Moving forward in history like a search result: going Back from the palette would close Details again.
  assert.equal(state.searchResultRevision, 1);
});

test('Bot actions stay out on pages that keep a Bot selected but do not show its chat', async () => {
  for (const page of ['work', 'map', 'room']) {
    useApp.setState({ selected: 'sample', page, dialog: 'search' });
    await open();
    await type('>');
    assert.ok(!titles().includes('Open Memory'), page);
    assert.ok(titles().includes('New Bot'), page);
    await act(async () => root.render(null));
  }
});

test('Switch model lists the models, Esc backs out, Enter sets the Bot model', async () => {
  useApp.setState({ selected: 'sample', threads: { ...useApp.getState().threads, main: { ...shell('main', '2026-01-02T00:00:00Z'), modelSelection: model } } });
  await open();
  await type('switch mod');
  assert.equal(titles()[0], 'Switch model…');
  assert.match(options()[0].textContent, /Sample · Fast/, 'shows the current model');
  await key('Enter');
  assert.deepEqual(titles(), ['GPT Fast', 'GPT Deep']);
  assert.equal(input().value, '');
  await key('Escape');
  assert.equal(useApp.getState().dialog, 'search', 'Esc leaves the model list, not the palette');
  assert.ok(titles().includes('New Bot'));
  await type('switch mod'); await key('Enter');
  await type('deep');
  assert.deepEqual(titles(), ['GPT Deep']);
  await key('Enter');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.equal(useApp.getState().dialog, null);
  const mutate = calls.find((call) => call.tag === 'projects.mutate');
  assert.deepEqual(mutate.payload.defaultModelSelection, { instanceId: 'codex', model: 'gpt-deep', options: [] });
  assert.equal(calls.find((call) => call.tag === 'dispatch').payload.type, 'thread.model-selection.set');
  assert.equal(useApp.getState().toast, 'Sample now uses GPT Deep');
});

test('with another conversation open, Switch model shows and changes only that thread', async () => {
  const deep = { instanceId: 'codex', model: 'gpt-deep' };
  useApp.setState({ selected: 'sample', selectedThreadId: 'side', threads: { ...useApp.getState().threads, main: { ...shell('main', '2026-01-02T00:00:00Z'), modelSelection: model }, side: { ...shell('side', '2026-01-02T00:00:00Z'), modelSelection: deep } } });
  await open();
  await type('switch mod');
  assert.match(options()[0].textContent, /Sample · Deep/, 'shows the open thread model, not the main chat one');
  await key('Enter');
  assert.deepEqual(options().filter((option) => option.textContent.endsWith('Current')).map((option) => option.querySelector('span > span').textContent), ['GPT Deep']);
  await type('fast'); await key('Enter');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.deepEqual(calls.filter((call) => call.tag === 'dispatch').map((call) => call.payload), [{ type: 'thread.model-selection.set', threadId: 'side', modelSelection: { instanceId: 'codex', model: 'gpt-fast', options: [] } }]);
  assert.ok(!calls.some((call) => call.tag === 'projects.mutate'), 'the project default stays');
  assert.equal(useApp.getState().toast, 'This conversation now uses GPT Fast');
});

test('a conversation opened before its shell arrived still gets the model change, not the Bot', async () => {
  useApp.setState({ selected: 'sample', selectedThreadId: 'late' });
  await open();
  await type('switch mod'); await key('Enter');
  await type('fast'); await key('Enter');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.deepEqual(calls.filter((call) => call.tag === 'dispatch').map((call) => [call.payload.type, call.payload.threadId]), [['thread.model-selection.set', 'late']]);
  assert.ok(!calls.some((call) => call.tag === 'projects.mutate'), 'the project default stays');
});

test('a thread without its own model shows the project default as current', async () => {
  useApp.setState({ selected: 'sample', selectedThreadId: 'side', projects: { project: { id: 'project', defaultModelSelection: model } }, threads: { ...useApp.getState().threads, side: shell('side', '2026-01-02T00:00:00Z') } });
  await open();
  await type('switch mod'); await key('Enter');
  assert.deepEqual(options().filter((option) => option.textContent.endsWith('Current')).map((option) => option.querySelector('span > span').textContent), ['GPT Fast']);
});

test('a thread on a paired machine changes its model through that machine with the raw thread id', async () => {
  const remote: { tag: string; payload: any }[] = [];
  environmentT3('desk').dispatch = async (command) => { remote.push({ tag: 'dispatch', payload: command }); return { sequence: 1 }; };
  // That machine has Claude and this one Codex: only Claude can answer there.
  const desk = [{ instanceId: 'claude', driver: 'claudeAgent', displayName: 'Claude', enabled: true, status: 'ready', models: [{ slug: 'opus', name: 'Opus' }, { slug: 'sonnet', name: 'Sonnet' }] }];
  environmentT3('desk').call = async () => ({ providers: desk });
  environmentT3('desk').stream = (_tag, _payload, onItem) => { queueMicrotask(() => onItem({ type: 'snapshot', config: { providers: desk } })); return { cancel() {}, done: new Promise(() => {}), live: () => true }; };
  const remoteKey = threadKey({ environmentId: 'desk', threadId: 'side' });
  useApp.setState({ selected: 'sample', selectedThreadId: remoteKey, threads: { ...useApp.getState().threads, [remoteKey]: { ...shell('side', '2026-01-02T00:00:00Z'), modelSelection: { instanceId: 'claude', model: 'opus' } } } });
  await open();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  await type('switch mod'); await key('Enter');
  assert.ok(!titles().some((title) => title.includes('GPT')), 'no model of this machine');
  await type('sonnet'); await key('Enter');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.deepEqual(remote.map((call) => call.payload), [{ type: 'thread.model-selection.set', threadId: 'side', modelSelection: { instanceId: 'claude', model: 'sonnet', options: [] } }]);
  assert.ok(!calls.some((call) => call.tag === 'dispatch' || call.tag === 'projects.mutate'), 'nothing reaches this machine');
});

test('a message found in a topic says which topic, and one in the main chat only the Bot', async () => {
  useApp.setState({ threads: { ...useApp.getState().threads, trip: { ...shell('trip', '2026-01-02T00:00:00Z'), title: 'Trip to Lisbon', createdAt: '2026-01-02T00:00:00Z' } } });
  t3.call = async (tag, payload) => {
    calls.push({ tag, payload });
    return tag === 'orchestration.searchThreads'
      ? { matches: [{ threadId: 'trip', projectId: 'project', messageId: 'm1', snippet: 'the ferry leaves at nine' }, { threadId: 'main', projectId: 'project', messageId: 'm2', snippet: 'ferry tickets' }] }
      : { entries: [], truncated: false };
  };
  await open();
  await type('ferry');
  const hits = () => options().filter((option) => /ferry/.test(option.textContent));
  for (let tries = 0; tries < 40 && hits().length < 2; tries++) await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
  assert.deepEqual(hits().map((option) => option.querySelector('span > span').textContent), ['Sample · Trip to Lisbon', 'Sample']);
});

test('a failed thread model change reports the error', async () => {
  t3.dispatch = async () => { throw new Error('Thread is gone'); };
  useApp.setState({ selected: 'sample', selectedThreadId: 'side', threads: { ...useApp.getState().threads, side: { ...shell('side', '2026-01-02T00:00:00Z'), modelSelection: model } } });
  await open();
  await type('switch mod'); await key('Enter');
  await type('deep'); await key('Enter');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.equal(useApp.getState().toast, 'Thread is gone');
});

test('Run routine asks for a second Enter, Esc cancels it, and the run reports back', async () => {
  useApp.setState({ tasks: [routine] });
  await open();
  await type('run watch');
  assert.equal(titles()[0], 'Run routine: Watch prices');
  await key('Enter');
  assert.match(options()[0].textContent, /Press Enter again/);
  assert.equal(calls.filter((call) => call.tag === 'scheduledTasks.runNow').length, 0, 'nothing runs on the first Enter');
  await key('Escape');
  assert.equal(useApp.getState().dialog, 'search');
  assert.doesNotMatch(options()[0].textContent, /Press Enter again/);
  await key('Enter'); await key('Enter', { repeat: true });
  assert.equal(calls.filter((call) => call.tag === 'scheduledTasks.runNow').length, 0, 'a held Enter does not confirm');
  const armed = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
  options()[0].dispatchEvent(armed);
  assert.ok(armed.defaultPrevented, 'pointing at an option keeps focus in the field');
  await key('Enter');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.deepEqual(calls.find((call) => call.tag === 'scheduledTasks.runNow').payload, { id: 'routine-1' });
  assert.equal(useApp.getState().dialog, null);
  assert.equal(useApp.getState().toast, 'Started “Watch prices”');
});

test('a routine in a project shared by two Bots, with no owner on record, is not offered to run', async () => {
  useApp.setState({ tasks: [routine], bots: { sample: bot, quiet: { ...quiet, projectId: 'project' } } });
  await open();
  await type('>run');
  assert.ok(!titles().some((title) => title.startsWith('Run routine')));
});

test('a routine whose triggered turn is still in progress is skipped from quick run, while queued or finished ones remain', async () => {
  const inProgress = { ...routine, id: 'routine-ip', title: 'In progress job', lastRunStatus: 'succeeded', lastRunInProgress: true };
  const queued = { ...routine, id: 'routine-q', title: 'Queued job', lastRunStatus: 'succeeded', lastRunQueued: true, lastRunInProgress: true };
  const finished = { ...routine, id: 'routine-done', title: 'Finished job', lastRunStatus: 'succeeded', lastRunInProgress: false };
  useApp.setState({ tasks: [inProgress, queued, finished] });
  await open();
  await type('>run routine');
  assert.ok(!titles().includes('Run routine: In progress job'));
  assert.ok(titles().includes('Run routine: Queued job'));
  assert.ok(titles().includes('Run routine: Finished job'));
});

test('arrows move the active option, wrap at the ends, and drive aria-activedescendant', async () => {
  await open();
  const field = input();
  assert.equal(field.getAttribute('role'), 'combobox');
  assert.equal(field.getAttribute('aria-controls'), document.querySelector('[role=listbox]').id);
  const activeId = () => field.getAttribute('aria-activedescendant');
  const selectedId = () => document.querySelector('[role=option][aria-selected=true]').id;
  assert.equal(activeId(), options()[0].id);
  await key('ArrowDown');
  assert.equal(activeId(), options()[1].id);
  assert.equal(selectedId(), activeId());
  const blockedCtrlN = new window.KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { input().dispatchEvent(blockedCtrlN); });
  assert.equal(blockedCtrlN.defaultPrevented, false, 'Ctrl+N is not intercepted in regular browser tabs');
  assert.equal(activeId(), options()[1].id);
  await act(async () => setKeyboardShortcutsMode('always'));
  const activeCtrlN = new window.KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { input().dispatchEvent(activeCtrlN); });
  assert.equal(activeCtrlN.defaultPrevented, true, 'Ctrl+N navigates when shortcuts are active');
  assert.equal(activeId(), options()[2].id);
  await key('ArrowUp');
  await key('ArrowUp'); await key('ArrowUp');
  assert.equal(activeId(), options().at(-1).id, 'up from the first wraps to the last');
  await key('ArrowDown');
  assert.equal(activeId(), options()[0].id, 'down from the last wraps to the first');
  assert.ok(options().every((option) => option.tabIndex === -1), 'options stay out of the Tab order');
});

test('the palette opens keyboard shortcut help even in a regular browser tab', async () => {
  await open();
  await type('> keyboard shortcuts');
  assert.equal(titles()[0], 'Keyboard shortcuts');
  await key('Enter');
  assert.equal(useApp.getState().dialog, 'shortcuts');
});
