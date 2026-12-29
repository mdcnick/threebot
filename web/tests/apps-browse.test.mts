import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, afterEach, beforeEach, test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';

// Settings → Apps' Browse tab for MCP apps: real React, store and pane; only HTTP is mocked.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'http://apps-browse.test' }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Element', 'Node', 'Event', 'MouseEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame', 'IntersectionObserver']) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' },
  plugins: [{ name: 'apps-browse-test-entry', resolveId: (id) => id.endsWith('virtual:apps-browse-tests') ? '\0apps-browse-tests' : undefined,
    load: (id) => id === '\0apps-browse-tests' ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { AppsPane } from ${JSON.stringify(`${src}components/AppsPane.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: 'virtual:apps-browse-tests', write: false },
});
const testDir = await mkdtemp(join(tmpdir(), 'bot-apps-browse-'));
const testEntry = join(testDir, 'components.mjs');
await writeFile(testEntry, entryChunk(bundle).code);
const { createElement: h, act, createRoot, AppsPane, useApp } = await import(pathToFileURL(testEntry).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(testDir, { recursive: true }); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let root, host, list, puts, verifies, starts, catalog;
beforeEach(() => {
  list = { supported: true, servers: {}, projects: {} };
  puts = []; verifies = []; starts = []; catalog = null;
  useApp.setState({ bots: {}, machines: [], threadData: {}, executorConfigured: false });
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const path = String(url);
    if (path === '/api/mcp' && method === 'GET') return json(list);
    if (path === '/api/mcp/icons' && method === 'GET') return json({ icons: {} });
    // The gateway's catalog is unreachable here: Browse uses the snapshot bundled with this version.
    if (path.startsWith('/api/catalog')) return catalog ? json(catalog) : json({ error: 'offline' }, 503);
    if (path === '/api/mcp/gateway/start' && method === 'POST') { starts.push(JSON.parse(String(init.body)).name); return json({ authorizationUrl: 'https://auth.test/approve', signedInAt: null }); }
    if (path === '/api/mcp/verify' && method === 'POST') {
      verifies.push(JSON.parse(String(init.body)));
      return json({ supported: true, skipped: false, status: 'auth-required', transport: 'http', toolCount: 0, authenticated: false, withheld: [], message: 'The server needs a sign-in before it can list its tools.' });
    }
    const save = /^\/api\/mcp\/servers\/([a-z0-9_-]+)$/.exec(path);
    if (save && method === 'PUT') {
      const body = JSON.parse(String(init.body));
      puts.push({ name: save[1], body });
      const servers = { ...list.servers, [save[1]]: { ...body, headers: {} } };
      // The MCP Gateway is on: every HTTP server it can serve waits for its one sign-in.
      list = { ...list, servers, gateway: { supported: true, enabled: true, servers: Object.keys(servers).filter((name) => servers[name].url).map((name) => ({ name, signedIn: false })) } };
      return json({ servers: list.servers });
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  host = document.createElement('main'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); document.body.querySelectorAll('[data-bot-modal]').forEach((element) => element.parentElement?.remove()); });

const settle = () => act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const dialog = () => [...document.querySelectorAll('[data-bot-modal]')].at(-1) as HTMLElement | undefined;
const labeled = (label: string) => document.querySelector(`[aria-label="${label}"]`) as HTMLElement | null;
const button = (label: string, scope: ParentNode = document) => [...scope.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label);
async function click(target: Element | undefined | null) {
  assert.ok(target, 'the control exists');
  await act(async () => { target!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle();
}
async function browse() {
  await act(async () => root.render(h(AppsPane))); await settle();
  await click([...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === 'Browse'));
}

test('Browse lists every catalog app once, adds nothing by default, and tags only local commands', async () => {
  await browse();
  for (const name of ['Notion', 'GitHub', 'Tuyo', 'Slack']) assert.ok(labeled(`Connect ${name}`), `${name} has Connect`);
  assert.equal(document.querySelectorAll('[data-app="slack"]').length, 1);
  assert.match(document.querySelector('[data-app="slack"]')!.textContent!, /Runs locally/u);
  assert.doesNotMatch(document.querySelector('[data-app="notion"]')!.textContent!, /Runs locally|Official|OAuth|https:/u, 'no badges or address lines');
  assert.equal(document.querySelector('[role="radiogroup"][aria-label="Connector trust tier"]'), null, 'no trust-tier filter');
  assert.deepEqual(puts, []);
  assert.deepEqual(verifies, []);
  // Catalog brand logos (no referrer, lazy) on a dark tile; a broken one falls back to the site icon tile.
  const githubLogo = document.querySelector<HTMLImageElement>('[data-app="github"] [data-connector-logo="image"] img')!;
  assert.equal(githubLogo.getAttribute("src"), "https://raw.githubusercontent.com/swk-tools/threebot-catalog/main/v1/icons/github.svg");
  assert.equal(githubLogo.getAttribute("referrerpolicy"), "no-referrer");
  assert.equal(githubLogo.getAttribute("loading"), "lazy");
  await act(async () => { githubLogo.dispatchEvent(new window.Event("error")); });
  assert.ok(document.querySelector('[data-app="github"] [data-connector-logo="fallback"] [data-app-name="GitHub"]'));
  assert.ok(document.querySelector('[data-app="slack"] [data-connector-logo="image"]'), "other logos are unaffected");
  // A category narrows the grid; search finds by name or description.
  await click(button('Finance'));
  assert.ok(labeled('Connect Stripe'));
  assert.equal(labeled('Connect Notion'), null);
  await click(button('All'));
  const search = document.querySelector('input[type="search"]') as HTMLInputElement;
  await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(search, 'pages'); search.dispatchEvent(new window.Event('input', { bubbles: true })); });
  assert.ok(labeled('Connect Notion'));
  assert.equal(labeled('Connect GitHub'), null);
});

test('Connect on an HTTP app saves it once, at once, and starts its sign-in', async () => {
  await browse();
  const connect = labeled('Connect Notion')!;
  await act(async () => { connect.click(); connect.click(); });
  await settle();
  assert.deepEqual(puts, [{ name: 'notion', body: { enabled: true, url: 'https://mcp.notion.com/mcp' } }]);
  assert.deepEqual(starts, ['notion'], 'the MCP Gateway sign-in starts right away');
  assert.match(dialog()?.textContent ?? '', /Sign in to notion/u);
  await click(button('Cancel', dialog()));
  assert.equal(labeled('Manage Notion')?.textContent, 'Connected', 'the card now manages it');
});

test('a manual-OAuth app asks for its client credentials before saving, then starts its sign-in', async () => {
  // Asana-style entry: no shared Threebot app, so each user registers their own client.
  catalog = {
    source: 'remote',
    index: {
      schemaVersion: 'threebot-catalog-v1', catalogRepo: 'swk-tools/threebot-catalog', templates: [],
      connectors: [{
        schemaVersion: 'threebot-connector-v1', id: 'asana', name: 'Asana', description: 'Asana tasks over the hosted MCP server.',
        category: 'Data', trustTier: 'official-http-oauth', transport: 'http', requiresReview: false, vendor: 'Asana',
        homepage: 'https://asana.com', docsUrl: 'https://developers.asana.com', tags: ['tasks'], url: 'https://mcp.asana.com/mcp',
        auth: { type: 'oauth', clientRegistration: 'manual', clientSecretRequired: true, setupUrl: 'https://developers.asana.com/docs/mcp', note: 'Create an OAuth app in the Asana console.' },
      }],
    },
  };
  await browse();
  await click(labeled('Connect Asana'));
  const setup = dialog()!;
  assert.match(setup.textContent ?? '', /Create an OAuth app in the Asana console/u);
  assert.ok(setup.querySelector('a[href="https://developers.asana.com/docs/mcp"]'), 'links to the vendor setup page');
  assert.deepEqual(puts, [], 'nothing is saved before the client is entered');

  const field = (label: string) => setup.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  };
  await type(field('Client ID'), 'client-1');
  await type(field('Client secret'), 'shh');
  await click(setup.querySelector('[aria-label="Connect Asana"]'));
  assert.deepEqual(puts, [{ name: 'asana', body: { enabled: true, url: 'https://mcp.asana.com/mcp', oauth: { clientId: 'client-1', clientSecret: { secret: 'shh' } } } }]);
  assert.deepEqual(starts, ['asana'], 'Connect reaches the OAuth sign-in it needs');
  assert.match(dialog()?.textContent ?? '', /Sign in to asana/u);
  await click(button('Cancel', dialog()));
  assert.equal(labeled('Manage Asana')?.textContent, 'Connected');
});

test('GitHub opens the server form with what its sign-in needs, since it does not let apps register themselves', async () => {
  await browse();
  await click(labeled('Connect GitHub'));
  assert.match(dialog()?.textContent ?? '', /OAuth app's client ID/u);
  assert.equal(([...dialog()!.querySelectorAll('input')] as HTMLInputElement[])[1].value, 'https://api.githubcopilot.com/mcp/');
  assert.deepEqual(puts, [], 'nothing is saved until Verify & save');
});

test('an app saved under another name shows as connected, and Manage opens that server', async () => {
  list = { supported: true, servers: { docs: { enabled: true, url: 'https://mcp.notion.com/mcp/', headers: {} } }, projects: {} };
  await browse();
  assert.equal(labeled('Connect Notion'), null);
  await click(labeled('Manage Notion'));
  assert.match(dialog()?.textContent ?? '', /^docs/u, 'the saved server opens, under its own name');
});

test('a local command is reviewed before it is saved', async () => {
  await browse();
  await click(labeled('Connect Memory / Knowledge Graph'));
  assert.match(dialog()?.textContent ?? '', /Security Review/u);
  assert.deepEqual(puts, []);
  await click(labeled('I have reviewed the command, arguments, and environment variables'));
  await click(labeled('Approve and install Memory / Knowledge Graph'));
  assert.equal(puts.length, 1);
  assert.equal(puts[0].name, 'memory');
  assert.equal(puts[0].body.command, 'npx');
});
