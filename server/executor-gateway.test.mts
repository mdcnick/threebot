import assert from 'node:assert/strict';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { startFakeT3 } from '../scripts/fixture-t3.mts';
import { readAdopted, registerAdopted } from './adopted-bots.mts';
import { tokenForBot } from './bot-token.mts';

const TOKEN = 'fake-gateway-executor-token';
const PASSWORD = 'fake-gateway-password';
const json = (res: http.ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

async function fakeExecutor(t: TestContext) {
  const state: { requests: { path: string; method: string; body: string; authorization?: string }[]; linked: boolean; status: string; unauthorized: boolean } = { requests: [], linked: false, status: 'pending', unauthorized: false };
  const account = { id: 'acct_fixture', label: 'Generic account', credentialsFingerprint: 'never-return-this' };
  const app = { id: 'app_fixture', slug: 'sample', name: 'Sample', requirements: { accounts: { service: { scope: 'user', definition: { name: 'Sample service' }, cardinality: 'many' } } } };
  let origin: string;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    state.requests.push({ path: req.url!, method: req.method!, body: Buffer.concat(chunks).toString(), authorization: req.headers.authorization });
    if (state.unauthorized) return json(res, 401, { error: TOKEN });
    const route = req.url!.replace('/api/organizations/workspace', '');
    if (route === '/apps') return json(res, 200, [app]);
    if (route === '/apps/app_fixture') return json(res, 200, app);
    if (route.startsWith('/catalog?')) return json(res, 200, [{ id: 'cat_fixture', name: 'Sample', description: 'Generic', package: 'sample', auth: [] }]);
    if (route === '/apps/install' && req.method === 'POST') return json(res, 200, app);
    if (route === '/apps/app_fixture/accounts/user') return json(res, 200, state.linked ? [{ requirement: 'service', account, signIn: { state: 'saved', reconnectAt: null } }] : []);
    if (route === '/apps/app_fixture/accounts/user/service') return json(res, 200, { requirement: 'service', scope: 'user', cardinality: 'many', accounts: [{ account, linked: state.linked }] });
    if (route === '/apps/app_fixture/accounts/user/service/acct_fixture' && ['PUT', 'DELETE'].includes(req.method!)) { state.linked = req.method === 'PUT'; return json(res, 200, { requirement: 'service', account }); }
    if (route === '/apps/app_fixture/accounts/user/service/connections' || route === '/connections/con_fixture') return json(res, 200, { id: 'con_fixture', target: { app: app.id, requirement: 'service', name: 'Sample service' }, state: { status: state.status, ...(state.status === 'completed' ? { account } : {}) }, url: `${origin}/org/workspace/connections/con_fixture`, expiresAt: '2026-12-01T00:00:00Z', checkable: true });
    json(res, 404, { error: 'Unknown fixture route' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return { origin, state };
}

async function gateway(
  t: TestContext,
  executorEnv: Record<string, string> = {},
  botFields: Record<string, Record<string, unknown>> = {},
  setup?: (ctx: { root: string; botsRoot: string }) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), 'executor-gateway-'));
  const botsRoot = path.join(root, 'bots');
  for (const slug of ['alpha', 'beta']) {
    const dir = path.join(botsRoot, slug); await mkdir(path.join(dir, '.bot'), { recursive: true }); await mkdir(path.join(dir, '.codex'), { recursive: true }); await mkdir(path.join(dir, '.pi'), { recursive: true });
    await writeFile(path.join(dir, '.bot/bot.json'), JSON.stringify({ name: slug, mainThreadId: `thread-${slug}`, projectId: `project-${slug}`, primary: slug === 'alpha', createdAt: '2026-01-01T00:00:00Z', ...(botFields[slug] ?? {}) }));
    await writeFile(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { executor: { url: 'https://old-backup.invalid/mcp', headers: { Authorization: 'Bearer stale-backup-token' } }, retained: { command: 'never-executed' } } }));
    await writeFile(path.join(dir, '.pi/mcp.json'), JSON.stringify({ mcpServers: { executor: { type: 'streamable-http', url: 'https://old-backup.invalid/mcp', headers: { Authorization: 'Bearer stale-backup-token' } }, retained: { url: 'https://retained.example/mcp' } } }));
    await writeFile(path.join(dir, '.codex/config.toml'), '[mcp_servers.executor]\nurl="https://old-backup.invalid/mcp"\n');
  }
  if (setup) await setup({ root, botsRoot });
  const fakeT3 = await startFakeT3(root);
  let port = 0;
  let child: ChildProcessByStdio<null, Readable, Readable> | undefined, stdout = '', stderr = '';
  t.after(async () => {
    if (child?.exitCode === null) { const exit = once(child, 'exit'); child.kill(); await exit; }
    await fakeT3.close(); await rm(root, { recursive: true, force: true });
    assert.doesNotMatch(stdout + stderr, /BLOCKED_EXTERNAL_NETWORK/, 'the fixture must never attempt a production request');
  });
  const networkGuard = path.join(root, 'loopback-only.mjs');
  await writeFile(networkGuard, `const original = globalThis.fetch; globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      console.error('BLOCKED_EXTERNAL_NETWORK'); throw new Error('Disposable gateway permits loopback requests only');
    }
    return original(input, init);
  };`);
  // PORT=0: the gateway binds a free port itself and prints it, so no other test can take it between a
  // choice and the bind (a port picked here and released first could be, and the gateway then exited 1).
  child = spawn(process.execPath, ['--import', pathToFileURL(networkGuard).href, fileURLToPath(new URL('./gateway.mts', import.meta.url))], {
    env: { PATH: path.dirname(process.execPath), HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), CODEX_HOME: path.join(root, 'codex'), HOST: '127.0.0.1', PORT: '0', BOTS_ROOT: botsRoot,
      T3_URL: `http://127.0.0.1:${fakeT3.port}`, T3_TOKEN: 'fixture-t3-token', BOT_MCP_TOKEN: 'fixture-bot-token', BOT_PASSWORD: PASSWORD,
      VAULT_FILE: path.join(root, 'vault.enc'), VAULT_KEY_FILE: path.join(root, 'vault-key'), T3_SECRETS_DIR: path.join(root, 'secrets'), ...executorEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const started = child;
  started.stderr.on('data', (chunk) => { stderr += chunk; });
  port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Disposable gateway failed to start\n${stderr}`)), 15_000);
    started.once('error', (error) => { clearTimeout(timer); reject(error); });
    // 'close', not 'exit': only then has all of its stderr been read, so a failure says why.
    started.once('close', (code) => { clearTimeout(timer); reject(new Error(`Disposable gateway exited ${code}\n${stderr}`)); });
    started.stdout.on('data', (chunk) => {
      stdout += chunk;
      const listening = /bot gateway on http:\/\/[^:]+:(\d+) /.exec(stdout);
      if (listening) { clearTimeout(timer); resolve(Number(listening[1])); }
    });
  });
  const base = `http://127.0.0.1:${port}`;
  let cookie: string | undefined;
  const request = async (route: string, method = 'GET', body?: unknown, authenticated = true) => {
    const response = await fetch(base + route, { method, headers: { 'content-type': 'application/json', ...(authenticated && cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const value = await response.json(); return { status: response.status, body: value };
  };
  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(login.status, 200); cookie = login.headers.get('set-cookie')!.split(';')[0];
  return { root, botsRoot, request, logs: () => stdout + stderr };
}

test('all Executor gateway routes require app authentication before reaching upstream', async (t) => {
  const upstream = await fakeExecutor(t);
  const app = await gateway(t, { EXECUTOR_URL: upstream.origin, EXECUTOR_PUBLIC_URL: upstream.origin, EXECUTOR_ORG: 'workspace', EXECUTOR_TOKEN: TOKEN });
  for (const [route, method, body] of [
    ['/api/executor', 'GET'], ['/api/executor/catalog', 'GET'], ['/api/executor/install', 'POST', { entry: 'cat_fixture', name: 'Sample' }],
    ['/api/executor/apps/app_fixture', 'GET'], ['/api/executor/apps/app_fixture/accounts', 'POST', { requirement: 'service', scope: 'user', account: 'acct_fixture', linked: true }],
    ['/api/executor/apps/app_fixture/connections', 'POST', { requirement: 'service', scope: 'user' }], ['/api/executor/connections/con_fixture', 'GET'], ['/api/executor/resolve-link', 'POST', { url: `${upstream.origin}/org/workspace/apps` }],
  ] as [route: string, method: string, body?: unknown][]) {
    const response = await app.request(route, method, body, false);
    assert.deepEqual(response, { status: 401, body: { error: 'login required' } });
  }
  // The Executor client never requests `/`; local tools can probe any newly opened port.
  assert.deepEqual(upstream.state.requests.filter((row) => row.path !== '/'), []);
  const status = await app.request('/api/executor');
  assert.equal(status.status, 200); assert.equal(status.body.connections[0].status, 'needs-connection');
});

test('real gateway install, connect, status refresh and links keep account management in-app', async (t) => {
  const upstream = await fakeExecutor(t);
  const app = await gateway(t, { EXECUTOR_URL: upstream.origin, EXECUTOR_PUBLIC_URL: upstream.origin, EXECUTOR_ORG: 'workspace', EXECUTOR_TOKEN: TOKEN });
  const installed = await app.request('/api/executor/install', 'POST', { entry: 'cat_fixture', name: 'Sample' });
  assert.equal(installed.status, 200); assert.equal(installed.body.app.id, 'app_fixture'); assert.equal(installed.body.app.status, 'needs-connection');
  const launch = await app.request('/api/executor/apps/app_fixture/connections', 'POST', { requirement: 'service', scope: 'user' });
  assert.equal(launch.status, 200); assert.equal(launch.body.status, 'pending'); assert.equal(launch.body.backend, 'self-hosted');
  const resolved = await app.request('/api/executor/resolve-link', 'POST', { url: launch.body.url });
  assert.equal(resolved.body.kind, 'connection'); assert.equal(resolved.body.connection.id, 'con_fixture');
  const wrongBackend = await app.request('/api/executor/connections/con_fixture?backend=cloud');
  assert.equal(wrongBackend.status, 409); assert.match(wrongBackend.body.error, /another Executor backend/);
  upstream.state.status = 'completed'; upstream.state.linked = true;
  const completed = await app.request('/api/executor/connections/con_fixture?backend=self-hosted');
  assert.equal(completed.body.status, 'completed');
  assert.equal((await app.request('/api/executor/apps/app_fixture')).body.app.status, 'connected');
  const unlinked = await app.request('/api/executor/apps/app_fixture/accounts', 'POST', { requirement: 'service', scope: 'user', account: 'acct_fixture', linked: false });
  assert.equal(unlinked.body.app.status, 'needs-connection');
  const relinked = await app.request('/api/executor/apps/app_fixture/accounts', 'POST', { requirement: 'service', scope: 'user', account: 'acct_fixture', linked: true });
  assert.equal(relinked.body.app.status, 'connected');
  assert.deepEqual(upstream.state.requests.filter((row) => ['PUT', 'DELETE'].includes(row.method)).map(({ method, body }) => ({ method, body })), [{ method: 'DELETE', body: '' }, { method: 'PUT', body: '' }]);
  upstream.state.unauthorized = true;
  const failed = await app.request('/api/executor/catalog');
  assert.equal(failed.status, 502); assert.equal(failed.body.error, 'Executor rejected the server access token');
  assert.doesNotMatch(JSON.stringify([installed, launch, resolved, completed, unlinked, relinked, failed]), /fake-gateway-executor-token|credentialsFingerprint|never-return-this/);
  assert.doesNotMatch(app.logs(), /fake-gateway-executor-token/);
});

for (const hasCredential of [true, false]) test(`every Bot gets the selected Cloud MCP configuration without stale self-hosted credentials (credential ${hasCredential ? 'present' : 'missing'})`, async (t) => {
  const app = await gateway(t, { EXECUTOR_BACKEND: 'cloud', EXECUTOR_CLOUD_ORG: 'workspace', ...(hasCredential ? { EXECUTOR_CLOUD_TOKEN: TOKEN } : {}),
    EXECUTOR_URL: 'http://127.0.0.1:1', EXECUTOR_PUBLIC_URL: 'https://backup.example', EXECUTOR_ORG: 'backup', EXECUTOR_TOKEN: 'fake-backup-token', EXECUTOR_SKIPPED_APPS: 'gmail' });
  const config = await app.request('/api/config'); assert.equal(config.status, 200);
  assert.equal(config.body.executorUrl, hasCredential ? 'https://app.executor.sh' : null);
  assert.doesNotMatch(JSON.stringify(config.body), /fake-gateway|fake-backup|TOKEN|credential/);
  const read = async (slug: string) => {
    const directory = path.join(app.botsRoot, slug);
    return {
      json: JSON.parse(await readFile(path.join(directory, '.mcp.json'), 'utf8')),
      pi: JSON.parse(await readFile(path.join(directory, '.pi/mcp.json'), 'utf8')),
      toml: await readFile(path.join(directory, '.codex/config.toml'), 'utf8'),
      instructions: await readFile(path.join(directory, 'AGENTS.md'), 'utf8'),
      directory,
    };
  };
  const deadline = Date.now() + 3000;
  let files: Awaited<ReturnType<typeof read>>[] | undefined;
  while (Date.now() < deadline) {
    try { files = await Promise.all(['alpha', 'beta'].map(read)); if (files.every(({ json, pi }) => hasCredential ? json.mcpServers.executor?.url === 'https://mcp.executor.sh/org/workspace/mcp' && pi.mcpServers.executor?.url === 'https://mcp.executor.sh/org/workspace/mcp' : !json.mcpServers.executor && !pi.mcpServers.executor)) break; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(files?.length, 2, 'both Bot managed configurations are generated');
  for (const { json: mcp, pi, toml, instructions, directory } of files!) {
    assert.equal(mcp.mcpServers.retained.command, 'never-executed');
    assert.equal(pi.mcpServers.retained.url, 'https://retained.example/mcp');
    assert.equal(mcp.mcpServers.bot.headers.Authorization, `Bearer ${tokenForBot('fixture-bot-token', path.basename(directory))}`);
    assert.equal(pi.mcpServers.bot.headers.Authorization, `Bearer ${tokenForBot('fixture-bot-token', path.basename(directory))}`);
    if (hasCredential) {
      assert.deepEqual(mcp.mcpServers.executor, { type: 'http', url: 'https://mcp.executor.sh/org/workspace/mcp', headers: { Authorization: `Bearer ${TOKEN}`, 'X-Executor-Organization': 'workspace' } });
      assert.equal(pi.mcpServers.executor.url, 'https://mcp.executor.sh/org/workspace/mcp');
      assert.match(toml, /https:\/\/mcp\.executor\.sh\/org\/workspace\/mcp/);
      assert.match(toml, /"X-Executor-Organization" = "workspace"/);
    } else {
      assert.equal(mcp.mcpServers.executor, undefined);
      assert.equal(pi.mcpServers.executor, undefined);
      assert.doesNotMatch(toml, /mcp_servers\.executor/);
    }
    assert.doesNotMatch(JSON.stringify(mcp), /stale-backup-token|fake-backup-token|old-backup\.invalid/);
    assert.doesNotMatch(JSON.stringify(pi), /stale-backup-token|fake-backup-token|old-backup\.invalid/);
    assert.doesNotMatch(toml, /fake-backup-token|old-backup\.invalid/);
    if (process.platform !== "win32") {
      assert.equal((await stat(path.join(directory, '.mcp.json'))).mode & 0o777, 0o600);
      assert.equal((await stat(path.join(directory, '.codex/config.toml'))).mode & 0o777, 0o600);
    }
    assert.doesNotMatch(instructions, /fake-gateway-executor-token|fake-backup-token/);
  }
});

test('each Bot gets its own Executor approval mode in every managed harness config', async (t) => {
  const app = await gateway(t, { EXECUTOR_BACKEND: 'cloud', EXECUTOR_CLOUD_ORG: 'workspace', EXECUTOR_CLOUD_TOKEN: TOKEN }, {
    alpha: { executorApproval: 'automatic' },
    beta: { executorApproval: 'ask' },
  });
  type ManagedConfig = { mcp: { mcpServers: Record<string, { url?: string }> }; toml: string; pi: { mcpServers: Record<string, { url?: string }> } };
  const read = async (slug: string): Promise<ManagedConfig> => {
    const directory = path.join(app.botsRoot, slug);
    return {
      mcp: JSON.parse(await readFile(path.join(directory, '.mcp.json'), 'utf8')),
      toml: await readFile(path.join(directory, '.codex/config.toml'), 'utf8'),
      pi: JSON.parse(await readFile(path.join(directory, '.pi/mcp.json'), 'utf8')),
    };
  };
  const urls = {
    automatic: 'https://mcp.executor.sh/org/workspace/mcp?elicitation_mode=automatic',
    model: 'https://mcp.executor.sh/org/workspace/mcp?elicitation_mode=model',
  };
  const deadline = Date.now() + 3000;
  let files: Record<string, ManagedConfig> | undefined;
  while (Date.now() < deadline) {
    try {
      const [alpha, beta] = await Promise.all([read('alpha'), read('beta')]);
      if (
        alpha.mcp.mcpServers.executor?.url === urls.automatic
        && alpha.pi.mcpServers.executor?.url === urls.automatic
        && alpha.toml.includes(urls.automatic)
        && beta.mcp.mcpServers.executor?.url === urls.model
        && beta.pi.mcpServers.executor?.url === urls.model
        && beta.toml.includes(urls.model)
      ) {
        files = { alpha, beta };
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!files) throw new Error('both Bot managed configurations should be generated with their own mode');
  const alpha: ManagedConfig = files.alpha;
  const beta: ManagedConfig = files.beta;
  assert.equal(alpha.mcp.mcpServers.executor.url, urls.automatic);
  assert.equal(alpha.pi.mcpServers.executor.url, urls.automatic);
  assert.ok(alpha.toml.includes(urls.automatic), "alpha's Codex config carries its own mode");
  assert.ok(!alpha.toml.includes(urls.model), "alpha's Codex config does not carry the other mode");
  assert.equal(beta.mcp.mcpServers.executor.url, urls.model);
  assert.equal(beta.pi.mcpServers.executor.url, urls.model);
  assert.ok(beta.toml.includes(urls.model), "beta's Codex config carries its own mode");
  assert.ok(!beta.toml.includes(urls.automatic), "beta's Codex config does not carry the other mode");
});

test('Executor is a Labs feature: switched off, Bots lose it and its routes are gone; on again, both come back', async (t) => {
  const upstream = await fakeExecutor(t);
  const app = await gateway(t, { EXECUTOR_URL: upstream.origin, EXECUTOR_PUBLIC_URL: upstream.origin, EXECUTOR_ORG: 'workspace', EXECUTOR_TOKEN: TOKEN });
  const executorIn = async (slug: string) => {
    try { return Boolean(JSON.parse(await readFile(path.join(app.botsRoot, slug, '.mcp.json'), 'utf8')).mcpServers.executor); } catch { return null; }
  };
  const until = async (want: boolean) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) { if (await executorIn('alpha') === want && await executorIn('beta') === want) return; await new Promise((resolve) => setTimeout(resolve, 20)); }
    assert.fail(`every Bot's .mcp.json should ${want ? 'have' : 'drop'} executor`);
  };
  // An install that already had Executor configured keeps it on: the switch is settled once from the environment.
  assert.equal((await app.request('/api/settings')).body.beta.executor, true);
  assert.equal((await app.request('/api/config')).body.executorUrl, upstream.origin);
  await until(true);

  assert.equal((await app.request('/api/settings', 'PUT', { beta: { executor: false } })).status, 200);
  await until(false);
  assert.equal((await app.request('/api/config')).body.executorUrl, null);
  const status = await app.request('/api/executor');
  assert.equal(status.status, 200);
  assert.deepEqual({ configured: status.body.configured, url: status.body.url, connections: status.body.connections, lab: status.body.lab }, { configured: false, url: null, connections: [], lab: false });
  const before = upstream.state.requests.filter((row) => row.path !== '/').length;
  for (const [route, method, body] of [['/api/executor/catalog', 'GET'], ['/api/executor/install', 'POST', { entry: 'cat_fixture' }], ['/api/executor/apps/app_fixture', 'GET']] as [string, string, unknown?][]) {
    assert.equal((await app.request(route, method, body)).status, 404, `${method} ${route} is off with the Labs switch`);
  }
  assert.equal(before, upstream.state.requests.filter((row) => row.path !== '/').length, 'nothing reaches Executor while it is off');

  assert.equal((await app.request('/api/settings', 'PUT', { beta: { executor: true } })).status, 200);
  await until(true);
  assert.equal((await app.request('/api/executor')).body.connections[0].status, 'needs-connection');
});

test('toggling Executor off cleans .pi/mcp.json and adopted Bot configs without clobbering user entries', async (t) => {
  const upstream = await fakeExecutor(t);
  let createdDir = '';
  let mergedDir = '';
  let skippedDir = '';
  const app = await gateway(
    t,
    { EXECUTOR_URL: upstream.origin, EXECUTOR_PUBLIC_URL: upstream.origin, EXECUTOR_ORG: 'workspace', EXECUTOR_TOKEN: TOKEN },
    {},
    async ({ root, botsRoot }) => {
      // Adopted Bot 1: Threebot created .mcp.json, .pi/mcp.json, .codex/config.toml.
      createdDir = path.join(root, 'project-created');
      await mkdir(path.join(createdDir, '.bot'), { recursive: true });
      await writeFile(path.join(createdDir, '.bot/bot.json'), JSON.stringify({ name: 'Adopted Created', mainThreadId: 'thread-ac', projectId: 'project-ac', createdAt: '2026-01-02T00:00:00Z' }));
      await registerAdopted(botsRoot, {
        slug: 'adopted-created', path: createdDir, environmentId: 'local', projectId: 'project-ac', adoptedAt: '2026-01-02T00:00:00Z',
        git: null, createdDirs: ['.codex', '.pi'], codexTrust: false,
        files: [
          { path: 'CLAUDE.local.md', mode: 'created' },
          { path: 'AGENTS.override.md', mode: 'created' },
          { path: '.mcp.json', mode: 'created' },
          { path: '.claude/settings.local.json', mode: 'created' },
          { path: '.codex/config.toml', mode: 'created' },
          { path: '.pi/mcp.json', mode: 'created' },
        ],
      });

      // Adopted Bot 2: merged .mcp.json (user had own `executor` + `retained`) and merged .pi/mcp.json (user had `retainedPi` only).
      mergedDir = path.join(root, 'project-merged');
      await mkdir(path.join(mergedDir, '.bot'), { recursive: true });
      await mkdir(path.join(mergedDir, '.pi'), { recursive: true });
      await writeFile(path.join(mergedDir, '.bot/bot.json'), JSON.stringify({ name: 'Adopted Merged', mainThreadId: 'thread-am', projectId: 'project-am', createdAt: '2026-01-03T00:00:00Z' }));
      await writeFile(path.join(mergedDir, '.mcp.json'), JSON.stringify({ mcpServers: { executor: { command: 'user-own-executor' }, retained: { command: 'user-tool' } } }));
      await writeFile(path.join(mergedDir, '.pi/mcp.json'), JSON.stringify({ mcpServers: { retainedPi: { url: 'https://user-pi.example/mcp' } } }));
      await registerAdopted(botsRoot, {
        slug: 'adopted-merged', path: mergedDir, environmentId: 'local', projectId: 'project-am', adoptedAt: '2026-01-03T00:00:00Z',
        git: null, createdDirs: [], codexTrust: false,
        files: [
          { path: 'CLAUDE.local.md', mode: 'created' },
          { path: 'AGENTS.override.md', mode: 'created' },
          { path: '.mcp.json', mode: 'merged' },
          { path: '.claude/settings.local.json', mode: 'created' },
          { path: '.codex/config.toml', mode: 'skipped' },
          { path: '.pi/mcp.json', mode: 'merged' },
        ],
      });

      // Adopted Bot 3: skipped (git-tracked) .mcp.json with user's own `executor`.
      skippedDir = path.join(root, 'project-skipped');
      await mkdir(path.join(skippedDir, '.bot'), { recursive: true });
      await writeFile(path.join(skippedDir, '.bot/bot.json'), JSON.stringify({ name: 'Adopted Skipped', mainThreadId: 'thread-as', projectId: 'project-as', createdAt: '2026-01-04T00:00:00Z' }));
      await writeFile(path.join(skippedDir, '.mcp.json'), JSON.stringify({ mcpServers: { executor: { command: 'tracked-user-executor' } } }));
      await registerAdopted(botsRoot, {
        slug: 'adopted-skipped', path: skippedDir, environmentId: 'local', projectId: 'project-as', adoptedAt: '2026-01-04T00:00:00Z',
        git: null, createdDirs: [], codexTrust: false,
        files: [
          { path: 'CLAUDE.local.md', mode: 'created' },
          { path: 'AGENTS.override.md', mode: 'created' },
          { path: '.mcp.json', mode: 'skipped' },
          { path: '.claude/settings.local.json', mode: 'created' },
          { path: '.codex/config.toml', mode: 'skipped' },
          { path: '.pi/mcp.json', mode: 'skipped' },
        ],
      });
    },
  );

  const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
  const hasManagedExecutor = (doc: { mcpServers?: Record<string, { url?: string; headers?: { Authorization?: string } }> }) =>
    Boolean(doc.mcpServers?.executor?.url?.startsWith(upstream.origin) && doc.mcpServers.executor.headers?.Authorization === `Bearer ${TOKEN}`);

  // Wait for initial startup refresh with Executor Labs ON to populate every Bot's configs.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const ready = [
        await readJson(path.join(app.botsRoot, 'alpha', '.pi/mcp.json')),
        await readJson(path.join(createdDir, '.mcp.json')),
        await readJson(path.join(createdDir, '.pi/mcp.json')),
        await readJson(path.join(createdDir, '.bot/mcp.json')),
        await readJson(path.join(mergedDir, '.mcp.json')),
        await readJson(path.join(mergedDir, '.pi/mcp.json')),
        await readJson(path.join(mergedDir, '.bot/mcp.json')),
        await readJson(path.join(skippedDir, '.bot/mcp.json')),
      ].every(hasManagedExecutor);
      if (ready) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(hasManagedExecutor(await readJson(path.join(app.botsRoot, 'alpha', '.pi/mcp.json'))), true);
  assert.equal(hasManagedExecutor(await readJson(path.join(createdDir, '.mcp.json'))), true);
  assert.equal(hasManagedExecutor(await readJson(path.join(createdDir, '.pi/mcp.json'))), true);
  assert.equal(hasManagedExecutor(await readJson(path.join(mergedDir, '.mcp.json'))), true);
  assert.equal(hasManagedExecutor(await readJson(path.join(mergedDir, '.pi/mcp.json'))), true);
  assert.deepEqual((await readJson(path.join(skippedDir, '.mcp.json'))).mcpServers.executor, { command: 'tracked-user-executor' });

  // Toggle Executor Labs OFF: PUT /api/settings awaits refreshAllAgentsMd() before answering 200.
  assert.equal((await app.request('/api/settings', 'PUT', { beta: { executor: false } })).status, 200);

  // Ordinary Bot: .mcp.json, .pi/mcp.json, .codex/config.toml drop managed Executor and keep user entries + bot.
  const alphaMcp = await readJson(path.join(app.botsRoot, 'alpha', '.mcp.json'));
  const alphaPi = await readJson(path.join(app.botsRoot, 'alpha', '.pi/mcp.json'));
  const alphaCodex = await readFile(path.join(app.botsRoot, 'alpha', '.codex/config.toml'), 'utf8');
  assert.equal(alphaMcp.mcpServers.executor, undefined);
  assert.equal(alphaMcp.mcpServers.retained.command, 'never-executed');
  assert.ok(alphaMcp.mcpServers.bot);
  assert.equal(alphaPi.mcpServers.executor, undefined);
  assert.equal(alphaPi.mcpServers.retained.url, 'https://retained.example/mcp');
  assert.ok(alphaPi.mcpServers.bot);
  assert.doesNotMatch(alphaCodex, /mcp_servers\.executor/);
  assert.doesNotMatch(JSON.stringify({ alphaMcp, alphaPi }) + alphaCodex, new RegExp(TOKEN));

  // Adopted Bot (created): .mcp.json, .bot/mcp.json, .pi/mcp.json, .codex/config.toml all drop Executor.
  for (const rel of ['.mcp.json', '.bot/mcp.json', '.pi/mcp.json']) {
    const doc = await readJson(path.join(createdDir, rel));
    assert.equal(doc.mcpServers.executor, undefined, `adopted-created ${rel} drops executor`);
    assert.ok(doc.mcpServers.bot, `adopted-created ${rel} keeps bot`);
    assert.doesNotMatch(JSON.stringify(doc), new RegExp(TOKEN));
  }
  assert.doesNotMatch(await readFile(path.join(createdDir, '.codex/config.toml'), 'utf8'), /mcp_servers\.executor/);

  // Adopted Bot (merged): .mcp.json restores the user's pre-adoption `executor`, .pi/mcp.json removes
  // the Threebot-added `executor`, .bot/mcp.json drops `executor`, and adopted.json updates ownership.
  const mergedMcp = await readJson(path.join(mergedDir, '.mcp.json'));
  const mergedPi = await readJson(path.join(mergedDir, '.pi/mcp.json'));
  const mergedBridge = await readJson(path.join(mergedDir, '.bot/mcp.json'));
  assert.deepEqual(mergedMcp.mcpServers.executor, { command: 'user-own-executor' });
  assert.deepEqual(mergedMcp.mcpServers.retained, { command: 'user-tool' });
  assert.ok(mergedMcp.mcpServers.bot);
  assert.equal(mergedPi.mcpServers.executor, undefined);
  assert.deepEqual(mergedPi.mcpServers.retainedPi, { url: 'https://user-pi.example/mcp' });
  assert.ok(mergedPi.mcpServers.bot);
  assert.equal(mergedBridge.mcpServers.executor, undefined);
  assert.ok(mergedBridge.mcpServers.bot);
  assert.doesNotMatch(JSON.stringify({ mergedMcp, mergedPi, mergedBridge }), new RegExp(TOKEN));

  const adoptedRecords = await readAdopted(app.botsRoot);
  const mergedRecord = adoptedRecords.find((entry) => entry.slug === 'adopted-merged')!;
  const mergedMcpRecord = mergedRecord.files.find((entry) => entry.path === '.mcp.json')!;
  const mergedPiRecord = mergedRecord.files.find((entry) => entry.path === '.pi/mcp.json')!;
  assert.deepEqual(mergedMcpRecord.keys, ['mcpServers.bot']);
  assert.equal(mergedMcpRecord.originals, undefined);
  assert.deepEqual(mergedPiRecord.keys, ['mcpServers.bot']);
  assert.equal(mergedPiRecord.originals, undefined);

  // Adopted Bot (skipped): .mcp.json stays untouched, .bot/mcp.json drops Executor.
  assert.deepEqual((await readJson(path.join(skippedDir, '.mcp.json'))).mcpServers.executor, { command: 'tracked-user-executor' });
  assert.equal((await readJson(path.join(skippedDir, '.bot/mcp.json'))).mcpServers.executor, undefined);

  // While Executor stays off, user edits to `executor` survive subsequent refreshes, and a later on → off
  // cycle saves and restores those newer user values instead of clobbering them.
  mergedMcp.mcpServers.executor = { command: 'user-edited-executor' };
  await writeFile(path.join(mergedDir, '.mcp.json'), JSON.stringify(mergedMcp));
  mergedPi.mcpServers.executor = { url: 'https://manual-pi-executor.example/mcp' };
  await writeFile(path.join(mergedDir, '.pi/mcp.json'), JSON.stringify(mergedPi));
  assert.equal((await app.request('/api/settings', 'PUT', { userName: 'Sam' })).status, 200);
  assert.deepEqual((await readJson(path.join(mergedDir, '.mcp.json'))).mcpServers.executor, { command: 'user-edited-executor' });
  assert.deepEqual((await readJson(path.join(mergedDir, '.pi/mcp.json'))).mcpServers.executor, { url: 'https://manual-pi-executor.example/mcp' });

  assert.equal((await app.request('/api/settings', 'PUT', { beta: { executor: true } })).status, 200);
  assert.equal(hasManagedExecutor(await readJson(path.join(mergedDir, '.mcp.json'))), true);
  assert.equal(hasManagedExecutor(await readJson(path.join(mergedDir, '.pi/mcp.json'))), true);
  assert.equal((await app.request('/api/settings', 'PUT', { beta: { executor: false } })).status, 200);
  assert.deepEqual((await readJson(path.join(mergedDir, '.mcp.json'))).mcpServers.executor, { command: 'user-edited-executor' });
  assert.deepEqual((await readJson(path.join(mergedDir, '.pi/mcp.json'))).mcpServers.executor, { url: 'https://manual-pi-executor.example/mcp' });
});
