import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ADOPT_REPO, createFixture, gatewayInvocation, smokeFixture } from './fixture.mts';
import { FIXTURE_PAIRING_CODE, startFakeT3, type FixtureLink } from './fixture-t3.mts';
import { APPROVAL_OPTIONS, DUMMY_SECRET, LATEST_T3_IDS, THREAD_GROUP, THREAD_GROUPS_OFF, INITIAL_ANSWER, INTERACTION_IDS, MCP_DUMMY_SECRET, MCP_ICON_PNG, MCP_ICON_SVG, MCP_SIGN_IN_URL, SECRET_FIELDS, TOPIC_TITLES, fixtureReleases } from './fixture-scenarios.mts';
import { tokenForBot } from '../server/bot-token.mts';
import { T3Client } from '../server/t3rpc.mts';
import { EXECUTOR_FIXTURE_IDS, EXECUTOR_FIXTURE_TOKEN } from './fixture-executor.mts';

// Projections, inspection bodies, bundles and RPC results are untyped JSON from the fixture
// servers and the real gateway; the assertions below check their shape.
type Json = any;

// Each test has its own gateway, ports and temp folder, and mostly waits on them.
describe('fixture', { concurrency: 4 }, () => {

test('real built frontend and gateway persist selection/settings, proxy fixture RPC, reset and clean up', { timeout: 60000 }, async () => {
  const fixture = await createFixture();
  try {
    const html = await (await fetch(fixture.url)).text();
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^" ]+)"/g)].map((match) => match[1]);
    assert.ok(assets.some((asset) => asset.endsWith('.js')));
    assert.ok(assets.some((asset) => asset.endsWith('.css')));
    for (const asset of assets) {
      const response = await fetch(fixture.url + asset);
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL('../web/dist' + asset, import.meta.url)));
    }
    await smokeFixture(fixture);
  } finally { await fixture.close(); }
  await assert.rejects(access(fixture.root), { code: 'ENOENT' });
  await assert.rejects(fetch(fixture.url, { signal: AbortSignal.timeout(1000) }));
});

test('dev server discovery endpoint reports availability without caching', { timeout: 15000 }, async () => {
  const fixture = await createFixture();
  try {
    const response = await fetch(fixture.url + '/api/dev-servers');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    const body: Json = await response.json();
    assert.ok(['available', 'unavailable'].includes(body.status));
    assert.ok(Array.isArray(body.servers));
  } finally { await fixture.close(); }
});

test('the landing page is served by itself and shares nothing with the app', { timeout: 15000 }, async () => {
  const fixture = await createFixture();
  try {
    for (const route of ['/welcome', '/welcome/']) {
      const response = await fetch(fixture.url + route);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type')!, /text\/html/);
      const html = await response.text();
      assert.match(html, /<title>Threebot:/);
      assert.doesNotMatch(html, /\/assets\//, 'public page must not load the app bundle');
    }
    // The page's own pictures and font are public too; nothing else under the path is.
    const image = await fetch(fixture.url + '/welcome/img/ball.webp');
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/webp');
    const font = await fetch(fixture.url + '/welcome/fonts/rubik.woff2');
    assert.equal(font.status, 200);
    assert.equal(font.headers.get('content-type'), 'font/woff2');
    // Cloudflare leaves this whole path public, so nothing from the app may answer under it.
    for (const route of ['/welcome/img/gone.webp', '/welcome/fonts/gone.woff2', '/welcome/anything', '/welcome/..%2findex.html', '/welcome/..%2Fsw.js', '/welcome/..%5cindex.html', '/welcome/..%2fapi/bots', '/welcome/%2e%2e%2fassets/x.js', '/welcome%2f..%2findex.html', '/welcome/img/..%2f..%2findex.html', '/welcome/img/%2e%2e/index.html', '/welcome/img/../index.html', '/welcome/fonts/x/y.woff2']) {
      const response = await fetch(fixture.url + route);
      assert.equal(response.status, 404, route);
      assert.doesNotMatch(await response.text(), /\/assets\/|BOT_BUILD|caches\.open/, route);
    }
    assert.doesNotMatch(await (await fetch(fixture.url + '/')).text(), /Personal agents that are/);
    assert.doesNotMatch(await (await fetch(fixture.url + '/some-chat')).text(), /Personal agents that are/);
  } finally { await fixture.close(); }
});

test('gateway permissions deny writes and reads outside fixture and deny subprocesses', { timeout: 15000 }, async () => {
  const outside = await mkdtemp(path.join(tmpdir(), 'bot-parity-outside-'));
  const fixture = await createFixture();
  try {
    const sentinel = path.join(outside, 'sentinel.txt');
    await writeFile(sentinel, 'unchanged');
    const { command, args, env } = gatewayInvocation(fixture.root, 12345, 12346);
    assert.equal(env.HOME, path.join(fixture.root, 'home'));
    assert.equal(env.USERPROFILE, path.join(fixture.root, 'home'));
    assert.equal(env.CODEX_HOME, path.join(fixture.root, 'codex'));
    assert.equal(env.HOST, '127.0.0.1');
    assert.equal(env.T3_URL, 'http://127.0.0.1:12346');
    for (const key of ['NODE_OPTIONS', 'CF_ACCESS_TEAM_DOMAIN', 'EXECUTOR_TOKEN', 'T3_CLI', 'HTTPS_PROXY']) assert.equal((env as Record<string, string | undefined>)[key], undefined);
    const probe = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const [inside, outside] = process.argv.slice(1);
      fs.writeFileSync(inside, 'allowed');
      const denied = (error) => ['ERR_ACCESS_DENIED', 'EPERM', 'EACCES'].includes(error.code);
      assert.throws(() => fs.writeFileSync(outside, 'forbidden'), denied);
      assert.throws(() => fs.readFileSync(outside), denied);
      assert.throws(() => spawn(process.execPath, ['-e', '']), denied);
      console.log('permissions enforced');
    `;
    const child = spawn(command, [...args.slice(0, -1), '-e', probe, path.join(fixture.root, 'allowed.txt'), sentinel], { cwd: fixture.root, env });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, output);
    assert.match(output, /permissions enforced/);
    assert.equal(await readFile(sentinel, 'utf8'), 'unchanged');
    assert.equal(await readFile(path.join(fixture.root, 'allowed.txt'), 'utf8'), 'allowed');
  } finally { await fixture.close(); await rm(outside, { recursive: true, force: true }); }
});

test('real Vault contact and login writes are encrypted and survive gateway restart', {
  timeout: 30000, skip: process.platform !== 'darwin' && 'Node permissions forbid fsync; durable Vault fixture requires macOS sandbox-exec',
}, async () => {
  const fixture = await createFixture();
  try {
    assert.equal(fixture.isolation, 'macos-sandbox');
    const contact = await fixture.request('/api/vault', 'POST', { type: 'contact', title: 'Generic Contact', name: 'Generic Person' });
    assert.equal(contact.status, 200, JSON.stringify(contact.body));
    const password = 'generic-fixture-value-not-a-real-credential';
    const login = await fixture.request('/api/vault', 'POST', { type: 'login', title: 'Generic Login', website: 'example.invalid', username: 'fixture', password });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.hasPassword, true);
    assert.equal(login.body.password, undefined);
    const ciphertext = await readFile(path.join(fixture.root, 'vault', 'vault.enc'), 'utf8');
    assert.equal(JSON.parse(ciphertext).cipher, 'aes-256-gcm');
    assert.ok(!ciphertext.includes(password));
    assert.ok(!ciphertext.includes('Generic Person'));
    await fixture.restart();
    const list = await fixture.request('/api/vault');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.items.map(({ id }: Json) => id), [contact.body.id, login.body.id]);
    assert.equal(list.body.items[0].name, 'Generic Person');
    assert.equal(list.body.items[1].password, undefined);
    assert.equal((await fixture.request(`/api/vault/${login.body.id}?reveal=1`)).body.password, password);
    assert.equal((await fixture.request(`/api/vault/${contact.body.id}`, 'PUT', { name: 'Edited Generic Person' })).status, 200);
    await fixture.restart();
    assert.equal((await fixture.request(`/api/vault/${contact.body.id}`)).body.name, 'Edited Generic Person');
    assert.equal((await fixture.request(`/api/vault/${login.body.id}`, 'DELETE')).status, 200);
    await fixture.restart();
    assert.equal((await fixture.request(`/api/vault/${login.body.id}`)).status, 404);
    await fixture.reset();
    assert.deepEqual((await fixture.request('/api/vault')).body.items, []);
  } finally { await fixture.close(); }
});

test('an occupied port fails without stopping the existing server', { timeout: 15000 }, async () => {
  const server = http.createServer((_req, res) => res.end('other server stays alive'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await assert.rejects(createFixture({ port }), /EADDRINUSE|Gateway exited/);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'other server stays alive');
  } finally { await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }); }
});

test('with no port asked for, the gateway takes a free one itself, its Bots use it, and a restart keeps it', { timeout: 30000 }, async () => {
  const fixture = await createFixture();
  try {
    const { url } = fixture;
    assert.ok(Number(new URL(url).port) > 0);
    // The URL is the port the gateway bound and printed, not one chosen beforehand and freed.
    assert.match(fixture.logs, new RegExp(`bot gateway on ${url.replaceAll('.', '\\.')} `));
    assert.equal((await fixture.request('/api/health')).status, 200);
    const mcpFile = path.join(fixture.root, 'bots', 'alpha', '.mcp.json');
    for (let tries = 0; tries < 50 && !existsSync(mcpFile); tries++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(JSON.parse(await readFile(mcpFile, 'utf8')).mcpServers.bot.url, `${url}/mcp/bot`);
    await fixture.restart();
    assert.equal(fixture.url, url);
    assert.equal((await fixture.request('/api/health')).status, 200);
  } finally { await fixture.close(); }
});

test('foreground CLI restarts/resets on command and SIGTERM removes only its own fixture', { timeout: 60000 }, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixture.mts', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let fixtureRoot;
  const lineWaiters = new Set<() => void>();
  child.stdout.on('data', (data) => {
    output += data;
    for (const waiter of lineWaiters) waiter();
  });
  child.stderr.on('data', (data) => { output += data; });
  // Each wait covers a gateway start: about 3 s alone, several times that on a busy Windows machine.
  const waitFor = (pattern: RegExp) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { lineWaiters.delete(check); reject(new Error(`CLI output missing ${pattern}\n${output}`)); }, 20000);
    const check = () => { if (pattern.test(output)) { clearTimeout(timer); lineWaiters.delete(check); resolve(); } };
    lineWaiters.add(check);
    check();
  });
  try {
    await waitFor(/Commands: restart/);
    fixtureRoot = /Fixture directory: (.+)/.exec(output)![1];
    const url = /Local URL: (.+)/.exec(output)![1];
    assert.equal((await fetch(url + '/api/session')).status, 200);
    child.stdin.write('restart\n');
    await waitFor(/Ready:/);
    output = '';
    child.stdin.write('reset\n');
    await waitFor(/Ready:/);
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const [code] = await exited;
    // Windows ends a child through TerminateProcess, so no SIGTERM handler runs and the fixture is
    // left behind; the restart/reset above is what this platform can prove.
    if (process.platform !== 'win32') {
      assert.equal(code, 0, output);
      await assert.rejects(access(fixtureRoot), { code: 'ENOENT' });
      await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }));
    } else {
      // TerminateProcess means no shutdown handler and no exit code, only the signal.
      assert.equal(child.signalCode, 'SIGTERM');
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
  }
});

const bounded = <T,>(promise: Promise<T>) => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Fixture test RPC timed out')), 5000);
  promise.then(resolve, reject).finally(() => clearTimeout(timer));
});

function watchThread(rpc: T3Client, threadId: string) {
  let latest: Json;
  const waiting = new Set<() => void>();
  const stream = rpc.stream('orchestration.subscribeThread', { threadId }, (event) => {
    assert.equal(event.kind, 'snapshot');
    latest = event.projection;
    for (const check of waiting) check();
  });
  return {
    stream,
    wait(predicate: (projection: Json) => boolean = () => true) {
      return new Promise<Json>((resolve, reject) => {
        const timer = setTimeout(() => { waiting.delete(check); reject(new Error('Fixture snapshot timed out')); }, 5000);
        const check = () => {
          if (latest && predicate(latest)) { clearTimeout(timer); waiting.delete(check); resolve(latest); }
        };
        waiting.add(check);
        check();
      });
    },
  };
}

test('activity scenario shows Bots in different activities and walks Alpha through a turn', { timeout: 20000 }, async () => {
  const fake = await startFakeT3('/unused', 0, { scenario: 'activity' });
  const rpc = new T3Client({ baseUrl: `http://127.0.0.1:${fake.port}`, token: 'fixture-only' });
  try {
    await bounded(rpc.connect());
    const watched = watchThread(rpc, 'thread-alpha');
    const first = await watched.wait();
    const shells = Object.fromEntries((await bounded(rpc.call('orchestration.getThreadFamily', { threadId: 'thread-delta' }))).threads.map((t: Json) => [t.id, t]));
    assert.ok(shells['thread-delta'].pendingRuntimeRequest);
    const live = (projection: Json) => projection.turnItems.filter((item: Json) => item.runId && item.status === 'running').map((item: Json) => item.type);
    assert.deepEqual(live(first), ['reasoning']);
    const next = await watched.wait((projection) => live(projection)[0] === 'web_search');
    assert.equal(next.thread.status, 'running');
    watched.stream.cancel();
  } finally { rpc.close(); await fake.close(); }
});

test('basic protocol remains unchanged and interaction handlers are opt-in', { timeout: 15000 }, async () => {
  await assert.rejects(startFakeT3('/unused', 0, { scenario: 'unknown' }), /Scenario must be/);
  await assert.rejects(createFixture({ scenario: 'unknown' }), /Scenario must be/);
  const fake = await startFakeT3('/unused');
  const rpc = new T3Client({ baseUrl: `http://127.0.0.1:${fake.port}`, token: 'fixture-only' });
  try {
    await bounded(rpc.connect());
    const watched = watchThread(rpc, 'thread-alpha');
    const projection = await watched.wait();
    assert.equal(projection.turnItems.length, 3);
    assert.deepEqual(projection.runtimeRequests, []);
    assert.equal(projection.thread.pendingRuntimeRequest, null);
    assert.equal(projection.turnItems[2].childThreadId, 'thread-alpha-child');
    assert.equal((await fetch(`http://127.0.0.1:${fake.port}/fixture/interactions`)).status, 501);
    await assert.rejects(bounded(rpc.dispatch({ type: 'runtime-request.respond', threadId: 'thread-alpha', requestId: INTERACTION_IDS.initial, answers: { draft: 'Generic' } })), /Unavailable in local fixture/);
    await assert.rejects(bounded(rpc.call('secrets.answerRequest', { threadId: 'thread-alpha', turnItemId: INTERACTION_IDS.save, answer: { type: 'decline' } })), /Unavailable in local fixture/);
    watched.stream.cancel();
  } finally { rpc.close(); await fake.close(); }
  await assert.rejects(fetch(`http://127.0.0.1:${fake.port}/api/projects`, { signal: AbortSignal.timeout(1000) }));
});

test('interactions use exact paired messages and runtime cards through the real gateway, with sanitized retry and terminal snapshots', { timeout: 45000 }, async () => {
  const fixture = await createFixture({ scenario: 'interactions' });
  let rpc!: T3Client;
  const streams: ReturnType<T3Client['stream']>[] = [];
  const connect = async () => {
    rpc = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
    await bounded(rpc.connect());
    const watched = Object.fromEntries(['alpha', 'beta', 'gamma'].map((slug) => {
      const watch = watchThread(rpc, `thread-${slug}`); streams.push(watch.stream); return [slug, watch];
    }));
    return watched;
  };
  const inspect = async () => {
    const response = await fixture.request('/t3/fixture/interactions');
    assert.equal(response.status, 200);
    assert.ok(!JSON.stringify(response.body).includes(DUMMY_SECRET), 'inspection never includes a secret value');
    return response.body;
  };
  const metadata = async (id: string) => (await inspect()).targets.find((target: Json) => target.id === id);
  const arm = async (targetId: string) => assert.equal((await fixture.request('/t3/fixture/interactions/fail-once', 'POST', { targetId })).status, 200);
  const respond = (requestId: string, fields: object, threadId = 'thread-alpha') => bounded(rpc.dispatch({ type: 'runtime-request.respond', threadId, requestId, ...fields }));
  const secret = (turnItemId: string, answer: object) => bounded(rpc.call('secrets.answerRequest', { threadId: 'thread-alpha', turnItemId, answer }));
  const request = (projection: Json, id: string) => projection.runtimeRequests.find((request: Json) => request.id === id);
  const item = (projection: Json, id: string) => projection.turnItems.find((item: Json) => item.id === id || item.requestId === id);
  const disconnect = () => { for (const stream of streams.splice(0)) stream.cancel(); rpc?.close(); };
  const firstGateway = fixture.gatewayProcess;
  const t3Port = fixture.t3Port;
  try {
    const watched = await connect();
    const alpha = await watched.alpha.wait();
    const beta = await watched.beta.wait();
    const gamma = await watched.gamma.wait();
    for (const projection of [alpha, beta, gamma]) for (const item of projection.turnItems) {
      if (item.completedAt && item.startedAt) assert.ok(item.completedAt >= item.startedAt, 'completion cannot precede start');
    }
    assert.equal(alpha.runtimeRequests.length, INTERACTION_IDS.approvals.length + 3);
    assert.equal(alpha.thread.pendingRuntimeRequest.id, INTERACTION_IDS.initial);
    assert.ok(alpha.turnItems.some((item: Json) => /Ask @Beta and @Gamma/.test(item.text)));
    assert.ok(alpha.turnItems.filter((item: Json) => item.type === 'assistant_message').length >= 26, 'enough parent history for a scroll restoration check');
    const draft = item(alpha, INTERACTION_IDS.initial);
    assert.equal(draft.questions[0].initialAnswer, INITIAL_ANSWER);
    assert.equal(draft.status, 'waiting');
    assert.deepEqual(request(alpha, INTERACTION_IDS.initial), {
      id: INTERACTION_IDS.initial, nodeId: `node-${INTERACTION_IDS.initial}`, providerTurnId: null,
      nativeRequestRef: null, kind: 'user_input', status: 'pending', responseCapability: { type: 'live', providerSessionId: 'fixture-session' },
      createdAt: draft.startedAt, resolvedAt: null,
    });
    assert.equal(item(alpha, INTERACTION_IDS.multi).questions[0].multiSelect, true);
    assert.equal(item(alpha, INTERACTION_IDS.multi).questions[1].initialAnswer, INITIAL_ANSWER);
    for (const id of INTERACTION_IDS.approvals) assert.deepEqual(item(alpha, id).options, APPROVAL_OPTIONS);
    for (const status of ['resolved', 'expired', 'cancelled']) assert.equal(request(beta, `fixture-terminal-question-${status}`).status, status);
    for (const status of ['saved', 'declined', 'cancelled']) assert.equal(item(gamma, `fixture-secret-${status}`).secretStatus, status);
    assert.ok((await inspect()).targets.every(({ attempts, accepted }: Json) => attempts === 0 && accepted === 0), 'seed and subscriptions do not submit anything');

    // Exercise the same real transcript/exchange functions used by the frontend.
    const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
    const { build } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
    const bundle = await build({ configFile: false, logLevel: 'silent', build: {
      ssr: fileURLToPath(new URL('../web/src/lib/transcript.ts', import.meta.url)), write: false,
    }, ssr: { noExternal: true } });
    const entry = bundle.output.find((output: Json) => output.type === 'chunk' && output.isEntry);
    const { buildEntries } = await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString('base64')}`);
    const exchangeBundle = await build({ configFile: false, logLevel: 'silent', build: {
      ssr: fileURLToPath(new URL('../web/src/lib/botMessages.ts', import.meta.url)), write: false,
    }, ssr: { noExternal: true } });
    const exchangeEntry = exchangeBundle.output.find((output: Json) => output.type === 'chunk' && output.isEntry);
    const { botExchange } = await import(`data:text/javascript;base64,${Buffer.from(exchangeEntry.code).toString('base64')}`);
    const bots = (await fixture.request('/api/bots')).body.bots;
    const ctx = { bot: bots.find((bot: Json) => bot.slug === 'alpha'), botsByThread: new Map(bots.map((bot: Json) => [bot.mainThreadId, bot])), tasks: [], requests: Object.fromEntries(alpha.runtimeRequests.map((request: Json) => [request.id, request])) };
    const entries = buildEntries(alpha.turnItems, ctx);
    assert.deepEqual(entries.filter((entry: Json) => entry.kind === 'bot-event').map((entry: Json) => [entry.direction, entry.bots.map((bot: Json) => bot.name)]), [['sent', ['Beta']], ['sent', ['Gamma']], ['received', ['Beta']]]);
    assert.deepEqual(entries.filter((entry: Json) => entry.kind === 'thread-report').map(({ title, summary, sender }: Json) => ({ title, summary, sender })), [
      { title: 'Sample feature', summary: 'MERGED', sender: { threadId: 'mcp:launch:fixture-report', environmentId: null } },
      { title: 'Sample review', summary: 'Review done. Two generic findings, both fixed.', sender: { threadId: 'mcp:launch:fixture-remote', environmentId: 'fixture-laptop' } },
    ]);
    assert.equal(entries.filter((entry: Json) => entry.kind === 'question').length, 3);
    assert.equal(entries.filter((entry: Json) => entry.kind === 'approval').length, 5);
    assert.equal(entries.filter((entry: Json) => entry.kind === 'secret').length, 3);
    assert.deepEqual(item(alpha, INTERACTION_IDS.fields).fields, SECRET_FIELDS);
    const pair = botExchange([...alpha.turnItems, ...beta.turnItems, ...gamma.turnItems], 'thread-alpha', 'thread-beta');
    assert.deepEqual(pair.map(({ id, senderThreadId, recipientThreadId, text }: Json) => ({ id, senderThreadId, recipientThreadId, text })), [
      { id: 'fixture-alpha-beta', senderThreadId: 'thread-alpha', recipientThreadId: 'thread-beta', text: 'Please review the generic sample.' },
      { id: 'fixture-beta-alpha', senderThreadId: 'thread-beta', recipientThreadId: 'thread-alpha', text: 'The generic sample is ready.' },
    ]);
    for (const message of pair) {
      const sent = [...alpha.turnItems, ...beta.turnItems].find((item) => item.output?.messageId === message.id);
      const received = [...alpha.turnItems, ...beta.turnItems].find((item) => item.messageId === message.id);
      assert.equal(sent.input.message, received.text);
      assert.equal(sent.output.threadId, received.threadId);
      assert.equal(sent.threadId, received.senderThreadId);
    }

    await assert.rejects(respond(INTERACTION_IDS.initial, { answers: { draft: 'Generic' } }, 'thread-beta'), /Unknown fixture interaction target/);
    assert.equal((await metadata(INTERACTION_IDS.initial)).attempts, 0);
    await arm(INTERACTION_IDS.initial);
    const edited = '  Edited generic draft\n\nRetain trailing space  \n';
    await assert.rejects(respond(INTERACTION_IDS.initial, { answers: { draft: edited } }), /failed once/);
    assert.equal((await metadata(INTERACTION_IDS.initial)).status, 'pending');
    const afterFailure = watchThread(rpc, 'thread-alpha'); streams.push(afterFailure.stream);
    const retained = await afterFailure.wait();
    assert.deepEqual(request(retained, INTERACTION_IDS.initial), request(alpha, INTERACTION_IDS.initial), 'a fresh subscription confirms failure left the exact request intact');
    assert.deepEqual(item(retained, INTERACTION_IDS.initial), draft);
    await respond(INTERACTION_IDS.initial, { answers: { draft: edited } });
    const answered = await watched.alpha.wait((projection) => request(projection, INTERACTION_IDS.initial).status === 'resolved');
    assert.deepEqual(request(answered, INTERACTION_IDS.initial).answers, { draft: edited });
    assert.deepEqual(item(answered, INTERACTION_IDS.initial).questionAnswer.answers, { draft: edited });
    await assert.rejects(respond(INTERACTION_IDS.initial, { answers: { draft: 'Conflicting duplicate' } }), /already answered/);
    assert.deepEqual([...(await metadata(INTERACTION_IDS.initial)).answerFields], [{ id: 'draft', type: 'string' }]);
    const initialCounts = await metadata(INTERACTION_IDS.initial);
    assert.deepEqual([initialCounts.attempts, initialCounts.accepted, initialCounts.failed, initialCounts.rejected], [3, 1, 1, 1]);
    await assert.rejects(respond(INTERACTION_IDS.multi, { answers: { choices: ['first-id'] } }), /complete valid answers/);
    const multiAnswers = { choices: ['first-id', 'second-id'], detail: INITIAL_ANSWER };
    const multiCommand = { commandId: 'fixture-multi-response', type: 'runtime-request.respond', threadId: 'thread-alpha', requestId: INTERACTION_IDS.multi, answers: multiAnswers };
    await bounded(rpc.call('orchestration.dispatchCommand', multiCommand));
    const multiAnswered = await watched.alpha.wait((projection) => request(projection, INTERACTION_IDS.multi).status === 'resolved');
    assert.deepEqual(request(multiAnswered, INTERACTION_IDS.multi).answers, multiAnswers);
    const resumedAnswer = multiAnswered.turnItems.find((item: Json) => item.messageId === `async-answer:${INTERACTION_IDS.multi}`);
    assert.ok(resumedAnswer, 'message-capability questions include the actual runtime continuation record');
    assert.equal(resumedAnswer.type, 'user_message');
    assert.ok(!buildEntries(multiAnswered.turnItems, ctx).some((entry: Json) => entry.kind === 'user' && entry.id === resumedAnswer.id), 'the accepted choice is displayed only in its question card');
    await assert.rejects(bounded(rpc.call('orchestration.dispatchCommand', multiCommand)), /already answered/);
    assert.equal((await metadata(INTERACTION_IDS.multi)).accepted, 1, 'identical command replay does not apply twice');

    await arm(INTERACTION_IDS.approvals[0]);
    await assert.rejects(respond(INTERACTION_IDS.approvals[0], { decision: 'accept' }), /failed once/);
    assert.equal((await metadata(INTERACTION_IDS.approvals[0])).status, 'pending');
    await assert.rejects(respond(INTERACTION_IDS.approvals[0], { decision: 'invented' }), /Unsupported fixture approval decision/);
    for (const [index, option] of APPROVAL_OPTIONS.entries()) {
      const id = INTERACTION_IDS.approvals[index];
      await respond(id, { decision: option.decision });
      const projection = await watched.alpha.wait((projection) => request(projection, id).status !== 'pending');
      assert.equal(request(projection, id).decision, option.decision);
      assert.equal(request(projection, id).status, 'resolved');
      assert.equal(item(projection, id).status, ['decline', 'cancel'].includes(option.decision) ? 'cancelled' : 'completed');
      await assert.rejects(respond(id, { decision: option.decision }), /already answered/);
      assert.equal((await metadata(id)).accepted, 1);
    }
    for (const terminal of beta.runtimeRequests) await assert.rejects(respond(terminal.id, terminal.kind === 'user_input' ? { answers: { draft: 'Generic' } } : { decision: 'accept' }, 'thread-beta'), /already answered or terminal/);

    await arm(INTERACTION_IDS.save);
    let invalidError: Error | undefined;
    try { await secret(INTERACTION_IDS.save, { type: 'save', secret: 'unaccepted-generic-input' }); } catch (error) { invalidError = error as Error; }
    assert.match(invalidError?.message!, /fixed dummy fixture value/);
    assert.ok(!invalidError!.message.includes('unaccepted-generic-input'), 'validation failure never echoes submitted data');
    await assert.rejects(secret(INTERACTION_IDS.save, { type: 'save', secret: DUMMY_SECRET }), (error: Error) => /failed once/.test(error.message) && !error.message.includes(DUMMY_SECRET));
    assert.equal((await metadata(INTERACTION_IDS.save)).status, 'pending');
    await secret(INTERACTION_IDS.save, { type: 'save', secret: DUMMY_SECRET });
    const saved = await watched.alpha.wait((projection) => item(projection, INTERACTION_IDS.save).secretStatus === 'saved');
    assert.equal(item(saved, INTERACTION_IDS.save).status, 'completed');
    assert.ok(!JSON.stringify(saved).includes(DUMMY_SECRET), 'authoritative snapshot never contains a secret value');
    await assert.rejects(secret(INTERACTION_IDS.save, { type: 'decline' }), /already answered/);
    // A card with fields takes one value per field name, like T3 Code; the single-value answer and partial or extra values fail.
    const values = Object.fromEntries(SECRET_FIELDS.map(({ name }) => [name, DUMMY_SECRET]));
    await assert.rejects(secret(INTERACTION_IDS.fields, { type: 'save', secret: DUMMY_SECRET }), /asks for different values/);
    await assert.rejects(secret(INTERACTION_IDS.decline, { type: 'save', values }), /asks for different values/);
    await assert.rejects(secret(INTERACTION_IDS.fields, { type: 'save', values: { email: DUMMY_SECRET } }), /fixed dummy fixture value/);
    await assert.rejects(secret(INTERACTION_IDS.fields, { type: 'save', values: { ...values, extra: DUMMY_SECRET } }), /fixed dummy fixture value/);
    await secret(INTERACTION_IDS.fields, { type: 'save', values });
    const fieldsSaved = await watched.alpha.wait((projection) => item(projection, INTERACTION_IDS.fields).secretStatus === 'saved');
    assert.ok(!JSON.stringify(fieldsSaved).includes(DUMMY_SECRET), 'saved fields never appear in the snapshot');
    await arm(INTERACTION_IDS.decline);
    await assert.rejects(secret(INTERACTION_IDS.decline, { type: 'decline' }), /failed once/);
    await secret(INTERACTION_IDS.decline, { type: 'decline' });
    await watched.alpha.wait((projection) => item(projection, INTERACTION_IDS.decline).secretStatus === 'declined');
    assert.equal((await metadata(INTERACTION_IDS.save)).accepted, 1);
    assert.equal((await metadata(INTERACTION_IDS.decline)).accepted, 1);
    assert.equal((await fixture.request('/t3/fixture/interactions/fail-once', 'POST', { targetId: INTERACTION_IDS.save })).status, 400);
    const malformed = await fetch(fixture.url + '/t3/fixture/interactions/fail-once', { method: 'POST', body: DUMMY_SECRET });
    assert.equal(malformed.status, 400); assert.ok(!(await malformed.text()).includes(DUMMY_SECRET));
    const unknownTarget = await fixture.request('/t3/fixture/interactions/fail-once', 'POST', { targetId: DUMMY_SECRET });
    assert.equal(unknownTarget.status, 400); assert.ok(!JSON.stringify(unknownTarget.body).includes(DUMMY_SECRET));
    await assert.rejects(bounded(rpc.call(DUMMY_SECRET, { type: DUMMY_SECRET })), (error: Error) => /Unavailable in local fixture/.test(error.message) && !error.message.includes(DUMMY_SECRET));
    const oversized = await fetch(fixture.url + '/t3/fixture/interactions/fail-once', { method: 'POST', body: 'x'.repeat(1025) });
    assert.equal(oversized.status, 413);
    for (const [tag, payload] of [
      ['orchestration.dispatchCommand', { type: 'message.dispatch', threadId: 'thread-alpha', text: 'Generic' }],
      ['orchestration.dispatchCommand', { type: 'thread.create', threadId: 'new-fixture-thread' }],
      ['projects.createNew', {}], ['shell.execute', { command: 'ignored' }],
      ['secrets.consume', { secretRef: 'ignored' }], ['t3_thread_send', { threadId: 'thread-beta', message: 'Generic' }],
    ] as [string, object][]) await assert.rejects(bounded(rpc.call(tag, payload)), /Unavailable in local fixture/);
    assert.equal((await fixture.request('/t3/api/not-supported')).status, 501);
    assert.ok((await inspect()).targets.every(({ accepted }: Json) => accepted <= 1));
    assert.ok(!fixture.logs.includes(DUMMY_SECRET), 'gateway logs never contain a secret value');

    disconnect();
    await fixture.restart();
    const restarted = await connect();
    assert.equal(item(await restarted.alpha.wait(), INTERACTION_IDS.save).secretStatus, 'saved');
    assert.deepEqual(request(await restarted.alpha.wait(), INTERACTION_IDS.initial).answers, { draft: edited });
    assert.equal((await metadata(INTERACTION_IDS.initial)).attempts, 3);
    disconnect();
    await fixture.reset();
    assert.equal(fixture.t3Port, t3Port);
    const reset = await connect();
    const resetAlpha = await reset.alpha.wait();
    assert.deepEqual(resetAlpha, alpha, 'reset restores the exact seed including timestamps and pending records');
    assert.ok((await inspect()).targets.every(({ attempts, accepted, failOnce }: Json) => attempts === 0 && accepted === 0 && !failOnce));
    await bounded(rpc.call('orchestration.dispatchCommand', { commandId: 'fixture-dismiss', type: 'thread.user-input.dismiss', threadId: 'thread-alpha', requestId: INTERACTION_IDS.multi }));
    const dismissed = await reset.alpha.wait((projection) => request(projection, INTERACTION_IDS.multi).status === 'resolved');
    assert.equal(item(dismissed, INTERACTION_IDS.multi).status, 'cancelled');
    assert.equal(item(dismissed, INTERACTION_IDS.multi).questionAnswer, undefined);
    assert.ok(!dismissed.turnItems.some((item: Json) => item.messageId === `async-answer:${INTERACTION_IDS.multi}`), 'dismissal does not send a synthetic answer');
  } finally { disconnect(); await fixture.close(); }
  await assert.rejects(access(fixture.root), { code: 'ENOENT' });
  // A busy system can reuse an exited gateway's numeric PID during reset.
  assert.notEqual(fixture.gatewayProcess, firstGateway);
  for (const gateway of [firstGateway, fixture.gatewayProcess]) {
    assert.ok(gateway.exitCode !== null || gateway.signalCode !== null, 'the gateway child exited');
  }
  await assert.rejects(fetch(fixture.url, { signal: AbortSignal.timeout(1000) }));
  await assert.rejects(fetch(`http://127.0.0.1:${t3Port}/api/projects`, { signal: AbortSignal.timeout(1000) }));
});

test('Executor scenario drives real gateway account completion, restart/reset and all-listener cleanup', { timeout: 60000 }, async () => {
  const fixture = await createFixture({ scenario: 'executor' });
  const executorUrl = fixture.executorUrl, t3Port = fixture.t3Port;
  const raw = async (route: string, method = 'GET', body?: unknown) => {
    const response = await fetch(executorUrl + route, { method, signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${EXECUTOR_FIXTURE_TOKEN}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  try {
    assert.equal((await fetch(executorUrl + '/api/organizations/fixture/apps')).status, 401);
    assert.equal((await fetch(executorUrl + '/api/organizations/fixture/apps', { headers: { authorization: 'Bearer wrong-fixture-token' } })).status, 401);
    const initial = await fixture.request('/api/executor');
    assert.equal(initial.status, 200); assert.equal(initial.body.backend, 'self-hosted');
    assert.deepEqual(initial.body.connections.map(({ id, status }: Json) => ({ id, status })), [
      { id: EXECUTOR_FIXTURE_IDS.service, status: 'needs-connection' }, { id: EXECUTOR_FIXTURE_IDS.single, status: 'needs-connection' }, { id: EXECUTOR_FIXTURE_IDS.ready, status: 'ready' },
    ]);
    assert.doesNotMatch(JSON.stringify(initial.body), /fixture-only|credentialsFingerprint|access_token/);
    const catalog = await fixture.request('/api/executor/catalog?search=generic');
    assert.deepEqual(catalog.body.entries.map(({ id }: Json) => id), [EXECUTOR_FIXTURE_IDS.catalog]);
    const input = { entry: EXECUTOR_FIXTURE_IDS.catalog, name: 'Installed sample' };
    await raw('/fixture/executor/fail-once', 'POST', { operation: 'install' });
    assert.equal((await fixture.request('/api/executor/install', 'POST', input)).status, 502);
    const installed = await fixture.request('/api/executor/install', 'POST', input);
    assert.equal(installed.status, 200); assert.equal(installed.body.app.name, 'Installed sample');
    assert.equal(installed.body.app.status, 'needs-connection');
    assert.equal((await raw('/fixture/executor')).body.installs, 1);

    const app = EXECUTOR_FIXTURE_IDS.service;
    const launch = await fixture.request(`/api/executor/apps/${app}/connections`, 'POST', { scope: 'user', requirement: 'service' });
    assert.equal(launch.status, 200); assert.equal(launch.body.status, 'pending');
    const connection = launch.body;
    assert.equal(connection.backend, 'self-hosted');
    assert.equal((await fetch(connection.url)).status, 200);
    assert.match(await (await fetch(connection.url)).text(), /Finish sample sign-in/);
    assert.equal((await fixture.request(`/api/executor/connections/${connection.id}?backend=self-hosted`)).body.status, 'pending', 'opening the page does not connect');
    const resolved = await fixture.request('/api/executor/resolve-link', 'POST', { url: connection.url });
    assert.equal(resolved.body.kind, 'connection'); assert.equal(resolved.body.connection.id, connection.id);
    assert.equal((await fixture.request('/api/executor/resolve-link', 'POST', { url: `${executorUrl}/org/fixture/apps/${app}` })).body.app.id, app);
    const complete = await fetch(connection.url + '/complete', { method: 'POST', redirect: 'manual' });
    assert.equal(complete.status, 303);
    assert.equal((await fixture.request(`/api/executor/connections/${connection.id}?backend=self-hosted`)).body.status, 'completed');
    const connected = (await fixture.request(`/api/executor/apps/${app}`)).body.app;
    assert.equal(connected.status, 'connected');
    assert.deepEqual(connected.requirements[0].accounts.map(({ linked, signIn }: Json) => ({ linked, signIn })), [{ linked: true, signIn: 'saved' }]);
    const accountId = connected.requirements[0].accounts[0].id;
    const unlinked = await fixture.request(`/api/executor/apps/${app}/accounts`, 'POST', { scope: 'user', requirement: 'service', account: accountId, linked: false });
    assert.equal(unlinked.body.app.status, 'needs-connection');
    assert.equal(unlinked.body.app.requirements[0].accounts[0].linked, false);
    assert.equal((await fixture.request(`/api/executor/apps/${app}/accounts`, 'POST', { scope: 'user', requirement: 'service', account: accountId, linked: true })).body.app.status, 'connected');
    const one = EXECUTOR_FIXTURE_IDS.single;
    for (const account of ['acct_single_personal', 'acct_single_work']) assert.equal((await fixture.request(`/api/executor/apps/${one}/accounts`, 'POST', { scope: 'app', requirement: 'service', account, linked: true })).status, 200);
    assert.deepEqual((await fixture.request(`/api/executor/apps/${one}`)).body.app.requirements[0].accounts.map(({ id, linked }: Json) => ({ id, linked })), [
      { id: 'acct_single_personal', linked: false }, { id: 'acct_single_work', linked: true },
    ]);
    for (const [action, status] of [['cancel', 'cancelled'], ['expire', 'expired']]) {
      const sample = (await fixture.request(`/api/executor/apps/${app}/connections`, 'POST', { scope: 'user', requirement: 'service' })).body;
      assert.equal((await fetch(sample.url + '/' + action, { method: 'POST', redirect: 'manual' })).status, 303);
      assert.equal((await fixture.request(`/api/executor/connections/${sample.id}`)).body.status, status);
      assert.equal((await fixture.request(`/api/executor/apps/${app}`)).body.app.status, 'connected', 'a cancelled new connection must preserve the saved account');
    }
    const rpc = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
    try {
      await bounded(rpc.connect());
      const watched = watchThread(rpc, 'thread-alpha');
      const projection = await watched.wait();
      assert.match(projection.turnItems.at(-1).text, /Connect Generic Service/);
      assert.ok(projection.turnItems.at(-1).text.includes(`${executorUrl}/org/fixture/connections/con_fixture_seed`));
      watched.stream.cancel();
    } finally { rpc.close(); }
    const previousGateway = fixture.gatewayProcess;
    await fixture.restart();
    assert.notEqual(fixture.gatewayProcess, previousGateway);
    assert.ok(previousGateway.exitCode !== null || previousGateway.signalCode !== null);
    assert.equal(fixture.executorUrl, executorUrl);
    assert.equal((await fixture.request(`/api/executor/apps/${app}`)).body.app.status, 'connected');
    assert.equal((await fixture.request('/api/executor')).body.connections.length, 4);
    await fixture.reset();
    assert.equal(fixture.executorUrl, executorUrl); assert.equal(fixture.t3Port, t3Port);
    assert.equal((await fixture.request(`/api/executor/apps/${app}`)).body.app.status, 'needs-connection');
    assert.equal((await fixture.request('/api/executor')).body.connections.length, 3);
    assert.equal((await fixture.request(`/api/executor/connections/${connection.id}`)).status, 404);
    assert.deepEqual((await raw('/fixture/executor')).body, { fixtureOnly: true, installs: 0, links: 0, launches: 0, completions: 0, apps: 4, accounts: 2, connections: [{ id: 'con_fixture_seed', status: 'pending' }] });
  } finally { await fixture.close(); }
  await assert.rejects(access(fixture.root), { code: 'ENOENT' });
  await assert.rejects(fetch(fixture.url, { signal: AbortSignal.timeout(1000) }));
  await assert.rejects(fetch(executorUrl!, { signal: AbortSignal.timeout(1000) }));
  await assert.rejects(fetch(`http://127.0.0.1:${t3Port}/api/projects`, { signal: AbortSignal.timeout(1000) }));
});

test('Executor CLI startup failure closes its fake listeners and preserves occupied-port owner', { timeout: 15000 }, async () => {
  const server = http.createServer((_req, res) => res.end('existing owner'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./fixture.mts', import.meta.url)), '--scenario', 'executor', '--port', String((server.address() as AddressInfo).port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; child.stdout.on('data', (chunk) => { output += chunk; }); child.stderr.on('data', (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    try { const [code, signal] = await once(child, 'exit'); assert.equal(code, 1, output); assert.equal(signal, null); }
    finally { clearTimeout(timer); }
    assert.match(output, /EADDRINUSE|Gateway exited/);
    assert.equal(await (await fetch(url)).text(), 'existing owner');
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('inbox lifecycle reconciles across socket reloads and never changes Bot visibility', { timeout: 30000 }, async () => {
  const fixture = await createFixture();
  let rpc: T3Client | undefined;
  const connect = async () => {
    const c = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
    await bounded(c.connect()); return c;
  };
  try {
    rpc = await connect();
    const id = 'thread-beta';
    await bounded(rpc.dispatch({ type: 'thread.settle', threadId: id }));
    rpc.close(); rpc = await connect();
    const read = async () => (await bounded(rpc!.call('orchestration.getThreadProjection', { threadId: id }))).thread;
    assert.equal((await read()).settledOverride, 'settled');
    await bounded(rpc.dispatch({ type: 'thread.unsettle', threadId: id, reason: 'user' }));
    assert.equal((await read()).settledOverride, 'active');
    const snoozedUntil = new Date(Date.now() + 3600000).toISOString();
    await bounded(rpc.dispatch({ type: 'thread.snooze', threadId: id, snoozedUntil }));
    assert.equal((await read()).snoozedUntil, snoozedUntil);
    await bounded(rpc.dispatch({ type: 'thread.unsnooze', threadId: id, reason: 'user' }));
    await bounded(rpc.dispatch({ type: 'thread.auto-settle.set', threadId: id, enabled: false }));
    assert.ok((await read()).autoSettleDisabledAt);
    await bounded(rpc.dispatch({ type: 'thread.archive', threadId: id }));
    assert.equal((await bounded(rpc.call('orchestration.getArchivedShellSnapshot'))).threads[0].id, id);
    assert.equal((await fixture.request('/api/bots')).body.bots.find((bot: Json) => bot.slug === 'beta').hidden, false);
    await bounded(rpc.dispatch({ type: 'thread.unarchive', threadId: id }));
    assert.equal((await read()).archivedAt, null);
    await assert.rejects(bounded(rpc.dispatch({ type: 'message.dispatch', threadId: id, text: 'Must never run' })), /Unavailable in local fixture/);
  } finally { rpc?.close(); await fixture.close(); }
});

test('scoped gateway HTTP, RPC and assets use only the requested machine; missing scope fails closed', { timeout: 30000 }, async () => {
  const fixture = await createFixture(); let peer, remote;
  try {
    peer = await startFakeT3(fixture.root, 0, { environmentId: 'fixture-peer' });
    await writeFile(path.join(fixture.root, 'peer-token'), 'peer-only', { mode: 0o600 });
    await writeFile(path.join(fixture.root, 'environments.json'), JSON.stringify({ 'fixture-peer': { baseUrl: `http://127.0.0.1:${peer.port}`, tokenFile: path.join(fixture.root, 'peer-token') } }), { mode: 0o600 });
    await fixture.restart();
    const prefix = fixture.url + '/t3/environments/fixture-peer';
    const discovery = await (await fetch(prefix + '/.well-known/t3/environment')).json();
    assert.equal(discovery.environmentId, 'fixture-peer');
    const denied = await fetch(fixture.url + '/t3/environments/not-authorized/.well-known/t3/environment');
    assert.equal(denied.status, 403); assert.match((await denied.json()).error, /scoped gateway access/);
    remote = new T3Client({ baseUrl: prefix, token: 'fixture-only' }); await bounded(remote.connect());
    await bounded(remote.dispatch({ type: 'thread.settle', threadId: 'thread-beta' }));
    assert.equal((await bounded(remote.call('orchestration.getThreadProjection', { threadId: 'thread-beta' }))).thread.settledOverride, 'settled');
    const local = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
    try { await bounded(local.connect()); assert.equal((await bounded(local.call('orchestration.getThreadProjection', { threadId: 'thread-beta' }))).thread.settledOverride, null); } finally { local.close(); }
    const asset = await bounded(remote.call('assets.createUrl', { resource: { _tag: 'attachment', attachmentId: 'sample-file' } }));
    const response = await fetch(prefix + asset.relativeUrl); assert.equal(response.status, 200); assert.match(await response.text(), /Generic attachment/);
    const link = await fetch(fixture.url + '/api/thread-link?environmentId=fixture-peer&threadId=thread-beta', { redirect: 'manual' });
    assert.equal(link.headers.get('location'), '/?environment=fixture-peer&thread=thread-beta');
  } finally { remote?.close(); await peer?.close(); await fixture.close(); }
});

 test('scripted message receipts stay idempotent and running work requires Stop', {timeout:15000},async()=>{
 const fixture=await createFixture(); let rpc: T3Client | undefined;
 try {
  rpc=new T3Client({baseUrl:fixture.url+'/t3',token:'fixture-only'}); await rpc.connect();
  const command={commandId:'fixture-message-command',type:'message.dispatch',threadId:'thread-beta',messageId:'fixture-message',text:'Generic scripted running work',attachments:[]};
  const receipt=await rpc.dispatch(command);
  assert.deepEqual(await rpc.dispatch(command),receipt);
  const read=()=>rpc!.call('orchestration.getThreadProjection',{threadId:'thread-beta'});
  const running=await read();
  assert.equal(running.runs.length,1); assert.equal(running.runs[0].status,'running');
  assert.equal(running.turnItems.filter((item: Json)=>item.messageId==='fixture-message').length,1);
  await rpc.dispatch({type:'thread.stop',commandId:'fixture-stop-command',threadId:'thread-beta',stopDelegatedTasks:true});
  const stopped=await read(); assert.equal(stopped.thread.activeRunId,null); assert.equal(stopped.runs[0].status,'interrupted');
 } finally {rpc?.close();await fixture.close();}
});

test('a reviewed Bot handoff reaches the fake T3 once and stays sent across a gateway restart', { timeout: 60000 }, async () => {
  const fixture = await createFixture();
  let rpc: T3Client | undefined;
  try {
    const bots = (await fixture.request('/api/bots')).body.bots;
    const [alpha, beta] = ['alpha', 'beta'].map((slug) => bots.find((bot: Json) => bot.slug === slug));
    const scope = `?threadId=${alpha.mainThreadId}&environmentId=local`;
    const to = { slug: 'beta', name: beta.name, threadId: beta.mainThreadId, environmentId: 'local' };
    const text = 'Reviewed generic handoff';
    const projection = async () => {
      if (!rpc) { rpc = new T3Client({ baseUrl: `${fixture.url}/t3`, token: 'fixture-only' }); await bounded(rpc.connect()); }
      return (await bounded(rpc.call('orchestration.getThreadProjection', { threadId: beta.mainThreadId }))).turnItems.filter((item: Json) => item.text === text);
    };
    assert.equal((await fixture.request('/api/reviewed-actions?environmentId=local', 'POST', { itemId: 'm', content: { kind: 'bot', to, text } })).status, 400);
    const created = await fixture.request('/api/reviewed-actions' + scope, 'POST', { itemId: 'fixture-item', content: { kind: 'bot', to, text } });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.state, 'draft');
    assert.deepEqual(await projection(), [], 'saving a draft sends nothing');
    const send = (revision: number) => fixture.request(`/api/reviewed-actions/${created.body.id}/send${scope}`, 'POST', { revision });
    const sent = await send(created.body.revision);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.state, 'sent');
    const delivered = await projection();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].messageId, created.body.id);
    assert.equal(delivered[0].createdBy, 'user');
    rpc?.close(); rpc = undefined;
    await fixture.restart();
    const listed = await fixture.request('/api/reviewed-actions' + scope);
    assert.deepEqual(listed.body.actions.map(({ id, state }: Json) => ({ id, state })), [{ id: created.body.id, state: 'sent' }]);
    assert.equal(listed.body.senders.email, null, 'no email transport is configured in the fixture');
    for (const revision of [created.body.revision, sent.body.revision]) assert.equal((await send(revision)).status, 409);
    assert.equal((await fixture.request(`/api/reviewed-actions/${created.body.id}/send?threadId=${beta.mainThreadId}&environmentId=local`, 'POST', { revision: sent.body.revision })).status, 404, 'another conversation cannot act on it');
    assert.equal((await projection()).length, 1, 'a reload or restart never sends again');
  } finally { rpc?.close(); await fixture.close(); }
});

test('a draft a Bot proposes over MCP waits in the list of every device until one of them settles it', { timeout: 60000 }, async () => {
  const fixture = await createFixture();
  try {
    const propose = async (slug: string, args: Json) => {
      const response = await fetch(`${fixture.url}/mcp/bot`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${tokenForBot('fixture-only', slug)}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'threebot_propose_message', arguments: { threadId: `thread-${slug}`, ...args } } }) });
      const { result } = await response.json() as Json;
      assert.ok(!result.isError, JSON.stringify(result));
      return JSON.parse(result.content[0].text).id as string;
    };
    const pending = async () => (await fixture.request('/api/reviewed-actions/pending')).body.drafts;
    assert.deepEqual(await pending(), []);
    const text = 'Generic proposal text';
    const logged = async (line: string) => { for (let i = 0; i < 200 && !fixture.logs.includes(line); i += 1) await new Promise((resolve) => setTimeout(resolve, 10)); assert.ok(fixture.logs.includes(line), `${line} in ${fixture.logs}`); };
    // The fixture's Bots are muted: only Alpha, unmuted here, pushes.
    assert.equal((await fixture.request('/api/bots/alpha', 'PUT', { notifications: true })).status, 200);
    const toBeta = await propose('alpha', { kind: 'bot', to: 'beta', text });
    const toAlpha = await propose('beta', { kind: 'sms', to: '+12025550123', text });
    await logged('push: draft waiting alpha');
    const drafts = await pending();
    const beta = (await fixture.request('/api/bots')).body.bots.find((bot: Json) => bot.slug === 'beta');
    assert.deepEqual(drafts.map(({ createdAt, ...draft }: Json) => { assert.ok(Date.parse(createdAt)); return draft; }), [
      { id: toBeta, source: { threadId: 'thread-alpha', environmentId: 'local' }, state: 'draft', to: beta.name },
      { id: toAlpha, source: { threadId: 'thread-beta', environmentId: 'local' }, state: 'draft', to: '+12025550123' },
    ], 'who each goes to, never what it says');

    const events = await fetch(`${fixture.url}/api/events`);
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    let seen = '';
    const until = async (pattern: RegExp) => { while (!pattern.test(seen)) { const { done, value } = await bounded(reader.read()); assert.ok(!done, `the event stream ended before ${pattern}`); seen += value; } };
    await until(/event: hello/);
    const decide = (id: string, slug: string, decision: string) => fixture.request(`/api/reviewed-actions/${id}/${decision}?threadId=thread-${slug}&environmentId=local`, 'POST', { revision: 1 });
    assert.equal((await decide(toBeta, 'alpha', 'decline')).body.state, 'declined');
    await until(/event: drafts\ndata: \{"threadId":"thread-alpha","environmentId":"local"\}\n/);
    assert.ok(!seen.includes(text), 'the event names the conversation only');
    await reader.cancel();
    await logged('push: draft resolved alpha');
    assert.ok(!fixture.logs.includes('waiting beta'));
    assert.deepEqual((await pending()).map((draft: Json) => draft.id), [toAlpha]);
    await fixture.restart();
    assert.deepEqual((await pending()).map((draft: Json) => draft.id), [toAlpha], 'a restart keeps what still waits');
  } finally { await fixture.close(); }
});

test('Library fixture supplies real signed resources and rejects missing files and unknown owners', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'library' });
  const rpc = new T3Client({ baseUrl: `${fixture.url}/t3`, token: 'fixture-only' });
  try {
    await bounded(rpc.connect());
    const bots = (await fixture.request('/api/bots')).body.bots;
    const bot = bots.find((bot: Json) => bot.slug === 'beta');
    const listing = await bounded(rpc.call('projects.listEntries', { cwd: bot.workspaceRoot, directoryPath: 'library' }));
    assert.deepEqual(listing.entries.map((entry: Json) => entry.path), ['library/counter.html', 'library/sample.csv', 'library/photo.svg', 'library/bars.svg', 'library/notes.txt', 'library/report.pdf', 'library/budget.xlsx', 'library/memo.docx', 'library/audio.wav']);
    const signed = await bounded(rpc.call('assets.createUrl', { resource: { _tag: 'workspace-file', threadId: bot.mainThreadId, path: 'library/counter.html' } }));
    const response = await fetch(fixture.url + '/t3' + signed.relativeUrl);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /window.count=0/);
    for (const [name, mime] of [['notes.txt', 'text/plain'], ['audio.wav', 'audio/wav'], ['sample.csv', 'text/csv']]) {
      const resource = { threadId: bot.mainThreadId, path: 'library/' + name };
      await assert.rejects(bounded(rpc.call('assets.createUrl', { resource: { ...resource, _tag: 'workspace-file' } })), /Only browser documents and images/);
      const download = name !== 'audio.wav';
      const signed = await bounded(rpc.call('assets.createUrl', { resource: { ...resource, _tag: 'media-file', ...(download ? { disposition: 'attachment' } : {}) } }));
      const url = fixture.url + '/t3' + signed.relativeUrl;
      const opened = await fetch(url);
      assert.equal(opened.status, 200); assert.equal(opened.headers.get('content-type'), mime);
      const bytes = Buffer.from(await opened.arrayBuffer());
      if (name === 'audio.wav') {
        assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
        const range = await fetch(url, { headers: { Range: 'bytes=0-43' } });
        assert.equal(range.status, 206); assert.equal((await range.arrayBuffer()).byteLength, 44);
      } else assert.match(bytes.toString(), name === 'notes.txt' ? /Generic/ : /name,value/);
      assert.equal((await fetch(url.replace('fixture%2Bread%2F', 'wrong'))).status, 403);
    }
    // The PDF sample the file viewer draws with pdf.js.
    const pdf = await bounded(rpc.call('assets.createUrl', { resource: { _tag: 'workspace-file', threadId: bot.mainThreadId, path: 'library/report.pdf' } }));
    const pdfResponse = await fetch(fixture.url + '/t3' + pdf.relativeUrl);
    assert.equal(pdfResponse.headers.get('content-type'), 'application/pdf');
    assert.match(Buffer.from(await pdfResponse.arrayBuffer()).toString('latin1'), /^%PDF-1\.4[\s\S]*\/Count 2[\s\S]*%%EOF\n$/);
    // The Office samples: T3 only signs them for download, which is the route the viewer reads them through.
    for (const [name, mime, part] of [['budget.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xl/workbook.xml'], ['memo.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'word/document.xml']]) {
      const resource = { threadId: bot.mainThreadId, path: 'library/' + name };
      await assert.rejects(bounded(rpc.call('assets.createUrl', { resource: { ...resource, _tag: 'workspace-file' } })), /Only browser documents and images/);
      const office = await bounded(rpc.call('assets.createUrl', { resource: { ...resource, _tag: 'media-file', disposition: 'attachment' } }));
      const opened = await fetch(fixture.url + '/t3' + office.relativeUrl);
      assert.equal(opened.headers.get('content-type'), mime);
      const bytes = Buffer.from(await opened.arrayBuffer());
      assert.equal(bytes.toString('latin1', 0, 4), 'PK\x03\x04');
      for (const entry of ['[Content_Types].xml', '_rels/.rels', part]) assert.ok(bytes.includes(entry), entry);
    }
    // The chat image sample: a Bot-posted workspace image the image viewer opens.
    const bars = await bounded(rpc.call('assets.createUrl', { resource: { _tag: 'workspace-file', threadId: bot.mainThreadId, path: 'library/bars.svg' } }));
    assert.equal((await fetch(fixture.url + '/t3' + bars.relativeUrl)).headers.get('content-type'), 'image/svg+xml');
    assert.equal((await fetch(fixture.url + '/t3/fixture/library/missing.html')).status, 404);
    await assert.rejects(bounded(rpc.call('assets.createUrl', { resource: { _tag: 'workspace-file', threadId: 'unknown', path: 'library/counter.html' } })), /Unknown fixture thread/);
    assert.deepEqual((await bounded(rpc.call('projects.listEntries', { cwd: '/unknown', directoryPath: 'library' }))).entries, []);
  } finally { rpc.close(); await fixture.close(); }
});

test('repeatable Vault values survive real gateway restart and invalid arrays do not overwrite them', {timeout:30000,skip:process.platform!=='darwin'}, async () => {
  const fixture=await createFixture();
  try {
    const login=await fixture.request('/api/vault','POST',{type:'login',websites:['first.invalid','second.invalid'],username:'generic',password:'fixture-only-value'});
    assert.equal(login.status,200);
    assert.deepEqual(login.body.websites,['https://first.invalid','https://second.invalid']);
    const contact=await fixture.request('/api/vault','POST',{type:'contact',emails:['first@example.invalid','second@example.invalid'],phones:['111','222']});
    assert.equal(contact.status,200);
    await fixture.restart();
    assert.deepEqual((await fixture.request('/api/vault/'+login.body.id)).body.websites,login.body.websites);
    const changed=await fixture.request('/api/vault/'+contact.body.id,'PUT',{emails:['second@example.invalid','first@example.invalid'],phones:['222']});
    assert.equal(changed.status,200); assert.equal(changed.body.email,'second@example.invalid');
    assert.equal((await fixture.request('/api/vault/'+login.body.id,'PUT',{websites:[null]})).status,400);
    assert.deepEqual((await fixture.request('/api/vault/'+login.body.id)).body.websites,login.body.websites);
    const raw=await readFile(path.join(fixture.root,'vault','vault.enc'),'utf8');
    for(const value of ['fixture-only-value','first@example.invalid','second.invalid'])assert.equal(raw.includes(value),false);
    await fixture.restart();
    assert.deepEqual((await fixture.request('/api/vault/'+contact.body.id)).body.emails,['second@example.invalid','first@example.invalid']);
  } finally {await fixture.close();}
});

test('latest-t3 scenario serves T3 0.1.6–0.1.10 shapes through the real gateway', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'latest-t3' });
  const rpc = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
  const first = (tag: string, payload: unknown) => new Promise<Json>((resolve) => { const handle = rpc.stream(tag, payload, (value) => { handle.cancel(); resolve(value); }); });
  try {
    await rpc.connect();
    const { capabilities } = (await rpc.call('server.getConfig')).environment;
    assert.equal(capabilities.threadForceStop, true); assert.equal(capabilities.freshContext, true); assert.equal(capabilities.scheduledTaskThreadModes, true); assert.equal(capabilities.scheduledTaskGateScripts, true);
    const featureRes = await fixture.request('/api/t3/features');
    assert.equal(featureRes.status, 200);
    assert.equal(featureRes.body.features.routineGateScript, 'supported');
    const { tasks } = await first('scheduledTasks.subscribe', {});
    assert.deepEqual(tasks.map((task: Json) => task.threadMode), ['continue', 'continue']);
    assert.deepEqual(tasks.map((task: Json) => task.schedule.type), ['once', 'fixed_time']);
    assert.match(tasks[1].blockedByPolicy, /Example Org/);
    const shell = (await first('orchestration.subscribeShell', {})).snapshot;
    assert.ok(shell.projects.find((p: Json) => p.id === 'project-gamma').archivedAt);
    const signIn = (await rpc.call('orchestration.getThreadProjection', { threadId: 'thread-alpha' })).turnItems.find((item: Json) => item.id === 'fixture-secret-signin');
    assert.deepEqual([signIn.type, signIn.secretStatus, signIn.url], ['secret_request', 'pending', 'https://example.com/settings/tokens']);
    assert.equal(shell.threads.find((t: Json) => t.id === 'thread-alpha-child').pendingRuntimeRequest.kind, 'command');
    await assert.rejects(rpc.dispatch({ type: 'runtime-request.respond', threadId: 'thread-alpha', requestId: 'fixture-child-approval', decision: 'accept' }), /child thread/);
    await rpc.dispatch({ type: 'runtime-request.respond', threadId: 'thread-alpha-child', requestId: 'fixture-child-approval', decision: 'accept' });
    assert.deepEqual(await rpc.call('orchestration.forceStopThread', { threadId: 'thread-beta', runId: 'fixture-run-stuck' }), { outcome: 'killed', sharedWithThreadIds: [] });
    assert.deepEqual(shell.threads.find((t: Json) => t.id === 'thread-alpha').pullRequests.map((pr: Json) => pr.number), [2, 10, 11, 21, 22, 23, 24]);
    const pr = (number: number) => ({ projectId: 'project-alpha', host: 'github.com', repository: 'example/generic', number });
    assert.equal((await rpc.call('pullRequests.detail', pr(2))).state, 'merged', 'stale open snapshot, merged upstream');
    assert.equal((await rpc.call('pullRequests.detail', pr(22))).isDraft, true);
    assert.deepEqual((await rpc.call('pullRequests.checks', pr(23))).checks.map((c: Json) => c.status), ['success', 'failure']);
    assert.equal((await rpc.call('pullRequests.detail', pr(24))).state, 'open');
    assert.equal((await rpc.call('pullRequests.detail', pr(24))).state, 'merged', '#24 merges after its first read');
    await rpc.call('projects.mutate', { type: 'project.update', commandId: 'unarchive', projectId: 'project-gamma', archived: false });
    const once = tasks[0];
    await rpc.call('scheduledTasks.upsert', { ...once, requireExisting: true, commandId: 'fresh-routine', threadMode: 'fresh_session', gateScript: '  test -n "$(git status --porcelain)"  ' });
    await rpc.call('scheduledTasks.upsert', { ...once, threadMode: undefined, gateScript: undefined, requireExisting: true, commandId: 'keep-mode' });
    await rpc.dispatch({ type: 'message.dispatch', commandId: 'fresh-send', threadId: 'thread-alpha', messageId: 'fresh-send', text: 'Start over', attachments: [], freshContext: true });
    const sent = (await rpc.call('orchestration.getThreadProjection', { threadId: 'thread-alpha' })).turnItems.filter((item: Json) => item.freshContext === true).map((item: Json) => item.messageId);
    assert.deepEqual(sent, ['fixture-fresh-routine-run', 'fresh-send']);
    const inspect = await (await fetch(`http://127.0.0.1:${fixture.t3Port}/fixture/interactions`)).json();
    assert.equal(inspect.tasks[0].threadMode, 'fresh_session');
    assert.equal(inspect.tasks[0].gateScript, 'test -n "$(git status --porcelain)"');
    await rpc.call('scheduledTasks.upsert', { ...once, requireExisting: true, commandId: 'clear-gate', gateScript: null });
    const cleared = await (await fetch(`http://127.0.0.1:${fixture.t3Port}/fixture/interactions`)).json();
    assert.equal(cleared.tasks[0].gateScript, null);
    assert.equal(inspect.request, 'resolved'); assert.equal(inspect.decision, 'accept'); assert.equal(inspect.run, 'interrupted'); assert.equal(inspect.gammaArchived, false);
  } finally { rpc.close(); await fixture.close(); }
});

test('latest-t3 serves T3 Code link, move and feedback cards, timeline items and a newer request through the real gateway', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'latest-t3' });
  const rpc = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
  const shell = () => new Promise<Json>((resolve) => { const handle = rpc.stream('orchestration.subscribeShell', {}, (value) => { handle.cancel(); resolve(value.snapshot); }); });
  const items = async (threadId: string) => (await rpc.call('orchestration.getThreadProjection', { threadId })).turnItems as Json[];
  const ids = LATEST_T3_IDS;
  try {
    await rpc.connect();
    const before = await shell();
    // T3's shell flags the link card (as its own user-only request) and not the move or feedback card.
    assert.deepEqual(before.threads.find((t: Json) => t.id === ids.cardsThread).pendingRuntimeRequest, { id: ids.link, kind: 'user_input', blocking: true, userOnly: true });
    assert.equal(before.threads.find((t: Json) => t.id === ids.moveThread).pendingRuntimeRequest, null);
    const types = (await items(ids.cardsThread)).map((item) => item.type);
    for (const type of ['thread_created', 'fork', 'handoff', 'compaction', 'notification', 'checkpoint', 'link_request', 'handoff_request', 'feedback_request', 'system_notice', 'image_generation', 'calendar_request']) assert.ok(types.includes(type), type);
    const notice = (await items(ids.cardsThread)).find((item) => item.type === 'notification');
    assert.equal(notice.detailTruncated, true);
    // The gateway's previews name the card still waiting, for a thread the page hasn't loaded.
    const previews = (await (await fetch(fixture.url + '/api/thread-previews', { method: 'POST', headers: { 'content-type': 'application/json', origin: fixture.url },
      body: JSON.stringify({ stamps: { [ids.cardsThread]: 'a', [ids.moveThread]: 'a' } }) })).json()).previews;
    assert.deepEqual(previews[ids.moveThread].pendingCard, { id: ids.move, type: 'handoff_request' });
    assert.deepEqual(previews[ids.cardsThread].pendingCard, { id: ids.future, type: 'calendar_request' }, 'the newest card that waits');

    assert.equal((await rpc.call('peerLinks.list', {})).links[0].label, 'Sample build box');
    await rpc.call('peerLinks.answerRequest', { threadId: ids.cardsThread, turnItemId: ids.link, answer: { type: 'use-existing', environmentId: 'fixture-build-box' } });
    await assert.rejects(rpc.call('peerLinks.answerRequest', { threadId: ids.cardsThread, turnItemId: ids.link, answer: { type: 'decline' } }), /already answered/);
    const linked = (await items(ids.cardsThread)).find((item) => item.id === ids.link);
    assert.deepEqual([linked.linkStatus, linked.linkedLabel, linked.linkedAccess], ['linked', 'Sample build box', 'auto']);
    assert.equal((await shell()).threads.find((t: Json) => t.id === ids.cardsThread).pendingRuntimeRequest, null);

    const { options } = await rpc.call('threadHandoff.options', { threadId: ids.moveThread });
    assert.deepEqual(options.map((o: Json) => [o.label, o.reason]), [['Sample studio', null], ['Sample attic', 'Thread moves are turned off there']]);
    await assert.rejects(rpc.call('threadHandoff.start', { threadId: ids.moveThread, environmentId: 'fixture-attic', turnItemId: ids.move }), /cannot take/);
    await rpc.call('threadHandoff.start', { threadId: ids.moveThread, environmentId: 'fixture-studio', projectId: 'project-studio', turnItemId: ids.move });
    assert.equal((await items(ids.moveThread)).find((item) => item.id === ids.move).handoffStatus, 'accepted');
    assert.equal((await shell()).threads.find((t: Json) => t.id === ids.moveThread).handoff.state, 'departed');

    await rpc.call('agentFeedback.answerRequest', { threadId: ids.cardsThread, turnItemId: ids.feedback, answer: 'send', includeConversation: true });
    const inspect = await (await fetch(`http://127.0.0.1:${fixture.t3Port}/fixture/interactions`)).json();
    assert.deepEqual(inspect.cards, { link: 'linked', feedback: 'sent', move: 'accepted' });
    assert.deepEqual(inspect.calls.filter((call: Json) => call.turnItemId).map((call: Json) => [call.tag, call.answer ?? call.environmentId]),
      [['peerLinks.answerRequest', 'use-existing'], ['threadHandoff.start', 'fixture-studio'], ['agentFeedback.answerRequest', 'send']]);
  } finally { rpc.close(); await fixture.close(); }
});

test('latest-t3 serves T3 Code Thread groups on this machine and a studio, a machine with them off, and an older T3 without them', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'latest-t3' });
  const client = (prefix = '') => new T3Client({ baseUrl: fixture.url + '/t3' + prefix, token: 'fixture-only' });
  const local = client(), studio = client('/environments/fixture-studio'), attic = client('/environments/fixture-attic');
  const legacy = await startFakeT3('/unused');
  const old = new T3Client({ baseUrl: `http://127.0.0.1:${legacy.port}`, token: 'fixture-only' });
  const snapshot = (rpc: T3Client) => new Promise<Json>((resolve) => { const handle = rpc.stream('orchestration.subscribeShell', {}, (value) => { handle.cancel(); resolve(value.snapshot); }); });
  const group = (shell: Json, id: string) => shell.threads.find((t: Json) => t.id === id)?.group ?? null;
  const set = (rpc: T3Client, threadId: string, next: Json, expectedGroup?: Json) => bounded(rpc.dispatch({ type: 'thread.group.set', commandId: `group-${threadId}-${Math.random()}`, threadId, group: next, ...(expectedGroup === undefined ? {} : { expectedGroup }) }));
  try {
    await Promise.all([local, studio, attic, old].map((rpc) => bounded(rpc.connect())));
    // The setting and capability, as #51000 reports them.
    assert.equal((await bounded(local.call('server.getSettings', {}))).threadGroupsEnabled, true);
    assert.equal((await bounded(local.call('server.getConfig'))).settings.threadGroupsEnabled, true);
    assert.equal((await bounded(local.call('server.getConfig'))).environment.capabilities.threadGroups, true);
    assert.equal((await bounded(studio.call('server.getSettings', {}))).threadGroupsEnabled, true);
    assert.equal((await bounded(attic.call('server.getSettings', {}))).threadGroupsEnabled, false);
    // Shells carry the group across projects and machines.
    assert.deepEqual(group(await snapshot(local), 'thread-alpha'), THREAD_GROUP);
    assert.deepEqual(group(await snapshot(local), 'thread-release-notes'), THREAD_GROUP);
    assert.deepEqual(group(await snapshot(studio), 'thread-android-check'), THREAD_GROUP);
    // thread.group.set: rename with the expected group, a stale expectation refused, ungroup.
    const renamed = { id: THREAD_GROUP.id, name: 'Ship checks' };
    await set(studio, 'thread-android-check', renamed, THREAD_GROUP);
    assert.deepEqual(group(await snapshot(studio), 'thread-android-check'), renamed);
    await assert.rejects(set(studio, 'thread-android-check', null, THREAD_GROUP), /The thread group changed/);
    await assert.rejects(set(local, 'thread-alpha', { id: 'has space', name: 'x' }));
    await set(local, 'thread-release-notes', null, THREAD_GROUP);
    assert.equal(group(await snapshot(local), 'thread-release-notes'), null);
    // A machine with the setting off refuses in T3's words; an older T3 knows neither the setting nor the command.
    await assert.rejects(set(attic, 'thread-attic-backup', null), (error: Error) => error.message.includes(THREAD_GROUPS_OFF));
    await assert.rejects(bounded(old.call('server.getSettings', {})));
    assert.equal((await bounded(old.call('server.getConfig'))).settings?.threadGroupsEnabled, undefined);
    await assert.rejects(set(old, 'thread-alpha', THREAD_GROUP), /Unavailable in local fixture/);
  } finally { for (const rpc of [local, studio, attic, old]) rpc.close(); await legacy.close(); await fixture.close(); }
});

test('avatars scenario draws in side chats of an empty, archived job and never touches the main thread', { timeout: 60000 }, async () => {
  const fixture = await createFixture({ scenario: 'avatars' });
  const rpc = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
  const actor = { createdBy: 'user', creationSource: 'web' };
  const replies = async (threadId: string, count: number) => {
    for (let i = 0; i < 60; i++) {
      const found = (await rpc.call('orchestration.getThreadProjection', { threadId })).turnItems.filter((item: Json) => item.type === 'assistant_message');
      if (found.length >= count) return found;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`no reply ${count} in ${threadId}`);
  };
  try {
    await rpc.connect();
    const config = await rpc.call('server.getConfig');
    assert.equal(config.environment.capabilities.sideChats, true);
    assert.ok(config.providers.some((provider: Json) => provider.driver === 'codex' && provider.models.some((model: Json) => model.slug === 'gpt-6-luna')), 'a fast model to draw with');
    const bots = (await (await fetch(fixture.url + '/api/bots')).json()).bots;
    assert.ok(bots.filter((bot: Json) => bot.shape.startsWith('object:')).length >= 12);
    assert.equal(bots.find((bot: Json) => bot.slug === 'bean').avatarDefinition.name, 'Bean');
    assert.deepEqual(['ink', 'paper', 'neon', 'plum'].map((slug) => bots.find((bot: Json) => bot.slug === slug).color), ['#15131c', '#fbf9f2', '#39ff14', '#5b2a86'], 'custom colours come back as stored');
    const main = (await rpc.call('orchestration.getThreadProjection', { threadId: 'thread-cat' })).turnItems.length;
    const fast = { instanceId: 'codex', model: 'gpt-6-luna', options: [{ id: 'serviceTier', value: 'priority' }] };
    await rpc.dispatch({ type: 'thread.create', ...actor, threadId: 'job', projectId: 'project-cat', title: 'Avatar drawing job', modelSelection: fast, runtimeMode: 'auto', interactionMode: 'default', branch: null, worktreePath: null });
    await rpc.dispatch({ type: 'thread.archive', threadId: 'job' });
    let shell: Json;
    const stream = rpc.stream('orchestration.subscribeShell', {}, (item: Json) => { if (item.kind === 'snapshot') shell = item.snapshot; });
    await new Promise((resolve) => setTimeout(resolve, 200)); stream.cancel();
    assert.equal(shell.threads.some((thread: Json) => thread.id === 'job'), false, 'the job is archived, out of every list');
    await rpc.dispatch({ type: 'thread.fork', ...actor, sourceThreadId: 'job', targetThreadId: 'drawing', sourcePoint: { type: 'latest_stable' }, sideChat: true, title: 'Avatar drawing: a broken acorn' });
    assert.equal((await rpc.call('orchestration.getThreadProjection', { threadId: 'drawing' })).turnItems.length, 0, 'none of the Bot conversation');
    await rpc.dispatch({ type: 'message.dispatch', threadId: 'drawing', messageId: 'drawing-1', text: 'Draw one object avatar: a broken acorn.', ...actor });
    const [first] = await replies('drawing', 1);
    assert.match(first.text, /"path":""/, 'a broken drawing first');
    await rpc.dispatch({ type: 'message.dispatch', threadId: 'drawing', messageId: 'drawing-2', text: "That avatar didn't validate: body.path: path is empty", ...actor });
    const [, fixed] = await replies('drawing', 2);
    assert.match(fixed.text, /"name": "Acorn"/, 'and a valid one once asked to fix it');
    const inspect = await (await fetch(`http://127.0.0.1:${fixture.t3Port}/fixture/interactions`)).json();
    assert.deepEqual(inspect.calls.find((call: Json) => call.type === 'message.dispatch').model, fast, 'the option runs on the job model');
    assert.equal((await rpc.call('orchestration.getThreadProjection', { threadId: 'thread-cat' })).turnItems.length, main);
    await rpc.dispatch({ type: 'thread.delete', threadId: 'job' });
    await assert.rejects(rpc.call('orchestration.getThreadProjection', { threadId: 'drawing' }), /Unknown fixture thread/, 'deleting the job takes its options');
  } finally { rpc.close(); await fixture.close(); }
});

test('latest-t3 transcribes dictation audio carried by the real gateway', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'latest-t3' });
  const rpc = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
  try {
    await rpc.connect();
    assert.equal((await rpc.call('server.getConfig')).environment.capabilities.voiceTranscription, true);
    const voice = (path: string, init: RequestInit = {}) => fetch(fixture.url + '/t3/api/voice/' + path, { ...init, headers: { origin: fixture.url, 'content-type': 'application/octet-stream', ...(init.headers as Record<string, string>) } });
    const status = await (await voice('status')).json();
    assert.equal(status.supported, true); assert.equal(status.state, 'ready'); assert.deepEqual(status.languages, ['en', 'es']);
    // Two minutes of audio, larger than any JSON body the gateway itself accepts.
    const options = Buffer.from(JSON.stringify({ speechLanguage: 'es', speechTranslateToEnglish: false, speechCustomWords: [], speechRemoveFillerWords: true, speechSilenceFiltering: true }));
    const pcm = Buffer.from(new Float32Array(16000 * 120).fill(0.1).buffer);
    const head = Buffer.alloc(4); head.writeUInt32LE(options.length);
    const res = await voice('transcribe', { method: 'POST', body: Buffer.concat([head, options, pcm]) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { text: 'Fixture transcript: 120.0 seconds in es' });
    const bad = await voice('transcribe', { method: 'POST', body: Buffer.concat([head, options, pcm.subarray(0, 6)]) });
    assert.equal(bad.status, 400); assert.equal((await bad.json()).reason, 'invalid_audio');
  } finally { rpc.close(); await fixture.close(); }
});

test('usage stats: off and unasked by default, with an exact preview from the real gateway', { timeout: 30000 }, async () => {
  const fixture = await createFixture();
  try {
    const status = (await fixture.request('/api/telemetry')).body;
    assert.deepEqual({ enabled: status.enabled, asked: status.asked, choice: status.choice, blockedBy: status.blockedBy, lastSentAt: status.lastSentAt }, { enabled: false, asked: false, choice: null, blockedBy: null, lastSentAt: null });
    const preview = (await fixture.request('/api/telemetry/preview')).body;
    assert.equal(preview.installId, status.installId);
    // The basic fixture's fake T3 reports no version and no provider turns, like T3 Code before 0.1.5: no token section.
    assert.deepEqual({ ...preview, installId: 'x', threebot: 'x', node: 'x', os: 'x', arch: 'x' }, { schema: 1, installId: 'x', threebot: 'x', t3code: null, node: 'x', os: 'x', arch: 'x', installType: 'source', bots: '2-5', routines: '0', features: { projects: false, autoUpdate: false, freshSessionRoutines: false } });
    assert.equal((await fixture.request('/api/telemetry', 'PUT', { enabled: 'yes' })).status, 400);
    assert.equal((await fixture.request('/api/telemetry', 'PUT', { enabled: true })).body.enabled, true);
    const reset = (await fixture.request('/api/telemetry/reset-id', 'POST', {})).body;
    assert.notEqual(reset.installId, status.installId);
    // Saved across restarts.
    await fixture.restart();
    assert.deepEqual([(await fixture.request('/api/telemetry')).body.enabled, (await fixture.request('/api/telemetry')).body.installId], [true, reset.installId]);
  } finally { await fixture.close(); }
});

test('usage stats count Bot token usage per model from T3 provider turns (latest-t3)', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'latest-t3' });
  try {
    const preview = (await fixture.request('/api/telemetry/preview')).body;
    assert.equal(preview.t3code, '0.1.8-nightly.20261106.4275');
    assert.equal(preview.routines, '2-5');
    assert.deepEqual(preview.tokens, {
      // Two turns in Alpha's main thread and one in its child, with the models T3 reported.
      'fixture-opus': { turns: 3, inputTokens: 15400, cachedInputTokens: 11500, cacheCreationTokens: 500, outputTokens: 1040 },
      // Beta's turn names no model, so its run's selected model is used.
      'fixture-idle': { turns: 1, inputTokens: 500, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 50 },
    });
    assert.doesNotMatch(JSON.stringify(preview), /Alpha|Beta|Gamma|Generic|thread-|project-|\/bots\//);
  } finally { await fixture.close(); }
});

test('Settings › Usage routes count Bot turns into a 0600 ledger of numbers, and never send transcript paths (latest-t3)', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'latest-t3' });
  try {
    // Both routes take GET only and only 7 or 30 days. (The login gate in front of every /api route is
    // covered where a password is set; this fixture runs the open dev setup.)
    for (const route of ['/api/usage/bots?days=7', '/api/usage/accounts?days=7']) assert.equal((await fixture.request(route, 'POST', {})).status, 405, `${route} POST`);
    assert.equal((await fixture.request('/api/usage/bots?days=9')).status, 400);
    assert.equal((await fetch(fixture.url + '/api/usage/bots?days=7')).headers.get('cache-control'), 'no-store');
    const bots = await fixture.request('/api/usage/bots?days=7');
    assert.equal(bots.status, 200);
    assert.equal(bots.body.days.length, 7);
    const byBot = (slug: string) => bots.body.rows.filter((row: Json) => row.bot === slug);
    // Alpha's main thread (two turns) and its child (one) count for Alpha; Beta's turn uses its run's model.
    assert.deepEqual(byBot('alpha').map((row: Json) => [row.model, row.turns, row.input, row.cached, row.cacheWrite, row.output]), [['fixture-opus', 3, 3400, 11500, 500, 1040]]);
    assert.deepEqual(byBot('beta').map((row: Json) => [row.model, row.turns, row.output]), [['fixture-idle', 1, 50]]);
    // Read again: the same turns replace their entries rather than counting twice.
    assert.deepEqual((await fixture.request('/api/usage/bots?days=30')).body.rows.filter((row: Json) => row.bot === 'alpha').map((row: Json) => row.turns), [3]);
    const ledgerFile = path.join(fixture.root, 'bots', '.botapp', 'usage', 'ledger.json');
    const ledger = await readFile(ledgerFile, 'utf8');
    if (process.platform !== 'win32') assert.equal((await stat(ledgerFile)).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(JSON.parse(ledger)).sort(), ['entries', 'since', 'version']);
    assert.doesNotMatch(ledger, /Generic|Alpha|Beta|prompt|text|\/bots\//, 'counts only, no messages or paths');
    const accounts = await fixture.request('/api/usage/accounts?days=30');
    assert.equal(accounts.status, 200);
    assert.deepEqual(accounts.body.accounts.map((a: Json) => [a.account, a.input + a.cached + a.cacheWrite + a.output, a.unpricedRecords]), [['Claude', 1360000, 0], ['Claude (work)', 328000, 2], ['codex', 6000, 0]]);
    assert.doesNotMatch(JSON.stringify(accounts.body), /sourcePath|projects|sessions|fixture-user|elsewhere/);
    const asked = (await fixture.request('/t3/fixture/interactions')).body.calls.filter((call: Json) => call.tag === 'server.getUsageSummary');
    assert.equal(asked.length, 1);
    assert.match(asked[0].sinceDay, /^\d{4}-\d{2}-\d{2}$/);
  } finally { await fixture.close(); }
});

test('usage dashboard shows CLIProxyAPI hub accounts as read-only rows from the config stream (hub)', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'hub' });
  try {
    const dashboard = await fixture.request('/api/usage/dashboard?lab=all&days=7');
    assert.equal(dashboard.status, 200);
    const hubRows = dashboard.body.providers.filter((p: Json) => String(p.id).startsWith('hub-'));
    assert.equal(hubRows.length, 2, 'each hub account is its own row');
    const codex = hubRows.find((p: Json) => p.name.includes('Codex'))!;
    assert.equal(codex.name, 'CLIProxyAPI · Codex · plus');
    assert.deepEqual(codex.windows.map((w: Json) => w.label), ['Session', 'Weekly']);
    assert.deepEqual([codex.resetCredits, codex.resetCreditReadOnly], [2, true], 'the count shows, the button does not');
    const claude = hubRows.find((p: Json) => p.name.includes('Claude'))!;
    assert.equal(claude.name, 'CLIProxyAPI · Claude · max', 'the claudeAgent driver reads as Claude, not ClaudeAgent');
    assert.equal(claude.unavailable, true, 'a failed probe keeps the no-limits-reported state');
    assert.equal(codex.externalUrl, null, 'no hub usage page is forwarded');
    assert.ok(dashboard.body.providers.some((p: Json) => p.id === 'fixture'), 'native rows stay');
    // The offline hub and every account identifier stay on the server.
    const payload = JSON.stringify(dashboard.body);
    for (const secret of ['acct-sample', 'sample@example.test', 'hub.example.test', 'ECONNREFUSED', 'Offline hub']) assert.ok(!payload.includes(secret), secret);
    assert.equal((await fixture.request('/api/usage/dashboard?lab=openai&days=7')).status, 200);
  } finally { await fixture.close(); }
});

const pngData = async (width: number, height: number) => `data:image/png;base64,${(await createRequire(new URL('../server/package.json', import.meta.url))('sharp')({ create: { width, height, channels: 4, background: '#33aa77' } }).png().toBuffer()).toString('base64')}`;

test('a T3 project in a git repo becomes a Bot in place, keeps git status clean, and turns back without losing anything', { timeout: 60000 }, async () => {
  const fixture = await createFixture({ scenario: 'adopt' });
  try {
    const repo = path.join(fixture.root, ADOPT_REPO);
    const gitEnv = { PATH: process.env.PATH, HOME: path.join(fixture.root, 'home'), GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: path.join(fixture.root, 'home', '.config') };
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: gitEnv });
    // The gateway also rewrites its files in the background, each through a temp file beside it that lives for milliseconds
    // (writeAtomic in fs-safe.mts). Give one a moment to go; one that stays still fails.
    const status = async () => {
      for (let tries = 0; ; tries++) {
        const now = git('status', '--porcelain', '--untracked-files=all');
        if (tries === 20 || !/^(\?\? \S*\.\d+\.[0-9a-f]{12}\.tmp\n)+$/.test(now)) return now;
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const read = (file: string) => readFile(path.join(repo, file), 'utf8');
    const before = { status: await status(), head: git('rev-parse', 'HEAD'), exclude: await read('.git/info/exclude'), claude: await read('CLAUDE.md'), agents: await read('AGENTS.md'), gitignore: await read('.gitignore') };
    assert.equal(before.status, '');

    const listed = await fixture.request('/api/adoptable-projects');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.projects.map((p: Json) => [p.id, p.workspaceRoot, p.git, p.environmentId]), [['project-app', repo, true, 'local']], 'only the plain project, not the Bots');

    const worktree = await fixture.request('/api/bots/adopt', 'POST', { projectId: 'project-app', threadId: 'thread-app-wt', name: 'App Keeper' });
    assert.equal(worktree.status, 400, 'a thread in another worktree would never read the Bot\'s files');
    assert.match(worktree.body.error, /separate worktree/);
    assert.equal(await status(), '', 'a refused adoption leaves nothing behind');
    const adopted = await fixture.request('/api/bots/adopt', 'POST', { projectId: 'project-app', threadId: 'thread-app-1', name: 'App Keeper', shape: 'sphere', color: 'teal' });
    assert.equal(adopted.status, 200, JSON.stringify(adopted.body));
    assert.equal(adopted.body.slug, 'app-keeper');
    assert.equal(adopted.body.adopted, true);
    assert.equal(adopted.body.workspaceRoot, repo);
    assert.equal(adopted.body.projectId, 'project-app');
    assert.equal(adopted.body.mainThreadId, 'thread-app-1', 'the picked thread, history included, is the main conversation');
    assert.equal(adopted.body.environmentId, 'local');

    // Instructions in the files each provider reads, the repo's own files untouched, git clean.
    const claudeLocal = await read('CLAUDE.local.md');
    assert.match(claudeLocal, /You are \*\*App Keeper\*\*/);
    assert.match(claudeLocal, /`\.bot\/memory\/MEMORY\.md`/);
    const override = await read('AGENTS.override.md');
    assert.match(override, /You are \*\*App Keeper\*\*/);
    assert.match(override, /Run the sample tests before pushing\./, "Codex's override carries the repo's AGENTS.md");
    assert.equal(JSON.parse(await read('.bot/bot.json')).name, 'App Keeper');
    assert.match(await read('.bot/memory/MEMORY.md'), /App Keeper memory/);
    assert.ok(JSON.parse(await read('.mcp.json')).mcpServers.bot.url.endsWith('/mcp/bot'));
    const bridgeConfig = JSON.parse(await read('.bot/mcp.json'));
    assert.equal(bridgeConfig.mcpServers.bot.headers.Authorization, JSON.parse(await read('.mcp.json')).mcpServers.bot.headers.Authorization, "the Antigravity bridge's copy has the Bot's own servers");
    assert.equal(JSON.parse(await read('.claude/settings.local.json')).enableAllProjectMcpServers, true);
    assert.match(await read('.codex/config.toml'), /\[mcp_servers\.bot\]/);
    assert.match(await read('.git/info/exclude'), /# threebot:app-keeper:start[^\n]*\n\/\.bot\/\n\/CLAUDE\.local\.md\n\/AGENTS\.override\.md\n/);
    assert.equal(await read('CLAUDE.md'), before.claude);
    assert.equal(await read('AGENTS.md'), before.agents);
    assert.equal(await read('.gitignore'), before.gitignore);
    assert.equal(await status(), '', 'git status stays clean');
    assert.equal(git('rev-parse', 'HEAD'), before.head);
    const registry = JSON.parse(await readFile(path.join(fixture.root, 'bots', '.botapp', 'adopted.json'), 'utf8'));
    assert.deepEqual(registry.bots.map((b: Json) => [b.slug, b.path, b.environmentId, b.projectId]), [['app-keeper', repo, 'local', 'project-app']]);

    // Discovery, memory and the T3 project, which keeps its own name.
    const bot = (await fixture.request('/api/bots')).body.bots.find((b: Json) => b.slug === 'app-keeper');
    assert.equal(bot.workspaceRoot, repo);
    const memory = await fixture.request('/api/memory?slug=app-keeper');
    assert.equal(memory.body.bot.path, '.bot/memory/MEMORY.md');
    assert.match(memory.body.bot.text, /App Keeper memory/);
    const saved = await fixture.request('/api/memory', 'PUT', { slug: 'app-keeper', scope: 'bot', text: '# App Keeper memory\n\n- The sample app ships on Fridays.\n', expectedRevision: memory.body.bot.revision });
    assert.equal(saved.status, 200);
    const hasMemory = async (file: string) => (await read(file).catch(() => '')).includes('ships on Fridays');
    for (let i = 0; i < 50 && !((await hasMemory('CLAUDE.local.md')) && (await hasMemory('AGENTS.override.md'))); i++) await new Promise((r) => setTimeout(r, 200));
    assert.match(await read('CLAUDE.local.md'), /ships on Fridays/, 'memory reaches the instructions');
    assert.match(await read('AGENTS.override.md'), /ships on Fridays/);
    // Standing instructions: kept in .bot/, copied into both managed blocks right away, repo untouched.
    const instructions = await fixture.request('/api/instructions?slug=app-keeper');
    assert.equal(instructions.status, 200, JSON.stringify(instructions.body));
    assert.equal(instructions.body.path, '.bot/INSTRUCTIONS.md');
    assert.equal(instructions.body.text, '');
    const savedInstructions = await fixture.request('/api/instructions', 'PUT', { slug: 'app-keeper', text: '## What this Bot does\n- Keep the sample app green.\n', expectedRevision: instructions.body.revision });
    assert.equal(savedInstructions.status, 200, JSON.stringify(savedInstructions.body));
    assert.equal(await read('.bot/INSTRUCTIONS.md'), '## What this Bot does\n- Keep the sample app green.\n');
    for (const file of ['CLAUDE.local.md', 'AGENTS.override.md']) {
      assert.match(await read(file), /## Standing instructions[\s\S]*Keep the sample app green\.\n[\s\S]*<!-- bot:managed:end -->/, file);
    }
    assert.equal((await fixture.request('/api/instructions', 'PUT', { slug: 'app-keeper', text: 'stale', expectedRevision: instructions.body.revision })).status, 409);
    assert.equal(await read('AGENTS.md'), before.agents);
    assert.equal(await status(), '', 'git status stays clean');
    const t3projects = (await fixture.request('/t3/api/projects')).body.projects;
    assert.equal(t3projects.find((p: Json) => p.id === 'project-app').title, 'Sample App');
    assert.equal(await status(), '');
    assert.deepEqual((await fixture.request('/api/adoptable-projects')).body.projects, []);
    assert.equal((await fixture.request('/api/bots/adopt', 'POST', { projectId: 'project-app', name: 'Again' })).status, 409);
    assert.equal((await fixture.request('/api/bots/app-keeper', 'DELETE')).status, 409, 'deleting never trashes the project');

    // Turn back into a plain project.
    const released = await fixture.request('/api/bots/app-keeper/release', 'POST', {});
    assert.equal(released.status, 200, JSON.stringify(released.body));
    assert.ok(!released.body.bots.some((b: Json) => b.slug === 'app-keeper'));
    for (const gone of ['.bot', 'CLAUDE.local.md', 'AGENTS.override.md', '.mcp.json', '.claude', '.codex', '.pi']) assert.equal(existsSync(path.join(repo, gone)), false, gone);
    assert.equal(await read('.git/info/exclude'), before.exclude);
    assert.equal(await status(), '');
    assert.equal(git('rev-parse', 'HEAD'), before.head);
    assert.equal(await read('CLAUDE.md'), before.claude);
    assert.equal(await read('AGENTS.md'), before.agents);
    const archive = released.body.archive;
    assert.ok(archive.startsWith(path.join(fixture.root, 'bots', '.botapp', 'adopted-archive', 'app-keeper-')));
    assert.match(await readFile(path.join(archive, 'memory', 'MEMORY.md'), 'utf8'), /ships on Fridays/);
    assert.ok(existsSync(path.join(archive, 'library')));
    assert.equal(existsSync(path.join(archive, 'mcp.json')), false, "the archive keeps no bearer");
    assert.deepEqual(JSON.parse(await readFile(path.join(fixture.root, 'bots', '.botapp', 'adopted.json'), 'utf8')).bots, []);
    const projectsAfter = (await fixture.request('/t3/api/projects')).body.projects;
    assert.equal(projectsAfter.find((p: Json) => p.id === 'project-app').title, 'Sample App', 'the T3 project stays');
    assert.ok(!(await readFile(path.join(fixture.root, 'codex', 'config.toml'), 'utf8').catch(() => '')).includes(repo), 'Codex trust adoption added is taken back');

    // Again, with a new main conversation instead of an existing thread, and a Petdex avatar: a bad sheet refuses the adoption, a good one is stored in the project's own Bot folder.
    const still = await pngData(256, 256);
    for (const body of [{ avatarImage: still, avatarPetdex: await pngData(768, 96) }, { avatarPetdex: await pngData(768, 672) }]) {
      assert.equal((await fixture.request('/api/bots/adopt', 'POST', { projectId: 'project-app', threadId: null, name: 'App Keeper', ...body })).status, 400);
      assert.equal(await status(), '', 'a refused pet leaves nothing behind');
    }
    const fresh = await fixture.request('/api/bots/adopt', 'POST', { projectId: 'project-app', threadId: null, name: 'App Keeper', shape: 'sphere', color: 'teal', avatarImage: still, avatarPetdex: await pngData(768, 672) });
    assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    for (const key of ['avatarImage', 'avatarPetdex']) assert.match(fresh.body[key], new RegExp(`^/api/bots/${fresh.body.slug}/avatar/[a-f0-9]{64}\\.png$`));
    const petSheet = await fetch(fixture.url + fresh.body.avatarPetdex);
    assert.equal(petSheet.status, 200); assert.equal(petSheet.headers.get('content-type'), 'image/png');
    assert.equal((await fixture.request('/api/bots')).body.bots.find((b: Json) => b.slug === fresh.body.slug).avatarPetdex, fresh.body.avatarPetdex, 'and it is still there after a reload');
    assert.ok(fresh.body.mainThreadId && !['thread-app-1', 'thread-app-2'].includes(fresh.body.mainThreadId), 'a new main thread');
    assert.equal(await status(), '');
    assert.equal((await fixture.request(`/api/bots/${fresh.body.slug}/release`, 'POST', {})).status, 200);
    assert.equal(await status(), '');
    assert.equal(await read('.git/info/exclude'), before.exclude);
  } finally { await fixture.close(); }
});

test('linked machines: discovered from T3, remote threads read and messaged in the app, one offline alert per outage, pairing for a direct route', { timeout: 60000 }, async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'bot-peer-'));
  const peer = await startFakeT3(scratch, 0, { environmentId: 'fixture-peer' });
  const links: FixtureLink[] = [{
    environmentId: 'fixture-peer', label: 'Fixture laptop', urls: [`http://127.0.0.1:${peer.port}`], status: 'reachable',
    threads: [{ threadId: 'remote-1', title: 'Remote sample work', status: 'running', messages: [
      { type: 'user_message', text: 'Fix the generic sample' }, { type: 'assistant_message', text: 'Working on the **generic sample**.' }] },
    { threadId: 'remote-long', title: 'Long sample work', status: 'idle', messages: Array.from({ length: 8 }, (_, i) => ({ type: i % 2 ? 'assistant_message' as const : 'user_message' as const, text: `Step ${i + 1}` })) }],
    tasks: [{ parentThreadId: 'thread-alpha', threadId: 'remote-1', title: 'Remote sample work' }],
  }];
  const fixture = await createFixture({ links }); let rpc: T3Client | undefined;
  const until = async (what: string, check: () => Promise<boolean>, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 250)); }
    assert.fail(`timed out waiting for ${what}\n${fixture.logs}`);
  };
  const alphaMessages = async () => (await bounded(rpc!.call('orchestration.getThreadProjection', { threadId: 'thread-alpha' }))).turnItems.filter((item: Json) => item.type === 'user_message' && item.text.startsWith('From Threebot:')).map((item: Json) => item.text);
  try {
    rpc = new T3Client({ baseUrl: `http://127.0.0.1:${fixture.t3Port}`, token: 'fixture-only' }); await bounded(rpc.connect());
    // Discovery through the local T3, no routes file: this machine first, the linked one with its versions.
    const { machines, linksSupported } = (await fixture.request('/api/machines?fresh=1')).body;
    assert.equal(linksSupported, true);
    assert.deepEqual(machines.map((m: Json) => [m.environmentId, m.local, m.status, m.route]), [['fixture-only', true, 'online', 'local'], ['fixture-peer', false, 'online', 'linked']]);
    assert.equal(machines[1].t3Version, 'fixture');
    assert.equal(machines[1].laptop, true);
    // Remote threads open inside the app, and read and send through T3's forwarded tools.
    const link = await fetch(fixture.url + '/api/thread-link?environmentId=fixture-peer&threadId=remote-1', { redirect: 'manual' });
    assert.equal(link.headers.get('location'), '/?environment=fixture-peer&thread=remote-1');
    const read = (await fixture.request('/api/machines/fixture-peer/threads/remote-1')).body.read;
    assert.equal(read.thread.title, 'Remote sample work');
    assert.deepEqual(read.items.map((item: Json) => item.text), ['Fix the generic sample', 'Working on the **generic sample**.']);
    // A thread opens at its newest messages: newer T3 reads backward within its size budget; older ones (lenient or strict) read forward.
    const longRead = async () => (await fixture.request('/api/machines/fixture-peer/threads/remote-long')).body.read.items.map((item: Json) => item.text);
    const allSteps = Array.from({ length: 8 }, (_, i) => `Step ${i + 1}`);
    assert.deepEqual(await longRead(), allSteps);
    links[0].readBudget = 3;
    assert.deepEqual(await longRead(), ['Step 6', 'Step 7', 'Step 8']);
    assert.deepEqual((await fixture.request('/api/machines/fixture-peer/threads/remote-long?after=5')).body.read.items.map((item: Json) => item.text), ['Step 7', 'Step 8']);
    delete links[0].readBudget; links[0].strictArgs = true;
    assert.deepEqual(await longRead(), allSteps);
    delete links[0].strictArgs;
    assert.equal((await fixture.request('/api/machines/fixture-peer/threads/remote-1/messages', 'POST', { text: 'A generic follow-up' })).status, 200);
    assert.equal(links[0].threads[0].messages.at(-1)!.text, 'A generic follow-up');
    assert.equal((await fixture.request('/api/machines/elsewhere/threads/remote-1')).status, 404);
    // The machine goes quiet with the Bot's task running there: one message to Alpha, then one when it's back.
    links[0].status = 'unreachable';
    await until('the offline alert', async () => (await alphaMessages()).length === 1);
    const [alert] = await alphaMessages();
    assert.match(alert, /^From Threebot: Fixture laptop went to sleep with this thread running:\n- \[Remote sample work\]\(t3-thread:\/\/v2\/fixture-peer\/remote-1\)/);
    const away = await fixture.request('/api/machines/fixture-peer/threads/remote-1');
    assert.equal(away.status, 503); assert.match(away.body.error, /Fixture laptop isn't reachable right now \(it's asleep\)/);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal((await alphaMessages()).length, 1, 'no repeat while it stays away');
    links[0].status = 'reachable';
    await until('the back-online message', async () => (await alphaMessages()).length === 2);
    assert.match((await alphaMessages())[1], /^From Threebot: Fixture laptop is back online/);
    // Pairing swaps a code for a direct route: live T3 traffic and files then go straight to that machine.
    assert.equal((await fixture.request('/api/machines/fixture-peer/pair', 'POST', { code: 'WRONG' })).status, 502);
    assert.equal((await fixture.request('/api/machines/fixture-peer/pair', 'POST', { code: FIXTURE_PAIRING_CODE })).status, 200);
    assert.equal((await fixture.request('/api/machines?fresh=1')).body.machines[1].route, 'direct');
    assert.equal((await (await fetch(fixture.url + '/t3/environments/fixture-peer/.well-known/t3/environment')).json()).environmentId, 'fixture-peer');
    const asset = await fetch(fixture.url + '/t3/environments/fixture-peer/fixture/attachments/sample-image');
    assert.equal(asset.headers.get('content-type'), 'image/svg+xml');
    // Where coding work runs reaches every Bot's instructions.
    assert.equal((await fixture.request('/api/settings', 'PUT', { codingWork: { preferred: { environmentId: 'fixture-peer', label: 'Fixture laptop' }, fallback: { environmentId: 'local', label: 'This machine' } } })).status, 200);
    const agents = await readFile(path.join(fixture.root, 'bots/alpha/AGENTS.md'), 'utf8');
    assert.match(agents, /## Where coding work runs\n- Coding work .* runs on \*\*Fixture laptop\*\* \(environmentId `fixture-peer`\)/);
    assert.equal((await fixture.request('/api/settings', 'PUT', { codingWork: { preferred: { environmentId: '../x' } } })).status, 400);
  } finally { rpc?.close(); await fixture.close(); await peer.close(); await rm(scratch, { recursive: true, force: true }); }
});

test('release-notes scenario: the real gateway passes on the offered and the running release notes, and the update notice', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'release-notes' });
  try {
    const { status, body } = await fixture.request('/api/system');
    assert.equal(status, 200);
    const { next } = fixtureReleases(body.version);
    assert.equal(body.updateAvailable, true);
    assert.equal(body.latest.version, next);
    assert.match(body.latest.notes, new RegExp(`^\\*\\*v${next.replace(/\./g, '\\.')}\\*\\* · 9 changes from 4 contributors`));
    assert.match(body.latest.notes, /<summary>Full changelog<\/summary>/);
    assert.equal(body.current.version, body.version);
    assert.match(body.current.notes, /^## What's Changed\n\* Landing: show the GitHub star count by @RokaSwK/);
    assert.deepEqual([body.notice.kind, body.notice.version], ['updated', body.version]);
  } finally { await fixture.close(); }
});

test('a helper Bot written by another Bot gets its standing instructions before its first session', { timeout: 30000 }, async () => {
  const fixture = await createFixture();
  try {
    const dir = path.join(fixture.root, 'bots', 'helper');
    await mkdir(path.join(dir, '.bot'), { recursive: true });
    await writeFile(path.join(dir, '.bot', 'bot.json'), JSON.stringify({ name: 'Helper', label: 'Docs', shape: 'sphere', color: 'teal', createdBy: 'Alpha',
      instructions: '## What this Bot does\n- Keep the docs true.\n', brief: 'Read the docs folder.' }));
    let agents = '';
    for (let i = 0; i < 75 && !agents.includes('Keep the docs true'); i++) {
      await new Promise((r) => setTimeout(r, 200));
      agents = await readFile(path.join(dir, 'AGENTS.md'), 'utf8').catch(() => '');
    }
    // Standing instructions go above the managed block, so a harness that cuts a long file keeps them.
    assert.match(agents, /^## What this Bot does\n- Keep the docs true\.\n\n<!-- bot:managed:start -->\n/);
    let meta: Json = {};
    for (let i = 0; i < 50; i++) {
      meta = JSON.parse(await readFile(path.join(dir, '.bot', 'bot.json'), 'utf8'));
      if (meta.instructions == null) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(meta.instructions ?? null, null, 'the seed is cleared once written');
    assert.doesNotMatch(agents, /Read the docs folder/, 'the brief is a first message, not a standing instruction');
  } finally { await fixture.close(); }
});

test('a room launches one idle thread per member in its own project, with the Bot\'s own runtime mode', { timeout: 60000 }, async () => {
  const fixture = await createFixture({ scenario: 'rooms' });
  let rpc: T3Client | undefined;
  try {
    const created = await fixture.request('/api/rooms', 'POST', { name: 'Design review', members: ['alpha', 'beta'], settings: { runtimeMode: 'full-access' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const room = created.body.room;
    assert.deepEqual(room.members.map((member: Json) => [member.slug, member.status, typeof member.threadId]), [['alpha', 'ready', 'string'], ['beta', 'ready', 'string']]);
    assert.ok(room.members.every((member: Json) => member.runtimeMode !== 'full-access'), 'a room never raises a Bot\'s runtime mode');
    const listed = await fixture.request('/api/rooms');
    assert.deepEqual(listed.body.rooms.map((entry: Json) => entry.name), ['Design review']);
    const sent = await fixture.request(`/api/rooms/${room.id}/messages`, 'POST', { text: '@Beta what do you think?' });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    let turn: Json = null;
    for (let i = 0; i < 100 && turn?.status !== 'done'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      turn = (await fixture.request(`/api/rooms/${room.id}`)).body.room.turns[0];
    }
    assert.equal(turn.status, 'done', 'the addressed Bot answered');
    assert.deepEqual(turn.runs.map((run: Json) => [run.slug, run.status]), [['beta', 'replied']], 'only the Bot that was named answers');
    // Start over keeps the threads and the next message to each member opens a fresh session.
    rpc = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
    await bounded(rpc.connect());
    const reset = await fixture.request(`/api/rooms/${room.id}/reset`, 'POST', {});
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.deepEqual(reset.body.room.turns, []);
    assert.deepEqual(reset.body.room.members.map((member: Json) => member.threadId), room.members.map((member: Json) => member.threadId), 'the threads stay');
    const upload = await bounded(rpc.call('attachments.createUploadUrl', { type: 'file', name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 5 })) as Json;
    const file = { type: 'file', id: upload.attachmentId, name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 5 };
    const filesOnly = await fixture.request(`/api/rooms/${room.id}/messages`, 'POST', { text: '', mentions: ['beta'], attachments: [file] });
    assert.equal(filesOnly.status, 202, JSON.stringify(filesOnly.body));
    let sentItem: Json = null;
    for (let i = 0; i < 100 && !sentItem; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const projection = await bounded(rpc.call('orchestration.getThreadProjection', { threadId: room.members[1].threadId })) as Json;
      sentItem = projection.turnItems.filter((item: Json) => item.type === 'user_message').at(-1);
      if (sentItem?.text?.includes('what do you think')) sentItem = null;
    }
    assert.ok(sentItem, 'the file reached the addressed Bot');
    assert.equal(sentItem.freshContext, true, 'the first message after Start over opens a fresh session');
    assert.deepEqual(sentItem.attachments.map((attachment: Json) => attachment.name), ['notes.txt']);
    assert.match(sentItem.text, /The user sent these files without a message/);
    const removed = await fixture.request(`/api/rooms/${room.id}`, 'DELETE', {});
    assert.equal(removed.status, 200);
    assert.deepEqual((await fixture.request('/api/rooms')).body.rooms, []);
    assert.deepEqual(removed.body.threads, { deleted: 2, failed: [] }, 'deleting a room deletes its member threads');
  } finally { rpc?.close(); await fixture.close(); }
});

test('a room follows a member run that delegated, and the line is the run its child woke', { timeout: 60000 }, async () => {
  const fixture = await createFixture({ scenario: 'rooms' });
  try {
    const created = await fixture.request('/api/rooms', 'POST', { name: 'Delegated review', members: ['alpha', 'beta'], settings: {} });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const room = created.body.room;
    const sent = await fixture.request(`/api/rooms/${room.id}/messages`, 'POST', { text: '@Beta delegate two checks' });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    let turn: Json = null;
    for (let i = 0; i < 150 && turn?.status !== 'done'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      turn = (await fixture.request(`/api/rooms/${room.id}`)).body.room.turns[0];
    }
    assert.equal(turn.status, 'done', `the turn closes after the wake-up run, got ${JSON.stringify(turn)}\n${fixture.logs}`);
    assert.match(turn.runs[0].replyRunId, /fixture-wake-/, 'the line is the run the delegated child woke, not the progress note');
    assert.equal(turn.runs[0].status, 'replied');
  } finally { await fixture.close(); }
});

test('the gateway turns T3 auto-settle off for Bot main threads soon after it starts', { timeout: 30000 }, async () => {
  const fixture = await createFixture();
  let rpc: T3Client | undefined;
  try {
    rpc = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
    await bounded(rpc.connect());
    const bots = (await fixture.request('/api/bots')).body.bots as Json[];
    const ids = bots.map((bot) => bot.mainThreadId).filter(Boolean) as string[];
    assert.ok(ids.length >= 3);
    const kept = async () => (await Promise.all(ids.map(async (threadId) => (await bounded(rpc!.call('orchestration.getThreadProjection', { threadId }))).thread.autoSettleDisabledAt))).every(Boolean);
    let done = false;
    for (let i = 0; i < 100 && !done; i += 1) { await new Promise((resolve) => setTimeout(resolve, 200)); done = await kept(); }
    assert.ok(done, 'every Bot main thread has auto-settle off');
  } finally { rpc?.close(); await fixture.close(); }
});

test('with Beta → Settle Bot threads on, the gateway settles quiet Bot threads in T3 and leaves the user\'s own alone', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'adopt' });
  let rpc: T3Client | undefined;
  try {
    rpc = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
    await bounded(rpc.connect());
    const bots = (await fixture.request('/api/bots')).body.bots as Json[];
    const ids = bots.map((bot) => bot.mainThreadId).filter(Boolean) as string[];
    assert.ok(ids.length >= 3);
    const state = async (threadId: string) => (await bounded(rpc!.call('orchestration.getThreadProjection', { threadId }))).thread.settledOverride;
    await new Promise((resolve) => setTimeout(resolve, 6000));
    assert.deepEqual(await Promise.all(ids.map(state)), ids.map(() => null), 'off by default: nothing is settled');
    const saved = await fixture.request('/api/settings', 'PUT', { beta: { projects: false, settleBotThreads: true } });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.beta.settleBotThreads, true);
    let done = false;
    for (let i = 0; i < 50 && !done; i += 1) { await new Promise((resolve) => setTimeout(resolve, 200)); done = (await Promise.all(ids.map(state))).every((s) => s === 'settled'); }
    assert.ok(done, `every Bot main thread is settled: ${JSON.stringify(await Promise.all(ids.map(state)))}\n${fixture.logs.slice(-3000)}`);
    assert.equal(await state('thread-app-1'), null, "a thread in the user's own project stays active");
  } finally { rpc?.close(); await fixture.close(); }
});

test('global provider configuration is left alone by default', async () => {
  const fixture = await createFixture();
  try {
    assert.equal(existsSync(path.join(fixture.root, 'codex', 'AGENTS.md')), false);
    assert.equal(existsSync(path.join(fixture.root, 'home', '.claude', 'CLAUDE.md')), false);
  } finally { await fixture.close(); }
});

test('chats can give permissions: the gateway keeps the block in each provider\'s global instructions in step with the switch', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ allowGlobalConfig: true });
  const codex = path.join(fixture.root, 'codex', 'AGENTS.md');
  const claude = path.join(fixture.root, 'home', '.claude', 'CLAUDE.md');
  try {
    // With global writes enabled, the default block is written at startup where the fixture's T3 providers read them (CODEX_HOME, HOME/.claude).
    assert.equal((await fixture.request('/api/settings')).body.chatPermissions, true);
    for (const file of [codex, claude]) assert.match(await readFile(file, 'utf8'), /threebot:chat-permissions start[\s\S]*carry the user's permission[\s\S]*threebot:chat-permissions end/);
    assert.equal((await fixture.request('/api/settings', 'PUT', { chatPermissions: 'yes' })).status, 400);
    // Off removes the block; a file holding only the block goes away, the user's own text stays.
    await writeFile(claude, `# Mine\n\n${await readFile(claude, 'utf8')}`);
    assert.equal((await fixture.request('/api/settings', 'PUT', { chatPermissions: false })).body.chatPermissions, false);
    assert.equal(existsSync(codex), false);
    assert.equal(await readFile(claude, 'utf8'), '# Mine\n');
    // Stays off across a restart, and on again puts it back once.
    await fixture.restart();
    assert.equal(existsSync(codex), false);
    await fixture.request('/api/settings', 'PUT', { chatPermissions: true });
    assert.equal((await readFile(claude, 'utf8')).split('threebot:chat-permissions end').length, 2);
  } finally { await fixture.close(); }
});

test('mcp: the gateway manages T3 MCP servers, keeps secrets write-only and reads a linked machine', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'mcp' });
  const inspect = async () => (await fetch(`http://127.0.0.1:${fixture.t3Port}/fixture/interactions`)).json();
  const NEW_SECRET = 'fixture-mcp-new-secret';
  const responses: string[] = [];
  const call = async (route: string, method = 'GET', body?: unknown) => { const result = await fixture.request(route, method, body); responses.push(JSON.stringify(result.body)); return result; };
  try {
    const listed = (await call('/api/mcp')).body;
    assert.equal(listed.supported, true);
    assert.deepEqual(listed.servers.docs, { enabled: true, url: 'https://docs.example.invalid/mcp', headers: { Authorization: { stored: true } } });
    assert.deepEqual(listed.servers.tracker.env, { TRACKER_TOKEN: { stored: true }, TRACKER_REGION: 'eu' });
    assert.deepEqual(listed.projects['project-beta'], { docs: { enabled: false }, tracker: { enabled: false } });
    // T3's gateway list: its icons come through, each one an image data URL.
    assert.deepEqual(listed.icons, { docs: MCP_ICON_PNG, calendar: MCP_ICON_SVG });
    assert.deepEqual(listed.gateway.servers.find((server: Json) => server.name === 'docs'), { name: 'docs', signIn: 'signed-in', icon: MCP_ICON_PNG });
    assert.deepEqual(listed.gateway.servers.find((server: Json) => server.name === 'tracker'), { name: 'tracker', signIn: 'no-sign-in', unavailable: 'runs-locally' });
    assert.deepEqual((await call('/api/mcp/icons')).body, { icons: { docs: MCP_ICON_PNG, calendar: MCP_ICON_SVG } });
    assert.deepEqual((await call('/api/mcp/gateway/start', 'POST', { name: 'calendar' })).body, { authorizationUrl: MCP_SIGN_IN_URL, signedInAt: null });
    // Add an HTTP server with a new key: T3 stores it apart, the gateway only says it's stored.
    const added = await call('/api/mcp/servers/work', 'PUT', { url: 'https://work.example.invalid/mcp', headers: { Authorization: { secret: `Bearer ${NEW_SECRET}` } } });
    assert.equal(added.status, 200);
    assert.deepEqual(added.body.servers.work.headers, { Authorization: { stored: true } });
    assert.equal((await inspect()).secrets['work/Authorization'], `Bearer ${NEW_SECRET}`);
    // Edit without retyping the key keeps it; switching off saves as a setting.
    assert.equal((await call('/api/mcp/servers/work', 'PUT', { url: 'https://work.example.invalid/v2', enabled: false, headers: { Authorization: { stored: true } } })).status, 200);
    assert.equal((await inspect()).secrets['work/Authorization'], `Bearer ${NEW_SECRET}`);
    assert.equal((await inspect()).settings.mcpServers.work.enabled, false);
    // A stdio server with an env key, then removed.
    assert.deepEqual((await call('/api/mcp/servers/notes', 'PUT', { command: 'sample-notes-mcp', args: ['--quiet'], env: { NOTES_KEY: { secret: NEW_SECRET } } })).body.servers.notes, { enabled: true, command: 'sample-notes-mcp', args: ['--quiet'], env: { NOTES_KEY: { stored: true } } });
    assert.equal('notes' in (await call('/api/mcp/servers/notes', 'DELETE')).body.servers, false);
    // Refusals: a bad name, "keep" for a key that was never stored.
    assert.equal((await call('/api/mcp/servers/Bad%20Name', 'PUT', { command: 'x' })).status, 404);
    const missing = await call('/api/mcp/servers/docs', 'PUT', { url: 'https://docs.example.invalid/mcp', headers: { Other: { stored: true } } });
    assert.equal(missing.status, 400); assert.match(missing.body.error, /No secret is stored for Other/);
    // The gateway writes Alpha's own `bot` tools into its T3 project in the background (read, then replace the whole
    // entry). Let that land first, or it can put back Alpha's servers as they were before the edits below.
    for (let tries = 0; !(await inspect()).settings.projectSettingsOverrides?.['project-alpha']?.mcpServers?.bot; tries++) {
      assert.ok(tries < 200, "the gateway never wrote Alpha's bot tools");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    // Per Bot: switch a global server off for Alpha, give Alpha its own, then inherit again.
    assert.deepEqual((await call('/api/mcp/projects/project-alpha/servers/calendar', 'PUT', { enabled: false })).body.servers, { calendar: { enabled: false } });
    assert.equal((await call('/api/mcp/projects/project-alpha/servers/own', 'PUT', { command: 'own-mcp', env: { OWN_TOKEN: { secret: NEW_SECRET } } })).status, 200);
    assert.equal((await inspect()).secrets['project-alpha:own/OWN_TOKEN'], NEW_SECRET);
    const effective = (await call('/api/mcp/projects/project-alpha/effective')).body.servers;
    assert.deepEqual(effective.find((server: Json) => server.name === 'calendar'), { name: 'calendar', summary: 'https://calendar.example.invalid/mcp', definedBy: 'settings', settingsEnabled: false, enabled: false });
    assert.equal(effective.find((server: Json) => server.name === 'own').definedBy, 'project');
    assert.deepEqual(Object.keys((await call('/api/mcp/projects/project-alpha/servers/calendar', 'DELETE')).body.servers), ['own']);
    // A linked machine's servers, read-only, secrets as stored; an unknown one fails.
    const linked = (await call('/api/mcp/machines/fixture-laptop')).body;
    assert.equal(linked.supported, true);
    assert.deepEqual(linked.servers['work-docs'].headers, { Authorization: { stored: true }, 'X-Team': 'sample' });
    assert.equal((await call('/api/mcp/machines/elsewhere')).status, 502);
    // Sign-in through T3's flow: the URL comes back, the callback goes to T3 and nowhere else.
    assert.deepEqual((await call('/api/mcp/sign-in/start', 'POST', { threadId: 'thread-alpha', providerThreadId: 'provider-alpha', server: 'calendar' })).body, { authorizationUrl: MCP_SIGN_IN_URL, signedInAt: null });
    const done = await call('/api/mcp/sign-in/complete', 'POST', { threadId: 'thread-alpha', providerThreadId: 'provider-alpha', server: 'calendar', callbackUrl: 'http://localhost:4567/callback?code=fixture-code&state=s' });
    assert.equal(done.status, 200); assert.equal(done.body.signedInAt, '2026-01-01T12:05:00.000Z');
    const bad = await call('/api/mcp/sign-in/complete', 'POST', { threadId: 'thread-alpha', providerThreadId: 'provider-alpha', server: 'calendar', callbackUrl: 'http://localhost:4567/callback?error=denied' });
    assert.equal(bad.status, 422); assert.match(bad.body.error, /sign-in to calendar was declined/);
    const ended = await call('/api/mcp/sign-in/start', 'POST', { threadId: 'thread-alpha', providerThreadId: 'ended%3Athread', server: 'calendar' });
    assert.equal(ended.status, 409); assert.match(ended.body.error, /Send a message, then sign in again/);
    assert.deepEqual((await inspect()).signIns.map((entry: Json) => entry.step), ['gateway-start', 'start', 'complete']);
    assert.equal((await inspect()).signIns[0].server, 'calendar', 'the gateway names the server as T3 asks');
    const target = { threadId: 'thread-alpha', providerThreadId: 'provider-alpha', server: 'calendar' };
    assert.deepEqual((await call('/api/mcp/sign-in/check', 'POST', target)).body, { signedIn: false, signedInAt: null });
    await new Promise((resolve) => setTimeout(resolve, 2200));
    assert.equal((await call('/api/mcp/sign-in/check', 'POST', target)).body.signedIn, true, 'a sign-in the agent finished by itself is noticed');
    // No answer and no gateway log line ever carried a secret or the sign-in code.
    for (const secret of [NEW_SECRET, MCP_DUMMY_SECRET, 'fixture-code']) {
      assert.equal(responses.some((body) => body.includes(secret)), false, `a response leaked ${secret}`);
      assert.equal(fixture.logs.includes(secret), false, `the gateway logged ${secret}`);
    }
  } finally { await fixture.close(); }
});

test('skills: an inherited skill switch lands in the Bot\'s own T3 project and leaves Beta, T3-wide skills and MCP alone', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'mcp' });
  const inspect = async () => (await fetch(`http://127.0.0.1:${fixture.t3Port}/fixture/interactions`)).json();
  try {
    // A disposable skill in the fixture's own home (the gateway's HOME), loaded only by Claude.
    const dir = path.join(fixture.root, 'home', '.claude', 'skills', 'fixture-review');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), '---\nname: fixture-review\ndescription: Disposable sample.\n---\n\nBody.\n');
    const read = (await fixture.request('/api/bots/alpha/skills')).body;
    assert.deepEqual(read.effective.inherited, { available: true });
    const row = read.effective.skills.find((entry: Json) => entry.slug === 'fixture-review');
    assert.deepEqual(row.t3, { name: 'fixture-review', state: 'inherit', environmentOff: false, off: false, editable: true, copies: 1 });
    // Sent while the gateway may still be writing Alpha's own MCP tools into the same project entry.
    const changed = await fixture.request('/api/bots/alpha/skills/inherited', 'POST', { name: 'fixture-review', state: 'disable' });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.effective.skills.find((entry: Json) => entry.slug === 'fixture-review').t3.off, true);
    for (let tries = 0; !(await inspect()).settings.projectSettingsOverrides?.['project-alpha']?.mcpServers?.bot; tries++) {
      assert.ok(tries < 200, "the gateway never wrote Alpha's bot tools");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const { settings } = await inspect();
    assert.deepEqual(settings.projectSettingsOverrides['project-alpha'].disabledSkills, { 'fixture-review': true }, 'the skill switch survived the MCP write');
    assert.deepEqual(settings.disabledSkills, ['fixture-off-everywhere']);
    assert.deepEqual(settings.projectSettingsOverrides['project-beta'].disabledSkills, { 'fixture-review': false });
    assert.equal((await fixture.request('/api/bots/beta/skills')).body.effective.skills.find((entry: Json) => entry.slug === 'fixture-review').t3.state, 'enable');
    // Back to Inherit drops the key; the Bot's MCP tools stay.
    assert.equal((await fixture.request('/api/bots/alpha/skills/inherited', 'POST', { name: 'fixture-review', state: 'inherit' })).status, 200);
    const after = (await inspect()).settings.projectSettingsOverrides['project-alpha'];
    assert.equal('disabledSkills' in after, false);
    assert.ok(after.mcpServers.bot);
  } finally { await fixture.close(); }
});

test('skills: an older T3 without skill settings keeps inherited skills read only', { timeout: 30000 }, async () => {
  const fixture = await createFixture();
  try {
    const read = (await fixture.request('/api/bots/alpha/skills')).body;
    assert.equal(read.effective.inherited.available, false);
    assert.equal((await fixture.request('/api/bots/alpha/skills/inherited', 'POST', { name: 'fixture-review', state: 'disable' })).status, 409);
  } finally { await fixture.close(); }
});

test('mcp: an older T3 without MCP settings shows nothing to manage', { timeout: 30000 }, async () => {
  const fixture = await createFixture();
  try {
    assert.deepEqual((await fixture.request('/api/mcp')).body, { supported: false, servers: {}, projects: {}, icons: {} });
    assert.equal((await fixture.request('/api/mcp/servers/docs', 'PUT', { url: 'https://docs.example.invalid' })).status, 409);
    assert.deepEqual((await fixture.request('/api/mcp/projects/project-alpha/effective')).body, { servers: null });
  } finally { await fixture.close(); }
});

test('a Petdex avatar survives saving and reloading, and clearing removes it and its still', { timeout: 30000 }, async () => {
  const fixture = await createFixture();
  try {
    const sharp = createRequire(new URL('../server/package.json', import.meta.url))('sharp');
    const bot = (await fixture.request('/api/bots')).body.bots[0].slug;
    const saved = (await fixture.request(`/api/bots/${bot}`, 'PUT', { avatarImage: await pngData(256, 256), avatarPetdex: await pngData(768, 672) })).body;
    for (const key of ['avatarImage', 'avatarPetdex']) assert.match(saved[key], new RegExp(`^/api/bots/${bot}/avatar/[a-f0-9]{64}\\.png$`));
    const reloaded = (await fixture.request('/api/bots')).body.bots.find((b: Json) => b.slug === bot);
    assert.deepEqual([reloaded.avatarImage, reloaded.avatarPetdex], [saved.avatarImage, saved.avatarPetdex]);
    const sheet = await fetch(fixture.url + saved.avatarPetdex);
    assert.equal(sheet.status, 200); assert.equal(sheet.headers.get('content-type'), 'image/png');
    assert.equal((await sharp(Buffer.from(await sheet.arrayBuffer())).metadata()).width, 768);
    assert.equal((await fixture.request(`/api/bots/${bot}`, 'PUT', { avatarPetdex: await pngData(768, 672) })).status, 400, 'a new sheet comes with its still');
    assert.equal((await fixture.request(`/api/bots/${bot}`, 'PUT', { avatarImage: await pngData(256, 256), avatarPetdex: 'boba' })).status, 400, 'a catalog slug is not a saved pet');
    assert.equal((await fixture.request(`/api/bots/${bot}`, 'PUT', { avatarImage: await pngData(256, 256), avatarPetdex: await pngData(768, 96) })).status, 400, 'nor is a sheet of another layout');
    // A new Bot can start with a pet; a bad sheet refuses the whole Bot.
    const before = (await fixture.request('/api/bots')).body.bots.length;
    assert.equal((await fixture.request('/api/bots', 'POST', { name: 'Pet Bot', shape: 'sphere', color: 'teal', avatarPetdex: await pngData(768, 96) })).status, 400);
    assert.equal((await fixture.request('/api/bots')).body.bots.length, before, 'nothing was created');
    assert.equal((await fixture.request('/api/bots', 'POST', { name: 'Pet Bot', shape: 'sphere', color: 'teal', avatarPetdex: await pngData(768, 672) })).status, 400, 'a pet needs its still');
    const created = (await fixture.request('/api/bots', 'POST', { name: 'Pet Bot', shape: 'sphere', color: 'teal', avatarImage: await pngData(256, 256), avatarPetdex: await pngData(768, 672) })).body;
    assert.match(created.avatarPetdex, /^\/api\/bots\/pet-bot\/avatar\/[a-f0-9]{64}\.png$/);
    const replaced = (await fixture.request(`/api/bots/${bot}`, 'PUT', { avatarImage: await pngData(128, 128) })).body;
    assert.equal(replaced.avatarPetdex ?? null, null, 'a new still alone drops the old pet');
    await fixture.request(`/api/bots/${bot}`, 'PUT', { avatarImage: null, avatarPetdex: null });
    const cleared = (await fixture.request('/api/bots')).body.bots.find((b: Json) => b.slug === bot);
    assert.deepEqual([cleared.avatarImage, cleared.avatarPetdex], [null, null]);
  } finally { await fixture.close(); }
});

test('topics scenario: Alpha lists its own conversations and nothing else from its project, with the gateway telling routine runs apart', { timeout: 30000 }, async () => {
  const fixture = await createFixture({ scenario: 'topics' });
  const rpc = new T3Client({ baseUrl: fixture.url + '/t3', token: 'fixture-only' });
  try {
    await bounded(rpc.connect());
    const first = (tag: string) => bounded(new Promise<Json>((resolve) => { const handle = rpc.stream(tag, {}, (value) => { handle.cancel(); resolve(value); }); }));
    const { threads } = (await first('orchestration.subscribeShell')).snapshot;
    const { tasks } = await first('scheduledTasks.subscribe');
    const alpha = (await fixture.request('/api/bots')).body.bots.find((bot: Json) => bot.slug === 'alpha');
    const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
    const { build } = await import(pathToFileURL(requireWeb.resolve('vite')).href);
    const bundle = await build({ configFile: false, logLevel: 'silent', build: { ssr: fileURLToPath(new URL('../web/src/lib/topics.ts', import.meta.url)), write: false }, ssr: { noExternal: true } });
    const { botTopics } = await import(`data:text/javascript;base64,${Buffer.from(bundle.output.find((output: Json) => output.type === 'chunk' && output.isEntry).code).toString('base64')}`);
    const shells = Object.fromEntries(threads.map((thread: Json) => [thread.id, thread]));
    const list = (origins: Record<string, boolean | null>) => botTopics(alpha, { threads: shells, tasks, rooms: {}, origins });
    const { unchecked } = list({});
    assert.deepEqual(unchecked.toSorted(), ['not-routine-replied', 'topic-brief'], 'named like the routine and written by the user: the gateway decides');
    const previews = (await (await fetch(fixture.url + '/api/thread-previews', { method: 'POST', headers: { 'content-type': 'application/json', origin: fixture.url },
      body: JSON.stringify({ stamps: Object.fromEntries(unchecked.map((id: string) => [id, 'a'])) }) })).json()).previews;
    assert.ok(previews['not-routine-replied'].routineOrigin, 'a routine started it, though the user replied');
    assert.equal(previews['topic-brief'].routineOrigin, undefined, 'the user started it');
    const { topics } = list(Object.fromEntries(unchecked.map((id: string) => [id, !!previews[id]?.routineOrigin])));
    assert.deepEqual(topics.map((topic: Json) => topic.thread.title), [...TOPIC_TITLES.open, ...TOPIC_TITLES.closed]);
    assert.deepEqual(topics.filter((topic: Json) => topic.closed).map((topic: Json) => topic.thread.title), TOPIC_TITLES.closed);
    const beta = (await fixture.request('/api/bots')).body.bots.find((bot: Json) => bot.slug === 'beta');
    assert.deepEqual(botTopics(beta, { threads: shells, tasks, rooms: {}, origins: {} }).topics, [], 'Beta has none');
  } finally { rpc.close(); await fixture.close(); }
});

});
