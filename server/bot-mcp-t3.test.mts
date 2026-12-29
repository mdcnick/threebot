import assert from "node:assert/strict";
import { test } from "node:test";
import { clearBotMcpViaT3, isOurBrowserServer, probeT3McpSupport, supportsMcpSettings, syncBotMcpViaT3, t3HttpEntry, type SettingsPool } from "./bot-mcp-t3.mts";

/** A T3 whose settings live in memory; secrets come back redacted, as T3 answers them. */
function fakeT3(initial: any, { failUpdate = false } = {}) {
  let settings = structuredClone(initial);
  const calls: Array<{ environmentId: string | null | undefined; tag: string; payload: any }> = [];
  const redact = (value: any): any => JSON.parse(JSON.stringify(value, (key, v) => (v && typeof v === "object" && v.sensitive === true && "value" in v ? { ...v, value: "", valueRedacted: true } : v)));
  const pool: SettingsPool = {
    call: async <T,>(environmentId: string | null | undefined, tag: string, payload: object = {}) => {
      calls.push({ environmentId, tag, payload });
      if (tag === "server.getSettings") {
        if (settings === "throw") throw new Error("unknown method");
        return redact(settings) as T;
      }
      if (tag === "server.getConfig") return null as T;
      if (tag === "server.updateSettings") {
        if (failUpdate) throw new Error("bad value Bearer tok-secret");
        const patch = (payload as any).patch;
        for (const [id, entry] of Object.entries(patch.projectSettingsOverrides ?? {})) {
          settings.projectSettingsOverrides = { ...(settings.projectSettingsOverrides ?? {}), [id]: entry };
        }
        return redact(settings) as T;
      }
      throw new Error(`unexpected ${tag}`);
    },
  };
  return { pool, calls, settings: () => settings };
}

test("older T3 Code without mcpServers keeps the legacy dotfiles", async () => {
  const t3 = fakeT3({ defaultModel: null });
  const result = await syncBotMcpViaT3({ pool: t3.pool, environmentId: "env-nas", projectId: "p1", botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botToken: "tok" });
  assert.deepEqual(result, { managedByT3: false });
  assert.equal(t3.calls.some((c) => c.tag === "server.updateSettings"), false);
  assert.equal(supportsMcpSettings({ mcpServers: {} }), true);
  assert.equal(supportsMcpSettings({}), false);
});

test("an unreadable T3 also falls back to the dotfiles", async () => {
  const t3 = fakeT3("throw");
  assert.deepEqual(await syncBotMcpViaT3({ pool: t3.pool, environmentId: null, projectId: "p1", botMcpUrl: "http://x/mcp/bot", botToken: "tok" }), { managedByT3: false });
});

test("registers bot and executor in the project's overrides, with credentials sensitive, keeping the user's servers", async () => {
  const t3 = fakeT3({
    mcpServers: { github: { enabled: true, transport: { type: "http", url: "https://gh", headers: [] } } },
    projectSettingsOverrides: {
      p1: { someSetting: 1, mcpServers: { mine: { enabled: true, transport: { type: "stdio", command: "x", env: [{ name: "KEY", value: "k", sensitive: true }] } } } },
      p2: { mcpServers: { other: { enabled: false } } },
    },
  });
  const result = await syncBotMcpViaT3({
    pool: t3.pool, environmentId: "env-nas", projectId: "p1",
    botMcpUrl: "https://air.ts.net/mcp/bot", botToken: "tok-secret",
    executor: { type: "http", url: "https://executor.sh/mcp", headers: { Authorization: "Bearer exec-secret", "X-Executor-Organization": "org-1" } },
  });
  assert.equal(result.managedByT3, true);
  assert.equal(result.managedByT3 && result.changed, true);
  const update = t3.calls.find((c) => c.tag === "server.updateSettings")!;
  assert.equal(update.environmentId, "env-nas");
  const p1 = update.payload.patch.projectSettingsOverrides.p1;
  assert.equal(p1.someSetting, 1, "the rest of the project's entry goes back as read");
  assert.deepEqual(p1.mcpServers.mine.transport.env, [{ name: "KEY", value: "", sensitive: true, valueRedacted: true }], "redacted secrets stay stored");
  assert.deepEqual(p1.mcpServers.bot, { enabled: true, transport: { type: "http", url: "https://air.ts.net/mcp/bot", headers: [{ name: "Authorization", value: "Bearer tok-secret", sensitive: true }] } });
  assert.deepEqual(p1.mcpServers.executor.transport.headers, [
    { name: "Authorization", value: "Bearer exec-secret", sensitive: true },
    { name: "X-Executor-Organization", value: "org-1", sensitive: false },
  ]);
  assert.equal(update.payload.patch.projectSettingsOverrides.p2, undefined, "other projects aren't sent");
  assert.equal(update.payload.patch.mcpServers, undefined, "global servers aren't touched");
});

test("a matching fingerprint skips the write; a changed token or removed executor writes again", async () => {
  const t3 = fakeT3({ mcpServers: {}, projectSettingsOverrides: {} });
  const base = { pool: t3.pool, environmentId: "local", projectId: "p1", botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botToken: "tok-1", executor: { url: "https://executor.sh/mcp", headers: { Authorization: "Bearer e" } } };
  const first = await syncBotMcpViaT3(base);
  assert.ok(first.managedByT3);
  const again = await syncBotMcpViaT3({ ...base, previousFingerprint: first.fingerprint });
  assert.deepEqual(again, { managedByT3: true, changed: false, fingerprint: first.fingerprint });
  assert.equal(t3.calls.filter((c) => c.tag === "server.updateSettings").length, 1);

  const rotated = await syncBotMcpViaT3({ ...base, botToken: "tok-2", previousFingerprint: first.fingerprint });
  assert.ok(rotated.managedByT3 && rotated.changed && rotated.fingerprint !== first.fingerprint);

  const noExecutor = await syncBotMcpViaT3({ ...base, botToken: "tok-2", executor: null, previousFingerprint: rotated.managedByT3 ? rotated.fingerprint : null });
  assert.ok(noExecutor.managedByT3 && noExecutor.changed);
  assert.deepEqual(Object.keys(t3.settings().projectSettingsOverrides.p1.mcpServers), ["bot"], "a stale executor is removed");

  // Someone removed the entry in T3 by hand: the fingerprint alone doesn't skip the write.
  delete t3.settings().projectSettingsOverrides.p1.mcpServers.bot;
  const restored = await syncBotMcpViaT3({ ...base, botToken: "tok-2", executor: null, previousFingerprint: noExecutor.managedByT3 ? noExecutor.fingerprint : null });
  assert.ok(restored.managedByT3 && restored.changed);
  assert.ok(t3.settings().projectSettingsOverrides.p1.mcpServers.bot);
});

test("a failed save never echoes the token", async () => {
  const t3 = fakeT3({ mcpServers: {} }, { failUpdate: true });
  await assert.rejects(
    syncBotMcpViaT3({ pool: t3.pool, environmentId: "local", projectId: "p1", botMcpUrl: "http://x/mcp/bot", botToken: "tok-secret" }),
    (error: Error & { status?: number }) => error.status === 502 && !error.message.includes("tok-secret"),
  );
});

test("rejects invalid input before calling T3", async () => {
  const t3 = fakeT3({ mcpServers: {} });
  await assert.rejects(syncBotMcpViaT3({ pool: t3.pool, environmentId: null, projectId: "../x y", botMcpUrl: "http://x", botToken: "t" }), /Invalid project/);
  await assert.rejects(syncBotMcpViaT3({ pool: t3.pool, environmentId: null, projectId: "p", botMcpUrl: "ftp://x", botToken: "t" }), /http/);
  await assert.rejects(syncBotMcpViaT3({ pool: t3.pool, environmentId: null, projectId: "p", botMcpUrl: "http://x", botToken: "" }), /token/);
  assert.equal(t3.calls.length, 0);
});

test("clearBotMcpViaT3 removes only the Bot's servers (and respects an explicit server subset or matchBotUrl)", async () => {
  const t3 = fakeT3({ mcpServers: {}, projectSettingsOverrides: { p1: { mcpServers: { bot: t3HttpEntry({ url: "http://x", headers: { Authorization: "Bearer t" } }), executor: { enabled: true }, mine: { enabled: true } } } } });
  assert.equal(await clearBotMcpViaT3({ pool: t3.pool, environmentId: "env-nas", projectId: "p1", servers: ["bot"], matchBotUrl: "http://other" }), true);
  assert.deepEqual(Object.keys(t3.settings().projectSettingsOverrides.p1.mcpServers).sort(), ["bot", "executor", "mine"], "non-matching matchBotUrl preserves user-owned bot server even when bot was previously registered");
  assert.equal(await clearBotMcpViaT3({ pool: t3.pool, environmentId: "env-nas", projectId: "p1", servers: [], matchBotUrl: "http://x" }), true);
  assert.deepEqual(Object.keys(t3.settings().projectSettingsOverrides.p1.mcpServers).sort(), ["executor", "mine"], "matching matchBotUrl removes Threebot's bot server even when marker was cleared");
  assert.equal(await clearBotMcpViaT3({ pool: t3.pool, environmentId: "env-nas", projectId: "p1" }), true);
  assert.deepEqual(Object.keys(t3.settings().projectSettingsOverrides.p1.mcpServers), ["mine"]);
  // Nothing left to remove: no second write.
  assert.equal(await clearBotMcpViaT3({ pool: t3.pool, environmentId: "env-nas", projectId: "p1" }), true);
  assert.equal(t3.calls.filter((c) => c.tag === "server.updateSettings").length, 2);
  assert.equal(await clearBotMcpViaT3({ pool: fakeT3({}).pool, environmentId: null, projectId: "p1" }), false);
});

test("probeT3McpSupport distinguishes modern T3, older T3, and unreachable T3", async () => {
  assert.equal(await probeT3McpSupport({ pool: fakeT3({ mcpServers: {} }).pool, environmentId: "local" }), true);
  assert.equal(await probeT3McpSupport({ pool: fakeT3({ defaultModel: null }).pool, environmentId: "local" }), false);
  assert.equal(await probeT3McpSupport({ pool: fakeT3("throw").pool, environmentId: "local" }), null);
});

const BROWSER_URL = "http://127.0.0.1:3780/mcp/browser";
const BROWSER = { type: "http", url: BROWSER_URL, headers: { Authorization: "Bearer tok" } };
const FOREIGN = { enabled: true, transport: { type: "http", url: "http://127.0.0.1:3792/mcp", headers: [] } };

function browserT3(servers: Record<string, unknown>) {
  const t3 = fakeT3({ mcpServers: {}, projectSettingsOverrides: { p1: { mcpServers: servers } } });
  const sync = async (more: { browser?: typeof BROWSER | null; previousFingerprint?: string } = {}) => {
    const result = await syncBotMcpViaT3({ pool: t3.pool, environmentId: "local", projectId: "p1", botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botToken: "tok", ...more });
    assert.ok(result.managedByT3);
    return result;
  };
  return {
    sync,
    servers: () => t3.settings().projectSettingsOverrides.p1.mcpServers,
    writes: () => t3.calls.filter((call) => call.tag === "server.updateSettings").length,
    clear: () => clearBotMcpViaT3({ pool: t3.pool, environmentId: "local", projectId: "p1" }),
  };
}

test("only a loopback /mcp/browser entry is ours, whatever its port", () => {
  const http = (url: string) => ({ transport: { type: "http", url } });
  for (const url of [BROWSER_URL, "http://localhost:9/mcp/browser", "http://[::1]:3780/mcp/browser"]) assert.equal(isOurBrowserServer(http(url)), true, url);
  for (const url of ["http://127.0.0.1:3780/mcp", "https://127.0.0.1/mcp/browser", "http://10.0.0.2/mcp/browser", "nonsense"]) assert.equal(isOurBrowserServer(http(url)), false, url);
  assert.equal(isOurBrowserServer({ transport: { type: "stdio", url: BROWSER_URL } }), false);
  assert.equal(isOurBrowserServer(undefined), false);
});

test("the user's own `browser` and `my-browser` servers survive syncing, removing and clearing", async () => {
  const t3 = browserT3({ browser: FOREIGN, "my-browser": FOREIGN });
  const plain = await t3.sync();
  assert.equal((await t3.sync({ browser: null })).fingerprint, plain.fingerprint);
  const conflict = await t3.sync({ browser: BROWSER });
  assert.equal(conflict.browserConflict, true);
  const writes = t3.writes();
  assert.equal((await t3.sync({ browser: BROWSER, previousFingerprint: conflict.fingerprint })).browserConflict, true);
  assert.equal(t3.writes(), writes, "a standing conflict isn't written again");
  await t3.sync({ browser: null });
  await t3.clear();
  assert.deepEqual(t3.servers(), { browser: FOREIGN, "my-browser": FOREIGN });
});

test("my-browser is registered, left alone while unchanged, follows the port and is removed", async () => {
  const t3 = browserT3({ "my-browser": { enabled: true, transport: { type: "http", url: "http://127.0.0.1:9999/mcp/browser", headers: [] } } });
  const without = await browserT3({}).sync();
  const first = await t3.sync({ browser: BROWSER });
  assert.equal(first.browserConflict, undefined);
  assert.notEqual(first.fingerprint, without.fingerprint);
  assert.equal(t3.servers()["my-browser"].transport.url, BROWSER_URL);
  assert.equal(t3.servers()["my-browser"].transport.headers[0].sensitive, true);
  assert.equal((await t3.sync({ browser: BROWSER, previousFingerprint: first.fingerprint })).changed, false);
  const gone = await t3.sync({ browser: null, previousFingerprint: first.fingerprint });
  assert.equal(gone.fingerprint, without.fingerprint, "a Bot without it keeps the digest it always had");
  assert.ok(!("my-browser" in t3.servers()));
  await t3.sync({ browser: BROWSER });
  await t3.clear();
  assert.deepEqual(t3.servers(), {});
});

test("an undecided my-browser is left as T3 has it", async () => {
  const t3 = browserT3({});
  const first = await t3.sync({ browser: BROWSER });
  await t3.sync({ previousFingerprint: first.fingerprint });
  assert.equal(t3.servers()["my-browser"].transport.url, BROWSER_URL);
});
