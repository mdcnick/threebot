import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMcpServers, sanitizeView, toT3Entry, viewGatewayServer, viewServer, viewServerIcons } from './mcp-servers.mts';
import { createMcpRoutes } from './routes/mcp.mts';
import { createEnvironmentRouter } from './environment-routes.mts';

const SECRET = 'sk-never-shown-123';

/** A T3 that stores sensitive values apart and answers with them redacted, like T3 Code does. */
function fakeT3(initial: Record<string, any> = {}) {
  const vault = new Map<string, string>();
  const calls: { tag: string; payload: any }[] = [];
  let settings: any = { mcpServers: {}, projectSettingsOverrides: {}, ...initial };
  const redact = (servers: any) => JSON.parse(JSON.stringify(servers ?? {}), (key, value) =>
    value && typeof value === 'object' && value.sensitive === true ? { ...value, value: '', valueRedacted: true } : value);
  const keep = (key: string, variable: any) => {
    if (!variable?.sensitive) return;
    if (variable.valueRedacted && !variable.value) return;
    vault.set(key, variable.value);
  };
  const wire = () => ({ ...settings, mcpServers: redact(settings.mcpServers), projectSettingsOverrides: Object.fromEntries(Object.entries(settings.projectSettingsOverrides).map(([id, entry]: [string, any]) => [id, { ...entry, mcpServers: redact(entry.mcpServers) }])) });
  const rpc = async (tag: string, payload: any) => {
    calls.push({ tag, payload });
    if (tag === 'server.getSettings') return wire();
    if (tag === 'server.updateSettings') {
      for (const [name, entry] of Object.entries(payload.patch.mcpServers ?? {}) as [string, any][]) {
        if (entry === null) { delete settings.mcpServers[name]; continue; }
        for (const variable of [...(entry.transport.env ?? []), ...(entry.transport.headers ?? [])]) keep(`${name}/${variable.name}`, variable);
        settings.mcpServers[name] = entry;
      }
      for (const [id, entry] of Object.entries(payload.patch.projectSettingsOverrides ?? {})) settings.projectSettingsOverrides[id] = entry;
      return wire();
    }
    if (tag === 'tools.list') return { mcpServers: [{ name: 'docs', summary: 'https://docs.test/mcp', definedBy: 'settings', settingsEnabled: true, enabled: false }], skills: [] };
    if (tag === 'provider.mcpSignIn.start') return { authorizationUrl: 'https://auth.test/approve', signedInAt: null };
    if (tag === 'provider.mcpSignIn.complete') throw new Error(JSON.stringify({ _tag: 'ProviderMcpSignInError', server: 'docs', detail: 'The agent session has ended. Send a message, then sign in again.' }));
    throw new Error(`unknown ${tag}`);
  };
  return { rpc, vault, calls, get settings() { return settings; } };
}

test('a secret goes to T3 as sensitive and only ever comes back as stored', async () => {
  const t3 = fakeT3();
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  const saved = await mcp.save('docs', { url: 'https://docs.test/mcp', headers: { Authorization: { secret: `Bearer ${SECRET}` }, 'X-Team': 'blue' } });
  assert.deepEqual(saved.servers.docs, { enabled: true, url: 'https://docs.test/mcp', headers: { Authorization: { stored: true }, 'X-Team': 'blue' } });
  assert.equal(t3.vault.get('docs/Authorization'), `Bearer ${SECRET}`);
  const sent = t3.calls.find((call) => call.tag === 'server.updateSettings')!.payload.patch.mcpServers.docs.transport.headers;
  assert.deepEqual(sent[0], { name: 'Authorization', value: `Bearer ${SECRET}`, sensitive: true });
  // Keeping it sends T3's own "keep" marker, never a value.
  await mcp.save('docs', { url: 'https://docs.test/mcp', enabled: false, headers: { Authorization: { stored: true } } });
  assert.deepEqual(t3.settings.mcpServers.docs.transport.headers[0], { name: 'Authorization', value: '', sensitive: true, valueRedacted: true });
  assert.equal(t3.vault.get('docs/Authorization'), `Bearer ${SECRET}`);
  const listed = await mcp.list();
  assert.equal(JSON.stringify(listed).includes(SECRET), false);
  assert.equal(listed.servers.docs.enabled, false);
  // "Keep" for a secret that was never stored is refused, so nothing blank replaces it.
  await assert.rejects(mcp.save('docs', { url: 'https://docs.test/mcp', headers: { Other: { stored: true } } }), /No secret is stored for Other/);
});

test('stdio servers, removal and names follow T3 rules', async () => {
  const t3 = fakeT3();
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  const saved = await mcp.save('tracker', { command: 'npx', args: ['-y', 'tracker-mcp'], env: { TRACKER_TOKEN: { secret: SECRET }, REGION: 'eu' } });
  assert.deepEqual(saved.servers.tracker, { enabled: true, command: 'npx', args: ['-y', 'tracker-mcp'], env: { TRACKER_TOKEN: { stored: true }, REGION: 'eu' } });
  await assert.rejects(mcp.save('Bad Name', { command: 'x' }), /lowercase/);
  await assert.rejects(mcp.save('t3-code', { command: 'x' }), /reserved for T3 Code/);
  await assert.rejects(mcp.save('bad-args', { command: 'x', args: 'nope' as any }), /list of text/);
  await assert.rejects(mcp.save('bad-env', { command: 'x', env: ['A'] as any }), /name and value pairs/);
  await assert.rejects(mcp.save('both', { command: 'x', url: 'https://x.test' }), /either a command or a URL/);
  await assert.rejects(mcp.save('both', { url: 'ftp://x.test' }), /http/);
  assert.deepEqual((await mcp.save('tracker', null)).servers, {});
});

test('per-project entries add, switch and inherit, keeping the rest of the project entry', async () => {
  const t3 = fakeT3({ mcpServers: { docs: { enabled: true, transport: { type: 'http', url: 'https://docs.test/mcp', headers: [] } } }, projectSettingsOverrides: { 'project-main': { defaultRuntimeMode: 'full-access', mcpServers: {} } } });
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  assert.deepEqual((await mcp.saveProject('project-main', 'docs', { enabled: false })).servers, { docs: { enabled: false } });
  assert.equal(t3.settings.projectSettingsOverrides['project-main'].defaultRuntimeMode, 'full-access');
  await mcp.saveProject('project-main', 'work', { url: 'https://work.test/mcp', headers: { Authorization: { secret: SECRET } } });
  assert.equal(JSON.stringify((await mcp.list()).projects).includes(SECRET), false);
  assert.deepEqual((await mcp.list()).projects['project-main'].work.headers, { Authorization: { stored: true } });
  // Saving another switch sends the stored secret back redacted, which T3 reads as "keep".
  await mcp.saveProject('project-main', 'docs', { enabled: true });
  assert.deepEqual(t3.calls.at(-1)!.payload.patch.projectSettingsOverrides['project-main'].mcpServers.work.transport.headers[0], { name: 'Authorization', value: '', sensitive: true, valueRedacted: true });
  assert.deepEqual(Object.keys((await mcp.saveProject('project-main', 'docs', null)).servers), ['work']);
  await assert.rejects(mcp.saveProject('project-main', 'missing', { enabled: true }), /no server by that name/);
  await assert.rejects(mcp.saveProject('project-main', 'constructor', { enabled: true }), /no server by that name/);
  await assert.rejects(mcp.saveProject('project-main', 'docs', { headers: { A: 'b' } }), /Give a command or URL/);
  // Two saves at once both land: each reads after the other wrote.
  await Promise.all([mcp.saveProject('project-main', 'one', { command: 'one-mcp' }), mcp.saveProject('project-main', 'two', { command: 'two-mcp' })]);
  assert.deepEqual(Object.keys(t3.settings.projectSettingsOverrides['project-main'].mcpServers).sort(), ['one', 'two', 'work']);
});

test('an older T3 without MCP settings is reported, not broken', async () => {
  const mcp = createMcpServers({ rpc: async (tag) => (tag === 'server.getSettings' ? { providerModelPreferences: {} } : Promise.reject(new Error('unknown'))), mcpTool: async () => { throw new Error('Unknown tool: t3_mcp_servers_read'); } });
  assert.deepEqual(await mcp.list(), { supported: false, servers: {}, projects: {}, icons: {} });
  await assert.rejects(mcp.save('docs', { url: 'https://docs.test' }), { status: 409 });
  assert.equal(await mcp.effective({ projectId: 'p' }), null);
  assert.deepEqual(await mcp.linked('air'), { supported: false, servers: {} });
  // A real failure on the other machine is an error, not "unsupported".
  const failing = createMcpServers({ rpc: async () => ({}), mcpTool: async () => { throw new Error('The project was not found.'); } });
  await assert.rejects(failing.linked('air', 'missing'), { status: 502 });
});

test('a linked machine is read through T3 and nothing but stored passes for a secret', async () => {
  const seen: any[] = [];
  const mcp = createMcpServers({ rpc: async () => ({}), mcpTool: async (tool, args) => { seen.push({ tool, args }); return { servers: { work: { enabled: true, url: 'https://work.test', headers: { Authorization: SECRET, Leaky: { stored: true, value: SECRET }, 'X-Team': 'blue', 'X-Api-Key': '${KEY}' }, oauth: { clientId: 'c', clientSecret: SECRET } }, 'BAD NAME': { command: 'x' } } }; } });
  const read = await mcp.linked('air-m5', 'project-x');
  assert.deepEqual(seen, [{ tool: 't3_mcp_servers_read', args: { environmentId: 'air-m5', projectId: 'project-x' } }]);
  assert.deepEqual(read.servers, { work: { enabled: true, url: 'https://work.test', headers: { Authorization: { stored: true }, Leaky: { stored: true }, 'X-Team': 'blue', 'X-Api-Key': '${KEY}' }, oauth: { clientId: 'c', clientSecret: { stored: true } } } });
  assert.equal(JSON.stringify(read).includes(SECRET), false);
  assert.deepEqual(sanitizeView({ x: { command: 'y', env: { A: { stored: false, value: 'z' } } } }), { x: { enabled: true, command: 'y', args: [], env: { A: { stored: false } } } });
});

test('a session that has ended is a recoverable conflict and keeps T3’s instructions', async () => {
  const t3 = fakeT3();
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  assert.deepEqual(await mcp.signIn('start', { threadId: 't1', providerThreadId: 'p1', server: 'docs' }), { authorizationUrl: 'https://auth.test/approve', signedInAt: null });
  await assert.rejects(mcp.signIn('complete', { threadId: 't1', providerThreadId: 'p1', server: 'docs', callbackUrl: 'http://localhost/cb?code=SECRET-CODE' }), (error: Error & { status?: number }) => {
    assert.equal(error.status, 409);
    assert.match(error.message, /session has ended/);
    assert.equal(error.message.includes('SECRET-CODE'), false);
    return true;
  });
  await assert.rejects(mcp.signIn('complete', { threadId: 't1', providerThreadId: 'p1', server: 'docs' }), /Paste the address/);
});

test("the selected machine gets the original T3 IDs through all three sign-in routes", async () => {
  const target = { threadId: "thread:%3A01", providerThreadId: "Codex:%3Athread%3A01", server: "docs" };
  const callbackUrl = "http://localhost:1234/callback?code=sample";
  const at = "2026-01-01T00:00:00Z";
  const calls: unknown[] = [];
  const answers: unknown[] = [];
  const mcp = createMcpServers({
    rpc: async () => assert.fail("must not fall back to this machine"),
    mcpTool: async () => ({}),
    envRpc: async (environmentId, tag, input) => {
      calls.push([environmentId, tag, input]);
      return tag.endsWith(".start") ? { authorizationUrl: "https://id.test/authorize" } : { signedInAt: at };
    },
  });
  const routes = createMcpRoutes({ mcp, events: { emit: () => {} } as any, send: (_res, status, body) => { answers.push([status, body]); },
    readBody: async () => ({ ...target, environmentId: "ignored", callbackUrl }), requireJson: () => {} });
  for (const step of ["start", "check", "complete"]) {
    await routes.handle({ method: "POST", headers: {} } as any, {} as any, new URL(`http://x/api/mcp/sign-in/${step}?environmentId=other`));
  }
  assert.deepEqual(calls, [
    ["other", "provider.mcpSignIn.start", target],
    ["other", "provider.mcpSignIn.complete", { ...target, callbackUrl: "http://[" }],
    ["other", "provider.mcpSignIn.complete", { ...target, callbackUrl }],
  ]);
  assert.deepEqual(answers, [[200, { authorizationUrl: "https://id.test/authorize", signedInAt: null }], [200, { signedIn: true, signedInAt: at }], [200, { signedInAt: at }]]);
});

test("a missing pairing needs a machine connection, never a local sign-in", async () => {
  const resolve = createEnvironmentRouter({});
  for (const envRpc of [undefined, (id?: string | null) => resolve(id)]) {
    let local = false;
    const mcp = createMcpServers({ rpc: async () => { local = true; }, envRpc, mcpTool: async () => ({}) });
    const target = { threadId: "t", providerThreadId: "p", server: "docs", environmentId: "desk-2" };
    await assert.rejects(mcp.signIn("start", target), { status: 503, message: /Settings → Machines/ });
    await assert.rejects(mcp.gatewaySignIn("start", { name: target.server, environmentId: target.environmentId }), { status: 503 });
    assert.equal(local, false);
  }
});

test("an invalid reply never signs in, and private RPC errors stay off the wire", async () => {
  const target = { threadId: "t", providerThreadId: "p", server: "docs", callbackUrl: "http://localhost/cb?code=private" };
  let answer: unknown;
  const mcp = createMcpServers({ rpc: async () => { if (answer instanceof Error) throw answer; return answer; }, mcpTool: async () => ({}) });
  for (answer of [null, {}, { authorizationUrl: "" }, { authorizationUrl: null, signedInAt: null }, { authorizationUrl: "data:text/html,hi" },
    new Error(target.callbackUrl), new Error(JSON.stringify({ _tag: "ProviderMcpSignInError", detail: target.callbackUrl }))]) {
    await assert.rejects(mcp.signIn("start", target), { status: 502, message: "Couldn't start the sign-in." });
    await assert.rejects(mcp.gatewaySignIn("start", { name: "docs" }), { status: 502, message: "Couldn't start the sign-in." });
    await assert.rejects(mcp.signIn("complete", target), { status: 502, message: "Couldn't finish the sign-in." });
    assert.deepEqual(await mcp.signIn("check", target), { signedIn: false, signedInAt: null });
  }
  answer = { authorizationUrl: null, signedInAt: "2026-01-01T00:00:00Z" };
  assert.deepEqual(await mcp.signIn("start", target), answer);
  answer = new Error(JSON.stringify({ _tag: "ProviderMcpSignInError", detail: "Start the sign-in to docs again." }));
  await assert.rejects(mcp.signIn("complete", target), { status: 410 });
  answer = new Error("T3 timed out");
  await assert.rejects(mcp.signIn("start", target), { status: 504 });
});

test("a percent-encoded provider thread ID signs in as T3 emitted it, and a malformed one is still refused", async () => {
  const t3 = fakeT3();
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  const opaque = { threadId: 'thread:%3A01H8X', providerThreadId: 'Codex:%3Athread%3A01H8X' };
  assert.deepEqual(await mcp.signIn('start', { ...opaque, server: 'docs' }), { authorizationUrl: 'https://auth.test/approve', signedInAt: null });
  assert.deepEqual(t3.calls.at(-1)!.payload, { ...opaque, server: 'docs' }, 'T3 gets the ID exactly as it emitted it');
  assert.deepEqual(await mcp.signIn('check', { ...opaque, server: 'docs' }), { signedIn: false, signedInAt: null });
  assert.deepEqual(t3.calls.at(-1)!.payload, { ...opaque, server: 'docs', callbackUrl: 'http://[' });
  for (const bad of ['Codex:%3A thread', 'Codex:%ZZ', 'Codex:%3', '', 'x'.repeat(257)]) {
    await assert.rejects(mcp.signIn('start', { ...opaque, providerThreadId: bad, server: 'docs' }), /Invalid sign-in/, bad);
  }
  await assert.rejects(mcp.signIn('complete', { ...opaque, threadId: 'thread:%3A%2', server: 'docs' }), /Invalid sign-in/);
});

test('a sign-in check asks T3 with an address no agent can take, and any refusal means not yet', async () => {
  const sent: any[] = [];
  let finished = false;
  const mcp = createMcpServers({ rpc: async (tag, payload) => {
    sent.push({ tag, payload });
    if (finished) return { signedInAt: '2026-01-01T00:00:00.000Z' };
    throw new Error(JSON.stringify({ _tag: 'ProviderMcpSignInError', detail: "That isn't an address." }));
  }, mcpTool: async () => ({}) });
  const target = { threadId: 't1', providerThreadId: 'p1', server: 'docs', callbackUrl: 'http://localhost/cb?code=IGNORED' };
  assert.deepEqual(await mcp.signIn('check', target), { signedIn: false, signedInAt: null });
  finished = true;
  assert.deepEqual(await mcp.signIn('check', target), { signedIn: true, signedInAt: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(sent.map((call) => [call.tag, call.payload.callbackUrl]), [['provider.mcpSignIn.complete', 'http://['], ['provider.mcpSignIn.complete', 'http://[']]);
  assert.throws(() => new URL('http://['), 'the probe must never parse as an address');
});

test('routes answer errors themselves, without echoing a secret T3 repeated', async () => {
  const sent: any[] = [];
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  try {
    const mcp = createMcpServers({ rpc: async (tag) => { if (tag === 'server.getSettings') return { mcpServers: {} }; throw new Error(`settings write failed near "${SECRET}"`); }, mcpTool: async () => ({}) });
    const routes = createMcpRoutes({ mcp, events: { emit: () => {} } as any, send: (_res, status, body: any) => { sent.push({ status, body }); }, readBody: async () => ({ url: 'https://docs.test', headers: { Authorization: { secret: SECRET } } }), requireJson: () => {} });
    assert.equal(await routes.handle({ method: 'PUT', headers: {} } as any, {} as any, new URL('http://x/api/mcp/servers/docs')), true);
    assert.equal(sent[0].status, 502);
    assert.equal(JSON.stringify(sent).includes(SECRET), false);
    assert.equal(sent[0].body.error, "T3 Code didn't save docs.");
    assert.deepEqual(logged, []);
    // A PUT whose body is null is refused rather than read as a removal.
    const nullRoutes = createMcpRoutes({ mcp, events: { emit: () => {} } as any, send: (_res, status, body: any) => { sent.push({ status, body }); }, readBody: async () => null, requireJson: () => {} });
    await nullRoutes.handle({ method: 'PUT', headers: {} } as any, {} as any, new URL('http://x/api/mcp/servers/docs'));
    assert.equal(sent.at(-1)!.status, 400);
  } finally { console.error = original; }
});

test('views and entries round-trip OAuth clients without their secret', () => {
  const entry = toT3Entry({ url: 'https://gmail.test/mcp', oauth: { clientId: 'client-1', clientSecret: { secret: SECRET } } });
  assert.deepEqual(entry.transport, { type: 'http', url: 'https://gmail.test/mcp', headers: [], oauth: { clientId: 'client-1', clientSecret: { value: SECRET, sensitive: true } } });
  assert.deepEqual(viewServer({ transport: { type: 'http', url: 'https://gmail.test/mcp', oauth: { clientId: 'client-1', clientSecret: { value: '', sensitive: true, valueRedacted: true } } } }),
    { enabled: true, url: 'https://gmail.test/mcp', headers: {}, oauth: { clientId: 'client-1', clientSecret: { stored: true } } });
  assert.throws(() => toT3Entry({ url: 'https://gmail.test/mcp', oauth: { clientId: 'client-1', clientSecret: { stored: true } } }), /No secret is stored/);
  // Typed or saved as plain text, a client secret is still only ever stored.
  assert.deepEqual((toT3Entry({ url: 'https://gmail.test/mcp', oauth: { clientId: 'client-1', clientSecret: SECRET } }).transport as any).oauth.clientSecret, { value: SECRET, sensitive: true });
  assert.deepEqual(viewServer({ transport: { type: 'http', url: 'https://gmail.test/mcp', oauth: { clientId: 'client-1', clientSecret: { value: SECRET, sensitive: false } } } }).oauth, { clientId: 'client-1', clientSecret: { stored: true } });
});

test('fleet sync pushes non-secret MCP definitions across online paired machines and preserves target secrets', async () => {
  const stores: Record<string, any> = {
    local: {
      mcpServers: {
        docs: { enabled: true, transport: { type: 'http', url: 'https://docs.test/mcp', headers: [{ name: 'Authorization', value: '', sensitive: true, valueRedacted: true }] } },
        public: { enabled: true, transport: { type: 'http', url: 'https://public.test/mcp', headers: [] } },
      },
    },
    'env-m5': {
      mcpServers: {
        docs: { enabled: true, transport: { type: 'http', url: 'https://docs.test/mcp', headers: [{ name: 'Authorization', value: '', sensitive: true, valueRedacted: true }] } },
      },
    },
    'env-vps': { mcpServers: {} },
  };
  const call = async (env: string | null | undefined, tag: string, payload: any) => {
    const key = !env || env === 'local' ? 'local' : env;
    if (tag === 'server.getSettings') return stores[key];
    if (tag === 'server.updateSettings') {
      Object.assign(stores[key].mcpServers, payload.patch.mcpServers);
      return stores[key];
    }
    if (tag === 'mcpGateway.servers') return { servers: [{ name: 'docs', signedIn: true }] };
    return {};
  };
  const mcp = createMcpServers({
    rpc: (tag, payload) => call('local', tag, payload),
    envRpc: call,
    mcpTool: async () => ({}),
    directMachines: async () => [
      { environmentId: 'env-nas', label: 'NAS', local: true, route: 'local', status: 'online' },
      { environmentId: 'env-m5', label: 'Air M5', local: false, route: 'direct', status: 'online' },
      { environmentId: 'env-vps', label: 'VPS', local: false, route: 'direct', status: 'online' },
    ],
  });

  const synced = await mcp.syncToFleet({});
  assert.equal(synced.results.length, 2);
  const m5Res = synced.results.find((r) => r.environmentId === 'env-m5')!;
  const vpsRes = synced.results.find((r) => r.environmentId === 'env-vps')!;
  // M5 already had the stored secret for docs -> kept intact, not flagged.
  assert.deepEqual(m5Res.needsSecrets, []);
  assert.equal(stores['env-m5'].mcpServers.docs.transport.headers[0].valueRedacted, true);
  assert.equal(stores['env-m5'].mcpServers.public.transport.url, 'https://public.test/mcp');
  // VPS didn't have docs' secret -> definition synced without empty secret, flagged in needsSecrets.
  assert.deepEqual(vpsRes.needsSecrets, ['docs']);
  assert.equal(stores['env-vps'].mcpServers.docs.transport.headers.length, 0);
  // Direct machine read returns writable: true + gateway info.
  const directRead = await mcp.linked('env-m5');
  assert.equal(directRead.writable, true);
  assert.equal((directRead as any).gateway.supported, true);
});

test('a proposed server is verified without saving, and a disabled one skips the handshake', async () => {
  const t3 = fakeT3({ mcpServers: { docs: { enabled: true, transport: { type: 'http', url: 'https://docs.test/mcp', headers: [{ name: 'Authorization', value: '', sensitive: true, valueRedacted: true }] } } } });
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  assert.deepEqual(await mcp.verify('off', { enabled: false, url: 'https://off.test/mcp' }),
    { supported: true, skipped: true, status: 'skipped', transport: 'none', toolCount: 0 });
  // A Bot's switch-only entry is valid without a transport and is never started.
  assert.deepEqual(await mcp.verify('docs', { enabled: false }, 'project-main'),
    { supported: true, skipped: true, status: 'skipped', transport: 'none', toolCount: 0 });
  // An edit that keeps the stored secret validates as a save would, and the secret never reaches the answer.
  assert.deepEqual(await mcp.verify('docs', { enabled: false, url: 'https://docs.test/mcp', headers: { Authorization: { stored: true } } }),
    { supported: true, skipped: true, status: 'skipped', transport: 'none', toolCount: 0 });
  assert.equal(JSON.stringify(t3.settings).includes('Authorization'), true, 'the fixture was not written by a verify');
  await assert.rejects(mcp.verify('docs', { enabled: false, url: 'https://docs.test/mcp', headers: { Other: { stored: true } } }), /No secret is stored for Other/);
  await assert.rejects(mcp.verify('Bad Name', { enabled: false, url: 'https://docs.test/mcp' }), /lowercase/);
  await assert.rejects(mcp.verify('docs', { enabled: false, url: 'ftp://docs.test/mcp' }), /http/);
});

test('a server for another machine is not probed from this one', async () => {
  const store = { mcpServers: {} };
  const mcp = createMcpServers({
    rpc: async (tag) => (tag === 'server.getSettings' ? store : {}),
    envRpc: async (_env, tag) => (tag === 'server.getSettings' ? store : {}),
    mcpTool: async () => ({}),
    directMachines: async () => [{ environmentId: 'env-nas', label: 'NAS', local: false, route: 'direct', status: 'online' }],
  });
  // A command that would fail here if it ran: it is that machine's, so it is only validated and skipped.
  const result = await mcp.verify('tool', { command: 'threebot-command-that-does-not-exist' }, undefined, 'env-nas');
  assert.equal(result.status, 'skipped');
  assert.match(String((result as any).message), /another machine/);
  await assert.rejects(mcp.verify('tool', { command: 'x', env: { TOKEN: { stored: true } } }, undefined, 'env-nas'), /No secret is stored/);
  // This machine's own environment id still runs the real handshake.
  const local = createMcpServers({ rpc: async (tag) => (tag === 'server.getSettings' ? store : {}), envRpc: async (_env, tag) => (tag === 'server.getSettings' ? store : {}), mcpTool: async () => ({}),
    directMachines: async () => [{ environmentId: 'env-mac', label: 'Mac', local: true, route: 'local', status: 'online' }] });
  await assert.rejects(local.verify('tool', { command: 'threebot-command-that-does-not-exist' }, undefined, 'env-mac'), /Couldn't start the command/);
});

test('the verify route stages the proposed input and answers without an MCP change event', async () => {
  const calls: any[] = [];
  const sent: any[] = [];
  const events: any[] = [];
  const mcp = { verify: async (name: string, input: any, projectId?: string) => { calls.push({ name, input, projectId }); return { supported: true, skipped: false, status: 'ok', transport: 'http', toolCount: 4, protocolVersion: '2025-06-18' }; } } as any;
  const routes = createMcpRoutes({ mcp, events: { emit: (name: string, payload: any) => events.push({ name, payload }) } as any,
    send: (_res, status, body: any) => { sent.push({ status, body }); }, readBody: async () => ({ name: 'docs', projectId: 'project-main', input: { url: 'https://docs.test/mcp' } }), requireJson: () => {} });
  assert.equal(await routes.handle({ method: 'POST', headers: {} } as any, {} as any, new URL('http://x/api/mcp/verify')), true);
  assert.deepEqual(calls, [{ name: 'docs', input: { url: 'https://docs.test/mcp' }, projectId: 'project-main' }]);
  assert.deepEqual(sent, [{ status: 200, body: { supported: true, skipped: false, status: 'ok', transport: 'http', toolCount: 4, protocolVersion: '2025-06-18' } }]);
  assert.deepEqual(events, []);
  // Input that isn't an object is refused before it reaches the MCP settings.
  const invalid = createMcpRoutes({ mcp, events: { emit: () => {} } as any, send: (_res, status, body: any) => { sent.push({ status, body }); },
    readBody: async () => ({ name: 'docs', input: null }), requireJson: () => {} });
  await invalid.handle({ method: 'POST', headers: {} } as any, {} as any, new URL('http://x/api/mcp/verify'));
  assert.equal(sent.at(-1)!.status, 400);
  // A refusal keeps its safe, actionable message and status.
  const failing = createMcpRoutes({ mcp: { verify: async () => { throw Object.assign(new Error('Couldn\'t reach the server. Check the URL.'), { status: 422 }); } } as any,
    events: { emit: () => {} } as any, send: (_res, status, body: any) => { sent.push({ status, body }); }, readBody: async () => ({ name: 'docs', input: { url: 'https://docs.test/mcp' } }), requireJson: () => {} });
  await failing.handle({ method: 'POST', headers: {} } as any, {} as any, new URL('http://x/api/mcp/verify'));
  assert.deepEqual(sent.at(-1), { status: 422, body: { error: "Couldn't reach the server. Check the URL." } });
});

const PNG_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SVG_ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=';

test("T3's gateway list reaches the app with its icons checked: only an image data URL passes", () => {
  assert.deepEqual(viewGatewayServer({ name: 'docs', summary: 'https://docs.test/mcp', signIn: 'signed-in', icon: PNG_ICON }), { name: 'docs', signIn: 'signed-in', icon: PNG_ICON });
  assert.deepEqual(viewGatewayServer({ name: 'wiki', signIn: 'signed-out', unavailable: 'labs-off', icon: SVG_ICON }), { name: 'wiki', signIn: 'signed-out', unavailable: 'labs-off', icon: SVG_ICON });
  for (const icon of ['https://evil.test/logo.png', 'javascript:alert(1)', 'data:text/html;base64,PHNjcmlwdD4=', 'data:image/svg+xml,<svg onload=alert(1)>', ' data:image/png;base64,AAAA', 42, null]) {
    assert.equal(viewGatewayServer({ name: 'docs', signIn: 'signed-out', icon })!.icon, undefined, String(icon));
  }
  // An older T3's fields map onto T3's `signIn`.
  assert.equal(viewGatewayServer({ name: 'a', signedIn: true })!.signIn, 'signed-in');
  assert.equal(viewGatewayServer({ name: 'a', signedInAt: '2026-01-01T00:00:00Z' })!.signIn, 'signed-in');
  assert.equal(viewGatewayServer({ name: 'a', signInRequired: false })!.signIn, 'no-sign-in');
  assert.equal(viewGatewayServer({ name: 'a' })!.signIn, 'signed-out');
  for (const raw of [null, 'docs', { name: 'BAD NAME' }, { name: 't3-code' }, { signIn: 'signed-in' }]) assert.equal(viewGatewayServer(raw), null);
  assert.deepEqual(viewServerIcons({ icons: { docs: PNG_ICON, wiki: 'https://evil.test/x.png', 'BAD NAME': PNG_ICON, mail: 'data:text/html,<b>' } }), { docs: PNG_ICON });
  assert.deepEqual(viewServerIcons(null), {});
});

test("a machine's MCP list carries T3's icons, and gateway sign-ins name the server as T3 asks", async () => {
  const t3 = fakeT3({ mcpServers: { docs: { enabled: true, transport: { type: 'http', url: 'https://docs.test/mcp', headers: [] } } } });
  const sent: { tag: string; payload: any }[] = [];
  const rpc = async (tag: string, payload: any) => {
    sent.push({ tag, payload });
    if (tag === 'mcpGateway.servers') return { enabled: false, servers: [{ name: 'docs', summary: 'https://docs.test/mcp', signIn: 'signed-out', unavailable: 'labs-off', icon: PNG_ICON }, { name: 'evil', signIn: 'signed-out', icon: 'javascript:alert(1)' }] };
    if (tag === 'mcpGateway.signIn.complete') return { signedInAt: '2026-01-01T00:00:00Z' };
    if (tag.startsWith('mcpGateway.sign')) return { authorizationUrl: 'https://auth.test/approve' };
    return t3.rpc(tag, payload);
  };
  const mcp = createMcpServers({ rpc, mcpTool: async () => ({}) });
  const list = await mcp.list();
  assert.deepEqual(list.icons, { docs: PNG_ICON });
  assert.deepEqual((list as any).gateway, { supported: true, enabled: false, servers: [{ name: 'docs', signIn: 'signed-out', unavailable: 'labs-off', icon: PNG_ICON }, { name: 'evil', signIn: 'signed-out' }] });
  await mcp.gatewaySignIn('start', { name: 'docs' });
  await mcp.gatewaySignIn('complete', { name: 'docs', callbackUrl: 'http://localhost:1/cb?code=x' });
  await mcp.gatewaySignIn('signOut', { name: 'docs' });
  assert.deepEqual(sent.filter((call) => call.tag.startsWith('mcpGateway.sign')).map((call) => [call.tag, call.payload.server]),
    [['mcpGateway.signIn.start', 'docs'], ['mcpGateway.signIn.complete', 'docs'], ['mcpGateway.signOut', 'docs']]);
});

test("icons come from T3 first; the gateway looks up only HTTP servers T3 found none for", async () => {
  const t3 = fakeT3({
    mcpServers: {
      docs: { enabled: true, transport: { type: 'http', url: 'https://docs.test/mcp', headers: [] } },
      gmail: { enabled: false, transport: { type: 'http', url: 'https://gmailmcp.googleapis.com/mcp/v1', headers: [] } },
      tracker: { enabled: true, transport: { type: 'stdio', command: 'npx', args: [], env: [] } },
    },
    projectSettingsOverrides: { 'project-main': { mcpServers: { printer: { enabled: true, transport: { type: 'http', url: 'https://printer.example.com/mcp', headers: [] } }, docs: { enabled: false } } } },
  });
  const asked: Record<string, string>[] = [];
  const rpc = async (tag: string, payload: any) => tag === 'mcpGateway.serverIcons' ? { icons: { docs: PNG_ICON, tracker: 'https://evil.test/x.png' } } : t3.rpc(tag, payload);
  const mcp = createMcpServers({ rpc, mcpTool: async () => ({}), resolveIcons: async (servers) => {
    asked.push(servers);
    return { gmail: SVG_ICON, printer: 'javascript:alert(1)', docs: SVG_ICON };
  } });
  assert.deepEqual(await mcp.icons(), { icons: { gmail: SVG_ICON, docs: PNG_ICON } });
  assert.deepEqual(asked, [{ gmail: 'https://gmailmcp.googleapis.com/mcp/v1', printer: 'https://printer.example.com/mcp' }]);
  // A T3 without the icons RPC still gets the gateway's; a gateway without a resolver answers T3's alone.
  const older = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}), resolveIcons: async () => ({ docs: PNG_ICON }) });
  assert.deepEqual(await older.icons(), { icons: { docs: PNG_ICON } });
  assert.deepEqual(await createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) }).icons(), { icons: {} });
});

test('the icons route answers the machine asked for, without an MCP change event', async () => {
  const sent: any[] = [];
  const events: any[] = [];
  const seen: (string | undefined)[] = [];
  const routes = createMcpRoutes({ mcp: { icons: async (environmentId?: string) => { seen.push(environmentId); return { icons: { docs: PNG_ICON } }; } } as any,
    events: { emit: (name: string) => events.push(name) } as any, send: (_res, status, body: any) => { sent.push({ status, body }); }, readBody: async () => ({}), requireJson: () => {} });
  assert.equal(await routes.handle({ method: 'GET', headers: {} } as any, {} as any, new URL('http://x/api/mcp/icons?environmentId=env-nas')), true);
  assert.deepEqual(seen, ['env-nas']);
  assert.deepEqual(sent, [{ status: 200, body: { icons: { docs: PNG_ICON } } }]);
  assert.deepEqual(events, []);
});

test("an icons request never waits long on a T3 that doesn't answer", async () => {
  const hang = new Promise(() => {});
  const mcp = createMcpServers({ rpc: async () => hang, mcpTool: async () => ({}), resolveIcons: async () => ({}) });
  const started = Date.now();
  assert.deepEqual(await mcp.icons(), { icons: {} });
  assert.ok(Date.now() - started < 6000, `answered in ${Date.now() - started} ms`);
});

test("a Bot's own list never shows the bot or executor servers Threebot writes for it", async () => {
  const t3 = fakeT3({ projectSettingsOverrides: { 'project-main': { mcpServers: {
    bot: { enabled: true, transport: { type: 'http', url: 'http://127.0.0.1:3000/mcp/bot', headers: [] } },
    executor: { enabled: true, transport: { type: 'http', url: 'https://app.executor.sh/mcp', headers: [] } },
    docs: { enabled: true, transport: { type: 'http', url: 'https://docs.test/mcp', headers: [] } },
  } } } });
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  const list = await mcp.list();
  assert.deepEqual(Object.keys(list.projects['project-main']), ['docs']);
  // Saving another server for the Bot keeps both of Threebot's own entries in T3.
  await mcp.saveProject('project-main', 'work', { url: 'https://work.test/mcp' });
  assert.deepEqual(Object.keys(t3.settings.projectSettingsOverrides['project-main'].mcpServers).sort(), ['bot', 'docs', 'executor', 'work']);
});

test("the my-browser server Threebot writes stays out of the list, one of the user's with that name doesn't", async () => {
  const entry = (url: string) => ({ 'my-browser': { enabled: true, transport: { type: 'http', url, headers: [] } } });
  const t3 = fakeT3({ projectSettingsOverrides: {
    ours: { mcpServers: entry('http://127.0.0.1:3000/mcp/browser') },
    theirs: { mcpServers: entry('http://127.0.0.1:3792/mcp') },
  } });
  const list = await createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) }).list();
  assert.deepEqual(Object.keys(list.projects.ours ?? {}), []);
  assert.deepEqual(Object.keys(list.projects.theirs!), ['my-browser']);
});

test('per-project gatewayServers forwards projectId, requires matching echo, and rejects invalid ids', async () => {
  const sent: { env?: string | null; tag: string; payload: any }[] = [];
  let reply: any = {};
  const call = async (env: string | null | undefined, tag: string, payload: any) => {
    sent.push({ env, tag, payload });
    return reply;
  };
  const mcp = createMcpServers({
    rpc: (tag, payload) => call('local', tag, payload),
    envRpc: call,
    mcpTool: async () => ({}),
  });

  // Matching projectId echoed by T3 -> returns project rows + projectId.
  reply = { enabled: true, projectId: 'project-alpha', servers: [{ name: 'work', signIn: 'signed-out', icon: PNG_ICON }] };
  assert.deepEqual(await mcp.gatewayServers('env-nas', 'project-alpha'), {
    supported: true,
    enabled: true,
    projectId: 'project-alpha',
    servers: [{ name: 'work', signIn: 'signed-out', icon: PNG_ICON }],
  });
  assert.deepEqual(sent.at(-1), { env: 'env-nas', tag: 'mcpGateway.servers', payload: { projectId: 'project-alpha' } });

  // Older T3 ignores projectId and omits it from response -> must NOT confuse environment servers with project rows.
  reply = { enabled: true, servers: [{ name: 'docs', signIn: 'signed-in' }] };
  assert.deepEqual(await mcp.gatewayServers(undefined, 'project-alpha'), { supported: false, servers: [] });

  // Mismatched projectId echoed by T3 -> rejected as unsupported.
  reply = { enabled: true, projectId: 'project-beta', servers: [{ name: 'work', signIn: 'signed-in' }] };
  assert.deepEqual(await mcp.gatewayServers(undefined, 'project-alpha'), { supported: false, servers: [] });

  // Without projectId -> omits projectId in payload and returns environment servers without requiring echo.
  reply = { enabled: true, servers: [{ name: 'docs', signIn: 'signed-in' }] };
  assert.deepEqual(await mcp.gatewayServers(undefined), { supported: true, enabled: true, servers: [{ name: 'docs', signIn: 'signed-in' }] });
  assert.deepEqual(sent.at(-1), { env: 'local', tag: 'mcpGateway.servers', payload: {} });
  assert.equal(Object.hasOwn(sent.at(-1)!.payload, 'projectId'), false);

  // Invalid projectId is refused before RPC.
  const countBefore = sent.length;
  for (const bad of ['', '../escape', 'bad/id', 'has space', 'x'.repeat(257), 123 as any, null as any]) {
    await assert.rejects(mcp.gatewayServers(undefined, bad), { status: 400, message: /Invalid project/ });
  }
  assert.equal(sent.length, countBefore, 'invalid projectId must never reach T3 RPC');

  // Route forwards ?projectId and ?environmentId and rejects bad ?projectId with 400.
  const responses: { status: number; body: any }[] = [];
  const routes = createMcpRoutes({
    mcp,
    events: { emit: () => {} } as any,
    send: (_res, status, body) => { responses.push({ status, body }); },
    readBody: async () => ({}),
    requireJson: () => {},
  });
  reply = { enabled: true, projectId: 'project-alpha', servers: [{ name: 'work', signIn: 'signed-in' }] };
  await routes.handle({ method: 'GET', headers: {} } as any, {} as any, new URL('http://x/api/mcp/gateway?environmentId=env-nas&projectId=project-alpha'));
  assert.deepEqual(responses.at(-1), { status: 200, body: { supported: true, enabled: true, projectId: 'project-alpha', servers: [{ name: 'work', signIn: 'signed-in' }] } });
  await routes.handle({ method: 'GET', headers: {} } as any, {} as any, new URL('http://x/api/mcp/gateway?projectId=bad%2Fid'));
  assert.equal(responses.at(-1)!.status, 400);
  await routes.handle({ method: 'GET', headers: {} } as any, {} as any, new URL('http://x/api/mcp/gateway?projectId='));
  assert.equal(responses.at(-1)!.status, 400);
});

test('gatewaySignIn forwards projectId when given, omits it when not, and rejects invalid ids', async () => {
  const sent: { env?: string | null; tag: string; payload: any }[] = [];
  const call = async (env: string | null | undefined, tag: string, payload: any) => {
    sent.push({ env, tag, payload });
    if (tag === 'mcpGateway.signIn.start') return { authorizationUrl: 'https://auth.test/approve' };
    if (tag === 'mcpGateway.signIn.complete') return { signedInAt: '2026-12-16T00:00:00Z' };
    return {};
  };
  const mcp = createMcpServers({
    rpc: (tag, payload) => call('local', tag, payload),
    envRpc: call,
    mcpTool: async () => ({}),
  });

  // With projectId: forwarded on start, complete, and signOut.
  await mcp.gatewaySignIn('start', { name: 'work', projectId: 'project-alpha' });
  await mcp.gatewaySignIn('complete', { name: 'work', projectId: 'project-alpha', callbackUrl: 'http://localhost:1234/cb?code=1' });
  await mcp.gatewaySignIn('signOut', { name: 'work', projectId: 'project-alpha' });
  assert.deepEqual(sent.map((c) => [c.tag, c.payload]), [
    ['mcpGateway.signIn.start', { server: 'work', name: 'work', projectId: 'project-alpha' }],
    ['mcpGateway.signIn.complete', { server: 'work', name: 'work', projectId: 'project-alpha', callbackUrl: 'http://localhost:1234/cb?code=1' }],
    ['mcpGateway.signOut', { server: 'work', name: 'work', projectId: 'project-alpha' }],
  ]);

  // Without projectId: key is omitted from RPC payload.
  sent.length = 0;
  await mcp.gatewaySignIn('start', { name: 'docs' });
  await mcp.gatewaySignIn('complete', { name: 'docs', callbackUrl: 'http://localhost:1234/cb?code=2' });
  await mcp.gatewaySignIn('signOut', { name: 'docs' });
  for (const callEntry of sent) {
    assert.equal(Object.hasOwn(callEntry.payload, 'projectId'), false, `${callEntry.tag} must omit projectId when not given`);
  }

  // Invalid projectId is rejected before RPC.
  sent.length = 0;
  for (const step of ['start', 'complete', 'signOut'] as const) {
    for (const bad of ['', '../x', 'a/b', 'x'.repeat(257), 42, null]) {
      await assert.rejects(
        mcp.gatewaySignIn(step, { name: 'work', projectId: bad, callbackUrl: 'http://localhost:1234/cb?code=3' }),
        { status: 400, message: /Invalid project/ },
      );
    }
  }
  assert.equal(sent.length, 0, 'invalid projectId must never reach T3 RPC');

  // Routes forward projectId from body and reject bad projectId with 400.
  const responses: { status: number; body: any }[] = [];
  let reqBody: any = {};
  const routes = createMcpRoutes({
    mcp,
    events: { emit: () => {} } as any,
    send: (_res, status, body) => { responses.push({ status, body }); },
    readBody: async () => reqBody,
    requireJson: () => {},
  });
  reqBody = { name: 'work', projectId: 'project-alpha', callbackUrl: 'http://localhost:1234/cb?code=4' };
  for (const seg of ['start', 'complete', 'sign-out']) {
    await routes.handle({ method: 'POST', headers: {} } as any, {} as any, new URL(`http://x/api/mcp/gateway/${seg}?environmentId=env-nas`));
    assert.equal(responses.at(-1)!.status, 200);
  }
  assert.deepEqual(sent.map((c) => [c.env, c.tag, c.payload.projectId]), [
    ['env-nas', 'mcpGateway.signIn.start', 'project-alpha'],
    ['env-nas', 'mcpGateway.signIn.complete', 'project-alpha'],
    ['env-nas', 'mcpGateway.signOut', 'project-alpha'],
  ]);
  reqBody = { name: 'work', projectId: 'bad/project' };
  await routes.handle({ method: 'POST', headers: {} } as any, {} as any, new URL('http://x/api/mcp/gateway/start'));
  assert.equal(responses.at(-1)!.status, 400);
});
