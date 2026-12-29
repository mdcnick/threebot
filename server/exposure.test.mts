import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { WebSocket } from 'ws';
import { startTestGateway } from '../scripts/fixture-gateway.mts';
import { exposureConfig, landingPath } from './exposure.mts';

const testProxyUid = process.platform === 'linux' && typeof process.getuid === 'function' ? String(process.getuid()) : 'any';

function startGateway(env: Record<string, string>) {
  return startTestGateway(async (root) => {
    await mkdir(path.join(root, 'dist/welcome/img'), { recursive: true });
    await writeFile(path.join(root, 'dist/index.html'), 'APP SHELL');
    await writeFile(path.join(root, 'dist/welcome/index.html'), 'LANDING');
    await writeFile(path.join(root, 'dist/welcome/img/ball.webp'), 'BALL');
  }, { TAILNET_PROXY_UID: testProxyUid, ...env });
}
const get = (port: number, url: string, headers: Record<string, string> = {}, method = 'GET') => fetch(`http://127.0.0.1:${port}${url}`, { headers, method, redirect: 'manual' });
// Simulated `tailscale serve` headers from a remote tailnet device (100.64.0.2).
const you = { 'tailscale-user-login': 'me@example.com', 'x-forwarded-for': '100.64.0.2' };
const socketStatus = (port: number, headers: Record<string, string>) => new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/t3/ws`, { headers });
  ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode); ws.terminate(); });
  ws.on('open', () => { resolve('open'); ws.terminate(); });
  ws.on('error', () => resolve('error'));
});

describe('landing-only mode', () => {
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  before(async () => { gateway = await startGateway({ PUBLIC_LANDING_ONLY: 'true', APP_URL: 'https://bot.example.com' }); });
  after(() => gateway?.stop());

  test('the public port shows the landing page and nothing else', async () => {
    assert.equal(await (await get(gateway.port, '/')).text(), 'LANDING');
    assert.equal(await (await get(gateway.port, '/welcome/')).text(), 'LANDING');
    assert.equal(await (await get(gateway.port, '/welcome/img/ball.webp')).text(), 'BALL');
    for (const url of ['/index.html', '/sw.js', '/login', '/assets/index.js', '/api/session', '/api/bots', '/t3/ws', '/t3/api/anything']) {
      assert.equal((await get(gateway.port, url)).status, 404, url);
    }
    assert.equal((await get(gateway.port, '/api/bots', you)).status, 404, 'a Tailscale header means nothing on the public port');
    assert.equal((await get(gateway.port, '/', {}, 'POST')).status, 404);
  });

  test('sockets on the public port are refused outright', async () => {
    assert.equal(await socketStatus(gateway.port, you), 404);
  });

  test("the Bots' local tool server stays reachable locally and never through Cloudflare", async () => {
    assert.notEqual((await get(gateway.port, '/mcp/bot', { authorization: 'Bearer fixture-only' }, 'POST')).status, 404);
    assert.equal((await get(gateway.port, '/mcp/bot', { 'cf-ray': 'x', authorization: 'Bearer fixture-only' }, 'POST')).status, 404);
  });

  test('the tailnet port serves the app to you and only you', async () => {
    assert.equal(await (await get(gateway.tailnet, '/')).text(), 'APP SHELL');
    assert.equal((await get(gateway.tailnet, '/api/bots', you)).status, 200);
    assert.equal((await get(gateway.tailnet, '/api/bots', { 'tailscale-user-login': 'ME@example.com ', 'x-forwarded-for': '100.64.0.2' })).status, 200);
    assert.equal((await get(gateway.tailnet, '/api/bots')).status, 401);
    assert.equal((await get(gateway.tailnet, '/api/bots', { 'tailscale-user-login': 'me@example.com' })).status, 401, 'missing X-Forwarded-For is refused');
    assert.equal((await get(gateway.tailnet, '/api/bots', { 'tailscale-user-login': 'me@example.com', 'x-forwarded-for': '127.0.0.1' })).status, 401, 'loopback X-Forwarded-For is refused');
    assert.equal((await get(gateway.tailnet, '/api/bots', { 'tailscale-user-login': 'guest@example.com', 'x-forwarded-for': '100.64.0.2' })).status, 401);
    assert.equal((await get(gateway.tailnet, '/api/bots', { 'cf-access-jwt-assertion': 'a.b.c' })).status, 401);
    assert.equal(await socketStatus(gateway.tailnet, {}), 401);
    assert.equal(await socketStatus(gateway.tailnet, { ...you, origin: 'https://example.com' }), 403);
  });

  test('signing out on the tailnet stays on the tailnet', async () => {
    const config = await (await get(gateway.tailnet, '/api/config', you)).json();
    assert.equal(config.accessLogout, false);
  });

  test('the configured public origin is withheld when it only serves the landing page', async () => {
    const access = await (await get(gateway.tailnet, '/api/access', you)).json();
    assert.equal(access.landingOnly, true);
    assert.equal(access.cloudflareAccess.url, null);
  });
});

test('with the switch off, the public port behaves as before', async () => {
  const gateway = await startGateway({ APP_URL: 'https://user:fixture@bot.example.com/path?token=fixture#secret' });
  try {
    assert.equal(await (await get(gateway.port, '/')).text(), 'APP SHELL');
    assert.equal((await get(gateway.port, '/api/bots')).status, 401);
    assert.equal((await get(gateway.port, '/api/bots', you)).status, 401, 'a Tailscale header means nothing on the public port');
    assert.equal(await socketStatus(gateway.port, you), 401);
    const access = await (await get(gateway.tailnet, '/api/access', you)).json();
    assert.equal(access.landingOnly, false);
    assert.deepEqual(access.cloudflareAccess, { emails: ['me@example.com'], url: 'https://bot.example.com' });
  } finally { await gateway.stop(); }
});

test('configuration is explicit', () => {
  assert.deepEqual(exposureConfig({}), { tailnetPort: 0, tailnetUsers: new Set(), landingOnly: false });
  assert.deepEqual([...exposureConfig({ TAILNET_USERS: ' A@b.com, c@d.com ' }).tailnetUsers], ['a@b.com', 'c@d.com']);
  assert.equal(exposureConfig({ PUBLIC_LANDING_ONLY: '1' }).landingOnly, false);
  for (const url of ['/', '/welcome/', '/welcome/img/x.webp']) assert.equal(landingPath(url), true, url);
  for (const url of ['/welcome/../api/bots', '/welcome/img/../../sw.js', '/welcome/img/.env', '/index.html']) assert.equal(landingPath(url), false, url);
});

// A website can point its own name at 127.0.0.1 (DNS rebinding) and then send any header it likes.
const rebound = (port: number, url: string, host: string, headers: Record<string, string> = {}) => new Promise<number>((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: url, headers: { host, origin: `http://${host}`, ...headers } }, (res) => { res.resume(); resolve(res.statusCode!); }).on('error', reject);
});

const rawRequest = (
  port: number,
  url: string,
  { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {},
) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: url, method, headers }, (res) => {
    let data = '';
    res.on('data', (chunk) => { data += chunk; });
    res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
  });
  req.on('error', reject);
  if (body) req.write(body);
  req.end();
});

describe('DNS rebinding', () => {
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  // No password and no Cloudflare Access: the open setup on 127.0.0.1.
  before(async () => { gateway = await startGateway({ CF_ACCESS_TEAM_DOMAIN: '', ALLOWED_HOSTS: 'box.lan' }); });
  after(() => gateway?.stop());

  test('without a password, only addresses a website cannot point its name at get in', async () => {
    assert.equal((await get(gateway.port, '/api/bots')).status, 200);
    assert.equal(await rebound(gateway.port, '/api/bots', `localhost:${gateway.port}`), 200);
    assert.equal(await rebound(gateway.port, '/api/bots', `box.lan:${gateway.port}`), 200);
    for (const url of ['/api/bots', '/api/vault', '/api/vault/export.csv', '/t3/api/anything']) {
      assert.equal(await rebound(gateway.port, url, `evil.example:${gateway.port}`), 401, url);
    }
    const session = await rawRequest(gateway.port, '/api/session', { headers: { host: 'evil.example' } });
    assert.equal(JSON.parse(session.body).authenticated, false);
  });

  test('sockets from a rebound name are refused', async () => {
    assert.equal(await socketStatus(gateway.port, { host: `evil.example:${gateway.port}`, origin: `http://evil.example:${gateway.port}` }), 401);
  });

  test('the tailnet port needs a Tailscale name as well as your login', async () => {
    assert.equal(await rebound(gateway.tailnet, '/api/bots', 'mybox.tail1.ts.net:8444', you), 200);
    assert.equal(await rebound(gateway.tailnet, '/api/bots', `127.0.0.1:${gateway.tailnet}`, you), 200);
    assert.equal(await rebound(gateway.tailnet, '/api/bots', `evil.example:${gateway.tailnet}`, you), 401);
    assert.equal(await socketStatus(gateway.tailnet, { ...you, host: `evil.example:${gateway.tailnet}`, origin: `http://evil.example:${gateway.tailnet}` }), 401);
  });
});

describe('Tailscale listener hardening', () => {
  test('on Linux, a local process whose UID does not match TAILNET_PROXY_UID cannot forge Tailscale-User-Login', {
    skip: process.platform !== 'linux' || typeof process.getuid !== 'function',
  }, async () => {
    // Expect a UID other than this test process (e.g. default root uid 0 when running unprivileged).
    const otherUid = process.getuid!() === 0 ? '65534' : '0';
    const gateway = await startGateway({ TAILNET_PROXY_UID: otherUid });
    try {
      assert.equal(await rebound(gateway.tailnet, '/api/bots', 'mybox.tail1.ts.net:8444', you), 401);
      assert.equal(await rebound(gateway.tailnet, '/api/vault/export.csv', 'mybox.tail1.ts.net:8444', you), 401);
      assert.equal(await socketStatus(gateway.tailnet, { ...you, host: 'mybox.tail1.ts.net:8444', origin: 'https://mybox.tail1.ts.net:8444' }), 401);
    } finally {
      await gateway.stop();
    }
  });

  test('when a password is set, the tailnet port requires a password session in addition to Tailscale identity', async () => {
    const gateway = await startGateway({ BOT_PASSWORD: 'super-secret-password' });
    try {
      const tsHeaders = { ...you, host: 'mybox.tail1.ts.net:8444', origin: 'https://mybox.tail1.ts.net:8444', 'x-forwarded-proto': 'https' };
      // Forged or valid Tailscale header alone cannot bypass BOT_PASSWORD.
      assert.equal((await rawRequest(gateway.tailnet, '/api/vault/export.csv', { headers: tsHeaders })).status, 401);
      const sessionBefore = await rawRequest(gateway.tailnet, '/api/session', { headers: tsHeaders });
      assert.deepEqual(JSON.parse(sessionBefore.body), { authenticated: false, passwordRequired: true, accessLogin: false });

      // Unverified tailnet callers cannot even reach /api/login on the tailnet port.
      const deniedLogin = await rawRequest(gateway.tailnet, '/api/login', {
        method: 'POST',
        headers: { host: 'mybox.tail1.ts.net:8444', origin: 'https://mybox.tail1.ts.net:8444', 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'super-secret-password' }),
      });
      assert.equal(deniedLogin.status, 401);

      // Signing in through the verified tailnet peer succeeds and unlocks subsequent requests.
      const login = await rawRequest(gateway.tailnet, '/api/login', {
        method: 'POST',
        headers: { ...tsHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'super-secret-password' }),
      });
      assert.equal(login.status, 200);
      const setCookies = Array.isArray(login.headers['set-cookie']) ? login.headers['set-cookie'] : [String(login.headers['set-cookie'] ?? '')];
      const sessionCookie = setCookies.find((c) => c.startsWith('bot_session='))?.split(';')[0] ?? '';
      assert.ok(sessionCookie.startsWith('bot_session='));

      assert.equal((await rawRequest(gateway.tailnet, '/api/bots', { headers: { ...tsHeaders, cookie: sessionCookie } })).status, 200);
      // Session cookie alone without the allowed Tailscale user still fails on the tailnet port.
      assert.equal((await rawRequest(gateway.tailnet, '/api/bots', {
        headers: { host: 'mybox.tail1.ts.net:8444', 'x-forwarded-for': '100.64.0.2', cookie: sessionCookie },
      })).status, 401);
    } finally {
      await gateway.stop();
    }
  });
});
