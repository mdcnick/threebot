import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, readlink, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CONFIG_FILES, T3_MANAGED_MCP_FILE, undoAdoptionFiles, type AdoptedBot } from "./adopted-bots.mts";
import { createBotWorkspace, type BotWorkspaceDeps } from "./bot-workspace.mts";
import { antigravityBridgeStatus, antigravityBridgeStatusLines, antigravityConfigPath, BRIDGE_COMMAND_MISSING, installAntigravityBridge, isThreebotBridgeEntry, pruneT3AntigravityBridge, syncT3AntigravityBridge, uninstallAntigravityBridge } from "./harness-bridge.mts";

async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), "threebot-harness-bridge-"));
  const configPath = path.join(home, ".gemini", "config", "mcp_config.json");
  const bridgePath = path.join(home, "repo", "server", "threebot-mcp-bridge.mts");
  await mkdir(path.dirname(configPath), { recursive: true });
  await mkdir(path.dirname(bridgePath), { recursive: true });
  await writeFile(bridgePath, "// bridge\n");
  await writeFile(configPath, JSON.stringify({ mcpServers: { other: { command: "other" } }, keep: true }, null, 2));
  return { home, configPath, bridgePath };
}

test("the Antigravity bridge installer merges, backs up and is idempotent", async () => {
  const { home, configPath, bridgePath } = await fixture();
  assert.equal(antigravityConfigPath({ home }), configPath);
  const before = await antigravityBridgeStatus({ home, bridgePath });
  assert.equal(before.installed, false);
  assert.deepEqual(before.otherServers, ["other"]);

  const installed = await installAntigravityBridge({ home, bridgePath, now: new Date("2026-11-09T12:00:00Z") });
  assert.equal(installed.changed, true);
  assert.equal(installed.status.installed, true);
  assert.ok(installed.backup);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(config.mcpServers.threebot, { command: "node", args: [bridgePath] });
  assert.deepEqual(config.mcpServers.other, { command: "other" });
  assert.equal(config.keep, true);

  const again = await installAntigravityBridge({ home, bridgePath });
  assert.equal(again.changed, false);
  assert.equal(again.backup, null);
});

test("uninstall removes only the Threebot entry", async () => {
  const { home, configPath, bridgePath } = await fixture();
  await installAntigravityBridge({ home, bridgePath });
  const removed = await uninstallAntigravityBridge({ home, bridgePath });
  assert.equal(removed.changed, true);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.mcpServers.threebot, undefined);
  assert.deepEqual(config.mcpServers.other, { command: "other" });
  const status = await antigravityBridgeStatus({ home, bridgePath });
  assert.equal(status.installed, false);
});

test("a malformed Antigravity config is refused instead of overwritten", async () => {
  const { home, configPath, bridgePath } = await fixture();
  await writeFile(configPath, "{ not json");
  await assert.rejects(() => installAntigravityBridge({ home, bridgePath }), /not valid JSON/u);
  assert.equal(await readFile(configPath, "utf8"), "{ not json");
});

test("GEMINI_HOME in the environment does not override an explicit home directory", () => {
  const envWithGemini = { GEMINI_HOME: "/env/gemini" } as NodeJS.ProcessEnv;
  assert.equal(
    antigravityConfigPath({ home: "/custom/home", env: envWithGemini }),
    path.join("/custom/home", ".gemini", "config", "mcp_config.json")
  );
  assert.equal(
    antigravityConfigPath({ env: envWithGemini }),
    path.join("/env/gemini", "config", "mcp_config.json")
  );
});

async function t3Fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-t3-antigravity-"));
  const t3StateDir = path.join(root, "t3", "userdata");
  const userHome = path.join(root, "home");
  const profile = (name: string) => path.join(t3StateDir, "providers", "antigravity", name, "config", "mcp_config.json");
  const options = { t3StateDir, userHome, bridgePath: "/opt/threebot/server/threebot-mcp-bridge.mts", command: "/usr/local/bin/node" };
  const bridge = { command: options.command, args: [options.bridgePath] };
  const read = async (file: string) => JSON.parse(await readFile(file, "utf8"));
  return { root, t3StateDir, userHome, profile, options, bridge, read };
}

test("the gateway puts the bridge in each T3 Antigravity profile, keeping other servers, idempotently", async () => {
  const { root, profile, options, bridge, read } = await t3Fixture();
  await mkdir(path.dirname(profile("a")), { recursive: true });
  await writeFile(profile("a"), JSON.stringify({ mcpServers: { hermes: { command: "python3" } } }));
  await mkdir(path.join(path.dirname(profile("b")), ".."), { recursive: true });

  const first = await syncT3AntigravityBridge(options);
  assert.deepEqual(first, { changed: [profile("a"), profile("b")], failed: [] });
  assert.deepEqual(await read(profile("a")), { mcpServers: { hermes: { command: "python3" }, threebot: bridge } });
  assert.deepEqual(await read(profile("b")), { mcpServers: { threebot: bridge } });
  assert.doesNotMatch(await readFile(profile("a"), "utf8"), /Bearer|token/iu);

  assert.deepEqual(await syncT3AntigravityBridge(options), { changed: [], failed: [] });
  // A moved install or Node is picked up on the next sync.
  const moved = await syncT3AntigravityBridge({ ...options, bridgePath: "/new/threebot-mcp-bridge.mts" });
  assert.deepEqual(moved.changed, [profile("a"), profile("b")]);
  await rm(root, { recursive: true, force: true });
});

test("the gateway replaces a versioned Node command with the stable PATH entry", async (t) => {
  const { root, t3StateDir, profile, read } = await t3Fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const kegBin = path.join(root, "Cellar", "node", "26.0.0", "bin");
  const node = process.platform === "win32" ? "node.exe" : "node";
  const kegNode = path.join(kegBin, node);
  const configPath = profile("default");
  await mkdir(kegBin, { recursive: true });
  await writeFile(kegNode, "");
  await symlink(kegBin, bin, "junction");
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({ mcpServers: { threebot: { command: kegNode } } }));

  const { execPath, env } = process;
  t.after(() => { process.execPath = execPath; process.env = env; });
  process.execPath = kegNode;
  process.env = { ...env, PATH: bin, T3_STATE_DIR: t3StateDir, THREEBOT_ALLOW_GLOBAL_CONFIG: "0" };
  const botsRoot = path.join(root, "bots");
  const workspace = createBotWorkspace({
    here: root, dataRoot: root, appDir: root, botsRoot, vaultKeyFile: path.join(root, "vault.key"),
    botMcpUrl: "http://127.0.0.1/mcp/bot", botMcpToken: "test-token",
    db: { getMeta: (_key: string): string | null => null }, executorLabOn: async (): Promise<boolean> => false,
  } as BotWorkspaceDeps);
  const botDir = path.join(botsRoot, "example");
  await mkdir(botDir, { recursive: true });
  const expected = {
    command: path.join(bin, node), args: [path.join(root, "threebot-mcp-bridge.mjs")],
  };
  await workspace.writeMcpConfig(botDir, "example");
  assert.deepEqual((await read(configPath)).mcpServers.threebot, expected);

  const newKegBin = path.join(root, "Cellar", "node", "26.1.0", "bin");
  await mkdir(newKegBin, { recursive: true });
  await writeFile(path.join(newKegBin, node), "");
  await rm(bin, { recursive: true });
  await symlink(newKegBin, bin, "junction");
  await rm(kegNode);
  await workspace.writeMcpConfig(botDir, "example");
  assert.deepEqual((await read(configPath)).mcpServers.threebot, expected);
});

test("a profile linked to ~/.gemini is written through the link, and an empty one is linked like T3 does", { skip: process.platform === "win32" }, async () => {
  const { root, userHome, profile, options, bridge, read } = await t3Fixture();
  const userConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
  await mkdir(path.dirname(userConfig), { recursive: true });
  await writeFile(userConfig, JSON.stringify({ mcpServers: { unity: { serverUrl: "http://127.0.0.1:8080/mcp" } } }));
  await mkdir(path.dirname(profile("linked")), { recursive: true });
  await symlink(userConfig, profile("linked"));
  await mkdir(path.dirname(profile("empty")), { recursive: true });
  await writeFile(profile("empty"), "");

  const result = await syncT3AntigravityBridge(options);
  assert.equal(result.changed.length, 1);
  assert.equal((await lstat(profile("linked"))).isSymbolicLink(), true);
  assert.equal(await readlink(profile("empty")), userConfig);
  assert.deepEqual(await read(userConfig), { mcpServers: { unity: { serverUrl: "http://127.0.0.1:8080/mcp" }, threebot: bridge } });
  await rm(root, { recursive: true, force: true });
});

test("a global ~/.gemini entry that still runs the TypeScript bridge moves to the .mjs; any other is left alone", async () => {
  const { root, userHome, options, bridge, read } = await t3Fixture();
  const userConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
  await mkdir(path.dirname(userConfig), { recursive: true });
  await writeFile(userConfig, JSON.stringify({ mcpServers: { threebot: { command: "node", args: ["/old/server/threebot-mcp-bridge.mts"] }, other: { command: "x" } } }));
  const result = await syncT3AntigravityBridge(options);
  assert.equal(result.changed.length, 1);
  assert.deepEqual((await read(userConfig)).mcpServers, { threebot: bridge, other: { command: "x" } });
  // Already migrated, or pointing somewhere of the user's own: untouched.
  assert.deepEqual(await syncT3AntigravityBridge(options), { changed: [], failed: [] });
  await writeFile(userConfig, JSON.stringify({ mcpServers: { threebot: { command: "node", args: ["/custom/bridge.js"] } } }));
  assert.deepEqual(await syncT3AntigravityBridge(options), { changed: [], failed: [] });
  await rm(root, { recursive: true, force: true });
});

test("no T3 Antigravity profile means nothing is written, and a broken file is left alone", async () => {
  const { root, profile, options } = await t3Fixture();
  assert.deepEqual(await syncT3AntigravityBridge(options), { changed: [], failed: [] });
  await mkdir(path.dirname(profile("bad")), { recursive: true });
  await writeFile(profile("bad"), "{ nope");
  // Windows needs elevation for file symlinks.
  const posix = process.platform !== "win32";
  if (posix) {
    await mkdir(path.dirname(profile("dangling")), { recursive: true });
    await symlink(path.join(root, "gone.json"), profile("dangling"));
  }
  await mkdir(path.dirname(profile("good")), { recursive: true });
  await writeFile(profile("good"), "{}");
  // One broken profile never stops the others.
  assert.deepEqual(await syncT3AntigravityBridge(options), { changed: [profile("good")], failed: [...(posix ? [profile("dangling")] : []), profile("bad")] });
  assert.equal(await readFile(profile("bad"), "utf8"), "{ nope");
  await rm(root, { recursive: true, force: true });
});

async function entryFixture(command: string) {
  const { home, configPath, bridgePath } = await fixture();
  await writeFile(configPath, JSON.stringify({ mcpServers: { threebot: { command, args: [bridgePath] } } }));
  return { home, configPath, bridgePath };
}

test("status reports the command the installed entry runs and whether it resolves", async () => {
  const { home } = await fixture();
  const bridgePath = path.join(home, "bridge.mjs");
  const missing = await antigravityBridgeStatus({ home, bridgePath });
  assert.equal(missing.command, null);
  assert.equal(missing.commandResolves, false);

  const installed = await installAntigravityBridge({ home, bridgePath, command: process.execPath });
  assert.equal(installed.status.command, process.execPath);
  assert.equal(installed.status.commandResolves, true);
});

test("an absolute command that no longer exists is flagged, and install heals it", async () => {
  const { home, bridgePath } = await fixture();
  const keg = path.join(home, "Cellar", "node", "26.0.0", "bin", "node");
  const { configPath } = await entryFixture(keg);
  const status = await antigravityBridgeStatus({ home, env: { PATH: "" }, configPath, bridgePath });
  assert.equal(status.command, keg);
  assert.equal(status.commandResolves, false);
  assert.deepEqual(antigravityBridgeStatusLines(status), [
    `Command: ${keg}`,
    'Status: installed, but the command no longer exists — run "threebot bridge install" to point it at this node.',
  ]);

  const healed = await installAntigravityBridge({ home, configPath, bridgePath, command: process.execPath });
  assert.equal(healed.changed, true);
  assert.equal(healed.status.command, process.execPath);
  assert.equal(healed.status.commandResolves, true);
  assert.deepEqual(antigravityBridgeStatusLines(healed.status), [`Command: ${process.execPath}`, "Status: installed"]);
});

test("a bare command is looked up on the injected PATH", async () => {
  const { home, bridgePath } = await fixture();
  const bin = path.join(home, "bin");
  const name = process.platform === "win32" ? "node.exe" : "node";
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, name), "");

  const { configPath } = await entryFixture("node");
  const found = await antigravityBridgeStatus({ home, env: { PATH: bin }, configPath, bridgePath });
  assert.equal(found.command, "node");
  assert.equal(found.commandResolves, true);

  const absent = await antigravityBridgeStatus({ home, env: { PATH: path.join(home, "empty") }, configPath, bridgePath });
  assert.equal(absent.commandResolves, false);
  assert.deepEqual(antigravityBridgeStatusLines(absent), ["Command: node", BRIDGE_COMMAND_MISSING]);
});

test("status lines name the command and keep the plain status when nothing is wrong", async () => {
  const { home, bridgePath } = await fixture();
  const status = await antigravityBridgeStatus({ home, bridgePath });
  assert.deepEqual(antigravityBridgeStatusLines(status), ["Status: not installed"]);
  assert.deepEqual(
    antigravityBridgeStatusLines({ ...status, installed: true, command: "node", commandResolves: true }),
    ["Command: node", "Status: installed"]
  );
  assert.deepEqual(antigravityBridgeStatusLines({ ...status, installed: false, bridgeExists: false }), ["Status: not installed (bridge file missing)"]);
});

test("isThreebotBridgeEntry matches only exact Threebot stdio bridge invocations", () => {
  assert.equal(isThreebotBridgeEntry({ command: "node", args: ["/opt/threebot/server/threebot-mcp-bridge.mjs"] }), true);
  assert.equal(isThreebotBridgeEntry({ command: "node", args: ["/opt/threebot/server/threebot-mcp-bridge.mts"] }), true);
  assert.equal(isThreebotBridgeEntry({ command: "node.exe", args: ["C:\\threebot\\server\\threebot-mcp-bridge.mjs"] }), true);
  assert.equal(isThreebotBridgeEntry({ command: "node", args: ["--inspect", "/opt/threebot/server/threebot-mcp-bridge.mjs"] }), false);
  assert.equal(isThreebotBridgeEntry({ command: "node", args: ["/opt/threebot/server/threebot-mcp-bridge.mjs"], env: { CUSTOM: "1" } }), false);
  assert.equal(isThreebotBridgeEntry({ command: "", args: ["/opt/threebot/server/threebot-mcp-bridge.mjs"] }), false);
  assert.equal(isThreebotBridgeEntry({ command: "node", args: ["/custom/other-bridge.mjs"] }), false);
  assert.equal(isThreebotBridgeEntry({ command: "node" }), false);
  assert.equal(isThreebotBridgeEntry(null), false);
});

test("pruneT3AntigravityBridge removes Threebot entries from T3-owned profiles, preserves symlinked file/dir targets, and refreshes old bridge paths in shared configs", async (t) => {
  const { root, t3StateDir, userHome, profile, read } = await t3Fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const newBridgePath = "/opt/threebot/runtime/versions/0.1.62/server/threebot-mcp-bridge.mjs";
  const oldBridgePath = "/opt/threebot/runtime/versions/0.1.61/server/threebot-mcp-bridge.mjs";
  const userConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
  await mkdir(path.dirname(userConfig), { recursive: true });
  await writeFile(userConfig, JSON.stringify({
    mcpServers: {
      unity: { serverUrl: "http://127.0.0.1:8080/mcp" },
      threebot: { command: "node", args: [oldBridgePath] },
    },
  }));
  const freshUserConfig = path.join(root, "fresh-gemini", "config", "mcp_config.json");
  await mkdir(path.dirname(freshUserConfig), { recursive: true });
  await writeFile(freshUserConfig, JSON.stringify({ mcpServers: { unity: { serverUrl: "http://127.0.0.1:8080/mcp" } } }));

  // Regular profile with Threebot .mjs bridge + another server.
  await mkdir(path.dirname(profile("regular")), { recursive: true });
  await writeFile(profile("regular"), JSON.stringify({
    mcpServers: {
      threebot: { command: "/usr/bin/node", args: [oldBridgePath] },
      hermes: { command: "python3" },
    },
    keep: true,
  }));
  // Regular profile with legacy .mts bridge.
  await mkdir(path.dirname(profile("legacy")), { recursive: true });
  await writeFile(profile("legacy"), JSON.stringify({
    mcpServers: { threebot: { command: "node", args: ["/old/server/threebot-mcp-bridge.mts"] } },
  }));
  // Regular profile with a custom non-Threebot server named `threebot` (extra args or custom env).
  await mkdir(path.dirname(profile("custom")), { recursive: true });
  await writeFile(profile("custom"), JSON.stringify({
    mcpServers: { threebot: { command: "python3", args: ["/custom/tool.py", oldBridgePath] } },
  }));
  // Profile directory with no mcp_config.json yet.
  await mkdir(path.join(path.dirname(profile("missing")), ".."), { recursive: true });
  // Broken JSON profile.
  await mkdir(path.dirname(profile("broken")), { recursive: true });
  await writeFile(profile("broken"), "{ invalid");

  const posix = process.platform !== "win32";
  if (posix) {
    // Profile with symlinked mcp_config.json -> ~/.gemini/config/mcp_config.json (has old bridge).
    await mkdir(path.dirname(profile("linked-file")), { recursive: true });
    await symlink(userConfig, profile("linked-file"));
    // Profile with symlinked `config` directory -> ~/.gemini/config (must NOT be pruned!).
    await mkdir(path.join(t3StateDir, "providers", "antigravity", "linked-dir"), { recursive: true });
    await symlink(path.dirname(userConfig), path.join(t3StateDir, "providers", "antigravity", "linked-dir", "config"));
    // Profile symlinked to a fresh ~/.gemini without threebot (must NOT add threebot!).
    await mkdir(path.dirname(profile("linked-fresh")), { recursive: true });
    await symlink(freshUserConfig, profile("linked-fresh"));
  }

  const first = await pruneT3AntigravityBridge({ t3StateDir, userHome, bridgePath: newBridgePath, command: "/usr/bin/node" });
  assert.deepEqual(first.removed, [profile("legacy"), profile("regular")]);
  assert.deepEqual(first.failed, [profile("broken")]);
  assert.deepEqual(await read(profile("regular")), { mcpServers: { hermes: { command: "python3" } }, keep: true });
  assert.deepEqual(await read(profile("legacy")), { mcpServers: {} });
  assert.deepEqual(await read(profile("custom")), { mcpServers: { threebot: { command: "python3", args: ["/custom/tool.py", oldBridgePath] } } });
  assert.equal(existsSync(profile("missing")), false, "missing profile config is not created");
  assert.equal(await readFile(profile("broken"), "utf8"), "{ invalid");
  if (posix) {
    assert.equal(first.refreshed.length, 1, "shared ~/.gemini config with old bridge is refreshed once");
    assert.equal((await lstat(profile("linked-file"))).isSymbolicLink(), true, "file symlink is preserved");
    assert.equal((await lstat(path.join(t3StateDir, "providers", "antigravity", "linked-dir", "config"))).isSymbolicLink(), true, "dir symlink is preserved");
    assert.deepEqual(await read(userConfig), {
      mcpServers: {
        unity: { serverUrl: "http://127.0.0.1:8080/mcp" },
        threebot: { command: "/usr/bin/node", args: [newBridgePath] },
      },
    }, "shared ~/.gemini config keeps threebot for standalone CLI and upgrades its bridge path");
    assert.deepEqual(await read(freshUserConfig), { mcpServers: { unity: { serverUrl: "http://127.0.0.1:8080/mcp" } } }, "fresh shared config without threebot stays untouched");
  }

  // Idempotent on second run.
  const second = await pruneT3AntigravityBridge({ t3StateDir, userHome, bridgePath: newBridgePath, command: "/usr/bin/node" });
  assert.deepEqual(second, { changed: [], removed: [], refreshed: [], failed: [profile("broken")] });
});

test("pruneT3AntigravityBridge refreshes ~/.gemini even with no T3 instances yet, and syncT3AntigravityBridge preserves custom threebot entries", async (t) => {
  const { root, t3StateDir, userHome, profile, read } = await t3Fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const userConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
  await mkdir(path.dirname(userConfig), { recursive: true });
  await writeFile(userConfig, JSON.stringify({
    mcpServers: { threebot: { command: "node", args: ["/old/server/threebot-mcp-bridge.mts"] } },
  }));
  const nextBridge = "/new/server/threebot-mcp-bridge.mjs";
  const refreshed = await pruneT3AntigravityBridge({ t3StateDir, userHome, bridgePath: nextBridge, command: "/usr/bin/node" });
  assert.equal(refreshed.refreshed.length, 1);
  assert.deepEqual((await read(userConfig)).mcpServers.threebot, { command: "/usr/bin/node", args: [nextBridge] });

  // Custom non-Threebot `threebot` entries (both multi-arg and zero-arg non-Node binaries) must NOT be clobbered.
  const customEntry = { command: "python3", args: ["/custom/server.py"] };
  const customZeroArg = { command: "/usr/local/bin/my-threebot-mcp" };
  await mkdir(path.dirname(profile("custom")), { recursive: true });
  await writeFile(profile("custom"), JSON.stringify({ mcpServers: { threebot: customEntry } }));
  await mkdir(path.dirname(profile("custom-zero-arg")), { recursive: true });
  await writeFile(profile("custom-zero-arg"), JSON.stringify({ mcpServers: { threebot: customZeroArg } }));
  const synced = await syncT3AntigravityBridge({ t3StateDir, userHome, bridgePath: nextBridge, command: "/usr/bin/node" });
  assert.deepEqual(synced, { changed: [], failed: [] });
  assert.deepEqual((await read(profile("custom"))).mcpServers.threebot, customEntry);
  assert.deepEqual((await read(profile("custom-zero-arg"))).mcpServers.threebot, customZeroArg);
});

function fakeMcpPool(initialSettings: Record<string, any> | "throw", { failUpdate = false } = {}) {
  const settings = initialSettings === "throw" ? "throw" : structuredClone(initialSettings);
  return {
    settings: () => settings,
    pool: {
      call: async (_env: string | null | undefined, tag: string, payload: any = {}) => {
        if (settings === "throw") throw new Error("unreachable");
        if (tag === "server.getSettings") return structuredClone(settings);
        if (tag === "server.getConfig") return { settings: structuredClone(settings) };
        if (tag === "server.updateSettings") {
          if (failUpdate) throw new Error("update rejected");
          for (const [id, entry] of Object.entries(payload.patch?.projectSettingsOverrides ?? {})) {
            settings.projectSettingsOverrides = { ...(settings.projectSettingsOverrides ?? {}), [id]: entry };
          }
          return structuredClone(settings);
        }
        throw new Error(`unexpected ${tag}`);
      },
    },
  };
}

test("writeMcpConfig deduplicates Antigravity when T3 manages MCP (fresh + upgrade + symlink + executor + adopted)", async (t) => {
  const { root, t3StateDir, userHome, profile, read } = await t3Fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { env } = process;
  t.after(() => { process.env = env; });
  process.env = { ...env, HOME: userHome, USERPROFILE: userHome, T3_STATE_DIR: t3StateDir, THREEBOT_ALLOW_GLOBAL_CONFIG: "0" };

  // Upgrade state: one T3-owned regular profile has a prior Threebot bridge entry + another server;
  // one fresh profile has no mcp_config.json; one profile (POSIX) is symlinked to ~/.gemini with an old bridge path.
  const regularProfile = profile("regular");
  const freshProfile = profile("fresh");
  await mkdir(path.dirname(regularProfile), { recursive: true });
  await writeFile(regularProfile, JSON.stringify({
    mcpServers: {
      threebot: { command: process.execPath, args: [path.join(root, "threebot-mcp-bridge.mjs")] },
      unity: { serverUrl: "http://127.0.0.1:8080/mcp" },
    },
  }));
  await mkdir(path.join(path.dirname(freshProfile), ".."), { recursive: true });
  const userConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
  await mkdir(path.dirname(userConfig), { recursive: true });
  await writeFile(userConfig, JSON.stringify({
    mcpServers: {
      custom: { command: "x" },
      threebot: { command: "node", args: ["/old/release/server/threebot-mcp-bridge.mjs"] },
    },
  }));
  const posix = process.platform !== "win32";
  if (posix) {
    await mkdir(path.dirname(profile("linked")), { recursive: true });
    await symlink(userConfig, profile("linked"));
  }

  let executorOn = false;
  const t3 = fakeMcpPool({ mcpServers: {}, projectSettingsOverrides: {} });
  const botsRoot = path.join(root, "bots");
  const workspace = createBotWorkspace({
    here: root, dataRoot: root, appDir: root, botsRoot, vaultKeyFile: path.join(root, "vault.key"),
    botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botMcpToken: "test-token",
    db: { getMeta: (_key: string): string | null => null },
    executorLabOn: async (): Promise<boolean> => executorOn,
    executorConfig: {
      active: "cloud",
      profile: {
        kind: "cloud",
        organization: "org-1",
        apiUrl: "https://app.executor.sh",
        publicUrl: "https://app.executor.sh",
        mcpUrl: "https://mcp.executor.sh/org/org-1/mcp",
        credential: { source: "environment", value: "exec-key" },
      },
      profiles: { cloud: null, "self-hosted": null },
    },
    environmentPool: t3.pool,
    localEnvironmentId: async () => "env-local",
  } as unknown as BotWorkspaceDeps);

  const botDir = path.join(botsRoot, "alpha");
  await mkdir(path.join(botDir, ".bot"), { recursive: true });
  await writeFile(path.join(botDir, ".bot", "bot.json"), JSON.stringify({ name: "Alpha" }));

  // 1. Pre-provisioned Bot (projectId: null) probes local T3, sees mcpServers supported -> neither installs nor prunes yet, and writes no marker.
  await workspace.writeMcpConfig(botDir, "alpha", undefined, undefined, { environmentId: "local", projectId: null });
  assert.ok((await read(regularProfile)).mcpServers.threebot, "unprovisioned Bot does not prune fallback yet");
  assert.equal(existsSync(freshProfile), false, "fresh T3 profile does not get threebot bridge installed");
  assert.equal(existsSync(path.join(botDir, T3_MANAGED_MCP_FILE)), false, "unprovisioned Bot has no T3 marker yet");

  // 2. Provisioned Bot syncs to T3 -> prunes T3-owned regular profile, upgrades symlinked ~/.gemini bridge path, writes .bot/mcp-t3.json.
  await workspace.writeMcpConfig(botDir, "alpha", undefined, undefined, { environmentId: "local", projectId: "proj-alpha" });
  assert.deepEqual(await read(regularProfile), { mcpServers: { unity: { serverUrl: "http://127.0.0.1:8080/mcp" } } });
  if (posix) {
    const refreshedUser = await read(userConfig);
    assert.deepEqual(refreshedUser.mcpServers.custom, { command: "x" });
    assert.deepEqual(refreshedUser.mcpServers.threebot.args, [path.join(root, "threebot-mcp-bridge.mjs")], "symlinked ~/.gemini bridge path is upgraded to current release");
  }
  assert.deepEqual(await read(path.join(botDir, T3_MANAGED_MCP_FILE)), { managedServers: ["bot"] });
  assert.ok((await read(path.join(botDir, ".mcp.json"))).mcpServers.bot.url.endsWith("/mcp/bot"));
  assert.ok((await read(path.join(botDir, ".pi", "mcp.json"))).mcpServers.bot.url.endsWith("/mcp/bot"));
  assert.ok((t3.settings() as any).projectSettingsOverrides["proj-alpha"].mcpServers.bot);

  // 3. Turn Executor Labs ON -> marker includes both `bot` and `executor`; turn OFF -> back to `bot` only.
  executorOn = true;
  await workspace.writeMcpConfig(botDir, "alpha", undefined, undefined, { environmentId: "local", projectId: "proj-alpha" });
  assert.deepEqual(await read(path.join(botDir, T3_MANAGED_MCP_FILE)), { managedServers: ["bot", "executor"] });
  executorOn = false;
  await workspace.writeMcpConfig(botDir, "alpha", undefined, undefined, { environmentId: "local", projectId: "proj-alpha" });
  assert.deepEqual(await read(path.join(botDir, T3_MANAGED_MCP_FILE)), { managedServers: ["bot"] });

  // 4. Adopted Bot: writes .bot/mcp-t3.json alongside .bot/mcp.json, and undoAdoptionFiles cleans up both.
  const repoDir = path.join(root, "repo-app");
  await mkdir(path.join(repoDir, ".bot"), { recursive: true });
  await writeFile(path.join(repoDir, ".bot", "bot.json"), JSON.stringify({ name: "Repo" }));
  const adoption: AdoptedBot = {
    slug: "repo-app", path: repoDir, environmentId: "local", projectId: "proj-repo",
    adoptedAt: new Date().toISOString(), git: null,
    files: [
      { path: CONFIG_FILES.mcp, mode: "created" },
      { path: CONFIG_FILES.claude, mode: "created" },
      { path: CONFIG_FILES.codex, mode: "created" },
      { path: CONFIG_FILES.pi, mode: "created" },
    ],
    createdDirs: [".claude", ".codex", ".pi"],
    codexTrust: false,
  };
  await workspace.writeMcpConfig(repoDir, "repo-app", adoption, undefined, { environmentId: "local", projectId: "proj-repo" });
  assert.deepEqual(await read(path.join(repoDir, T3_MANAGED_MCP_FILE)), { managedServers: ["bot"] });
  assert.ok((await read(path.join(repoDir, ".bot", "mcp.json"))).mcpServers.bot);
  await undoAdoptionFiles(adoption);
  assert.equal(existsSync(path.join(repoDir, T3_MANAGED_MCP_FILE)), false, "release removes .bot/mcp-t3.json");
  assert.equal(existsSync(path.join(repoDir, ".bot", "mcp.json")), false, "release removes .bot/mcp.json");
});

test("writeMcpConfig keeps fallback when T3 updateSettings fails, during cold-start outage, and when a Bot has custom .mcp.json servers", async (t) => {
  const { root, t3StateDir, userHome, profile, read } = await t3Fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { env } = process;
  t.after(() => { process.env = env; });
  process.env = { ...env, HOME: userHome, USERPROFILE: userHome, T3_STATE_DIR: t3StateDir, THREEBOT_ALLOW_GLOBAL_CONFIG: "0" };

  const regularProfile = profile("default");
  await mkdir(path.dirname(regularProfile), { recursive: true });
  const initialBridge = { mcpServers: { threebot: { command: process.execPath, args: [path.join(root, "threebot-mcp-bridge.mjs")] } } };
  await writeFile(regularProfile, JSON.stringify(initialBridge));

  // 1. Bot A succeeds and prunes, then Bot B's updateSettings fails -> restores fallback bridge for Bot B;
  // once Bot B later succeeds -> prunes again.
  let failProject: string | null = "proj-b";
  const settings: Record<string, any> = { mcpServers: {}, projectSettingsOverrides: {} };
  const selectivePool = {
    call: async (_env: string | null | undefined, tag: string, payload: any = {}) => {
      if (tag === "server.getSettings") return structuredClone(settings);
      if (tag === "server.getConfig") return { settings: structuredClone(settings) };
      if (tag === "server.updateSettings") {
        for (const [id, entry] of Object.entries(payload.patch?.projectSettingsOverrides ?? {})) {
          if (id === failProject) throw new Error("update rejected");
          settings.projectSettingsOverrides[id] = entry;
        }
        return structuredClone(settings);
      }
      throw new Error(`unexpected ${tag}`);
    },
  };
  const botsRoot = path.join(root, "bots");
  const wsFail = createBotWorkspace({
    here: root, dataRoot: root, appDir: root, botsRoot, vaultKeyFile: path.join(root, "vault.key"),
    botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botMcpToken: "test-token",
    db: { getMeta: (_key: string): string | null => null },
    executorLabOn: async (): Promise<boolean> => false,
    environmentPool: selectivePool,
    localEnvironmentId: async () => "env-local",
  } as unknown as BotWorkspaceDeps);
  const botA = path.join(botsRoot, "bot-a");
  const botB = path.join(botsRoot, "bot-b");
  await mkdir(path.join(botA, ".bot"), { recursive: true });
  await mkdir(path.join(botB, ".bot"), { recursive: true });
  await wsFail.writeMcpConfig(botA, "bot-a", undefined, undefined, { environmentId: "local", projectId: "proj-a" });
  assert.equal((await read(regularProfile)).mcpServers.threebot, undefined, "Bot A pruned after succeeding");
  await wsFail.writeMcpConfig(botB, "bot-b", undefined, undefined, { environmentId: "local", projectId: "proj-b" });
  assert.ok((await read(regularProfile)).mcpServers.threebot, "failed Bot B restores fallback bridge");
  assert.equal(existsSync(path.join(botB, T3_MANAGED_MCP_FILE)), false, "failed Bot B has no marker");
  assert.deepEqual(await read(path.join(botA, T3_MANAGED_MCP_FILE)), { managedServers: ["bot"] }, "Bot A keeps marker to suppress duplicates");
  failProject = null;
  await wsFail.writeMcpConfig(botB, "bot-b", undefined, undefined, { environmentId: "local", projectId: "proj-b" });
  assert.equal((await read(regularProfile)).mcpServers.threebot, undefined, "prunes again once Bot B succeeds");

  // 2. Cold start during T3 RPC outage: leaves existing profile and existing marker untouched.
  const unreachableT3 = fakeMcpPool("throw");
  const wsOutage = createBotWorkspace({
    here: root, dataRoot: root, appDir: root, botsRoot, vaultKeyFile: path.join(root, "vault.key"),
    botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botMcpToken: "test-token",
    db: { getMeta: (_key: string): string | null => null },
    executorLabOn: async (): Promise<boolean> => false,
    environmentPool: unreachableT3.pool,
    localEnvironmentId: async () => "env-local",
  } as unknown as BotWorkspaceDeps);
  await writeFile(regularProfile, JSON.stringify({ mcpServers: { unity: { serverUrl: "http://127.0.0.1:8080/mcp" } } }));
  await writeFile(path.join(botA, T3_MANAGED_MCP_FILE), JSON.stringify({ managedServers: ["bot"] }));
  await wsOutage.writeMcpConfig(botA, "bot-a", undefined, undefined, { environmentId: "local", projectId: "proj-a" });
  assert.deepEqual(await read(regularProfile), { mcpServers: { unity: { serverUrl: "http://127.0.0.1:8080/mcp" } } }, "cold-start outage does not reinstall bridge");
  assert.deepEqual(await read(path.join(botA, T3_MANAGED_MCP_FILE)), { managedServers: ["bot"] }, "cold-start outage preserves existing marker");

  // 3. Adopted Bot with tracked .mcp.json defining a custom `executor` server while Executor Labs is OFF:
  // keeps bridge available while marking ONLY `bot` T3-managed.
  const modernT3 = fakeMcpPool({ mcpServers: {}, projectSettingsOverrides: {} });
  const wsModern = createBotWorkspace({
    here: root, dataRoot: root, appDir: root, botsRoot, vaultKeyFile: path.join(root, "vault.key"),
    botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botMcpToken: "test-token",
    db: { getMeta: (_key: string): string | null => null },
    executorLabOn: async (): Promise<boolean> => false,
    environmentPool: modernT3.pool,
    localEnvironmentId: async () => "env-local",
  } as unknown as BotWorkspaceDeps);
  const customRepo = path.join(root, "custom-repo");
  await mkdir(path.join(customRepo, ".bot"), { recursive: true });
  await writeFile(path.join(customRepo, ".mcp.json"), JSON.stringify({ mcpServers: { executor: { url: "http://127.0.0.1:9999/custom-exec" } } }));
  const customAdoption: AdoptedBot = {
    slug: "custom-repo", path: customRepo, environmentId: "local", projectId: "proj-custom",
    adoptedAt: new Date().toISOString(), git: null,
    files: [{ path: CONFIG_FILES.mcp, mode: "skipped" }],
    createdDirs: [], codexTrust: false,
  };
  await wsModern.writeMcpConfig(customRepo, "custom-repo", customAdoption, undefined, { environmentId: "local", projectId: "proj-custom" });
  assert.ok((await read(regularProfile)).mcpServers.threebot, "bridge stays available when an adopted Bot has a custom tracked executor server");
  assert.deepEqual(await read(path.join(customRepo, T3_MANAGED_MCP_FILE)), { managedServers: ["bot"] });
});

test("marker I/O errors never abort writeMcpConfig and symlinked .bot never deletes external files", async (t) => {
  const { root, t3StateDir, userHome } = await t3Fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { env } = process;
  t.after(() => { process.env = env; });
  process.env = { ...env, HOME: userHome, USERPROFILE: userHome, T3_STATE_DIR: t3StateDir, THREEBOT_ALLOW_GLOBAL_CONFIG: "0" };

  const modernT3 = fakeMcpPool({ mcpServers: {}, projectSettingsOverrides: {} });
  const botsRoot = path.join(root, "bots");
  const workspace = createBotWorkspace({
    here: root, dataRoot: root, appDir: root, botsRoot, vaultKeyFile: path.join(root, "vault.key"),
    botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botMcpToken: "test-token",
    db: { getMeta: (_key: string): string | null => null },
    executorLabOn: async (): Promise<boolean> => false,
    environmentPool: modernT3.pool,
    localEnvironmentId: async () => "env-local",
  } as unknown as BotWorkspaceDeps);

  // Directory at `.bot/mcp-t3.json`: marker write fails cleanly, workspace `.mcp.json` still gets updated.
  const botDir = path.join(botsRoot, "dir-conflict");
  await mkdir(path.join(botDir, ".bot", "mcp-t3.json"), { recursive: true });
  await workspace.writeMcpConfig(botDir, "dir-conflict", undefined, undefined, { environmentId: "local", projectId: "proj-conflict" });
  assert.ok((JSON.parse(await readFile(path.join(botDir, ".mcp.json"), "utf8"))).mcpServers.bot.url.endsWith("/mcp/bot"));

  // Symlinked `.bot` pointing outside workspace: undoAdoptionFiles must NEVER delete the external file.
  if (process.platform !== "win32") {
    const external = path.join(root, "outside");
    await mkdir(external, { recursive: true });
    const victim = path.join(external, "mcp-t3.json");
    await writeFile(victim, "keep-me");
    const linkedBot = path.join(root, "linked-bot");
    await mkdir(linkedBot, { recursive: true });
    await symlink(external, path.join(linkedBot, ".bot"));
    const adoption: AdoptedBot = {
      slug: "linked-bot", path: linkedBot, environmentId: "local", projectId: "proj-linked",
      adoptedAt: new Date().toISOString(), git: null, files: [], createdDirs: [], codexTrust: false,
    };
    await undoAdoptionFiles(adoption);
    assert.equal(await readFile(victim, "utf8"), "keep-me");
  }
});

test("secondary profile gateway without T3_STATE_DIR never touches primary ~/.t3/userdata", async (t) => {
  const { root, userHome, read } = await t3Fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryProfile = path.join(userHome, ".t3", "userdata", "providers", "antigravity", "default", "config", "mcp_config.json");
  await mkdir(path.dirname(primaryProfile), { recursive: true });
  const initial = { mcpServers: { threebot: { command: process.execPath, args: [path.join(root, "threebot-mcp-bridge.mjs")] } } };
  await writeFile(primaryProfile, JSON.stringify(initial));

  const { env } = process;
  t.after(() => { process.env = env; });
  const nextEnv: NodeJS.ProcessEnv = { ...env, HOME: userHome, USERPROFILE: userHome, THREEBOT_PROFILE_ID: "work", THREEBOT_ALLOW_GLOBAL_CONFIG: "0" };
  delete nextEnv.T3_STATE_DIR;
  process.env = nextEnv;

  const modernT3 = fakeMcpPool({ mcpServers: {}, projectSettingsOverrides: {} });
  const botsRoot = path.join(root, "bots");
  const workspace = createBotWorkspace({
    here: root, dataRoot: root, appDir: root, botsRoot, vaultKeyFile: path.join(root, "vault.key"),
    botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botMcpToken: "test-token",
    db: { getMeta: (_key: string): string | null => null },
    executorLabOn: async (): Promise<boolean> => false,
    environmentPool: modernT3.pool,
    localEnvironmentId: async () => "env-work",
  } as unknown as BotWorkspaceDeps);
  const botDir = path.join(botsRoot, "work-bot");
  await mkdir(path.join(botDir, ".bot"), { recursive: true });
  await workspace.writeMcpConfig(botDir, "work-bot", undefined, undefined, { environmentId: "local", projectId: "proj-work" });
  assert.deepEqual(await read(primaryProfile), initial, "primary ~/.t3/userdata profile is untouched by secondary profile gateway");
});

test("writeMcpConfig keeps installing the Antigravity bridge on older T3 without mcpServers and clears stale markers", async (t) => {
  const { root, t3StateDir, userHome, profile, read } = await t3Fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { env } = process;
  t.after(() => { process.env = env; });
  process.env = { ...env, HOME: userHome, USERPROFILE: userHome, T3_STATE_DIR: t3StateDir, THREEBOT_ALLOW_GLOBAL_CONFIG: "0" };

  const legacyProfile = profile("default");
  await mkdir(path.dirname(legacyProfile), { recursive: true });
  await writeFile(legacyProfile, JSON.stringify({ mcpServers: { unity: { serverUrl: "http://127.0.0.1:8080/mcp" } } }));

  const t3 = fakeMcpPool({ defaultModel: null });
  const botsRoot = path.join(root, "bots");
  const workspace = createBotWorkspace({
    here: root, dataRoot: root, appDir: root, botsRoot, vaultKeyFile: path.join(root, "vault.key"),
    botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botMcpToken: "test-token",
    db: { getMeta: (_key: string): string | null => null },
    executorLabOn: async (): Promise<boolean> => false,
    environmentPool: t3.pool,
    localEnvironmentId: async () => "env-local",
  } as unknown as BotWorkspaceDeps);

  const botDir = path.join(botsRoot, "nas-bot");
  await mkdir(path.join(botDir, ".bot"), { recursive: true });
  await writeFile(path.join(botDir, ".bot", "bot.json"), JSON.stringify({ name: "NAS Bot" }));
  // Simulate a stale marker left from an earlier state.
  await writeFile(path.join(botDir, T3_MANAGED_MCP_FILE), JSON.stringify({ managedServers: ["bot"] }));

  await workspace.writeMcpConfig(botDir, "nas-bot", undefined, undefined, { environmentId: "local", projectId: "proj-nas" });
  const cfg = await read(legacyProfile);
  assert.ok(cfg.mcpServers.threebot, "older T3 still gets the Antigravity stdio bridge installed");
  assert.deepEqual(cfg.mcpServers.unity, { serverUrl: "http://127.0.0.1:8080/mcp" });
  assert.equal(existsSync(path.join(botDir, T3_MANAGED_MCP_FILE)), false, "stale .bot/mcp-t3.json is cleared on older T3");
});

test("writeMcpConfig for a remote Bot does not touch local T3 Antigravity profiles", async (t) => {
  const { root, t3StateDir, userHome, profile, read } = await t3Fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { env } = process;
  t.after(() => { process.env = env; });
  process.env = { ...env, HOME: userHome, USERPROFILE: userHome, T3_STATE_DIR: t3StateDir, THREEBOT_ALLOW_GLOBAL_CONFIG: "0" };

  const localProfile = profile("default");
  await mkdir(path.dirname(localProfile), { recursive: true });
  const initial = { mcpServers: { hermes: { command: "python3" } } };
  await writeFile(localProfile, JSON.stringify(initial));

  const t3 = fakeMcpPool({ mcpServers: {}, projectSettingsOverrides: {} });
  const botsRoot = path.join(root, "bots");
  const workspace = createBotWorkspace({
    here: root, dataRoot: root, appDir: root, botsRoot, vaultKeyFile: path.join(root, "vault.key"),
    botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botMcpToken: "test-token",
    db: { getMeta: (_key: string): string | null => null },
    executorLabOn: async (): Promise<boolean> => false,
    environmentPool: t3.pool,
    localEnvironmentId: async () => "env-local",
  } as unknown as BotWorkspaceDeps);

  const botDir = path.join(botsRoot, "remote-bot");
  await mkdir(path.join(botDir, ".bot"), { recursive: true });
  await workspace.writeMcpConfig(botDir, "remote-bot", undefined, undefined, { environmentId: "env-remote", projectId: "proj-remote" });
  assert.deepEqual(await read(localProfile), initial);
  assert.equal(existsSync(path.join(botDir, T3_MANAGED_MCP_FILE)), false);
});

test("My Browser lives only in T3, and a Bot's tools state says whether they got there", async (t) => {
  const { root, t3StateDir, userHome } = await t3Fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const { env } = process;
  t.after(() => { process.env = env; });
  process.env = { ...env, HOME: userHome, USERPROFILE: userHome, T3_STATE_DIR: t3StateDir, THREEBOT_ALLOW_GLOBAL_CONFIG: "0" };

  let allowed: boolean | null = true;
  let changes = 0;
  const settings: Record<string, any> = { mcpServers: {}, projectSettingsOverrides: {} };
  let pool = fakeMcpPool(settings);
  const botsRoot = path.join(root, "bots");
  const workspace = createBotWorkspace({
    here: root, dataRoot: root, appDir: root, botsRoot, vaultKeyFile: path.join(root, "vault.key"),
    botMcpUrl: "http://127.0.0.1:3780/mcp/bot", botMcpToken: "test-token",
    db: { getMeta: (_key: string): string | null => null },
    scheduleSync: () => {},
    getSettings: async () => ({}),
    executorLabOn: async () => false,
    executorConfig: { active: "cloud", profile: null, profiles: { cloud: null, "self-hosted": null } },
    browserAllowed: async () => allowed,
    onBrowserTools: () => { changes++; },
    environmentPool: { call: (environment: string | null | undefined, tag: string, payload?: object) => pool.pool.call(environment, tag, payload) },
    localEnvironmentId: async () => "env-local",
  } as unknown as BotWorkspaceDeps);
  const botDir = path.join(botsRoot, "alpha");
  await mkdir(path.join(botDir, ".bot"), { recursive: true });
  await writeFile(path.join(botDir, ".bot", "bot.json"), JSON.stringify({ name: "Alpha" }));
  const write = (projectId: string | null, environmentId = "local") =>
    workspace.writeMcpConfig(botDir, "alpha", undefined, undefined, { environmentId, projectId });
  const state = () => workspace.browserToolsState("alpha");
  const inT3 = (projectId: string) => (pool.settings() as any).projectSettingsOverrides[projectId]?.mcpServers?.["my-browser"];

  await write(null);
  assert.equal(state(), "pending");
  await write("p1");
  assert.equal(state(), "ready");
  assert.equal(inT3("p1").transport.url, "http://127.0.0.1:3780/mcp/browser");
  for (const file of [".mcp.json", path.join(".codex", "config.toml"), path.join(".pi", "mcp.json")]) {
    assert.ok(!(await readFile(path.join(botDir, file), "utf8")).includes("my-browser"), file);
  }
  const before = changes;
  await write("p1");
  assert.equal(changes, before, "an unchanged state isn't announced again");

  // Permission that can't be read keeps what T3 has; taking it away removes it.
  allowed = null;
  await write("p1");
  assert.ok(inT3("p1"));
  assert.equal(state(), "ready");
  await write("p2", "env-nas");
  allowed = true;
  await write("p2", "env-nas");
  assert.equal(state(), "remote");
  assert.equal(inT3("p2"), undefined);
  allowed = false;
  await write("p1");
  assert.equal(inT3("p1"), undefined);
  assert.equal(state(), null);

  allowed = true;
  (pool.settings() as any).projectSettingsOverrides.p3 = { mcpServers: { "my-browser": { enabled: true, transport: { type: "http", url: "http://127.0.0.1:3792/mcp", headers: [] } } } };
  await write("p3");
  assert.equal(state(), "conflict");
  pool = fakeMcpPool(settings, { failUpdate: true });
  await write("p4");
  assert.equal(state(), "failed");
  pool = fakeMcpPool({});
  await write("p5");
  assert.equal(state(), "unsupported");

  // Turning Labs on or off rewrites every Bot, and removing a browser resyncs the ones that had it.
  pool = fakeMcpPool(settings);
  await writeFile(path.join(botDir, ".bot", "bot.json"), JSON.stringify({ name: "Alpha", projectId: "p6" }));
  await workspace.refreshAllAgentsMd();
  assert.ok(inT3("p6"), "Labs on registers");
  allowed = false;
  await workspace.refreshAllAgentsMd();
  assert.equal(inT3("p6"), undefined, "Labs off removes");
  allowed = true;
  await workspace.syncBrowserTools("alpha");
  assert.ok(inT3("p6"));
  allowed = false;
  await workspace.syncBrowserTools("alpha");
  assert.equal(inT3("p6"), undefined);
  assert.equal(state(), null);
});
