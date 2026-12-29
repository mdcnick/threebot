import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, mock, test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildOnce, domWindow, entryChunk, isModule } from './support.mts';
import { Window } from 'happy-dom';
import { fileURLToPath } from "node:url";

const window = domWindow(new Window({ url: 'https://bot.example/', settings: { navigation: { disableChildFrameNavigation: true }, enableImageFileLoading: false } }));
for (const key of ['window', 'document', 'localStorage', 'location', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'IntersectionObserver', 'ResizeObserver']) globalThis[key] = key === 'window' ? window : window[key];
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
const channels = [];
const NativeMessageChannel = globalThis.MessageChannel;
globalThis.MessageChannel = class extends NativeMessageChannel { constructor() { super(); channels.push(this); } };
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const source = (path) => fileURLToPath(new URL(`../src/${path}`, import.meta.url));
const chat = source('components/Chat.tsx');
const bundle = await buildOnce({
  configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': JSON.stringify('development') }, ssr: { noExternal: true },
  plugins: [{
    name: 'workspace-library-test',
    resolveId: (id) => id.endsWith('virtual:workspace-test') ? '\0workspace-test' : undefined,
    load: (id) => id === '\0workspace-test' ? `
      export * from ${JSON.stringify(source('lib/workspaceLinks.ts'))};
      export * from ${JSON.stringify(source('lib/library.ts'))};
      export * from ${JSON.stringify(source('components/WorkspaceResource.tsx'))};
      export { ArtifactHost } from ${JSON.stringify(source('components/ArtifactHost.tsx'))};
      export { Library } from ${JSON.stringify(source('components/Library.tsx'))};
      export { Chat, MessageContent } from ${JSON.stringify(chat)};
      export { useApp } from ${JSON.stringify(source('store.ts'))};
      export { t3, T3Client, environmentT3, threadKey } from ${JSON.stringify(source('lib/t3.ts'))};
      export { workspaceAssetUrl } from ${JSON.stringify(source('lib/workspaceAssets.ts'))};
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';
    ` : undefined,
    transform: (code, id) => isModule(id, chat) ? { code: code + '\nexport { MessageContent };', map: null } : undefined,
  }], build: { ssr: 'virtual:workspace-test', write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const entry = entryChunk(bundle);
assert.ok(entry);
const temporary = await mkdtemp(join(tmpdir(), 'bot-workspace-test-'));
let loaded;
try {
  const file = join(temporary, 'test.mjs');
  await writeFile(file, entry.code);
  loaded = await import(pathToFileURL(file).href);
} finally { await rm(temporary, { force: true, recursive: true }); }
const { libraryAge, libraryGroups, workspaceLinkPath, conversationLibrary, workspaceListingEntries, mergeLibraryEntries, filterLibraryEntries, WorkspaceResourceViewer, WorkspaceFileContext, MessageContent, Library, Chat, ArtifactHost, useApp, t3, createElement: h, createRoot, act } = loaded;
const rootPath = '/workspace/bots/example';
const bot = { slug: 'example', workspaceRoot: rootPath, name: 'Example', mainThreadId: 'main', projectId: 'project', shape: 'blob', color: 'teal' };
const workspace = { workspaceRoot: rootPath, threadId: 'main' };
const message = (text) => ({ id: 'message', ordinal: 1, type: 'assistant_message', text, startedAt: '2026-10-30T00:00:00Z', updatedAt: '2026-10-30T00:00:00Z', status: 'completed' });
let mounted;
let container;
let calls;
let rpc;
let fetches;
let fetchResponse;
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function mount(node) { await act(async () => { mounted.render(node); await flush(); }); }
async function click(element) { assert.ok(element, 'control exists'); await act(async () => { element.click(); await flush(); }); }
const button = (text) => [...document.querySelectorAll('button')].find((element) => element.textContent === text);

for (const [name, kind] of [['parity-note.txt', 'text'], ['parity-silence.wav', 'audio']]) test(`T3 preview contract opens ${name} while rejecting workspace-file signing`, async () => {
  rpc = async (tag, payload) => {
    assert.equal(tag, 'assets.createUrl');
    if (payload.resource._tag === 'workspace-file') throw new Error('Only browser documents and images can be previewed.');
    assert.deepEqual(payload.resource, { _tag: 'media-file', threadId: 'main', path: `library/${name}`, ...(kind === 'text' ? { disposition: 'attachment' } : {}) });
    return { relativeUrl: `/api/assets/fixture/${name}?signature=fixture` };
  };
  fetchResponse = () => new Response('Disposable text fixture.');
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: `library/${name}` }, title: name, onClose() {} }));
  assert.equal(!!document.querySelector('[role=alert]'), false, 'the supported resource opens without an error');
  if (kind === 'text') assert.match(document.querySelector('pre').textContent, /Disposable text fixture/);
  else assert.ok(document.querySelector('audio').controls);
});

test('workspace asset signing keeps linked environment scope and raw thread identity for text, audio and Office files', async () => {
  mock.method(loaded.T3Client.prototype, 'connect', () => {});
  const remote = loaded.environmentT3('fixture-remote');
  const signed = [];
  mock.method(remote, 'call', async (tag, payload) => { signed.push({ tag, payload }); return { relativeUrl: '/api/assets/fixture?token=a%2Bb%2F' }; });
  const threadId = loaded.threadKey({ environmentId: 'fixture-remote', threadId: 'same-id' });
  loaded.useApp.setState({ machines: [{ environmentId: 'fixture-remote', route: 'linked' }] });
  await assert.rejects(loaded.workspaceAssetUrl({ _tag: 'workspace-file', threadId, path: 'library/notes.txt' }), /paired directly/);
  assert.equal(signed.length, 0, 'a machine only linked is never asked');
  loaded.useApp.setState({ machines: [{ environmentId: 'fixture-remote', route: 'local' }] });
  await loaded.workspaceAssetUrl({ _tag: 'media-file', threadId, path: '/srv/a.png' });
  assert.equal(signed.length, 1, 'this machine by its own id is');
  loaded.useApp.setState({ machines: [{ environmentId: 'fixture-remote', route: 'direct' }] });
  for (const [name, disposition] of [['notes.txt', 'attachment'], ['audio.wav', undefined], ['budget.xlsx', 'attachment'], ['memo.docx', 'attachment']]) {
    const url = await loaded.workspaceAssetUrl({ _tag: 'workspace-file', threadId, path: 'library/' + name });
    assert.equal(url, '/t3/environments/fixture-remote/api/assets/fixture?token=a%2Bb%2F');
    assert.deepEqual(signed.at(-1), { tag: 'assets.createUrl', payload: { resource: { _tag: 'media-file', threadId: 'same-id', path: 'library/' + name, ...(disposition ? { disposition } : {}) } } });
  }
  assert.equal(calls.length, 0, 'no request falls back to the local T3');
});

test('resource diagnostics identify signing, HTTP and native media boundaries without signed query values', async () => {
  const diagnostics = [];
  mock.method(console, 'error', (...args) => diagnostics.push(args));
  rpc = async () => { throw new Error('Only browser documents and images can be previewed.'); };
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: 'library/notes.txt' }, title: 'notes.txt', onClose() {} }));
  assert.equal(diagnostics.at(-1)[1].stage, 'sign');
  assert.match(diagnostics.at(-1)[1].message, /Only browser documents/);
  rpc = async () => ({ relativeUrl: '/api/assets/fixture?token=private-signature' });
  fetchResponse = () => new Response('Unavailable', { status: 403 });
  await click(button('Retry'));
  assert.deepEqual(diagnostics.at(-1)[1], { stage: 'fetch', resourceType: 'workspace-file', fileKind: 'text', message: 'Asset HTTP 403' });
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: 'library/audio.wav' }, title: 'audio.wav', onClose() {} }));
  const audio = document.querySelector('audio');
  Object.defineProperty(audio, 'error', { value: { code: 4 } });
  await act(async () => audio.dispatchEvent(new Event('error')));
  assert.equal(diagnostics.at(-1)[1].stage, 'render');
  assert.equal(diagnostics.at(-1)[1].message, 'Media error 4');
  assert.doesNotMatch(JSON.stringify(diagnostics), /private-signature/);
});

beforeEach(() => {
  mock.restoreAll();
  calls = []; fetches = [];
  rpc = async (tag) => tag === 'assets.createUrl' ? { relativeUrl: '/assets/signed?token=fixture' } : { entries: [], truncated: false };
  fetchResponse = () => new Response('<html><body>Report</body></html>', { status: 200 });
  mock.method(t3, 'call', async (tag, payload) => { calls.push({ tag, payload }); return rpc(tag, payload); });
  mock.method(t3, 'stream', () => ({ cancel() {}, done: Promise.resolve(), live: () => false }));
  mock.method(globalThis, 'fetch', async (url) => { fetches.push(url); return fetchResponse(); });
  localStorage.clear();
  useApp.setState({ bots: { example: bot }, historicalBots: {}, threads: {}, tasks: [], selected: 'example', selectedThreadId: null, exchangeBotSlug: null, detailsOpen: false, settings: null, threadData: { main: { loaded: true, items: {}, runs: {}, requests: {} } } });
  container = document.createElement('div'); document.body.append(container);
  mounted = createRoot(container);
});
afterEach(async () => { await act(async () => mounted.unmount()); container.remove(); });

test('workspace resolver accepts only local files contained by the owning Bot workspace', () => {
  for (const href of [`${rootPath}/library/report.html`, `file://${rootPath}/library/report.html`, 'library/report.html', './library/report.html']) assert.equal(workspaceLinkPath(href, rootPath), 'library/report.html');
  assert.equal(workspaceLinkPath('report.html', rootPath, 'library/index.md'), 'library/report.html');
  assert.equal(workspaceLinkPath('../report.html', rootPath, 'library/nested/index.md'), 'library/report.html');
  assert.equal(workspaceLinkPath(`file://${rootPath}/library/a%20report.html`, rootPath), 'library/a report.html');
  for (const href of [
    'https://external.example/library/report.html', `https://bot.example${rootPath}/library/report.html`,
    '//external.example/library/report.html', '/etc/passwd', '/workspace/bots/example-other/report.html',
    '../other/report.html', 'library/../../outside.html', `${rootPath}/../other/report.html`,
    'file:///etc/passwd', `file://remote${rootPath}/library/report.html`,
    'library/%2e%2e/%2e%2e/outside.html', 'library/%252e%252e/outside.html',
    'library/unsafe\\name.html', 'library/bad%00.html', 'library/%broken.html', 'javascript:alert(1)', '%68ttps://external.example/report.html', '%2f%2fexternal.example/report.html', '#section', '/api/session',
  ]) assert.equal(workspaceLinkPath(href, rootPath), null, href);
});

test('workspace resolver accepts a Windows workspace written with either separator and refuses every way out', () => {
  for (const root of ['C:\\Users\\me\\.threebot\\bots\\example', 'C:/Users/me/.threebot/bots/example', 'c:\\USERS\\me\\.threebot\\bots\\example\\']) {
    for (const [href, expected, fromPath] of [
      ['library/report.pdf', 'library/report.pdf'], ['library\\report.pdf', 'library/report.pdf'], ['library%5Creport.pdf', 'library/report.pdf'],
      ['./notes.md', 'notes.md'], ['.\\notes.md', 'notes.md'],
      ['report.html', 'library/report.html', 'library/index.md'], ['..\\report.html', 'library/report.html', 'library/nested/index.md'],
      ['file:///C:/Users/me/.threebot/bots/example/library/report.pdf', 'library/report.pdf'],
      ['file:///c:/users/ME/.threebot/bots/EXAMPLE/library/report.pdf', 'library/report.pdf'],
      ['file:///C:/Users/me/.threebot/bots/example/library/a%20report.pdf#page=2', 'library/a report.pdf'],
      ['C:\\Users\\me\\.threebot\\bots\\example\\library\\report.pdf', 'library/report.pdf'],
      ['C:/Users/me/.threebot/bots/example/library/report.pdf', 'library/report.pdf'],
      ['c:\\users\\me\\.threebot\\bots\\example\\library\\Report.pdf', 'library/Report.pdf'],
      ['C:%5CUsers%5Cme%5C.threebot%5Cbots%5Cexample%5Clibrary%5Ca%20report.pdf', 'library/a report.pdf'],
    ]) assert.equal(workspaceLinkPath(href, root, fromPath), expected, `${root} ${href}`);
    for (const href of [
      '../secret.txt', '..\\secret.txt', '..%5Csecret.txt', 'library/../../secret.txt',
      'C:\\Users\\me\\.threebot\\bots\\example2\\secret.txt', 'C:\\Users\\me\\.threebot\\bots\\example\\..\\example2\\secret.txt',
      'C:\\Users\\me\\.threebot\\bots\\example', 'D:\\other\\file.txt', 'file:///D:/Users/me/.threebot/bots/example/file.txt',
      '\\\\server\\share\\file.txt', '//server/share/file.txt', 'file://host/share/file.txt', 'file:////server/share/file.txt',
      'C:\\', 'C:/', 'C:file.txt', '\\Users\\me\\.threebot\\bots\\example\\file.txt', '/Users/me/.threebot/bots/example/file.txt',
      'library/bad\u0000.txt', 'library/bad%00.txt', 'library/bad\n.txt', 'library/report.pdf:stream', 'library/.. /secret.txt', 'library/report.pdf.',
      'https://external.example/library/report.pdf', 'http://external.example/report.pdf', 'javascript:alert(1)', '#section',
    ]) assert.equal(workspaceLinkPath(href, root), null, `${root} ${JSON.stringify(href)}`);
  }
  const windows = { workspaceRoot: 'C:\\Users\\me\\.threebot\\bots\\example', threadId: 'main' };
  const entries = conversationLibrary([message('[Report](C:\\Users\\me\\.threebot\\bots\\example\\library\\report.html) [Again](<file:///C:/Users/me/.threebot/bots/example/library/report.html>) [Secret](C:\\Users\\me\\.threebot\\bots\\example2\\secret.html)')], windows);
  assert.deepEqual(entries.map((entry) => [entry.id, entry.title]), [['workspace:library/report.html', 'report.html']]);
  // A drive root is no workspace, as `/` is not.
  for (const root of ['C:\\', 'C:/', 'C:', '\\\\server\\share']) assert.equal(workspaceLinkPath('library/report.pdf', root), null, root);
  // A POSIX workspace keeps refusing backslashes and drive paths.
  assert.equal(workspaceLinkPath('library\\report.pdf', rootPath), null);
  assert.equal(workspaceLinkPath('C:/Users/me/.threebot/bots/example/library/report.pdf', rootPath), null);
});

test('conversation and workspace references merge; Pages, Media, Links and Files are distinct', () => {
  const conversation = conversationLibrary([message(`[Report](${rootPath}/library/report.html) [Again](file://${rootPath}/library/report.html) ![Image](library/photo.PNG) [Video](./library/clip.mp4) [Site](https://external.example/report.html)`)], workspace);
  const files = workspaceListingEntries({ entries: [{ path: 'library/report.html', kind: 'file' }, { path: 'library/photo.PNG', kind: 'file' }, { path: 'library/clip.mp4', kind: 'file' }, { path: 'library/subdir', kind: 'directory' }], truncated: false }, workspace);
  const all = mergeLibraryEntries(conversation, files);
  assert.equal(all.length, 4);
  assert.equal(filterLibraryEntries(all, 'Media').length, 2);
  assert.equal(filterLibraryEntries(all, 'Files').length, 0);
  assert.equal(filterLibraryEntries(all, 'Pages').length, 1);
  assert.equal(filterLibraryEntries(all, 'Links')[0].href, 'https://external.example/report.html');
  assert.deepEqual(all.find((entry) => entry.title === 'report.html').resource, { _tag: 'workspace-file', threadId: 'main', path: 'library/report.html' });
  assert.equal(conversationLibrary([message('[Report](library/report(1).html)')], workspace)[0].resource.path, 'library/report(1).html');
  assert.equal(workspaceListingEntries({ entries: [{ path: 'library/literal%20name.txt', kind: 'file' }] }, workspace)[0].resource.path, 'library/literal%20name.txt', 'RPC paths are filenames, not URL-encoded references');
  for (const result of [null, {}, { entries: [{ path: '/etc/passwd', kind: 'file' }] }, { entries: [{ path: 'library/../../outside.html', kind: 'file' }] }]) assert.throws(() => workspaceListingEntries(result, workspace), /Couldn't load/);
});

test('actual Markdown renders validated workspace links as actions, preserves external and Bot links, and blocks host paths', async () => {
  let opened;
  await mount(h(WorkspaceFileContext, { value: { ...workspace, openFile: (path) => { opened = path; } } }, h(MessageContent, { text: `[Report](${rootPath}/library/report.html) [Local](file://${rootPath}/library/local.html) [External](https://external.example/library/report.html) [Outside](/etc/passwd) [Other](../other/report.html) @Example` })));
  await click(button('Report')); assert.equal(opened, 'library/report.html');
  await click(button('Local')); assert.equal(opened, 'library/local.html');
  assert.equal(document.querySelector('a[href="https://external.example/library/report.html"]').textContent, 'External');
  assert.equal(document.querySelector('a[href="/etc/passwd"]'), null);
  assert.equal(document.querySelector('a[href*="../other"]'), null);
  assert.ok(document.querySelector('.bot-mention'));
  assert.equal(calls.length, 0, 'rendering a link does not access a file');
});

test('a workspace link alone in its paragraph becomes a file card; links in sentences stay inline', async () => {
  let opened;
  await mount(h(WorkspaceFileContext, { value: { ...workspace, openFile: (path) => { opened = path; } } }, h(MessageContent, { text: `[Quarterly](${rootPath}/library/report.pdf)\n\nBefore [Quarterly](${rootPath}/library/report.pdf) after` })));
  const card = document.querySelector('button[aria-label="Open Quarterly"]');
  assert.ok(card, 'the solo link paragraph renders the file card');
  assert.match(card.textContent, /Quarterly/);
  assert.match(card.textContent, /PDF document/);
  await click(card);
  assert.equal(opened, 'library/report.pdf');
  const inline = [...document.querySelectorAll('button')].find((element) => element.textContent === 'Quarterly' && !element.querySelector('[data-accent]'));
  assert.ok(inline, 'the same link inside a sentence stays an inline action');
  await click(inline);
  assert.equal(opened, 'library/report.pdf');
});

test('a missing file snapshot disables Open and identifies the file and state to screen readers', async () => {
  const openFile = mock.fn();
  fetchResponse = () => new Response(null, { status: 410 });
  const observer = globalThis.IntersectionObserver;
  Reflect.deleteProperty(globalThis, 'IntersectionObserver'); // Treat the card as in view.
  try {
    await mount(h(WorkspaceFileContext, { value: { ...workspace, itemId: 'gone-file', openFile } },
      h(MessageContent, { text: '[sample.csv](library/sample.csv)' })));
  } finally { globalThis.IntersectionObserver = observer; }
  const card = document.querySelector('button');
  assert.ok(card?.disabled);
  assert.equal(card.getAttribute('aria-label'), 'sample.csv, Unavailable');
  assert.equal(card.getAttribute('title'), 'sample.csv');
  assert.equal(card.parentElement.getAttribute('title'), null);
  assert.match(card.textContent, /Unavailable/);
  assert.ok(card.parentElement.classList.contains('border-dashed'));
  await click(card);
  assert.equal(openFile.mock.callCount(), 0);
  assert.equal(calls.length, 0, 'no fallback to a live copy');
});

test('actual signed viewer reports HTTP failure, retries with a fresh URL, and previews the real resource', async () => {
  let attempts = 0;
  fetchResponse = () => ++attempts === 1 ? new Response('Missing', { status: 404 }) : new Response('<html>Report</html>', { status: 200 });
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'child', path: 'library/report.html' }, title: 'report.html', onClose() {} }));
  assert.match(document.querySelector('[role="alert"]').textContent, /Couldn't open/);
  assert.equal(document.querySelector('iframe'), null);
  await click(button('Retry'));
  assert.deepEqual(calls.filter((call) => call.tag === 'assets.createUrl').map((call) => call.payload), Array(2).fill({ resource: { _tag: 'workspace-file', threadId: 'child', path: 'library/report.html' } }));
  assert.equal(document.querySelector('iframe').getAttribute('src'), '/t3/assets/signed?token=fixture');
  assert.equal(document.querySelector('iframe').getAttribute('sandbox'), 'allow-scripts');
  assert.deepEqual(fetches, ['/t3/assets/signed?token=fixture', '/t3/assets/signed?token=fixture']);
});

test('HTML pages open their links in a new tab through the sheet, guarded, and stop listening when closed', async () => {
  const added = [];
  const removed = [];
  const add = window.addEventListener.bind(window);
  const remove = window.removeEventListener.bind(window);
  mock.method(window, 'addEventListener', (type, listener, options) => { if (type === 'message') added.push(listener); return add(type, listener, options); });
  mock.method(window, 'removeEventListener', (type, listener, options) => { if (type === 'message') removed.push(listener); return remove(type, listener, options); });
  fetchResponse = () => new Response('<html><body><a href="https://example.com/docs">Docs</a></body></html>', { status: 200 });
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: 'library/report.html' }, title: 'report.html', onClose() {} }));
  const frame = document.querySelector('iframe');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts', 'no allow-popups: the sheet opens links');
  assert.match(frame.srcdoc, /data-t3-html-link-bridge/);
  assert.ok(frame.srcdoc.indexOf('Content-Security-Policy') < frame.srcdoc.indexOf('data-t3-html-link-bridge'), 'the CSP covers the bridge');
  assert.ok(added.length >= 1, 'listens while an HTML page is open');

  const acks = [];
  const frameWindow = { postMessage: (message) => acks.push(message) };
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: frameWindow });
  const opened = [];
  mock.method(window, 'open', (...args) => { opened.push(args); return null; });
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => frame });
  Object.defineProperty(window.navigator, 'userActivation', { configurable: true, value: { isActive: true } });
  const send = (data, source: unknown = frameWindow) => act(async () => { window.dispatchEvent(new window.MessageEvent('message', { data, source: source as never })); await flush(); });
  try {
    await send({ type: 't3-html-render-open-link', instanceId: 'workspace-page', url: 'https://example.com/docs' });
    assert.deepEqual(opened, [['https://example.com/docs', '_blank', 'noopener,noreferrer']]);
    await send({ jsonrpc: '2.0', id: 'page-1', method: 'ui/open-link', params: { url: 'https://example.com/t3' } });
    assert.deepEqual(opened.at(-1), ['https://example.com/t3', '_blank', 'noopener,noreferrer']);
    assert.deepEqual(acks, [{ jsonrpc: '2.0', id: 'page-1', result: {} }]);

    // Refused: another source, another instance or none, unsafe schemes, Threebot's own origin.
    await send({ type: 't3-html-render-open-link', instanceId: 'workspace-page', url: 'https://example.com/forged' }, window);
    await send({ type: 't3-html-render-open-link', instanceId: 'hrf-1', url: 'https://example.com/other' });
    await send({ type: 't3-html-render-open-link', url: 'https://example.com/no-id' });
    await send({ type: 't3-html-render-open-link', instanceId: 'workspace-page', url: 'javascript:alert(1)' });
    await send({ type: 't3-html-render-open-link', instanceId: 'workspace-page', url: 'https://bot.example/settings' });
    assert.equal(opened.length, 2);
    // Not after a click in the page: it no longer holds focus.
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => document.body });
    await send({ type: 't3-html-render-open-link', instanceId: 'workspace-page', url: 'https://example.com/unfocused' });
    assert.equal(opened.length, 2);

    // Closing the sheet removes the listener: a late message opens nothing.
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => frame });
    await act(async () => mounted.render(null));
    assert.deepEqual(removed, added, 'every message listener the sheet added is removed');
    await send({ type: 't3-html-render-open-link', instanceId: 'workspace-page', url: 'https://example.com/late' });
    assert.equal(opened.length, 2);
  } finally {
    Reflect.deleteProperty(document, 'activeElement');
    Reflect.deleteProperty(window.navigator, 'userActivation');
  }
});

test('non-HTML files register no page link listener', async () => {
  const added = [];
  const add = window.addEventListener.bind(window);
  mock.method(window, 'addEventListener', (type, listener, options) => { if (type === 'message') added.push(listener); return add(type, listener, options); });
  fetchResponse = () => new Response('plain text', { status: 200 });
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: 'library/notes.txt' }, title: 'notes.txt', onClose() {} }));
  assert.match(document.querySelector('pre').textContent, /plain text/);
  assert.equal(added.length, 0);
});

test('signing errors and media errors expose Retry; video uses native playback controls', async () => {
  rpc = async () => { throw new Error('offline'); };
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: 'library/clip.mp4' }, title: 'clip.mp4', onClose() {} }));
  assert.ok(button('Retry'));
  rpc = async () => ({ relativeUrl: '/assets/new-signature' });
  await click(button('Retry'));
  const video = document.querySelector('video');
  assert.ok(video.controls);
  assert.equal(video.getAttribute('src'), '/t3/assets/new-signature');
  assert.equal(document.querySelector('a').getAttribute('href'), '/t3/assets/new-signature');
  assert.equal(fetches.length, 0, 'native playback loads the signed URL without a JS prefetch');
  await act(async () => video.dispatchEvent(new Event('error')));
  assert.match(document.querySelector('[role="alert"]').textContent, /Couldn't open/);
});

test('a file sheet signs nothing while its machine cannot, then loads once it can and stays open after', async () => {
  const diagnostics = [];
  mock.method(console, 'error', (...args) => diagnostics.push(args));
  const signings = () => calls.filter((call) => call.tag === 'assets.createUrl').length;
  const sheet = (name, canSign, extra = {}) => mount(h(WorkspaceFileContext, { value: { ...workspace, canSign, openFile() {} } },
    h(WorkspaceResourceViewer, { key: name, resource: { _tag: 'workspace-file', threadId: 'main', path: `library/${name}` }, title: name, onClose() {}, ...extra })));
  for (const [name, selector] of [['notes.txt', 'pre'], ['report.html', 'iframe'], ['clip.mp4', 'video']]) {
    calls = []; fetches = [];
    await sheet(name, false);
    assert.match(document.querySelector('[role="alert"]').textContent, /Couldn't open/, name);
    assert.equal(!!button('Retry'), false, `${name}: no retry that can't pass`);
    assert.equal(document.querySelectorAll('[aria-label="Download original file"]').length, 0, name);
    assert.equal(signings() + fetches.length, 0, `${name}: zero signing calls`);

    await sheet(name, true);
    assert.equal(signings(), 1, `${name}: loads once the machine signs`);
    assert.equal(document.querySelectorAll('[role="alert"]').length, 0, name);
    const shown = document.querySelector(selector);
    assert.ok(shown, name);

    // Losing and regaining the machine leaves the open file alone.
    for (const canSign of [false, true]) {
      await sheet(name, canSign);
      assert.equal(document.querySelector(selector) === shown, true, `${name}: the open file stays`);
      assert.equal(signings(), 1, name);
    }
  }
  assert.deepEqual(diagnostics, [], 'waiting for the machine is not a failure to report');

  // A player that fails meanwhile offers no retry, and loads afresh once the machine signs again.
  await sheet('clip.mp4', false);
  await act(async () => { document.querySelector('video').dispatchEvent(new Event('error')); await flush(); });
  assert.equal(!!button('Retry'), false);
  assert.equal(signings(), 1);
  await sheet('clip.mp4', true);
  assert.equal(signings(), 2);
  assert.ok(document.querySelector('video'));

  // A message's snapshot needs no signature. Without one, its Retry asks the gateway again and still signs nothing.
  calls = []; fetches = [];
  fetchResponse = () => new Response('Busy', { status: 503 });
  await sheet('memo.txt', false, { itemId: 'message' });
  await click(button('Retry'));
  assert.deepEqual(fetches, ['/api/file-snapshots', '/api/file-snapshots']);
  fetchResponse = () => fetches.at(-1) === '/api/file-snapshots' ? Response.json({ snapshot: { url: '/api/file-snapshots/fixture/memo.txt' } }) : new Response('Saved words');
  await click(button('Retry'));
  assert.match(document.querySelector('pre').textContent, /Saved words/);
  assert.equal(document.querySelector('[aria-label="Download original file"]').getAttribute('href'), '/api/file-snapshots/fixture/memo.txt');
  assert.equal(signings(), 0);
});

test('a file sheet signs nothing when its machine stops signing during a lookup, on load or Retry', async () => {
  mock.method(console, 'error', () => {});
  const signings = () => calls.filter((call) => call.tag === 'assets.createUrl').length;
  const busy = () => new Response('Busy', { status: 503 });
  let release;
  const hold = (answer) => { const open = new Promise<void>((resolve) => { release = () => act(async () => { resolve(); await flush(); await flush(); }); }); return () => open.then(answer); };
  for (const [name, selector] of [['late.txt', 'pre'], ['late.mp4', 'video']]) {
    calls = [];
    const sheet = (canSign) => mount(h(WorkspaceFileContext, { value: { ...workspace, canSign, openFile() {} } },
      h(WorkspaceResourceViewer, { key: name, resource: { _tag: 'workspace-file', threadId: 'main', path: `library/${name}` }, title: name, itemId: 'message', onClose() {} })));
    for (const step of ['load', 'Retry']) {
      if (step === 'Retry') {
        // The machine signs again but the file fails, so the sheet offers Retry.
        fetchResponse = busy;
        rpc = async () => { throw new Error('connection lost'); };
        await sheet(true);
      }
      const before = signings();
      fetchResponse = hold(busy);
      if (step === 'load') await sheet(true); else await click(button('Retry'));
      await sheet(false);
      await release();
      assert.equal(signings(), before, `${name}: zero signing calls on ${step}`);
      assert.match(document.querySelector('[role="alert"]').textContent, /Couldn't open/, `${name} ${step}`);
    }

    // Stopped while the signature itself was on its way: the file it names is not fetched.
    fetchResponse = busy;
    rpc = hold(() => ({ relativeUrl: '/assets/late' }));
    const before = signings();
    await sheet(true);
    assert.equal(signings(), before + 1, name);
    await sheet(false);
    fetches = [];
    await release();
    assert.deepEqual(fetches, [], `${name}: a late signature fetches nothing`);
    assert.equal(document.querySelectorAll(selector).length, 0, name);
    rpc = async () => ({ relativeUrl: '/assets/late' });
  }
});

test('Library failure is visible and retry loads deduplicated workspace media with signed playback', async () => {
  let listed = 0;
  rpc = async (tag) => {
    if (tag === 'assets.createUrl') return { relativeUrl: '/assets/clip' };
    if (++listed === 1) throw new Error('offline');
    return { entries: [{ path: 'library/photo.png', kind: 'file' }, { path: 'library/clip.mp4', kind: 'file' }], truncated: false };
  };
  useApp.setState({ threadData: { main: { loaded: true, items: { message: message('[Photo](library/photo.png)') }, runs: {}, requests: {} } } });
  await mount(h(Library, { bot }));
  assert.match(container.textContent, /Couldn't load workspace files/);
  await click(button('Retry'));
  await click(button('All'));
  assert.equal(document.querySelectorAll('.library-row').length, 2);
  await click(button('Files'));
  assert.equal(document.querySelectorAll('.library-row').length, 0);
  await click(button('Media'));
  assert.equal(document.querySelectorAll('.library-row').length, 2);
  await click([...document.querySelectorAll('.library-row')].find((row) => row.textContent.includes('clip.mp4')));
  assert.ok(document.querySelector('video'));
  assert.deepEqual(calls.find((call) => call.tag === 'assets.createUrl' && call.payload.resource.path.endsWith('clip.mp4')).payload.resource, { _tag: 'media-file', threadId: 'main', path: 'library/clip.mp4' });
});

test('opening and closing a workspace report retains the actual chat scroller, conversation and composer draft', async () => {
  localStorage.setItem('bot.draft.example', 'Keep this draft');
  useApp.setState({ threadData: { main: { loaded: true, items: { message: message(`[Report](${rootPath}/library/report.html)`) }, runs: {}, requests: {} } } });
  await mount(h(Chat, { bot }));
  const scroller = document.querySelector('.chat-scroller');
  const composer = document.querySelector('textarea');
  assert.equal(composer.value, 'Keep this draft');
  scroller.scrollTop = 137;
  await act(async () => scroller.dispatchEvent(new Event('scroll')));
  await click(document.querySelector('button[aria-label="Open Report"]'));
  assert.ok(document.querySelector('iframe'));
  await click(document.querySelector('[aria-label="Close"]'));
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(document.querySelector('.chat-scroller'), scroller);
  assert.equal(scroller.scrollTop, 137);
  assert.equal(document.querySelector('textarea'), composer);
  assert.equal(composer.value, 'Keep this draft');
  assert.ok(document.querySelector('button[aria-label="Open Report"]'));
});

test('workspace Markdown images request the owner resource and show retry on decode failure', async () => {
  await mount(h(WorkspaceFileContext, { value: { ...workspace, openFile() {} } }, h(MessageContent, { text: '![Photo](file:///workspace/bots/example/library/photo.png)' })));
  assert.deepEqual(calls[0].payload.resource, { _tag: 'workspace-file', threadId: 'main', path: 'library/photo.png' });
  const image = document.querySelector('img');
  assert.equal(image.getAttribute('src'), '/t3/assets/signed?token=fixture');
  await act(async () => image.dispatchEvent(new Event('error')));
  assert.ok(button('Retry'));
  await click(button('Retry'));
  assert.equal(calls.length, 2);
});

test('missing thread resources and malformed signing responses never produce a file link', async () => {
  await mount(h(WorkspaceResourceViewer, { resource: null, title: 'Unavailable', onClose() {} }));
  assert.ok(button('Retry'));
  assert.equal(calls.length, 0);
  rpc = async () => ({});
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: 'library/report.html' }, title: 'Report', onClose() {} }));
  assert.match(document.querySelector('[role="alert"]').textContent, /Couldn't open/);
  assert.equal(fetches.length, 0);
  assert.equal(document.querySelector('a'), null);
});

test('Markdown file contents use the signed response and resolve links relative to that document', async () => {
  fetchResponse = () => new Response('[Nested report](report.html)', { status: 200 });
  useApp.setState({ threadData: { main: { loaded: true, items: { message: message('[Index](library/index.md)') }, runs: {}, requests: {} } } });
  await mount(h(Chat, { bot }));
  await click(document.querySelector('button[aria-label="Open Index"]'));
  assert.ok(document.querySelector('button[aria-label="Open Nested report"]'));
  fetchResponse = () => new Response('<html>Nested report</html>', { status: 200 });
  await click(document.querySelector('button[aria-label="Open Nested report"]'));
  assert.ok(document.querySelector('iframe'));
  assert.deepEqual([...new Set(calls.filter((call) => call.tag === 'assets.createUrl').map((call) => call.payload.resource.path))], ['library/index.md', 'library/report.html']);
  assert.equal(calls.some((call) => call.tag === 'projects.readFile'), false);
});


test('Library uses the Bot’s active machine for listing, search and transcript subscriptions', async () => {
  mock.method(loaded.T3Client.prototype, 'connect', () => {});
  const remote = loaded.environmentT3('library-remote');
  const seen = [];
  mock.method(remote, 'call', async (tag) => {
    seen.push(tag);
    return { entries: [{ name: 'remote.csv', path: 'library/remote.csv', kind: 'file' }], truncated: false };
  });
  mock.method(remote, 'stream', (tag, body) => {
    seen.push([tag, body.threadId]);
    return { cancel() {}, done: Promise.resolve(), live: () => true };
  });
  const local = useApp.getState().threadData.main;
  useApp.setState({ threadData: { main: { ...local, items: { m: message('[local](https://local.example/)') } } } });
  await mount(h(Library, { bot: { ...bot, activeEnvironmentId: 'library-remote' } }));
  assert.ok(seen.includes('projects.listEntries'));
  assert.ok(seen.some(row => row[0] === 'orchestration.subscribeThread' && row[1] === 'main'));
  assert.ok(container.textContent.includes('remote.csv'));
  assert.equal(container.querySelector('a[href*="local.example"]'), null);
  const input = container.querySelector('input[type="search"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'quarterly');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.match(container.textContent, /Nothing matches.*quarterly/);
  assert.deepEqual(calls, [], 'no RPC to the local machine');
});

test('Library lists workspace files and Pages with in-memory search', async () => {
  const reads = [];
  rpc = async (tag, payload) => {
    reads.push({tag,payload});
    assert.equal(tag, 'projects.listEntries');
    return { entries: [{name:'report.html',path:'library/report.html',kind:'file'}, {name:'data.csv',path:'library/data.csv',kind:'file'}], truncated:false };
  };
  await mount(h(Library, { bot }));
  assert.equal(document.querySelector('[aria-label="Search files"]'), null);
  assert.equal(document.querySelector('input[type=checkbox]'), null);
  assert.equal(document.querySelectorAll('.library-row').length, 2);
  await click(button('Pages')); assert.equal(document.querySelectorAll('.library-row').length, 1); assert.match(container.textContent, /report.html/);
  await click(button('Files')); assert.equal(document.querySelectorAll('.library-row').length, 1); assert.match(container.textContent, /data.csv/);
  assert.equal(reads.length,1);
});

test('Library uses a fixed tab order, real transcript links, Image/Video thumbnails and exclusive Files', async () => {
  rpc = async (tag) => tag === 'assets.createUrl' ? { relativeUrl: '/api/assets/fixture?token=fixture' } : { entries: [
    { path: 'library/notes.txt', kind: 'file' }, { path: 'library/counter.html', kind: 'file' },
    { path: 'library/photo.png', kind: 'file' }, { path: 'library/clip.mp4', kind: 'file' },
  ], truncated: false };
  useApp.setState({ threadData: { main: { loaded: true, items: { message: message('[Documentation](https://example.com/docs) https://example.com/docs javascript:alert(1)') }, runs: {}, requests: {} } } });
  await mount(h(Library, { bot }));
  assert.deepEqual([...document.querySelectorAll('[role=tab]')].map(e => e.textContent), ['All', 'Pages', 'Media', 'Links', 'Files']);
  assert.equal(document.querySelector('[role=tab][aria-selected="true"]')?.getAttribute('tabindex'), '0');
  assert.equal(document.querySelectorAll('[role=tab][aria-selected="false"][tabindex="-1"]').length, 4);
  assert.equal(document.querySelectorAll('.library-row').length, 5);
  assert.ok(document.querySelector('.library-list:not(.px-4)'), 'library-list leaves padding to rows so hover spans edge-to-edge');
  assert.ok(document.querySelector('.library-row.px-4.hover\\:bg-hover'), 'library-row carries horizontal padding and hover highlight');
  await click(button('Media'));
  assert.equal(document.querySelectorAll('.library-row').length, 2);
  assert.match(container.textContent, /Image/); assert.match(container.textContent, /Video/);
  assert.ok(document.querySelector('.library-row img[src^="/t3/"]'));
  assert.ok(document.querySelector('.library-row video[src^="/t3/"]'));
  await click(button('Files'));
  assert.equal(document.querySelectorAll('.library-row').length, 1);
  assert.match(container.textContent, /notes.txt/);
  await click(button('Links'));
  const links = [...document.querySelectorAll('.library-row')];
  assert.equal(links.length, 1);
  assert.equal(links[0].getAttribute('href'), 'https://example.com/docs');
  assert.equal(links[0].getAttribute('rel'), 'noreferrer');
  assert.match(links[0].textContent, /example.com/);
  await act(async () => { useApp.setState({ threadData: { main: { loaded: true, items: {}, runs: {}, requests: {} } } }); await flush(); });
  assert.equal(document.querySelectorAll('.library-row').length, 0, 'no invented links when the transcript has none');
});

test('a Library thumbnail stays when its machine stops signing, and one that failed is signed again once it can', async () => {
  const remote = loaded.environmentT3('fixture-remote');
  const signed = [];
  mock.method(remote, 'call', async (tag, payload) => {
    if (tag !== 'assets.createUrl') return { entries: [{ path: 'library/plot.png', kind: 'file' }], truncated: false };
    signed.push(payload.resource.path);
    return { relativeUrl: '/assets/plot-' + signed.length };
  });
  const direct = [{ environmentId: 'fixture-remote', route: 'direct' }];
  const route = (machines) => act(async () => { useApp.setState({ machines }); await flush(); });
  useApp.setState({ machines: direct });
  await mount(h(Library, { bot: { ...bot, environmentId: 'fixture-remote' } }));
  const thumbnail = () => container.querySelector('img[src*="/assets/plot-"]');
  const shown = thumbnail();
  assert.ok(shown);
  const before = signed.length;
  for (const machines of [null, direct, null]) {
    await route(machines);
    assert.ok(thumbnail() === shown, 'the same thumbnail is still drawn');
  }
  assert.equal(signed.length, before);
  await act(async () => { shown.dispatchEvent(new window.Event('error')); });
  assert.ok(!thumbnail());
  await route(direct);
  assert.equal(signed.length, before + 1);
  assert.ok(thumbnail());
});

test('Library filters move with arrow keys, Home and End as one tab stop', async () => {
  rpc = async () => ({ entries: [], truncated: false });
  useApp.setState({ threadData: { main: { loaded: true, items: {}, runs: {}, requests: {} } } });
  await mount(h(Library, { bot }));
  const key = async (name) => { await act(async () => { document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); await flush(); }); };
  const selected = () => document.querySelector('[role=tab][aria-selected="true"]');
  button('All').focus();
  await key('ArrowRight');
  assert.equal(selected().textContent, 'Pages');
  assert.equal(document.activeElement, selected());
  assert.equal(selected().getAttribute('tabindex'), '0');
  await key('End');
  assert.equal(selected().textContent, 'Files');
  await key('ArrowRight');
  assert.equal(selected().textContent, 'All', 'ArrowRight wraps to the first filter');
  await key('ArrowLeft');
  assert.equal(selected().textContent, 'Files', 'ArrowLeft wraps to the last filter');
  await key('Home');
  assert.equal(selected().textContent, 'All');
  assert.equal(document.activeElement, selected());
  assert.equal(document.querySelectorAll('[role=tab][tabindex="0"]').length, 1);
  const panel = document.querySelector('[role=tabpanel]');
  assert.equal(selected().getAttribute('aria-controls'), panel.id);
  assert.equal(panel.getAttribute('aria-labelledby'), selected().id);
  assert.equal(panel.getAttribute('tabindex'), '0', 'an empty panel is still reachable by Tab');
});


test('CSV preview parses quoted cells and keeps markup as text', async () => {
  fetchResponse = () => new Response('name,value\n"A,B","<script>unsafe</script>"\nC,2', { status: 200 });
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: 'library/sample.csv' }, title: 'sample.csv', onClose() {} }));
  assert.deepEqual([...document.querySelectorAll('.csv-preview td')].map((cell) => cell.textContent), ['A,B', '<script>unsafe</script>', 'C', '2']);
  assert.equal(document.querySelector('.csv-preview script'), null);
});


test('HTML previews keep scripts sandboxed with strict CSP, no raw new-tab escape, and current app theme', async () => {
  document.documentElement.classList.add('dark');
  fetchResponse = () => new Response('<!doctype html><html><head></head><body><h1>Counter</h1><script>window.counter=0</script></body></html>', { status: 200 });
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: 'library/counter.html' }, title: 'counter.html', onClose() {} }));
  const frame = document.querySelector('iframe');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(document.querySelector('a[aria-label="Download original file"]'), null, 'raw HTML must not expose a direct same-origin download/new-tab link');
  assert.match(frame.srcdoc, /^<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"><style id="bot-workspace-theme">/);
  assert.match(frame.srcdoc, /color-scheme:dark/); assert.match(frame.srcdoc, /window.counter=0/); assert.equal(document.querySelector('pre'), null);
  // A theme switch reaches the open page as a message: a new srcdoc would reload it and lose what was typed into it.
  const opened = frame.srcdoc;
  const posted = [];
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: { postMessage: (message) => posted.push(message) } });
  await act(async () => { document.documentElement.classList.remove('dark'); await flush(); });
  assert.equal(frame.srcdoc, opened);
  assert.match(posted.at(-1).css, /color-scheme:light/);

  // Commented-out <head> must not trap the injected CSP inside an HTML comment.
  fetchResponse = () => new Response('<!-- <head> --><img src="https://evil.example/exfil">', { status: 200 });
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: 'library/comment-head.html' }, title: 'comment-head.html', onClose() {} }));
  const guarded = document.querySelector('iframe');
  assert.match(guarded.srcdoc, /^<!doctype html><html><head><meta http-equiv="Content-Security-Policy"/);
  assert.ok(guarded.srcdoc.indexOf('Content-Security-Policy') < guarded.srcdoc.indexOf('<!-- <head> -->'));
});


test('audio streams the signed resource and native failures can retry without a prefetch', async () => {
  await mount(h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: 'library/audio.wav' }, title: 'audio.wav', onClose() {} }));
  const audio = document.querySelector('audio');
  assert.ok(audio.controls);
  assert.equal(audio.getAttribute('src'), '/t3/assets/signed?token=fixture');
  assert.equal(audio.getAttribute('preload'), 'metadata');
  assert.deepEqual(fetches, []);
  await act(async () => audio.dispatchEvent(new Event('error')));
  assert.ok(button('Retry'));
  await click(button('Retry'));
  assert.equal(calls.filter(call => call.tag === 'assets.createUrl').length, 2);
  assert.ok(document.querySelector('audio'));
  assert.deepEqual(fetches, []);
});

test('a completed Library listing does not wait indefinitely for transcript history', async () => {
  useApp.setState({ threadData: { main: { loaded: false, items: {}, runs: {}, requests: {} } } });
  await mount(h(Library, { bot }));
  assert.doesNotMatch(container.textContent, /Loading…/);
  assert.match(container.textContent, /Files and Pages shared with Example appear here/);
  const empty = container.querySelector('[data-empty-state]');
  assert.equal(empty?.dataset.emptyState, 'centered', 'an empty Library centers its explanation on the canvas');
  assert.equal(empty.getAttribute('role'), 'status');
  assert.ok(empty.classList.contains('text-muted'), 'the explanation stays muted');
  assert.equal(empty.firstElementChild?.getAttribute('aria-hidden'), 'true', 'the icon is decorative');
});

test('Library ages and groups use actual timestamps and leave undated rows unlabeled', () => {
  const now = new Date('2026-10-31T12:00:00Z');
  assert.equal(libraryAge('2026-10-30T12:00:00Z', now), '1d');
  for (const at of ['', 'invalid', '2026-11-01T00:00:00Z']) assert.equal(libraryAge(at, now), null);
  const entries = ['2026-10-31T10:00:00Z', '2026-10-30T12:00:00Z', '2026-10-01T12:00:00Z', ''].map((at, i) => ({...workspaceLibraryFixture(i), at}));
  assert.deepEqual(libraryGroups(entries, now).map(group => group.label), ['Today', 'This week', 'Older', '']);
  assert.equal(workspaceListingEntries({entries:[{path:'library/undated.wav',kind:'file'}]}, workspace)[0].at, '');
});
function workspaceLibraryFixture(id) { return {kind:'file', id:String(id), title:'sample.txt', detail:'File', resource:{_tag:'workspace-file',threadId:'main',path:'library/sample.txt'}}; }

/** Opens `path` in the sheet, then beside the chat. */
async function dockFile(path, renderText = undefined) {
  const viewer = (open) => h(ArtifactHost, { narrow: false, threadId: 'main' }, h('textarea', { defaultValue: 'draft' }),
    open && h(WorkspaceFileContext.Provider, { value: { ...workspace, openFile: () => {} } },
      h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path }, title: path, renderText, onClose: () => {} })));
  await mount(viewer(true));
  await settled(() => document.querySelector('[role=dialog] [aria-label="Open beside chat"]'));
  await click(document.querySelector('[role=dialog] [aria-label="Open beside chat"]'));
  await mount(viewer(false));
  await settled(() => container.querySelector('aside .chat-file-content, aside iframe'));
  return container.querySelector('aside');
}
async function settled(ready) {
  for (let i = 0; i < 200 && !ready(); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  assert.ok(ready());
}
const finishRun = async (at) => {
  await act(async () => { useApp.setState({ threads: { main: { ...useApp.getState().threads.main, id: 'main', latestRunCompletedAt: at } } }); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
};

test('a live file beside the chat follows finished runs, keeps its Markdown, and survives a failed re-read', async () => {
  rpc = async () => ({ relativeUrl: '/api/assets/note' });
  fetchResponse = async () => new Response('First');
  const panel = await dockFile('note.md', (text) => h('strong', null, text));
  assert.equal(panel.querySelector('.chat-file-content strong')?.textContent, 'First');
  fetchResponse = async () => new Response('Second');
  await finishRun('2026-12-01T00:00:00Z');
  assert.equal(panel.querySelector('strong').textContent, 'Second');
  fetchResponse = async () => new Response('gone', { status: 404 });
  await finishRun('2026-12-02T00:00:00Z');
  assert.equal(panel.querySelector('strong').textContent, 'Second');
  assert.equal(panel.querySelector('[role=alert]'), null);
});

test('a changed HTML file beside the chat waits for a click, and an unchanged one offers nothing', async () => {
  rpc = async () => ({ relativeUrl: '/api/assets/page' });
  fetchResponse = async () => new Response('<p>One</p>');
  const panel = await dockFile('page.html');
  assert.equal(panel.querySelector('iframe').getAttribute('sandbox'), 'allow-scripts');
  await finishRun('2026-12-03T00:00:00Z');
  assert.equal(panel.querySelector('.preview-update'), null);
  fetchResponse = async () => new Response('<p>Two</p>');
  await finishRun('2026-12-04T00:00:00Z');
  assert.match(panel.querySelector('iframe').srcdoc, /One/);
  await click(panel.querySelector('.preview-update'));
  assert.match(panel.querySelector('iframe').srcdoc, /Two/);
});

test('a phone keeps the ordinary sheet: nothing offers to open beside the chat', async () => {
  rpc = async () => ({ relativeUrl: '/api/assets/note' });
  fetchResponse = async () => new Response('First');
  await mount(h(ArtifactHost, { narrow: true, threadId: 'main' }, h(WorkspaceFileContext.Provider, { value: { ...workspace, openFile: () => {} } },
    h(WorkspaceResourceViewer, { resource: { _tag: 'workspace-file', threadId: 'main', path: 'note.txt' }, title: 'note.txt', onClose: () => {} }))));
  await settled(() => document.querySelector('[role=dialog] .chat-file-content'));
  assert.equal(document.querySelector('[aria-label="Open beside chat"]'), null);
});
