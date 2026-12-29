import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { chmod, link, mkdtemp, mkdir, open, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { createNodeSync, isAllowedSyncPath, parseSyncCapabilitiesHeader, SYNC_CAPABILITIES, SYNC_CAPABILITIES_HEADER, type NodeSync } from "./node-sync.mts";
import { PeerRequestError } from "./peer-network.mts";
import { syncBotSkills } from "./bot-skills-sync.mts";
import { createMainBotRegistry, type Bot } from "./main-bot.mts";
import { startProvisioner } from "./provisioner.mts";
import { recordFailoverPlacement, recordMovePlacement } from "./bot-placement.mts";
import { composeAgentsMd, ownerText, renderAgentsMd } from "./bot-template.mts";
import { createBotWorkspace } from "./bot-workspace.mts";
import { createDatabase } from "./db.mts";
import { createMcpTokenBroker } from "./mcp-token-broker.mts";

async function makeNode(prefix: string) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const appDir = path.join(root, ".botapp");
  await mkdir(appDir, { recursive: true });
  const vaultFile = path.join(root, "vault.enc");
  const vaultKeyFile = path.join(root, ".vault-key");
  const sessionSecretFile = path.join(appDir, "session-secret");
  return { root, appDir, vaultFile, vaultKeyFile, sessionSecretFile };
}

test("isAllowedSyncPath allows portable Bot/state files and blocks secrets and traversal", () => {
  assert.equal(isAllowedSyncPath("vault.enc"), true);
  assert.equal(isAllowedSyncPath(".botapp/settings.json"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/bot.json"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/last-context.md"), true);
  assert.equal(isAllowedSyncPath("scout/memory/MEMORY.md"), true);
  assert.equal(isAllowedSyncPath("scout/library/notes.md"), true);
  assert.equal(isAllowedSyncPath("scout/library/v1..v2-diff.md"), true);
  assert.equal(isAllowedSyncPath("scout/memory/notes/to-be-continued...md"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/my-skill/v1..v2.md"), true);
  assert.equal(isAllowedSyncPath(".botapp/skills/my-skill/v1..v2.md"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/my-skill/foo.."), false);
  assert.equal(isAllowedSyncPath(".botapp/skills/my-skill/foo.."), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/my-skill/foo."), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/my-skill/foo "), false);
  assert.equal(isAllowedSyncPath(".vault-key"), false);
  assert.equal(isAllowedSyncPath(".botapp/session-secret"), false);
  assert.equal(isAllowedSyncPath(".botapp/browser-devices.json"), false, "paired browsers stay on the machine they paired with");
  assert.equal(isAllowedSyncPath(".botapp/machines/environments.json"), false);
  assert.equal(isAllowedSyncPath("../etc/passwd"), false);
  assert.equal(isAllowedSyncPath("scout/memory/../secrets.md"), false);
  assert.equal(isAllowedSyncPath("scout/library/.."), false);
  assert.equal(isAllowedSyncPath("scout/library/a\\..\\b.md"), false);
  assert.equal(isAllowedSyncPath("scout/.git/HEAD"), false);
});

test("node join sends codes only to private or explicitly configured HTTPS peers", async (t) => {
  const { root, ...files } = await makeNode("node-sync-secure-");
  t.after(() => rm(root, { force: true, recursive: true }));
  const publicOrigin = "https://8.8.8.8";
  const calls: string[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push(url);
    assert.equal(init?.redirect, "error");
    return new Response(null, { status: 401 });
  };
  const sync = createNodeSync({ botsRoot: root, ...files, fetcher, publicPeerOrigins: [] });
  const code = (await sync.createJoinCode()).code;
  const self = { id: "local", label: "Local", url: "https://100.64.0.11" };
  for (const peerUrl of [publicOrigin, "http://192.168.1.2", "https://169.254.169.254", "https://user:pass@192.168.1.2"]) {
    await assert.rejects(sync.joinPeer({ peerUrl, code, self }));
  }
  await assert.rejects(sync.redeemJoinCode({ ...self, code, url: publicOrigin }), /private network/);
  assert.deepEqual(calls, []);
  await sync.redeemJoinCode({ ...self, code });
  const configured = createNodeSync({ botsRoot: root, ...files, fetcher, publicPeerOrigins: [publicOrigin] });
  await assert.rejects(configured.joinPeer({ peerUrl: publicOrigin, code, self }), /Peer refused join/);
  assert.deepEqual(calls, [publicOrigin + "/api/cluster/redeem"]);
});

test("joinPeer bootstraps vault key and bidirectional sync resolves bot.json conflicts by placementEpoch", async () => {
  const nas = await makeNode("node-nas-");
  const m5 = await makeNode("node-m5-");
  try {
    // Seed NAS with vault key, encrypted vault, session secret, and a Bot at epoch 1.
    await writeFile(nas.vaultKeyFile, Buffer.from("0123456789abcdef0123456789abcdef"));
    await writeFile(nas.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
    await writeFile(nas.sessionSecretFile, "shared-session-secret");
    await mkdir(path.join(nas.root, "ops", ".bot"), { recursive: true });
    await mkdir(path.join(nas.root, "ops", "memory"), { recursive: true });
    await mkdir(path.join(nas.root, "ops", "library"), { recursive: true });
    await writeFile(path.join(nas.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops", activeEnvironmentId: "env-nas", placementEpoch: 1 }));
    await writeFile(path.join(nas.root, "ops", "memory", "MEMORY.md"), "# NAS memory\n");
    await writeFile(path.join(nas.root, "ops", "library", "v1..v2-diff.md"), "nas diff\n");

    const nasSync = createNodeSync({
      botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile,
      vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile,
    });

    // In-memory HTTP bridge from M5 -> NAS.
    const fetcher = async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      const auth = (init.headers as Record<string, string> | undefined)?.authorization;
      if (u.pathname === "/api/cluster/redeem" && init.method === "POST") {
        try { return Response.json(await nasSync.redeemJoinCode(JSON.parse(String(init.body)))); }
        catch (e: any) { return Response.json({ error: e.message }, { status: e.status ?? 400 }); }
      }
      if (!(await nasSync.verifyBearer(auth))) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (u.pathname === "/api/cluster/manifest") return Response.json({ files: await nasSync.manifest() });
      if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET")) {
        const file = await nasSync.readSyncFile(u.searchParams.get("path") ?? "");
        return file ? new Response(new Uint8Array(file.bytes)) : new Response("not found", { status: 404 });
      }
      if (u.pathname === "/api/cluster/file" && init.method === "PUT") {
        const body = JSON.parse(String(init.body));
        const applied = await nasSync.applyIncomingFile(body.path, Buffer.from(body.contentBase64, "base64"), body.mtimeMs, body.epoch);
        return Response.json({ applied });
      }
      return new Response("not found", { status: 404 });
    };

    const m5Sync = createNodeSync({
      botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile,
      vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile,
      fetcher,
    });

    const { code } = await nasSync.createJoinCode();
    await m5Sync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-m5", label: "Air M5", url: "https://100.64.0.11" } });

    // M5 received the vault key, vault ciphertext, session secret, and Ops bot!
    assert.equal((await readFile(m5.vaultKeyFile)).toString(), "0123456789abcdef0123456789abcdef");
    assert.equal(await readFile(m5.sessionSecretFile, "utf8"), "shared-session-secret");
    assert.match(await readFile(path.join(m5.root, "ops", "memory", "MEMORY.md"), "utf8"), /NAS memory/);
    assert.equal(await readFile(path.join(m5.root, "ops", "library", "v1..v2-diff.md"), "utf8"), "nas diff\n");

    // Simulate failover on M5 while NAS was offline: M5 bumps placementEpoch to 2.
    await writeFile(path.join(m5.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops", activeEnvironmentId: "env-m5", placementEpoch: 2 }));
    await writeFile(path.join(m5.root, "ops", "memory", "to-be-continued...md"), "m5 note\n");
    // Even if NAS's file has a newer mtime at epoch 1, M5's epoch 2 wins on sync!
    await writeFile(path.join(nas.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops", activeEnvironmentId: "env-nas", placementEpoch: 1 }));

    const res = await m5Sync.syncAll();
    assert.equal(res[0].pushed >= 1, true);
    const nasBotAfter = JSON.parse(await readFile(path.join(nas.root, "ops", ".bot", "bot.json"), "utf8"));
    assert.equal(nasBotAfter.activeEnvironmentId, "env-m5");
    assert.equal(nasBotAfter.placementEpoch, 2);
    assert.equal(await readFile(path.join(nas.root, "ops", "memory", "to-be-continued...md"), "utf8"), "m5 note\n");
  } finally {
    await rm(nas.root, { recursive: true });
    await rm(m5.root, { recursive: true });
  }
});

test("canonical skills are replicated, and the manifest beside them never is", async () => {
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/SKILL.md"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/references/notes.md"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/.manifest.json"), false, "each machine builds its own manifest");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/.MANIFEST.json"), false, "and a folded name is the same file");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/notes.tmp"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/notes.TMP"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/.hidden"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills"), false, "a folder is not a file to sync");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/stray.md"), false, "a file beside the skill folders is not one");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/BAD/SKILL.md"), false, "a folder name Windows could fold is not a skill");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/CON/SKILL.md"), false, "nor one Windows reserves");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/../escape.md"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/node_modules/x.js"), false);
});

test("a peer receives canonical skills and projects them itself", async () => {
  const nas = await makeNode("node-skills-nas-");
  const m5 = await makeNode("node-skills-m5-");
  try {
    await writeFile(nas.vaultKeyFile, Buffer.from("0123456789abcdef0123456789abcdef"));
    await writeFile(nas.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
    await writeFile(nas.sessionSecretFile, "shared-session-secret");
    await mkdir(path.join(nas.root, "ops", ".bot", "skills", "demo"), { recursive: true });
    await writeFile(path.join(nas.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops" }));
    await writeFile(path.join(nas.root, "ops", ".bot", "skills", "demo", "SKILL.md"), "---\nname: Demo\n---\n");

    const nasSync = createNodeSync({
      botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile,
      vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile,
    });
    assert.equal((await nasSync.manifest()).some((entry) => entry.path === "ops/.bot/skills/demo/SKILL.md"), true, "the canonical file is offered");
    assert.equal((await nasSync.manifest()).some((entry) => entry.path.includes(".manifest.json")), false, "the manifest is not");

    const fetcher = async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      const auth = (init.headers as Record<string, string> | undefined)?.authorization;
      if (u.pathname === "/api/cluster/redeem" && init.method === "POST") return Response.json(await nasSync.redeemJoinCode(JSON.parse(String(init.body))));
      if (!(await nasSync.verifyBearer(auth))) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (u.pathname === "/api/cluster/manifest") return Response.json({ files: await nasSync.manifest() });
      if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET")) {
        const file = await nasSync.readSyncFile(u.searchParams.get("path") ?? "");
        return file ? new Response(new Uint8Array(file.bytes)) : new Response("not found", { status: 404 });
      }
      if (u.pathname === "/api/cluster/file" && init.method === "PUT") {
        const body = JSON.parse(String(init.body));
        const applied = await nasSync.applyIncomingFile(body.path, Buffer.from(body.contentBase64, "base64"), body.mtimeMs, body.epoch);
        return Response.json({ applied });
      }
      return new Response("not found", { status: 404 });
    };

    // The gateway's own hook: whatever arrives under `.bot/skills/` is projected on this machine, whose
    // manifest stays its own.
    const m5Sync = createNodeSync({
      botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile,
      vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile,
      applyFile: async (rel, write) => {
        const applied = await write();
        if (applied && rel.includes("/.bot/skills/")) await syncBotSkills({ workspaceRoot: path.join(m5.root, rel.split("/")[0]) });
        return applied;
      },
      fetcher,
    });

    const { code } = await nasSync.createJoinCode();
    await m5Sync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-m5", label: "Air M5", url: "https://100.64.0.11" } });

    assert.equal(await readFile(path.join(m5.root, "ops", ".bot", "skills", "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n");
    assert.equal(await readFile(path.join(m5.root, "ops", ".agents", "skills", "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n", "projected here");
    assert.equal(await readFile(path.join(m5.root, "ops", ".claude", "skills", "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n");
    assert.equal(existsSync(path.join(m5.root, "ops", ".bot", "skills", ".manifest.json")), true, "this machine wrote its own manifest");
    assert.equal(existsSync(path.join(nas.root, "ops", ".agents")), false, "the sender projects nothing for the receiver");
  } finally {
    await rm(nas.root, { recursive: true, force: true, maxRetries: 5 });
    await rm(m5.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

/** A directory link that works without extra privileges on Windows; false when this machine refuses it. */
const linkFolder = async (target: string, from: string) => {
  try { await symlink(target, from, process.platform === "win32" ? "junction" : "dir"); return true; }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
};

test("a link in .bot/skills, or on the way to it, is neither walked nor written through", async (t) => {
  const node = await makeNode("node-skills-link-");
  const outside = await mkdtemp(path.join(tmpdir(), "node-skills-outside-"));
  t.after(() => rm(node.root, { recursive: true, force: true, maxRetries: 5 }));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(node.root, "ops", ".bot"), { recursive: true });
  await writeFile(path.join(node.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops" }));
  // A skill folder living outside the Bot, linked where the canonical folder goes.
  await mkdir(path.join(outside, "demo"), { recursive: true });
  await writeFile(path.join(outside, "demo", "SKILL.md"), "---\nname: Demo\n---\n");
  if (!(await linkFolder(path.join(outside, "demo"), path.join(node.root, "ops", ".bot", "skills")))) return t.skip("links need extra privileges here");
  const sync = createNodeSync({
    botsRoot: node.root, appDir: node.appDir, vaultFile: node.vaultFile,
    vaultKeyFile: node.vaultKeyFile, sessionSecretFile: node.sessionSecretFile,
  });

  // Nothing under a linked folder is offered to a peer.
  assert.equal((await sync.manifest()).some((entry) => entry.path.includes(".bot/skills")), false);
  // And a peer's bytes are not written through it.
  const refusal = (error: Error & { status?: number }) => error.status === 409;
  await assert.rejects(sync.applyIncomingFile("ops/.bot/skills/demo/SKILL.md", Buffer.from("---\nname: Other\n---\n"), Date.now() + 60_000), refusal);
  assert.equal(await readFile(path.join(outside, "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n", "the folder it points at is untouched");

  // The same refusal one level up: a `.bot` that is a link to a folder of theirs.
  const elsewhere = path.join(outside, "elsewhere");
  await mkdir(elsewhere, { recursive: true });
  await mkdir(path.join(node.root, "peer"), { recursive: true });
  if (!(await linkFolder(elsewhere, path.join(node.root, "peer", ".bot")))) return t.skip("links need extra privileges here");
  assert.equal((await sync.manifest()).some((entry) => entry.path.startsWith("peer/")), false);
  await assert.rejects(sync.applyIncomingFile("peer/.bot/skills/demo/SKILL.md", Buffer.from("---\nname: Other\n---\n"), Date.now() + 60_000), refusal);
  assert.deepEqual(await readdir(elsewhere), [], "no folder or file was created through the link");
});

test("linked memory/ keeps syncing, a refused skill link does not abort peer sync, and failed writes clean up .sync.tmp", async (t) => {
  const nas = await makeNode("node-sync-link-nas-");
  const m5 = await makeNode("node-sync-link-m5-");
  const outside = await mkdtemp(path.join(tmpdir(), "node-sync-link-outside-"));
  t.after(() => rm(nas.root, { recursive: true, force: true, maxRetries: 5 }));
  t.after(() => rm(m5.root, { recursive: true, force: true, maxRetries: 5 }));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }));

  // Sender (nas) has a newer skill on `blocked`, a newer memory on `linked-mem`, and a newer skill on `good`.
  await mkdir(path.join(nas.root, "blocked", ".bot", "skills", "demo"), { recursive: true });
  await writeFile(path.join(nas.root, "blocked", ".bot", "bot.json"), JSON.stringify({ name: "Blocked" }));
  await writeFile(path.join(nas.root, "blocked", ".bot", "skills", "demo", "SKILL.md"), "---\nname: Blocked\n---\n");
  await mkdir(path.join(nas.root, "linked-mem", ".bot"), { recursive: true });
  await mkdir(path.join(nas.root, "linked-mem", "memory"), { recursive: true });
  await writeFile(path.join(nas.root, "linked-mem", ".bot", "bot.json"), JSON.stringify({ name: "LinkedMem" }));
  await writeFile(path.join(nas.root, "linked-mem", "memory", "MEMORY.md"), "# Synced via link\n");
  await mkdir(path.join(nas.root, "good", ".bot", "skills", "ok"), { recursive: true });
  await writeFile(path.join(nas.root, "good", ".bot", "bot.json"), JSON.stringify({ name: "Good" }));
  await writeFile(path.join(nas.root, "good", ".bot", "skills", "ok", "SKILL.md"), "---\nname: Good\n---\n");

  // Receiver (m5) links `linked-mem/memory` (allowed as before) and links `blocked/.bot/skills` (refused for skills).
  const linkedMemTarget = path.join(outside, "shared-mem");
  const blockedSkillsTarget = path.join(outside, "blocked-skills");
  await mkdir(linkedMemTarget, { recursive: true });
  await mkdir(blockedSkillsTarget, { recursive: true });
  await mkdir(path.join(m5.root, "linked-mem", ".bot"), { recursive: true });
  await mkdir(path.join(m5.root, "blocked", ".bot"), { recursive: true });
  if (!(await linkFolder(linkedMemTarget, path.join(m5.root, "linked-mem", "memory")))) return t.skip("links need extra privileges here");
  if (!(await linkFolder(blockedSkillsTarget, path.join(m5.root, "blocked", ".bot", "skills")))) return t.skip("links need extra privileges here");
  // Also put a newer local file on m5 to verify the push phase still runs after a skipped pull.
  await mkdir(path.join(m5.root, "local-only", ".bot"), { recursive: true });
  await writeFile(path.join(m5.root, "local-only", ".bot", "bot.json"), JSON.stringify({ name: "LocalOnly" }));

  await writeFile(nas.vaultKeyFile, "test-key");
  await writeFile(nas.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
  await writeFile(nas.sessionSecretFile, "shared-session-secret");

  const nasSync = createNodeSync({ botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile, vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile });
  const inMemoryFetch = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const auth = (init.headers as Record<string, string> | undefined)?.authorization;
    if (u.pathname === "/api/cluster/redeem" && init.method === "POST") return Response.json(await nasSync.redeemJoinCode(JSON.parse(String(init.body))));
    if (!(await nasSync.verifyBearer(auth))) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (u.pathname === "/api/cluster/manifest") return Response.json({ files: await nasSync.manifest() });
    if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET")) {
      const data = await nasSync.readSyncFile(u.searchParams.get("path") ?? "");
      return data ? new Response(new Uint8Array(data.bytes), { status: 200 }) : new Response("missing", { status: 404 });
    }
    if (u.pathname === "/api/cluster/file" && init.method === "PUT") {
      const body = JSON.parse(String(init.body));
      const applied = await nasSync.applyIncomingFile(body.path, Buffer.from(body.contentBase64, "base64"), body.mtimeMs, body.epoch);
      return Response.json({ applied });
    }
    return new Response("not found", { status: 404 });
  };
  const m5Sync = createNodeSync({ botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile, vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile, fetcher: inMemoryFetch });
  const { code } = await nasSync.createJoinCode();
  const joined = await m5Sync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-m5", label: "Air M5", url: "https://100.64.0.11" } });
  assert.equal(await readFile(path.join(linkedMemTarget, "MEMORY.md"), "utf8"), "# Synced via link\n", "linked memory/ keeps syncing");
  assert.equal(await readFile(path.join(m5.root, "good", ".bot", "skills", "ok", "SKILL.md"), "utf8"), "---\nname: Good\n---\n", "other bots' skills still pull after a refused skill link");
  assert.deepEqual(await readdir(blockedSkillsTarget), [], "linked .bot/skills stays untouched");
  assert.equal(joined.synced.pushed >= 1, true, "push phase still runs");

  // If rename fails (e.g. a directory sits where the file goes), writeIncomingFile cleans up its .sync.tmp file.
  const collision = path.join(m5.root, "crash", "memory", "MEMORY.md");
  await mkdir(collision, { recursive: true });
  await assert.rejects(m5Sync.applyIncomingFile("crash/memory/MEMORY.md", Buffer.from("data"), Date.now()));
  const leftovers = (await readdir(path.dirname(collision))).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], "failed writes leave no .sync.tmp files behind");
});

test("isAllowedSyncPath carries the shared library under the canonical rules only", () => {
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook/SKILL.md"), true);
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook/references/rules.md"), true);
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook"), false, "a bare folder is not a file");
  assert.equal(isAllowedSyncPath(".botapp/skills/CON/SKILL.md"), false);
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook/.hidden"), false);
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook/notes.tmp"), false);
  assert.equal(isAllowedSyncPath(".botapp/skills/handbook/node_modules/x.js"), false);
  assert.equal(isAllowedSyncPath(".botapp/skills/.manifest.json"), false);
});

test("a shared library file arriving from a peer is manifested, applied outside the file lock, and re-projects its Bots", async (t) => {
  const nas = await makeNode("node-shared-nas-");
  const m5 = await makeNode("node-shared-m5-");
  t.after(() => Promise.all([rm(nas.root, { recursive: true, force: true, maxRetries: 5 }), rm(m5.root, { recursive: true, force: true, maxRetries: 5 })]));
  // NAS holds the library; M5 has a Bot that will use it once it arrives.
  await mkdir(path.join(nas.appDir, "skills", "handbook"), { recursive: true });
  await writeFile(path.join(nas.appDir, "skills", "handbook", "SKILL.md"), "---\nname: Handbook\n---\n");
  await mkdir(path.join(m5.root, "ops"), { recursive: true });

  const applied: string[][] = [];
  let projecting = false;
  const m5Sync = createNodeSync({
    botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile, vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile,
    // Records whether a projection ran while applyIncomingFile still held its lock would deadlock the
    // shared→skills locks; resolving here (after the write settles) proves the callback is outside it.
    onApplied: async (paths) => {
      applied.push(paths);
      await syncBotSkills({ workspaceRoot: path.join(m5.root, "ops"), appDir: m5.appDir, sharedSlugs: ["handbook"] });
      projecting = true;
    },
  });
  const nasSync = createNodeSync({ botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile, vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile });

  const manifest = await nasSync.manifest();
  assert.ok(manifest.some((entry) => entry.path === ".botapp/skills/handbook/SKILL.md"), "the library is offered to peers");
  const file = manifest.find((entry) => entry.path === ".botapp/skills/handbook/SKILL.md")!;
  const data = await nasSync.readSyncFile(file.path);
  assert.ok(data);
  const wrote = await m5Sync.applyIncomingFile(file.path, data!.bytes, file.mtimeMs + 1000);
  assert.equal(wrote, true);
  assert.equal(projecting, true, "the Bot was re-projected after the file landed");
  assert.deepEqual(applied, [[".botapp/skills/handbook/SKILL.md"]]);
  assert.equal(await readFile(path.join(m5.root, "ops", ".agents", "skills", "handbook", "SKILL.md"), "utf8"), "---\nname: Handbook\n---\n");
});

test("a link on the way to .botapp/skills is neither walked nor written through", async (t) => {
  const node = await makeNode("node-shared-link-");
  t.after(() => rm(node.root, { recursive: true, force: true, maxRetries: 5 }));
  const outside = await mkdtemp(path.join(tmpdir(), "node-shared-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(path.join(outside, "SKILL.md"), "---\nname: Outside\n---\n");
  try { await symlink(outside, path.join(node.appDir, "skills"), process.platform === "win32" ? "junction" : "dir"); }
  catch { return t.skip("links need extra privileges here"); }
  const sync = createNodeSync({ botsRoot: node.root, appDir: node.appDir, vaultFile: node.vaultFile, vaultKeyFile: node.vaultKeyFile, sessionSecretFile: node.sessionSecretFile });
  assert.equal((await sync.manifest()).some((entry) => entry.path.startsWith(".botapp/skills/")), false, "nothing outside is offered");
  await assert.rejects(
    sync.applyIncomingFile(".botapp/skills/handbook/SKILL.md", Buffer.from("---\nname: Handbook\n---\n"), Date.now() + 60_000),
    (error: Error & { status?: number }) => error.status === 409,
  );
  assert.deepEqual(await readdir(outside), ["SKILL.md"], "nothing was written through the link");
});

test("joinPeer and syncAll surface rich credential-free diagnostics instead of bare fetch failed", async (t) => {
  const node = await makeNode("node-diag-");
  t.after(() => rm(node.root, { recursive: true, force: true, maxRetries: 5 }));
  const joinCode = "TB-SECRET-123456-789ABC";
  const self = { id: "local", label: "Mac", url: "https://100.64.0.11" };

  let mode: "dual-timeout" | "tls" | "cf-302" | "cf-403" | "not-found" | "html-200" | "ok" = "dual-timeout";
  const fetcher = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    if (u.pathname === "/api/cluster/redeem") {
      if (mode === "dual-timeout") {
        throw new TypeError("fetch failed", {
          cause: new AggregateError([
            Object.assign(new Error("connect ETIMEDOUT 100.72.10.11:8443"), { code: "ETIMEDOUT", address: "100.72.10.11" }),
            Object.assign(new Error("connect ENETUNREACH fd7a:115c:a1e0::10:8443"), { code: "ENETUNREACH", address: "fd7a:115c:a1e0::10" }),
          ]),
        });
      }
      if (mode === "tls") {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("Hostname/IP does not match certificate's altnames"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
        });
      }
      if (mode === "cf-302") {
        return new Response(null, { status: 302, headers: { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/win?kid=secret" } });
      }
      if (mode === "cf-403") {
        return new Response("<html>Cloudflare Access</html>", { status: 403, headers: { "content-type": "text/html", "cf-ray": "abc", "cf-mitigated": "challenge" } });
      }
      if (mode === "not-found") {
        return new Response("not found", { status: 404 });
      }
      if (mode === "html-200") {
        return new Response("<!doctype html><title>Other App</title>", { status: 200, headers: { "content-type": "text/html" } });
      }
      return Response.json({ clusterId: "c1", clusterToken: "super-secret-cluster-token", peerId: "win", peerLabel: "Windows PC" });
    }
    if (u.pathname === "/api/cluster/manifest") {
      if (mode === "dual-timeout") {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED 100.72.10.11:8443"), { code: "ECONNREFUSED", address: "100.72.10.11" }),
        });
      }
      return Response.json({ files: [] });
    }
    assert.ok(init);
    return new Response("not found", { status: 404 });
  };

  const sync = createNodeSync({ botsRoot: node.root, ...node, fetcher });
  const peerUrl = "https://100.72.10.11:8443";

  // 1. Dual-stack timeout: never "fetch failed", never leaks raw private IPs or join code
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.status, 504);
    assert.equal(err.diagnostic.category, "timeout");
    assert.equal(err.diagnostic.addressFamily, "IPv4+IPv6");
    assert.equal(err.diagnostic.errorCode, "ETIMEDOUT");
    assert.equal(err.diagnostic.url, "https://<private-ipv4>:8443/api/cluster/redeem");
    assert.doesNotMatch(err.message, /^fetch failed$/i);
    assert.doesNotMatch(err.message, /100\.72\.10\.11|fd7a:115c:a1e0::10|TB-SECRET/);
    return true;
  });

  // 2. TLS error
  mode = "tls";
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "tls");
    assert.equal(err.diagnostic.errorCode, "ERR_TLS_CERT_ALTNAME_INVALID");
    return true;
  });

  // 3. Cloudflare Access 302 redirect
  mode = "cf-302";
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "cloudflare_access");
    assert.equal(err.diagnostic.cloudflareAccess, true);
    assert.equal(err.diagnostic.httpStatus, 302);
    assert.equal(err.diagnostic.redirectTarget, "https://team.cloudflareaccess.com");
    return true;
  });

  // 4. Cloudflare Access 403 block
  mode = "cf-403";
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "cloudflare_access");
    assert.equal(err.diagnostic.httpStatus, 403);
    return true;
  });

  // 5. 404 wrong endpoint / another service on that port
  mode = "not-found";
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "http_status");
    assert.equal(err.diagnostic.httpStatus, 404);
    assert.match(err.message, /endpoint not found/i);
    return true;
  });

  // 6. HTTP 200 HTML (non-JSON service)
  mode = "html-200";
  await assert.rejects(sync.joinPeer({ peerUrl, code: joinCode, self }), (err: unknown) => {
    assert.ok(err instanceof PeerRequestError);
    assert.equal(err.diagnostic.category, "invalid_response");
    assert.equal(err.diagnostic.httpStatus, 200);
    return true;
  });

  // 7. Successful join, then failing syncAll persists diagnostic and clears on recovery
  mode = "ok";
  await sync.joinPeer({ peerUrl, code: joinCode, self });
  mode = "dual-timeout";
  const failed = await sync.syncAll();
  assert.equal(failed.length, 1);
  assert.ok(failed[0].error);
  assert.doesNotMatch(failed[0].error!, /^fetch failed$/i);
  assert.doesNotMatch(failed[0].error!, /100\.72\.10\.11|super-secret-cluster-token/);
  assert.equal(failed[0].diagnostic?.category, "connection_refused");
  assert.equal(failed[0].diagnostic?.errorCode, "ECONNREFUSED");
  const statusAfterFail = await sync.status();
  assert.equal(statusAfterFail.peers[0].lastDiagnostic?.category, "connection_refused");
  assert.match(statusAfterFail.peers[0].lastError!, /ECONNREFUSED/);

  mode = "ok";
  const recovered = await sync.syncAll();
  assert.equal(recovered[0].error, undefined);
  const statusAfterOk = await sync.status();
  assert.equal(statusAfterOk.peers[0].lastError, null);
  assert.equal(statusAfterOk.peers[0].lastDiagnostic, null);
});

test("syncAll keeps local non-transport errors redacted without mislabelling them as network errors", async (t) => {
  const node = await makeNode("node-local-err-");
  t.after(() => rm(node.root, { recursive: true, force: true, maxRetries: 5 }));
  const clusterDir = path.join(node.appDir, "machines");
  await mkdir(clusterDir, { recursive: true });
  await writeFile(path.join(clusterDir, "cluster.json"), JSON.stringify({
    clusterId: "c1",
    clusterToken: "tok",
    peers: [
      { id: "bad-url", label: "HTTP Peer", url: "http://100.72.10.11:8443", lastSyncedAt: null, lastError: null, requirePrivate: true },
      { id: "fs-err", label: "FS Peer", url: "https://100.72.10.11:8443", lastSyncedAt: null, lastError: null, requirePrivate: true },
    ],
  }));

  const sync = createNodeSync({
    botsRoot: node.root,
    ...node,
    beforeManifest: async () => {
      throw Object.assign(new Error("EACCES: permission denied for 100.72.10.11"), { code: "EACCES" });
    },
    fetcher: async () => Response.json({ files: [] }),
  });

  const results = await sync.syncAll();
  assert.equal(results.length, 2);
  assert.equal(results[0].error, "Peer URL must be HTTPS or loopback HTTP.");
  assert.equal(results[0].diagnostic, undefined);
  assert.doesNotMatch(results[0].error!, /Network error|Nothing answered/);
  assert.match(results[1].error!, /EACCES: permission denied for <private-ipv4>/);
  assert.equal(results[1].diagnostic, undefined);
  assert.doesNotMatch(results[1].error!, /Network error|100\.72\.10\.11/);
});

/** In-memory HTTP bridge routing `/api/cluster/*` requests to a target NodeSync instance. */
function clusterBridgeTo(target: NodeSync) {
  return async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const hdrs = (init.headers as Record<string, string> | undefined) ?? {};
    const auth = hdrs.authorization;
    const clientCapabilities = parseSyncCapabilitiesHeader(hdrs[SYNC_CAPABILITIES_HEADER]);
    if (u.pathname === "/api/cluster/redeem" && init.method === "POST") {
      try { return Response.json(await target.redeemJoinCode(JSON.parse(String(init.body)))); }
      catch (e: any) { return Response.json({ error: e.message }, { status: e.status ?? 400 }); }
    }
    if (!(await target.verifyBearer(auth))) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (u.pathname === "/api/cluster/manifest") {
      const environmentId = await target.selfEnvironmentId();
      return Response.json({
        files: await target.manifest({ clientCapabilities }),
        capabilities: SYNC_CAPABILITIES,
        ...(environmentId ? { environmentId } : {}),
      });
    }
    if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET")) {
      const file = await target.readSyncFile(u.searchParams.get("path") ?? "", { clientCapabilities });
      return file ? new Response(new Uint8Array(file.bytes)) : new Response("not found", { status: 404 });
    }
    if (u.pathname === "/api/cluster/file" && init.method === "PUT") {
      const body = JSON.parse(String(init.body));
      const senderEnvironmentId = typeof body.senderEnvironmentId === "string" && body.senderEnvironmentId.trim() && body.senderEnvironmentId.trim() !== "local"
        ? body.senderEnvironmentId.trim()
        : undefined;
      const applied = await target.applyIncomingFile(
        body.path,
        Buffer.from(body.contentBase64, "base64"),
        body.mtimeMs,
        body.epoch,
        {
          ...(typeof body.starter === "boolean" ? { incomingStarter: body.starter } : {}),
          ...(senderEnvironmentId ? { senderEnvironmentId } : {}),
          clientCapabilities,
        },
      );
      return Response.json({ applied });
    }
    return new Response("not found", { status: 404 });
  };
}

/** Minimal stub T3 server for two-node provisioner convergence tests. */
async function startStubT3(initialProjects: Array<{ id: string; workspaceRoot: string; title?: string; defaultModelSelection?: unknown }> = []) {
  const projects = [...initialProjects];
  const createdProjects: Array<{ projectId: string; workspaceRoot: string }> = [];
  const launchedThreads: Array<{ projectId: string; threadId: string; title: string }> = [];
  const http = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/websocket-ticket/rpc") res.end(JSON.stringify({ ticket: "t" }));
    else if (req.url === "/api/projects") res.end(JSON.stringify({ projects }));
    else { res.statusCode = 404; res.end("{}"); }
  });
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
      if (msg._tag !== "Request") return;
      if (msg.tag === "server.getConfig") {
        ws.send(JSON.stringify({
          _tag: "Exit",
          requestId: msg.id,
          exit: { _tag: "Success", value: { providers: [{ instanceId: "fixture", enabled: true, status: "ready", models: [{ slug: "fixture-model", isDefault: true }] }] } },
        }));
        return;
      }
      if (msg.payload?.type === "project.create") {
        projects.push({ id: msg.payload.projectId, workspaceRoot: msg.payload.workspaceRoot, title: msg.payload.title, defaultModelSelection: msg.payload.defaultModelSelection });
        createdProjects.push({ projectId: msg.payload.projectId, workspaceRoot: msg.payload.workspaceRoot });
      }
      if (msg.tag === "orchestration.launchThread") {
        launchedThreads.push({ projectId: msg.payload.projectId, threadId: msg.payload.threadId, title: msg.payload.title });
      }
      ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value: {} } }));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    projects,
    createdProjects,
    launchedThreads,
    close: async () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}

test("two-node bidirectional sync with live provisioners converges with zero ping-pong and syncs portable edits (#558)", async (t) => {
  const mac = await makeNode("node-prov-mac-");
  const linux = await makeNode("node-prov-linux-");
  t.after(() => Promise.all([
    rm(mac.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(linux.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));

  // Seed macOS primary with `alpha` (non-primary, sorts first) and `threebot` (primary), already provisioned on Mac T3.
  const past = new Date(Date.now() - 60_000);
  const pastIso = past.toISOString();
  await writeFile(mac.vaultKeyFile, Buffer.from("0123456789abcdef0123456789abcdef"));
  await writeFile(mac.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
  await writeFile(mac.sessionSecretFile, "shared-session");
  await mkdir(path.join(mac.root, "alpha", ".bot"), { recursive: true });
  await mkdir(path.join(mac.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(mac.root, "alpha", ".bot", "bot.json"), JSON.stringify({
    name: "Alpha", label: "Helper", primary: false, projectId: "proj-mac-alpha", mainThreadId: "thread-mac-alpha",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: pastIso,
  }, null, 2) + "\n");
  await writeFile(path.join(mac.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Main", primary: true, projectId: "proj-mac-threebot", mainThreadId: "thread-mac-threebot",
    provisioningMain: { projectId: "proj-mac-threebot", threadId: "stale", commandId: "stale-cmd" },
    createdAt: "2026-01-02T00:00:00.000Z", updatedAt: pastIso,
  }, null, 2) + "\n");
  await writeFile(path.join(mac.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
  for (const f of [
    path.join(mac.root, "alpha", ".bot", "bot.json"),
    path.join(mac.root, "threebot", ".bot", "bot.json"),
    path.join(mac.appDir, "main-bot.json"),
  ]) await utimes(f, past, past);

  const macBots = createMainBotRegistry({ botsRoot: mac.root });
  const linuxBots = createMainBotRegistry({ botsRoot: linux.root });
  // Freshly booted Linux node starts with 0 bots and writes `{"slug": null}` with a NEWER mtimeMs!
  assert.deepEqual(await linuxBots.list(), []);
  assert.deepEqual(JSON.parse(await readFile(path.join(linux.appDir, "main-bot.json"), "utf8")), { slug: null });

  const macT3 = await startStubT3([
    { id: "proj-mac-alpha", workspaceRoot: path.join(mac.root, "alpha"), title: "Alpha" },
    { id: "proj-mac-threebot", workspaceRoot: path.join(mac.root, "threebot"), title: "Threebot" },
  ]);
  const linuxT3 = await startStubT3([]);
  t.after(() => Promise.all([macT3.close(), linuxT3.close()]));

  let macSync!: NodeSync;
  let linuxSync!: NodeSync;
  const applyFor = (registry: ReturnType<typeof createMainBotRegistry>) => async (rel: string, write: () => Promise<boolean>) => {
    if (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) return registry.applyExternal(write);
    return write();
  };
  macSync = createNodeSync({
    botsRoot: mac.root, appDir: mac.appDir, vaultFile: mac.vaultFile,
    vaultKeyFile: mac.vaultKeyFile, sessionSecretFile: mac.sessionSecretFile,
    applyFile: applyFor(macBots),
    fetcher: (url, init) => clusterBridgeTo(linuxSync)(url, init),
  });
  linuxSync = createNodeSync({
    botsRoot: linux.root, appDir: linux.appDir, vaultFile: linux.vaultFile,
    vaultKeyFile: linux.vaultKeyFile, sessionSecretFile: linux.sessionSecretFile,
    applyFile: applyFor(linuxBots),
    fetcher: (url, init) => clusterBridgeTo(macSync)(url, init),
  });

  // Join Linux -> Mac.
  const { code } = await macSync.createJoinCode();
  const joined = await linuxSync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-linux", label: "Linux", url: "https://100.64.0.11" } });
  assert.equal(joined.synced.pulled >= 3, true);

  // Verify Linux did not receive Mac's machine-local IDs or provisioningMain, and preserved `threebot` as primary!
  const linuxThreebotBeforeProv = JSON.parse(await readFile(path.join(linux.root, "threebot", ".bot", "bot.json"), "utf8"));
  assert.equal(linuxThreebotBeforeProv.projectId, undefined);
  assert.equal(linuxThreebotBeforeProv.mainThreadId, undefined);
  assert.equal(linuxThreebotBeforeProv.provisioningMain, undefined);
  assert.deepEqual(JSON.parse(await readFile(path.join(linux.appDir, "main-bot.json"), "utf8")), { slug: "threebot" });

  // Start live provisioners on BOTH nodes.
  const macProv = startProvisioner({
    t3Url: macT3.url, token: "mac-tok", intervalMs: 60_000,
    localEnvironmentId: async () => "env-mac",
    listBots: macBots.list, saveBot: (slug, patch, opts) => macBots.save(slug, patch, opts), getSettings: async () => ({}),
  });
  const linuxProv = startProvisioner({
    t3Url: linuxT3.url, token: "linux-tok", intervalMs: 60_000,
    localEnvironmentId: async () => "env-linux",
    listBots: linuxBots.list, saveBot: (slug, patch, opts) => linuxBots.save(slug, patch, opts), getSettings: async () => ({}),
  });
  t.after(() => { macProv.stop(); linuxProv.stop(); });

  // Run 5 rounds of interleaved provisioner ticks + bidirectional syncs.
  for (let round = 0; round < 5; round++) {
    await macProv.runNow();
    await linuxProv.runNow();
    const m2l = await macSync.syncAll();
    const l2m = await linuxSync.syncAll();
    if (round >= 1) {
      assert.deepEqual({ pulled: m2l[0].pulled, pushed: m2l[0].pushed }, { pulled: 0, pushed: 0 }, `round ${round} mac->linux must converge`);
      assert.deepEqual({ pulled: l2m[0].pulled, pushed: l2m[0].pushed }, { pulled: 0, pushed: 0 }, `round ${round} linux->mac must converge`);
    }
  }

  // Mac spawned ZERO new projects and ZERO new threads, and kept its exact real thread IDs!
  assert.equal(macT3.createdProjects.length, 0, "primary must never create new projects");
  assert.equal(macT3.launchedThreads.length, 0, "primary must never spawn duplicate threads");
  assert.equal((await macBots.get("threebot"))?.projectId, "proj-mac-threebot");
  assert.equal((await macBots.get("threebot"))?.mainThreadId, "thread-mac-threebot");
  assert.equal((await macBots.get("threebot"))?.primary, true);

  // Linux created exactly 1 project + 1 thread per bot (2 total) and NEVER looped!
  assert.equal(linuxT3.createdProjects.length, 2);
  assert.equal(linuxT3.launchedThreads.length, 2);
  const linuxThreebot = await linuxBots.get("threebot");
  assert.ok(linuxThreebot?.projectId && linuxThreebot.projectId !== "proj-mac-threebot");
  assert.ok(linuxThreebot?.mainThreadId && linuxThreebot.mainThreadId !== "thread-mac-threebot");
  assert.equal(linuxThreebot?.primary, true);
  assert.equal((await linuxBots.get("alpha"))?.primary, false);

  // Portable profile edit on Mac syncs to Linux without clobbering Linux's local bindings or spawning threads!
  await macBots.save("threebot", { label: "Mac Edited Label", color: "purple" });
  const pushFromMac = await macSync.syncAll();
  assert.equal(pushFromMac[0].pushed, 1);
  await macProv.runNow();
  await linuxProv.runNow();
  const linuxAfterMacEdit = await linuxBots.get("threebot");
  assert.equal(linuxAfterMacEdit?.label, "Mac Edited Label");
  assert.equal(linuxAfterMacEdit?.color, "purple");
  assert.equal(linuxAfterMacEdit?.projectId, linuxThreebot.projectId, "Linux local projectId preserved");
  assert.equal(linuxAfterMacEdit?.mainThreadId, linuxThreebot.mainThreadId, "Linux local mainThreadId preserved");
  assert.equal(macT3.launchedThreads.length, 0);
  assert.equal(linuxT3.launchedThreads.length, 2);

  // Portable profile edit on Linux syncs back to Mac without clobbering Mac's local bindings!
  await linuxBots.save("threebot", { name: "Threebot Renamed" });
  const laterMtime = new Date(Date.now() + 10_000);
  await utimes(path.join(linux.root, "threebot", ".bot", "bot.json"), laterMtime, laterMtime);
  const pushFromLinux = await linuxSync.syncAll();
  assert.equal(pushFromLinux[0].pushed, 1);
  await macProv.runNow();
  await linuxProv.runNow();
  const macAfterLinuxEdit = await macBots.get("threebot");
  assert.equal(macAfterLinuxEdit?.name, "Threebot Renamed");
  assert.equal(macAfterLinuxEdit?.projectId, "proj-mac-threebot", "Mac local projectId preserved");
  assert.equal(macAfterLinuxEdit?.mainThreadId, "thread-mac-threebot", "Mac local mainThreadId preserved");
  assert.equal(macT3.launchedThreads.length, 0);
  assert.equal(linuxT3.launchedThreads.length, 2);

  // Final sync in both directions is a complete no-op.
  assert.deepEqual(await macSync.syncAll().then((r) => ({ pulled: r[0].pulled, pushed: r[0].pushed })), { pulled: 0, pushed: 0 });
  assert.deepEqual(await linuxSync.syncAll().then((r) => ({ pulled: r[0].pulled, pushed: r[0].pushed })), { pulled: 0, pushed: 0 });
});

test("mixed-version peer safety: patched primary with unpatched 0.1.62 peer (and reverse) converges without clobbering (#558)", async (t) => {
  // Part A: Patched primary + simulated unpatched 0.1.62 peer pushing raw bot.json with foreign projectId/mainThreadId.
  const primary = await makeNode("node-mixed-primary-");
  const legacyDir = await makeNode("node-mixed-legacy-");
  t.after(() => Promise.all([
    rm(primary.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(legacyDir.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));

  const past = new Date(Date.now() - 60_000);
  await mkdir(path.join(primary.root, "threebot", ".bot"), { recursive: true });
  const primaryBotFile = path.join(primary.root, "threebot", ".bot", "bot.json");
  await writeFile(primaryBotFile, JSON.stringify({
    name: "Threebot", label: "Primary", primary: true,
    projectId: "proj-mac", mainThreadId: "thread-mac",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: past.toISOString(),
  }, null, 2) + "\n");
  await utimes(primaryBotFile, past, past);

  const primaryBots = createMainBotRegistry({ botsRoot: primary.root });
  const primarySync = createNodeSync({
    botsRoot: primary.root, appDir: primary.appDir, vaultFile: primary.vaultFile,
    vaultKeyFile: primary.vaultKeyFile, sessionSecretFile: primary.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? primaryBots.applyExternal(write) : write(),
  });

  // Unpatched 0.1.62 peer pulls portable bot.json, provisions locally, and PUTs raw bot.json with foreign IDs & newer mtime.
  const pulled = await primarySync.readSyncFile("threebot/.bot/bot.json");
  assert.ok(pulled);
  const legacyObj = JSON.parse(pulled!.bytes.toString("utf8"));
  assert.equal(legacyObj.projectId, undefined);
  assert.equal(legacyObj.mainThreadId, undefined);

  const legacyMtime = Date.now();
  const legacyRawBytes = Buffer.from(JSON.stringify({
    ...legacyObj,
    projectId: "proj-legacy-0162",
    mainThreadId: "thread-legacy-0162",
    provisioningMain: { projectId: "proj-legacy-0162", threadId: "t", commandId: "c" },
  }, null, 2) + "\n");
  const applied = await primarySync.applyIncomingFile("threebot/.bot/bot.json", legacyRawBytes, legacyMtime);
  assert.equal(applied, false, "identical portable content does not rewrite primary bot.json");
  assert.equal(Math.floor((await stat(primaryBotFile)).mtimeMs), legacyMtime, "mtime aligns with legacy peer so it stops pushing");
  const primaryAfter = await primaryBots.get("threebot");
  assert.equal(primaryAfter?.projectId, "proj-mac", "primary projectId untouched");
  assert.equal(primaryAfter?.mainThreadId, "thread-mac", "primary mainThreadId untouched");

  // Even when the 0.1.62 peer ALSO bumps updatedAt (as 0.1.62's saveBot does), primary merges portable fields and keeps its local IDs.
  const legacyMtime2 = legacyMtime + 5_000;
  const legacyRawBytes2 = Buffer.from(JSON.stringify({
    ...legacyObj,
    projectId: "proj-legacy-0162",
    mainThreadId: "thread-legacy-0162",
    updatedAt: new Date(legacyMtime2).toISOString(),
  }, null, 2) + "\n");
  const applied2 = await primarySync.applyIncomingFile("threebot/.bot/bot.json", legacyRawBytes2, legacyMtime2);
  assert.equal(applied2, true);
  const primaryAfter2 = await primaryBots.get("threebot");
  assert.equal(primaryAfter2?.projectId, "proj-mac", "primary projectId STILL preserved");
  assert.equal(primaryAfter2?.mainThreadId, "thread-mac", "primary mainThreadId STILL preserved");
  assert.equal(Math.floor((await stat(primaryBotFile)).mtimeMs), legacyMtime2);

  // Part A2: Patched primary rejects a newer 0.1.62 starter `threebot` (newer createdAt + newer mtime) via PUT,
  // AND rejects a legacy 0.1.62 empty managed `AGENTS.md` from wiping out primary's standing instructions!
  const starterMtime = legacyMtime2 + 10_000;
  const starterBytes = Buffer.from(JSON.stringify({
    name: "Threebot", label: "", primary: true,
    projectId: "proj-starter-0162", mainThreadId: "thread-starter-0162",
    createdAt: "2026-12-21T10:00:00.000Z", updatedAt: "2026-12-21T10:00:00.000Z",
  }, null, 2) + "\n");
  const starterApplied = await primarySync.applyIncomingFile("threebot/.bot/bot.json", starterBytes, starterMtime);
  assert.equal(starterApplied, false, "newer colliding starter bot must not overwrite established primary bot");
  assert.equal((await primaryBots.get("threebot"))?.label, "Primary");

  const macManaged = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: "/Users/mac/bots/threebot", projectId: "proj-mac", mainThreadId: "thread-mac" },
    settings: {},
    botsRoot: "/Users/mac/bots",
  });
  await writeFile(path.join(primary.root, "threebot", "AGENTS.md"), composeAgentsMd("Primary instructions.", macManaged));
  await utimes(path.join(primary.root, "threebot", "AGENTS.md"), past, past);
  const legacyEmptyManaged = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: "/home/legacy/bots/threebot", projectId: "proj-legacy", mainThreadId: "thread-legacy" },
    settings: {},
    botsRoot: "/home/legacy/bots",
  });
  const legacyEmptyApplied = await primarySync.applyIncomingFile(
    "threebot/AGENTS.md",
    Buffer.from(composeAgentsMd("", legacyEmptyManaged), "utf8"),
    Date.now() + 60_000,
  );
  assert.equal(legacyEmptyApplied, false, "legacy 0.1.62 starter empty AGENTS.md must not wipe primary instructions");
  assert.equal(ownerText(await readFile(path.join(primary.root, "threebot", "AGENTS.md"), "utf8")), "Primary instructions.");

  // Part A3: Unpatched 0.1.62 client PULLING from patched primary (no x-threebot-sync-capabilities header):
  // - Initial join pull (when 0.1.62 has no local copy) gets portable bot.json (no Mac IDs) & full AGENTS.md.
  // - After 0.1.62 provisions locally and primary edits label + AGENTS.md (newer mtime), 0.1.62's subsequent
  //   pull sees mtimeMs: 1 < local mtime and NEVER erases 0.1.62's live projectId/mainThreadId or managed block!
  const legacyCaps = parseSyncCapabilitiesHeader(undefined);
  const legacyManifest = await primarySync.manifest({ clientCapabilities: legacyCaps });
  const legacyBotEntry = legacyManifest.find((e) => e.path === "threebot/.bot/bot.json")!;
  const legacyAgentsEntry = legacyManifest.find((e) => e.path === "threebot/AGENTS.md")!;
  assert.equal(legacyBotEntry.mtimeMs, 1, "unplaced bot advertised with mtimeMs=1 to legacy 0.1.62 pullers");
  assert.equal(legacyAgentsEntry.mtimeMs, 1, "AGENTS.md advertised with mtimeMs=1 to legacy 0.1.62 pullers");
  const legacyBotFile = await primarySync.readSyncFile("threebot/.bot/bot.json", { clientCapabilities: legacyCaps });
  assert.ok(legacyBotFile && legacyBotFile.sha256 === legacyBotEntry.sha256);
  assert.equal(JSON.parse(legacyBotFile!.bytes.toString("utf8")).projectId, undefined);
  const legacyAgentsFile = await primarySync.readSyncFile("threebot/AGENTS.md", { clientCapabilities: legacyCaps });
  assert.ok(legacyAgentsFile && legacyAgentsFile.sha256 === legacyAgentsEntry.sha256);
  assert.match(legacyAgentsFile!.bytes.toString("utf8"), /<!-- bot:managed:start -->/, "legacy 0.1.62 bootstrap gets full AGENTS.md");
  // Simulate 0.1.62 already having provisioned `threebot` at T > 1: primary edits label -> legacy pull skips it!
  await primaryBots.save("threebot", { label: "Edited After 0.1.62 Joined" });
  const legacyManifestAfterEdit = await primarySync.manifest({ clientCapabilities: legacyCaps });
  const entryAfterEdit = legacyManifestAfterEdit.find((e) => e.path === "threebot/.bot/bot.json")!;
  assert.equal(entryAfterEdit.mtimeMs, 1, "0.1.62 with local mtime > 1 will NOT pull and erase its own bindings");

  // Part B: Real raw-overwrite 0.1.62 Primary (no `capabilities`, sends raw bot.json, no `main-bot.json`) <-> Patched Joining Peer.
  const legacyPrimaryBots: Record<string, { bytes: Buffer; mtimeMs: number }> = {
    "alpha/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({ name: "Alpha", primary: false, projectId: "p-0162-a", mainThreadId: "t-0162-a", createdAt: "2026-01-01T00:00:00.000Z" }) + "\n"),
      mtimeMs: past.getTime(),
    },
    "ops/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({ name: "Ops", primary: true, projectId: "p-0162-ops", mainThreadId: "t-0162-ops", createdAt: "2026-01-02T00:00:00.000Z" }) + "\n"),
      mtimeMs: past.getTime(),
    },
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({ name: "Threebot", label: "Real 0.1.62", primary: false, projectId: "p-0162-main", mainThreadId: "t-0162-main", createdAt: "2026-01-03T00:00:00.000Z" }) + "\n"),
      mtimeMs: past.getTime(),
    },
  };
  const legacyPuts: string[] = [];
  const legacyPrimaryFetcher = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    if (u.pathname === "/api/cluster/redeem") return Response.json({ clusterId: "c1", clusterToken: "tok", peerId: "mac-0162", peerLabel: "Mac 0.1.62" });
    if (u.pathname === "/api/cluster/manifest") {
      return Response.json({
        files: Object.entries(legacyPrimaryBots).map(([p, f]) => ({
          path: p,
          sha256: createHash("sha256").update(f.bytes).digest("hex"),
          size: f.bytes.length,
          mtimeMs: f.mtimeMs,
        })),
      });
    }
    if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET")) {
      const f = legacyPrimaryBots[u.searchParams.get("path") ?? ""];
      return f ? new Response(new Uint8Array(f.bytes)) : new Response("not found", { status: 404 });
    }
    if (u.pathname === "/api/cluster/file" && init.method === "PUT") {
      const body = JSON.parse(String(init.body));
      legacyPuts.push(body.path);
      // Real 0.1.62 raw-overwrite semantics: replaces the stored bytes verbatim when newer!
      const incoming = Buffer.from(body.contentBase64, "base64");
      const existing = legacyPrimaryBots[body.path];
      if (!existing || body.mtimeMs > existing.mtimeMs) {
        legacyPrimaryBots[body.path] = { bytes: incoming, mtimeMs: body.mtimeMs };
      }
      return Response.json({ applied: true });
    }
    return new Response("not found", { status: 404 });
  };

  // Fresh patched joiner ALREADY created and selected its own starter `threebot` (with newer createdAt & mtime)!
  await mkdir(path.join(legacyDir.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(legacyDir.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "", primary: true, createdAt: "2026-12-21T10:00:00.000Z",
  }, null, 2) + "\n");
  await writeFile(path.join(legacyDir.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
  const patchedJoinerBots = createMainBotRegistry({ botsRoot: legacyDir.root });
  assert.equal((await patchedJoinerBots.get("threebot"))?.primary, true);
  const patchedJoinerT3 = await startStubT3([]);
  t.after(() => patchedJoinerT3.close());
  const patchedJoinerSync = createNodeSync({
    botsRoot: legacyDir.root, appDir: legacyDir.appDir, vaultFile: legacyDir.vaultFile,
    vaultKeyFile: legacyDir.vaultKeyFile, sessionSecretFile: legacyDir.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? patchedJoinerBots.applyExternal(write) : write(),
    fetcher: legacyPrimaryFetcher,
  });

  await patchedJoinerSync.joinPeer({ peerUrl: "https://100.64.0.10", code: "TB-111111-222222-333333", self: { id: "env-linux", label: "Linux", url: "https://100.64.0.11" } });
  const joinerProv = startProvisioner({
    t3Url: patchedJoinerT3.url, token: "t", intervalMs: 60_000,
    localEnvironmentId: async () => "env-linux",
    listBots: patchedJoinerBots.list, saveBot: (slug, patch, opts) => patchedJoinerBots.save(slug, patch, opts), getSettings: async () => ({}),
  });
  t.after(() => joinerProv.stop());
  await joinerProv.runNow();

  // Patched joiner adopted `ops` as main bot from the 0.1.62 primary's `primary: true` flag despite its prior starter selection!
  assert.equal((await patchedJoinerBots.get("ops"))?.primary, true);
  assert.equal((await patchedJoinerBots.get("threebot"))?.primary, false);
  assert.equal((await patchedJoinerBots.get("threebot"))?.label, "Real 0.1.62");
  assert.notEqual((await patchedJoinerBots.get("ops"))?.projectId, "p-0162-ops");
  assert.equal(patchedJoinerT3.launchedThreads.length, 3);

  // After a patched-side portable edit on `threebot`, patched peer merges its portable fields into the legacy
  // 0.1.62 peer's raw `bot.json` on the sender side so the edit converges WITHOUT erasing `0.1.62`'s live
  // `projectId`/`mainThreadId` or `primary` flag!
  await patchedJoinerBots.save("threebot", { label: "Edited on patched" });
  legacyPuts.length = 0;
  const afterEditSync = await patchedJoinerSync.syncAll();
  assert.equal(afterEditSync[0].pulled, 0);
  assert.equal(legacyPuts.filter((p) => p === "threebot/.bot/bot.json").length, 1, "patched peer delivers sender-merged edit to legacy 0.1.62 peer");
  const legacyThreebotAfter = JSON.parse(legacyPrimaryBots["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(legacyThreebotAfter.label, "Edited on patched", "legacy 0.1.62 peer receives patched label edit");
  assert.equal(legacyThreebotAfter.projectId, "p-0162-main", "0.1.62 primary projectId stays intact");
  assert.equal(legacyThreebotAfter.mainThreadId, "t-0162-main", "0.1.62 primary mainThreadId stays intact");
  assert.equal(legacyThreebotAfter.primary, false, "0.1.62 primary flag stays intact");
});

test("fresh joining node with starter threebot (newer mtimeMs) yields to primary's real threebot while unique local bots still push (#558)", async (t) => {
  const primary = await makeNode("node-starter-primary-");
  const joiner = await makeNode("node-starter-joiner-");
  t.after(() => Promise.all([
    rm(primary.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(joiner.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));

  const past = new Date(Date.now() - 120_000);
  const avatarHash = "a".repeat(64);
  await writeFile(primary.vaultKeyFile, Buffer.from("0123456789abcdef0123456789abcdef"));
  await writeFile(primary.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
  await writeFile(primary.sessionSecretFile, "shared");
  await mkdir(path.join(primary.root, "threebot", ".bot"), { recursive: true });
  const primaryThreebot = path.join(primary.root, "threebot", ".bot", "bot.json");
  await writeFile(primaryThreebot, JSON.stringify({
    name: "Threebot", label: "Real Primary Bot", avatarImage: `/api/bots/threebot/avatar/${avatarHash}.png`,
    primary: true, projectId: "proj-mac", mainThreadId: "thread-mac", createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  const primaryManaged = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(primary.root, "threebot"), projectId: "proj-mac", mainThreadId: "thread-mac" },
    settings: {},
    botsRoot: primary.root,
  });
  await writeFile(path.join(primary.root, "threebot", "AGENTS.md"), composeAgentsMd("Established primary standing instructions.", primaryManaged));
  await writeFile(path.join(primary.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
  await writeFile(path.join(primary.appDir, "shared-memory.md"), "# Old primary shared memory\n");
  await utimes(primaryThreebot, past, past);
  await utimes(path.join(primary.root, "threebot", "AGENTS.md"), past, past);
  await utimes(path.join(primary.appDir, "main-bot.json"), past, past);
  await utimes(path.join(primary.appDir, "shared-memory.md"), past, past);

  // Joiner already booted and created a blank starter `threebot` (with empty owner AGENTS.md!) + a unique bot `linux-only` + newer shared-memory.md!
  await mkdir(path.join(joiner.root, "threebot", ".bot"), { recursive: true });
  await mkdir(path.join(joiner.root, "linux-only", ".bot"), { recursive: true });
  await writeFile(path.join(joiner.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "", primary: true, projectId: "proj-linux-starter", mainThreadId: "thread-linux-starter",
    createdAt: "2026-12-21T10:00:00.000Z",
  }, null, 2) + "\n");
  const starterManaged = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(joiner.root, "threebot"), projectId: "proj-linux-starter", mainThreadId: "thread-linux-starter" },
    settings: {},
    botsRoot: joiner.root,
  });
  await writeFile(path.join(joiner.root, "threebot", "AGENTS.md"), composeAgentsMd("", starterManaged));
  await writeFile(path.join(joiner.root, "linux-only", ".bot", "bot.json"), JSON.stringify({
    name: "Linux Only", label: "Local tool", primary: false, projectId: "proj-linux-only", mainThreadId: "thread-linux-only",
    createdAt: "2026-12-21T10:00:01.000Z",
  }, null, 2) + "\n");
  await writeFile(path.join(joiner.appDir, "main-bot.json"), JSON.stringify({ slug: null }, null, 2) + "\n");
  await writeFile(path.join(joiner.appDir, "shared-memory.md"), "# Newer joiner shared memory\n");

  const primarySync = createNodeSync({
    botsRoot: primary.root, appDir: primary.appDir, vaultFile: primary.vaultFile,
    vaultKeyFile: primary.vaultKeyFile, sessionSecretFile: primary.sessionSecretFile,
  });
  const joinerSync = createNodeSync({
    botsRoot: joiner.root, appDir: joiner.appDir, vaultFile: joiner.vaultFile,
    vaultKeyFile: joiner.vaultKeyFile, sessionSecretFile: joiner.sessionSecretFile,
    fetcher: clusterBridgeTo(primarySync),
  });

  const { code } = await primarySync.createJoinCode();
  await joinerSync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-linux", label: "Linux", url: "https://100.64.0.11" } });

  // Joiner received primary's real `threebot` profile while keeping joiner's own local bindings!
  const joinerThreebot = JSON.parse(await readFile(path.join(joiner.root, "threebot", ".bot", "bot.json"), "utf8"));
  assert.equal(joinerThreebot.label, "Real Primary Bot");
  assert.equal(joinerThreebot.avatarImage, `/api/bots/threebot/avatar/${avatarHash}.png`);
  assert.equal(joinerThreebot.projectId, "proj-linux-starter");
  assert.equal(joinerThreebot.mainThreadId, "thread-linux-starter");
  assert.deepEqual(JSON.parse(await readFile(path.join(joiner.appDir, "main-bot.json"), "utf8")), { slug: "threebot" });

  // Primary's real `threebot` AND its standing instructions in AGENTS.md were NOT erased by joiner's starter!
  const primaryThreebotAfter = JSON.parse(await readFile(primaryThreebot, "utf8"));
  assert.equal(primaryThreebotAfter.label, "Real Primary Bot");
  assert.equal(primaryThreebotAfter.projectId, "proj-mac");
  assert.equal(primaryThreebotAfter.mainThreadId, "thread-mac");
  assert.equal(ownerText(await readFile(path.join(primary.root, "threebot", "AGENTS.md"), "utf8")), "Established primary standing instructions.");
  assert.equal(ownerText(await readFile(path.join(joiner.root, "threebot", "AGENTS.md"), "utf8")), "Established primary standing instructions.");
  const primaryLinuxOnly = JSON.parse(await readFile(path.join(primary.root, "linux-only", ".bot", "bot.json"), "utf8"));
  assert.equal(primaryLinuxOnly.name, "Linux Only");
  assert.equal(primaryLinuxOnly.projectId, undefined, "pushed unplaced bot does not leak joiner's local projectId");
  // Unrelated newer local files (like shared-memory.md) are NOT discarded on initial join!
  assert.equal(await readFile(path.join(joiner.appDir, "shared-memory.md"), "utf8"), "# Newer joiner shared memory\n");
  assert.equal(await readFile(path.join(primary.appDir, "shared-memory.md"), "utf8"), "# Newer joiner shared memory\n");

  // Follow-up sync converges to 0 pulls / 0 pushes.
  const next = await joinerSync.syncAll();
  assert.deepEqual({ pulled: next[0].pulled, pushed: next[0].pushed }, { pulled: 0, pushed: 0 });
});

test("planned move (recordMovePlacement) and unplanned failover (recordFailoverPlacement) preserve placement bindings across sync (#558)", async (t) => {
  const nas = await makeNode("node-move-nas-");
  const m5 = await makeNode("node-move-m5-");
  t.after(() => Promise.all([
    rm(nas.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(m5.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));

  await writeFile(nas.vaultKeyFile, Buffer.from("0123456789abcdef0123456789abcdef"));
  await writeFile(nas.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
  await writeFile(nas.sessionSecretFile, "shared");
  const nasBots = createMainBotRegistry({ botsRoot: nas.root });
  const m5Bots = createMainBotRegistry({ botsRoot: m5.root });
  await mkdir(path.join(nas.root, "ops", ".bot"), { recursive: true });
  await writeFile(path.join(nas.root, "ops", ".bot", "bot.json"), JSON.stringify({
    name: "Ops", primary: true, projectId: "proj-nas", mainThreadId: "thread-nas", createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");

  const nasSync = createNodeSync({
    botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile,
    vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? nasBots.applyExternal(write) : write(),
  });
  const m5Sync = createNodeSync({
    botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile,
    vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? m5Bots.applyExternal(write) : write(),
    fetcher: clusterBridgeTo(nasSync),
  });

  const { code } = await nasSync.createJoinCode();
  await m5Sync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-m5", label: "M5", url: "https://100.64.0.11" } });

  // 1. Planned move on NAS -> M5 (epoch 1).
  const nasBot = (await nasBots.get("ops"))!;
  await nasBots.save("ops", recordMovePlacement(nasBot, {
    sourceEnvironmentId: "env-nas",
    targetEnvironmentId: "env-m5",
    targetProjectId: "proj-m5-moved",
    targetThreadId: "thread-m5-moved",
    at: "2026-12-21T10:00:00.000Z",
  }));
  await m5Sync.syncAll();
  const m5Moved = (await m5Bots.get("ops"))!;
  assert.equal(m5Moved.activeEnvironmentId, "env-m5");
  assert.equal(m5Moved.projectId, "proj-m5-moved");
  assert.equal(m5Moved.mainThreadId, "thread-m5-moved");
  assert.equal(m5Moved.placementEpoch, 1);

  // 2. Unplanned failover on M5 -> NAS (epoch 2), even if NAS has a NEWER mtime at epoch 1!
  await m5Bots.save("ops", recordFailoverPlacement(m5Moved, {
    previousEnvironmentId: "env-m5",
    targetEnvironmentId: "env-nas",
    targetProjectId: "proj-nas-failover",
    targetThreadId: "thread-nas-failover",
    at: "2026-12-21T11:00:00.000Z",
  }));
  const nasFuture = new Date(Date.now() + 60_000);
  await utimes(path.join(nas.root, "ops", ".bot", "bot.json"), nasFuture, nasFuture);
  await m5Sync.syncAll();
  const nasFailover = (await nasBots.get("ops"))!;
  assert.equal(nasFailover.activeEnvironmentId, "env-nas");
  assert.equal(nasFailover.projectId, "proj-nas-failover");
  assert.equal(nasFailover.mainThreadId, "thread-nas-failover");
  assert.equal(nasFailover.placementEpoch, 2);

  // M5's provisioner skips `ops` because `activeEnvironmentId === "env-nas" !== "env-m5"`.
  const m5T3 = await startStubT3([]);
  t.after(() => m5T3.close());
  const m5Prov = startProvisioner({
    t3Url: m5T3.url, token: "t", intervalMs: 60_000,
    localEnvironmentId: async () => "env-m5",
    listBots: m5Bots.list, saveBot: (slug, patch, opts) => m5Bots.save(slug, patch, opts), getSettings: async () => ({}),
  });
  t.after(() => m5Prov.stop());
  await m5Prov.runNow();
  assert.equal(m5T3.launchedThreads.length, 0);

  // 3. Slug reuse: a deleted explicitly placed Bot replaced by a newer Bot at the SAME epoch (2) is NOT
  // resurrected by the older createdAt record!
  const replacementMtime = Date.now() + 120_000;
  const replacementBytes = Buffer.from(JSON.stringify({
    name: "Ops Replacement",
    primary: true,
    activeEnvironmentId: "env-m5",
    projectId: "proj-m5-new",
    mainThreadId: "thread-m5-new",
    placementEpoch: 2,
    createdAt: "2026-12-21T12:00:00.000Z",
  }, null, 2) + "\n");
  const appliedReplacement = await nasSync.applyIncomingFile("ops/.bot/bot.json", replacementBytes, replacementMtime, 2);
  assert.equal(appliedReplacement, true, "newer same-epoch replacement must not be blocked by older originAt");
  const nasAfterReplace = (await nasBots.get("ops"))!;
  assert.equal(nasAfterReplace.activeEnvironmentId, "env-m5");
  assert.equal(nasAfterReplace.mainThreadId, "thread-m5-new");
});

test("custom bot avatar media (.bot/avatar-images/*.png and *.webp) syncs across nodes, checks filename digests, and refuses symlink traversal (#558)", async (t) => {
  const stillBytes = Buffer.from("fake-png-still");
  const animBytes = Buffer.from("fake-webp-anim");
  const petdexBytes = Buffer.from("fake-png-petdex");
  const stillHash = createHash("sha256").update(stillBytes).digest("hex");
  const animHash = createHash("sha256").update(animBytes).digest("hex");
  const petdexHash = createHash("sha256").update(petdexBytes).digest("hex");

  // Path validation checks.
  assert.equal(isAllowedSyncPath(`scout/.bot/avatar-images/${stillHash}.png`), true);
  assert.equal(isAllowedSyncPath(`scout/.bot/avatar-images/${animHash}.webp`), true);
  assert.equal(isAllowedSyncPath(`scout/.bot/avatar-images/${"A".repeat(64)}.png`), false, "uppercase hex rejected");
  assert.equal(isAllowedSyncPath(`scout/.bot/avatar-images/${"a".repeat(63)}.png`), false, "wrong hash length rejected");
  assert.equal(isAllowedSyncPath(`scout/.bot/avatar-images/${stillHash}.svg`), false, "non png/webp rejected");
  assert.equal(isAllowedSyncPath(`scout/.bot/avatar-images/sub/${stillHash}.png`), false, "nested dir rejected");
  assert.equal(isAllowedSyncPath(`scout/.bot/avatar-images/../bot.json`), false, "traversal rejected");
  assert.equal(isAllowedSyncPath(`scout/.bot/avatar-images`), false);

  const nas = await makeNode("node-avatar-nas-");
  const m5 = await makeNode("node-avatar-m5-");
  const outside = await mkdtemp(path.join(tmpdir(), "node-avatar-outside-"));
  t.after(() => Promise.all([
    rm(nas.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(m5.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(outside, { recursive: true, force: true, maxRetries: 5 }),
  ]));

  await writeFile(nas.vaultKeyFile, Buffer.from("0123456789abcdef0123456789abcdef"));
  await writeFile(nas.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
  await writeFile(nas.sessionSecretFile, "shared");
  await mkdir(path.join(nas.root, "ops", ".bot", "avatar-images"), { recursive: true });
  await writeFile(path.join(nas.root, "ops", ".bot", "bot.json"), JSON.stringify({
    name: "Ops",
    avatarImage: `/api/bots/ops/avatar/${stillHash}.png`,
    avatarAnimation: `/api/bots/ops/avatar/${animHash}.webp`,
    avatarPetdex: `/api/bots/ops/avatar/${petdexHash}.png`,
  }));
  await writeFile(path.join(nas.root, "ops", ".bot", "avatar-images", `${stillHash}.png`), stillBytes);
  await writeFile(path.join(nas.root, "ops", ".bot", "avatar-images", `${animHash}.webp`), animBytes);
  await writeFile(path.join(nas.root, "ops", ".bot", "avatar-images", `${petdexHash}.png`), petdexBytes);
  await writeFile(path.join(nas.root, "ops", ".bot", "avatar-images", "ignored.txt"), "nope");

  const nasSync = createNodeSync({
    botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile,
    vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile,
  });
  const nasManifest = (await nasSync.manifest()).map((e) => e.path);
  assert.equal(nasManifest.includes(`ops/.bot/avatar-images/${stillHash}.png`), true);
  assert.equal(nasManifest.includes(`ops/.bot/avatar-images/${animHash}.webp`), true);
  assert.equal(nasManifest.includes(`ops/.bot/avatar-images/${petdexHash}.png`), true);
  assert.equal(nasManifest.some((p) => p.includes("ignored.txt")), false);

  const appliedBatches: string[][] = [];
  const m5Sync = createNodeSync({
    botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile,
    vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile,
    onApplied: (paths) => { appliedBatches.push(paths); },
    fetcher: clusterBridgeTo(nasSync),
  });

  const { code } = await nasSync.createJoinCode();
  await m5Sync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-m5", label: "M5", url: "https://100.64.0.11" } });

  assert.deepEqual(await readFile(path.join(m5.root, "ops", ".bot", "avatar-images", `${stillHash}.png`)), stillBytes);
  assert.deepEqual(await readFile(path.join(m5.root, "ops", ".bot", "avatar-images", `${animHash}.webp`)), animBytes);
  assert.deepEqual(await readFile(path.join(m5.root, "ops", ".bot", "avatar-images", `${petdexHash}.png`)), petdexBytes);
  const flatApplied = appliedBatches.flat();
  assert.equal(flatApplied.includes(`ops/.bot/avatar-images/${stillHash}.png`), true);
  assert.equal(flatApplied.includes(`ops/.bot/avatar-images/${animHash}.webp`), true);
  assert.ok(flatApplied.indexOf(`ops/.bot/avatar-images/${stillHash}.png`) < flatApplied.indexOf("ops/.bot/bot.json"), "avatar media lands before bot.json");

  // Symlink safety: symlinked `.bot/avatar-images` is neither manifested, read, nor written through.
  await mkdir(path.join(m5.root, "linked", ".bot"), { recursive: true });
  await writeFile(path.join(m5.root, "linked", ".bot", "bot.json"), JSON.stringify({ name: "Linked" }));
  await writeFile(path.join(outside, `${stillHash}.png`), Buffer.from("secret-outside"));
  if (!(await linkFolder(outside, path.join(m5.root, "linked", ".bot", "avatar-images")))) return t.skip("links need extra privileges here");
  assert.equal((await m5Sync.manifest()).some((e) => e.path.startsWith("linked/.bot/avatar-images/")), false);
  assert.equal(await m5Sync.readSyncFile(`linked/.bot/avatar-images/${stillHash}.png`), null);
  await assert.rejects(
    m5Sync.applyIncomingFile(`linked/.bot/avatar-images/${animHash}.webp`, animBytes, Date.now() + 60_000),
    (err: Error & { status?: number }) => err.status === 409,
  );
  assert.deepEqual(await readdir(outside), [`${stillHash}.png`], "nothing written through symlinked avatar-images");

  // Digest integrity: mismatched bytes for a hashed avatar filename are rejected on apply and skipped on read.
  await assert.rejects(
    m5Sync.applyIncomingFile(`ops/.bot/avatar-images/${"d".repeat(64)}.png`, Buffer.from("wrong-bytes"), Date.now() + 60_000),
    (err: Error & { status?: number }) => err.status === 400,
  );
  const corruptAvatarPath = path.join(m5.root, "ops", ".bot", "avatar-images", `${stillHash}.png`);
  await writeFile(corruptAvatarPath, Buffer.from("corrupt-newer-bytes"));
  const futureCorrupt = new Date(Date.now() + 120_000);
  await utimes(corruptAvatarPath, futureCorrupt, futureCorrupt);
  assert.equal(await m5Sync.readSyncFile(`ops/.bot/avatar-images/${stillHash}.png`), null);
  // A newer corrupt local avatar MUST NOT block repair by older valid bytes for the same digest!
  const repaired = await m5Sync.applyIncomingFile(`ops/.bot/avatar-images/${stillHash}.png`, stillBytes, Date.now() - 60_000);
  assert.equal(repaired, true, "older valid bytes must repair newer corrupt local avatar");
  assert.deepEqual(await readFile(corruptAvatarPath), stillBytes);
});

test("main-bot.json sync preserves real selection over { slug: null } with newer mtimeMs and replicates explicit switches (#558)", async (t) => {
  assert.equal(isAllowedSyncPath(".botapp/main-bot.json"), true);
  const primary = await makeNode("node-mainbot-primary-");
  const joiner = await makeNode("node-mainbot-joiner-");
  t.after(() => Promise.all([
    rm(primary.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(joiner.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));

  const past = new Date(Date.now() - 60_000);
  for (const node of [primary, joiner]) {
    for (const slug of ["alpha", "beta", "threebot", "zeta"]) {
      await mkdir(path.join(node.root, slug, ".bot"), { recursive: true });
      await writeFile(path.join(node.root, slug, ".bot", "bot.json"), JSON.stringify({ name: slug, createdAt: "2026-01-01T00:00:00.000Z" }));
      await utimes(path.join(node.root, slug, ".bot", "bot.json"), past, past);
    }
  }
  const primaryMainFile = path.join(primary.appDir, "main-bot.json");
  const joinerMainFile = path.join(joiner.appDir, "main-bot.json");
  await writeFile(primaryMainFile, JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
  await utimes(primaryMainFile, past, past);
  await writeFile(joinerMainFile, JSON.stringify({ slug: null }, null, 2) + "\n");

  const primarySync = createNodeSync({
    botsRoot: primary.root, appDir: primary.appDir, vaultFile: primary.vaultFile,
    vaultKeyFile: primary.vaultKeyFile, sessionSecretFile: primary.sessionSecretFile,
  });
  const joinerSync = createNodeSync({
    botsRoot: joiner.root, appDir: joiner.appDir, vaultFile: joiner.vaultFile,
    vaultKeyFile: joiner.vaultKeyFile, sessionSecretFile: joiner.sessionSecretFile,
    fetcher: clusterBridgeTo(primarySync),
  });

  // Direct PUT of `{ slug: null }` with a newer mtime must NOT overwrite `{ slug: "threebot" }`.
  const rejected = await primarySync.applyIncomingFile(
    ".botapp/main-bot.json",
    Buffer.from(JSON.stringify({ slug: null }, null, 2) + "\n"),
    Date.now() + 60_000,
  );
  assert.equal(rejected, false);
  assert.deepEqual(JSON.parse(await readFile(primaryMainFile, "utf8")), { slug: "threebot" });

  // Regular syncAll (even without joinPeer's preferRemote) pulls `{ slug: "threebot" }` over `{ slug: null }`.
  const { code } = await primarySync.createJoinCode();
  // Pair first with empty joiner, then overwrite joiner's main-bot.json with `{ slug: null }` at future mtime and run syncAll().
  await joinerSync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-linux", label: "Linux", url: "https://100.64.0.11" } });
  await writeFile(joinerMainFile, JSON.stringify({ slug: null }, null, 2) + "\n");
  const future = new Date(Date.now() + 30_000);
  await utimes(joinerMainFile, future, future);

  const res = await joinerSync.syncAll();
  assert.equal(res[0].pulled, 1);
  assert.equal(res[0].pushed, 0);
  assert.deepEqual(JSON.parse(await readFile(joinerMainFile, "utf8")), { slug: "threebot" });
  assert.deepEqual(JSON.parse(await readFile(primaryMainFile, "utf8")), { slug: "threebot" });

  // Changing to another real Main Bot (`beta`) with a newer mtime DOES sync to the peer.
  const later = new Date(Date.now() + 60_000);
  await writeFile(joinerMainFile, JSON.stringify({ slug: "beta" }, null, 2) + "\n");
  await utimes(joinerMainFile, later, later);
  const res2 = await joinerSync.syncAll();
  assert.equal(res2[0].pushed, 1);
  assert.deepEqual(JSON.parse(await readFile(primaryMainFile, "utf8")), { slug: "beta" });

  // Corrupt or invalid `main-bot.json` payloads are rejected with 400.
  await assert.rejects(
    primarySync.applyIncomingFile(".botapp/main-bot.json", Buffer.from("{not-json"), Date.now() + 120_000),
    (err: Error & { status?: number }) => err.status === 400,
  );
  await assert.rejects(
    primarySync.applyIncomingFile(".botapp/main-bot.json", Buffer.from(JSON.stringify({ slug: "../escape" })), Date.now() + 120_000),
    (err: Error & { status?: number }) => err.status === 400,
  );
  assert.deepEqual(JSON.parse(await readFile(primaryMainFile, "utf8")), { slug: "beta" });

  // Equal-millisecond distinct valid selections converge deterministically.
  const tie = new Date(Date.now() + 180_000);
  await writeFile(primaryMainFile, JSON.stringify({ slug: "alpha" }, null, 2) + "\n");
  await writeFile(joinerMainFile, JSON.stringify({ slug: "zeta" }, null, 2) + "\n");
  await utimes(primaryMainFile, tie, tie);
  await utimes(joinerMainFile, tie, tie);
  await joinerSync.syncAll();
  assert.deepEqual(
    JSON.parse(await readFile(primaryMainFile, "utf8")),
    JSON.parse(await readFile(joinerMainFile, "utf8")),
  );

  // Adopted project selected as Main Bot (production `{ version: 1, bots: [...] }` schema in adopted.json)
  // is neither exported to peers nor overwritten when a peer pushes its own main-bot.json, EVEN when a
  // same-slug portable `botsRoot/my-repo/.bot/bot.json` folder collides with it!
  await mkdir(path.join(primary.root, "my-repo", ".bot"), { recursive: true });
  await writeFile(path.join(primary.root, "my-repo", ".bot", "bot.json"), JSON.stringify({ name: "My Repo Collision" }));
  await writeFile(path.join(primary.appDir, "adopted.json"), JSON.stringify({
    version: 1,
    bots: [{ slug: "my-repo", path: "/tmp/my-repo", environmentId: "local", projectId: "p-adopted", adoptedAt: "2026-01-01T00:00:00.000Z", git: null, files: [], createdDirs: [], codexTrust: false }],
  }));
  await writeFile(primaryMainFile, JSON.stringify({ slug: "my-repo" }, null, 2) + "\n");
  assert.equal((await primarySync.manifest()).some((e) => e.path === ".botapp/main-bot.json"), false, "adopted main-bot selection is not exported even with portable slug collision");
  assert.equal(await primarySync.readSyncFile(".botapp/main-bot.json"), null);
  const overwriteAdopted = await primarySync.applyIncomingFile(
    ".botapp/main-bot.json",
    Buffer.from(JSON.stringify({ slug: "alpha" }, null, 2) + "\n"),
    Date.now() + 300_000,
    1,
  );
  assert.equal(overwriteAdopted, false, "peer must not overwrite local adopted Main Bot selection even with portable slug collision");
  assert.deepEqual(JSON.parse(await readFile(primaryMainFile, "utf8")), { slug: "my-repo" });
});

test("main-bot switch + hiding old main converges cleanly across per-file PUTs without unhiding reversal (#558)", async (t) => {
  const sender = await makeNode("node-switch-sender-");
  const receiver = await makeNode("node-switch-receiver-");
  t.after(() => Promise.all([
    rm(sender.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(receiver.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));

  const past = new Date(Date.now() - 60_000);
  for (const node of [sender, receiver]) {
    await mkdir(path.join(node.root, "alpha", ".bot"), { recursive: true });
    await mkdir(path.join(node.root, "beta", ".bot"), { recursive: true });
    await writeFile(path.join(node.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", primary: true, hidden: false, createdAt: "2026-01-01T00:00:00.000Z" }, null, 2) + "\n");
    await writeFile(path.join(node.root, "beta", ".bot", "bot.json"), JSON.stringify({ name: "Beta", primary: false, hidden: false, createdAt: "2026-01-02T00:00:00.000Z" }, null, 2) + "\n");
    await writeFile(path.join(node.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }, null, 2) + "\n");
    for (const f of [path.join(node.root, "alpha", ".bot", "bot.json"), path.join(node.root, "beta", ".bot", "bot.json"), path.join(node.appDir, "main-bot.json")]) {
      await utimes(f, past, past);
    }
  }
  await writeFile(receiver.vaultKeyFile, Buffer.from("0123456789abcdef0123456789abcdef"));
  await writeFile(receiver.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
  await writeFile(receiver.sessionSecretFile, "shared");

  const senderBots = createMainBotRegistry({ botsRoot: sender.root });
  const receiverBots = createMainBotRegistry({ botsRoot: receiver.root });
  await senderBots.list();
  await receiverBots.list();

  // Mirror gateway.mts: `applyExternal` per file, and `onApplied` uses `roster()` (read-only) rather than `list()`.
  const receiverSync = createNodeSync({
    botsRoot: receiver.root, appDir: receiver.appDir, vaultFile: receiver.vaultFile,
    vaultKeyFile: receiver.vaultKeyFile, sessionSecretFile: receiver.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? receiverBots.applyExternal(write) : write(),
    onApplied: async () => { receiverBots.invalidate(); await receiverBots.roster(); },
  });
  const senderSync = createNodeSync({
    botsRoot: sender.root, appDir: sender.appDir, vaultFile: sender.vaultFile,
    vaultKeyFile: sender.vaultKeyFile, sessionSecretFile: sender.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? senderBots.applyExternal(write) : write(),
    fetcher: clusterBridgeTo(receiverSync),
  });
  const { code } = await receiverSync.createJoinCode();
  await senderSync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-sender", label: "Sender", url: "https://100.64.0.11" } });

  // Switch main from `alpha` to `beta`, then hide `alpha` on sender.
  await senderBots.select("beta");
  await senderBots.save("alpha", { hidden: true });
  await senderSync.syncAll();

  const receiverList = await receiverBots.list();
  assert.equal(receiverList.find((b) => b.slug === "beta")?.primary, true);
  assert.equal(receiverList.find((b) => b.slug === "alpha")?.primary, false);
  assert.equal(receiverList.find((b) => b.slug === "alpha")?.hidden, true, "receiver must not unhide alpha during ordered PUTs");
  // Next sync must be a clean no-op with no reversal back to sender.
  const followUp = await senderSync.syncAll();
  assert.deepEqual({ pulled: followUp[0].pulled, pushed: followUp[0].pushed }, { pulled: 0, pushed: 0 });
  assert.equal((await senderBots.get("alpha"))?.hidden, true);

  // Now verify the PULL direction when a concurrent mutating `list()` (e.g. provisioner tick / GET /api/bots)
  // runs after EVERY SINGLE pulled file! Switch back to `alpha` visible, hide `beta`, and pull from receiver side.
  await senderBots.save("alpha", { hidden: false });
  await senderBots.select("alpha");
  await senderBots.save("beta", { hidden: true });

  const puller = await makeNode("node-switch-puller-");
  t.after(() => rm(puller.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(puller.root, "alpha", ".bot"), { recursive: true });
  await mkdir(path.join(puller.root, "beta", ".bot"), { recursive: true });
  await writeFile(path.join(puller.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", primary: false, hidden: true, createdAt: "2026-01-01T00:00:00.000Z" }, null, 2) + "\n");
  await writeFile(path.join(puller.root, "beta", ".bot", "bot.json"), JSON.stringify({ name: "Beta", primary: true, hidden: false, createdAt: "2026-01-02T00:00:00.000Z" }, null, 2) + "\n");
  await writeFile(path.join(puller.appDir, "main-bot.json"), JSON.stringify({ slug: "beta" }, null, 2) + "\n");
  for (const f of [path.join(puller.root, "alpha", ".bot", "bot.json"), path.join(puller.root, "beta", ".bot", "bot.json"), path.join(puller.appDir, "main-bot.json")]) {
    await utimes(f, past, past);
  }
  const pullerBots = createMainBotRegistry({ botsRoot: puller.root });
  await pullerBots.list();
  const pullerSync = createNodeSync({
    botsRoot: puller.root, appDir: puller.appDir, vaultFile: puller.vaultFile,
    vaultKeyFile: puller.vaultKeyFile, sessionSecretFile: puller.sessionSecretFile,
    // Simulate a concurrent provisioner tick (`pullerBots.list()`) firing right after EVERY single pulled file!
    applyFile: async (rel, write) => {
      const applied = (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json"))
        ? await pullerBots.applyExternal(write)
        : await write();
      if (applied) await pullerBots.list();
      return applied;
    },
    fetcher: clusterBridgeTo(senderSync),
  });
  const { code: senderCode } = await senderSync.createJoinCode();
  await pullerSync.joinPeer({ peerUrl: "https://100.64.0.12", code: senderCode, self: { id: "env-puller", label: "Puller", url: "https://100.64.0.13" } });
  const pullerList = await pullerBots.list();
  assert.equal(pullerList.find((b) => b.slug === "alpha")?.primary, true);
  assert.equal(pullerList.find((b) => b.slug === "beta")?.hidden, true, "deferred hidden bot pull must survive concurrent list()/reconcile()");
  assert.equal((await senderBots.get("beta"))?.hidden, true, "sender's hidden flag must never be reversed");
});

test("AGENTS.md syncs owner instructions while preserving each node's local managed block, and partial sync still fires onApplied (#558)", async (t) => {
  const mac = await makeNode("node-agents-mac-");
  const linux = await makeNode("node-agents-linux-");
  t.after(() => Promise.all([
    rm(mac.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(linux.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));

  const macBlock = renderAgentsMd({
    bot: { slug: "ops", name: "Ops", workspaceRoot: "/Users/nick/bots/ops", projectId: "proj-mac", mainThreadId: "thread-mac" },
    settings: {},
    botsRoot: "/Users/nick/bots",
  });
  const linuxBlock = renderAgentsMd({
    bot: { slug: "ops", name: "Ops", workspaceRoot: "/home/nick/bots/ops", projectId: "proj-linux", mainThreadId: "thread-linux" },
    settings: {},
    botsRoot: "/home/nick/bots",
  });
  await mkdir(path.join(mac.root, "ops", ".bot"), { recursive: true });
  await mkdir(path.join(linux.root, "ops", ".bot"), { recursive: true });
  await writeFile(path.join(mac.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops" }));
  await writeFile(path.join(linux.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops" }));
  await writeFile(path.join(mac.root, "ops", "AGENTS.md"), composeAgentsMd("Always write concise answers.", macBlock));
  await writeFile(path.join(linux.root, "ops", "AGENTS.md"), composeAgentsMd("Old instructions.", linuxBlock));
  const past = new Date(Date.now() - 60_000);
  await utimes(path.join(linux.root, "ops", "AGENTS.md"), past, past);

  const macSync = createNodeSync({
    botsRoot: mac.root, appDir: mac.appDir, vaultFile: mac.vaultFile,
    vaultKeyFile: mac.vaultKeyFile, sessionSecretFile: mac.sessionSecretFile,
  });
  const macAgents = await macSync.readSyncFile("ops/AGENTS.md");
  assert.ok(macAgents);
  assert.doesNotMatch(macAgents!.bytes.toString("utf8"), /\/Users\/nick|thread-mac/, "wire AGENTS.md omits local managed block");

  // Simulate partial sync failure: pull succeeds for AGENTS.md, then a push fails -> onApplied MUST still fire!
  await mkdir(path.join(linux.root, "local-only", ".bot"), { recursive: true });
  await writeFile(path.join(linux.root, "local-only", ".bot", "bot.json"), JSON.stringify({ name: "LocalOnly" }));
  const applied: string[][] = [];
  const bridge = clusterBridgeTo(macSync);
  let failPuts = true;
  const linuxSync = createNodeSync({
    botsRoot: linux.root, appDir: linux.appDir, vaultFile: linux.vaultFile,
    vaultKeyFile: linux.vaultKeyFile, sessionSecretFile: linux.sessionSecretFile,
    onApplied: (paths) => { applied.push(paths); },
    fetcher: async (url, init = {}) => {
      if (failPuts && init.method === "PUT") throw new Error("network interrupted mid-push");
      return bridge(url, init);
    },
  });
  const { code } = await macSync.createJoinCode();
  await linuxSync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-linux", label: "Linux", url: "https://100.64.0.11" } });

  assert.equal(applied.flat().includes("ops/AGENTS.md"), true, "onApplied fires for committed pull writes even when push fails");
  const linuxAgentsAfter = await readFile(path.join(linux.root, "ops", "AGENTS.md"), "utf8");
  assert.equal(ownerText(linuxAgentsAfter), "Always write concise answers.");
  assert.match(linuxAgentsAfter, /\/home\/nick\/bots/, "receiver preserves its own local managed block");
  assert.match(linuxAgentsAfter, /thread-linux/, "receiver preserves its own local thread id");
  assert.doesNotMatch(linuxAgentsAfter, /\/Users\/nick|thread-mac/);

  // Once network recovers, AGENTS.md converges to 0 pulls / 0 pushes despite differing local managed blocks!
  failPuts = false;
  await linuxSync.syncAll();
  const converged = await linuxSync.syncAll();
  assert.deepEqual({ pulled: converged[0].pulled, pushed: converged[0].pushed }, { pulled: 0, pushed: 0 });
});

test("edge cases: hidden colliding bot instructions, missed main-bot.json fetch, normal sync on empty node, customized replacement, and re-join newer edits (#558)", async (t) => {
  // 1. Primary's colliding bot is hidden AND has standing instructions; joiner's starter must not wipe them.
  const primary = await makeNode("node-r3-primary-");
  const joiner = await makeNode("node-r3-joiner-");
  const rejoiner = await makeNode("node-r3-rejoiner-");
  t.after(() => Promise.all([
    rm(primary.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(joiner.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(rejoiner.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const past = new Date(Date.now() - 120_000);
  await mkdir(path.join(primary.root, "alpha", ".bot"), { recursive: true });
  await mkdir(path.join(primary.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(primary.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", primary: true, createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(primary.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "Hidden archive", primary: false, hidden: true, createdAt: "2026-01-02T00:00:00.000Z" }));
  await writeFile(path.join(primary.root, "threebot", "AGENTS.md"), "Hidden primary instructions.\n");
  await writeFile(path.join(primary.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
  for (const f of [
    path.join(primary.root, "alpha", ".bot", "bot.json"),
    path.join(primary.root, "threebot", ".bot", "bot.json"),
    path.join(primary.root, "threebot", "AGENTS.md"),
    path.join(primary.appDir, "main-bot.json"),
  ]) await utimes(f, past, past);

  // Joiner has blank starter `threebot` (empty AGENTS.md) AND a customized same-bot edit on `configured`!
  await mkdir(path.join(primary.root, "configured", ".bot"), { recursive: true });
  await writeFile(path.join(primary.root, "configured", ".bot", "bot.json"), JSON.stringify({ name: "Configured", label: "Old Label", color: "blue", createdAt: "2026-02-01T00:00:00.000Z" }));
  await writeFile(path.join(primary.root, "configured", "AGENTS.md"), "Old configured instructions.\n");
  await utimes(path.join(primary.root, "configured", ".bot", "bot.json"), past, past);
  await utimes(path.join(primary.root, "configured", "AGENTS.md"), past, past);

  const joinerNow = new Date();
  await mkdir(path.join(joiner.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(joiner.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", primary: true, createdAt: "2026-12-21T10:00:00.000Z" }));
  await writeFile(path.join(joiner.root, "threebot", "AGENTS.md"), "");
  await writeFile(path.join(joiner.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }));
  for (const f of [path.join(joiner.root, "threebot", ".bot", "bot.json"), path.join(joiner.root, "threebot", "AGENTS.md"), path.join(joiner.appDir, "main-bot.json")]) {
    await utimes(f, joinerNow, joinerNow);
  }
  await mkdir(path.join(rejoiner.root, "configured", ".bot"), { recursive: true });
  await writeFile(path.join(rejoiner.root, "configured", ".bot", "bot.json"), JSON.stringify({ name: "Configured", label: "Newer Label", color: "purple", createdAt: "2026-02-01T00:00:00.000Z" }));
  await writeFile(path.join(rejoiner.root, "configured", "AGENTS.md"), "Newer configured instructions.\n");

  const primarySync = createNodeSync({
    botsRoot: primary.root, appDir: primary.appDir, vaultFile: primary.vaultFile,
    vaultKeyFile: primary.vaultKeyFile, sessionSecretFile: primary.sessionSecretFile,
  });
  const joinerSync = createNodeSync({
    botsRoot: joiner.root, appDir: joiner.appDir, vaultFile: joiner.vaultFile,
    vaultKeyFile: joiner.vaultKeyFile, sessionSecretFile: joiner.sessionSecretFile,
    fetcher: clusterBridgeTo(primarySync),
  });
  const rejoinerSync = createNodeSync({
    botsRoot: rejoiner.root, appDir: rejoiner.appDir, vaultFile: rejoiner.vaultFile,
    vaultKeyFile: rejoiner.vaultKeyFile, sessionSecretFile: rejoiner.sessionSecretFile,
    fetcher: clusterBridgeTo(primarySync),
  });
  const { code } = await primarySync.createJoinCode();
  await joinerSync.joinPeer({ peerUrl: "https://100.64.0.10", code, self: { id: "env-j", label: "J", url: "https://100.64.0.11" } });
  const { code: codeRejoin } = await primarySync.createJoinCode();
  await rejoinerSync.joinPeer({ peerUrl: "https://100.64.0.10", code: codeRejoin, self: { id: "env-rj", label: "RJ", url: "https://100.64.0.19" } });

  assert.equal((await readFile(path.join(primary.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Hidden primary instructions.", "hidden colliding bot's instructions preserved on primary");
  assert.equal((await readFile(path.join(joiner.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Hidden primary instructions.", "hidden colliding bot's instructions pulled to joiner");
  assert.equal(JSON.parse(await readFile(path.join(rejoiner.root, "configured", ".bot", "bot.json"), "utf8")).label, "Newer Label", "join must not roll back newer edits to the same configured bot");
  assert.equal(JSON.parse(await readFile(path.join(primary.root, "configured", ".bot", "bot.json"), "utf8")).label, "Newer Label");
  assert.equal((await readFile(path.join(primary.root, "configured", "AGENTS.md"), "utf8")).trim(), "Newer configured instructions.");

  // 2. Customized replacement Bot (by color/shape/name only, epoch 0) beats stale older deleted copy.
  const replacementApplied = await primarySync.applyIncomingFile(
    "configured/.bot/bot.json",
    Buffer.from(JSON.stringify({ name: "Configured v2", color: "orange", shape: "hex", createdAt: "2026-12-21T12:00:00.000Z" })),
    Date.now() + 60_000,
  );
  assert.equal(replacementApplied, true, "customized replacement by name/color/shape must win over stale copy");

  // 3. Normal syncAll() on empty receiver with concurrent `list()` between every file preserves primary's main-bot.json,
  //    AND a 404 on main-bot.json withholds deferred hidden bots until main-bot.json succeeds!
  const emptyNode = await makeNode("node-r3-empty-");
  t.after(() => rm(emptyNode.root, { recursive: true, force: true, maxRetries: 5 }));
  const emptyBots = createMainBotRegistry({ botsRoot: emptyNode.root });
  assert.deepEqual(await emptyBots.list(), []);
  let failMainBotFetch = true;
  const primaryBridge = clusterBridgeTo(primarySync);
  const emptySync = createNodeSync({
    botsRoot: emptyNode.root, appDir: emptyNode.appDir, vaultFile: emptyNode.vaultFile,
    vaultKeyFile: emptyNode.vaultKeyFile, sessionSecretFile: emptyNode.sessionSecretFile,
    applyFile: async (rel, write) => {
      const applied = (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json"))
        ? await emptyBots.applyExternal(write)
        : await write();
      if (applied) await emptyBots.list();
      return applied;
    },
    fetcher: async (url, init = {}) => {
      const u = new URL(url);
      if (failMainBotFetch && u.pathname === "/api/cluster/file" && u.searchParams.get("path") === ".botapp/main-bot.json") {
        return new Response("not found", { status: 404 });
      }
      return primaryBridge(url, init);
    },
  });
  const { code: c2 } = await primarySync.createJoinCode();
  // First join while main-bot.json returns 404: hidden `threebot` MUST be withheld (not applied before main-bot.json)!
  await emptySync.joinPeer({ peerUrl: "https://100.64.0.10", code: c2, self: { id: "env-e", label: "E", url: "https://100.64.0.14" } });
  assert.equal(existsSync(path.join(emptyNode.root, "threebot", ".bot", "bot.json")), false, "hidden bot withheld when main-bot.json fetch fails");

  // Now allow main-bot.json and run a NORMAL `syncAll()` on a fresh empty receiver with `list()` between files.
  failMainBotFetch = false;
  await emptySync.syncAll();
  assert.equal((await emptyBots.get("threebot"))?.hidden, true);
  assert.deepEqual(JSON.parse(await readFile(path.join(emptyNode.appDir, "main-bot.json"), "utf8")), { slug: "alpha" });
  assert.equal(JSON.parse(await readFile(path.join(primary.root, "threebot", ".bot", "bot.json"), "utf8")).hidden, true, "primary hidden flag never reversed");

  // 4. Failed main-bot.json 404 during join with a colliding starter must NOT push starter's empty AGENTS.md over primary,
  //    AND subsequent healthy retry (`syncAll()`) still completes bootstrap (via `pendingBootstrap`) without resetting primary!
  const starterFailNode = await makeNode("node-r4-starter-404-");
  t.after(() => rm(starterFailNode.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(starterFailNode.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(starterFailNode.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", primary: true, createdAt: "2026-12-21T10:00:00.000Z" }));
  await writeFile(path.join(starterFailNode.root, "threebot", "AGENTS.md"), "");
  await writeFile(path.join(starterFailNode.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }));
  failMainBotFetch = true;
  let failHiddenBotFetch = false;
  let failSelectedBotFetch = false;
  const starterFailSync = createNodeSync({
    botsRoot: starterFailNode.root, appDir: starterFailNode.appDir, vaultFile: starterFailNode.vaultFile,
    vaultKeyFile: starterFailNode.vaultKeyFile, sessionSecretFile: starterFailNode.sessionSecretFile,
    fetcher: async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname === "/api/cluster/file") {
        const p = u.searchParams.get("path");
        if (failMainBotFetch && p === ".botapp/main-bot.json") return new Response("not found", { status: 404 });
        if (failHiddenBotFetch && p === "threebot/.bot/bot.json") return new Response("not found", { status: 404 });
        if (failSelectedBotFetch && p === "alpha/.bot/bot.json") return new Response("not found", { status: 404 });
      }
      return primaryBridge(url, init);
    },
  });
  const { code: c3 } = await primarySync.createJoinCode();
  await starterFailSync.joinPeer({ peerUrl: "https://100.64.0.10", code: c3, self: { id: "env-s404", label: "S404", url: "https://100.64.0.15" } });
  assert.equal((await readFile(path.join(primary.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Hidden primary instructions.", "withheld hidden bot's instructions must not be erased on 404 main-bot.json");
  // Next healthy retry via normal syncAll() finishes bootstrap cleanly!
  failMainBotFetch = false;
  await starterFailSync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(primary.appDir, "main-bot.json"), "utf8")), { slug: "alpha" }, "healthy retry must not reset primary main-bot.json");
  assert.deepEqual(JSON.parse(await readFile(path.join(starterFailNode.appDir, "main-bot.json"), "utf8")), { slug: "alpha" });
  assert.equal((await readFile(path.join(primary.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Hidden primary instructions.");
  assert.equal((await readFile(path.join(starterFailNode.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Hidden primary instructions.");

  // 4b. 404 on hidden bot's `bot.json` OR 404 on selected Main Bot's `bot.json` during join must neither erase
  //     primary's instructions nor install a dangling selection whose target failed to arrive!
  const missingTargetNode = await makeNode("node-r5-missing-target-");
  t.after(() => rm(missingTargetNode.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(missingTargetNode.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(missingTargetNode.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", primary: true, createdAt: "2026-12-21T10:00:00.000Z" }));
  await writeFile(path.join(missingTargetNode.root, "threebot", "AGENTS.md"), "");
  await writeFile(path.join(missingTargetNode.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }));
  failHiddenBotFetch = true;
  failSelectedBotFetch = true;
  const missingTargetSync = createNodeSync({
    botsRoot: missingTargetNode.root, appDir: missingTargetNode.appDir, vaultFile: missingTargetNode.vaultFile,
    vaultKeyFile: missingTargetNode.vaultKeyFile, sessionSecretFile: missingTargetNode.sessionSecretFile,
    fetcher: async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname === "/api/cluster/file") {
        const p = u.searchParams.get("path");
        if (failHiddenBotFetch && p === "threebot/.bot/bot.json") return new Response("not found", { status: 404 });
        if (failSelectedBotFetch && p === "alpha/.bot/bot.json") return new Response("not found", { status: 404 });
      }
      return primaryBridge(url, init);
    },
  });
  const { code: c4 } = await primarySync.createJoinCode();
  await missingTargetSync.joinPeer({ peerUrl: "https://100.64.0.10", code: c4, self: { id: "env-mt", label: "MT", url: "https://100.64.0.17" } });
  assert.equal((await readFile(path.join(primary.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Hidden primary instructions.", "404 on hidden bot.json must not let starter AGENTS.md erase primary instructions");
  assert.deepEqual(JSON.parse(await readFile(path.join(missingTargetNode.appDir, "main-bot.json"), "utf8")), { slug: "threebot" }, "must not install main-bot.json pointing to alpha when alpha/.bot/bot.json 404d");
  failHiddenBotFetch = false;
  failSelectedBotFetch = false;
  await missingTargetSync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(missingTargetNode.appDir, "main-bot.json"), "utf8")), { slug: "alpha" });
  assert.equal((await readFile(path.join(primary.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Hidden primary instructions.");

  // 5. Rejoin preserves: (a) newer edits on an already-placed Bot (same epoch, with or without `createdAt`),
  //    (b) a Bot customized only via `notifications: false`,
  //    (c) clearing a label on an existing Bot (same `createdAt`), and
  //    (d) newer local AGENTS.md & main-bot.json when an ordinary remote label update lands on the same Bot!
  const p5 = await makeNode("node-r4-rejoin-p-");
  const j5 = await makeNode("node-r4-rejoin-j-");
  t.after(() => Promise.all([
    rm(p5.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j5.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const tOld = new Date(Date.now() - 120_000);
  const tNew = new Date(Date.now() - 10_000);
  // Placed bot lacking `createdAt`: same epoch=1, joiner has NEWER label.
  await mkdir(path.join(p5.root, "placed", ".bot"), { recursive: true });
  await mkdir(path.join(j5.root, "placed", ".bot"), { recursive: true });
  await writeFile(path.join(p5.root, "placed", ".bot", "bot.json"), JSON.stringify({ name: "Placed", label: "Old Placed", activeEnvironmentId: "env-p", projectId: "pp", mainThreadId: "tp", placementEpoch: 1 }));
  await writeFile(path.join(j5.root, "placed", ".bot", "bot.json"), JSON.stringify({ name: "Placed", label: "New Placed", activeEnvironmentId: "env-p", projectId: "pp", mainThreadId: "tp", placementEpoch: 1 }));
  await utimes(path.join(p5.root, "placed", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(j5.root, "placed", ".bot", "bot.json"), tNew, tNew);
  // Existing bot where joiner cleared the label (same `createdAt` -> must NOT be misclassified as a colliding starter!).
  await mkdir(path.join(p5.root, "cleared", ".bot"), { recursive: true });
  await mkdir(path.join(j5.root, "cleared", ".bot"), { recursive: true });
  await writeFile(path.join(p5.root, "cleared", ".bot", "bot.json"), JSON.stringify({ name: "Cleared", label: "Had Label", createdAt: "2026-01-01T12:00:00.000Z" }));
  await writeFile(path.join(j5.root, "cleared", ".bot", "bot.json"), JSON.stringify({ name: "Cleared", label: "", createdAt: "2026-01-01T12:00:00.000Z" }));
  await utimes(path.join(p5.root, "cleared", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(j5.root, "cleared", ".bot", "bot.json"), tNew, tNew);
  // Bot customized only via notifications: false (same createdAt, joiner newer).
  await mkdir(path.join(p5.root, "quiet", ".bot"), { recursive: true });
  await mkdir(path.join(j5.root, "quiet", ".bot"), { recursive: true });
  await writeFile(path.join(p5.root, "quiet", ".bot", "bot.json"), JSON.stringify({ name: "Quiet", notifications: true, createdAt: "2026-01-02T00:00:00.000Z" }));
  await writeFile(path.join(j5.root, "quiet", ".bot", "bot.json"), JSON.stringify({ name: "Quiet", notifications: false, createdAt: "2026-01-02T00:00:00.000Z" }));
  await utimes(path.join(p5.root, "quiet", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(j5.root, "quiet", ".bot", "bot.json"), tNew, tNew);
  // Same bot with remote having newer label, joiner having newer AGENTS.md & newer main-bot.json (`quiet` vs `shared`).
  await mkdir(path.join(p5.root, "shared", ".bot"), { recursive: true });
  await mkdir(path.join(j5.root, "shared", ".bot"), { recursive: true });
  await writeFile(path.join(p5.root, "shared", ".bot", "bot.json"), JSON.stringify({ name: "Shared", label: "Remote Newer Label", createdAt: "2026-01-03T00:00:00.000Z" }));
  await writeFile(path.join(j5.root, "shared", ".bot", "bot.json"), JSON.stringify({ name: "Shared", label: "Local Older Label", createdAt: "2026-01-03T00:00:00.000Z" }));
  await utimes(path.join(p5.root, "shared", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(j5.root, "shared", ".bot", "bot.json"), tOld, tOld);
  await writeFile(path.join(p5.root, "shared", "AGENTS.md"), "Older remote instructions.\n");
  await writeFile(path.join(j5.root, "shared", "AGENTS.md"), "Newer local instructions.\n");
  await utimes(path.join(p5.root, "shared", "AGENTS.md"), tOld, tOld);
  await utimes(path.join(j5.root, "shared", "AGENTS.md"), tNew, tNew);
  await writeFile(path.join(p5.appDir, "main-bot.json"), JSON.stringify({ slug: "placed" }));
  await writeFile(path.join(j5.appDir, "main-bot.json"), JSON.stringify({ slug: "shared" }));
  await utimes(path.join(p5.appDir, "main-bot.json"), tOld, tOld);
  await utimes(path.join(j5.appDir, "main-bot.json"), tNew, tNew);

  const p5Sync = createNodeSync({ botsRoot: p5.root, appDir: p5.appDir, vaultFile: p5.vaultFile, vaultKeyFile: p5.vaultKeyFile, sessionSecretFile: p5.sessionSecretFile });
  const j5Sync = createNodeSync({ botsRoot: j5.root, appDir: j5.appDir, vaultFile: j5.vaultFile, vaultKeyFile: j5.vaultKeyFile, sessionSecretFile: j5.sessionSecretFile, fetcher: clusterBridgeTo(p5Sync) });
  const { code: c5 } = await p5Sync.createJoinCode();
  await j5Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c5, self: { id: "env-j5", label: "J5", url: "https://100.64.0.16" } });

  assert.equal(JSON.parse(await readFile(path.join(j5.root, "placed", ".bot", "bot.json"), "utf8")).label, "New Placed", "placed bot without createdAt keeps newer edit on rejoin");
  assert.equal(JSON.parse(await readFile(path.join(p5.root, "placed", ".bot", "bot.json"), "utf8")).label, "New Placed");
  assert.equal(JSON.parse(await readFile(path.join(j5.root, "cleared", ".bot", "bot.json"), "utf8")).label, "", "clearing label on existing bot with same createdAt is preserved on rejoin");
  assert.equal(JSON.parse(await readFile(path.join(p5.root, "cleared", ".bot", "bot.json"), "utf8")).label, "");
  assert.equal(JSON.parse(await readFile(path.join(j5.root, "quiet", ".bot", "bot.json"), "utf8")).notifications, false, "notifications:false bot not treated as starter");
  assert.equal(JSON.parse(await readFile(path.join(j5.root, "shared", ".bot", "bot.json"), "utf8")).label, "Remote Newer Label", "newer remote label pulled");
  assert.equal((await readFile(path.join(j5.root, "shared", "AGENTS.md"), "utf8")).trim(), "Newer local instructions.", "newer local AGENTS.md not rolled back by ordinary metadata pull");
  assert.deepEqual(JSON.parse(await readFile(path.join(j5.appDir, "main-bot.json"), "utf8")), { slug: "shared" }, "newer local main-bot.json not rolled back by ordinary metadata pull");

  // 6. Failed AGENTS.md fetch (404) after starter bot.json replacement during join:
  //    neither a primary-first poll nor a joiner retry erases the primary's standing instructions.
  const p6 = await makeNode("node-r6-agents404-p-");
  const j6a = await makeNode("node-r6-agents404-ja-");
  const j6b = await makeNode("node-r6-agents404-jb-");
  t.after(() => Promise.all([
    rm(p6.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j6a.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j6b.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p6.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p6.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "Real Primary", primary: true, createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p6.root, "threebot", "AGENTS.md"), "Keep these standing instructions.\n");
  await writeFile(path.join(p6.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }));
  await utimes(path.join(p6.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p6.root, "threebot", "AGENTS.md"), tOld, tOld);
  await utimes(path.join(p6.appDir, "main-bot.json"), tOld, tOld);

  for (const jNode of [j6a, j6b]) {
    await mkdir(path.join(jNode.root, "threebot", ".bot"), { recursive: true });
    await writeFile(path.join(jNode.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", primary: true, createdAt: "2026-06-01T00:00:00.000Z" }));
    await writeFile(path.join(jNode.root, "threebot", "AGENTS.md"), "");
    await writeFile(path.join(jNode.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }));
    await utimes(path.join(jNode.root, "threebot", ".bot", "bot.json"), tNew, tNew);
    await utimes(path.join(jNode.root, "threebot", "AGENTS.md"), tNew, tNew);
    await utimes(path.join(jNode.appDir, "main-bot.json"), tNew, tNew);
  }

  let failAgentsA = true;
  let failAgentsB = true;
  const p6Peers = new Map<string, ReturnType<typeof createNodeSync>>();
  const p6Sync = createNodeSync({
    botsRoot: p6.root,
    appDir: p6.appDir,
    vaultFile: p6.vaultFile,
    vaultKeyFile: p6.vaultKeyFile,
    sessionSecretFile: p6.sessionSecretFile,
    fetcher: async (url, init) => {
      const origin = new URL(url).origin;
      const target = p6Peers.get(origin);
      if (!target) return new Response("not found", { status: 404 });
      return clusterBridgeTo(target)(url, init);
    },
  });
  const p6Bridge = clusterBridgeTo(p6Sync);
  const j6aSync = createNodeSync({
    botsRoot: j6a.root,
    appDir: j6a.appDir,
    vaultFile: j6a.vaultFile,
    vaultKeyFile: j6a.vaultKeyFile,
    sessionSecretFile: j6a.sessionSecretFile,
    fetcher: async (url, init) => {
      const parsed = new URL(url);
      if (failAgentsA && parsed.pathname === "/api/cluster/file" && (init?.method ?? "GET") === "GET" && parsed.searchParams.get("path") === "threebot/AGENTS.md") {
        return new Response("temporary error", { status: 404 });
      }
      return p6Bridge(url, init);
    },
  });
  const j6bSync = createNodeSync({
    botsRoot: j6b.root,
    appDir: j6b.appDir,
    vaultFile: j6b.vaultFile,
    vaultKeyFile: j6b.vaultKeyFile,
    sessionSecretFile: j6b.sessionSecretFile,
    fetcher: async (url, init) => {
      const parsed = new URL(url);
      if (failAgentsB && parsed.pathname === "/api/cluster/file" && (init?.method ?? "GET") === "GET" && parsed.searchParams.get("path") === "threebot/AGENTS.md") {
        return new Response("temporary error", { status: 404 });
      }
      return p6Bridge(url, init);
    },
  });
  p6Peers.set("https://100.64.0.21", j6aSync);
  p6Peers.set("https://100.64.0.22", j6bSync);

  // Direction (a): joiner pulls bot.json (replacing starter), AGENTS.md 404s, then primary polls first.
  const { code: c6a } = await p6Sync.createJoinCode();
  await j6aSync.joinPeer({ peerUrl: "https://100.64.0.10", code: c6a, self: { id: "env-j6a", label: "J6A", url: "https://100.64.0.21" } });
  assert.equal(JSON.parse(await readFile(path.join(j6a.root, "threebot", ".bot", "bot.json"), "utf8")).label, "Real Primary");
  assert.equal((await readFile(path.join(p6.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Keep these standing instructions.");
  await p6Sync.syncAll();
  assert.equal((await readFile(path.join(p6.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Keep these standing instructions.", "primary-first poll must not lose instructions after starter AGENTS.md 404");
  assert.equal((await readFile(path.join(j6a.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Keep these standing instructions.", "primary pushes real instructions to joiner");

  // Direction (b): joiner pulls bot.json (replacing starter), AGENTS.md 404s, then joiner retries syncAll().
  const { code: c6b } = await p6Sync.createJoinCode();
  await j6bSync.joinPeer({ peerUrl: "https://100.64.0.10", code: c6b, self: { id: "env-j6b", label: "J6B", url: "https://100.64.0.22" } });
  assert.equal((await readFile(path.join(p6.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Keep these standing instructions.");
  failAgentsB = false;
  await j6bSync.syncAll();
  assert.equal((await readFile(path.join(p6.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Keep these standing instructions.", "joiner retry must not erase primary instructions after starter AGENTS.md 404");
  assert.equal((await readFile(path.join(j6b.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Keep these standing instructions.", "joiner retry pulls primary's real instructions");

  // 7. Retrying a failed join when primary has `main-bot = alpha` and a VISIBLE configured `threebot`,
  //    joiner has starter `threebot` selected at newer mtime, and `main-bot.json` returns 404 on join:
  //    neither joiner retry nor primary-first poll resets primary's Main Bot back to `threebot`.
  const p7 = await makeNode("node-r6-retry-main-p-");
  const j7 = await makeNode("node-r6-retry-main-j-");
  t.after(() => Promise.all([
    rm(p7.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j7.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p7.root, "alpha", ".bot"), { recursive: true });
  await mkdir(path.join(p7.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p7.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", label: "Main", primary: true, createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p7.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "Configured Visible", primary: false, hidden: false, createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p7.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
  for (const f of [path.join(p7.root, "alpha", ".bot", "bot.json"), path.join(p7.root, "threebot", ".bot", "bot.json"), path.join(p7.appDir, "main-bot.json")]) {
    await utimes(f, tOld, tOld);
  }
  await mkdir(path.join(j7.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j7.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", primary: true, createdAt: "2026-06-01T00:00:00.000Z" }));
  await writeFile(path.join(j7.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }));
  await utimes(path.join(j7.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(j7.appDir, "main-bot.json"), tNew, tNew);

  let failMain7 = true;
  const p7Sync = createNodeSync({ botsRoot: p7.root, appDir: p7.appDir, vaultFile: p7.vaultFile, vaultKeyFile: p7.vaultKeyFile, sessionSecretFile: p7.sessionSecretFile });
  const p7Bridge = clusterBridgeTo(p7Sync);
  const j7Sync = createNodeSync({
    botsRoot: j7.root, appDir: j7.appDir, vaultFile: j7.vaultFile, vaultKeyFile: j7.vaultKeyFile, sessionSecretFile: j7.sessionSecretFile,
    fetcher: async (url, init) => {
      const u = new URL(url);
      if (failMain7 && u.pathname === "/api/cluster/file" && (init?.method ?? "GET") === "GET" && u.searchParams.get("path") === ".botapp/main-bot.json") {
        return new Response("temporary 404", { status: 404 });
      }
      return p7Bridge(url, init);
    },
  });
  const { code: c7 } = await p7Sync.createJoinCode();
  await j7Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c7, self: { id: "env-j7", label: "J7", url: "https://100.64.0.23" } });
  assert.equal(JSON.parse(await readFile(path.join(j7.root, "threebot", ".bot", "bot.json"), "utf8")).label, "Configured Visible");
  assert.deepEqual(JSON.parse(await readFile(path.join(p7.appDir, "main-bot.json"), "utf8")), { slug: "alpha" });
  failMain7 = false;
  await j7Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(p7.appDir, "main-bot.json"), "utf8")), { slug: "alpha" }, "retry must not overwrite primary's Main Bot after visible starter replacement");
  assert.deepEqual(JSON.parse(await readFile(path.join(j7.appDir, "main-bot.json"), "utf8")), { slug: "alpha" }, "joiner converges to primary's Main Bot on retry");

  // 8. Partial push: failing `PUT beta/.bot/bot.json` refuses or withholds `PUT .botapp/main-bot.json`
  //    so receiver's `list()` never persists a fallback that undoes the Main Bot switch on retry.
  const s8 = await makeNode("node-r6-partpush-s-");
  const r8 = await makeNode("node-r6-partpush-r-");
  t.after(() => Promise.all([
    rm(s8.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(r8.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  for (const node of [s8, r8]) {
    await mkdir(path.join(node.root, "alpha", ".bot"), { recursive: true });
    await writeFile(path.join(node.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", primary: true, createdAt: "2026-01-01T00:00:00.000Z" }));
    await writeFile(path.join(node.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
    await utimes(path.join(node.root, "alpha", ".bot", "bot.json"), tOld, tOld);
    await utimes(path.join(node.appDir, "main-bot.json"), tOld, tOld);
  }
  const r8Bots = createMainBotRegistry({ botsRoot: r8.root, onBotChanged: async () => {} });
  const r8Sync = createNodeSync({
    botsRoot: r8.root, appDir: r8.appDir, vaultFile: r8.vaultFile, vaultKeyFile: r8.vaultKeyFile, sessionSecretFile: r8.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r8Bots.applyExternal(write) : write(),
  });
  // Direct out-of-order PUT for missing `beta` is rejected with 409.
  await assert.rejects(
    r8Sync.applyIncomingFile(".botapp/main-bot.json", Buffer.from(JSON.stringify({ slug: "beta" })), Date.now() + 30_000, 1),
    (err: Error & { status?: number }) => err.status === 409,
  );
  // Pair s8 and r8 while both are on `alpha`.
  let failBetaPut = false;
  const r8Bridge = clusterBridgeTo(r8Sync);
  const s8Sync = createNodeSync({
    botsRoot: s8.root, appDir: s8.appDir, vaultFile: s8.vaultFile, vaultKeyFile: s8.vaultKeyFile, sessionSecretFile: s8.sessionSecretFile,
    fetcher: async (url, init) => {
      if (failBetaPut && init?.method === "PUT" && typeof init.body === "string") {
        const parsed = JSON.parse(init.body) as { path?: string };
        if (parsed.path === "beta/.bot/bot.json") return new Response("temp fail", { status: 500 });
      }
      return r8Bridge(url, init);
    },
  });
  const { code: c8 } = await r8Sync.createJoinCode();
  await s8Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c8, self: { id: "env-s8", label: "S8", url: "https://100.64.0.24" } });
  // Now sender creates `beta`, switches Main Bot to `beta`, and `PUT beta/.bot/bot.json` fails once.
  await mkdir(path.join(s8.root, "beta", ".bot"), { recursive: true });
  await writeFile(path.join(s8.root, "beta", ".bot", "bot.json"), JSON.stringify({ name: "Beta", label: "New Main", primary: true, createdAt: "2026-02-01T00:00:00.000Z" }));
  await writeFile(path.join(s8.appDir, "main-bot.json"), JSON.stringify({ slug: "beta" }));
  await utimes(path.join(s8.root, "beta", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(s8.appDir, "main-bot.json"), tNew, tNew);
  failBetaPut = true;
  await s8Sync.syncAll();
  // Receiver runs list() in between — must stay on `alpha` without bumping mtime above sender's `beta` switch.
  await r8Bots.list();
  failBetaPut = false;
  await s8Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(r8.appDir, "main-bot.json"), "utf8")), { slug: "beta" }, "receiver adopts beta once beta/.bot/bot.json arrives");
  assert.deepEqual(JSON.parse(await readFile(path.join(s8.appDir, "main-bot.json"), "utf8")), { slug: "beta" }, "sender switch to beta is not reversed");

  // 9. Adopted Main Bot on Node A + portable Main Bot `alpha` on Node B must NOT ping-pong `alpha`'s `primary` flag.
  const a9 = await makeNode("node-r6-adopted-loop-a-");
  const b9 = await makeNode("node-r6-adopted-loop-b-");
  const adoptedRepoDir = await mkdtemp(path.join(tmpdir(), "node-r6-adopted-repo-"));
  t.after(() => Promise.all([
    rm(a9.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(b9.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(adoptedRepoDir, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(adoptedRepoDir, ".bot"), { recursive: true });
  await writeFile(path.join(adoptedRepoDir, ".bot", "bot.json"), JSON.stringify({ name: "My Repo", primary: true, createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(a9.appDir, "adopted.json"), JSON.stringify({
    version: 1,
    bots: [{ slug: "my-repo", path: adoptedRepoDir, environmentId: "local", projectId: "p-adopted", adoptedAt: "2026-01-01T00:00:00.000Z", git: null, files: [], createdDirs: [], codexTrust: false }],
  }));
  for (const [node, mainSlug, alphaPrimary] of [[a9, "my-repo", false], [b9, "alpha", true]] as const) {
    await mkdir(path.join(node.root, "alpha", ".bot"), { recursive: true });
    await writeFile(path.join(node.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", label: "Shared", primary: alphaPrimary, createdAt: "2026-01-01T00:00:00.000Z" }));
    await writeFile(path.join(node.appDir, "main-bot.json"), JSON.stringify({ slug: mainSlug }));
  }
  const a9Bots = createMainBotRegistry({ botsRoot: a9.root, onBotChanged: async () => {} });
  const b9Bots = createMainBotRegistry({ botsRoot: b9.root, onBotChanged: async () => {} });
  let a9SyncRef!: ReturnType<typeof createNodeSync>;
  let b9SyncRef!: ReturnType<typeof createNodeSync>;
  const a9Applied: string[] = [];
  const b9Applied: string[] = [];
  const putPaths: string[] = [];
  a9SyncRef = createNodeSync({
    botsRoot: a9.root, appDir: a9.appDir, vaultFile: a9.vaultFile, vaultKeyFile: a9.vaultKeyFile, sessionSecretFile: a9.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? a9Bots.applyExternal(write) : write(),
    onApplied: (paths) => { a9Applied.push(...paths); },
    fetcher: (url, init) => {
      if (init?.method === "PUT" && typeof init.body === "string") putPaths.push((JSON.parse(init.body) as { path: string }).path);
      return clusterBridgeTo(b9SyncRef)(url, init);
    },
  });
  b9SyncRef = createNodeSync({
    botsRoot: b9.root, appDir: b9.appDir, vaultFile: b9.vaultFile, vaultKeyFile: b9.vaultKeyFile, sessionSecretFile: b9.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? b9Bots.applyExternal(write) : write(),
    onApplied: (paths) => { b9Applied.push(...paths); },
    fetcher: (url, init) => {
      if (init?.method === "PUT" && typeof init.body === "string") putPaths.push((JSON.parse(init.body) as { path: string }).path);
      return clusterBridgeTo(a9SyncRef)(url, init);
    },
  });
  const { code: c9 } = await a9SyncRef.createJoinCode();
  await b9SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c9, self: { id: "env-b9", label: "B9", url: "https://100.64.0.25" } });
  a9Applied.length = 0;
  b9Applied.length = 0;
  putPaths.length = 0;
  for (let i = 0; i < 4; i++) {
    await a9Bots.list();
    await b9Bots.list();
    const ra = await a9SyncRef.syncAll();
    const rb = await b9SyncRef.syncAll();
    assert.equal(ra[0].pulled, 0, `round ${i}: adopted-main node must not pull alpha primary flip`);
    assert.equal(ra[0].pushed, 0, `round ${i}: adopted-main node must not push alpha primary flip`);
    assert.equal(rb[0].pulled, 0, `round ${i}: portable-main node must not pull alpha primary flip`);
  }
  assert.deepEqual(a9Applied, [], "adopted-main node must receive zero applied writes across sync rounds");
  assert.deepEqual(b9Applied, [], "portable-main node must receive zero applied writes across sync rounds");
  assert.equal(putPaths.includes("alpha/.bot/bot.json"), false, "alpha/.bot/bot.json must never be pushed due to primary flag divergence");
  assert.equal((await a9Bots.get("my-repo"))?.primary, true);
  assert.equal((await a9Bots.get("alpha"))?.primary, false);
  assert.equal((await b9Bots.get("alpha"))?.primary, true);

  // 10. Empty receiver running `list()` between `PUT alpha/.bot/bot.json` and `PUT beta/.bot/bot.json` +
  //     `PUT .botapp/main-bot.json` must NOT let its automatic fallback `alpha` outrank sender's explicit `beta` choice.
  const s10 = await makeNode("node-r7-empty-push-s-");
  const r10 = await makeNode("node-r7-empty-push-r-");
  t.after(() => Promise.all([
    rm(s10.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(r10.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const s10Bots = createMainBotRegistry({ botsRoot: s10.root, onBotChanged: async () => {} });
  const r10Bots = createMainBotRegistry({ botsRoot: r10.root, onBotChanged: async () => {} });
  const r10Sync = createNodeSync({
    botsRoot: r10.root, appDir: r10.appDir, vaultFile: r10.vaultFile, vaultKeyFile: r10.vaultKeyFile, sessionSecretFile: r10.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r10Bots.applyExternal(write) : write(),
    onApplied: async (paths) => {
      // Simulate a concurrent GET /api/bots or provisioner tick running right after `alpha` lands!
      if (paths.includes("alpha/.bot/bot.json")) await r10Bots.list();
    },
  });
  const s10Sync = createNodeSync({
    botsRoot: s10.root, appDir: s10.appDir, vaultFile: s10.vaultFile, vaultKeyFile: s10.vaultKeyFile, sessionSecretFile: s10.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? s10Bots.applyExternal(write) : write(),
    fetcher: clusterBridgeTo(r10Sync),
  });
  const { code: c10 } = await r10Sync.createJoinCode();
  await s10Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c10, self: { id: "env-s10", label: "S10", url: "https://100.64.0.26" } });
  await s10Bots.save("alpha", { name: "Alpha", createdAt: "2026-01-01T00:00:00.000Z" }, { create: true });
  await s10Bots.save("beta", { name: "Beta", createdAt: "2026-01-02T00:00:00.000Z" }, { create: true });
  await s10Bots.select("beta");
  await s10Sync.syncAll();
  await s10Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(r10.appDir, "main-bot.json"), "utf8")), { slug: "beta" }, "receiver adopts explicit beta despite mid-push list() fallback");
  assert.deepEqual(JSON.parse(await readFile(path.join(s10.appDir, "main-bot.json"), "utf8")), { slug: "beta" }, "sender keeps beta across subsequent sync");

  // 11. Failed join (503 on joiner's first manifest fetch) + primary polls first when primary's older `threebot`
  //     looks like a default starter (with standing instructions) and primary's Main Bot is `alpha`:
  //     primary keeps `alpha` and its standing instructions, and both nodes converge cleanly after retry.
  const p11 = await makeNode("node-r7-503-default-p-");
  const j11 = await makeNode("node-r7-503-default-j-");
  t.after(() => Promise.all([
    rm(p11.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j11.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p11.root, "alpha", ".bot"), { recursive: true });
  await mkdir(path.join(p11.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p11.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", label: "Main", primary: true, createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p11.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", primary: false, createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p11.root, "threebot", "AGENTS.md"), "Primary default-looking threebot instructions.\n");
  await writeFile(path.join(p11.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
  for (const f of [
    path.join(p11.root, "alpha", ".bot", "bot.json"),
    path.join(p11.root, "threebot", ".bot", "bot.json"),
    path.join(p11.root, "threebot", "AGENTS.md"),
    path.join(p11.appDir, "main-bot.json"),
  ]) await utimes(f, tOld, tOld);

  await mkdir(path.join(j11.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j11.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", primary: true, createdAt: "2026-06-01T00:00:00.000Z" }));
  await writeFile(path.join(j11.root, "threebot", "AGENTS.md"), "");
  await writeFile(path.join(j11.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }));
  for (const f of [
    path.join(j11.root, "threebot", ".bot", "bot.json"),
    path.join(j11.root, "threebot", "AGENTS.md"),
    path.join(j11.appDir, "main-bot.json"),
  ]) await utimes(f, tNew, tNew);

  let failJoinManifest11 = true;
  let p11SyncRef!: ReturnType<typeof createNodeSync>;
  let j11SyncRef!: ReturnType<typeof createNodeSync>;
  p11SyncRef = createNodeSync({
    botsRoot: p11.root, appDir: p11.appDir, vaultFile: p11.vaultFile, vaultKeyFile: p11.vaultKeyFile, sessionSecretFile: p11.sessionSecretFile,
    fetcher: (url, init) => clusterBridgeTo(j11SyncRef)(url, init),
  });
  j11SyncRef = createNodeSync({
    botsRoot: j11.root, appDir: j11.appDir, vaultFile: j11.vaultFile, vaultKeyFile: j11.vaultKeyFile, sessionSecretFile: j11.sessionSecretFile,
    fetcher: async (url, init) => {
      const u = new URL(url);
      if (failJoinManifest11 && u.pathname === "/api/cluster/manifest") {
        return new Response("service unavailable", { status: 503 });
      }
      return clusterBridgeTo(p11SyncRef)(url, init);
    },
  });
  const { code: c11 } = await p11SyncRef.createJoinCode();
  await j11SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c11, self: { id: "env-j11", label: "J11", url: "https://100.64.0.27" } });
  // Primary polls FIRST while joiner's first manifest fetch had returned 503!
  await p11SyncRef.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(p11.appDir, "main-bot.json"), "utf8")), { slug: "alpha" }, "primary keeps alpha when polling first after joiner 503");
  assert.equal((await readFile(path.join(p11.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Primary default-looking threebot instructions.");
  // Now joiner's manifest fetch recovers and joiner retries syncAll().
  failJoinManifest11 = false;
  await j11SyncRef.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(p11.appDir, "main-bot.json"), "utf8")), { slug: "alpha" }, "primary stays on alpha after healthy retry");
  assert.deepEqual(JSON.parse(await readFile(path.join(j11.appDir, "main-bot.json"), "utf8")), { slug: "alpha" }, "joiner converges to alpha after healthy retry");
  assert.equal((await readFile(path.join(j11.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Primary default-looking threebot instructions.");

  // 12. Normal syncAll() (not joinPeer) on an already-paired node holding a newer blank starter `threebot`
  //     with pre-upgrade timestamps must replace starter AND pull primary's instructions & Main Bot `alpha`
  //     without pushing backdated blank AGENTS.md or stale `threebot` selection using pre-pull mtimes.
  const p12 = await makeNode("node-r8-normal-starter-p-");
  const j12 = await makeNode("node-r8-normal-starter-j-");
  t.after(() => Promise.all([
    rm(p12.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j12.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const p12Sync = createNodeSync({ botsRoot: p12.root, appDir: p12.appDir, vaultFile: p12.vaultFile, vaultKeyFile: p12.vaultKeyFile, sessionSecretFile: p12.sessionSecretFile });
  const j12Sync = createNodeSync({ botsRoot: j12.root, appDir: j12.appDir, vaultFile: j12.vaultFile, vaultKeyFile: j12.vaultKeyFile, sessionSecretFile: j12.sessionSecretFile, fetcher: clusterBridgeTo(p12Sync) });
  const { code: c12 } = await p12Sync.createJoinCode();
  await j12Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c12, self: { id: "env-j12", label: "J12", url: "https://100.64.0.28" } });
  // Now populate already-paired nodes and run ordinary syncAll() (preferRemote = false).
  await mkdir(path.join(p12.root, "alpha", ".bot"), { recursive: true });
  await mkdir(path.join(p12.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p12.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", label: "Main", primary: true, createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p12.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "Configured", primary: false, createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p12.root, "threebot", "AGENTS.md"), "Primary real instructions.\n");
  await writeFile(path.join(p12.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
  for (const f of [path.join(p12.root, "alpha", ".bot", "bot.json"), path.join(p12.root, "threebot", ".bot", "bot.json"), path.join(p12.root, "threebot", "AGENTS.md"), path.join(p12.appDir, "main-bot.json")]) {
    await utimes(f, tOld, tOld);
  }
  await mkdir(path.join(j12.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j12.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", primary: true, createdAt: "2026-06-01T00:00:00.000Z" }));
  await writeFile(path.join(j12.root, "threebot", "AGENTS.md"), "");
  await writeFile(path.join(j12.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }));
  for (const f of [path.join(j12.root, "threebot", ".bot", "bot.json"), path.join(j12.root, "threebot", "AGENTS.md"), path.join(j12.appDir, "main-bot.json")]) {
    await utimes(f, tNew, tNew);
  }
  await j12Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(p12.appDir, "main-bot.json"), "utf8")), { slug: "alpha" }, "normal sync must not reset peer's Main Bot");
  assert.deepEqual(JSON.parse(await readFile(path.join(j12.appDir, "main-bot.json"), "utf8")), { slug: "alpha" }, "polling node adopts peer's Main Bot");
  assert.equal((await readFile(path.join(p12.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Primary real instructions.", "normal sync must not erase peer's instructions");
  assert.equal((await readFile(path.join(j12.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Primary real instructions.", "polling node pulls peer's instructions");

  // 13. Concurrent explicit `select("beta")` while a pull from `{ slug: null }` is in flight must NOT be overwritten
  //     by the peer's older `{ slug: "alpha" }` selection.
  const p13 = await makeNode("node-r8-inflight-p-");
  const j13 = await makeNode("node-r8-inflight-j-");
  t.after(() => Promise.all([
    rm(p13.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j13.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  for (const node of [p13, j13]) {
    for (const slug of ["alpha", "beta"]) {
      await mkdir(path.join(node.root, slug, ".bot"), { recursive: true });
      await writeFile(path.join(node.root, slug, ".bot", "bot.json"), JSON.stringify({ name: slug, createdAt: "2026-01-01T00:00:00.000Z" }));
      await utimes(path.join(node.root, slug, ".bot", "bot.json"), tOld, tOld);
    }
  }
  await writeFile(path.join(p13.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
  await utimes(path.join(p13.appDir, "main-bot.json"), tOld, tOld);
  await writeFile(path.join(j13.appDir, "main-bot.json"), JSON.stringify({ slug: null }));
  await utimes(path.join(j13.appDir, "main-bot.json"), tOld, tOld);
  const j13Bots = createMainBotRegistry({ botsRoot: j13.root, onBotChanged: async () => {} });
  const p13Sync = createNodeSync({ botsRoot: p13.root, appDir: p13.appDir, vaultFile: p13.vaultFile, vaultKeyFile: p13.vaultKeyFile, sessionSecretFile: p13.sessionSecretFile });
  const p13Bridge = clusterBridgeTo(p13Sync);
  let selectedBetaInFlight = false;
  const j13Sync = createNodeSync({
    botsRoot: j13.root, appDir: j13.appDir, vaultFile: j13.vaultFile, vaultKeyFile: j13.vaultKeyFile, sessionSecretFile: j13.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j13Bots.applyExternal(write) : write(),
    fetcher: async (url, init) => {
      const u = new URL(url);
      const res = await p13Bridge(url, init);
      if (!selectedBetaInFlight && u.pathname === "/api/cluster/file" && (init?.method ?? "GET") === "GET" && u.searchParams.get("path") === ".botapp/main-bot.json") {
        selectedBetaInFlight = true;
        // User explicitly selects `beta` while the fetch of older `alpha` is in flight!
        await j13Bots.select("beta");
      }
      return res;
    },
  });
  const { code: c13 } = await p13Sync.createJoinCode();
  await j13Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c13, self: { id: "env-j13", label: "J13", url: "https://100.64.0.29" } });
  assert.deepEqual(JSON.parse(await readFile(path.join(j13.appDir, "main-bot.json"), "utf8")), { slug: "beta" }, "in-flight pull must not overwrite concurrent explicit choose(beta)");

  // 14. Two default-looking `threebot` records where the newer one has standing instructions (`starter: false`)
  //     converge on BOTH `bot.json` and `AGENTS.md` (manifest and apply agree on `starter`).
  const a14 = await makeNode("node-r8-inst-starter-a-");
  const b14 = await makeNode("node-r8-inst-starter-b-");
  t.after(() => Promise.all([
    rm(a14.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(b14.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(a14.root, "threebot", ".bot"), { recursive: true });
  await mkdir(path.join(b14.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(a14.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(a14.root, "threebot", "AGENTS.md"), "");
  await writeFile(path.join(b14.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
  await writeFile(path.join(b14.root, "threebot", "AGENTS.md"), "Custom standing instructions on newer bot.\n");
  await utimes(path.join(a14.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(a14.root, "threebot", "AGENTS.md"), tOld, tOld);
  await utimes(path.join(b14.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(b14.root, "threebot", "AGENTS.md"), tNew, tNew);
  const b14Sync = createNodeSync({ botsRoot: b14.root, appDir: b14.appDir, vaultFile: b14.vaultFile, vaultKeyFile: b14.vaultKeyFile, sessionSecretFile: b14.sessionSecretFile });
  const a14Sync = createNodeSync({ botsRoot: a14.root, appDir: a14.appDir, vaultFile: a14.vaultFile, vaultKeyFile: a14.vaultKeyFile, sessionSecretFile: a14.sessionSecretFile, fetcher: clusterBridgeTo(b14Sync) });
  const { code: c14 } = await b14Sync.createJoinCode();
  await a14Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c14, self: { id: "env-a14", label: "A14", url: "https://100.64.0.30" } });
  const a14Bot = JSON.parse(await readFile(path.join(a14.root, "threebot", ".bot", "bot.json"), "utf8"));
  const b14Bot = JSON.parse(await readFile(path.join(b14.root, "threebot", ".bot", "bot.json"), "utf8"));
  assert.equal(a14Bot.createdAt, b14Bot.createdAt, "bot.json converges when newer default-looking bot has standing instructions");
  assert.equal((await readFile(path.join(a14.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Custom standing instructions on newer bot.");
  const r14 = await a14Sync.syncAll();
  assert.equal(r14[0].pulled, 0);
  assert.equal(r14[0].pushed, 0);

  // 15. Start on `beta`, select `threebot` while peer's older `alpha` selection is in flight:
  //     Stage 1 replacing colliding `threebot` starter must NOT backdate the newly written `threebot` selection!
  const p15 = await makeNode("node-r9-midselect-p-");
  const j15 = await makeNode("node-r9-midselect-j-");
  t.after(() => Promise.all([
    rm(p15.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j15.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p15.root, "alpha", ".bot"), { recursive: true });
  await mkdir(path.join(p15.root, "beta", ".bot"), { recursive: true });
  await mkdir(path.join(p15.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p15.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", label: "Main", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p15.root, "beta", ".bot", "bot.json"), JSON.stringify({ name: "Beta", label: "B", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p15.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "Configured", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p15.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
  for (const f of [path.join(p15.root, "alpha", ".bot", "bot.json"), path.join(p15.root, "beta", ".bot", "bot.json"), path.join(p15.root, "threebot", ".bot", "bot.json")]) {
    await utimes(f, tOld, tOld);
  }
  const tMid15 = new Date(tOld.getTime() + 30_000);
  await utimes(path.join(p15.appDir, "main-bot.json"), tMid15, tMid15);
  await mkdir(path.join(j15.root, "beta", ".bot"), { recursive: true });
  await mkdir(path.join(j15.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j15.root, "beta", ".bot", "bot.json"), JSON.stringify({ name: "Beta", label: "B", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(j15.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
  await writeFile(path.join(j15.appDir, "main-bot.json"), JSON.stringify({ slug: "beta" }));
  for (const f of [path.join(j15.root, "beta", ".bot", "bot.json"), path.join(j15.root, "threebot", ".bot", "bot.json"), path.join(j15.appDir, "main-bot.json")]) {
    await utimes(f, tOld, tOld);
  }
  const j15Bots = createMainBotRegistry({ botsRoot: j15.root, onBotChanged: async () => {} });
  const p15Sync = createNodeSync({ botsRoot: p15.root, appDir: p15.appDir, vaultFile: p15.vaultFile, vaultKeyFile: p15.vaultKeyFile, sessionSecretFile: p15.sessionSecretFile });
  const p15Bridge = clusterBridgeTo(p15Sync);
  let switchedMidFetch = false;
  const j15Sync = createNodeSync({
    botsRoot: j15.root, appDir: j15.appDir, vaultFile: j15.vaultFile, vaultKeyFile: j15.vaultKeyFile, sessionSecretFile: j15.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j15Bots.applyExternal(write) : write(),
    fetcher: async (url, init) => {
      const u = new URL(url);
      const res = await p15Bridge(url, init);
      if (!switchedMidFetch && u.pathname === "/api/cluster/file" && (init?.method ?? "GET") === "GET" && u.searchParams.get("path") === ".botapp/main-bot.json") {
        switchedMidFetch = true;
        await j15Bots.select("threebot");
      }
      return res;
    },
  });
  const { code: c15 } = await p15Sync.createJoinCode();
  await j15Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c15, self: { id: "env-j15", label: "J15", url: "https://100.64.0.31" } });
  assert.equal(switchedMidFetch, true, "mid-fetch select(threebot) hook must have fired");
  assert.deepEqual(JSON.parse(await readFile(path.join(j15.appDir, "main-bot.json"), "utf8")), { slug: "threebot" }, "Stage 1 starter replacement must not backdate a newer explicit select(threebot)");

  // 16. Source with first-created auto-selected `ops` + `gamma` vs empty replica running `list()` after `gamma` arrives first:
  //     source's `ops` has real mtime > replica's fallback `mtimeMs = 1`, so `ops` wins (no hash tie-break reversal).
  const s16 = await makeNode("node-r9-autoselect-s-");
  const r16 = await makeNode("node-r9-autoselect-r-");
  t.after(() => Promise.all([
    rm(s16.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(r16.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const s16Bots = createMainBotRegistry({ botsRoot: s16.root, onBotChanged: async () => {} });
  const r16Bots = createMainBotRegistry({ botsRoot: r16.root, onBotChanged: async () => {} });
  await s16Bots.save("ops", { name: "Ops", createdAt: "2026-01-01T00:00:00.000Z" }, { create: true });
  await s16Bots.save("gamma", { name: "Gamma", createdAt: "2026-01-02T00:00:00.000Z" }, { create: true });
  const r16Sync = createNodeSync({
    botsRoot: r16.root, appDir: r16.appDir, vaultFile: r16.vaultFile, vaultKeyFile: r16.vaultKeyFile, sessionSecretFile: r16.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r16Bots.applyExternal(write) : write(),
    onApplied: async (paths) => {
      if (paths.includes("gamma/.bot/bot.json")) await r16Bots.list();
    },
  });
  const s16Sync = createNodeSync({
    botsRoot: s16.root, appDir: s16.appDir, vaultFile: s16.vaultFile, vaultKeyFile: s16.vaultKeyFile, sessionSecretFile: s16.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? s16Bots.applyExternal(write) : write(),
    fetcher: clusterBridgeTo(r16Sync),
  });
  const { code: c16 } = await r16Sync.createJoinCode();
  await s16Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c16, self: { id: "env-s16", label: "S16", url: "https://100.64.0.32" } });
  await s16Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(r16.appDir, "main-bot.json"), "utf8")), { slug: "ops" }, "empty replica adopts source's first-created ops over mid-sync gamma fallback");
  assert.deepEqual(JSON.parse(await readFile(path.join(s16.appDir, "main-bot.json"), "utf8")), { slug: "ops" }, "source stays on ops");

  // 17. Saving new local standing instructions while Stage 3 `AGENTS.md` fetch is in flight after starter replacement
  //     must NOT be overwritten by the peer's older `AGENTS.md`.
  const p17 = await makeNode("node-r9-midagents-p-");
  const j17 = await makeNode("node-r9-midagents-j-");
  t.after(() => Promise.all([
    rm(p17.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j17.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p17.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p17.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "Real", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p17.root, "threebot", "AGENTS.md"), "Older primary instructions.\n");
  await utimes(path.join(p17.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p17.root, "threebot", "AGENTS.md"), tOld, tOld);
  await mkdir(path.join(j17.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j17.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
  await writeFile(path.join(j17.root, "threebot", "AGENTS.md"), "");
  await utimes(path.join(j17.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(j17.root, "threebot", "AGENTS.md"), tNew, tNew);
  const p17Sync = createNodeSync({ botsRoot: p17.root, appDir: p17.appDir, vaultFile: p17.vaultFile, vaultKeyFile: p17.vaultKeyFile, sessionSecretFile: p17.sessionSecretFile });
  const p17Bridge = clusterBridgeTo(p17Sync);
  let savedLocalAgentsInFlight = false;
  const j17Sync = createNodeSync({
    botsRoot: j17.root, appDir: j17.appDir, vaultFile: j17.vaultFile, vaultKeyFile: j17.vaultKeyFile, sessionSecretFile: j17.sessionSecretFile,
    fetcher: async (url, init) => {
      const u = new URL(url);
      const res = await p17Bridge(url, init);
      if (!savedLocalAgentsInFlight && u.pathname === "/api/cluster/file" && (init?.method ?? "GET") === "GET" && u.searchParams.get("path") === "threebot/AGENTS.md") {
        savedLocalAgentsInFlight = true;
        // User writes brand-new standing instructions while Stage 3 fetch is in flight!
        await writeFile(path.join(j17.root, "threebot", "AGENTS.md"), "Brand new user instructions.\n");
      }
      return res;
    },
  });
  const { code: c17 } = await p17Sync.createJoinCode();
  await j17Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c17, self: { id: "env-j17", label: "J17", url: "https://100.64.0.33" } });
  assert.equal((await readFile(path.join(j17.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Brand new user instructions.", "Stage 3 starter override must not overwrite newer local standing instructions saved mid-flight");

  // 18. Selecting `threebot` on a multi-bot node just before pulling or receiving PUT from an older peer whose
  //     Main Bot is `alpha` must NOT backdate or reset the explicit `threebot` choice.
  const p18 = await makeNode("node-r10-explicit-p-");
  const j18 = await makeNode("node-r10-explicit-j-");
  t.after(() => Promise.all([
    rm(p18.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j18.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p18.root, "alpha", ".bot"), { recursive: true });
  await mkdir(path.join(p18.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p18.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", label: "Main", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p18.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "Old", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p18.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
  for (const f of [path.join(p18.root, "alpha", ".bot", "bot.json"), path.join(p18.root, "threebot", ".bot", "bot.json"), path.join(p18.appDir, "main-bot.json")]) {
    await utimes(f, tOld, tOld);
  }
  await mkdir(path.join(j18.root, "beta", ".bot"), { recursive: true });
  await mkdir(path.join(j18.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j18.root, "beta", ".bot", "bot.json"), JSON.stringify({ name: "Beta", label: "B", createdAt: "2026-01-02T00:00:00.000Z" }));
  await writeFile(path.join(j18.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
  const j18Bots = createMainBotRegistry({ botsRoot: j18.root, onBotChanged: async () => {} });
  await j18Bots.select("threebot");
  const p18Sync = createNodeSync({ botsRoot: p18.root, appDir: p18.appDir, vaultFile: p18.vaultFile, vaultKeyFile: p18.vaultKeyFile, sessionSecretFile: p18.sessionSecretFile });
  const j18Sync = createNodeSync({
    botsRoot: j18.root, appDir: j18.appDir, vaultFile: j18.vaultFile, vaultKeyFile: j18.vaultKeyFile, sessionSecretFile: j18.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j18Bots.applyExternal(write) : write(),
    fetcher: clusterBridgeTo(p18Sync),
  });
  const { code: c18 } = await p18Sync.createJoinCode();
  await j18Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c18, self: { id: "env-j18", label: "J18", url: "https://100.64.0.34" } });
  assert.deepEqual(JSON.parse(await readFile(path.join(j18.appDir, "main-bot.json"), "utf8")), { slug: "threebot" }, "explicit pre-sync select(threebot) on multi-bot node must not be reset to alpha");

  // 19. Joining a legacy 0.1.62 peer while explicitly selecting `threebot` during the fetch of legacy `ops` (primary: true)
  //     must preserve the concurrent `threebot` choice.
  const j19 = await makeNode("node-r10-legacymid-j-");
  t.after(() => rm(j19.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(j19.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j19.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
  await writeFile(path.join(j19.appDir, "main-bot.json"), JSON.stringify({ slug: null }));
  await utimes(path.join(j19.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(j19.appDir, "main-bot.json"), tOld, tOld);
  const j19Bots = createMainBotRegistry({ botsRoot: j19.root, onBotChanged: async () => {} });
  const legacyOpsBytes = Buffer.from(JSON.stringify({ name: "Ops", primary: true, projectId: "p-old", mainThreadId: "t-old", createdAt: "2026-01-01T00:00:00.000Z" }));
  const legacyOpsSha = createHash("sha256").update(legacyOpsBytes).digest("hex");
  let legacySelectedMidFetch = false;
  const j19Sync = createNodeSync({
    botsRoot: j19.root, appDir: j19.appDir, vaultFile: j19.vaultFile, vaultKeyFile: j19.vaultKeyFile, sessionSecretFile: j19.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j19Bots.applyExternal(write) : write(),
    fetcher: async (url, init) => {
      const u = new URL(url);
      if (u.pathname === "/api/cluster/redeem") return Response.json({ clusterId: "c19", clusterToken: "tok19", peerId: "old", peerLabel: "Old" });
      if (u.pathname === "/api/cluster/manifest") {
        return Response.json({ files: [{ path: "ops/.bot/bot.json", sha256: legacyOpsSha, size: legacyOpsBytes.length, mtimeMs: tOld.getTime() }] });
      }
      if (u.pathname === "/api/cluster/file" && (init?.method ?? "GET") === "GET" && u.searchParams.get("path") === "ops/.bot/bot.json") {
        if (!legacySelectedMidFetch) {
          legacySelectedMidFetch = true;
          await j19Bots.select("threebot");
        }
        return new Response(new Uint8Array(legacyOpsBytes));
      }
      return Response.json({ applied: true });
    },
  });
  await j19Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: "abc", self: { id: "env-j19", label: "J19", url: "https://100.64.0.35" } });
  assert.equal(legacySelectedMidFetch, true);
  assert.deepEqual(JSON.parse(await readFile(path.join(j19.appDir, "main-bot.json"), "utf8")), { slug: "threebot" }, "legacy bootstrap must not overwrite explicit mid-sync select(threebot)");

  // 20. Patched source preserves `primary` in `bot.json` for legacy 0.1.62 clients (no capabilities header) while
  //     omitting `primary` for patched clients, so a fresh 0.1.62 replica picks `ops` over `alpha`.
  const s20 = await makeNode("node-r10-legacyprimary-s-");
  t.after(() => rm(s20.root, { recursive: true, force: true, maxRetries: 5 }));
  const s20Bots = createMainBotRegistry({ botsRoot: s20.root, onBotChanged: async () => {} });
  await s20Bots.save("alpha", { name: "Alpha", projectId: "p-a", mainThreadId: "t-a", createdAt: "2026-01-01T00:00:00.000Z" }, { create: true });
  await s20Bots.save("ops", { name: "Ops", projectId: "p-o", mainThreadId: "t-o", createdAt: "2026-01-02T00:00:00.000Z" }, { create: true });
  await s20Bots.select("ops");
  const s20Sync = createNodeSync({ botsRoot: s20.root, appDir: s20.appDir, vaultFile: s20.vaultFile, vaultKeyFile: s20.vaultKeyFile, sessionSecretFile: s20.sessionSecretFile });
  const legacyCaps = { portableBotJson: false, portableAgentsMd: false };
  const legacyOpsFile = await s20Sync.readSyncFile("ops/.bot/bot.json", { clientCapabilities: legacyCaps });
  const legacyAlphaFile = await s20Sync.readSyncFile("alpha/.bot/bot.json", { clientCapabilities: legacyCaps });
  const patchedOpsFile = await s20Sync.readSyncFile("ops/.bot/bot.json");
  const legacyOpsMeta = JSON.parse(legacyOpsFile!.bytes.toString("utf8"));
  const legacyAlphaMeta = JSON.parse(legacyAlphaFile!.bytes.toString("utf8"));
  const patchedOpsMeta = JSON.parse(patchedOpsFile!.bytes.toString("utf8"));
  assert.equal(legacyOpsMeta.primary, true, "legacy client receives primary: true on selected ops");
  assert.equal(legacyAlphaMeta.primary, false, "legacy client receives primary: false on alpha");
  assert.equal(legacyOpsMeta.projectId, undefined, "legacy client still gets stripped projectId");
  assert.equal(patchedOpsMeta.primary, undefined, "patched client still omits derived primary");

  // 21. Clearing and saving empty standing instructions while Stage 3 fetch is in flight after starter replacement
  //     must NOT restore the peer's older standing instructions.
  const p21 = await makeNode("node-r10-clearagents-p-");
  const j21 = await makeNode("node-r10-clearagents-j-");
  t.after(() => Promise.all([
    rm(p21.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j21.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p21.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p21.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "Real", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p21.root, "threebot", "AGENTS.md"), "Older primary instructions.\n");
  await utimes(path.join(p21.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p21.root, "threebot", "AGENTS.md"), tOld, tOld);
  await mkdir(path.join(j21.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j21.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
  await writeFile(path.join(j21.root, "threebot", "AGENTS.md"), "");
  await utimes(path.join(j21.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(j21.root, "threebot", "AGENTS.md"), tNew, tNew);
  const p21Sync = createNodeSync({ botsRoot: p21.root, appDir: p21.appDir, vaultFile: p21.vaultFile, vaultKeyFile: p21.vaultKeyFile, sessionSecretFile: p21.sessionSecretFile });
  const p21Bridge = clusterBridgeTo(p21Sync);
  let clearedMidFetch = false;
  const j21Sync = createNodeSync({
    botsRoot: j21.root, appDir: j21.appDir, vaultFile: j21.vaultFile, vaultKeyFile: j21.vaultKeyFile, sessionSecretFile: j21.sessionSecretFile,
    fetcher: async (url, init) => {
      const u = new URL(url);
      const res = await p21Bridge(url, init);
      if (!clearedMidFetch && u.pathname === "/api/cluster/file" && (init?.method ?? "GET") === "GET" && u.searchParams.get("path") === "threebot/AGENTS.md") {
        clearedMidFetch = true;
        // Owner explicitly clears and saves AGENTS.md with fresh Date.now() mtime (> 1) while Stage 3 is in flight!
        await writeFile(path.join(j21.root, "threebot", "AGENTS.md"), "");
      }
      return res;
    },
  });
  const { code: c21 } = await p21Sync.createJoinCode();
  await j21Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c21, self: { id: "env-j21", label: "J21", url: "https://100.64.0.36" } });
  assert.equal(clearedMidFetch, true);
  assert.equal((await readFile(path.join(j21.root, "threebot", "AGENTS.md"), "utf8")).trim(), "", "Stage 3 must not restore older instructions after owner explicitly cleared them mid-flight");

  // 22. Saving and clearing standing instructions while the Stage 1 replacement `bot.json` fetch is in flight
  //     must NOT be backdated by starter replacement or overwritten by Stage 3.
  const p22 = await makeNode("node-r11-clearbotfetch-p-");
  const j22 = await makeNode("node-r11-clearbotfetch-j-");
  t.after(() => Promise.all([
    rm(p22.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j22.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p22.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p22.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "Real", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p22.root, "threebot", "AGENTS.md"), "Older primary instructions.\n");
  await utimes(path.join(p22.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p22.root, "threebot", "AGENTS.md"), tOld, tOld);
  await mkdir(path.join(j22.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j22.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
  await writeFile(path.join(j22.root, "threebot", "AGENTS.md"), "");
  await utimes(path.join(j22.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(j22.root, "threebot", "AGENTS.md"), tNew, tNew);
  const p22Sync = createNodeSync({ botsRoot: p22.root, appDir: p22.appDir, vaultFile: p22.vaultFile, vaultKeyFile: p22.vaultKeyFile, sessionSecretFile: p22.sessionSecretFile });
  const p22Bridge = clusterBridgeTo(p22Sync);
  let clearedDuringBotFetch = false;
  const j22Sync = createNodeSync({
    botsRoot: j22.root, appDir: j22.appDir, vaultFile: j22.vaultFile, vaultKeyFile: j22.vaultKeyFile, sessionSecretFile: j22.sessionSecretFile,
    fetcher: async (url, init) => {
      const u = new URL(url);
      const res = await p22Bridge(url, init);
      if (!clearedDuringBotFetch && u.pathname === "/api/cluster/file" && (init?.method ?? "GET") === "GET" && u.searchParams.get("path") === "threebot/.bot/bot.json") {
        clearedDuringBotFetch = true;
        // Owner writes then clears AGENTS.md while Stage 1 bot.json fetch is in flight (bumping mtime to Date.now() > tNew).
        await writeFile(path.join(j22.root, "threebot", "AGENTS.md"), "Temp instructions.\n");
        await writeFile(path.join(j22.root, "threebot", "AGENTS.md"), "");
      }
      return res;
    },
  });
  const { code: c22 } = await p22Sync.createJoinCode();
  await j22Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c22, self: { id: "env-j22", label: "J22", url: "https://100.64.0.37" } });
  assert.equal(clearedDuringBotFetch, true);
  assert.equal((await readFile(path.join(j22.root, "threebot", "AGENTS.md"), "utf8")).trim(), "", "starter replacement must not backdate AGENTS.md cleared during Stage 1 bot.json fetch");

  // 23. Failed initial join (503 on joiner's first manifest) + primary polls first when primary ONLY has `ops`
  //     (no colliding `threebot` slug!) and joiner has starter `threebot`: primary keeps `ops` and both converge to `ops`.
  const p23 = await makeNode("node-r12-noncolliding-p-");
  const j23 = await makeNode("node-r12-noncolliding-j-");
  t.after(() => Promise.all([
    rm(p23.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j23.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p23.root, "ops", ".bot"), { recursive: true });
  await writeFile(path.join(p23.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops", label: "Primary Ops", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p23.appDir, "main-bot.json"), JSON.stringify({ slug: "ops" }));
  await utimes(path.join(p23.root, "ops", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p23.appDir, "main-bot.json"), tOld, tOld);
  await mkdir(path.join(j23.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j23.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
  await writeFile(path.join(j23.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }));
  await utimes(path.join(j23.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(j23.appDir, "main-bot.json"), tNew, tNew);
  let failManifest23 = true;
  let p23SyncRef!: ReturnType<typeof createNodeSync>;
  let j23SyncRef!: ReturnType<typeof createNodeSync>;
  p23SyncRef = createNodeSync({
    botsRoot: p23.root, appDir: p23.appDir, vaultFile: p23.vaultFile, vaultKeyFile: p23.vaultKeyFile, sessionSecretFile: p23.sessionSecretFile,
    fetcher: (url, init) => clusterBridgeTo(j23SyncRef)(url, init),
  });
  j23SyncRef = createNodeSync({
    botsRoot: j23.root, appDir: j23.appDir, vaultFile: j23.vaultFile, vaultKeyFile: j23.vaultKeyFile, sessionSecretFile: j23.sessionSecretFile,
    fetcher: async (url, init) => {
      if (failManifest23 && new URL(url).pathname === "/api/cluster/manifest") return new Response("unavailable", { status: 503 });
      return clusterBridgeTo(p23SyncRef)(url, init);
    },
  });
  const { code: c23 } = await p23SyncRef.createJoinCode();
  await j23SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c23, self: { id: "env-j23", label: "J23", url: "https://100.64.0.38" } });
  await p23SyncRef.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(p23.appDir, "main-bot.json"), "utf8")), { slug: "ops" }, "primary polling first must keep ops against non-colliding starter threebot");
  failManifest23 = false;
  await j23SyncRef.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(p23.appDir, "main-bot.json"), "utf8")), { slug: "ops" }, "primary stays on ops after join retry");
  assert.deepEqual(JSON.parse(await readFile(path.join(j23.appDir, "main-bot.json"), "utf8")), { slug: "ops" }, "joiner converges to ops after join retry");

  // 24. An explicit AGENTS.md clear saved 20 ms after starter bot.json creation (before joining) must NOT be
  //     overwritten by older peer instructions on: (a) direct PUT, (b) immediate join, or (c) 503 + primary polls.
  const n24 = await makeNode("node-r12-putclear-");
  const p24 = await makeNode("node-r13-preclear-p-");
  const j24a = await makeNode("node-r13-preclear-ja-");
  const j24b = await makeNode("node-r13-preclear-jb-");
  t.after(() => Promise.all([
    rm(n24.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(p24.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j24a.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j24b.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const starterTime = new Date(tNew.getTime());
  const clearTime = new Date(tNew.getTime() + 20);
  // (a) Direct PUT path
  await mkdir(path.join(n24.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(n24.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
  await writeFile(path.join(n24.root, "threebot", "AGENTS.md"), "");
  await utimes(path.join(n24.root, "threebot", ".bot", "bot.json"), starterTime, starterTime);
  await utimes(path.join(n24.root, "threebot", "AGENTS.md"), clearTime, clearTime);
  const n24Sync = createNodeSync({ botsRoot: n24.root, appDir: n24.appDir, vaultFile: n24.vaultFile, vaultKeyFile: n24.vaultKeyFile, sessionSecretFile: n24.sessionSecretFile });
  await n24Sync.applyIncomingFile(
    "threebot/.bot/bot.json",
    Buffer.from(JSON.stringify({ name: "Threebot", label: "Real", createdAt: "2026-01-01T00:00:00.000Z" })),
    tOld.getTime(),
  );
  const appliedOldAgents = await n24Sync.applyIncomingFile(
    "threebot/AGENTS.md",
    Buffer.from("Older peer instructions.\n"),
    tOld.getTime(),
  );
  assert.equal(appliedOldAgents, false, "PUT of older instructions must not overwrite explicit clear 20 ms after starter bot.json");
  assert.equal((await readFile(path.join(n24.root, "threebot", "AGENTS.md"), "utf8")).trim(), "");

  // (b) Immediate join & (c) 503 + primary polls twice
  await mkdir(path.join(p24.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p24.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "Real", createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p24.root, "threebot", "AGENTS.md"), "Older primary instructions.\n");
  await utimes(path.join(p24.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p24.root, "threebot", "AGENTS.md"), tOld, tOld);
  for (const jNode of [j24a, j24b]) {
    await mkdir(path.join(jNode.root, "threebot", ".bot"), { recursive: true });
    await writeFile(path.join(jNode.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
    await writeFile(path.join(jNode.root, "threebot", "AGENTS.md"), "");
    await utimes(path.join(jNode.root, "threebot", ".bot", "bot.json"), starterTime, starterTime);
    await utimes(path.join(jNode.root, "threebot", "AGENTS.md"), clearTime, clearTime);
  }
  const p24Peers = new Map<string, ReturnType<typeof createNodeSync>>();
  const p24Sync = createNodeSync({
    botsRoot: p24.root, appDir: p24.appDir, vaultFile: p24.vaultFile, vaultKeyFile: p24.vaultKeyFile, sessionSecretFile: p24.sessionSecretFile,
    fetcher: (url, init) => {
      const target = p24Peers.get(new URL(url).origin);
      return target ? clusterBridgeTo(target)(url, init) : Promise.resolve(new Response("not found", { status: 404 }));
    },
  });
  const j24aSync = createNodeSync({
    botsRoot: j24a.root, appDir: j24a.appDir, vaultFile: j24a.vaultFile, vaultKeyFile: j24a.vaultKeyFile, sessionSecretFile: j24a.sessionSecretFile,
    fetcher: clusterBridgeTo(p24Sync),
  });
  let fail24b = true;
  const j24bSync = createNodeSync({
    botsRoot: j24b.root, appDir: j24b.appDir, vaultFile: j24b.vaultFile, vaultKeyFile: j24b.vaultKeyFile, sessionSecretFile: j24b.sessionSecretFile,
    fetcher: async (url, init) => {
      if (fail24b && new URL(url).pathname === "/api/cluster/manifest") return new Response("unavailable", { status: 503 });
      return clusterBridgeTo(p24Sync)(url, init);
    },
  });
  p24Peers.set("https://100.64.0.39", j24aSync);
  p24Peers.set("https://100.64.0.40", j24bSync);
  // (b) Immediate successful join with an upgraded legacy starter (empty AGENTS.md 20 ms newer than starter bot.json):
  //     both nodes converge to the primary's real standing instructions.
  const { code: c24a } = await p24Sync.createJoinCode();
  await j24aSync.joinPeer({ peerUrl: "https://100.64.0.10", code: c24a, self: { id: "env-j24a", label: "J24A", url: "https://100.64.0.39" } });
  assert.equal((await readFile(path.join(p24.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Older primary instructions.", "primary retains its standing instructions after immediate join");
  assert.equal((await readFile(path.join(j24a.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Older primary instructions.", "joiner converges to primary's standing instructions on immediate join");
  // (c) 503 on join + primary polls twice + retry: upgraded starter converges cleanly to primary's instructions!
  const { code: c24b } = await p24Sync.createJoinCode();
  await j24bSync.joinPeer({ peerUrl: "https://100.64.0.10", code: c24b, self: { id: "env-j24b", label: "J24B", url: "https://100.64.0.40" } });
  await p24Sync.syncAll();
  assert.equal((await readFile(path.join(p24.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Older primary instructions.", "primary retains standing instructions after first poll");
  await p24Sync.syncAll();
  assert.equal((await readFile(path.join(p24.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Older primary instructions.", "primary retains standing instructions after second poll");
  assert.equal((await readFile(path.join(j24b.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Older primary instructions.", "joiner receives primary's standing instructions after starter replacement");
  fail24b = false;
  await j24bSync.syncAll();
  assert.equal((await readFile(path.join(p24.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Older primary instructions.", "primary still retains standing instructions after joiner retry");
  assert.equal((await readFile(path.join(j24b.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Older primary instructions.", "joiner keeps primary's standing instructions after retry");

  // (d) Same upgraded starter (empty AGENTS.md 20 ms newer than starter bot.json) against an ALREADY-PLACED
  //     primary (`placementEpoch: 1`): BOTH primary and joiner converge to primary's standing instructions
  //     on immediate join AND across 503 + two primary polls + retry!
  const p24Placed = await makeNode("node-r15-placed-p-");
  const j24c = await makeNode("node-r15-placed-jc-");
  const j24d = await makeNode("node-r15-placed-jd-");
  t.after(() => Promise.all([
    rm(p24Placed.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j24c.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j24d.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p24Placed.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p24Placed.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Placed", activeEnvironmentId: "env-primary", projectId: "p-prim", mainThreadId: "t-prim", placementEpoch: 1, createdAt: "2026-01-01T00:00:00.000Z",
  }));
  await writeFile(path.join(p24Placed.root, "threebot", "AGENTS.md"), "Placed primary standing instructions.\n");
  await utimes(path.join(p24Placed.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p24Placed.root, "threebot", "AGENTS.md"), tOld, tOld);
  for (const jNode of [j24c, j24d]) {
    await mkdir(path.join(jNode.root, "threebot", ".bot"), { recursive: true });
    await writeFile(path.join(jNode.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
    await writeFile(path.join(jNode.root, "threebot", "AGENTS.md"), "");
    await utimes(path.join(jNode.root, "threebot", ".bot", "bot.json"), starterTime, starterTime);
    await utimes(path.join(jNode.root, "threebot", "AGENTS.md"), clearTime, clearTime);
  }
  const p24PlacedPeers = new Map<string, ReturnType<typeof createNodeSync>>();
  const p24PlacedSync = createNodeSync({
    botsRoot: p24Placed.root, appDir: p24Placed.appDir, vaultFile: p24Placed.vaultFile, vaultKeyFile: p24Placed.vaultKeyFile, sessionSecretFile: p24Placed.sessionSecretFile,
    fetcher: (url, init) => {
      const target = p24PlacedPeers.get(new URL(url).origin);
      return target ? clusterBridgeTo(target)(url, init) : Promise.resolve(new Response("not found", { status: 404 }));
    },
  });
  const j24cSync = createNodeSync({
    botsRoot: j24c.root, appDir: j24c.appDir, vaultFile: j24c.vaultFile, vaultKeyFile: j24c.vaultKeyFile, sessionSecretFile: j24c.sessionSecretFile,
    fetcher: clusterBridgeTo(p24PlacedSync),
  });
  let fail24d = true;
  const j24dSync = createNodeSync({
    botsRoot: j24d.root, appDir: j24d.appDir, vaultFile: j24d.vaultFile, vaultKeyFile: j24d.vaultKeyFile, sessionSecretFile: j24d.sessionSecretFile,
    fetcher: async (url, init) => {
      if (fail24d && new URL(url).pathname === "/api/cluster/manifest") return new Response("unavailable", { status: 503 });
      return clusterBridgeTo(p24PlacedSync)(url, init);
    },
  });
  p24PlacedPeers.set("https://100.64.0.41", j24cSync);
  p24PlacedPeers.set("https://100.64.0.42", j24dSync);
  const { code: c24c } = await p24PlacedSync.createJoinCode();
  await j24cSync.joinPeer({ peerUrl: "https://100.64.0.10", code: c24c, self: { id: "env-j24c", label: "J24C", url: "https://100.64.0.41" } });
  assert.equal((await readFile(path.join(p24Placed.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Placed primary standing instructions.", "placed primary retains instructions on immediate join");
  assert.equal((await readFile(path.join(j24c.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Placed primary standing instructions.", "joiner converges to placed primary's instructions on immediate join");
  const { code: c24d } = await p24PlacedSync.createJoinCode();
  await j24dSync.joinPeer({ peerUrl: "https://100.64.0.10", code: c24d, self: { id: "env-j24d", label: "J24D", url: "https://100.64.0.42" } });
  await p24PlacedSync.syncAll();
  await p24PlacedSync.syncAll();
  assert.equal((await readFile(path.join(p24Placed.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Placed primary standing instructions.", "placed primary retains instructions after two polls following 503");
  assert.equal((await readFile(path.join(j24d.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Placed primary standing instructions.", "joiner converges to placed primary's instructions after polls");
  fail24d = false;
  await j24dSync.syncAll();
  assert.equal((await readFile(path.join(p24Placed.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Placed primary standing instructions.", "placed primary retains instructions after joiner retry");
  assert.equal((await readFile(path.join(j24d.root, "threebot", "AGENTS.md"), "utf8")).trim(), "Placed primary standing instructions.", "joiner keeps placed primary's instructions after retry");

  // 25. Primary polling during `joinPeer` (inside `beforeManifest` before `saveConfig`) must NOT authenticate
  //     before `pendingStarterAgents` is captured, so standing instructions survive at both epoch 0 and epoch 1.
  for (const placedEpoch of [0, 1]) {
    const p25 = await makeNode(`node-r17-pollwin-p${placedEpoch}-`);
    const j25 = await makeNode(`node-r17-pollwin-j${placedEpoch}-`);
    t.after(() => Promise.all([
      rm(p25.root, { recursive: true, force: true, maxRetries: 5 }),
      rm(j25.root, { recursive: true, force: true, maxRetries: 5 }),
    ]));
    await mkdir(path.join(p25.root, "threebot", ".bot"), { recursive: true });
    await writeFile(path.join(p25.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "Real", createdAt: "2026-01-01T00:00:00.000Z",
      ...(placedEpoch > 0 ? { activeEnvironmentId: "env-p25", projectId: "p-25", mainThreadId: "t-25", placementEpoch: placedEpoch } : {}),
    }));
    await writeFile(path.join(p25.root, "threebot", "AGENTS.md"), `Primary epoch-${placedEpoch} instructions.\n`);
    await utimes(path.join(p25.root, "threebot", ".bot", "bot.json"), tOld, tOld);
    await utimes(path.join(p25.root, "threebot", "AGENTS.md"), tOld, tOld);
    await mkdir(path.join(j25.root, "threebot", ".bot"), { recursive: true });
    await writeFile(path.join(j25.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z" }));
    await writeFile(path.join(j25.root, "threebot", "AGENTS.md"), "");
    await utimes(path.join(j25.root, "threebot", ".bot", "bot.json"), starterTime, starterTime);
    await utimes(path.join(j25.root, "threebot", "AGENTS.md"), clearTime, clearTime);
    let p25SyncRef!: ReturnType<typeof createNodeSync>;
    let j25SyncRef!: ReturnType<typeof createNodeSync>;
    let polledDuringJoinManifest = false;
    p25SyncRef = createNodeSync({
      botsRoot: p25.root, appDir: p25.appDir, vaultFile: p25.vaultFile, vaultKeyFile: p25.vaultKeyFile, sessionSecretFile: p25.sessionSecretFile,
      fetcher: (url, init) => clusterBridgeTo(j25SyncRef)(url, init),
    });
    j25SyncRef = createNodeSync({
      botsRoot: j25.root, appDir: j25.appDir, vaultFile: j25.vaultFile, vaultKeyFile: j25.vaultKeyFile, sessionSecretFile: j25.sessionSecretFile,
      beforeManifest: async () => {
        if (!polledDuringJoinManifest) {
          polledDuringJoinManifest = true;
          await p25SyncRef.syncAll();
        }
      },
      fetcher: (url, init) => clusterBridgeTo(p25SyncRef)(url, init),
    });
    const { code: c25 } = await p25SyncRef.createJoinCode();
    await j25SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c25, self: { id: "env-j25", label: "J25", url: "https://100.64.0.43" } });
    assert.equal(polledDuringJoinManifest, true);
    assert.equal((await readFile(path.join(p25.root, "threebot", "AGENTS.md"), "utf8")).trim(), `Primary epoch-${placedEpoch} instructions.`);
    assert.equal((await readFile(path.join(j25.root, "threebot", "AGENTS.md"), "utf8")).trim(), `Primary epoch-${placedEpoch} instructions.`);
  }

  // 26. A 503 on `PUT .botapp/main-bot.json` must defer pushing the demoted Main Bot's `hidden: true` update
  //     (and receiver rejects premature hide of active Main Bot with 409) so `list()` never reverses the hide.
  const s26 = await makeNode("node-r17-hide503-s-");
  const r26 = await makeNode("node-r17-hide503-r-");
  t.after(() => Promise.all([
    rm(s26.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(r26.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  for (const node of [s26, r26]) {
    for (const slug of ["alpha", "beta"]) {
      await mkdir(path.join(node.root, slug, ".bot"), { recursive: true });
      await writeFile(path.join(node.root, slug, ".bot", "bot.json"), JSON.stringify({ name: slug, primary: slug === "alpha", hidden: false, createdAt: "2026-01-01T00:00:00.000Z" }));
      await utimes(path.join(node.root, slug, ".bot", "bot.json"), tOld, tOld);
    }
    await writeFile(path.join(node.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
    await utimes(path.join(node.appDir, "main-bot.json"), tOld, tOld);
  }
  const s26Bots = createMainBotRegistry({ botsRoot: s26.root, onBotChanged: async () => {} });
  const r26Bots = createMainBotRegistry({ botsRoot: r26.root, onBotChanged: async () => {} });
  const r26Sync = createNodeSync({
    botsRoot: r26.root, appDir: r26.appDir, vaultFile: r26.vaultFile, vaultKeyFile: r26.vaultKeyFile, sessionSecretFile: r26.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r26Bots.applyExternal(write) : write(),
  });
  // Direct out-of-order hide PUT for active Main Bot `alpha` is rejected with 409.
  await assert.rejects(
    r26Sync.applyIncomingFile("alpha/.bot/bot.json", Buffer.from(JSON.stringify({ name: "alpha", hidden: true, createdAt: "2026-01-01T00:00:00.000Z" })), Date.now() + 30_000),
    (err: Error & { status?: number }) => err.status === 409,
  );
  let failMainPut26 = false;
  const r26Bridge = clusterBridgeTo(r26Sync);
  const s26Sync = createNodeSync({
    botsRoot: s26.root, appDir: s26.appDir, vaultFile: s26.vaultFile, vaultKeyFile: s26.vaultKeyFile, sessionSecretFile: s26.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? s26Bots.applyExternal(write) : write(),
    fetcher: async (url, init) => {
      if (failMainPut26 && init?.method === "PUT" && typeof init.body === "string") {
        const parsed = JSON.parse(init.body) as { path?: string };
        if (parsed.path === ".botapp/main-bot.json") return new Response("unavailable", { status: 503 });
      }
      return r26Bridge(url, init);
    },
  });
  const { code: c26 } = await r26Sync.createJoinCode();
  await s26Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c26, self: { id: "env-s26", label: "S26", url: "https://100.64.0.44" } });
  // Switch Main Bot from alpha -> beta, then hide alpha, with 503 on main-bot.json PUT!
  await s26Bots.select("beta");
  await s26Bots.save("alpha", { hidden: true });
  failMainPut26 = true;
  await s26Sync.syncAll();
  // Receiver runs list() before retry — must NOT unhide alpha with a fresh mtime!
  await r26Bots.list();
  failMainPut26 = false;
  await s26Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(r26.appDir, "main-bot.json"), "utf8")), { slug: "beta" });
  assert.equal((await r26Bots.get("alpha"))?.hidden, true, "receiver hides alpha cleanly once main-bot.json PUT succeeds");
  assert.equal((await s26Bots.get("alpha"))?.hidden, true, "sender's hide of alpha is not reversed on retry");

  // 27. Defer pulling `.botapp/main-bot.json` when its target Bot (`beta`) already exists locally (stale hidden copy)
  //     and fetching the updated `beta/.bot/bot.json` returned 503: `list()` must not unhide stale `beta` and overwrite primary's newer label!
  const p27 = await makeNode("node-r18-withheldsel-p-");
  const r27 = await makeNode("node-r18-withheldsel-r-");
  t.after(() => Promise.all([
    rm(p27.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(r27.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  for (const node of [p27, r27]) {
    await mkdir(path.join(node.root, "alpha", ".bot"), { recursive: true });
    await mkdir(path.join(node.root, "beta", ".bot"), { recursive: true });
    await writeFile(path.join(node.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", primary: true, hidden: false, createdAt: "2026-01-01T00:00:00.000Z" }));
    await writeFile(path.join(node.root, "beta", ".bot", "bot.json"), JSON.stringify({ name: "Beta", label: "Old Hidden Label", primary: false, hidden: true, createdAt: "2026-01-02T00:00:00.000Z" }));
    await writeFile(path.join(node.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
    for (const f of [path.join(node.root, "alpha", ".bot", "bot.json"), path.join(node.root, "beta", ".bot", "bot.json"), path.join(node.appDir, "main-bot.json")]) {
      await utimes(f, tOld, tOld);
    }
  }
  const p27Bots = createMainBotRegistry({ botsRoot: p27.root, onBotChanged: async () => {} });
  const r27Bots = createMainBotRegistry({ botsRoot: r27.root, onBotChanged: async () => {} });
  const p27Sync = createNodeSync({
    botsRoot: p27.root, appDir: p27.appDir, vaultFile: p27.vaultFile, vaultKeyFile: p27.vaultKeyFile, sessionSecretFile: p27.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p27Bots.applyExternal(write) : write(),
  });
  let failBetaGet27 = false;
  const p27Bridge = clusterBridgeTo(p27Sync);
  const r27Sync = createNodeSync({
    botsRoot: r27.root, appDir: r27.appDir, vaultFile: r27.vaultFile, vaultKeyFile: r27.vaultKeyFile, sessionSecretFile: r27.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r27Bots.applyExternal(write) : write(),
    fetcher: async (url, init) => {
      const u = new URL(url);
      if (failBetaGet27 && u.pathname === "/api/cluster/file" && (init?.method ?? "GET") === "GET" && u.searchParams.get("path") === "beta/.bot/bot.json") {
        return new Response("unavailable", { status: 503 });
      }
      return p27Bridge(url, init);
    },
  });
  const { code: c27 } = await p27Sync.createJoinCode();
  await r27Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c27, self: { id: "env-r27", label: "R27", url: "https://100.64.0.45" } });
  // Primary updates beta's label, unhides it, and selects beta as Main Bot.
  await p27Bots.select("beta");
  await p27Bots.save("beta", { label: "Updated Beta Label" });
  // Receiver pulls with a transient 503 on `beta/.bot/bot.json`, then runs `list()`.
  failBetaGet27 = true;
  await r27Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(r27.appDir, "main-bot.json"), "utf8")), { slug: "alpha" }, "must defer main-bot.json when target beta/.bot/bot.json failed to fetch");
  await r27Bots.list();
  // Now 503 clears and receiver retries syncAll().
  failBetaGet27 = false;
  await r27Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(r27.appDir, "main-bot.json"), "utf8")), { slug: "beta" });
  assert.equal((await r27Bots.get("beta"))?.label, "Updated Beta Label", "receiver adopts primary's newer beta label");
  assert.equal((await p27Bots.get("beta"))?.label, "Updated Beta Label", "primary's newer beta label is not overwritten by stale hidden copy");

  // 28. Push loop: if the selected Bot's `bot.json` changes on disk after the manifest snapshot (so its PUT is
  //     skipped due to sha256 mismatch), `.botapp/main-bot.json` push is ALSO deferred until the retry pushes `beta`.
  const s28 = await makeNode("node-r19-snapskip-s-");
  const r28 = await makeNode("node-r19-snapskip-r-");
  t.after(() => Promise.all([
    rm(s28.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(r28.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  for (const node of [s28, r28]) {
    await mkdir(path.join(node.root, "alpha", ".bot"), { recursive: true });
    await mkdir(path.join(node.root, "beta", ".bot"), { recursive: true });
    await writeFile(path.join(node.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", primary: true, hidden: false, createdAt: "2026-01-01T00:00:00.000Z" }));
    await writeFile(path.join(node.root, "beta", ".bot", "bot.json"), JSON.stringify({ name: "Beta", label: "Old Hidden Label", primary: false, hidden: true, createdAt: "2026-01-02T00:00:00.000Z" }));
    await writeFile(path.join(node.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
    for (const f of [path.join(node.root, "alpha", ".bot", "bot.json"), path.join(node.root, "beta", ".bot", "bot.json"), path.join(node.appDir, "main-bot.json")]) {
      await utimes(f, tOld, tOld);
    }
  }
  const s28Bots = createMainBotRegistry({ botsRoot: s28.root, onBotChanged: async () => {} });
  const r28Bots = createMainBotRegistry({ botsRoot: r28.root, onBotChanged: async () => {} });
  const r28Sync = createNodeSync({
    botsRoot: r28.root, appDir: r28.appDir, vaultFile: r28.vaultFile, vaultKeyFile: r28.vaultKeyFile, sessionSecretFile: r28.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r28Bots.applyExternal(write) : write(),
  });
  let mutateBetaMidPush28 = false;
  let mutatedMidPush28 = false;
  const r28Bridge = clusterBridgeTo(r28Sync);
  const s28Sync = createNodeSync({
    botsRoot: s28.root, appDir: s28.appDir, vaultFile: s28.vaultFile, vaultKeyFile: s28.vaultKeyFile, sessionSecretFile: s28.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? s28Bots.applyExternal(write) : write(),
    fetcher: async (url, init) => {
      const res = await r28Bridge(url, init);
      // During the push loop (after `localList = await manifest()`), mutate `beta/.bot/bot.json` right after `PUT alpha/.bot/bot.json`
      // so `readSyncFile("beta/.bot/bot.json")` sees a sha256 mismatch and skips pushing `beta`.
      if (mutateBetaMidPush28 && init?.method === "PUT" && typeof init.body === "string") {
        const parsed = JSON.parse(init.body) as { path?: string };
        if (parsed.path === "alpha/.bot/bot.json") {
          mutateBetaMidPush28 = false;
          mutatedMidPush28 = true;
          await s28Bots.save("beta", { label: "Even Newer Label" });
        }
      }
      return res;
    },
  });
  const { code: c28 } = await r28Sync.createJoinCode();
  await s28Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c28, self: { id: "env-s28", label: "S28", url: "https://100.64.0.46" } });
  await s28Bots.save("alpha", { label: "Alpha Touched" });
  await s28Bots.select("beta");
  await s28Bots.save("beta", { label: "Updated Label" });
  mutateBetaMidPush28 = true;
  await s28Sync.syncAll();
  assert.equal(mutatedMidPush28, true, "beta must have been mutated mid-push after localList snapshot");
  // Because `beta/.bot/bot.json` was skipped due to snapshot mismatch, receiver must still be on `alpha`!
  assert.deepEqual(JSON.parse(await readFile(path.join(r28.appDir, "main-bot.json"), "utf8")), { slug: "alpha" }, "must defer main-bot.json push when target bot.json snapshot changed");
  await r28Bots.list();
  // Retry pushes both `beta/.bot/bot.json` and `.botapp/main-bot.json` cleanly.
  await s28Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(r28.appDir, "main-bot.json"), "utf8")), { slug: "beta" });
  assert.equal((await r28Bots.get("beta"))?.label, "Even Newer Label");
  assert.equal((await s28Bots.get("beta"))?.label, "Even Newer Label");

  // 29. Push loop: if the peer returns HTTP 200 `{ applied: false }` for the selected Bot's `bot.json` PUT,
  //     `.botapp/main-bot.json` push is deferred so receiver's `list()` never unhides a stale hidden copy.
  const s29 = await makeNode("node-r20-declined-s-");
  const r29 = await makeNode("node-r20-declined-r-");
  t.after(() => Promise.all([
    rm(s29.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(r29.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  for (const node of [s29, r29]) {
    await mkdir(path.join(node.root, "alpha", ".bot"), { recursive: true });
    await mkdir(path.join(node.root, "beta", ".bot"), { recursive: true });
    await writeFile(path.join(node.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", primary: true, hidden: false, createdAt: "2026-01-01T00:00:00.000Z" }));
    await writeFile(path.join(node.root, "beta", ".bot", "bot.json"), JSON.stringify({ name: "Beta", label: "Old Hidden Label", primary: false, hidden: true, createdAt: "2026-01-02T00:00:00.000Z" }));
    await writeFile(path.join(node.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
    for (const f of [path.join(node.root, "alpha", ".bot", "bot.json"), path.join(node.root, "beta", ".bot", "bot.json"), path.join(node.appDir, "main-bot.json")]) {
      await utimes(f, tOld, tOld);
    }
  }
  const s29Bots = createMainBotRegistry({ botsRoot: s29.root, onBotChanged: async () => {} });
  const r29Bots = createMainBotRegistry({ botsRoot: r29.root, onBotChanged: async () => {} });
  const r29Sync = createNodeSync({
    botsRoot: r29.root, appDir: r29.appDir, vaultFile: r29.vaultFile, vaultKeyFile: r29.vaultKeyFile, sessionSecretFile: r29.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r29Bots.applyExternal(write) : write(),
  });
  let declineBetaPut29 = false;
  const r29Bridge = clusterBridgeTo(r29Sync);
  const s29Sync = createNodeSync({
    botsRoot: s29.root, appDir: s29.appDir, vaultFile: s29.vaultFile, vaultKeyFile: s29.vaultKeyFile, sessionSecretFile: s29.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? s29Bots.applyExternal(write) : write(),
    fetcher: async (url, init) => {
      if (declineBetaPut29 && init?.method === "PUT" && typeof init.body === "string") {
        const parsed = JSON.parse(init.body) as { path?: string };
        if (parsed.path === "beta/.bot/bot.json") return Response.json({ applied: false }, { status: 200 });
      }
      return r29Bridge(url, init);
    },
  });
  const { code: c29 } = await r29Sync.createJoinCode();
  await s29Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c29, self: { id: "env-s29", label: "S29", url: "https://100.64.0.47" } });
  await s29Bots.select("beta");
  await s29Bots.save("beta", { label: "Sender Newer Label" });
  declineBetaPut29 = true;
  await s29Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(r29.appDir, "main-bot.json"), "utf8")), { slug: "alpha" }, "must defer main-bot.json push when peer declines target bot.json with { applied: false }");
  await r29Bots.list();
  declineBetaPut29 = false;
  await s29Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(r29.appDir, "main-bot.json"), "utf8")), { slug: "beta" });
  assert.equal((await r29Bots.get("beta"))?.label, "Sender Newer Label");
  assert.equal((await s29Bots.get("beta"))?.label, "Sender Newer Label");

  // 30. Concurrent visibility vs selection conflict: start with `alpha` selected and `beta` visible on both A and B;
  //     A hides `beta` (and edits its label) at T1, B selects already-visible `beta` at T2 > T1.
  //     Both nodes converge cleanly to `beta` main + `beta.hidden = false` while preserving A's newer label!
  const a30 = await makeNode("node-r22-vis-a-");
  const b30 = await makeNode("node-r22-vis-b-");
  t.after(() => Promise.all([
    rm(a30.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(b30.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  for (const node of [a30, b30]) {
    await mkdir(path.join(node.root, "alpha", ".bot"), { recursive: true });
    await mkdir(path.join(node.root, "beta", ".bot"), { recursive: true });
    await writeFile(path.join(node.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", primary: true, hidden: false, createdAt: "2026-01-01T00:00:00.000Z" }));
    await writeFile(path.join(node.root, "beta", ".bot", "bot.json"), JSON.stringify({ name: "Beta", label: "Original Beta", primary: false, hidden: false, createdAt: "2026-01-02T00:00:00.000Z" }));
    await writeFile(path.join(node.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
    for (const f of [path.join(node.root, "alpha", ".bot", "bot.json"), path.join(node.root, "beta", ".bot", "bot.json"), path.join(node.appDir, "main-bot.json")]) {
      await utimes(f, tOld, tOld);
    }
  }
  const a30Bots = createMainBotRegistry({ botsRoot: a30.root, onBotChanged: async () => {} });
  const b30Bots = createMainBotRegistry({ botsRoot: b30.root, onBotChanged: async () => {} });
  let a30SyncRef!: ReturnType<typeof createNodeSync>;
  let b30SyncRef!: ReturnType<typeof createNodeSync>;
  a30SyncRef = createNodeSync({
    botsRoot: a30.root, appDir: a30.appDir, vaultFile: a30.vaultFile, vaultKeyFile: a30.vaultKeyFile, sessionSecretFile: a30.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? a30Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(b30SyncRef)(url, init),
  });
  b30SyncRef = createNodeSync({
    botsRoot: b30.root, appDir: b30.appDir, vaultFile: b30.vaultFile, vaultKeyFile: b30.vaultKeyFile, sessionSecretFile: b30.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? b30Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(a30SyncRef)(url, init),
  });
  const { code: c30 } = await a30SyncRef.createJoinCode();
  await b30SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c30, self: { id: "env-b30", label: "B30", url: "https://100.64.0.48" } });
  // Node A hides `beta` and edits its label at T1; Node B selects already-visible `beta` at T2 > T1 (leaving B's beta mtime old!).
  await a30Bots.save("beta", { hidden: true, label: "Renamed On A" });
  const t1 = new Date(tOld.getTime() + 10_000);
  const t2 = new Date(tOld.getTime() + 20_000);
  await utimes(path.join(a30.root, "beta", ".bot", "bot.json"), t1, t1);
  await b30Bots.select("beta");
  await utimes(path.join(b30.appDir, "main-bot.json"), t2, t2);
  // Sync in both directions — must converge without deadlock AND preserve "Renamed On A"!
  await b30SyncRef.syncAll();
  await a30SyncRef.syncAll();
  await b30SyncRef.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(a30.appDir, "main-bot.json"), "utf8")), { slug: "beta" }, "A converges to beta as Main Bot");
  assert.deepEqual(JSON.parse(await readFile(path.join(b30.appDir, "main-bot.json"), "utf8")), { slug: "beta" }, "B stays on beta as Main Bot");
  assert.equal((await a30Bots.get("beta"))?.hidden, false, "A unhides selected beta");
  assert.equal((await b30Bots.get("beta"))?.hidden, false, "B keeps selected beta visible");
  assert.equal((await a30Bots.get("beta"))?.label, "Renamed On A", "A preserves its newer beta label");
  assert.equal((await b30Bots.get("beta"))?.label, "Renamed On A", "B receives A's newer beta label");
  const settleA = await a30SyncRef.syncAll();
  const settleB = await b30SyncRef.syncAll();
  assert.equal(settleA[0].pulled + settleA[0].pushed, 0, "A settled with zero transfers");
  assert.equal(settleB[0].pulled + settleB[0].pushed, 0, "B settled with zero transfers");

  // 31. Concurrent local switch to `gamma` + hide of `beta` landing between writing incoming `main-bot.json` (`beta`)
  //     and `unhideSelectedMainBot("beta")` must NOT undo the newer local hide of `beta`.
  const r31 = await makeNode("node-r23-unhiderace-");
  t.after(() => rm(r31.root, { recursive: true, force: true, maxRetries: 5 }));
  for (const [slug, hidden] of [["alpha", false], ["beta", true], ["gamma", false]] as const) {
    await mkdir(path.join(r31.root, slug, ".bot"), { recursive: true });
    await writeFile(path.join(r31.root, slug, ".bot", "bot.json"), JSON.stringify({ name: slug, primary: slug === "alpha", hidden, createdAt: "2026-01-01T00:00:00.000Z" }));
    await utimes(path.join(r31.root, slug, ".bot", "bot.json"), tOld, tOld);
  }
  await writeFile(path.join(r31.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
  await utimes(path.join(r31.appDir, "main-bot.json"), tOld, tOld);
  const r31Bots = createMainBotRegistry({ botsRoot: r31.root, onBotChanged: async () => {} });
  let switchedToGammaMidUnhide = false;
  const r31Sync = createNodeSync({
    botsRoot: r31.root, appDir: r31.appDir, vaultFile: r31.vaultFile, vaultKeyFile: r31.vaultKeyFile, sessionSecretFile: r31.sessionSecretFile,
    applyFile: async (rel, write) => {
      if (rel === "beta/.bot/bot.json" && !switchedToGammaMidUnhide) {
        switchedToGammaMidUnhide = true;
        // Local user switches Main Bot to `gamma` and hides `beta` before `unhideSelectedMainBot` enters the lock!
        await r31Bots.select("gamma");
        await r31Bots.save("beta", { hidden: true });
      }
      return (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r31Bots.applyExternal(write) : write();
    },
  });
  await r31Sync.applyIncomingFile(".botapp/main-bot.json", Buffer.from(JSON.stringify({ slug: "beta" })), tNew.getTime(), 1);
  assert.equal(switchedToGammaMidUnhide, true);
  assert.deepEqual(JSON.parse(await readFile(path.join(r31.appDir, "main-bot.json"), "utf8")), { slug: "gamma" });
  assert.equal((await r31Bots.get("beta"))?.hidden, true, "stale unhide must not undo concurrent switch-to-gamma + hide-beta");

  // 32. Joining node running `list()` (like provisioner tick) after the Bot Creator's `bot.json` arrives and
  //     before `.botapp/main-bot.json` lands must NOT persist `creator: false` with a fresh mtime or erase
  //     the source's Bot Creator assignment on the next sync!
  const p32 = await makeNode("node-r24-creator-p-");
  const j32 = await makeNode("node-r24-creator-j-");
  t.after(() => Promise.all([
    rm(p32.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j32.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const p32Bots = createMainBotRegistry({ botsRoot: p32.root, onBotChanged: async () => {} });
  const j32Bots = createMainBotRegistry({ botsRoot: j32.root, onBotChanged: async () => {} });
  await p32Bots.save("zeta", { name: "Zeta", createdAt: "2026-01-01T00:00:00.000Z" }, { create: true });
  await p32Bots.save("builder", { name: "Builder", creator: true, createdAt: "2026-01-02T00:00:00.000Z" }, { create: true });
  for (const f of [path.join(p32.root, "zeta", ".bot", "bot.json"), path.join(p32.root, "builder", ".bot", "bot.json"), path.join(p32.appDir, "main-bot.json")]) {
    await utimes(f, tOld, tOld);
  }
  await j32Bots.list(); // fresh empty joiner with `{"slug": null}`
  const p32Sync = createNodeSync({
    botsRoot: p32.root, appDir: p32.appDir, vaultFile: p32.vaultFile, vaultKeyFile: p32.vaultKeyFile, sessionSecretFile: p32.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p32Bots.applyExternal(write) : write(),
  });
  let ranListAfterCreatorArrived = false;
  const j32Sync = createNodeSync({
    botsRoot: j32.root, appDir: j32.appDir, vaultFile: j32.vaultFile, vaultKeyFile: j32.vaultKeyFile, sessionSecretFile: j32.sessionSecretFile,
    applyFile: async (rel, write) => {
      const applied = (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? await j32Bots.applyExternal(write) : await write();
      // Provisioner tick calls `list()` right after `builder` (Creator) lands and before `main-bot.json` (`zeta`) lands!
      if (applied && rel === "builder/.bot/bot.json") {
        ranListAfterCreatorArrived = true;
        await j32Bots.list();
      }
      return applied;
    },
    fetcher: clusterBridgeTo(p32Sync),
  });
  const { code: c32 } = await p32Sync.createJoinCode();
  await j32Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c32, self: { id: "env-j32", label: "J32", url: "https://100.64.0.49" } });
  await j32Sync.syncAll();
  assert.equal(ranListAfterCreatorArrived, true);
  assert.deepEqual(JSON.parse(await readFile(path.join(j32.appDir, "main-bot.json"), "utf8")), { slug: "zeta" });
  assert.equal((await p32Bots.get("builder"))?.creator, true, "source retains Bot Creator role after joiner sync");
  assert.equal((await j32Bots.get("builder"))?.creator, true, "joiner retains Bot Creator role once zeta selection lands");

  // 33. (a) Unrelated `save()` (like provisioner clearing `instructionsSeed`) during provisional bootstrap must NOT
  //     persist in-memory `creator: false` to disk; (b) switching Main Bot `alpha -> beta` and making `alpha` Creator
  //     orders `main-bot.json` before `alpha` (pull & push) so mid-sync `list()` never erases `alpha.creator = true`!
  const p33 = await makeNode("node-r25-creator2-p-");
  const j33 = await makeNode("node-r25-creator2-j-");
  t.after(() => Promise.all([
    rm(p33.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j33.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const p33Bots = createMainBotRegistry({ botsRoot: p33.root, onBotChanged: async () => {} });
  const j33Bots = createMainBotRegistry({ botsRoot: j33.root, onBotChanged: async () => {} });
  await p33Bots.save("zeta", { name: "Zeta", createdAt: "2026-01-01T00:00:00.000Z" }, { create: true });
  await p33Bots.save("builder", { name: "Builder", creator: true, instructionsSeed: "Seed me", createdAt: "2026-01-02T00:00:00.000Z" }, { create: true });
  for (const f of [path.join(p33.root, "zeta", ".bot", "bot.json"), path.join(p33.root, "builder", ".bot", "bot.json"), path.join(p33.appDir, "main-bot.json")]) {
    await utimes(f, tOld, tOld);
  }
  await j33Bots.list();
  const p33Sync = createNodeSync({
    botsRoot: p33.root, appDir: p33.appDir, vaultFile: p33.vaultFile, vaultKeyFile: p33.vaultKeyFile, sessionSecretFile: p33.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p33Bots.applyExternal(write) : write(),
  });
  let clearedSeedBeforeMain = false;
  const j33Sync = createNodeSync({
    botsRoot: j33.root, appDir: j33.appDir, vaultFile: j33.vaultFile, vaultKeyFile: j33.vaultKeyFile, sessionSecretFile: j33.sessionSecretFile,
    applyFile: async (rel, write) => {
      const applied = (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? await j33Bots.applyExternal(write) : await write();
      if (applied && rel === "builder/.bot/bot.json" && !clearedSeedBeforeMain) {
        clearedSeedBeforeMain = true;
        // Provisioner clears `instructionsSeed` while `builder` is provisionally Main Bot before `main-bot.json` lands!
        await j33Bots.save("builder", { instructionsSeed: null });
      }
      return applied;
    },
    fetcher: clusterBridgeTo(p33Sync),
  });
  const { code: c33 } = await p33Sync.createJoinCode();
  await j33Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: c33, self: { id: "env-j33", label: "J33", url: "https://100.64.0.50" } });
  await j33Sync.syncAll();
  assert.equal(clearedSeedBeforeMain, true);
  assert.equal((await p33Bots.get("builder"))?.creator, true, "seed clear during bootstrap must not erase source Creator role");
  assert.equal((await j33Bots.get("builder"))?.creator, true, "joiner retains Creator role after seed clear");
  // Part (b): switch Main Bot `zeta -> builder` and make `zeta` the new Bot Creator; sync with `list()` between files.
  await p33Bots.select("builder");
  await p33Bots.save("zeta", { creator: true });
  await j33Sync.syncAll();
  await j33Bots.list();
  await j33Sync.syncAll();
  assert.deepEqual(JSON.parse(await readFile(path.join(j33.appDir, "main-bot.json"), "utf8")), { slug: "builder" });
  assert.equal((await p33Bots.get("zeta"))?.creator, true, "source retains zeta as new Bot Creator");
  assert.equal((await j33Bots.get("zeta"))?.creator, true, "joiner adopts zeta as new Bot Creator without clearing it");

  // 34. Bot Creator on a peer with an adopted Main Bot must NOT block failover/move replication (`placementEpoch: 2`)
  //     onto a peer where that same Bot (`beta`) is the local Main Bot!
  const a34 = await makeNode("node-r26-failover-creator-a-");
  const b34 = await makeNode("node-r26-failover-creator-b-");
  const repo34 = await mkdtemp(path.join(tmpdir(), "node-r26-adopted-repo-"));
  t.after(() => Promise.all([
    rm(a34.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(b34.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(repo34, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(repo34, ".bot"), { recursive: true });
  await writeFile(path.join(repo34, ".bot", "bot.json"), JSON.stringify({ name: "My Repo", primary: true, createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(b34.appDir, "adopted.json"), JSON.stringify({
    version: 1,
    bots: [{ slug: "my-repo", path: repo34, environmentId: "local", projectId: "p-adopted-34", adoptedAt: "2026-01-01T00:00:00.000Z", git: null, files: [], createdDirs: [], codexTrust: false }],
  }));
  await mkdir(path.join(a34.root, "beta", ".bot"), { recursive: true });
  await mkdir(path.join(b34.root, "beta", ".bot"), { recursive: true });
  await writeFile(path.join(a34.root, "beta", ".bot", "bot.json"), JSON.stringify({
    name: "Beta", primary: true, creator: false, activeEnvironmentId: "env-a", projectId: "p-a", mainThreadId: "t-a", placementEpoch: 1, createdAt: "2026-01-02T00:00:00.000Z",
  }));
  await writeFile(path.join(a34.appDir, "main-bot.json"), JSON.stringify({ slug: "beta" }));
  await writeFile(path.join(b34.root, "beta", ".bot", "bot.json"), JSON.stringify({
    name: "Beta", primary: false, creator: true, activeEnvironmentId: "env-b", projectId: "p-b", mainThreadId: "t-b", placementEpoch: 2, createdAt: "2026-01-02T00:00:00.000Z",
  }));
  await writeFile(path.join(b34.appDir, "main-bot.json"), JSON.stringify({ slug: "my-repo" }));
  await utimes(path.join(a34.root, "beta", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(a34.appDir, "main-bot.json"), tOld, tOld);
  await utimes(path.join(b34.root, "beta", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(b34.appDir, "main-bot.json"), tNew, tNew);
  const a34Bots = createMainBotRegistry({ botsRoot: a34.root, onBotChanged: async () => {} });
  const b34Bots = createMainBotRegistry({ botsRoot: b34.root, onBotChanged: async () => {} });
  let a34SyncRef!: ReturnType<typeof createNodeSync>;
  let b34SyncRef!: ReturnType<typeof createNodeSync>;
  a34SyncRef = createNodeSync({
    botsRoot: a34.root, appDir: a34.appDir, vaultFile: a34.vaultFile, vaultKeyFile: a34.vaultKeyFile, sessionSecretFile: a34.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? a34Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(b34SyncRef)(url, init),
  });
  b34SyncRef = createNodeSync({
    botsRoot: b34.root, appDir: b34.appDir, vaultFile: b34.vaultFile, vaultKeyFile: b34.vaultKeyFile, sessionSecretFile: b34.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? b34Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(a34SyncRef)(url, init),
  });
  const { code: c34 } = await a34SyncRef.createJoinCode();
  await b34SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c34, self: { id: "env-b34", label: "B34", url: "https://100.64.0.51" } });
  await a34SyncRef.syncAll();
  const a34Beta = await a34Bots.get("beta");
  const b34Beta = await b34Bots.get("beta");
  assert.equal(a34Beta?.placementEpoch, 2, "A adopts epoch 2 failover despite B's creator: true");
  assert.equal(a34Beta?.activeEnvironmentId, "env-b");
  assert.equal(a34Beta?.mainThreadId, "t-b");
  assert.equal(a34Beta?.primary, true);
  assert.equal(a34Beta?.creator, false);
  assert.equal(b34Beta?.placementEpoch, 2);
  assert.equal(b34Beta?.creator, true, "B keeps beta as Bot Creator alongside its adopted Main Bot");
  assert.equal((await b34Bots.get("my-repo"))?.primary, true);
  // Subsequent syncs settle cleanly without ping-ponging `beta/.bot/bot.json`.
  const r34a = await a34SyncRef.syncAll();
  const r34b = await b34SyncRef.syncAll();
  assert.equal(r34a[0].pulled + r34a[0].pushed, 0, "A settles with zero transfers after failover");
  assert.equal(r34b[0].pulled, 0, "B settles with zero pulls after failover");

  // Same-epoch thread binding update on B (`creator: true`) ALSO replicates cleanly to A,
  // and a subsequent label edit on A replicates to B WITHOUT rolling back B's thread binding or clearing B's Creator!
  const t34Thread = new Date(tNew.getTime() + 10_000);
  await b34Bots.save("beta", { mainThreadId: "t-b-2" });
  await utimes(path.join(b34.root, "beta", ".bot", "bot.json"), t34Thread, t34Thread);
  await b34SyncRef.syncAll();
  assert.equal((await a34Bots.get("beta"))?.mainThreadId, "t-b-2", "A adopts same-epoch thread binding update despite B's creator: true");
  assert.equal((await a34Bots.get("beta"))?.creator, false);

  const t34Label = new Date(tNew.getTime() + 20_000);
  await a34Bots.save("beta", { label: "Edited On A" });
  await utimes(path.join(a34.root, "beta", ".bot", "bot.json"), t34Label, t34Label);
  await a34SyncRef.syncAll();
  const b34BetaFinal = await b34Bots.get("beta");
  assert.equal(b34BetaFinal?.label, "Edited On A", "B receives A's label edit");
  assert.equal(b34BetaFinal?.mainThreadId, "t-b-2", "A's label edit does not roll back B's thread binding");
  assert.equal(b34BetaFinal?.creator, true, "A's label edit on its Main Bot does not clear B's Bot Creator role");
  const r34a2 = await a34SyncRef.syncAll();
  const r34b2 = await b34SyncRef.syncAll();
  assert.equal(r34a2[0].pulled + r34a2[0].pushed, 0, "A settles with zero transfers after label edit");
  assert.equal(r34b2[0].pulled, 0, "B settles with zero pulls after label edit");

  // Helper simulating real v0.1.62 raw-overwrite sync (no capabilities header, raw manifest/GET/PUT, full pull+push loop).
  function createLegacy0162Peer(initialFiles: Record<string, { bytes: Buffer; mtimeMs: number; epoch?: number }>) {
    const files: Record<string, { bytes: Buffer; mtimeMs: number; epoch?: number }> = { ...initialFiles };
    const shaOf = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const epochOf = (rel: string, b: Buffer): number | undefined => {
      if (!rel.endsWith("/.bot/bot.json")) return undefined;
      try {
        const parsed = JSON.parse(b.toString("utf8"));
        return typeof parsed?.placementEpoch === "number" ? parsed.placementEpoch : undefined;
      } catch { return undefined; }
    };
    const legacyIncomingWins = (
      local: { sha256: string; mtimeMs: number; epoch?: number } | undefined,
      incoming: { sha256: string; mtimeMs: number; epoch?: number },
    ) => {
      if (!local) return true;
      if (local.sha256 === incoming.sha256) return false;
      const le = local.epoch ?? 0;
      const ie = incoming.epoch ?? 0;
      if (ie !== le) return ie > le;
      return incoming.mtimeMs > local.mtimeMs;
    };
    const fetcher = async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      if (u.pathname === "/api/cluster/redeem") {
        return Response.json({ clusterId: "c-legacy", clusterToken: "tok-legacy", peerId: "env-legacy", peerLabel: "Legacy 0.1.62" });
      }
      if (u.pathname === "/api/cluster/manifest") {
        return Response.json({
          files: Object.entries(files).map(([p, f]) => {
            const ep = f.epoch ?? epochOf(p, f.bytes);
            return { path: p, sha256: shaOf(f.bytes), size: f.bytes.length, mtimeMs: Math.floor(f.mtimeMs), ...(ep !== undefined ? { epoch: ep } : {}) };
          }),
        });
      }
      if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET")) {
        const f = files[u.searchParams.get("path") ?? ""];
        return f ? new Response(new Uint8Array(f.bytes)) : new Response("not found", { status: 404 });
      }
      if (u.pathname === "/api/cluster/file" && init.method === "PUT") {
        const body = JSON.parse(String(init.body));
        if (body.path === ".botapp/main-bot.json") return Response.json({ error: "Forbidden sync path" }, { status: 403 });
        const incoming = Buffer.from(body.contentBase64, "base64");
        const incomingSha = shaOf(incoming);
        const existing = files[body.path];
        // Real v0.1.62 floors stat().mtimeMs in hashFile() and writes utimes(new Date(mtimeMs)) (floored ms).
        const localMeta = existing ? { sha256: shaOf(existing.bytes), mtimeMs: Math.floor(existing.mtimeMs), epoch: existing.epoch ?? epochOf(body.path, existing.bytes) } : undefined;
        const incomingEpoch = typeof body.epoch === "number" ? body.epoch : epochOf(body.path, incoming);
        if (!legacyIncomingWins(localMeta, { sha256: incomingSha, mtimeMs: body.mtimeMs, epoch: incomingEpoch })) {
          return Response.json({ applied: false });
        }
        files[body.path] = { bytes: incoming, mtimeMs: Math.floor(body.mtimeMs), epoch: incomingEpoch };
        return Response.json({ applied: true });
      }
      return new Response("not found", { status: 404 });
    };
    const syncAgainstPatched = async (patched: ReturnType<typeof createNodeSync>) => {
      const legacyCaps = parseSyncCapabilitiesHeader(undefined);
      const remoteList = await patched.manifest({ clientCapabilities: legacyCaps });
      const remoteMap = new Map(remoteList.map((e) => [e.path, e]));
      let pulled = 0;
      let pushed = 0;
      for (const remote of remoteList) {
        if (remote.path === ".botapp/main-bot.json") continue;
        const existing = files[remote.path];
        const localMeta = existing ? { sha256: shaOf(existing.bytes), mtimeMs: existing.mtimeMs, epoch: existing.epoch ?? epochOf(remote.path, existing.bytes) } : undefined;
        if (!legacyIncomingWins(localMeta, remote)) continue;
        const f = await patched.readSyncFile(remote.path, { clientCapabilities: legacyCaps });
        if (!f || f.sha256 !== remote.sha256) continue;
        files[remote.path] = { bytes: f.bytes, mtimeMs: remote.mtimeMs, epoch: remote.epoch };
        pulled++;
      }
      for (const [p, f] of Object.entries(files)) {
        const localEntry = { sha256: shaOf(f.bytes), mtimeMs: f.mtimeMs, epoch: f.epoch ?? epochOf(p, f.bytes) };
        const remote = remoteMap.get(p);
        if (remote && !legacyIncomingWins(remote, localEntry)) continue;
        const applied = await patched.applyIncomingFile(p, f.bytes, f.mtimeMs, localEntry.epoch).catch(() => false);
        if (applied) pushed++;
      }
      return { pulled, pushed };
    };
    return { files, fetcher, syncAgainstPatched };
  }

  // 35. Placed v0.1.62 bot with in-flight `provisioningMain`/`provisioningBrief` at epoch 4: patched peer edits
  //     label at the same epoch 4; neither legacy pull nor patched push may erase legacy's launch reservation.
  const p35 = await makeNode("node-r28-placed-p-");
  t.after(() => rm(p35.root, { recursive: true, force: true, maxRetries: 5 }));
  const t35Base = tNew.getTime();
  const reservation35 = { projectId: "proj-legacy-4", threadId: "thread-res-4", commandId: "cmd-res-4", at: t35Base };
  const briefRes35 = { projectId: "proj-legacy-4", threadId: "thread-brief-4", commandId: "cmd-brief-4", at: t35Base };
  const legacy35 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Old Placed", primary: true,
        activeEnvironmentId: "env-legacy", projectId: "proj-legacy-4", mainThreadId: null,
        placementEpoch: 4, placements: { "env-legacy": { projectId: "proj-legacy-4" } },
        provisioningMain: reservation35, provisioningBrief: briefRes35,
        createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n"),
      mtimeMs: t35Base,
      epoch: 4,
    },
  });
  const p35Bots = createMainBotRegistry({ botsRoot: p35.root, onBotChanged: async () => {} });
  const p35Sync = createNodeSync({
    botsRoot: p35.root, appDir: p35.appDir, vaultFile: p35.vaultFile, vaultKeyFile: p35.vaultKeyFile, sessionSecretFile: p35.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p35Bots.applyExternal(write) : write(),
    fetcher: legacy35.fetcher,
  });
  await p35Sync.joinPeer({ peerUrl: "https://100.64.0.10", code: "TB-111111-222222-333333", self: { id: "env-p35", label: "P35", url: "https://100.64.0.55" } });
  assert.equal((await p35Bots.get("threebot"))?.placementEpoch, 4);
  // Patched peer edits label at the SAME epoch 4 (newer mtime).
  const t35Edit = new Date(t35Base + 5_000);
  await p35Bots.save("threebot", { label: "Renamed Placed" });
  await utimes(path.join(p35.root, "threebot", ".bot", "bot.json"), t35Edit, t35Edit);
  // Legacy pulls FIRST: must NOT pull stripped bot.json and erase its provisioningMain!
  await legacy35.syncAgainstPatched(p35Sync);
  const legacy35AfterPull = JSON.parse(legacy35.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.deepEqual(legacy35AfterPull.provisioningMain, reservation35, "legacy pull does not erase in-flight provisioningMain");
  assert.deepEqual(legacy35AfterPull.provisioningBrief, briefRes35, "legacy pull does not erase in-flight provisioningBrief");
  // Patched defers pushing while legacy holds active provisioningMain/provisioningBrief reservations!
  await p35Sync.syncAll();
  const legacy35WhileReserved = JSON.parse(legacy35.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.deepEqual(legacy35WhileReserved.provisioningMain, reservation35, "patched push defers while legacy holds provisioningMain");
  assert.deepEqual(legacy35WhileReserved.provisioningBrief, briefRes35, "patched push defers while legacy holds provisioningBrief");
  assert.equal(legacy35WhileReserved.placementEpoch, 4);
  // Once legacy finishes launch (sets mainThreadId, clears reservations, bumps mtime), next sync converges BOTH!
  const t35Done = t35Edit.getTime() + 5_000;
  legacy35.files["threebot/.bot/bot.json"] = {
    bytes: Buffer.from(JSON.stringify({
      ...legacy35WhileReserved,
      mainThreadId: "thread-res-4",
      provisioningMain: null,
      provisioningBrief: null,
      placements: { "env-legacy": { projectId: "proj-legacy-4", mainThreadId: "thread-res-4" } },
      updatedAt: new Date(t35Done).toISOString(),
    }, null, 2) + "\n"),
    mtimeMs: t35Done,
    epoch: 4,
  };
  await p35Sync.syncAll();
  const legacy35Final = JSON.parse(legacy35.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  const p35Final = await p35Bots.get("threebot");
  assert.equal(legacy35Final.label, "Renamed Placed", "legacy receives patched label edit once provisioning completes");
  assert.equal(legacy35Final.mainThreadId, "thread-res-4");
  assert.equal(p35Final?.label, "Renamed Placed");
  assert.equal(p35Final?.mainThreadId, "thread-res-4");
  const r35Settle = await p35Sync.syncAll();
  assert.equal(r35Settle[0].pulled + r35Settle[0].pushed, 0, "placed mixed-version sync settles with zero transfers");

  // 36. Fresh v0.1.62 joiner with a newer blank starter `threebot` joining a patched primary with an established,
  //     customized `threebot`: syncing from both sides propagates the primary's profile and standing instructions
  //     to v0.1.62 while keeping v0.1.62's own local bindings and managed AGENTS.md block intact.
  const p36 = await makeNode("node-r28-starter-p-");
  t.after(() => rm(p36.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p36.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p36.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Custom Primary", color: "coral", primary: true,
    projectId: "proj-p36", mainThreadId: "thread-p36", createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await writeFile(path.join(p36.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
  const p36Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(p36.root, "threebot"), projectId: "proj-p36", mainThreadId: "thread-p36" },
    settings: {},
    botsRoot: p36.root,
  });
  await writeFile(path.join(p36.root, "threebot", "AGENTS.md"), composeAgentsMd("Primary standing instructions.", p36Managed));
  await utimes(path.join(p36.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p36.root, "threebot", "AGENTS.md"), tOld, tOld);
  await utimes(path.join(p36.appDir, "main-bot.json"), tOld, tOld);

  const legacy36Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: "/home/legacy36/bots/threebot", projectId: "proj-l36", mainThreadId: "thread-l36" },
    settings: {},
    botsRoot: "/home/legacy36/bots",
  });
  const legacy36 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "", shape: "sphere", color: "teal", primary: true,
        projectId: "proj-l36", mainThreadId: "thread-l36", createdAt: "2026-06-01T00:00:00.000Z",
      }, null, 2) + "\n"),
      mtimeMs: tNew.getTime(),
    },
    "threebot/AGENTS.md": {
      bytes: Buffer.from(composeAgentsMd("", legacy36Managed), "utf8"),
      mtimeMs: tNew.getTime(),
    },
  });
  const p36Bots = createMainBotRegistry({ botsRoot: p36.root, onBotChanged: async () => {} });
  const p36Sync = createNodeSync({
    botsRoot: p36.root, appDir: p36.appDir, vaultFile: p36.vaultFile, vaultKeyFile: p36.vaultKeyFile, sessionSecretFile: p36.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p36Bots.applyExternal(write) : write(),
    fetcher: legacy36.fetcher,
  });
  // Legacy joiner redeems on primary and syncs first, then primary syncs with legacy joiner.
  const { code: c36 } = await p36Sync.createJoinCode();
  await p36Sync.redeemJoinCode({ code: c36, id: "env-legacy36", label: "Legacy 36", url: "https://100.64.0.56" });
  await legacy36.syncAgainstPatched(p36Sync);
  assert.equal((await p36Bots.get("threebot"))?.label, "Custom Primary", "legacy starter never overwrites primary");
  assert.equal(ownerText(await readFile(path.join(p36.root, "threebot", "AGENTS.md"), "utf8")), "Primary standing instructions.");
  await p36Sync.syncAll();
  const legacy36Bot = JSON.parse(legacy36.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(legacy36Bot.label, "Custom Primary", "legacy starter receives primary profile");
  assert.equal(legacy36Bot.color, "coral");
  assert.equal(legacy36Bot.projectId, "proj-l36", "legacy keeps its local projectId");
  assert.equal(legacy36Bot.mainThreadId, "thread-l36", "legacy keeps its local mainThreadId");
  const legacy36Agents = legacy36.files["threebot/AGENTS.md"].bytes.toString("utf8");
  assert.equal(ownerText(legacy36Agents), "Primary standing instructions.", "legacy receives primary standing instructions");
  assert.match(legacy36Agents, /thread-l36/, "legacy keeps its local managed AGENTS.md block");
  const r36Settle = await p36Sync.syncAll();
  assert.equal(r36Settle[0].pulled + r36Settle[0].pushed, 0, "converged legacy starter settles with zero transfers");

  // 37. Unplaced bot provisioned on both patched and v0.1.62 peers: patched edits label + AGENTS.md, sync runs
  //     from both sides, then legacy recreates its main thread and syncs again — edits survive on BOTH nodes.
  const p37 = await makeNode("node-r28-edits-p-");
  t.after(() => rm(p37.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p37.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p37.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Original Label", primary: true,
    projectId: "proj-p37", mainThreadId: "thread-p37", createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await writeFile(path.join(p37.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
  const p37Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(p37.root, "threebot"), projectId: "proj-p37", mainThreadId: "thread-p37" },
    settings: {},
    botsRoot: p37.root,
  });
  await writeFile(path.join(p37.root, "threebot", "AGENTS.md"), composeAgentsMd("Original instructions.", p37Managed));
  await utimes(path.join(p37.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p37.root, "threebot", "AGENTS.md"), tOld, tOld);

  const legacy37Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: "/home/legacy37/bots/threebot", projectId: "proj-l37", mainThreadId: "thread-l37" },
    settings: {},
    botsRoot: "/home/legacy37/bots",
  });
  const legacy37 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Original Label", primary: true,
        projectId: "proj-l37", mainThreadId: "thread-l37", createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n"),
      mtimeMs: tOld.getTime(),
    },
    "threebot/AGENTS.md": {
      bytes: Buffer.from(composeAgentsMd("Original instructions.", legacy37Managed), "utf8"),
      mtimeMs: tOld.getTime(),
    },
  });
  const p37Bots = createMainBotRegistry({ botsRoot: p37.root, onBotChanged: async () => {} });
  const p37Sync = createNodeSync({
    botsRoot: p37.root, appDir: p37.appDir, vaultFile: p37.vaultFile, vaultKeyFile: p37.vaultKeyFile, sessionSecretFile: p37.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p37Bots.applyExternal(write) : write(),
    fetcher: legacy37.fetcher,
  });
  const { code: c37 } = await p37Sync.createJoinCode();
  await p37Sync.redeemJoinCode({ code: c37, id: "env-legacy37", label: "Legacy 37", url: "https://100.64.0.57" });

  // Patched edits both label and standing instructions, then sync runs from both sides.
  await p37Bots.save("threebot", { label: "Patched Label v2" });
  await writeFile(path.join(p37.root, "threebot", "AGENTS.md"), composeAgentsMd("Patched instructions v2.", p37Managed));
  await utimes(path.join(p37.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(p37.root, "threebot", "AGENTS.md"), tNew, tNew);
  await legacy37.syncAgainstPatched(p37Sync);
  await p37Sync.syncAll();

  const legacy37Mid = JSON.parse(legacy37.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(legacy37Mid.label, "Patched Label v2", "legacy receives patched label edit");
  assert.equal(legacy37Mid.projectId, "proj-l37", "legacy keeps local projectId");
  assert.equal(legacy37Mid.mainThreadId, "thread-l37", "legacy keeps local mainThreadId");
  assert.equal(ownerText(legacy37.files["threebot/AGENTS.md"].bytes.toString("utf8")), "Patched instructions v2.", "legacy receives patched instructions");
  assert.match(legacy37.files["threebot/AGENTS.md"].bytes.toString("utf8"), /thread-l37/, "legacy keeps local managed AGENTS.md block");

  // Legacy recreates its main thread (bumping mtimeMs on its bot.json) and syncs from both sides.
  const t37Recreate = tNew.getTime() + 10_000;
  legacy37.files["threebot/.bot/bot.json"] = {
    bytes: Buffer.from(JSON.stringify({ ...legacy37Mid, mainThreadId: "thread-l37-recreated" }, null, 2) + "\n"),
    mtimeMs: t37Recreate,
  };
  await legacy37.syncAgainstPatched(p37Sync);
  await p37Sync.syncAll();

  const p37Final = await p37Bots.get("threebot");
  const legacy37Final = JSON.parse(legacy37.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(p37Final?.label, "Patched Label v2", "recreating legacy thread never reverts patched label");
  assert.equal(p37Final?.projectId, "proj-p37", "patched keeps its own local projectId");
  assert.equal(p37Final?.mainThreadId, "thread-p37", "patched keeps its own local mainThreadId");
  assert.equal(legacy37Final.label, "Patched Label v2");
  assert.equal(legacy37Final.mainThreadId, "thread-l37-recreated");
  assert.equal(ownerText(await readFile(path.join(p37.root, "threebot", "AGENTS.md"), "utf8")), "Patched instructions v2.");
  assert.equal(ownerText(legacy37.files["threebot/AGENTS.md"].bytes.toString("utf8")), "Patched instructions v2.");

  // 38. Round 29 #1: Rename unplaced bot on patched node, then BEFORE syncing recreate its main thread on v0.1.62
  //     (newer mtimeMs + updatedAt, stale label). Sync from EITHER side preserves the patched rename and v0.1.62's
  //     recreated thread binding, while a later genuine label edit on v0.1.62 still wins.
  const p38 = await makeNode("node-r29-base-p-");
  t.after(() => rm(p38.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p38.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p38.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Old Label", primary: true,
    projectId: "proj-p38", mainThreadId: "thread-p38", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: tOld.toISOString(),
  }, null, 2) + "\n");
  await writeFile(path.join(p38.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
  await utimes(path.join(p38.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  const legacy38 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Old Label", primary: true,
        projectId: "proj-l38", mainThreadId: "thread-l38-1", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: tOld.toISOString(),
      }, null, 2) + "\n"),
      mtimeMs: tOld.getTime(),
    },
  });
  const p38Bots = createMainBotRegistry({ botsRoot: p38.root, onBotChanged: async () => {} });
  const p38Sync = createNodeSync({
    botsRoot: p38.root, appDir: p38.appDir, vaultFile: p38.vaultFile, vaultKeyFile: p38.vaultKeyFile, sessionSecretFile: p38.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p38Bots.applyExternal(write) : write(),
    fetcher: legacy38.fetcher,
  });
  const { code: c38 } = await p38Sync.createJoinCode();
  await p38Sync.redeemJoinCode({ code: c38, id: "env-legacy38", label: "Legacy 38", url: "https://100.64.0.58" });
  // Rename on patched at tOld + 1000, then recreate main thread on v0.1.62 at tOld + 2000 BEFORE syncing!
  const t38Rename = new Date(tOld.getTime() + 1_000);
  const t38Recreate = tOld.getTime() + 2_000;
  await p38Bots.save("threebot", { label: "Renamed On Patched" });
  await utimes(path.join(p38.root, "threebot", ".bot", "bot.json"), t38Rename, t38Rename);
  legacy38.files["threebot/.bot/bot.json"] = {
    bytes: Buffer.from(JSON.stringify({
      name: "Threebot", label: "Old Label", primary: true,
      projectId: "proj-l38", mainThreadId: "thread-l38-2", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: new Date(t38Recreate).toISOString(),
    }, null, 2) + "\n"),
    mtimeMs: t38Recreate,
  };
  // Legacy pushes first -> patched rejects stale rollback; then patched syncs -> legacy gets rename & keeps thread-l38-2!
  await legacy38.syncAgainstPatched(p38Sync);
  assert.equal((await p38Bots.get("threebot"))?.label, "Renamed On Patched", "legacy provisioner push must not roll back patched rename");
  await p38Sync.syncAll();
  assert.equal((await p38Bots.get("threebot"))?.label, "Renamed On Patched");
  const legacy38After = JSON.parse(legacy38.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(legacy38After.label, "Renamed On Patched", "patched rename reaches legacy after base override");
  assert.equal(legacy38After.mainThreadId, "thread-l38-2", "legacy keeps its recreated mainThreadId");
  // A subsequent intentional revert back to "Old Label" on v0.1.62 STILL wins because base updated to "Renamed On Patched"!
  const t38Revert = t38Recreate + 5_000;
  legacy38.files["threebot/.bot/bot.json"] = {
    bytes: Buffer.from(JSON.stringify({ ...legacy38After, label: "Old Label", updatedAt: new Date(t38Revert).toISOString() }, null, 2) + "\n"),
    mtimeMs: t38Revert,
  };
  await p38Sync.syncAll();
  assert.equal((await p38Bots.get("threebot"))?.label, "Old Label", "subsequent intentional edit on legacy still wins");

  // 39. Round 29 #2: Placed bot at epoch 4 hosted on patched (`env-p39`); patched recreates main thread, and before
  //     the new binding reaches v0.1.62, v0.1.62 renames the bot carrying the stale mainThreadId. Sync merges the
  //     rename while preserving the active host's live thread binding and propagates both back to v0.1.62.
  const p39 = await makeNode("node-r29-activehost-p-");
  t.after(() => rm(p39.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p39.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p39.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Before Rename", primary: true,
    activeEnvironmentId: "env-p39", projectId: "proj-p39", mainThreadId: "thread-live-2", placementEpoch: 4,
    placements: { "env-p39": { projectId: "proj-p39", mainThreadId: "thread-live-2" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await writeFile(path.join(p39.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
  await utimes(path.join(p39.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  const legacy39 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Renamed On Legacy", primary: true,
        activeEnvironmentId: "env-p39", projectId: "proj-p39", mainThreadId: "thread-stale-1", placementEpoch: 4,
        placements: { "env-p39": { projectId: "proj-p39", mainThreadId: "thread-stale-1" } },
        createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n"),
      mtimeMs: tNew.getTime(),
      epoch: 4,
    },
  });
  const p39Bots = createMainBotRegistry({ botsRoot: p39.root, onBotChanged: async () => {} });
  const p39Sync = createNodeSync({
    botsRoot: p39.root, appDir: p39.appDir, vaultFile: p39.vaultFile, vaultKeyFile: p39.vaultKeyFile, sessionSecretFile: p39.sessionSecretFile,
    localEnvironmentId: async () => "env-p39",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p39Bots.applyExternal(write) : write(),
    fetcher: legacy39.fetcher,
  });
  const { code: c39 } = await p39Sync.createJoinCode();
  await p39Sync.redeemJoinCode({ code: c39, id: "env-legacy39", label: "Legacy 39", url: "https://100.64.0.59" });
  await legacy39.syncAgainstPatched(p39Sync);
  const p39Mid = await p39Bots.get("threebot");
  assert.equal(p39Mid?.label, "Renamed On Legacy", "active host adopts newer rename");
  assert.equal(p39Mid?.mainThreadId, "thread-live-2", "active host preserves its live mainThreadId at same epoch");
  assert.equal(p39Mid?.placements?.["env-p39"]?.mainThreadId, "thread-live-2");
  await p39Sync.syncAll();
  const legacy39Final = JSON.parse(legacy39.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(legacy39Final.label, "Renamed On Legacy");
  assert.equal(legacy39Final.mainThreadId, "thread-live-2", "merged live thread binding propagates back to legacy");

  // 40. Round 29 #3: Reservation created on v0.1.62 at T+500 between patched's GET (at T) and PUT (from edit at T+1000)
  //     must NOT be erased; patched defers same-epoch pushes while legacy has no mainThreadId / holds provisioningMain,
  //     and once legacy completes launch the next sync converges both rename and new thread.
  const p40 = await makeNode("node-r29-cas-p-");
  t.after(() => rm(p40.root, { recursive: true, force: true, maxRetries: 5 }));
  const t40Base = tOld.getTime();
  const reservation40 = { projectId: "proj-l40", threadId: "t-res-40", commandId: "cmd-res-40", at: t40Base + 500 };
  const legacy40 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Before", primary: true,
        activeEnvironmentId: "env-legacy40", projectId: "proj-l40", mainThreadId: null, placementEpoch: 4,
        placements: { "env-legacy40": { projectId: "proj-l40" } },
        createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n"),
      mtimeMs: t40Base,
      epoch: 4,
    },
  });
  let legacy40PutCount = 0;
  const racyLegacy40Fetcher = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET") && u.searchParams.get("path") === "threebot/.bot/bot.json") {
      const resp = await legacy40.fetcher(url, init);
      // Right after GET returns, legacy provisioner saves `provisioningMain` at T+500!
      const cur = JSON.parse(legacy40.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
      if (!cur.mainThreadId && !cur.provisioningMain) {
        legacy40.files["threebot/.bot/bot.json"] = {
          bytes: Buffer.from(JSON.stringify({ ...cur, provisioningMain: reservation40 }, null, 2) + "\n"),
          mtimeMs: t40Base + 500,
          epoch: 4,
        };
      }
      return resp;
    }
    if (u.pathname === "/api/cluster/file" && init.method === "PUT") legacy40PutCount++;
    return legacy40.fetcher(url, init);
  };
  await mkdir(path.join(p40.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p40.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Before", primary: true,
    activeEnvironmentId: "env-legacy40", projectId: "proj-l40", mainThreadId: null, placementEpoch: 4,
    placements: { "env-legacy40": { projectId: "proj-l40" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await utimes(path.join(p40.root, "threebot", ".bot", "bot.json"), new Date(t40Base), new Date(t40Base));
  const p40Bots = createMainBotRegistry({ botsRoot: p40.root, onBotChanged: async () => {} });
  const p40Sync = createNodeSync({
    botsRoot: p40.root, appDir: p40.appDir, vaultFile: p40.vaultFile, vaultKeyFile: p40.vaultKeyFile, sessionSecretFile: p40.sessionSecretFile,
    localEnvironmentId: async () => "env-p40",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p40Bots.applyExternal(write) : write(),
    fetcher: racyLegacy40Fetcher,
  });
  const { code: c40 } = await p40Sync.createJoinCode();
  await p40Sync.redeemJoinCode({ code: c40, id: "env-legacy40", label: "Legacy 40", url: "https://100.64.0.60" });
  await p40Bots.save("threebot", { label: "Renamed At T+1000" });
  await utimes(path.join(p40.root, "threebot", ".bot", "bot.json"), new Date(t40Base + 1_000), new Date(t40Base + 1_000));
  await p40Sync.syncAll();
  assert.equal(legacy40PutCount, 0, "patched defers PUT while legacy bot has no mainThreadId");
  const legacy40AfterRace = JSON.parse(legacy40.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.deepEqual(legacy40AfterRace.provisioningMain, reservation40, "reservation saved after GET is never erased");
  // Once legacy finishes launching `t-res-40`, next sync merges and delivers the rename!
  legacy40.files["threebot/.bot/bot.json"] = {
    bytes: Buffer.from(JSON.stringify({
      ...legacy40AfterRace, mainThreadId: "t-res-40", provisioningMain: null,
      placements: { "env-legacy40": { projectId: "proj-l40", mainThreadId: "t-res-40" } },
    }, null, 2) + "\n"),
    mtimeMs: t40Base + 2_000,
    epoch: 4,
  };
  await p40Sync.syncAll();
  const legacy40Final = JSON.parse(legacy40.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(legacy40Final.label, "Renamed At T+1000");
  assert.equal(legacy40Final.mainThreadId, "t-res-40");
  assert.equal((await p40Bots.get("threebot"))?.mainThreadId, "t-res-40");

  // 41. Round 29 #4: Legacy peer receives same-epoch edits to already-hidden Bots and Bot Creators even when
  //     patched has a portable Main Bot selected (403 on main-bot.json never suppresses hidden/creator pushes).
  const p41 = await makeNode("node-r29-hidden-p-");
  t.after(() => rm(p41.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p41.root, "alpha", ".bot"), { recursive: true });
  await mkdir(path.join(p41.root, "hidden-bot", ".bot"), { recursive: true });
  await mkdir(path.join(p41.root, "creator-bot", ".bot"), { recursive: true });
  await writeFile(path.join(p41.root, "alpha", ".bot", "bot.json"), JSON.stringify({ name: "Alpha", primary: true, createdAt: "2026-01-01T00:00:00.000Z" }));
  await writeFile(path.join(p41.root, "hidden-bot", ".bot", "bot.json"), JSON.stringify({ name: "Hidden", label: "Renamed Hidden", hidden: true, createdAt: "2026-01-02T00:00:00.000Z" }));
  await writeFile(path.join(p41.root, "creator-bot", ".bot", "bot.json"), JSON.stringify({ name: "Creator", label: "Renamed Creator", creator: true, createdAt: "2026-01-03T00:00:00.000Z" }));
  await writeFile(path.join(p41.appDir, "main-bot.json"), JSON.stringify({ slug: "alpha" }));
  await utimes(path.join(p41.root, "alpha", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p41.root, "hidden-bot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(p41.root, "creator-bot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(p41.appDir, "main-bot.json"), tNew, tNew);
  const legacy41 = createLegacy0162Peer({
    "alpha/.bot/bot.json": { bytes: Buffer.from(JSON.stringify({ name: "Alpha", primary: true, projectId: "p-a", mainThreadId: "t-a", createdAt: "2026-01-01T00:00:00.000Z" })), mtimeMs: tOld.getTime() },
    "hidden-bot/.bot/bot.json": { bytes: Buffer.from(JSON.stringify({ name: "Hidden", label: "Old Hidden", hidden: true, projectId: "p-h", mainThreadId: "t-h", createdAt: "2026-01-02T00:00:00.000Z" })), mtimeMs: tOld.getTime() },
    "creator-bot/.bot/bot.json": { bytes: Buffer.from(JSON.stringify({ name: "Creator", label: "Old Creator", creator: true, projectId: "p-c", mainThreadId: "t-c", createdAt: "2026-01-03T00:00:00.000Z" })), mtimeMs: tOld.getTime() },
  });
  const p41Bots = createMainBotRegistry({ botsRoot: p41.root, onBotChanged: async () => {} });
  const p41Sync = createNodeSync({
    botsRoot: p41.root, appDir: p41.appDir, vaultFile: p41.vaultFile, vaultKeyFile: p41.vaultKeyFile, sessionSecretFile: p41.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p41Bots.applyExternal(write) : write(),
    fetcher: legacy41.fetcher,
  });
  const { code: c41 } = await p41Sync.createJoinCode();
  await p41Sync.redeemJoinCode({ code: c41, id: "env-legacy41", label: "Legacy 41", url: "https://100.64.0.61" });
  await legacy41.syncAgainstPatched(p41Sync);
  await p41Sync.syncAll();
  const l41Hidden = JSON.parse(legacy41.files["hidden-bot/.bot/bot.json"].bytes.toString("utf8"));
  const l41Creator = JSON.parse(legacy41.files["creator-bot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(l41Hidden.label, "Renamed Hidden", "legacy receives hidden bot edit");
  assert.equal(l41Hidden.projectId, "p-h");
  assert.equal(l41Creator.label, "Renamed Creator", "legacy receives creator bot edit");
  assert.equal(l41Creator.projectId, "p-c");

  // 42. Round 29 #5: One failed 503 PUT on AGENTS.md after replacing a legacy starter's bot.json still finishes
  //     replacing the legacy starter's blank AGENTS.md on retry.
  const p42 = await makeNode("node-r29-503agents-p-");
  t.after(() => rm(p42.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p42.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p42.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Primary 42", primary: true, projectId: "proj-p42", mainThreadId: "thread-p42", createdAt: "2026-01-01T00:00:00.000Z",
  }));
  const p42Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(p42.root, "threebot"), projectId: "proj-p42", mainThreadId: "thread-p42" },
    settings: {},
    botsRoot: p42.root,
  });
  await writeFile(path.join(p42.root, "threebot", "AGENTS.md"), composeAgentsMd("Primary 42 instructions.", p42Managed));
  await utimes(path.join(p42.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p42.root, "threebot", "AGENTS.md"), tOld, tOld);
  const legacy42Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: "/home/l42/bots/threebot", projectId: "proj-l42", mainThreadId: "thread-l42" },
    settings: {},
    botsRoot: "/home/l42/bots",
  });
  const legacy42 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "", shape: "sphere", color: "teal", primary: true, projectId: "proj-l42", mainThreadId: "thread-l42", createdAt: "2026-06-01T00:00:00.000Z",
      })),
      mtimeMs: tNew.getTime(),
    },
    "threebot/AGENTS.md": {
      bytes: Buffer.from(composeAgentsMd("", legacy42Managed), "utf8"),
      mtimeMs: tNew.getTime(),
    },
  });
  let failedAgentsPutOnce = false;
  const flaky42Fetcher = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    if (u.pathname === "/api/cluster/file" && init.method === "PUT" && !failedAgentsPutOnce) {
      const body = JSON.parse(String(init.body));
      if (body.path === "threebot/AGENTS.md") {
        failedAgentsPutOnce = true;
        return new Response("unavailable", { status: 503 });
      }
    }
    return legacy42.fetcher(url, init);
  };
  const p42Bots = createMainBotRegistry({ botsRoot: p42.root, onBotChanged: async () => {} });
  const p42Sync = createNodeSync({
    botsRoot: p42.root, appDir: p42.appDir, vaultFile: p42.vaultFile, vaultKeyFile: p42.vaultKeyFile, sessionSecretFile: p42.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p42Bots.applyExternal(write) : write(),
    fetcher: flaky42Fetcher,
  });
  const { code: c42 } = await p42Sync.createJoinCode();
  await p42Sync.redeemJoinCode({ code: c42, id: "env-legacy42", label: "Legacy 42", url: "https://100.64.0.62" });
  // Pass 1 replaces bot.json, then AGENTS.md PUT returns 503.
  await p42Sync.syncAll();
  assert.equal(failedAgentsPutOnce, true);
  assert.equal(JSON.parse(legacy42.files["threebot/.bot/bot.json"].bytes.toString("utf8")).label, "Primary 42");
  assert.equal(ownerText(legacy42.files["threebot/AGENTS.md"].bytes.toString("utf8")), "");
  // Pass 2 (retry) completes replacing the stranded blank starter AGENTS.md!
  await p42Sync.syncAll();
  assert.equal(ownerText(legacy42.files["threebot/AGENTS.md"].bytes.toString("utf8")), "Primary 42 instructions.");
  assert.match(legacy42.files["threebot/AGENTS.md"].bytes.toString("utf8"), /thread-l42/);
  const r42Settle = await p42Sync.syncAll();
  assert.equal(r42Settle[0].pulled + r42Settle[0].pushed, 0, "settles with zero transfers after retry");

  // 43. Round 29 #6: Intentional standing-instruction clear on an established v0.1.62 Bot (leaving its managed block)
  //     syncs cleanly to the patched peer while keeping the patched peer's local managed block intact.
  const p43 = await makeNode("node-r29-clear-p-");
  t.after(() => rm(p43.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p43.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p43.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Established 43", primary: true, projectId: "proj-p43", mainThreadId: "thread-p43", createdAt: "2026-01-01T00:00:00.000Z",
  }));
  const p43Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(p43.root, "threebot"), projectId: "proj-p43", mainThreadId: "thread-p43" },
    settings: {},
    botsRoot: p43.root,
  });
  await writeFile(path.join(p43.root, "threebot", "AGENTS.md"), composeAgentsMd("Existing instructions.", p43Managed));
  await utimes(path.join(p43.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p43.root, "threebot", "AGENTS.md"), tOld, tOld);
  const legacy43Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: "/home/l43/bots/threebot", projectId: "proj-l43", mainThreadId: "thread-l43" },
    settings: {},
    botsRoot: "/home/l43/bots",
  });
  const legacy43 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Established 43", primary: true, projectId: "proj-l43", mainThreadId: "thread-l43", createdAt: "2026-01-01T00:00:00.000Z",
      })),
      mtimeMs: tOld.getTime(),
    },
    "threebot/AGENTS.md": {
      bytes: Buffer.from(composeAgentsMd("", legacy43Managed), "utf8"),
      mtimeMs: tNew.getTime(),
    },
  });
  const p43Bots = createMainBotRegistry({ botsRoot: p43.root, onBotChanged: async () => {} });
  const p43Sync = createNodeSync({
    botsRoot: p43.root, appDir: p43.appDir, vaultFile: p43.vaultFile, vaultKeyFile: p43.vaultKeyFile, sessionSecretFile: p43.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p43Bots.applyExternal(write) : write(),
    fetcher: legacy43.fetcher,
  });
  const { code: c43 } = await p43Sync.createJoinCode();
  await p43Sync.redeemJoinCode({ code: c43, id: "env-legacy43", label: "Legacy 43", url: "https://100.64.0.63" });
  await legacy43.syncAgainstPatched(p43Sync);
  await p43Sync.syncAll();
  const p43AgentsAfter = await readFile(path.join(p43.root, "threebot", "AGENTS.md"), "utf8");
  assert.equal(ownerText(p43AgentsAfter), "", "patched node adopts intentional clear from established v0.1.62 bot");
  assert.match(p43AgentsAfter, /thread-p43/, "patched node preserves its local managed AGENTS.md block");
  const r43Settle = await p43Sync.syncAll();
  assert.equal(r43Settle[0].pulled + r43Settle[0].pushed, 0, "settles with zero transfers after intentional clear");

  // 44. Round 30 #1: Epoch-4 bot hosted on v0.1.62 (`env-legacy44`) recreates its main thread; before that binding
  //     reaches patched, patched renames the bot (with stale thread ID) and syncs. Sender-side merge preserves the
  //     legacy active host's live thread ID AND patched adopts it locally so both converge.
  const p44 = await makeNode("node-r30-legacyhost-p-");
  t.after(() => rm(p44.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p44.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p44.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Renamed On Patched", primary: true,
    activeEnvironmentId: "env-legacy44", projectId: "proj-l44", mainThreadId: "thread-l44-old1", placementEpoch: 4,
    placements: { "env-legacy44": { projectId: "proj-l44", mainThreadId: "thread-l44-old1" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await utimes(path.join(p44.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  const legacy44 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Old Label", primary: true,
        activeEnvironmentId: "env-legacy44", projectId: "proj-l44", mainThreadId: "thread-l44-live2", placementEpoch: 4,
        placements: { "env-legacy44": { projectId: "proj-l44", mainThreadId: "thread-l44-live2" } },
        createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n"),
      mtimeMs: tOld.getTime(),
      epoch: 4,
    },
  });
  const p44Bots = createMainBotRegistry({ botsRoot: p44.root, onBotChanged: async () => {} });
  const p44Sync = createNodeSync({
    botsRoot: p44.root, appDir: p44.appDir, vaultFile: p44.vaultFile, vaultKeyFile: p44.vaultKeyFile, sessionSecretFile: p44.sessionSecretFile,
    localEnvironmentId: async () => "env-p44",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p44Bots.applyExternal(write) : write(),
    fetcher: legacy44.fetcher,
  });
  const { code: c44 } = await p44Sync.createJoinCode();
  await p44Sync.redeemJoinCode({ code: c44, id: "env-legacy44", label: "Legacy 44", url: "https://100.64.0.64" });
  await p44Sync.syncAll();
  const legacy44After = JSON.parse(legacy44.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  const p44After = await p44Bots.get("threebot");
  assert.equal(legacy44After.label, "Renamed On Patched", "legacy host receives rename");
  assert.equal(legacy44After.mainThreadId, "thread-l44-live2", "legacy host keeps its live mainThreadId");
  assert.equal(legacy44After.placements["env-legacy44"].mainThreadId, "thread-l44-live2");
  assert.equal(p44After?.label, "Renamed On Patched");
  assert.equal(p44After?.mainThreadId, "thread-l44-live2", "patched replica adopts legacy host's live mainThreadId");
  const r44Settle = await p44Sync.syncAll();
  assert.equal(r44Settle[0].pulled + r44Settle[0].pushed, 0, "settles with zero transfers");

  // 45. Round 30 #2: Legacy provisioning writes `model: null` / `brief: null` on an unplaced bot whose `model`
  //     was previously absent; semantic base hash normalization still protects the patched rename.
  const p45 = await makeNode("node-r30-modelnull-p-");
  t.after(() => rm(p45.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p45.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p45.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Old 45", primary: true, projectId: "proj-p45", mainThreadId: "thread-p45", createdAt: "2026-01-01T00:00:00.000Z",
  }));
  await utimes(path.join(p45.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  const legacy45 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Old 45", primary: true, projectId: "proj-l45", mainThreadId: null, createdAt: "2026-01-01T00:00:00.000Z",
      })),
      mtimeMs: tOld.getTime(),
    },
  });
  const p45Bots = createMainBotRegistry({ botsRoot: p45.root, onBotChanged: async () => {} });
  const p45Sync = createNodeSync({
    botsRoot: p45.root, appDir: p45.appDir, vaultFile: p45.vaultFile, vaultKeyFile: p45.vaultKeyFile, sessionSecretFile: p45.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p45Bots.applyExternal(write) : write(),
    fetcher: legacy45.fetcher,
  });
  const { code: c45 } = await p45Sync.createJoinCode();
  await p45Sync.redeemJoinCode({ code: c45, id: "env-legacy45", label: "Legacy 45", url: "https://100.64.0.65" });
  await p45Bots.save("threebot", { label: "Renamed 45" });
  const t45Rename = new Date(tOld.getTime() + 1_000);
  await utimes(path.join(p45.root, "threebot", ".bot", "bot.json"), t45Rename, t45Rename);
  // Legacy completes thread launch writing `model: null`, `brief: null`, `pendingBrief: null` at newer mtime.
  const t45Launch = tOld.getTime() + 2_000;
  legacy45.files["threebot/.bot/bot.json"] = {
    bytes: Buffer.from(JSON.stringify({
      name: "Threebot", label: "Old 45", primary: true, projectId: "proj-l45", mainThreadId: "thread-l45-launched",
      model: null, brief: null, pendingBrief: null, shape: "sphere", color: "teal", material: "flat",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: new Date(t45Launch).toISOString(),
    })),
    mtimeMs: t45Launch,
  };
  await legacy45.syncAgainstPatched(p45Sync);
  assert.equal((await p45Bots.get("threebot"))?.label, "Renamed 45", "legacy launch with model:null must not erase patched rename");
  await p45Sync.syncAll();
  const l45Final = JSON.parse(legacy45.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(l45Final.label, "Renamed 45");
  assert.equal(l45Final.mainThreadId, "thread-l45-launched");

  // 46. Round 30 #3 & Round 31 #1: Same-millisecond reservation saved on v0.1.62 after fresh GET (same floored ms
  //     T+0.2 -> T+0.7, where real v0.1.62 floors both to T) is NEVER erased because patched defers same-epoch
  //     pushes while legacy has no mainThreadId / holds provisioningMain, then delivers once launch completes.
  const p46 = await makeNode("node-r30-subms-p-");
  t.after(() => rm(p46.root, { recursive: true, force: true, maxRetries: 5 }));
  const t46Base = tOld.getTime() + 0.2;
  const reservation46 = { projectId: "proj-l46", threadId: "t-res-46", commandId: "cmd-res-46", at: Math.floor(t46Base) };
  const legacy46 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Before 46", primary: true,
        activeEnvironmentId: "env-legacy46", projectId: "proj-l46", mainThreadId: null, placementEpoch: 4,
        placements: { "env-legacy46": { projectId: "proj-l46" } },
        createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n"),
      mtimeMs: t46Base,
      epoch: 4,
    },
  });
  let injectedSubMsRes = false;
  let legacy46PutCount = 0;
  const subMsFetcher46 = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET") && u.searchParams.get("path") === "threebot/.bot/bot.json" && !injectedSubMsRes) {
      const resp = await legacy46.fetcher(url, init);
      injectedSubMsRes = true;
      const cur = JSON.parse(legacy46.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
      // Save provisioningMain 0.5ms later — SAME floored millisecond T!
      legacy46.files["threebot/.bot/bot.json"] = {
        bytes: Buffer.from(JSON.stringify({ ...cur, provisioningMain: reservation46 }, null, 2) + "\n"),
        mtimeMs: tOld.getTime() + 0.7,
        epoch: 4,
      };
      return resp;
    }
    if (u.pathname === "/api/cluster/file" && init.method === "PUT") legacy46PutCount++;
    return legacy46.fetcher(url, init);
  };
  await mkdir(path.join(p46.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p46.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Before 46", primary: true,
    activeEnvironmentId: "env-legacy46", projectId: "proj-l46", mainThreadId: null, placementEpoch: 4,
    placements: { "env-legacy46": { projectId: "proj-l46" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await utimes(path.join(p46.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  const p46Bots = createMainBotRegistry({ botsRoot: p46.root, onBotChanged: async () => {} });
  const p46Sync = createNodeSync({
    botsRoot: p46.root, appDir: p46.appDir, vaultFile: p46.vaultFile, vaultKeyFile: p46.vaultKeyFile, sessionSecretFile: p46.sessionSecretFile,
    localEnvironmentId: async () => "env-p46",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p46Bots.applyExternal(write) : write(),
    fetcher: subMsFetcher46,
  });
  const { code: c46 } = await p46Sync.createJoinCode();
  await p46Sync.redeemJoinCode({ code: c46, id: "env-legacy46", label: "Legacy 46", url: "https://100.64.0.66" });
  await p46Bots.save("threebot", { label: "Renamed 46" });
  await utimes(path.join(p46.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await p46Sync.syncAll();
  assert.equal(injectedSubMsRes, true);
  assert.equal(legacy46PutCount, 0, "no PUT sent while legacy bot is unprovisioned / reserving");
  const l46Mid = JSON.parse(legacy46.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.deepEqual(l46Mid.provisioningMain, reservation46, "same-ms floored reservation survives untouched");
  // Once launch completes, next sync delivers the rename and preserves the new thread!
  legacy46.files["threebot/.bot/bot.json"] = {
    bytes: Buffer.from(JSON.stringify({
      ...l46Mid, mainThreadId: "t-res-46", provisioningMain: null,
      placements: { "env-legacy46": { projectId: "proj-l46", mainThreadId: "t-res-46" } },
    }, null, 2) + "\n"),
    mtimeMs: tNew.getTime() + 1_000,
    epoch: 4,
  };
  await p46Sync.syncAll();
  const l46Final = JSON.parse(legacy46.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(l46Final.label, "Renamed 46");
  assert.equal(l46Final.mainThreadId, "t-res-46");
  assert.equal((await p46Bots.get("threebot"))?.mainThreadId, "t-res-46");

  // 47. Round 30 #4: Established bot starts with empty owner text on both nodes; patched adds instructions, then
  //     v0.1.62 regenerates its managed block (newer mtime, still empty owner text) before the edit reaches it.
  //     3-way AGENTS.md base hash prevents the managed-only rewrite from erasing the new instructions.
  const p47 = await makeNode("node-r30-managedregen-p-");
  t.after(() => rm(p47.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p47.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p47.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Established 47", primary: true, projectId: "proj-p47", mainThreadId: "thread-p47", createdAt: "2026-01-01T00:00:00.000Z",
  }));
  const p47Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(p47.root, "threebot"), projectId: "proj-p47", mainThreadId: "thread-p47" },
    settings: {},
    botsRoot: p47.root,
  });
  await writeFile(path.join(p47.root, "threebot", "AGENTS.md"), composeAgentsMd("", p47Managed));
  await utimes(path.join(p47.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p47.root, "threebot", "AGENTS.md"), tOld, tOld);
  const legacy47ManagedOld = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: "/home/l47/bots/threebot", projectId: "proj-l47", mainThreadId: "thread-l47-1" },
    settings: {},
    botsRoot: "/home/l47/bots",
  });
  const legacy47ManagedNew = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: "/home/l47/bots/threebot", projectId: "proj-l47", mainThreadId: "thread-l47-2" },
    settings: {},
    botsRoot: "/home/l47/bots",
  });
  const legacy47 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Established 47", primary: true, projectId: "proj-l47", mainThreadId: "thread-l47-1", createdAt: "2026-01-01T00:00:00.000Z",
      })),
      mtimeMs: tOld.getTime(),
    },
    "threebot/AGENTS.md": {
      bytes: Buffer.from(composeAgentsMd("", legacy47ManagedOld), "utf8"),
      mtimeMs: tOld.getTime(),
    },
  });
  const p47Bots = createMainBotRegistry({ botsRoot: p47.root, onBotChanged: async () => {} });
  const p47Sync = createNodeSync({
    botsRoot: p47.root, appDir: p47.appDir, vaultFile: p47.vaultFile, vaultKeyFile: p47.vaultKeyFile, sessionSecretFile: p47.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p47Bots.applyExternal(write) : write(),
    fetcher: legacy47.fetcher,
  });
  const { code: c47 } = await p47Sync.createJoinCode();
  await p47Sync.redeemJoinCode({ code: c47, id: "env-legacy47", label: "Legacy 47", url: "https://100.64.0.67" });
  // Patched adds standing instructions at tOld+1000; legacy regenerates managed block (still empty owner text) at tOld+2000!
  await writeFile(path.join(p47.root, "threebot", "AGENTS.md"), composeAgentsMd("Added on patched.", p47Managed));
  await utimes(path.join(p47.root, "threebot", "AGENTS.md"), new Date(tOld.getTime() + 1_000), new Date(tOld.getTime() + 1_000));
  legacy47.files["threebot/AGENTS.md"] = {
    bytes: Buffer.from(composeAgentsMd("", legacy47ManagedNew), "utf8"),
    mtimeMs: tOld.getTime() + 2_000,
  };
  await legacy47.syncAgainstPatched(p47Sync);
  assert.equal(ownerText(await readFile(path.join(p47.root, "threebot", "AGENTS.md"), "utf8")), "Added on patched.");
  await p47Sync.syncAll();
  assert.equal(ownerText(await readFile(path.join(p47.root, "threebot", "AGENTS.md"), "utf8")), "Added on patched.");
  const l47Agents = legacy47.files["threebot/AGENTS.md"].bytes.toString("utf8");
  assert.equal(ownerText(l47Agents), "Added on patched.", "patched instructions merge into legacy's regenerated managed block");
  assert.match(l47Agents, /thread-l47-2/, "legacy keeps its regenerated managed block");
  const r47Settle = await p47Sync.syncAll();
  assert.equal(r47Settle[0].pulled + r47Settle[0].pushed, 0, "settles with zero transfers");

  // 48. Round 31 #2: Placed epoch-4 bot hosted on v0.1.62; replica renames at T+1s, legacy active host recreates
  //     its main thread at T+2s keeping old label. Syncing from patched adopts the new thread AND keeps the rename
  //     on both nodes in a single sync cycle.
  const p48 = await makeNode("node-r31-placedbase-p-");
  t.after(() => rm(p48.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p48.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p48.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Old 48", primary: true,
    activeEnvironmentId: "env-legacy48", projectId: "proj-l48", mainThreadId: "thread-l48-1", placementEpoch: 4,
    placements: { "env-legacy48": { projectId: "proj-l48", mainThreadId: "thread-l48-1" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await utimes(path.join(p48.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  const legacy48 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Old 48", primary: true,
        activeEnvironmentId: "env-legacy48", projectId: "proj-l48", mainThreadId: "thread-l48-1", placementEpoch: 4,
        placements: { "env-legacy48": { projectId: "proj-l48", mainThreadId: "thread-l48-1" } },
        createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n"),
      mtimeMs: tOld.getTime(),
      epoch: 4,
    },
  });
  const p48Bots = createMainBotRegistry({ botsRoot: p48.root, onBotChanged: async () => {} });
  const p48Sync = createNodeSync({
    botsRoot: p48.root, appDir: p48.appDir, vaultFile: p48.vaultFile, vaultKeyFile: p48.vaultKeyFile, sessionSecretFile: p48.sessionSecretFile,
    localEnvironmentId: async () => "env-p48",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p48Bots.applyExternal(write) : write(),
    fetcher: legacy48.fetcher,
  });
  const { code: c48 } = await p48Sync.createJoinCode();
  await p48Sync.redeemJoinCode({ code: c48, id: "env-legacy48", label: "Legacy 48", url: "https://100.64.0.68" });
  // Replica renames at T+1s; legacy active host recreates mainThreadId at T+2s keeping "Old 48".
  await p48Bots.save("threebot", { label: "Renamed 48" });
  await utimes(path.join(p48.root, "threebot", ".bot", "bot.json"), new Date(tOld.getTime() + 1_000), new Date(tOld.getTime() + 1_000));
  legacy48.files["threebot/.bot/bot.json"] = {
    bytes: Buffer.from(JSON.stringify({
      name: "Threebot", label: "Old 48", primary: true,
      activeEnvironmentId: "env-legacy48", projectId: "proj-l48", mainThreadId: "thread-l48-2", placementEpoch: 4,
      placements: { "env-legacy48": { projectId: "proj-l48", mainThreadId: "thread-l48-2" } },
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: new Date(tOld.getTime() + 2_000).toISOString(),
    }, null, 2) + "\n"),
    mtimeMs: tOld.getTime() + 2_000,
    epoch: 4,
  };
  await p48Sync.syncAll();
  const p48After = await p48Bots.get("threebot");
  const l48After = JSON.parse(legacy48.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(p48After?.label, "Renamed 48", "patched replica keeps its rename despite newer legacy thread binding");
  assert.equal(p48After?.mainThreadId, "thread-l48-2", "patched replica adopts legacy host's new thread binding");
  assert.equal(l48After.label, "Renamed 48", "legacy host receives replica rename");
  assert.equal(l48After.mainThreadId, "thread-l48-2", "legacy host keeps its new thread binding");
  const r48Settle = await p48Sync.syncAll();
  assert.equal(r48Settle[0].pulled + r48Settle[0].pushed, 0, "settles with zero transfers");

  // 49. Round 31 #3: Concurrent local profile edit (`Second edit`) saved while a legacy push (`First edit`) is in
  //     flight must NOT be overwritten when post-PUT adoption updates the active host's live thread binding.
  const p49 = await makeNode("node-r31-inflight-p-");
  t.after(() => rm(p49.root, { recursive: true, force: true, maxRetries: 5 }));
  const t49First = tNew.getTime();
  await mkdir(path.join(p49.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p49.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "First edit", primary: true,
    activeEnvironmentId: "env-legacy49", projectId: "proj-l49", mainThreadId: "thread-l49-old", placementEpoch: 4,
    placements: { "env-legacy49": { projectId: "proj-l49", mainThreadId: "thread-l49-old" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await utimes(path.join(p49.root, "threebot", ".bot", "bot.json"), new Date(t49First), new Date(t49First));
  const legacy49 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Old 49", primary: true,
        activeEnvironmentId: "env-legacy49", projectId: "proj-l49", mainThreadId: "thread-l49-live", placementEpoch: 4,
        placements: { "env-legacy49": { projectId: "proj-l49", mainThreadId: "thread-l49-live" } },
        createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n"),
      mtimeMs: tOld.getTime(),
      epoch: 4,
    },
  });
  const p49Bots = createMainBotRegistry({ botsRoot: p49.root, onBotChanged: async () => {} });
  let savedSecondMidPut = false;
  const midPutFetcher49 = async (url: string, init: RequestInit = {}) => {
    const resp = await legacy49.fetcher(url, init);
    const u = new URL(url);
    if (u.pathname === "/api/cluster/file" && init.method === "PUT" && !savedSecondMidPut) {
      savedSecondMidPut = true;
      await p49Bots.save("threebot", { label: "Second edit" });
      await utimes(path.join(p49.root, "threebot", ".bot", "bot.json"), new Date(t49First + 1), new Date(t49First + 1));
    }
    return resp;
  };
  const p49Sync = createNodeSync({
    botsRoot: p49.root, appDir: p49.appDir, vaultFile: p49.vaultFile, vaultKeyFile: p49.vaultKeyFile, sessionSecretFile: p49.sessionSecretFile,
    localEnvironmentId: async () => "env-p49",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p49Bots.applyExternal(write) : write(),
    fetcher: midPutFetcher49,
  });
  const { code: c49 } = await p49Sync.createJoinCode();
  await p49Sync.redeemJoinCode({ code: c49, id: "env-legacy49", label: "Legacy 49", url: "https://100.64.0.69" });
  await p49Sync.syncAll();
  assert.equal(savedSecondMidPut, true);
  const p49Mid = await p49Bots.get("threebot");
  assert.equal(p49Mid?.label, "Second edit", "post-PUT binding adoption never overwrites concurrent Second edit");
  assert.equal(p49Mid?.mainThreadId, "thread-l49-live", "post-PUT binding adoption still installs legacy live thread");
  await p49Sync.syncAll();
  assert.equal(JSON.parse(legacy49.files["threebot/.bot/bot.json"].bytes.toString("utf8")).label, "Second edit");

  // 50. Round 31 #4: Existing v0.1.62 pairing upgraded on one node (cluster.json has no syncedAgentsHashes yet),
  //     equal-ms AGENTS.md timestamps with different managed blocks and empty owner text: first sync bootstraps
  //     common owner hash so a later patched instruction edit survives a newer legacy managed-block regeneration.
  const p50 = await makeNode("node-r31-upgrade-p-");
  t.after(() => rm(p50.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p50.root, "threebot", ".bot"), { recursive: true });
  await mkdir(path.join(p50.appDir, "machines"), { recursive: true });
  await writeFile(path.join(p50.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Upgraded 50", primary: true, projectId: "proj-p50", mainThreadId: "thread-p50", createdAt: "2026-01-01T00:00:00.000Z",
  }));
  const p50Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(p50.root, "threebot"), projectId: "proj-p50", mainThreadId: "thread-p50" },
    settings: {},
    botsRoot: p50.root,
  });
  await writeFile(path.join(p50.root, "threebot", "AGENTS.md"), composeAgentsMd("", p50Managed));
  await utimes(path.join(p50.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p50.root, "threebot", "AGENTS.md"), tOld, tOld);
  // Write a pre-upgrade v0.1.62 cluster.json (no `syncedBotHashes`, no `syncedAgentsHashes`)!
  await writeFile(path.join(p50.appDir, "machines", "cluster.json"), JSON.stringify({
    clusterId: "c-legacy-50",
    clusterToken: "tok-50",
    peers: [{ id: "env-legacy50", label: "Legacy 50", url: "https://100.64.0.70", lastSyncedAt: null, lastError: null, requirePrivate: true }],
  }, null, 2) + "\n");
  const legacy50ManagedOld = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: "/home/l50/bots/threebot", projectId: "proj-l50", mainThreadId: "thread-l50-1" },
    settings: {},
    botsRoot: "/home/l50/bots",
  });
  const legacy50ManagedNew = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: "/home/l50/bots/threebot", projectId: "proj-l50", mainThreadId: "thread-l50-2" },
    settings: {},
    botsRoot: "/home/l50/bots",
  });
  const legacy50 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Upgraded 50", primary: true, projectId: "proj-l50", mainThreadId: "thread-l50-1", createdAt: "2026-01-01T00:00:00.000Z",
      })),
      mtimeMs: tOld.getTime(),
    },
    "threebot/AGENTS.md": {
      bytes: Buffer.from(composeAgentsMd("", legacy50ManagedOld), "utf8"),
      mtimeMs: tOld.getTime(),
    },
  });
  const p50Bots = createMainBotRegistry({ botsRoot: p50.root, onBotChanged: async () => {} });
  const p50Sync = createNodeSync({
    botsRoot: p50.root, appDir: p50.appDir, vaultFile: p50.vaultFile, vaultKeyFile: p50.vaultKeyFile, sessionSecretFile: p50.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p50Bots.applyExternal(write) : write(),
    fetcher: legacy50.fetcher,
  });
  // First post-upgrade sync at equal timestamps bootstraps common empty-owner base hash!
  await p50Sync.syncAll();
  // Add owner text on patched, then regenerate legacy managed block with later timestamp.
  await writeFile(path.join(p50.root, "threebot", "AGENTS.md"), composeAgentsMd("First post-upgrade instructions.", p50Managed));
  await utimes(path.join(p50.root, "threebot", "AGENTS.md"), new Date(tOld.getTime() + 1_000), new Date(tOld.getTime() + 1_000));
  legacy50.files["threebot/AGENTS.md"] = {
    bytes: Buffer.from(composeAgentsMd("", legacy50ManagedNew), "utf8"),
    mtimeMs: tOld.getTime() + 2_000,
  };
  await p50Sync.syncAll();
  assert.equal(ownerText(await readFile(path.join(p50.root, "threebot", "AGENTS.md"), "utf8")), "First post-upgrade instructions.", "first post-upgrade instructions survive legacy managed-block regen");
  assert.equal(ownerText(legacy50.files["threebot/AGENTS.md"].bytes.toString("utf8")), "First post-upgrade instructions.");
  assert.match(legacy50.files["threebot/AGENTS.md"].bytes.toString("utf8"), /thread-l50-2/);

  // 51. Round 32 #1: Unplaced v0.1.62 bot stuck with no mainThreadId and an unavailable model (no active reservation):
  //     changing model + label on patched pushes immediately to unblock provisioning on v0.1.62!
  const p51 = await makeNode("node-r32-unblock-p-");
  t.after(() => rm(p51.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p51.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p51.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Stuck 51", primary: true, projectId: "proj-p51", mainThreadId: "thread-p51",
    model: { provider: "missing", model: "unavailable" }, createdAt: "2026-01-01T00:00:00.000Z",
  }));
  await utimes(path.join(p51.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  const legacy51 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Stuck 51", primary: true, projectId: "proj-l51", mainThreadId: null,
        model: { provider: "missing", model: "unavailable" }, createdAt: "2026-01-01T00:00:00.000Z",
      })),
      mtimeMs: tOld.getTime(),
    },
  });
  const p51Bots = createMainBotRegistry({ botsRoot: p51.root, onBotChanged: async () => {} });
  const p51Sync = createNodeSync({
    botsRoot: p51.root, appDir: p51.appDir, vaultFile: p51.vaultFile, vaultKeyFile: p51.vaultKeyFile, sessionSecretFile: p51.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p51Bots.applyExternal(write) : write(),
    fetcher: legacy51.fetcher,
  });
  const { code: c51 } = await p51Sync.createJoinCode();
  await p51Sync.redeemJoinCode({ code: c51, id: "env-legacy51", label: "Legacy 51", url: "https://100.64.0.71" });
  await p51Bots.save("threebot", { label: "Unblocked 51", model: { provider: "codex", model: "gpt-5" } });
  await utimes(path.join(p51.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await p51Sync.syncAll();
  const l51After = JSON.parse(legacy51.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(l51After.label, "Unblocked 51", "model+label fix reaches unprovisioned legacy bot immediately");
  assert.deepEqual(l51After.model, { provider: "codex", model: "gpt-5" });
  assert.equal(l51After.projectId, "proj-l51");

  // 52. Round 32 #2: Delayed PUT response carrying stale `thread-1` must NOT overwrite newer `thread-2`
  //     already pulled by a concurrent second sync while the first PUT response was held.
  const p52 = await makeNode("node-r32-delayedput-p-");
  t.after(() => rm(p52.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p52.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p52.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Renamed 52", primary: true,
    activeEnvironmentId: "env-legacy52", projectId: "proj-l52", mainThreadId: "thread-0", placementEpoch: 4,
    placements: { "env-legacy52": { projectId: "proj-l52", mainThreadId: "thread-0" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await utimes(path.join(p52.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  const legacy52 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Old 52", primary: true,
        activeEnvironmentId: "env-legacy52", projectId: "proj-l52", mainThreadId: "thread-1", placementEpoch: 4,
        placements: { "env-legacy52": { projectId: "proj-l52", mainThreadId: "thread-1" } },
        createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n"),
      mtimeMs: tOld.getTime(),
      epoch: 4,
    },
  });
  let releaseDelayedPut!: () => void;
  let putAppliedGate!: () => void;
  const putApplied = new Promise<void>((resolve) => { putAppliedGate = resolve; });
  const holdFirstPut = new Promise<void>((resolve) => { releaseDelayedPut = resolve; });
  let heldFirstPut = false;
  const delayedFetcher52 = async (url: string, init: RequestInit = {}) => {
    const resp = await legacy52.fetcher(url, init);
    const u = new URL(url);
    if (u.pathname === "/api/cluster/file" && init.method === "PUT" && !heldFirstPut) {
      heldFirstPut = true;
      putAppliedGate();
      await holdFirstPut;
    }
    return resp;
  };
  const p52Bots = createMainBotRegistry({ botsRoot: p52.root, onBotChanged: async () => {} });
  const p52Sync = createNodeSync({
    botsRoot: p52.root, appDir: p52.appDir, vaultFile: p52.vaultFile, vaultKeyFile: p52.vaultKeyFile, sessionSecretFile: p52.sessionSecretFile,
    localEnvironmentId: async () => "env-p52",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p52Bots.applyExternal(write) : write(),
    fetcher: delayedFetcher52,
  });
  const { code: c52 } = await p52Sync.createJoinCode();
  await p52Sync.redeemJoinCode({ code: c52, id: "env-legacy52", label: "Legacy 52", url: "https://100.64.0.72" });
  const firstSyncPromise = p52Sync.syncAll();
  await putApplied;
  // Legacy host now saves `thread-2` at the same epoch 4, and a second sync pulls `thread-2` onto patched!
  const l52Mid = JSON.parse(legacy52.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(l52Mid.mainThreadId, "thread-1");
  legacy52.files["threebot/.bot/bot.json"] = {
    bytes: Buffer.from(JSON.stringify({
      ...l52Mid, mainThreadId: "thread-2",
      placements: { "env-legacy52": { projectId: "proj-l52", mainThreadId: "thread-2" } },
    }, null, 2) + "\n"),
    mtimeMs: tNew.getTime() + 5_000,
    epoch: 4,
  };
  await p52Sync.syncAll();
  assert.equal((await p52Bots.get("threebot"))?.mainThreadId, "thread-2");
  // Release the delayed first PUT response: must NOT revert `thread-2` back to `thread-1`!
  releaseDelayedPut();
  await firstSyncPromise;
  assert.equal((await p52Bots.get("threebot"))?.mainThreadId, "thread-2", "delayed PUT response must not restore stale thread-1");

  // 53. Round 33 #1: Model fix unblocks a v0.1.62 bot that ALREADY has a saved `provisioningMain` reservation
  //     (whose prior model became unavailable), preserving `provisioningMain` while delivering the new model!
  const p53 = await makeNode("node-r33-reservedmodel-p-");
  t.after(() => rm(p53.root, { recursive: true, force: true, maxRetries: 5 }));
  const res53 = { projectId: "proj-l53", threadId: "t-res-53", commandId: "cmd-res-53", at: tOld.getTime() };
  await mkdir(path.join(p53.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p53.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Stuck Reserved", primary: true, projectId: "proj-p53", mainThreadId: "thread-p53",
    model: { provider: "disabled", model: "gone" }, createdAt: "2026-01-01T00:00:00.000Z",
  }));
  await utimes(path.join(p53.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  const legacy53 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Stuck Reserved", primary: true, projectId: "proj-l53", mainThreadId: null,
        provisioningMain: res53, model: { provider: "disabled", model: "gone" }, createdAt: "2026-01-01T00:00:00.000Z",
      })),
      mtimeMs: tOld.getTime(),
    },
  });
  const p53Bots = createMainBotRegistry({ botsRoot: p53.root, onBotChanged: async () => {} });
  const p53Sync = createNodeSync({
    botsRoot: p53.root, appDir: p53.appDir, vaultFile: p53.vaultFile, vaultKeyFile: p53.vaultKeyFile, sessionSecretFile: p53.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p53Bots.applyExternal(write) : write(),
    fetcher: legacy53.fetcher,
  });
  const { code: c53 } = await p53Sync.createJoinCode();
  await p53Sync.redeemJoinCode({ code: c53, id: "env-legacy53", label: "Legacy 53", url: "https://100.64.0.73" });
  await p53Bots.save("threebot", { model: { provider: "codex", model: "gpt-5" } });
  await utimes(path.join(p53.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await p53Sync.syncAll();
  const l53After = JSON.parse(legacy53.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.deepEqual(l53After.model, { provider: "codex", model: "gpt-5" }, "corrective model edit reaches legacy bot even with saved provisioningMain");
  assert.deepEqual(l53After.provisioningMain, res53, "sender-side merge preserves saved provisioningMain while updating model");

  // 54. Round 33 #2: Fresh patched joiner keeps its automatically selected starter `threebot` AND creates a
  //     second local bot `helper` without changing the Main Bot selection, then joins a primary whose Main Bot
  //     is `ops` -> both nodes converge on `ops` as Main Bot and preserve `helper`.
  const p54 = await makeNode("node-r33-multibotjoin-p-");
  const j54 = await makeNode("node-r33-multibotjoin-j-");
  t.after(() => Promise.all([
    rm(p54.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j54.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const p54Bots = createMainBotRegistry({ botsRoot: p54.root, onBotChanged: async () => {} });
  const j54Bots = createMainBotRegistry({ botsRoot: j54.root, onBotChanged: async () => {} });
  await p54Bots.save("threebot", { name: "Threebot", label: "Primary Threebot" }, { create: true });
  await p54Bots.save("ops", { name: "Ops", label: "Primary Ops" }, { create: true });
  await p54Bots.select("ops");
  await utimes(path.join(p54.appDir, "main-bot.json"), tOld, tOld);
  await utimes(path.join(p54.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p54.root, "ops", ".bot", "bot.json"), tOld, tOld);
  // Fresh joiner automatically selects starter `threebot`, then creates a second bot `helper` without calling select()!
  await j54Bots.save("threebot", { name: "Threebot" }, { create: true });
  await j54Bots.save("helper", { name: "Helper", label: "Local Helper" }, { create: true });
  assert.equal((await j54Bots.get("threebot"))?.primary, true);
  let p54SyncRef!: ReturnType<typeof createNodeSync>;
  let j54SyncRef!: ReturnType<typeof createNodeSync>;
  p54SyncRef = createNodeSync({
    botsRoot: p54.root, appDir: p54.appDir, vaultFile: p54.vaultFile, vaultKeyFile: p54.vaultKeyFile, sessionSecretFile: p54.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p54Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(j54SyncRef)(url, init),
  });
  j54SyncRef = createNodeSync({
    botsRoot: j54.root, appDir: j54.appDir, vaultFile: j54.vaultFile, vaultKeyFile: j54.vaultKeyFile, sessionSecretFile: j54.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j54Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(p54SyncRef)(url, init),
  });
  const { code: c54 } = await p54SyncRef.createJoinCode();
  await j54SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c54, self: { id: "env-j54", label: "J54", url: "https://100.64.0.74" } });
  await p54SyncRef.syncAll();
  assert.equal((await p54Bots.get("ops"))?.primary, true, "primary keeps ops as Main Bot");
  assert.equal((await j54Bots.get("ops"))?.primary, true, "joiner adopts ops despite having created a second local bot");
  assert.equal((await p54Bots.get("helper"))?.label, "Local Helper", "joiner's unique second bot still replicates to primary");

  // 55. Round 34 #2: Fresh patched joiner runs FirstRunWizard accepting default `Threebot` template
  //     (`label: "A helpful generalist"`, `shape: "t3"`, `color: "violet"`, wizard instructions) and joins a primary
  //     with an older established `threebot` -> both nodes converge to the primary's profile and instructions!
  const p55 = await makeNode("node-r34-wizard-p-");
  const j55 = await makeNode("node-r34-wizard-j-");
  t.after(() => Promise.all([
    rm(p55.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j55.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const p55Bots = createMainBotRegistry({ botsRoot: p55.root, onBotChanged: async () => {} });
  const j55Bots = createMainBotRegistry({ botsRoot: j55.root, onBotChanged: async () => {} });
  await p55Bots.save("threebot", { name: "Threebot", label: "Real Primary", shape: "cube", color: "coral" }, { create: true });
  const p55BotPath = path.join(p55.root, "threebot", ".bot", "bot.json");
  const p55Meta = JSON.parse(await readFile(p55BotPath, "utf8"));
  await writeFile(p55BotPath, JSON.stringify({ ...p55Meta, createdAt: tOld.toISOString() }, null, 2) + "\n");
  const p55Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(p55.root, "threebot"), projectId: "p-55", mainThreadId: "t-55" },
    settings: {},
    botsRoot: p55.root,
  });
  await writeFile(path.join(p55.root, "threebot", "AGENTS.md"), composeAgentsMd("Real primary rules.", p55Managed));
  await utimes(path.join(p55.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p55.root, "threebot", "AGENTS.md"), tOld, tOld);
  // Joiner accepts default FirstRunWizard template (newer createdAt + newer mtime).
  const wizardInstructions = "Help with whatever the user asks. Be clear and brief.\n\n## Permissions\n\nDo routine work without asking. Ask first before anything that spends money, signs in, shares personal data or speaks for the user.";
  await mkdir(path.join(j55.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j55.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "A helpful generalist", shape: "t3", color: "violet", primary: true,
    createdAt: new Date(tNew.getTime()).toISOString(),
  }, null, 2) + "\n");
  const j55Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(j55.root, "threebot"), projectId: "p-j55", mainThreadId: "t-j55" },
    settings: {},
    botsRoot: j55.root,
  });
  await writeFile(path.join(j55.root, "threebot", "AGENTS.md"), composeAgentsMd(wizardInstructions, j55Managed));
  await utimes(path.join(j55.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(j55.root, "threebot", "AGENTS.md"), tNew, tNew);
  let p55SyncRef!: ReturnType<typeof createNodeSync>;
  let j55SyncRef!: ReturnType<typeof createNodeSync>;
  p55SyncRef = createNodeSync({
    botsRoot: p55.root, appDir: p55.appDir, vaultFile: p55.vaultFile, vaultKeyFile: p55.vaultKeyFile, sessionSecretFile: p55.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p55Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(j55SyncRef)(url, init),
  });
  j55SyncRef = createNodeSync({
    botsRoot: j55.root, appDir: j55.appDir, vaultFile: j55.vaultFile, vaultKeyFile: j55.vaultKeyFile, sessionSecretFile: j55.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j55Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(p55SyncRef)(url, init),
  });
  const { code: c55 } = await p55SyncRef.createJoinCode();
  await j55SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c55, self: { id: "env-j55", label: "J55", url: "https://100.64.0.75" } });
  await p55SyncRef.syncAll();
  assert.equal((await p55Bots.get("threebot"))?.label, "Real Primary", "wizard default never overwrites primary label");
  assert.equal((await j55Bots.get("threebot"))?.label, "Real Primary", "joiner adopts primary profile over wizard default");
  assert.equal(ownerText(await readFile(path.join(p55.root, "threebot", "AGENTS.md"), "utf8")), "Real primary rules.");
  assert.equal(ownerText(await readFile(path.join(j55.root, "threebot", "AGENTS.md"), "utf8")), "Real primary rules.");

  // 56. Round 34 #3A: Joiner with only blank `threebot` EXPLICITLY calls `select("threebot")` then joins a primary
  //     whose `ops` selection is older -> explicit `select("threebot")` is preserved!
  const p56 = await makeNode("node-r34-explicit-p-");
  const j56 = await makeNode("node-r34-explicit-j-");
  t.after(() => Promise.all([
    rm(p56.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j56.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const p56Bots = createMainBotRegistry({ botsRoot: p56.root, onBotChanged: async () => {} });
  const j56Bots = createMainBotRegistry({ botsRoot: j56.root, onBotChanged: async () => {} });
  await p56Bots.save("threebot", { name: "Threebot", label: "Primary Threebot" }, { create: true });
  await p56Bots.save("ops", { name: "Ops", label: "Primary Ops" }, { create: true });
  await p56Bots.select("ops");
  await utimes(path.join(p56.appDir, "main-bot.json"), tOld, tOld);
  await utimes(path.join(p56.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p56.root, "ops", ".bot", "bot.json"), tOld, tOld);
  // Joiner has only blank `threebot` AND explicitly calls select("threebot")!
  await j56Bots.save("threebot", { name: "Threebot" }, { create: true });
  await j56Bots.select("threebot");
  let p56SyncRef!: ReturnType<typeof createNodeSync>;
  let j56SyncRef!: ReturnType<typeof createNodeSync>;
  p56SyncRef = createNodeSync({
    botsRoot: p56.root, appDir: p56.appDir, vaultFile: p56.vaultFile, vaultKeyFile: p56.vaultKeyFile, sessionSecretFile: p56.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p56Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(j56SyncRef)(url, init),
  });
  j56SyncRef = createNodeSync({
    botsRoot: j56.root, appDir: j56.appDir, vaultFile: j56.vaultFile, vaultKeyFile: j56.vaultKeyFile, sessionSecretFile: j56.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j56Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(p56SyncRef)(url, init),
  });
  const { code: c56 } = await p56SyncRef.createJoinCode();
  await j56SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c56, self: { id: "env-j56", label: "J56", url: "https://100.64.0.76" } });
  await p56SyncRef.syncAll();
  assert.equal((await j56Bots.get("threebot"))?.primary, true, "explicit select(threebot) survives join");
  assert.equal((await p56Bots.get("threebot"))?.primary, true);

  // 57. Round 34 #3B: Legacy v0.1.62 node created starter `threebot` + `helper` (regular timestamp on main-bot.json,
  //     no explicit select), upgraded to patched, and joins primary whose `ops` is older -> both converge on `ops`!
  const p57 = await makeNode("node-r34-legacyauto-p-");
  const j57 = await makeNode("node-r34-legacyauto-j-");
  t.after(() => Promise.all([
    rm(p57.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j57.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const p57Bots = createMainBotRegistry({ botsRoot: p57.root, onBotChanged: async () => {} });
  const j57Bots = createMainBotRegistry({ botsRoot: j57.root, onBotChanged: async () => {} });
  await p57Bots.save("threebot", { name: "Threebot", label: "Primary Threebot" }, { create: true });
  await p57Bots.save("ops", { name: "Ops", label: "Primary Ops" }, { create: true });
  await p57Bots.select("ops");
  await utimes(path.join(p57.appDir, "main-bot.json"), tOld, tOld);
  await utimes(path.join(p57.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(p57.root, "ops", ".bot", "bot.json"), tOld, tOld);
  // Simulate pre-upgrade v0.1.62 state: blank `threebot` + `helper` + main-bot.json at regular newer timestamp (no .main-bot-explicit.json).
  await mkdir(path.join(j57.root, "threebot", ".bot"), { recursive: true });
  await mkdir(path.join(j57.root, "helper", ".bot"), { recursive: true });
  await writeFile(path.join(j57.root, "threebot", ".bot", "bot.json"), JSON.stringify({ name: "Threebot", primary: true, createdAt: new Date(tNew.getTime()).toISOString() }));
  await writeFile(path.join(j57.root, "helper", ".bot", "bot.json"), JSON.stringify({ name: "Helper", label: "Local Helper", primary: false, createdAt: new Date(tNew.getTime()).toISOString() }));
  await writeFile(path.join(j57.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }));
  await utimes(path.join(j57.appDir, "main-bot.json"), tNew, tNew);
  let p57SyncRef!: ReturnType<typeof createNodeSync>;
  let j57SyncRef!: ReturnType<typeof createNodeSync>;
  p57SyncRef = createNodeSync({
    botsRoot: p57.root, appDir: p57.appDir, vaultFile: p57.vaultFile, vaultKeyFile: p57.vaultKeyFile, sessionSecretFile: p57.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p57Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(j57SyncRef)(url, init),
  });
  j57SyncRef = createNodeSync({
    botsRoot: j57.root, appDir: j57.appDir, vaultFile: j57.vaultFile, vaultKeyFile: j57.vaultKeyFile, sessionSecretFile: j57.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j57Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(p57SyncRef)(url, init),
  });
  const { code: c57 } = await p57SyncRef.createJoinCode();
  await j57SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c57, self: { id: "env-j57", label: "J57", url: "https://100.64.0.77" } });
  await p57SyncRef.syncAll();
  assert.equal((await p57Bots.get("ops"))?.primary, true, "primary keeps ops over upgraded legacy automatic threebot selection");
  assert.equal((await j57Bots.get("ops"))?.primary, true, "upgraded joiner adopts ops");
  assert.equal((await p57Bots.get("helper"))?.label, "Local Helper");

  // 58. Round 35 #1: Localized FirstRunWizard default `Threebot` (Spanish `Un asistente generalista útil`)
  //     yields to the primary's established `threebot` profile and instructions!
  const p58 = await makeNode("node-r35-eswizard-p-");
  const j58 = await makeNode("node-r35-eswizard-j-");
  t.after(() => Promise.all([
    rm(p58.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j58.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const p58Bots = createMainBotRegistry({ botsRoot: p58.root, onBotChanged: async () => {} });
  const j58Bots = createMainBotRegistry({ botsRoot: j58.root, onBotChanged: async () => {} });
  await p58Bots.save("threebot", { name: "Threebot", label: "Primary 58", shape: "cube", color: "coral" }, { create: true });
  const p58BotPath = path.join(p58.root, "threebot", ".bot", "bot.json");
  await writeFile(p58BotPath, JSON.stringify({ ...JSON.parse(await readFile(p58BotPath, "utf8")), createdAt: tOld.toISOString() }, null, 2) + "\n");
  const p58Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(p58.root, "threebot"), projectId: "p-58", mainThreadId: "t-58" },
    settings: {},
    botsRoot: p58.root,
  });
  await writeFile(path.join(p58.root, "threebot", "AGENTS.md"), composeAgentsMd("Primary 58 custom rules.", p58Managed));
  await utimes(p58BotPath, tOld, tOld);
  await utimes(path.join(p58.root, "threebot", "AGENTS.md"), tOld, tOld);
  await mkdir(path.join(j58.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j58.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Un asistente generalista útil", shape: "t3", color: "violet", primary: true,
    createdAt: new Date(tNew.getTime()).toISOString(),
  }, null, 2) + "\n");
  const j58Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(j58.root, "threebot"), projectId: "p-j58", mainThreadId: "t-j58" },
    settings: {},
    botsRoot: j58.root,
  });
  await writeFile(path.join(j58.root, "threebot", "AGENTS.md"), composeAgentsMd(wizardInstructions, j58Managed));
  await utimes(path.join(j58.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(j58.root, "threebot", "AGENTS.md"), tNew, tNew);
  let p58SyncRef!: ReturnType<typeof createNodeSync>;
  let j58SyncRef!: ReturnType<typeof createNodeSync>;
  p58SyncRef = createNodeSync({
    botsRoot: p58.root, appDir: p58.appDir, vaultFile: p58.vaultFile, vaultKeyFile: p58.vaultKeyFile, sessionSecretFile: p58.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p58Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(j58SyncRef)(url, init),
  });
  j58SyncRef = createNodeSync({
    botsRoot: j58.root, appDir: j58.appDir, vaultFile: j58.vaultFile, vaultKeyFile: j58.vaultKeyFile, sessionSecretFile: j58.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j58Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(p58SyncRef)(url, init),
  });
  const { code: c58 } = await p58SyncRef.createJoinCode();
  await j58SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c58, self: { id: "env-j58", label: "J58", url: "https://100.64.0.78" } });
  await p58SyncRef.syncAll();
  assert.equal((await p58Bots.get("threebot"))?.label, "Primary 58", "Spanish wizard starter never overwrites primary");
  assert.equal((await j58Bots.get("threebot"))?.label, "Primary 58");
  assert.equal(ownerText(await readFile(path.join(p58.root, "threebot", "AGENTS.md"), "utf8")), "Primary 58 custom rules.");
  assert.equal(ownerText(await readFile(path.join(j58.root, "threebot", "AGENTS.md"), "utf8")), "Primary 58 custom rules.");

  // 59 & 60. Round 35 #2 & #3: Legacy v0.1.62 joiner with default wizard profile + instructions:
  //          (a) legacy polling first must NOT overwrite primary's custom AGENTS.md;
  //          (b) primary polling first with a one-time 503 on AGENTS.md PUT still finishes replacing wizard AGENTS.md on retry!
  for (const mode of ["legacyFirst", "primaryFirst503"] as const) {
    const p59 = await makeNode(`node-r35-legwiz-${mode}-`);
    t.after(() => rm(p59.root, { recursive: true, force: true, maxRetries: 5 }));
    await mkdir(path.join(p59.root, "threebot", ".bot"), { recursive: true });
    await writeFile(path.join(p59.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "Primary 59", shape: "cube", color: "coral", primary: true,
      projectId: "proj-p59", mainThreadId: "thread-p59", createdAt: "2026-01-01T00:00:00.000Z",
    }));
    const p59Managed = renderAgentsMd({
      bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(p59.root, "threebot"), projectId: "proj-p59", mainThreadId: "thread-p59" },
      settings: {},
      botsRoot: p59.root,
    });
    await writeFile(path.join(p59.root, "threebot", "AGENTS.md"), composeAgentsMd("Primary 59 custom instructions.", p59Managed));
    await utimes(path.join(p59.root, "threebot", ".bot", "bot.json"), tOld, tOld);
    await utimes(path.join(p59.root, "threebot", "AGENTS.md"), tOld, tOld);
    const legacy59Managed = renderAgentsMd({
      bot: { slug: "threebot", name: "Threebot", workspaceRoot: "/home/l59/bots/threebot", projectId: "proj-l59", mainThreadId: "thread-l59" },
      settings: {},
      botsRoot: "/home/l59/bots",
    });
    const legacy59 = createLegacy0162Peer({
      "threebot/.bot/bot.json": {
        bytes: Buffer.from(JSON.stringify({
          name: "Threebot", label: "A helpful generalist", shape: "t3", color: "violet", primary: true,
          projectId: "proj-l59", mainThreadId: "thread-l59", createdAt: "2026-06-01T00:00:00.000Z",
        })),
        mtimeMs: tNew.getTime(),
      },
      "threebot/AGENTS.md": {
        bytes: Buffer.from(composeAgentsMd(wizardInstructions, legacy59Managed), "utf8"),
        mtimeMs: tNew.getTime(),
      },
    });
    let failed503 = false;
    const fetcher59 = async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      if (mode === "primaryFirst503" && u.pathname === "/api/cluster/file" && init.method === "PUT" && !failed503) {
        const body = JSON.parse(String(init.body));
        if (body.path === "threebot/AGENTS.md") {
          failed503 = true;
          return new Response("unavailable", { status: 503 });
        }
      }
      return legacy59.fetcher(url, init);
    };
    const p59Bots = createMainBotRegistry({ botsRoot: p59.root, onBotChanged: async () => {} });
    const p59Sync = createNodeSync({
      botsRoot: p59.root, appDir: p59.appDir, vaultFile: p59.vaultFile, vaultKeyFile: p59.vaultKeyFile, sessionSecretFile: p59.sessionSecretFile,
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p59Bots.applyExternal(write) : write(),
      fetcher: fetcher59,
    });
    const { code: c59 } = await p59Sync.createJoinCode();
    await p59Sync.redeemJoinCode({ code: c59, id: "env-legacy59", label: "Legacy 59", url: "https://100.64.0.79" });
    if (mode === "legacyFirst") {
      await legacy59.syncAgainstPatched(p59Sync);
      assert.equal(ownerText(await readFile(path.join(p59.root, "threebot", "AGENTS.md"), "utf8")), "Primary 59 custom instructions.", "legacy wizard PUT must not overwrite primary instructions");
      await p59Sync.syncAll();
    } else {
      await p59Sync.syncAll();
      assert.equal(failed503, true);
      await p59Sync.syncAll();
    }
    assert.equal((await p59Bots.get("threebot"))?.label, "Primary 59");
    assert.equal(JSON.parse(legacy59.files["threebot/.bot/bot.json"].bytes.toString("utf8")).label, "Primary 59");
    assert.equal(ownerText(await readFile(path.join(p59.root, "threebot", "AGENTS.md"), "utf8")), "Primary 59 custom instructions.");
    assert.equal(ownerText(legacy59.files["threebot/AGENTS.md"].bytes.toString("utf8")), "Primary 59 custom instructions.");
  }

  // 61. Round 36 #1: Patched joiner has default wizard `threebot` (with AGENTS.md newer than bot.json) AND a second
  //     bot `helper`, gets 503 on its first manifest request, primary polls once, then joiner retries -> primary's
  //     profile AND custom instructions survive on both nodes (and `helper` replicates cleanly).
  const p61 = await makeNode("node-r36-multibotwiz-p-");
  const j61 = await makeNode("node-r36-multibotwiz-j-");
  t.after(() => Promise.all([
    rm(p61.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(j61.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  const p61Bots = createMainBotRegistry({ botsRoot: p61.root, onBotChanged: async () => {} });
  const j61Bots = createMainBotRegistry({ botsRoot: j61.root, onBotChanged: async () => {} });
  await p61Bots.save("threebot", { name: "Threebot", label: "Primary 61", shape: "cube", color: "coral" }, { create: true });
  const p61BotPath = path.join(p61.root, "threebot", ".bot", "bot.json");
  await writeFile(p61BotPath, JSON.stringify({ ...JSON.parse(await readFile(p61BotPath, "utf8")), createdAt: tOld.toISOString() }, null, 2) + "\n");
  const p61Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(p61.root, "threebot"), projectId: "p-61", mainThreadId: "t-61" },
    settings: {},
    botsRoot: p61.root,
  });
  await writeFile(path.join(p61.root, "threebot", "AGENTS.md"), composeAgentsMd("Primary 61 custom instructions.", p61Managed));
  await utimes(p61BotPath, tOld, tOld);
  await utimes(path.join(p61.root, "threebot", "AGENTS.md"), tOld, tOld);
  // Joiner has default wizard threebot + second bot helper, with wizard AGENTS.md newer than wizard bot.json!
  await mkdir(path.join(j61.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(j61.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "A helpful generalist", shape: "t3", color: "violet", primary: true,
    createdAt: tNew.toISOString(),
  }, null, 2) + "\n");
  const j61Managed = renderAgentsMd({
    bot: { slug: "threebot", name: "Threebot", workspaceRoot: path.join(j61.root, "threebot"), projectId: "p-j61", mainThreadId: "t-j61" },
    settings: {},
    botsRoot: j61.root,
  });
  await writeFile(path.join(j61.root, "threebot", "AGENTS.md"), composeAgentsMd(wizardInstructions, j61Managed));
  await utimes(path.join(j61.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  await utimes(path.join(j61.root, "threebot", "AGENTS.md"), new Date(tNew.getTime() + 500), new Date(tNew.getTime() + 500));
  await j61Bots.save("helper", { name: "Helper", label: "Joiner Helper" }, { create: true });
  let failFirstManifest61 = true;
  let p61SyncRef!: ReturnType<typeof createNodeSync>;
  let j61SyncRef!: ReturnType<typeof createNodeSync>;
  p61SyncRef = createNodeSync({
    botsRoot: p61.root, appDir: p61.appDir, vaultFile: p61.vaultFile, vaultKeyFile: p61.vaultKeyFile, sessionSecretFile: p61.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p61Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(j61SyncRef)(url, init),
  });
  j61SyncRef = createNodeSync({
    botsRoot: j61.root, appDir: j61.appDir, vaultFile: j61.vaultFile, vaultKeyFile: j61.vaultKeyFile, sessionSecretFile: j61.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j61Bots.applyExternal(write) : write(),
    fetcher: async (url, init) => {
      const u = new URL(url);
      if (u.pathname === "/api/cluster/manifest" && failFirstManifest61) {
        failFirstManifest61 = false;
        return new Response("unavailable", { status: 503 });
      }
      return clusterBridgeTo(p61SyncRef)(url, init);
    },
  });
  const { code: c61 } = await p61SyncRef.createJoinCode();
  await j61SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c61, self: { id: "env-j61", label: "J61", url: "https://100.64.0.81" } });
  assert.equal(failFirstManifest61, false);
  // Primary polls once while joiner's bootstrap is pending, then joiner retries!
  await p61SyncRef.syncAll();
  await j61SyncRef.syncAll();
  await p61SyncRef.syncAll();
  assert.equal((await p61Bots.get("threebot"))?.label, "Primary 61");
  assert.equal((await j61Bots.get("threebot"))?.label, "Primary 61");
  assert.equal(ownerText(await readFile(path.join(p61.root, "threebot", "AGENTS.md"), "utf8")), "Primary 61 custom instructions.", "primary keeps custom instructions after 503 + multi-bot wizard join");
  assert.equal(ownerText(await readFile(path.join(j61.root, "threebot", "AGENTS.md"), "utf8")), "Primary 61 custom instructions.", "joiner adopts primary custom instructions");
  assert.equal((await p61Bots.get("helper"))?.label, "Joiner Helper");

  // 62. Round 36 #2: Primary persists `selfId` to cluster.json when T3 is online; after a gateway restart while
  //     local T3 is offline (`localEnvironmentId` returns null), a newer same-epoch label edit from a replica
  //     carrying a stale thread ID still preserves Primary's live `mainThreadId` and `placements[self]`.
  const p62 = await makeNode("node-r36-outage-p-");
  const r62 = await makeNode("node-r36-outage-r-");
  t.after(() => Promise.all([
    rm(p62.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(r62.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p62.root, "threebot", ".bot"), { recursive: true });
  await mkdir(path.join(r62.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p62.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Before Outage", primary: true,
    activeEnvironmentId: "env-p62", projectId: "proj-p62", mainThreadId: "thread-live-62", placementEpoch: 4,
    placements: { "env-p62": { projectId: "proj-p62", mainThreadId: "thread-live-62" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await writeFile(path.join(r62.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Renamed During Outage", primary: true,
    activeEnvironmentId: "env-p62", projectId: "proj-p62", mainThreadId: "thread-stale-62", placementEpoch: 4,
    placements: { "env-p62": { projectId: "proj-p62", mainThreadId: "thread-stale-62" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await utimes(path.join(p62.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(r62.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  const p62Bots = createMainBotRegistry({ botsRoot: p62.root, onBotChanged: async () => {} });
  const r62Bots = createMainBotRegistry({ botsRoot: r62.root, onBotChanged: async () => {} });
  // Initial gateway instance before restart (local T3 is online -> persists selfId="env-p62" on redeemJoinCode).
  let r62SyncRef!: ReturnType<typeof createNodeSync>;
  const p62SyncBeforeRestart = createNodeSync({
    botsRoot: p62.root, appDir: p62.appDir, vaultFile: p62.vaultFile, vaultKeyFile: p62.vaultKeyFile, sessionSecretFile: p62.sessionSecretFile,
    localEnvironmentId: async () => "env-p62",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p62Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(r62SyncRef)(url, init),
  });
  const { code: c62 } = await p62SyncBeforeRestart.createJoinCode();
  const redeemed62 = await p62SyncBeforeRestart.redeemJoinCode({ code: c62, id: "env-r62", label: "R62", url: "https://100.64.0.82" });
  // Simulate primary gateway restart while local T3 is completely unavailable (`localEnvironmentId` returns null)!
  const p62SyncAfterRestart = createNodeSync({
    botsRoot: p62.root, appDir: p62.appDir, vaultFile: p62.vaultFile, vaultKeyFile: p62.vaultKeyFile, sessionSecretFile: p62.sessionSecretFile,
    localEnvironmentId: async () => null,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p62Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(r62SyncRef)(url, init),
  });
  r62SyncRef = createNodeSync({
    botsRoot: r62.root, appDir: r62.appDir, vaultFile: r62.vaultFile, vaultKeyFile: r62.vaultKeyFile, sessionSecretFile: r62.sessionSecretFile,
    localEnvironmentId: async () => "env-r62",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r62Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(p62SyncAfterRestart)(url, init),
  });
  await mkdir(path.join(r62.appDir, "machines"), { recursive: true });
  await writeFile(path.join(r62.appDir, "machines", "cluster.json"), JSON.stringify({
    clusterId: redeemed62.clusterId,
    clusterToken: redeemed62.clusterToken,
    selfId: "env-r62",
    peers: [{ id: "env-p62", label: "P62", url: "https://100.64.0.10", lastSyncedAt: null, lastError: null, requirePrivate: true }],
  }, null, 2) + "\n");
  // Replica syncs its newer label edit (with stale thread ID) to the restarted primary during T3 outage!
  await r62SyncRef.syncAll();
  const p62After = await p62Bots.get("threebot");
  assert.equal(p62After?.label, "Renamed During Outage", "restarted primary adopts newer label");
  assert.equal(p62After?.mainThreadId, "thread-live-62", "restarted primary preserves live mainThreadId despite T3 outage");
  assert.equal(p62After?.placements?.["env-p62"]?.mainThreadId, "thread-live-62", "restarted primary preserves live placement despite T3 outage");

  // 63. Round 37 #1: v0.1.62 peer with an unprovisioned bot (`mainThreadId: null`, no active reservation) that
  //     cannot finish provisioning still receives label-only edits after the one-pass reservation guard!
  const p63 = await makeNode("node-r37-stucklabel-p-");
  t.after(() => rm(p63.root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(p63.root, "threebot", ".bot"), { recursive: true });
  await writeFile(path.join(p63.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Old 63", primary: true, projectId: "proj-p63", mainThreadId: "thread-p63", createdAt: "2026-01-01T00:00:00.000Z",
  }));
  await utimes(path.join(p63.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  const legacy63 = createLegacy0162Peer({
    "threebot/.bot/bot.json": {
      bytes: Buffer.from(JSON.stringify({
        name: "Threebot", label: "Old 63", primary: true, projectId: "proj-l63", mainThreadId: null, createdAt: "2026-01-01T00:00:00.000Z",
      })),
      mtimeMs: tOld.getTime(),
    },
  });
  const p63Bots = createMainBotRegistry({ botsRoot: p63.root, onBotChanged: async () => {} });
  const p63Sync = createNodeSync({
    botsRoot: p63.root, appDir: p63.appDir, vaultFile: p63.vaultFile, vaultKeyFile: p63.vaultKeyFile, sessionSecretFile: p63.sessionSecretFile,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p63Bots.applyExternal(write) : write(),
    fetcher: legacy63.fetcher,
  });
  const { code: c63 } = await p63Sync.createJoinCode();
  await p63Sync.redeemJoinCode({ code: c63, id: "env-legacy63", label: "Legacy 63", url: "https://100.64.0.83" });
  await p63Bots.save("threebot", { label: "Renamed 63" });
  await utimes(path.join(p63.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  // Pass 1 defers once; Pass 2 observes the legacy bot is still unchanged & unprovisioned and delivers the label edit!
  await p63Sync.syncAll();
  await legacy63.syncAgainstPatched(p63Sync);
  await p63Sync.syncAll();
  const l63After = JSON.parse(legacy63.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
  assert.equal(l63After.label, "Renamed 63", "stuck unprovisioned legacy peer receives label edit on follow-up sync");
  assert.equal(l63After.projectId, "proj-l63");
  assert.equal(l63After.mainThreadId, null);

  // 64. Round 37 #2: Pre-upgrade primary whose cluster.json has NO `selfId` yet starts patched gateway while
  //     local T3 is offline (`localEnvironmentId` returns null); a newer same-epoch label edit from a replica
  //     carrying stale bindings still preserves the primary's live `projectId`, `mainThreadId`, and `placements[self]`.
  const p64 = await makeNode("node-r37-preupgrade-p-");
  const r64 = await makeNode("node-r37-preupgrade-r-");
  t.after(() => Promise.all([
    rm(p64.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(r64.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(p64.root, "threebot", ".bot"), { recursive: true });
  await mkdir(path.join(r64.root, "threebot", ".bot"), { recursive: true });
  await mkdir(path.join(p64.appDir, "machines"), { recursive: true });
  await mkdir(path.join(r64.appDir, "machines"), { recursive: true });
  await writeFile(path.join(p64.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Before Upgrade", primary: true,
    activeEnvironmentId: "env-p64", projectId: "proj-live-64", mainThreadId: "thread-live-64", placementEpoch: 4,
    placements: { "env-p64": { environmentId: "env-p64", projectId: "proj-live-64", mainThreadId: "thread-live-64", role: "active", updatedAt: "2026-01-01T00:02:00.000Z" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await writeFile(path.join(r64.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Renamed On Replica", primary: true,
    activeEnvironmentId: "env-p64", projectId: "proj-stale-64", mainThreadId: "thread-stale-64", placementEpoch: 4,
    placements: { "env-p64": { environmentId: "env-p64", projectId: "proj-stale-64", mainThreadId: "thread-stale-64", role: "active", updatedAt: "2026-01-01T00:01:00.000Z" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await utimes(path.join(p64.root, "threebot", ".bot", "bot.json"), tOld, tOld);
  await utimes(path.join(r64.root, "threebot", ".bot", "bot.json"), tNew, tNew);
  // Pre-upgrade cluster.json on Primary has NO `selfId`!
  await writeFile(path.join(p64.appDir, "machines", "cluster.json"), JSON.stringify({
    clusterId: "c-64", clusterToken: "tok-64",
    peers: [{ id: "env-r64", label: "R64", url: "https://100.64.0.84", lastSyncedAt: null, lastError: null, requirePrivate: true }],
  }, null, 2) + "\n");
  await writeFile(path.join(r64.appDir, "machines", "cluster.json"), JSON.stringify({
    clusterId: "c-64", clusterToken: "tok-64", selfId: "env-r64",
    peers: [{ id: "env-p64", label: "P64", url: "https://100.64.0.10", lastSyncedAt: null, lastError: null, requirePrivate: true }],
  }, null, 2) + "\n");
  const p64Bots = createMainBotRegistry({ botsRoot: p64.root, onBotChanged: async () => {} });
  const r64Bots = createMainBotRegistry({ botsRoot: r64.root, onBotChanged: async () => {} });
  let p64SyncRef!: ReturnType<typeof createNodeSync>;
  let r64SyncRef!: ReturnType<typeof createNodeSync>;
  p64SyncRef = createNodeSync({
    botsRoot: p64.root, appDir: p64.appDir, vaultFile: p64.vaultFile, vaultKeyFile: p64.vaultKeyFile, sessionSecretFile: p64.sessionSecretFile,
    localEnvironmentId: async () => null,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p64Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(r64SyncRef)(url, init),
  });
  r64SyncRef = createNodeSync({
    botsRoot: r64.root, appDir: r64.appDir, vaultFile: r64.vaultFile, vaultKeyFile: r64.vaultKeyFile, sessionSecretFile: r64.sessionSecretFile,
    localEnvironmentId: async () => "env-r64",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r64Bots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(p64SyncRef)(url, init),
  });
  await r64SyncRef.syncAll();
  const p64After = await p64Bots.get("threebot");
  assert.equal(p64After?.label, "Renamed On Replica");
  assert.equal(p64After?.projectId, "proj-live-64", "pre-upgrade primary keeps live projectId even on first boot with T3 offline");
  assert.equal(p64After?.mainThreadId, "thread-live-64", "pre-upgrade primary keeps live mainThreadId even on first boot with T3 offline");
  assert.equal(p64After?.placements?.["env-p64"]?.mainThreadId, "thread-live-64");

  // 64b. Round 38: Pre-upgrade node whose cluster.json lacks `selfId` while local T3 is offline, syncing a Bot
  //      whose active host is NOT in `cluster.json` `peers` but IS registered as a remote route (via
  //      `machines/environments.json` or `configuredRoutes` / `T3_ENVIRONMENTS_FILE`), must NOT mistake the
  //      remote host for itself — it accepts the newer same-epoch bindings (`projectId`, `mainThreadId`, `placements`).
  const r64b = await makeNode("node-r38-remote-hosted-r-");
  const s64b = await makeNode("node-r38-remote-hosted-s-");
  t.after(() => Promise.all([
    rm(r64b.root, { recursive: true, force: true, maxRetries: 5 }),
    rm(s64b.root, { recursive: true, force: true, maxRetries: 5 }),
  ]));
  await mkdir(path.join(r64b.root, "threebot", ".bot"), { recursive: true });
  await mkdir(path.join(s64b.root, "threebot", ".bot"), { recursive: true });
  await mkdir(path.join(r64b.root, "helper", ".bot"), { recursive: true });
  await mkdir(path.join(s64b.root, "helper", ".bot"), { recursive: true });
  await mkdir(path.join(r64b.appDir, "machines"), { recursive: true });
  await mkdir(path.join(s64b.appDir, "machines"), { recursive: true });
  // `threebot` is hosted on `env-remote-paired` (registered in machines/environments.json).
  // `helper` is hosted on `env-remote-envfile` (registered via configuredRoutes / T3_ENVIRONMENTS_FILE).
  await writeFile(path.join(r64b.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Old Label", primary: true,
    activeEnvironmentId: "env-remote-paired", projectId: "proj-old-64b", mainThreadId: "thread-old-64b", placementEpoch: 4,
    placements: { "env-remote-paired": { projectId: "proj-old-64b", mainThreadId: "thread-old-64b" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await writeFile(path.join(s64b.root, "threebot", ".bot", "bot.json"), JSON.stringify({
    name: "Threebot", label: "Updated Label", primary: true,
    activeEnvironmentId: "env-remote-paired", projectId: "proj-new-64b", mainThreadId: "thread-new-64b", placementEpoch: 4,
    placements: { "env-remote-paired": { projectId: "proj-new-64b", mainThreadId: "thread-new-64b" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await writeFile(path.join(r64b.root, "helper", ".bot", "bot.json"), JSON.stringify({
    name: "Helper", label: "Old Helper",
    activeEnvironmentId: "env-remote-envfile", projectId: "proj-h-old", mainThreadId: "thread-h-old", placementEpoch: 2,
    placements: { "env-remote-envfile": { projectId: "proj-h-old", mainThreadId: "thread-h-old" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  await writeFile(path.join(s64b.root, "helper", ".bot", "bot.json"), JSON.stringify({
    name: "Helper", label: "New Helper",
    activeEnvironmentId: "env-remote-envfile", projectId: "proj-h-new", mainThreadId: "thread-h-new", placementEpoch: 2,
    placements: { "env-remote-envfile": { projectId: "proj-h-new", mainThreadId: "thread-h-new" } },
    createdAt: "2026-01-01T00:00:00.000Z",
  }, null, 2) + "\n");
  for (const slug of ["threebot", "helper"]) {
    await utimes(path.join(r64b.root, slug, ".bot", "bot.json"), tOld, tOld);
    await utimes(path.join(s64b.root, slug, ".bot", "bot.json"), tNew, tNew);
  }
  await writeFile(path.join(r64b.appDir, "machines", "environments.json"), JSON.stringify({
    "env-remote-paired": { baseUrl: "https://100.64.0.91:3773", tokenFile: "/tmp/fake.token" },
  }, null, 2) + "\n");
  await writeFile(path.join(r64b.appDir, "machines", "cluster.json"), JSON.stringify({
    clusterId: "c-64b", clusterToken: "tok-64b",
    peers: [{ id: "env-s64b", label: "S64b", url: "https://100.64.0.85", lastSyncedAt: null, lastError: null, requirePrivate: true }],
  }, null, 2) + "\n");
  await writeFile(path.join(s64b.appDir, "machines", "cluster.json"), JSON.stringify({
    clusterId: "c-64b", clusterToken: "tok-64b", selfId: "env-s64b",
    peers: [{ id: "env-r64b", label: "R64b", url: "https://100.64.0.11", lastSyncedAt: null, lastError: null, requirePrivate: true }],
  }, null, 2) + "\n");
  const r64bBots = createMainBotRegistry({ botsRoot: r64b.root, onBotChanged: async () => {} });
  const s64bBots = createMainBotRegistry({ botsRoot: s64b.root, onBotChanged: async () => {} });
  let r64bSyncRef!: ReturnType<typeof createNodeSync>;
  let s64bSyncRef!: ReturnType<typeof createNodeSync>;
  // First verify built-in default route lookup (machines/environments.json) when configuredRoutes is omitted:
  const r64bDefaultSync = createNodeSync({
    botsRoot: r64b.root, appDir: r64b.appDir, vaultFile: r64b.vaultFile, vaultKeyFile: r64b.vaultKeyFile, sessionSecretFile: r64b.sessionSecretFile,
    localEnvironmentId: async () => null,
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r64bBots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(s64bSyncRef)(url, init),
  });
  s64bSyncRef = createNodeSync({
    botsRoot: s64b.root, appDir: s64b.appDir, vaultFile: s64b.vaultFile, vaultKeyFile: s64b.vaultKeyFile, sessionSecretFile: s64b.sessionSecretFile,
    localEnvironmentId: async () => "env-s64b",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? s64bBots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(r64bDefaultSync)(url, init),
  });
  // Push only `threebot` first via direct incoming write against default route lookup (`machines/environments.json`).
  const s64bThreebotBytes = await readFile(path.join(s64b.root, "threebot", ".bot", "bot.json"));
  const appliedThreebot = await r64bDefaultSync.applyIncomingFile("threebot/.bot/bot.json", s64bThreebotBytes, tNew.getTime());
  assert.equal(appliedThreebot, true);
  const r64bThreebot = await r64bBots.get("threebot");
  assert.equal(r64bThreebot?.label, "Updated Label");
  assert.equal(r64bThreebot?.projectId, "proj-new-64b", "paired remote host in machines/environments.json is not mistaken for local host");
  assert.equal(r64bThreebot?.mainThreadId, "thread-new-64b");
  assert.equal(r64bThreebot?.placements?.["env-remote-paired"]?.mainThreadId, "thread-new-64b");
  // Next verify gateway-supplied `configuredRoutes` (covering T3_ENVIRONMENTS_FILE) on full peer sync:
  r64bSyncRef = createNodeSync({
    botsRoot: r64b.root, appDir: r64b.appDir, vaultFile: r64b.vaultFile, vaultKeyFile: r64b.vaultKeyFile, sessionSecretFile: r64b.sessionSecretFile,
    localEnvironmentId: async () => null,
    configuredRoutes: async () => ({
      ...JSON.parse(await readFile(path.join(r64b.appDir, "machines", "environments.json"), "utf8")),
      "env-remote-envfile": { baseUrl: "https://100.64.0.92:3773", tokenFile: "/tmp/envfile.token" },
    }),
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r64bBots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(s64bSyncRef)(url, init),
  });
  s64bSyncRef = createNodeSync({
    botsRoot: s64b.root, appDir: s64b.appDir, vaultFile: s64b.vaultFile, vaultKeyFile: s64b.vaultKeyFile, sessionSecretFile: s64b.sessionSecretFile,
    localEnvironmentId: async () => "env-s64b",
    applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? s64bBots.applyExternal(write) : write(),
    fetcher: (url, init) => clusterBridgeTo(r64bSyncRef)(url, init),
  });
  await s64bSyncRef.syncAll();
  const r64bHelper = await r64bBots.get("helper");
  assert.equal(r64bHelper?.label, "New Helper");
  assert.equal(r64bHelper?.projectId, "proj-h-new", "remote host from configuredRoutes/T3_ENVIRONMENTS_FILE is not mistaken for local host");
  assert.equal(r64bHelper?.mainThreadId, "thread-h-new");
  assert.equal(r64bHelper?.placements?.["env-remote-envfile"]?.mainThreadId, "thread-h-new");

  // 65. Round 39 #1: Patched node A has one v0.1.62 sync peer B and a remote T3 route to third host C.
  //     A has a newer same-epoch Bot record for C and B has an older record for C.
  //     A.syncAll() must NOT treat B as C's placement owner or write B's stale bindings back onto A!
  for (const legacyPeerId of ["env-legacy65", "100.64.0.86"] as const) {
    const a65 = await makeNode("node-r39-thirdhost-a-");
    t.after(() => rm(a65.root, { recursive: true, force: true, maxRetries: 5 }));
    await mkdir(path.join(a65.root, "threebot", ".bot"), { recursive: true });
    await mkdir(path.join(a65.appDir, "machines"), { recursive: true });
    await writeFile(path.join(a65.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "Live On C", primary: true,
      activeEnvironmentId: "env-host-c", projectId: "proj-c-live", mainThreadId: "thread-c-live", placementEpoch: 4,
      placements: { "env-host-c": { projectId: "proj-c-live", mainThreadId: "thread-c-live" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    await utimes(path.join(a65.root, "threebot", ".bot", "bot.json"), tNew, tNew);
    await writeFile(path.join(a65.appDir, "machines", "environments.json"), JSON.stringify({
      "env-host-c": { baseUrl: "https://100.64.0.99:3773", tokenFile: "/tmp/c.token" },
    }, null, 2) + "\n");
    const legacy65 = createLegacy0162Peer({
      "threebot/.bot/bot.json": {
        bytes: Buffer.from(JSON.stringify({
          name: "Threebot", label: "Stale On B", primary: true,
          activeEnvironmentId: "env-host-c", projectId: "proj-c-stale", mainThreadId: "thread-c-stale", placementEpoch: 4,
          placements: { "env-host-c": { projectId: "proj-c-stale", mainThreadId: "thread-c-stale" } },
          createdAt: "2026-01-01T00:00:00.000Z",
        }, null, 2) + "\n"),
        mtimeMs: tOld.getTime(),
        epoch: 4,
      },
    });
    const a65Bots = createMainBotRegistry({ botsRoot: a65.root, onBotChanged: async () => {} });
    const a65Sync = createNodeSync({
      botsRoot: a65.root, appDir: a65.appDir, vaultFile: a65.vaultFile, vaultKeyFile: a65.vaultKeyFile, sessionSecretFile: a65.sessionSecretFile,
      localEnvironmentId: async () => "env-a65",
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? a65Bots.applyExternal(write) : write(),
      fetcher: legacy65.fetcher,
    });
    const { code: c65 } = await a65Sync.createJoinCode();
    await a65Sync.redeemJoinCode({ code: c65, id: legacyPeerId, label: "Legacy B65", url: "https://100.64.0.86" });
    await a65Sync.syncAll();
    const a65After = await a65Bots.get("threebot");
    const b65After = JSON.parse(legacy65.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
    assert.equal(a65After?.projectId, "proj-c-live", `A preserves host C projectId (peerId=${legacyPeerId})`);
    assert.equal(a65After?.mainThreadId, "thread-c-live", `A preserves host C mainThreadId (peerId=${legacyPeerId})`);
    assert.equal(a65After?.placements?.["env-host-c"]?.mainThreadId, "thread-c-live");
    assert.equal(b65After.label, "Live On C", `B receives label update (peerId=${legacyPeerId})`);
    if (legacyPeerId === "env-legacy65") {
      assert.equal(b65After.projectId, "proj-c-live", `B with concrete peerId receives host C live projectId`);
      assert.equal(b65After.mainThreadId, "thread-c-live", `B with concrete peerId receives host C live mainThreadId`);
      assert.equal(b65After.placements?.["env-host-c"]?.mainThreadId, "thread-c-live");
    }
  }

  // 66. Round 39 #2: Persisted `selfId` in cluster.json must NOT block binding updates after switching to
  //     remote-only mode (`localEnvironmentId` omitted) OR configuring the former local environment as a remote route.
  for (const mode of ["remote-only", "routed-former-local"] as const) {
    const r66 = await makeNode(`node-r39-${mode}-`);
    t.after(() => rm(r66.root, { recursive: true, force: true, maxRetries: 5 }));
    await mkdir(path.join(r66.root, "threebot", ".bot"), { recursive: true });
    await mkdir(path.join(r66.appDir, "machines"), { recursive: true });
    await writeFile(path.join(r66.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "Old Label 66", primary: true,
      activeEnvironmentId: "env-former-local", projectId: "proj-old-66", mainThreadId: "thread-old-66", placementEpoch: 4,
      placements: { "env-former-local": { projectId: "proj-old-66", mainThreadId: "thread-old-66" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    await utimes(path.join(r66.root, "threebot", ".bot", "bot.json"), tOld, tOld);
    await writeFile(path.join(r66.appDir, "machines", "cluster.json"), JSON.stringify({
      clusterId: "c-66", clusterToken: "tok-66", selfId: "env-former-local",
      peers: [{ id: "env-peer66", label: "P66", url: "https://100.64.0.87", lastSyncedAt: null, lastError: null, requirePrivate: true }],
    }, null, 2) + "\n");
    await writeFile(path.join(r66.appDir, "machines", "environments.json"), JSON.stringify({
      "env-former-local": { baseUrl: "https://100.64.0.88:3773", tokenFile: "/tmp/former.token" },
    }, null, 2) + "\n");
    const r66Bots = createMainBotRegistry({ botsRoot: r66.root, onBotChanged: async () => {} });
    const r66Sync = createNodeSync({
      botsRoot: r66.root, appDir: r66.appDir, vaultFile: r66.vaultFile, vaultKeyFile: r66.vaultKeyFile, sessionSecretFile: r66.sessionSecretFile,
      ...(mode === "routed-former-local" ? { localEnvironmentId: async () => null } : {}),
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r66Bots.applyExternal(write) : write(),
    });
    const incoming66 = Buffer.from(JSON.stringify({
      name: "Threebot", label: "New Label 66", primary: true,
      activeEnvironmentId: "env-former-local", projectId: "proj-new-66", mainThreadId: "thread-new-66", placementEpoch: 4,
      placements: { "env-former-local": { projectId: "proj-new-66", mainThreadId: "thread-new-66" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const applied66 = await r66Sync.applyIncomingFile("threebot/.bot/bot.json", incoming66, tNew.getTime(), 4);
    assert.equal(applied66, true);
    const after66 = await r66Bots.get("threebot");
    assert.equal(after66?.label, "New Label 66", `${mode}: label updated`);
    assert.equal(after66?.projectId, "proj-new-66", `${mode}: projectId updated despite persisted selfId`);
    assert.equal(after66?.mainThreadId, "thread-new-66", `${mode}: mainThreadId updated despite persisted selfId`);
    assert.equal(after66?.placements?.["env-former-local"]?.mainThreadId, "thread-new-66");
  }

  // 67. Round 40 #1: Unknown-ID legacy peer (`peer.id = "local"` or hostname-only):
  //     (a) When the legacy peer owns the Bot (`peer.id = "local"`, no T3 route), a newer replica rename
  //         must preserve the legacy host's live thread binding and settle cleanly.
  //     (b) When the legacy peer and actual third host C share the same hostname on different ports,
  //         sync must NOT adopt the legacy peer's stale binding back onto the patched node.
  {
    const a67a = await makeNode("node-r40-legacy-local-id-");
    t.after(() => rm(a67a.root, { recursive: true, force: true, maxRetries: 5 }));
    await mkdir(path.join(a67a.root, "threebot", ".bot"), { recursive: true });
    await writeFile(path.join(a67a.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "Renamed On Replica 67a", primary: true,
      activeEnvironmentId: "env-legacy67a", projectId: "proj-67a", mainThreadId: "thread-stale-67a", placementEpoch: 4,
      placements: { "env-legacy67a": { projectId: "proj-67a", mainThreadId: "thread-stale-67a" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    await utimes(path.join(a67a.root, "threebot", ".bot", "bot.json"), tNew, tNew);
    const legacy67a = createLegacy0162Peer({
      "threebot/.bot/bot.json": {
        bytes: Buffer.from(JSON.stringify({
          name: "Threebot", label: "Old Label 67a", primary: true,
          activeEnvironmentId: "env-legacy67a", projectId: "proj-67a", mainThreadId: "thread-live-67a", placementEpoch: 4,
          placements: { "env-legacy67a": { projectId: "proj-67a", mainThreadId: "thread-live-67a" } },
          createdAt: "2026-01-01T00:00:00.000Z",
        }, null, 2) + "\n"),
        mtimeMs: tOld.getTime(),
        epoch: 4,
      },
    });
    const a67aBots = createMainBotRegistry({ botsRoot: a67a.root, onBotChanged: async () => {} });
    const a67aSync = createNodeSync({
      botsRoot: a67a.root, appDir: a67a.appDir, vaultFile: a67a.vaultFile, vaultKeyFile: a67a.vaultKeyFile, sessionSecretFile: a67a.sessionSecretFile,
      localEnvironmentId: async () => "env-a67a",
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? a67aBots.applyExternal(write) : write(),
      fetcher: legacy67a.fetcher,
    });
    const { code: c67a } = await a67aSync.createJoinCode();
    await a67aSync.redeemJoinCode({ code: c67a, id: "local", label: "Legacy 67a", url: "https://100.64.0.89" });
    await a67aSync.syncAll();
    const l67aAfter = JSON.parse(legacy67a.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
    assert.equal(l67aAfter.label, "Renamed On Replica 67a");
    assert.equal(l67aAfter.mainThreadId, "thread-live-67a", "legacy host with peer.id=local keeps its live thread");
    assert.equal(l67aAfter.placements["env-legacy67a"].mainThreadId, "thread-live-67a");
    const settle67a = await a67aSync.syncAll();
    assert.equal(settle67a[0].pulled + settle67a[0].pushed, 0, "settles with zero transfers on retry");

    const a67b = await makeNode("node-r40-samehost-diffport-");
    t.after(() => rm(a67b.root, { recursive: true, force: true, maxRetries: 5 }));
    await mkdir(path.join(a67b.root, "threebot", ".bot"), { recursive: true });
    await mkdir(path.join(a67b.appDir, "machines"), { recursive: true });
    await writeFile(path.join(a67b.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "Live On C 67b", primary: true,
      activeEnvironmentId: "env-host-c-67b", projectId: "proj-c-live-67b", mainThreadId: "thread-c-live-67b", placementEpoch: 4,
      placements: { "env-host-c-67b": { projectId: "proj-c-live-67b", mainThreadId: "thread-c-live-67b" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    await utimes(path.join(a67b.root, "threebot", ".bot", "bot.json"), tNew, tNew);
    // Actual host C shares hostname 100.64.0.90 with legacy peer B, on a different port!
    await writeFile(path.join(a67b.appDir, "machines", "environments.json"), JSON.stringify({
      "env-host-c-67b": { baseUrl: "https://100.64.0.90:3775", tokenFile: "/tmp/c67b.token" },
    }, null, 2) + "\n");
    const legacy67b = createLegacy0162Peer({
      "threebot/.bot/bot.json": {
        bytes: Buffer.from(JSON.stringify({
          name: "Threebot", label: "Stale On B 67b", primary: true,
          activeEnvironmentId: "env-host-c-67b", projectId: "proj-c-stale-67b", mainThreadId: "thread-c-stale-67b", placementEpoch: 4,
          placements: { "env-host-c-67b": { projectId: "proj-c-stale-67b", mainThreadId: "thread-c-stale-67b" } },
          createdAt: "2026-01-01T00:00:00.000Z",
        }, null, 2) + "\n"),
        mtimeMs: tOld.getTime(),
        epoch: 4,
      },
    });
    const a67bBots = createMainBotRegistry({ botsRoot: a67b.root, onBotChanged: async () => {} });
    const a67bSync = createNodeSync({
      botsRoot: a67b.root, appDir: a67b.appDir, vaultFile: a67b.vaultFile, vaultKeyFile: a67b.vaultKeyFile, sessionSecretFile: a67b.sessionSecretFile,
      localEnvironmentId: async () => "env-a67b",
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? a67bBots.applyExternal(write) : write(),
      fetcher: legacy67b.fetcher,
    });
    const { code: c67b } = await a67bSync.createJoinCode();
    await a67bSync.redeemJoinCode({ code: c67b, id: "100.64.0.90", label: "Legacy B 67b", url: "https://100.64.0.90:3780" });
    await a67bSync.syncAll();
    const a67bAfter = await a67bBots.get("threebot");
    assert.equal(a67bAfter?.projectId, "proj-c-live-67b", "patched node never adopts stale binding from shared-hostname legacy peer");
    assert.equal(a67bAfter?.mainThreadId, "thread-c-live-67b");
    assert.equal(a67bAfter?.placements?.["env-host-c-67b"]?.mainThreadId, "thread-c-live-67b");
    const settle67b = await a67bSync.syncAll();
    assert.equal(settle67b[0].pulled + settle67b[0].pushed, 0, "settles with zero transfers on retry");
  }

  // 68. Round 40 #2 & Round 42 #2: Offline pre-upgrade replica with no persisted `selfId`, local T3 unavailable,
  //     and no configured T3 route must NEVER claim a remote placement (neither peer-hosted `env-p68` nor
  //     third-host `env-c68` relayed by `env-p68`) or overwrite the relay with stale bindings.
  for (const activeEnv68 of ["env-p68", "env-c68"] as const) {
    const r68 = await makeNode(`node-r40-offline-replica-r-${activeEnv68}-`);
    const p68 = await makeNode(`node-r40-offline-replica-p-${activeEnv68}-`);
    t.after(() => Promise.all([
      rm(r68.root, { recursive: true, force: true, maxRetries: 5 }),
      rm(p68.root, { recursive: true, force: true, maxRetries: 5 }),
    ]));
    await mkdir(path.join(r68.root, "threebot", ".bot"), { recursive: true });
    await mkdir(path.join(p68.root, "threebot", ".bot"), { recursive: true });
    await mkdir(path.join(r68.appDir, "machines"), { recursive: true });
    await mkdir(path.join(p68.appDir, "machines"), { recursive: true });
    await writeFile(path.join(r68.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "Old 68", primary: true,
      activeEnvironmentId: activeEnv68, projectId: "proj-old-68", mainThreadId: "thread-old-68", placementEpoch: 4,
      placements: { [activeEnv68]: { environmentId: activeEnv68, projectId: "proj-old-68", mainThreadId: "thread-old-68", role: "active", updatedAt: "2026-01-01T00:01:00.000Z" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    await writeFile(path.join(p68.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "New 68", primary: true,
      activeEnvironmentId: activeEnv68, projectId: "proj-new-68", mainThreadId: "thread-new-68", placementEpoch: 4,
      placements: { [activeEnv68]: { environmentId: activeEnv68, projectId: "proj-new-68", mainThreadId: "thread-new-68", role: "active", updatedAt: "2026-01-01T00:02:00.000Z" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    await writeFile(path.join(r68.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
    await writeFile(path.join(p68.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
    await utimes(path.join(r68.appDir, "main-bot.json"), tOld, tOld);
    await utimes(path.join(p68.appDir, "main-bot.json"), tOld, tOld);
    await utimes(path.join(r68.root, "threebot", ".bot", "bot.json"), tOld, tOld);
    await utimes(path.join(p68.root, "threebot", ".bot", "bot.json"), tNew, tNew);
    // Pre-upgrade replica has NO `selfId`, hostname-only peer entry, and NO `environments.json`!
    await writeFile(path.join(r68.appDir, "machines", "cluster.json"), JSON.stringify({
      clusterId: "c-68", clusterToken: "tok-68",
      peers: [{ id: "100.64.0.95", label: "P68", url: "https://100.64.0.95", lastSyncedAt: null, lastError: null, requirePrivate: true }],
    }, null, 2) + "\n");
    await writeFile(path.join(p68.appDir, "machines", "cluster.json"), JSON.stringify({
      clusterId: "c-68", clusterToken: "tok-68", selfId: "env-p68",
      peers: [{ id: "env-r68", label: "R68", url: "https://100.64.0.96", lastSyncedAt: null, lastError: null, requirePrivate: true }],
    }, null, 2) + "\n");
    const r68Bots = createMainBotRegistry({ botsRoot: r68.root, onBotChanged: async () => {} });
    const p68Bots = createMainBotRegistry({ botsRoot: p68.root, onBotChanged: async () => {} });
    let r68SyncRef!: ReturnType<typeof createNodeSync>;
    let p68SyncRef!: ReturnType<typeof createNodeSync>;
    r68SyncRef = createNodeSync({
      botsRoot: r68.root, appDir: r68.appDir, vaultFile: r68.vaultFile, vaultKeyFile: r68.vaultKeyFile, sessionSecretFile: r68.sessionSecretFile,
      localEnvironmentId: async () => null,
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r68Bots.applyExternal(write) : write(),
      fetcher: (url, init) => clusterBridgeTo(p68SyncRef)(url, init),
    });
    p68SyncRef = createNodeSync({
      botsRoot: p68.root, appDir: p68.appDir, vaultFile: p68.vaultFile, vaultKeyFile: p68.vaultKeyFile, sessionSecretFile: p68.sessionSecretFile,
      localEnvironmentId: async () => "env-p68",
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p68Bots.applyExternal(write) : write(),
      fetcher: (url, init) => clusterBridgeTo(r68SyncRef)(url, init),
    });
    await r68SyncRef.syncAll();
    const r68After = await r68Bots.get("threebot");
    const p68After = await p68Bots.get("threebot");
    assert.equal(r68After?.label, "New 68");
    assert.equal(r68After?.projectId, "proj-new-68", `${activeEnv68}: offline replica accepts live projectId`);
    assert.equal(r68After?.mainThreadId, "thread-new-68", `${activeEnv68}: offline replica accepts live mainThreadId`);
    assert.equal(r68After?.placements?.[activeEnv68]?.mainThreadId, "thread-new-68");
    assert.equal(p68After?.projectId, "proj-new-68", `${activeEnv68}: relay never loses live projectId`);
    assert.equal(p68After?.mainThreadId, "thread-new-68", `${activeEnv68}: relay never loses live mainThreadId`);
    const settleR68 = await r68SyncRef.syncAll();
    const settleP68 = await p68SyncRef.syncAll();
    assert.equal(settleR68[0].pulled + settleR68[0].pushed, 0, `${activeEnv68}: converges with zero transfers from replica`);
    assert.equal(settleP68[0].pulled + settleP68[0].pushed, 0, `${activeEnv68}: converges with zero transfers from relay`);
  }

  // 69. Round 41 #1 & Round 42 #1: Offline pre-upgrade active host with no persisted `selfId`, local T3 offline,
  //     and multiple hostname-only peers — EVEN when the replica is ALSO offline with no `selfId` — preserves
  //     its newer `placements[activeEnv]` binding across both push and pull when the replica renames the Bot
  //     via `mainBots.save` (which preserves the older `placements[activeEnv].updatedAt`), and converges cleanly!
  {
    for (const direction of ["replica-pushes", "host-pulls"] as const) {
      const p69 = await makeNode(`node-r42-both-offline-p-${direction}-`);
      const r69 = await makeNode(`node-r42-both-offline-r-${direction}-`);
      t.after(() => Promise.all([
        rm(p69.root, { recursive: true, force: true, maxRetries: 5 }),
        rm(r69.root, { recursive: true, force: true, maxRetries: 5 }),
      ]));
      await mkdir(path.join(p69.root, "threebot", ".bot"), { recursive: true });
      await mkdir(path.join(r69.root, "threebot", ".bot"), { recursive: true });
      await mkdir(path.join(p69.appDir, "machines"), { recursive: true });
      await mkdir(path.join(r69.appDir, "machines"), { recursive: true });
      // Host starts with newer placement binding (`00:02:00Z`), replica starts with older (`00:01:00Z`),
      // then replica renames the Bot via `mainBots.save` (bumping file mtime without changing placement `updatedAt`).
      await writeFile(path.join(p69.root, "threebot", ".bot", "bot.json"), JSON.stringify({
        name: "Threebot", label: "Before Rename 69", primary: true,
        activeEnvironmentId: "env-p69", projectId: "proj-live-69", mainThreadId: "thread-live-69", placementEpoch: 4,
        placements: { "env-p69": { environmentId: "env-p69", projectId: "proj-live-69", mainThreadId: "thread-live-69", role: "active", updatedAt: "2026-01-01T00:02:00.000Z" } },
        createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n");
      await writeFile(path.join(r69.root, "threebot", ".bot", "bot.json"), JSON.stringify({
        name: "Threebot", label: "Before Rename 69", primary: true,
        activeEnvironmentId: "env-p69", projectId: "proj-stale-69", mainThreadId: "thread-stale-69", placementEpoch: 4,
        placements: { "env-p69": { environmentId: "env-p69", projectId: "proj-stale-69", mainThreadId: "thread-stale-69", role: "active", updatedAt: "2026-01-01T00:01:00.000Z" } },
        createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n");
      await writeFile(path.join(p69.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
      await writeFile(path.join(r69.appDir, "main-bot.json"), JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
      await utimes(path.join(p69.appDir, "main-bot.json"), tOld, tOld);
      await utimes(path.join(r69.appDir, "main-bot.json"), tOld, tOld);
      await utimes(path.join(p69.root, "threebot", ".bot", "bot.json"), tOld, tOld);
      // Both host and replica have NO `selfId`, BOTH have local T3 offline, and host has 2 hostname-only peers!
      await writeFile(path.join(p69.appDir, "machines", "cluster.json"), JSON.stringify({
        clusterId: "c-69", clusterToken: "tok-69",
        peers: [
          { id: "100.64.0.97", label: "R69", url: "https://100.64.0.97", lastSyncedAt: null, lastError: null, requirePrivate: true },
          { id: "100.64.0.99", label: "Extra69", url: "https://100.64.0.99", lastSyncedAt: null, lastError: null, requirePrivate: true },
        ],
      }, null, 2) + "\n");
      await writeFile(path.join(r69.appDir, "machines", "cluster.json"), JSON.stringify({
        clusterId: "c-69", clusterToken: "tok-69",
        peers: [{ id: "100.64.0.98", label: "P69", url: "https://100.64.0.98", lastSyncedAt: null, lastError: null, requirePrivate: true }],
      }, null, 2) + "\n");
      const p69Bots = createMainBotRegistry({ botsRoot: p69.root, onBotChanged: async () => {} });
      const r69Bots = createMainBotRegistry({ botsRoot: r69.root, onBotChanged: async () => {} });
      await r69Bots.save("threebot", { label: "Renamed On Replica 69" });
      await utimes(path.join(r69.root, "threebot", ".bot", "bot.json"), tNew, tNew);
      let p69SyncRef!: ReturnType<typeof createNodeSync>;
      let r69SyncRef!: ReturnType<typeof createNodeSync>;
      p69SyncRef = createNodeSync({
        botsRoot: p69.root, appDir: p69.appDir, vaultFile: p69.vaultFile, vaultKeyFile: p69.vaultKeyFile, sessionSecretFile: p69.sessionSecretFile,
        localEnvironmentId: async () => null,
        applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p69Bots.applyExternal(write) : write(),
        fetcher: (url, init) => url.startsWith("https://100.64.0.97") ? clusterBridgeTo(r69SyncRef)(url, init) : Promise.reject(new Error("offline")),
      });
      r69SyncRef = createNodeSync({
        botsRoot: r69.root, appDir: r69.appDir, vaultFile: r69.vaultFile, vaultKeyFile: r69.vaultKeyFile, sessionSecretFile: r69.sessionSecretFile,
        localEnvironmentId: async () => null,
        applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? r69Bots.applyExternal(write) : write(),
        fetcher: (url, init) => clusterBridgeTo(p69SyncRef)(url, init),
      });
      if (direction === "replica-pushes") await r69SyncRef.syncAll();
      else await p69SyncRef.syncAll();
      const p69After = await p69Bots.get("threebot");
      assert.equal(p69After?.label, "Renamed On Replica 69", `${direction}: label updated`);
      assert.equal(p69After?.projectId, "proj-live-69", `${direction}: offline host keeps live projectId even when both nodes are offline`);
      assert.equal(p69After?.mainThreadId, "thread-live-69", `${direction}: offline host keeps live mainThreadId even when both nodes are offline`);
      assert.equal(p69After?.placements?.["env-p69"]?.mainThreadId, "thread-live-69");
      // Follow-up sync propagates merged (new label + live binding) back to replica and settles cleanly:
      await r69SyncRef.syncAll();
      const r69After = await r69Bots.get("threebot");
      assert.equal(r69After?.label, "Renamed On Replica 69");
      assert.equal(r69After?.projectId, "proj-live-69");
      assert.equal(r69After?.mainThreadId, "thread-live-69");
      const settle69 = await r69SyncRef.syncAll();
      assert.equal(settle69[0].pulled + settle69[0].pushed, 0, `${direction}: converges with zero transfers`);
    }
  }

  // 70. Round 41 #2: Legacy host (`peer.id = "local"`) reachable via two addresses (`127.0.0.1:3780` for
  //     Threebot vs `localhost:3775` for its T3 route) must NOT have its live thread overwritten on rename.
  {
    const a70 = await makeNode("node-r41-dual-addr-legacy-");
    t.after(() => rm(a70.root, { recursive: true, force: true, maxRetries: 5 }));
    await mkdir(path.join(a70.root, "threebot", ".bot"), { recursive: true });
    await mkdir(path.join(a70.appDir, "machines"), { recursive: true });
    await writeFile(path.join(a70.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "Renamed 70", primary: true,
      activeEnvironmentId: "env-legacy70", projectId: "proj-70", mainThreadId: "thread-stale-70", placementEpoch: 4,
      placements: { "env-legacy70": { projectId: "proj-70", mainThreadId: "thread-stale-70" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    await utimes(path.join(a70.root, "threebot", ".bot", "bot.json"), tNew, tNew);
    await writeFile(path.join(a70.appDir, "machines", "environments.json"), JSON.stringify({
      "env-legacy70": { baseUrl: "http://localhost:3775", tokenFile: "/tmp/l70.token" },
    }, null, 2) + "\n");
    const legacy70 = createLegacy0162Peer({
      "threebot/.bot/bot.json": {
        bytes: Buffer.from(JSON.stringify({
          name: "Threebot", label: "Old Label 70", primary: true,
          activeEnvironmentId: "env-legacy70", projectId: "proj-70", mainThreadId: "thread-live-70", placementEpoch: 4,
          placements: { "env-legacy70": { projectId: "proj-70", mainThreadId: "thread-live-70" } },
          createdAt: "2026-01-01T00:00:00.000Z",
        }, null, 2) + "\n"),
        mtimeMs: tOld.getTime(),
        epoch: 4,
      },
    });
    const a70Bots = createMainBotRegistry({ botsRoot: a70.root, onBotChanged: async () => {} });
    const a70Sync = createNodeSync({
      botsRoot: a70.root, appDir: a70.appDir, vaultFile: a70.vaultFile, vaultKeyFile: a70.vaultKeyFile, sessionSecretFile: a70.sessionSecretFile,
      localEnvironmentId: async () => "env-a70",
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? a70Bots.applyExternal(write) : write(),
      fetcher: legacy70.fetcher,
    });
    const { code: c70 } = await a70Sync.createJoinCode();
    await a70Sync.redeemJoinCode({ code: c70, id: "local", label: "Legacy 70", url: "http://127.0.0.1:3780" });
    await a70Sync.syncAll();
    const l70After = JSON.parse(legacy70.files["threebot/.bot/bot.json"].bytes.toString("utf8"));
    assert.equal(l70After.label, "Renamed 70");
    assert.equal(l70After.mainThreadId, "thread-live-70", "legacy host keeps live thread despite 127.0.0.1 vs localhost route");
    assert.equal(l70After.placements["env-legacy70"].mainThreadId, "thread-live-70");
    const settle70 = await a70Sync.syncAll();
    assert.equal(settle70[0].pulled + settle70[0].pushed, 0, "settles with zero transfers");
  }

  // 71. Round 43 #1: Pre-upgrade rebind on old registry (updated top-level projectId/mainThreadId while leaving
  //     placements[activeEnv] at its initial values & timestamp). Upgrade while local T3 is offline and selfId is
  //     absent, then apply a newer replica rename carrying the stale initial binding: host preserves its live
  //     rebound project/thread AND promotes placements[activeEnv] so the replica converges cleanly.
  {
    const p71 = await makeNode("node-r43-preupgrade-rebind-");
    t.after(() => rm(p71.root, { recursive: true, force: true, maxRetries: 5 }));
    await mkdir(path.join(p71.root, "threebot", ".bot"), { recursive: true });
    await mkdir(path.join(p71.appDir, "machines"), { recursive: true });
    await writeFile(path.join(p71.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "Before Rename 71", primary: true,
      activeEnvironmentId: "env-p71", projectId: "proj-rebound-71", mainThreadId: "thread-rebound-71", placementEpoch: 4,
      placements: { "env-p71": { environmentId: "env-p71", projectId: "proj-init-71", mainThreadId: "thread-init-71", role: "active", updatedAt: "2026-01-01T00:01:00.000Z" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    await utimes(path.join(p71.root, "threebot", ".bot", "bot.json"), tOld, tOld);
    await writeFile(path.join(p71.appDir, "machines", "cluster.json"), JSON.stringify({
      clusterId: "c-71", clusterToken: "tok-71",
      peers: [{ id: "100.64.0.101", label: "R71", url: "https://100.64.0.101", lastSyncedAt: null, lastError: null, requirePrivate: true }],
    }, null, 2) + "\n");
    const p71Bots = createMainBotRegistry({ botsRoot: p71.root, onBotChanged: async () => {} });
    const p71Sync = createNodeSync({
      botsRoot: p71.root, appDir: p71.appDir, vaultFile: p71.vaultFile, vaultKeyFile: p71.vaultKeyFile, sessionSecretFile: p71.sessionSecretFile,
      localEnvironmentId: async () => null,
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p71Bots.applyExternal(write) : write(),
    });
    const replicaRename71 = Buffer.from(JSON.stringify({
      name: "Threebot", label: "Renamed On Replica 71", primary: true,
      activeEnvironmentId: "env-p71", projectId: "proj-init-71", mainThreadId: "thread-init-71", placementEpoch: 4,
      placements: { "env-p71": { environmentId: "env-p71", projectId: "proj-init-71", mainThreadId: "thread-init-71", role: "active", updatedAt: "2026-01-01T00:01:00.000Z" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const applied71 = await p71Sync.applyIncomingFile("threebot/.bot/bot.json", replicaRename71, tNew.getTime(), 4);
    assert.equal(applied71, true);
    const after71 = await p71Bots.get("threebot");
    assert.equal(after71?.label, "Renamed On Replica 71");
    assert.equal(after71?.projectId, "proj-rebound-71", "offline host preserves pre-upgrade rebound projectId");
    assert.equal(after71?.mainThreadId, "thread-rebound-71", "offline host preserves pre-upgrade rebound mainThreadId");
    assert.equal(after71?.placements?.["env-p71"]?.mainThreadId, "thread-rebound-71", "promotes placement entry to rebound thread");
    assert.ok(Date.parse(after71?.placements?.["env-p71"]?.updatedAt ?? "") > Date.parse("2026-01-01T00:01:00.000Z"));
  }

  // 72. Round 43 #2: Legacy three-way merge branch (`preserveLocalProfileWithIncomingBindings`) must NOT overwrite
  //     a newer local placement binding when local T3 is unreachable and `selfId` is absent.
  {
    const p72 = await makeNode("node-r43-legacy-3way-");
    t.after(() => rm(p72.root, { recursive: true, force: true, maxRetries: 5 }));
    await mkdir(path.join(p72.root, "threebot", ".bot"), { recursive: true });
    await mkdir(path.join(p72.appDir, "machines"), { recursive: true });
    const base72 = JSON.stringify({
      name: "Threebot", label: "Base 72", primary: true,
      activeEnvironmentId: "env-p72", projectId: "proj-old-72", mainThreadId: "thread-old-72", placementEpoch: 4,
      placements: { "env-p72": { environmentId: "env-p72", projectId: "proj-old-72", mainThreadId: "thread-old-72", role: "active", updatedAt: "2026-01-01T00:01:00.000Z" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n";
    await writeFile(path.join(p72.root, "threebot", ".bot", "bot.json"), base72);
    await utimes(path.join(p72.root, "threebot", ".bot", "bot.json"), tOld, tOld);
    const p72Bots = createMainBotRegistry({ botsRoot: p72.root, onBotChanged: async () => {} });
    const p72Sync = createNodeSync({
      botsRoot: p72.root, appDir: p72.appDir, vaultFile: p72.vaultFile, vaultKeyFile: p72.vaultKeyFile, sessionSecretFile: p72.sessionSecretFile,
      localEnvironmentId: async () => null,
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p72Bots.applyExternal(write) : write(),
    });
    const { code: c72 } = await p72Sync.createJoinCode();
    // Record sync base hash on single peer during redeemJoinCode (no selfId persisted because T3 is offline).
    await p72Sync.redeemJoinCode({ code: c72, id: "env-legacy72", label: "Legacy 72", url: "https://100.64.0.102" });
    // Rename AND rebind on the patched host via `mainBots.save` (which updates placements[env-p72].updatedAt!).
    await p72Bots.save("threebot", { label: "Renamed 72", projectId: "proj-live-72", mainThreadId: "thread-live-72" });
    const t72Local = new Date(tOld.getTime() + 1_000);
    await utimes(path.join(p72.root, "threebot", ".bot", "bot.json"), t72Local, t72Local);
    // Apply a newer-mtime legacy PUT carrying the base profile and stale binding at the same epoch.
    const applied72 = await p72Sync.applyIncomingFile(
      "threebot/.bot/bot.json",
      Buffer.from(base72),
      tOld.getTime() + 2_000,
      4,
      { clientCapabilities: { portableBotJson: false, portableAgentsMd: false } },
    );
    assert.equal(applied72, false, "legacy 3-way merge rejects stale binding when local placement timestamp is newer");
    const after72 = await p72Bots.get("threebot");
    assert.equal(after72?.label, "Renamed 72");
    assert.equal(after72?.projectId, "proj-live-72");
    assert.equal(after72?.mainThreadId, "thread-live-72");
    assert.equal(after72?.placements?.["env-p72"]?.mainThreadId, "thread-live-72");
  }

  // 73. Round 46: `backdateStarterMainBot` must serialize on the Main Bot registry's writer queue (`applyFile`)
  //     and update mtime via fd-based `utimes` so a concurrent explicit `mainBots.select("ops")` during join
  //     bootstrap can never have its replacement `main-bot.json` backdated to `mtimeMs = 1`.
  {
    const j73 = await makeNode("node-r46-backdate-race-");
    t.after(() => rm(j73.root, { recursive: true, force: true, maxRetries: 5 }));
    const j73Bots = createMainBotRegistry({ botsRoot: j73.root, onBotChanged: async () => {} });
    await j73Bots.save("threebot", { name: "Threebot", label: "" }, { create: true });
    await j73Bots.save("ops", { name: "Ops", label: "Ops Bot" }, { create: true });
    const mainFile73 = path.join(j73.appDir, "main-bot.json");
    const starterMainMtime73 = (await stat(mainFile73)).mtimeMs;
    await mkdir(path.join(j73.appDir, "machines"), { recursive: true });
    await writeFile(path.join(j73.appDir, "machines", "cluster.json"), JSON.stringify({
      clusterId: "c-73", clusterToken: "tok-73",
      peers: [{
        id: "env-p73", label: "P73", url: "https://100.64.0.103",
        lastSyncedAt: null, lastError: null, requirePrivate: true, pendingBootstrap: true,
        pendingStarterMain: { slug: "threebot", mtimeMs: starterMainMtime73 },
      }],
    }, null, 2) + "\n");
    const appliedRels: string[] = [];
    let releasePause!: () => void;
    const paused = new Promise<void>((resolve) => { releasePause = resolve; });
    let hitMainBackdate!: () => void;
    const enteredMainBackdate = new Promise<void>((resolve) => { hitMainBackdate = resolve; });
    const j73Sync = createNodeSync({
      botsRoot: j73.root, appDir: j73.appDir, vaultFile: j73.vaultFile, vaultKeyFile: j73.vaultKeyFile, sessionSecretFile: j73.sessionSecretFile,
      applyFile: (rel, write) => {
        appliedRels.push(rel);
        if (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) {
          return j73Bots.applyExternal(async () => {
            if (rel === ".botapp/main-bot.json") {
              hitMainBackdate();
              await paused;
            }
            return write();
          });
        }
        return write();
      },
    });
    const primaryThreebot73 = Buffer.from(JSON.stringify({
      name: "Threebot", label: "Primary Threebot 73", createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const incomingBotPromise = j73Sync.applyIncomingFile("threebot/.bot/bot.json", primaryThreebot73, tOld.getTime(), 0, {
      incomingStarter: false,
    });
    await enteredMainBackdate;
    // Queue an explicit `select("ops")` while `backdateStarterMainBot` holds the registry writer queue:
    // because both serialize on `j73Bots`, `select("ops")` runs strictly AFTER the backdate finishes!
    const selectOpsPromise = j73Bots.select("ops");
    releasePause();
    assert.equal(await incomingBotPromise, true);
    await selectOpsPromise;
    assert.ok(appliedRels.includes(".botapp/main-bot.json"), "backdateStarterMainBot serialized through applyFile/mainBots.applyExternal");
    const mainMtimeAfterSelect = (await stat(mainFile73)).mtimeMs;
    assert.ok(mainMtimeAfterSelect > 1000, `explicit select('ops') keeps fresh mtime (${mainMtimeAfterSelect})`);
    // An older peer Main Bot update (`threebot`) must NOT overwrite the newer explicit `ops` selection!
    const olderPeerMain = Buffer.from(JSON.stringify({ slug: "threebot" }, null, 2) + "\n");
    const overwroteOps = await j73Sync.applyIncomingFile(".botapp/main-bot.json", olderPeerMain, tOld.getTime(), 1);
    assert.equal(overwroteOps, false, "older peer main-bot.json cannot overwrite explicit select('ops')");
    assert.equal((await j73Bots.list()).find((b) => b.primary)?.slug, "ops");
  }

  // 74. Round 47: Starter replacement must NEVER lower `AGENTS.md`'s on-disk mtime — keep the starter exception
  //     in conflict resolution (`supersededStarterAgents`) so:
  //     (a) an untouched starter `AGENTS.md` still advertises mtime 1 in manifest() and yields to older peer instructions;
  //     (b) a concurrent in-place edit on the same `AGENTS.md` inode keeps its real mtime and is NEVER overwritten
  //         by older peer instructions!
  {
    const j74 = await makeNode("node-r47-inplace-agents-");
    t.after(() => rm(j74.root, { recursive: true, force: true, maxRetries: 5 }));
    await mkdir(path.join(j74.root, "threebot", ".bot"), { recursive: true });
    await writeFile(path.join(j74.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const managedBlock74 = renderAgentsMd({ bot: { name: "Threebot", slug: "threebot" }, settings: {}, botsRoot: j74.root });
    const agentsFile74 = path.join(j74.root, "threebot", "AGENTS.md");
    await writeFile(agentsFile74, composeAgentsMd("", managedBlock74));
    await utimes(path.join(j74.root, "threebot", ".bot", "bot.json"), tNew, tNew);
    await utimes(agentsFile74, tNew, tNew);
    const initialAgentsMtime74 = (await stat(agentsFile74)).mtimeMs;
    const j74Bots = createMainBotRegistry({ botsRoot: j74.root, onBotChanged: async () => {} });
    const j74Sync = createNodeSync({
      botsRoot: j74.root, appDir: j74.appDir, vaultFile: j74.vaultFile, vaultKeyFile: j74.vaultKeyFile, sessionSecretFile: j74.sessionSecretFile,
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j74Bots.applyExternal(write) : write(),
    });
    const primaryThreebot74 = Buffer.from(JSON.stringify({
      name: "Threebot", label: "Primary 74", createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    // Replace colliding starter bot.json -> records supersededStarterAgents marker WITHOUT lowering on-disk mtime!
    assert.equal(await j74Sync.applyIncomingFile("threebot/.bot/bot.json", primaryThreebot74, tOld.getTime(), 0, { incomingStarter: false }), true);
    assert.equal((await stat(agentsFile74)).mtimeMs, initialAgentsMtime74, "on-disk AGENTS.md mtime is never lowered");
    const manifestBeforeEdit = await j74Sync.manifest();
    assert.equal(manifestBeforeEdit.find((e) => e.path === "threebot/AGENTS.md")?.mtimeMs, 1, "untouched superseded starter AGENTS.md advertises mtime 1");
    // Now perform an in-place edit on the exact same inode (using writeFile without rename)!
    const inPlaceEditedText = composeAgentsMd("Owner in-place edit 74", managedBlock74);
    await writeFile(agentsFile74, inPlaceEditedText);
    const editedMtime = (await stat(agentsFile74)).mtimeMs;
    assert.ok(editedMtime > tOld.getTime(), "in-place edit keeps real fresh mtime");
    // Manifest immediately reflects the real fresh mtime (marker no longer matches):
    const manifestAfterEdit = await j74Sync.manifest();
    assert.equal(Math.floor(manifestAfterEdit.find((e) => e.path === "threebot/AGENTS.md")?.mtimeMs ?? 0), Math.floor(editedMtime));
    // An older peer AGENTS.md update MUST be rejected and NEVER overwrite the in-place edit!
    const olderPeerAgents = Buffer.from("Older peer instructions 74\n");
    assert.equal(await j74Sync.applyIncomingFile("threebot/AGENTS.md", olderPeerAgents, tOld.getTime()), false);
    assert.match(await readFile(agentsFile74, "utf8"), /Owner in-place edit 74/);

    // 74b. Round 48, 51 #3 & 52: Even if a concurrent owner edit lands AFTER the final hash check, immediately
    //      before commit — whether via an in-place write OR via an atomic temp+rename save replacing the inode —
    //      moving the destination aside before `link()` preserves whatever inode was actually displaced, detects
    //      the mismatch, restores it atomically, cleans up `.sync.tmp`, and returns `false`!
    const j74b = await makeNode("node-r52-displaced-inode-agents-");
    t.after(() => rm(j74b.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    await mkdir(path.join(j74b.root, "threebot", ".bot"), { recursive: true });
    await mkdir(path.join(j74b.root, "gamma", ".bot"), { recursive: true });
    await mkdir(path.join(j74b.root, "epsilon", ".bot"), { recursive: true });
    await writeFile(path.join(j74b.root, "threebot", ".bot", "bot.json"), JSON.stringify({
      name: "Threebot", label: "", createdAt: "2026-06-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const managedBlock74b = renderAgentsMd({ bot: { name: "Threebot", slug: "threebot" }, settings: {}, botsRoot: j74b.root });
    const agentsFile74b = path.join(j74b.root, "threebot", "AGENTS.md");
    await writeFile(agentsFile74b, composeAgentsMd("", managedBlock74b));
    await utimes(path.join(j74b.root, "threebot", ".bot", "bot.json"), tNew, tNew);
    await utimes(agentsFile74b, tNew, tNew);
    const gammaManaged74b = renderAgentsMd({ bot: { name: "Gamma", slug: "gamma" }, settings: {}, botsRoot: j74b.root });
    const gammaAgents74b = path.join(j74b.root, "gamma", "AGENTS.md");
    await writeFile(gammaAgents74b, composeAgentsMd("Older local gamma 74b", gammaManaged74b));
    await utimes(gammaAgents74b, tOld, tOld);
    const epsManaged74b = renderAgentsMd({ bot: { name: "Epsilon", slug: "epsilon" }, settings: {}, botsRoot: j74b.root });
    const epsAgents74b = path.join(j74b.root, "epsilon", "AGENTS.md");
    await writeFile(epsAgents74b, composeAgentsMd("Older local epsilon 74b", epsManaged74b));
    await utimes(epsAgents74b, tOld, tOld);
    const j74bBots = createMainBotRegistry({ botsRoot: j74b.root, onBotChanged: async () => {} });
    let injectedStarterEdit = false;
    let injectedExistingEdit = false;
    let injectedAtomicRenameEdit = false;
    const j74bSync = createNodeSync({
      botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j74bBots.applyExternal(write) : write(),
      beforeCommit: async (rel) => {
        if (rel === "threebot/AGENTS.md" && !injectedStarterEdit) {
          injectedStarterEdit = true;
          await writeFile(agentsFile74b, composeAgentsMd("Concurrent mid-apply edit 74b", managedBlock74b));
        }
        if (rel === "gamma/AGENTS.md" && !injectedExistingEdit) {
          injectedExistingEdit = true;
          await writeFile(gammaAgents74b, composeAgentsMd("Concurrent owner edit right before rename 74b", gammaManaged74b));
        }
        if (rel === "epsilon/AGENTS.md" && !injectedAtomicRenameEdit) {
          injectedAtomicRenameEdit = true;
          const editorTmp = path.join(j74b.root, "epsilon", ".editor-atomic-save.tmp");
          await writeFile(editorTmp, composeAgentsMd("Concurrent atomic rename save 74b", epsManaged74b));
          await rename(editorTmp, epsAgents74b);
        }
      },
    });
    assert.equal(await j74bSync.applyIncomingFile("threebot/.bot/bot.json", primaryThreebot74, tOld.getTime(), 0, { incomingStarter: false }), true);
    const applied74b = await j74bSync.applyIncomingFile("threebot/AGENTS.md", olderPeerAgents, tOld.getTime());
    assert.equal(injectedStarterEdit, true);
    assert.equal(applied74b, false, "displaced-inode check restores concurrent in-place edit on starter");
    assert.match(await readFile(agentsFile74b, "utf8"), /Concurrent mid-apply edit 74b/);
    assert.deepEqual((await readdir(path.join(j74b.root, "threebot"))).filter((name) => name.includes(".sync.tmp")), []);
    // Newer peer copy applied to older existing `gamma/AGENTS.md`, with concurrent in-place edit right before commit:
    const newerPeerGamma = Buffer.from("Newer peer gamma instructions 74b\n");
    const appliedGamma74b = await j74bSync.applyIncomingFile("gamma/AGENTS.md", newerPeerGamma, tNew.getTime());
    assert.equal(injectedExistingEdit, true);
    assert.equal(appliedGamma74b, false, "displaced-inode check preserves concurrent in-place edit right before commit");
    assert.match(await readFile(gammaAgents74b, "utf8"), /Concurrent owner edit right before rename 74b/);
    assert.deepEqual((await readdir(path.join(j74b.root, "gamma"))).filter((name) => name.includes(".sync.tmp")), []);
    // Newer peer copy applied to older existing `epsilon/AGENTS.md`, with concurrent atomic temp+rename save right before commit:
    const appliedEps74b = await j74bSync.applyIncomingFile("epsilon/AGENTS.md", newerPeerGamma, tNew.getTime());
    assert.equal(injectedAtomicRenameEdit, true);
    assert.equal(appliedEps74b, false, "displaced-inode check preserves concurrent atomic-rename save right before commit");
    assert.match(await readFile(epsAgents74b, "utf8"), /Concurrent atomic rename save 74b/);
    assert.deepEqual((await readdir(path.join(j74b.root, "epsilon"))).filter((name) => name.includes(".sync.tmp")), []);
    // Round 53 #1: Two concurrent saves (Save #1 in beforeCommit, Save #2 arrives before restore link):
    // Save #2 remains untouched at AGENTS.md AND Save #1 is preserved in the displaced recovery file!
    await mkdir(path.join(j74b.root, "zeta", ".bot"), { recursive: true });
    const zetaManaged = renderAgentsMd({ bot: { name: "Zeta", slug: "zeta" }, settings: {}, botsRoot: j74b.root });
    const zetaAgents = path.join(j74b.root, "zeta", "AGENTS.md");
    await writeFile(zetaAgents, composeAgentsMd("Older zeta", zetaManaged));
    await utimes(zetaAgents, tOld, tOld);
    const j74bDualSaveSync = createNodeSync({
      botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
      beforeCommit: async () => {
        await writeFile(zetaAgents, composeAgentsMd("First concurrent save 74b", zetaManaged));
      },
      linkImpl: async (from, to) => {
        // Ignore the pre-displace probe link; inject Save #2 right before restore `link(aside, targetPath)`!
        if (to === zetaAgents) {
          await writeFile(zetaAgents, composeAgentsMd("Second concurrent save 74b", zetaManaged));
        }
        return link(from, to);
      },
    });
    const appliedZeta = await j74bDualSaveSync.applyIncomingFile("zeta/AGENTS.md", newerPeerGamma, tNew.getTime());
    assert.equal(appliedZeta, false);
    assert.match(await readFile(zetaAgents, "utf8"), /Second concurrent save 74b/, "second concurrent save is never overwritten");
    const zetaHistoryDir = path.join(j74b.root, "zeta", ".bot", "agents-history");
    const zetaHistory = await readdir(zetaHistoryDir);
    assert.equal(zetaHistory.length, 1, "first concurrent save is retained in .bot/agents-history/");
    assert.match(await readFile(path.join(zetaHistoryDir, zetaHistory[0]), "utf8"), /First concurrent save 74b/);
    assert.deepEqual((await readdir(path.join(j74b.root, "zeta"))).filter((name) => name.includes(".sync.tmp")), []);
    // Round 53 #1b: Owner save right after `link(tmp, targetPath)` publishes (when `aside` was already verified unchanged):
    // Because we never roll back after publishing, the post-publication save stays intact!
    await mkdir(path.join(j74b.root, "eta", ".bot"), { recursive: true });
    const etaManaged = renderAgentsMd({ bot: { name: "Eta", slug: "eta" }, settings: {}, botsRoot: j74b.root });
    const etaAgents = path.join(j74b.root, "eta", "AGENTS.md");
    await writeFile(etaAgents, composeAgentsMd("Older eta", etaManaged));
    await utimes(etaAgents, tOld, tOld);
    const j74bPostPubSync = createNodeSync({
      botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
      linkImpl: async (from, to) => {
        await link(from, to);
        if (to === etaAgents) {
          await writeFile(etaAgents, composeAgentsMd("Owner save right after publish 74b", etaManaged));
        }
      },
    });
    const appliedEta = await j74bPostPubSync.applyIncomingFile("eta/AGENTS.md", newerPeerGamma, tNew.getTime());
    assert.equal(appliedEta, true);
    assert.match(await readFile(etaAgents, "utf8"), /Owner save right after publish 74b/, "post-publication owner save is never rolled back");
    // Round 53 #2 & Round 54 #1: Unreadable (`chmod 000` -> EACCES) or oversized displaced file restores
    // `AGENTS.md` intact instead of throwing and leaving `AGENTS.md` missing!
    await mkdir(path.join(j74b.root, "theta", ".bot"), { recursive: true });
    const thetaManaged = renderAgentsMd({ bot: { name: "Theta", slug: "theta" }, settings: {}, botsRoot: j74b.root });
    const thetaAgents = path.join(j74b.root, "theta", "AGENTS.md");
    await writeFile(thetaAgents, composeAgentsMd("Older theta", thetaManaged));
    await utimes(thetaAgents, tOld, tOld);
    const j74bEaccesSync = createNodeSync({
      botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
      beforeCommit: async () => {
        await writeFile(thetaAgents, composeAgentsMd("Unreadable owner theta 74b", thetaManaged));
        if (process.platform !== "win32" && process.getuid?.() !== 0) {
          await chmod(thetaAgents, 0o000);
        }
      },
    });
    const appliedTheta = await j74bEaccesSync.applyIncomingFile("theta/AGENTS.md", newerPeerGamma, tNew.getTime());
    if (process.platform !== "win32") await chmod(thetaAgents, 0o600).catch(() => {});
    assert.equal(appliedTheta, false);
    assert.match(await readFile(thetaAgents, "utf8"), /Unreadable owner theta 74b/, "EACCES on displaced file routes through restore and keeps AGENTS.md in place");
    assert.deepEqual((await readdir(path.join(j74b.root, "theta"))).filter((name) => name.includes(".sync.tmp")), []);
    // Round 54 #2: Unsupported hard links (`ENOTSUP`) on an existing `AGENTS.md` abort BEFORE displacing it!
    await mkdir(path.join(j74b.root, "iota", ".bot"), { recursive: true });
    const iotaManaged = renderAgentsMd({ bot: { name: "Iota", slug: "iota" }, settings: {}, botsRoot: j74b.root });
    const iotaAgents = path.join(j74b.root, "iota", "AGENTS.md");
    await writeFile(iotaAgents, composeAgentsMd("Existing iota 74b", iotaManaged));
    await utimes(iotaAgents, tOld, tOld);
    const j74bNoLinkExistingSync = createNodeSync({
      botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
      linkImpl: async () => { throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }); },
    });
    const appliedIota = await j74bNoLinkExistingSync.applyIncomingFile("iota/AGENTS.md", newerPeerGamma, tNew.getTime());
    assert.equal(appliedIota, false);
    assert.match(await readFile(iotaAgents, "utf8"), /Existing iota 74b/, "ENOTSUP never displaces existing AGENTS.md");
    assert.deepEqual((await readdir(path.join(j74b.root, "iota"))).filter((name) => name.includes(".sync.tmp")), []);
    // Round 54 #3 & Round 55 #1: An editor holding an open `r+` descriptor to `AGENTS.md` flushes a save
    // either right before publication OR AFTER `applyIncomingFile` returns `true` -> because the displaced
    // inode is preserved at `.bot/agents-prev.md` instead of unlinked, the editor's save is NEVER lost!
    await mkdir(path.join(j74b.root, "kappa", ".bot"), { recursive: true });
    const kappaManaged = renderAgentsMd({ bot: { name: "Kappa", slug: "kappa" }, settings: {}, botsRoot: j74b.root });
    const kappaAgents = path.join(j74b.root, "kappa", "AGENTS.md");
    await writeFile(kappaAgents, composeAgentsMd("Older kappa 74b", kappaManaged));
    await utimes(kappaAgents, tOld, tOld);
    let editorFd: Awaited<ReturnType<typeof open>> | null = null;
    const j74bOpenFdSync = createNodeSync({
      botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
      beforeCommit: async () => {
        editorFd = await open(kappaAgents, "r+");
      },
      linkImpl: async (from, to) => {
        if (to === kappaAgents && editorFd) {
          await editorFd.truncate(0);
          await editorFd.write(composeAgentsMd("Open-fd editor save 74b", kappaManaged), 0, "utf8");
          await editorFd.close();
          editorFd = null;
        }
        return link(from, to);
      },
    });
    const appliedKappa = await j74bOpenFdSync.applyIncomingFile("kappa/AGENTS.md", newerPeerGamma, tNew.getTime());
    assert.equal(appliedKappa, false, "post-publish displaced check catches open-fd save and returns false");
    assert.match(await readFile(kappaAgents, "utf8"), /Open-fd editor save 74b/, "rollback restores open-fd save back to active AGENTS.md");
    const kappaHistoryDir = path.join(j74b.root, "kappa", ".bot", "agents-history");
    const kappaHistory = await readdir(kappaHistoryDir);
    assert.equal(kappaHistory.length, 2);
    const kappaHistoryContents = await Promise.all(kappaHistory.map((f) => readFile(path.join(kappaHistoryDir, f), "utf8")));
    assert.ok(kappaHistoryContents.some((c) => c.includes("Open-fd editor save 74b")));
    // Round 55 #1 & Round 56 #1: Keep the `r+` descriptor open across TWO newer peer syncs, then write/fsync/close
    // AFTER both syncs return `true` -> unique `.bot/agents-history/` entries keep the original inode linked!
    await mkdir(path.join(j74b.root, "kappa-after", ".bot"), { recursive: true });
    const kappaAfterManaged = renderAgentsMd({ bot: { name: "KappaAfter", slug: "kappa-after" }, settings: {}, botsRoot: j74b.root });
    const kappaAfterAgents = path.join(j74b.root, "kappa-after", "AGENTS.md");
    await writeFile(kappaAfterAgents, composeAgentsMd("Older kappa-after 74b", kappaAfterManaged));
    await utimes(kappaAfterAgents, tOld, tOld);
    const heldAfterFd = await open(kappaAfterAgents, "r+");
    try {
      const appliedKappaAfter1 = await j74bSync.applyIncomingFile("kappa-after/AGENTS.md", newerPeerGamma, tNew.getTime());
      assert.equal(appliedKappaAfter1, true);
      const appliedKappaAfter2 = await j74bSync.applyIncomingFile("kappa-after/AGENTS.md", Buffer.from("Second newer peer version 74b\n"), tNew.getTime() + 1_000);
      assert.equal(appliedKappaAfter2, true);
      await heldAfterFd.truncate(0);
      await heldAfterFd.write(composeAgentsMd("Post-two-syncs open-fd save 74b", kappaAfterManaged), 0, "utf8");
      await heldAfterFd.sync();
    } finally {
      await heldAfterFd.close();
    }
    const kappaAfterHistoryDir = path.join(j74b.root, "kappa-after", ".bot", "agents-history");
    const kappaAfterHistoryFiles = await readdir(kappaAfterHistoryDir);
    assert.equal(kappaAfterHistoryFiles.length, 2, "both displaced versions remain linked in .bot/agents-history/");
    const kappaAfterContents = await Promise.all(kappaAfterHistoryFiles.map((f) => readFile(path.join(kappaAfterHistoryDir, f), "utf8")));
    assert.ok(
      kappaAfterContents.some((text) => text.includes("Post-two-syncs open-fd save 74b")),
      "original open-fd inode stays linked and recoverable even after a second sync",
    );
    // Round 55 #2 & Round 56 #2: Interrupted sync (crash after `rename(AGENTS.md, *.displaced.sync.tmp)` before `link`):
    // BOTH `botWorkspace.refreshAllAgentsMd()` (startup refresh BEFORE `manifest()`) AND fresh `nodeSync.manifest()`
    // recover the displaced owner instructions intact instead of creating a blank `AGENTS.md`!
    await mkdir(path.join(j74b.root, "lambda", ".bot"), { recursive: true });
    await writeFile(path.join(j74b.root, "lambda", ".bot", "bot.json"), JSON.stringify({
      name: "Lambda", label: "Lambda 74b", createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const lambdaManaged = renderAgentsMd({ bot: { name: "Lambda", slug: "lambda" }, settings: {}, botsRoot: j74b.root });
    const lambdaAgents = path.join(j74b.root, "lambda", "AGENTS.md");
    const lambdaDisplaced = path.join(j74b.root, "lambda", "AGENTS.md.99999.deadbeef1234.displaced.sync.tmp");
    await writeFile(lambdaAgents, composeAgentsMd("Recovered before startup refresh 74b", lambdaManaged));
    // Round 57: keep an `r+` descriptor open from before displacement through startup `refreshAllAgentsMd()`,
    // then write, `fsync()`, and close -> recovered inode stays linked in `.bot/agents-history/`!
    const lambdaHeldFd = await open(lambdaAgents, "r+");
    try {
      await rename(lambdaAgents, lambdaDisplaced);
      const lambdaDb = createDatabase(path.join(j74b.appDir, "lambda.db"));
      const prevEnv74b = {
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        T3_STATE_DIR: process.env.T3_STATE_DIR,
        THREEBOT_ALLOW_GLOBAL_CONFIG: process.env.THREEBOT_ALLOW_GLOBAL_CONFIG,
      };
      const restoreEnv74b = () => {
        for (const [k, v] of Object.entries(prevEnv74b)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      };
      process.env.HOME = j74b.root;
      process.env.USERPROFILE = j74b.root;
      process.env.T3_STATE_DIR = path.join(j74b.root, "t3-state");
      process.env.THREEBOT_ALLOW_GLOBAL_CONFIG = "0";
      const lambdaWorkspace = createBotWorkspace({
        here: j74b.root,
        dataRoot: j74b.root,
        botsRoot: j74b.root,
        appDir: j74b.appDir,
        port: 3780,
        botMcpUrl: "http://127.0.0.1:3780/mcp",
        botMcpToken: "tok",
        vaultKeyFile: j74b.vaultKeyFile,
        db: lambdaDb,
        events: { emit: () => {} } as any,
        executorConfig: { active: "cloud", profile: null, profiles: { cloud: null, "self-hosted": null } },
        executorLabOn: async () => false,
        environmentPool: {} as any,
        projectsClient: {} as any,
        fileSnapshots: {} as any,
        mcpTokenBroker: createMcpTokenBroker(),
        requireLocalT3: () => {},
        localEnvironmentId: async () => null,
        shellThreads: async () => [],
        listMachines: async () => ({ machines: [], linksSupported: false }),
        getSettings: async () => ({}),
        settingsOrDefaults: async () => ({}),
        scheduleSync: () => {},
        recordAudit: () => {},
        runProvisionerNow: () => {},
      });
      try {
        await lambdaWorkspace.refreshAllAgentsMd();
      } finally {
        restoreEnv74b();
        lambdaDb.close();
      }
      assert.match(await readFile(lambdaAgents, "utf8"), /Recovered before startup refresh 74b/, "startup refreshAllAgentsMd recovers displaced AGENTS.md before writing");
      assert.deepEqual((await readdir(path.join(j74b.root, "lambda"))).filter((name) => name.includes(".sync.tmp")), []);
      await lambdaHeldFd.truncate(0);
      await lambdaHeldFd.write(composeAgentsMd("Post-recovery open-fd save 74b", lambdaManaged), 0, "utf8");
      await lambdaHeldFd.sync();
    } finally {
      await lambdaHeldFd.close();
    }
    const lambdaHistoryDir = path.join(j74b.root, "lambda", ".bot", "agents-history");
    const lambdaHistoryFiles = await readdir(lambdaHistoryDir);
    assert.ok(lambdaHistoryFiles.length >= 1, "recovered inode remains linked in .bot/agents-history/");
    const lambdaHistContents = await Promise.all(lambdaHistoryFiles.map((f) => readFile(path.join(lambdaHistoryDir, f), "utf8")));
    assert.ok(lambdaHistContents.some((c) => c.includes("Post-recovery open-fd save 74b")));
    // Round 58 #1: If `.bot/agents-history/` is read-only (0500), recovery still restores AGENTS.md AND
    // retains the displaced alias on disk rather than unlinking it!
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      await mkdir(path.join(j74b.root, "lambda-ro", ".bot", "agents-history"), { recursive: true });
      await writeFile(path.join(j74b.root, "lambda-ro", ".bot", "bot.json"), JSON.stringify({
        name: "LambdaRo", label: "LambdaRo 74b", createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n");
      const lambdaRoAgents = path.join(j74b.root, "lambda-ro", "AGENTS.md");
      const lambdaRoDisplaced = path.join(j74b.root, "lambda-ro", "AGENTS.md.99997.beefcafe1234.displaced.sync.tmp");
      const lambdaRoHistoryDir = path.join(j74b.root, "lambda-ro", ".bot", "agents-history");
      await writeFile(lambdaRoAgents, composeAgentsMd("Readonly history recovery 74b", lambdaManaged));
      const roHeldFd = await open(lambdaRoAgents, "r+");
      try {
        await rename(lambdaRoAgents, lambdaRoDisplaced);
        await chmod(lambdaRoHistoryDir, 0o500);
        const roSync = createNodeSync({
          botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
        });
        await roSync.manifest();
        assert.match(await readFile(lambdaRoAgents, "utf8"), /Readonly history recovery 74b/);
        // Displaced alias was NOT unlinked when archiving to 0500 history failed:
        await roHeldFd.truncate(0);
        await roHeldFd.write(composeAgentsMd("Post-ro-recovery open-fd save 74b", lambdaManaged), 0, "utf8");
        await roHeldFd.sync();
        assert.match(await readFile(lambdaRoDisplaced, "utf8"), /Post-ro-recovery open-fd save 74b/, "displaced alias stays linked when history rename fails");
      } finally {
        await roHeldFd.close();
        await chmod(lambdaRoHistoryDir, 0o700).catch(() => {});
      }
    }
    // Round 58 #2: Sync rollback after restoring `AGENTS.md` also archives the displaced alias into
    // `.bot/agents-history/` so a held `r+` fd survives a subsequent rewrite!
    await mkdir(path.join(j74b.root, "mu", ".bot"), { recursive: true });
    await writeFile(path.join(j74b.root, "mu", ".bot", "bot.json"), JSON.stringify({
      name: "Mu", label: "Mu 74b", createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const muManaged = renderAgentsMd({ bot: { name: "Mu", slug: "mu" }, settings: {}, botsRoot: j74b.root });
    const muAgents = path.join(j74b.root, "mu", "AGENTS.md");
    await writeFile(muAgents, composeAgentsMd("Initial mu 74b", muManaged));
    await utimes(muAgents, tOld, tOld);
    const muHeldFd = await open(muAgents, "r+");
    try {
      const muSync = createNodeSync({
        botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
        beforeCommit: async () => {
          await muHeldFd.truncate(0);
          await muHeldFd.write(composeAgentsMd("First rollback save 74b", muManaged), 0, "utf8");
          await muHeldFd.sync();
        },
      });
      const appliedMu = await muSync.applyIncomingFile("mu/AGENTS.md", newerPeerGamma, tNew.getTime());
      assert.equal(appliedMu, false);
      assert.match(await readFile(muAgents, "utf8"), /First rollback save 74b/);
      // Replace `mu/AGENTS.md` with a new inode (simulating startup refresh) then write again through `muHeldFd`:
      const muSwapTmp = path.join(j74b.root, "mu", ".mu-refresh.tmp");
      await writeFile(muSwapTmp, composeAgentsMd("First rollback save 74b", muManaged));
      await rename(muSwapTmp, muAgents);
      await muHeldFd.truncate(0);
      await muHeldFd.write(composeAgentsMd("Second post-rollback open-fd save 74b", muManaged), 0, "utf8");
      await muHeldFd.sync();
    } finally {
      await muHeldFd.close();
    }
    const muHistoryDir = path.join(j74b.root, "mu", ".bot", "agents-history");
    const muHistoryFiles = await readdir(muHistoryDir);
    assert.equal(muHistoryFiles.length, 1, "rollback restore archives displaced alias to .bot/agents-history/");
    assert.match(await readFile(path.join(muHistoryDir, muHistoryFiles[0]), "utf8"), /Second post-rollback open-fd save 74b/);
    // Also verify fresh nodeSync.manifest() recovery directly:
    await mkdir(path.join(j74b.root, "lambda-sync", ".bot"), { recursive: true });
    await writeFile(path.join(j74b.root, "lambda-sync", ".bot", "bot.json"), JSON.stringify({
      name: "LambdaSync", label: "LambdaSync 74b", createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const lambdaSyncAgents = path.join(j74b.root, "lambda-sync", "AGENTS.md");
    await writeFile(
      path.join(j74b.root, "lambda-sync", "AGENTS.md.99998.feedface1234.displaced.sync.tmp"),
      composeAgentsMd("Recovered before manifest 74b", lambdaManaged),
    );
    const freshSyncAfterCrash = createNodeSync({
      botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
    });
    const recoveredManifest = await freshSyncAfterCrash.manifest();
    assert.ok(recoveredManifest.some((e) => e.path === "lambda-sync/AGENTS.md"), "fresh instance recovers displaced AGENTS.md before manifest");
    assert.match(await readFile(lambdaSyncAgents, "utf8"), /Recovered before manifest 74b/);
    assert.deepEqual((await readdir(path.join(j74b.root, "lambda-sync"))).filter((name) => name.includes(".sync.tmp")), []);
    // Round 59: When rollback `link(aside, AGENTS.md)` fails with EIO (so AGENTS.md remains absent),
    // keep `aside` at `*.displaced.sync.tmp` rather than stranding it in `.bot/agents-history/`, so
    // recovery restores the owner's instructions once the filesystem is healthy (both rollback paths).
    for (const variant of ["rollback-after-edit", "publish-and-restore-eio"] as const) {
      const slug = variant === "rollback-after-edit" ? "nu-a" : "nu-b";
      await mkdir(path.join(j74b.root, slug, ".bot"), { recursive: true });
      await writeFile(path.join(j74b.root, slug, ".bot", "bot.json"), JSON.stringify({
        name: slug, label: `${slug} 74b`, createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n");
      const nuManaged = renderAgentsMd({ bot: { name: slug, slug }, settings: {}, botsRoot: j74b.root });
      const nuAgents = path.join(j74b.root, slug, "AGENTS.md");
      await writeFile(nuAgents, composeAgentsMd(`Original ${slug} 74b`, nuManaged));
      await utimes(nuAgents, tOld, tOld);
      const nuSync = createNodeSync({
        botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
        beforeCommit: variant === "rollback-after-edit"
          ? async () => {
              await writeFile(nuAgents, composeAgentsMd(`Owner edit ${slug} 74b`, nuManaged));
            }
          : undefined,
        linkImpl: async (existingPath, newPath) => {
          if (newPath.includes(".probe.sync.tmp")) {
            await link(existingPath, newPath);
            return;
          }
          const err = Object.assign(new Error("simulated EIO"), { code: "EIO" });
          throw err;
        },
      });
      if (variant === "rollback-after-edit") {
        const appliedNu = await nuSync.applyIncomingFile(`${slug}/AGENTS.md`, newerPeerGamma, tNew.getTime());
        assert.equal(appliedNu, false);
      } else {
        await assert.rejects(
          () => nuSync.applyIncomingFile(`${slug}/AGENTS.md`, newerPeerGamma, tNew.getTime()),
          (err: NodeJS.ErrnoException) => err.code === "EIO",
        );
      }
      // `AGENTS.md` is absent, `aside` stays at `*.displaced.sync.tmp`, and `.bot/agents-history/` is empty:
      assert.equal(await stat(nuAgents).catch(() => null), null);
      const nuDisplaced = (await readdir(path.join(j74b.root, slug))).filter((name) => /^AGENTS\.md\..+\.displaced\.sync\.tmp$/.test(name));
      assert.equal(nuDisplaced.length, 1, `${slug}: displaced file stays at recovery path after EIO rollback`);
      const nuHist = await readdir(path.join(j74b.root, slug, ".bot", "agents-history")).catch(() => []);
      assert.equal(nuHist.length, 0, `${slug}: failed rollback must not strand displaced file in agents-history`);
      // While recovery still fails (e.g. `link(aside, ...)` fails with EIO even if `link(tmp, ...)` would succeed),
      // a peer retry must NOT publish into the absent `AGENTS.md` slot and block recovery:
      const retryWhileBroken = createNodeSync({
        botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
        linkImpl: async (existingPath, newPath) => {
          if (existingPath.includes(".displaced.sync.tmp")) {
            throw Object.assign(new Error("simulated EIO on recovery"), { code: "EIO" });
          }
          await link(existingPath, newPath);
        },
      });
      assert.equal(
        await retryWhileBroken.applyIncomingFile(`${slug}/AGENTS.md`, newerPeerGamma, tNew.getTime()),
        false,
        `${slug}: peer retry must not publish over absent AGENTS.md while displaced file awaits recovery`,
      );
      assert.equal(await stat(nuAgents).catch(() => null), null);
      // Once filesystem is healthy, recovery restores the owner's instructions intact:
      const nuManifest = await freshSyncAfterCrash.manifest();
      assert.ok(nuManifest.some((e) => e.path === `${slug}/AGENTS.md`));
      const expectedNu = variant === "rollback-after-edit" ? `Owner edit ${slug} 74b` : `Original ${slug} 74b`;
      assert.match(await readFile(nuAgents, "utf8"), new RegExp(expectedNu));
    }
    // Round 60b: If an editor holding an open `r+` fd modifies the displaced inode during `link(tmp, AGENTS.md)`,
    // sync detects the post-publish change, verifies `AGENTS.md` is still the untouched published `tmp`, and
    // restores the owner's edited inode back to active `AGENTS.md` (while preserving a second post-publish writer
    // if one already updated `AGENTS.md`).
    for (const variant of ["restore-open-fd-edit", "preserve-second-writer"] as const) {
      const slug = variant === "restore-open-fd-edit" ? "xi-a" : "xi-b";
      await mkdir(path.join(j74b.root, slug, ".bot"), { recursive: true });
      await writeFile(path.join(j74b.root, slug, ".bot", "bot.json"), JSON.stringify({
        name: slug, label: `${slug} 74b`, createdAt: "2026-01-01T00:00:00.000Z",
      }, null, 2) + "\n");
      const xiManaged = renderAgentsMd({ bot: { name: slug, slug }, settings: {}, botsRoot: j74b.root });
      const xiAgents = path.join(j74b.root, slug, "AGENTS.md");
      await writeFile(xiAgents, composeAgentsMd(`Initial ${slug} 74b`, xiManaged));
      await utimes(xiAgents, tOld, tOld);
      const xiFd = await open(xiAgents, "r+");
      let publishLinked = false;
      try {
        const xiSync = createNodeSync({
          botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
          linkImpl: async (existingPath, newPath) => {
            await link(existingPath, newPath);
            if (!publishLinked && newPath === xiAgents && !existingPath.includes(".displaced.sync.tmp")) {
              publishLinked = true;
              // Simulate an editor flushing an open `r+` save right during publication:
              await xiFd.truncate(0);
              await xiFd.write(composeAgentsMd(`Concurrent open-fd edit ${slug} 74b`, xiManaged), 0, "utf8");
              await xiFd.sync();
              if (variant === "preserve-second-writer") {
                // Simulate a second writer atomically saving a newer version right after publication:
                const secondTmp = path.join(j74b.root, slug, ".second-writer.tmp");
                await writeFile(secondTmp, composeAgentsMd(`Second writer save ${slug} 74b`, xiManaged));
                await rename(secondTmp, xiAgents);
              }
            }
          },
        });
        const appliedXi = await xiSync.applyIncomingFile(`${slug}/AGENTS.md`, newerPeerGamma, tNew.getTime());
        assert.equal(appliedXi, false);
        if (variant === "restore-open-fd-edit") {
          assert.match(await readFile(xiAgents, "utf8"), new RegExp(`Concurrent open-fd edit ${slug} 74b`), "post-publish undo restores concurrent open-fd edit to active AGENTS.md");
          const xiManifest = await xiSync.manifest();
          const xiEntry = xiManifest.find((e) => e.path === `${slug}/AGENTS.md`);
          assert.ok(xiEntry);
          const xiServed = await xiSync.readSyncFile(`${slug}/AGENTS.md`);
          assert.match(xiServed!.bytes.toString("utf8"), new RegExp(`Concurrent open-fd edit ${slug} 74b`));
        } else {
          assert.match(await readFile(xiAgents, "utf8"), new RegExp(`Second writer save ${slug} 74b`), "second writer save stays active at AGENTS.md");
          const xiHistDir = path.join(j74b.root, slug, ".bot", "agents-history");
          const xiHistFiles = await readdir(xiHistDir);
          const histContents = await Promise.all(xiHistFiles.map((f) => readFile(path.join(xiHistDir, f), "utf8")));
          assert.ok(histContents.some((c) => c.includes(`Concurrent open-fd edit ${slug} 74b`)), "first open-fd edit is preserved in .bot/agents-history/");
        }
      } finally {
        await xiFd.close();
      }
    }
    // Round 61 #1: Late open-fd write to the newly published inode after rollback restores `aside` still lands
    // in `.bot/agents-history/` with nlink >= 1 (never unlinked):
    await mkdir(path.join(j74b.root, "xi-c", ".bot"), { recursive: true });
    await writeFile(path.join(j74b.root, "xi-c", ".bot", "bot.json"), JSON.stringify({
      name: "xi-c", label: "xi-c 74b", createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const xicManaged = renderAgentsMd({ bot: { name: "xi-c", slug: "xi-c" }, settings: {}, botsRoot: j74b.root });
    const xicAgents = path.join(j74b.root, "xi-c", "AGENTS.md");
    await writeFile(xicAgents, composeAgentsMd("Initial xi-c 74b", xicManaged));
    await utimes(xicAgents, tOld, tOld);
    const xicFirstFd = await open(xicAgents, "r+");
    const xicSecond: { fd: Awaited<ReturnType<typeof open>> | null } = { fd: null };
    let xicPublished = false;
    try {
      const xicSync = createNodeSync({
        botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
        linkImpl: async (existingPath, newPath) => {
          await link(existingPath, newPath);
          if (!xicPublished && newPath === xicAgents && !existingPath.includes(".displaced.sync.tmp")) {
            xicPublished = true;
            // Editor #2 opens the newly published AGENTS.md in `r+`, while Editor #1 writes to its displaced fd:
            xicSecond.fd = await open(xicAgents, "r+");
            await xicFirstFd.truncate(0);
            await xicFirstFd.write(composeAgentsMd("First open-fd edit xi-c 74b", xicManaged), 0, "utf8");
            await xicFirstFd.sync();
          }
        },
      });
      assert.equal(await xicSync.applyIncomingFile("xi-c/AGENTS.md", newerPeerGamma, tNew.getTime()), false);
      assert.match(await readFile(xicAgents, "utf8"), /First open-fd edit xi-c 74b/);
      assert.ok(xicSecond.fd);
      // Editor #2 writes and fsyncs AFTER rollback completed: inode must remain linked in `.bot/agents-history/`!
      await xicSecond.fd.truncate(0);
      await xicSecond.fd.write(composeAgentsMd("Late second-editor save xi-c 74b", xicManaged), 0, "utf8");
      await xicSecond.fd.sync();
      const xicSecondStat = await xicSecond.fd.stat();
      assert.ok(xicSecondStat.nlink >= 1, "published inode stays linked after rollback so late open-fd write survives");
    } finally {
      await xicFirstFd.close();
      if (xicSecond.fd) await xicSecond.fd.close();
    }
    const xicHistDir = path.join(j74b.root, "xi-c", ".bot", "agents-history");
    const xicHistContents = await Promise.all(
      (await readdir(xicHistDir)).map((f) => readFile(path.join(xicHistDir, f), "utf8")),
    );
    assert.ok(xicHistContents.some((c) => c.includes("Late second-editor save xi-c 74b")), "late second-editor save preserved in .bot/agents-history/");
    // Round 61 #2: Crash after moving a second writer's save to `*.displaced.sync.tmp` during rollback still
    // recovers the newer save to `AGENTS.md` on restart and archives the earlier displaced file into history:
    await mkdir(path.join(j74b.root, "xi-d", ".bot"), { recursive: true });
    await writeFile(path.join(j74b.root, "xi-d", ".bot", "bot.json"), JSON.stringify({
      name: "xi-d", label: "xi-d 74b", createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const xidManaged = renderAgentsMd({ bot: { name: "xi-d", slug: "xi-d" }, settings: {}, botsRoot: j74b.root });
    const xidAgents = path.join(j74b.root, "xi-d", "AGENTS.md");
    const xidFirstDisplaced = path.join(j74b.root, "xi-d", "AGENTS.md.99991.aaaa1111bbbb.displaced.sync.tmp");
    const xidSecondDisplaced = path.join(j74b.root, "xi-d", "AGENTS.md.99991.cccc2222dddd.displaced.sync.tmp");
    await writeFile(xidFirstDisplaced, composeAgentsMd("Earlier open-fd edit xi-d 74b", xidManaged));
    await utimes(xidFirstDisplaced, tOld, tOld);
    await writeFile(xidSecondDisplaced, composeAgentsMd("Newer second-writer save xi-d 74b", xidManaged));
    await utimes(xidSecondDisplaced, tNew, tNew);
    const xidManifest = await freshSyncAfterCrash.manifest();
    assert.ok(xidManifest.some((e) => e.path === "xi-d/AGENTS.md"));
    assert.match(await readFile(xidAgents, "utf8"), /Newer second-writer save xi-d 74b/, "restart recovery restores the newer displaced save to AGENTS.md");
    const xidHistContents = await Promise.all(
      (await readdir(path.join(j74b.root, "xi-d", ".bot", "agents-history"))).map((f) => readFile(path.join(j74b.root, "xi-d", ".bot", "agents-history", f), "utf8")),
    );
    assert.ok(xidHistContents.some((c) => c.includes("Earlier open-fd edit xi-d 74b")), "earlier displaced edit archived in .bot/agents-history/");
    assert.deepEqual((await readdir(path.join(j74b.root, "xi-d"))).filter((name) => name.includes(".sync.tmp")), []);
    // Round 62 #2: Crash after rollback rename with an untouched peer payload timestamped 2 minutes ahead
    // (`*.undo-<publishedSha>.displaced.sync.tmp`) must still recover the concurrent local owner save to `AGENTS.md`:
    await mkdir(path.join(j74b.root, "xi-e", ".bot"), { recursive: true });
    await writeFile(path.join(j74b.root, "xi-e", ".bot", "bot.json"), JSON.stringify({
      name: "xi-e", label: "xi-e 74b", createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const xieManaged = renderAgentsMd({ bot: { name: "xi-e", slug: "xi-e" }, settings: {}, botsRoot: j74b.root });
    const xieAgents = path.join(j74b.root, "xi-e", "AGENTS.md");
    const xiePeerBytes = Buffer.from(composeAgentsMd("Untouched future peer payload xi-e 74b", xieManaged), "utf8");
    const xiePeerSha = createHash("sha256").update(xiePeerBytes).digest("hex");
    const xieLocalDisplaced = path.join(j74b.root, "xi-e", "AGENTS.md.99992.aaaa1111bbbb.displaced.sync.tmp");
    const xieUndoPeerDisplaced = path.join(j74b.root, "xi-e", `AGENTS.md.99992.cccc2222dddd.undo-${xiePeerSha}.displaced.sync.tmp`);
    const tFuture = new Date(tNew.getTime() + 120_000);
    await writeFile(xieLocalDisplaced, composeAgentsMd("Concurrent local owner save xi-e 74b", xieManaged));
    await utimes(xieLocalDisplaced, tOld, tOld);
    await writeFile(xieUndoPeerDisplaced, xiePeerBytes);
    await utimes(xieUndoPeerDisplaced, tFuture, tFuture);
    const xieManifest = await freshSyncAfterCrash.manifest();
    assert.ok(xieManifest.some((e) => e.path === "xi-e/AGENTS.md"));
    assert.match(await readFile(xieAgents, "utf8"), /Concurrent local owner save xi-e 74b/, "restart recovery prefers real local save over untouched future-timestamped undo peer payload");
    assert.deepEqual((await readdir(path.join(j74b.root, "xi-e"))).filter((name) => name.includes(".sync.tmp")), []);
    // Round 62 #1: Post-sync managed-block refresh through the real workspace writer (`writeAgentsMd`) preserves
    // the displaced inode so an editor holding an open `r+` fd to the newly published `AGENTS.md` retains nlink >= 1
    // even when the managed block actually changes!
    await mkdir(path.join(j74b.root, "xi-f", ".bot"), { recursive: true });
    await writeFile(path.join(j74b.root, "xi-f", ".bot", "bot.json"), JSON.stringify({
      name: "XiF", label: "XiF 74b", createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const xifAgents = path.join(j74b.root, "xi-f", "AGENTS.md");
    await writeFile(xifAgents, composeAgentsMd("Initial xi-f 74b", renderAgentsMd({ bot: { name: "XiF", slug: "xi-f" }, settings: { userName: "OldOwner" }, botsRoot: j74b.root })));
    await utimes(xifAgents, tOld, tOld);
    const xifSavedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, T3_STATE_DIR: process.env.T3_STATE_DIR, THREEBOT_ALLOW_GLOBAL_CONFIG: process.env.THREEBOT_ALLOW_GLOBAL_CONFIG };
    const restoreXifEnv = () => {
      for (const [k, v] of Object.entries(xifSavedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    const xifFakeHome = path.join(j74b.root, ".fake-home-xif");
    await mkdir(xifFakeHome, { recursive: true });
    const xifDb = createDatabase(path.join(j74b.appDir, "xif-test.db"));
    const xifWorkspace = createBotWorkspace({
      here: j74b.root, dataRoot: j74b.root, botsRoot: j74b.root, appDir: j74b.appDir,
      port: 3780, botMcpUrl: "http://127.0.0.1:3780/mcp", botMcpToken: "tok",
      vaultKeyFile: j74b.vaultKeyFile, db: xifDb, events: { emit: () => {} } as any,
      executorConfig: { active: "cloud", profile: null, profiles: { cloud: null, "self-hosted": null } },
      executorLabOn: async () => false, environmentPool: {} as any, projectsClient: {} as any,
      fileSnapshots: {} as any, mcpTokenBroker: createMcpTokenBroker(), requireLocalT3: () => {},
      localEnvironmentId: async () => null, shellThreads: async () => [],
      listMachines: async () => ({ machines: [], linksSupported: false }),
      getSettings: async () => ({ userName: "NewOwner62" }), settingsOrDefaults: async () => ({ userName: "NewOwner62" }),
      scheduleSync: () => {}, recordAudit: () => {}, runProvisionerNow: () => {},
    });
    let xifHeldFd: Awaited<ReturnType<typeof open>> | null = null;
    try {
      process.env.HOME = xifFakeHome;
      process.env.USERPROFILE = xifFakeHome;
      process.env.T3_STATE_DIR = path.join(xifFakeHome, ".t3");
      process.env.THREEBOT_ALLOW_GLOBAL_CONFIG = "0";
      const xifSync = createNodeSync({
        botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
      });
      assert.equal(await xifSync.applyIncomingFile("xi-f/AGENTS.md", Buffer.from("Synced peer text xi-f 62\n"), tNew.getTime()), true);
      // Editor opens the newly published AGENTS.md BEFORE post-sync managed-block refresh runs:
      xifHeldFd = await open(xifAgents, "r+");
      const xifBots = await xifWorkspace.rosterBots();
      const xifBot = xifBots.find((b) => b.slug === "xi-f")!;
      await xifWorkspace.writeAgentsMd(xifBot, { userName: "NewOwner62" });
      assert.match(await readFile(xifAgents, "utf8"), /NewOwner62/, "managed block actually changed during refresh");
      // Editor flushes a save through its open descriptor AFTER the managed refresh:
      await xifHeldFd.truncate(0);
      await xifHeldFd.write("Editor save after post-sync refresh xi-f 62\n", 0, "utf8");
      await xifHeldFd.sync();
      const xifFdStat = await xifHeldFd.stat();
      assert.ok(xifFdStat.nlink >= 1, "post-sync managed refresh keeps displaced inode linked");
    } finally {
      restoreXifEnv();
      if (xifHeldFd) await xifHeldFd.close();
      xifDb.close();
    }
    const xifHistContents = await Promise.all(
      (await readdir(path.join(j74b.root, "xi-f", ".bot", "agents-history"))).map((f) => readFile(path.join(j74b.root, "xi-f", ".bot", "agents-history", f), "utf8")),
    );
    assert.ok(xifHistContents.some((c) => c.includes("Editor save after post-sync refresh xi-f 62")), "editor save across post-sync managed refresh survives in .bot/agents-history/");
    // Round 63: Repeated managed-block / sync updates cap `.bot/agents-history/` (<= 32 files) while always
    // retaining the most recently archived file even if its displaced mtimeMs is old:
    await mkdir(path.join(j74b.root, "xi-g", ".bot"), { recursive: true });
    await writeFile(path.join(j74b.root, "xi-g", ".bot", "bot.json"), JSON.stringify({
      name: "XiG", label: "XiG 74b", createdAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const xigAgents = path.join(j74b.root, "xi-g", "AGENTS.md");
    const xigManaged = renderAgentsMd({ bot: { name: "XiG", slug: "xi-g" }, settings: {}, botsRoot: j74b.root });
    await writeFile(xigAgents, composeAgentsMd("Revision 0", xigManaged));
    await utimes(xigAgents, tOld, tOld);
    const xigSync = createNodeSync({
      botsRoot: j74b.root, appDir: j74b.appDir, vaultFile: j74b.vaultFile, vaultKeyFile: j74b.vaultKeyFile, sessionSecretFile: j74b.sessionSecretFile,
    });
    for (let i = 1; i <= 40; i += 1) {
      assert.equal(
        await xigSync.applyIncomingFile("xi-g/AGENTS.md", Buffer.from(`Revision ${i}\n`), tNew.getTime() + i * 1000),
        true,
      );
    }
    const xigHistDir = path.join(j74b.root, "xi-g", ".bot", "agents-history");
    const xigHistFiles = await readdir(xigHistDir);
    assert.ok(xigHistFiles.length <= 32, `agents-history stays capped at <= 32 files (got ${xigHistFiles.length})`);
    const xigHistContents = await Promise.all(xigHistFiles.map((f) => readFile(path.join(xigHistDir, f), "utf8")));
    assert.ok(xigHistContents.some((c) => c.includes("Revision 39")), "most recently displaced revision is retained");
    assert.ok(!xigHistContents.some((c) => c.includes("Revision 0")), "oldest revisions past the cap are pruned");
    // Round 61 #3 / Round 62: First post-upgrade sync with an existing v0.1.62 pairing (no saved `syncedAgentsHashes` yet)
    // must NOT let a newer managed-block rewrite with empty owner text on v0.1.62 erase local standing instructions:
    const p61 = await makeNode("node-r61-legacy-clear-");
    t.after(() => rm(p61.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    await mkdir(path.join(p61.root, "ops", ".bot"), { recursive: true });
    await writeFile(path.join(p61.root, "ops", ".bot", "bot.json"), JSON.stringify({
      name: "Ops", label: "Ops Bot", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const p61Managed = renderAgentsMd({ bot: { name: "Ops", slug: "ops" }, settings: {}, botsRoot: p61.root });
    await writeFile(path.join(p61.root, "ops", "AGENTS.md"), composeAgentsMd("Keep these patched standing instructions 61", p61Managed));
    await utimes(path.join(p61.root, "ops", "AGENTS.md"), tOld, tOld);
    const legacyBot61Bytes = Buffer.from(JSON.stringify({
      name: "Ops", label: "Ops Bot", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    }, null, 2) + "\n");
    const legacyEmptyManaged61 = Buffer.from(
      renderAgentsMd({ bot: { name: "Ops", slug: "ops" }, settings: {}, botsRoot: "/legacy/bots" }),
    );
    await mkdir(path.join(p61.appDir, "machines"), { recursive: true });
    await writeFile(path.join(p61.appDir, "machines", "cluster.json"), JSON.stringify({
      clusterId: "cluster-61",
      clusterToken: "tok-61",
      peers: [{ id: "legacy-61", label: "Legacy 61", url: "http://127.0.0.1:3780", lastSyncedAt: null, lastError: null }],
    }, null, 2) + "\n");
    let fetchedLegacyAgents61 = false;
    const p61Sync = createNodeSync({
      botsRoot: p61.root, appDir: p61.appDir, vaultFile: p61.vaultFile, vaultKeyFile: p61.vaultKeyFile, sessionSecretFile: p61.sessionSecretFile,
      fetcher: async (input, init) => {
        const url = new URL(input);
        if (url.pathname === "/api/cluster/manifest") {
          return new Response(JSON.stringify({
            clusterId: "cluster-61",
            files: [
              { path: "ops/.bot/bot.json", sha256: createHash("sha256").update(legacyBot61Bytes).digest("hex"), size: legacyBot61Bytes.length, mtimeMs: tOld.getTime() },
              { path: "ops/AGENTS.md", sha256: createHash("sha256").update(legacyEmptyManaged61).digest("hex"), size: legacyEmptyManaged61.length, mtimeMs: tNew.getTime() },
            ],
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.pathname === "/api/cluster/file" && (!init?.method || init.method === "GET")) {
          const p = url.searchParams.get("path");
          if (p === "ops/.bot/bot.json") return new Response(legacyBot61Bytes, { status: 200 });
          if (p === "ops/AGENTS.md") {
            fetchedLegacyAgents61 = true;
            return new Response(legacyEmptyManaged61, { status: 200 });
          }
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify({ ok: true, applied: true }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    await p61Sync.syncAll();
    assert.equal(fetchedLegacyAgents61, true, "fixture genuinely fetched legacy ops/AGENTS.md");
    assert.match(
      await readFile(path.join(p61.root, "ops", "AGENTS.md"), "utf8"),
      /Keep these patched standing instructions 61/,
      "first post-upgrade sync without saved owner hash must not let legacy empty managed rewrite clear standing instructions",
    );

    // 74c. Round 49, 50 & 51 #2: For an initially absent `AGENTS.md`, publish atomically via `link()` (no-replace):
    //      - If a concurrent writer creates a file (even > 10 MiB) immediately before the atomic commit syscall
    //        (after any absence check), kernel `EEXIST` aborts the write without overwriting it and cleans `.sync.tmp`.
    //      - If `link()` returns `ENOTSUP` (no hard-link support), fail safely without falling back to `rename()`.
    //      - If the destination stays absent, `link()` publishes it cleanly and removes `.sync.tmp`.
    const j74c = await makeNode("node-r50-atomic-link-agents-");
    t.after(() => rm(j74c.root, { recursive: true, force: true, maxRetries: 5 }));
    await mkdir(path.join(j74c.root, "alpha", ".bot"), { recursive: true });
    await mkdir(path.join(j74c.root, "beta", ".bot"), { recursive: true });
    await mkdir(path.join(j74c.root, "delta", ".bot"), { recursive: true });
    const agentsFile74c = path.join(j74c.root, "alpha", "AGENTS.md");
    const betaAgents74c = path.join(j74c.root, "beta", "AGENTS.md");
    const deltaAgents74c = path.join(j74c.root, "delta", "AGENTS.md");
    const oversizedBytes = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
    let createdOversizedInCommit = false;
    const j74cSync = createNodeSync({
      botsRoot: j74c.root, appDir: j74c.appDir, vaultFile: j74c.vaultFile, vaultKeyFile: j74c.vaultKeyFile, sessionSecretFile: j74c.sessionSecretFile,
      beforeCommit: async (rel) => {
        if (rel === "alpha/AGENTS.md" && !createdOversizedInCommit) {
          createdOversizedInCommit = true;
          await writeFile(agentsFile74c, oversizedBytes);
        }
      },
    });
    const applied74cConcurrent = await j74cSync.applyIncomingFile("alpha/AGENTS.md", olderPeerAgents, tOld.getTime());
    assert.equal(createdOversizedInCommit, true);
    assert.equal(applied74cConcurrent, false, "atomic link() rejects EEXIST without overwriting concurrent file");
    assert.equal((await stat(agentsFile74c)).size, oversizedBytes.length);
    const leftTmp74c = (await readdir(path.join(j74c.root, "alpha"))).filter((name) => name.includes(".sync.tmp"));
    assert.deepEqual(leftTmp74c, [], "aborted commit cleans up .sync.tmp");
    // Pre-existing oversized local file must also not be overwritten on a subsequent incoming apply:
    const applied74cExisting = await j74cSync.applyIncomingFile("alpha/AGENTS.md", olderPeerAgents, Date.now());
    assert.equal(applied74cExisting, false, "existing oversized local AGENTS.md is never treated as absent");
    assert.equal((await stat(agentsFile74c)).size, oversizedBytes.length);
    // Positive path: genuinely absent `beta/AGENTS.md` publishes via `link()` and cleans up `.sync.tmp`:
    const applied74cAbsent = await j74cSync.applyIncomingFile("beta/AGENTS.md", olderPeerAgents, tOld.getTime());
    assert.equal(applied74cAbsent, true);
    assert.equal(await readFile(betaAgents74c, "utf8"), "Older peer instructions 74\n");
    const leftTmpBeta74c = (await readdir(path.join(j74c.root, "beta"))).filter((name) => name.includes(".sync.tmp"));
    assert.deepEqual(leftTmpBeta74c, [], "committed link() cleans up .sync.tmp");
    // ENOTSUP path: when `link()` is unsupported, never fall back to a replacing `rename()`!
    const j74cNoLinkSync = createNodeSync({
      botsRoot: j74c.root, appDir: j74c.appDir, vaultFile: j74c.vaultFile, vaultKeyFile: j74c.vaultKeyFile, sessionSecretFile: j74c.sessionSecretFile,
      linkImpl: async () => {
        await writeFile(deltaAgents74c, oversizedBytes);
        throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" });
      },
    });
    const applied74cEnotsup = await j74cNoLinkSync.applyIncomingFile("delta/AGENTS.md", olderPeerAgents, tOld.getTime());
    assert.equal(applied74cEnotsup, false, "ENOTSUP fails safely without overwriting newly created file via rename");
    assert.equal((await stat(deltaAgents74c)).size, oversizedBytes.length);
    assert.deepEqual((await readdir(path.join(j74c.root, "delta"))).filter((name) => name.includes(".sync.tmp")), []);
  }

  // 75. Round 51 #1: Primary's only Bot is `alpha` (blank label, automatic selection) and joiner's only Bot is
  //     `beta` (custom label, automatic selection). Joining MUST honor the primary's non-colliding `alpha`
  //     selection rather than treating it as a remote starter and letting `beta` win on hash tie!
  {
    const p75 = await makeNode("node-r51-blank-primary-p-");
    const j75 = await makeNode("node-r51-blank-primary-j-");
    t.after(() => Promise.all([
      rm(p75.root, { recursive: true, force: true, maxRetries: 5 }),
      rm(j75.root, { recursive: true, force: true, maxRetries: 5 }),
    ]));
    const p75Bots = createMainBotRegistry({ botsRoot: p75.root, onBotChanged: async () => {} });
    const j75Bots = createMainBotRegistry({ botsRoot: j75.root, onBotChanged: async () => {} });
    await p75Bots.save("alpha", { name: "Alpha", label: "" }, { create: true });
    await j75Bots.save("beta", { name: "Beta", label: "Custom Joiner Bot" }, { create: true });
    let p75SyncRef!: ReturnType<typeof createNodeSync>;
    let j75SyncRef!: ReturnType<typeof createNodeSync>;
    p75SyncRef = createNodeSync({
      botsRoot: p75.root, appDir: p75.appDir, vaultFile: p75.vaultFile, vaultKeyFile: p75.vaultKeyFile, sessionSecretFile: p75.sessionSecretFile,
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? p75Bots.applyExternal(write) : write(),
      fetcher: (url, init) => clusterBridgeTo(j75SyncRef)(url, init),
    });
    j75SyncRef = createNodeSync({
      botsRoot: j75.root, appDir: j75.appDir, vaultFile: j75.vaultFile, vaultKeyFile: j75.vaultKeyFile, sessionSecretFile: j75.sessionSecretFile,
      applyFile: (rel, write) => (rel === ".botapp/main-bot.json" || rel.endsWith("/.bot/bot.json")) ? j75Bots.applyExternal(write) : write(),
      fetcher: (url, init) => clusterBridgeTo(p75SyncRef)(url, init),
    });
    const { code: c75 } = await p75SyncRef.createJoinCode();
    await j75SyncRef.joinPeer({ peerUrl: "https://100.64.0.10", code: c75, self: { id: "env-j75", label: "J75", url: "https://100.64.0.105" } });
    assert.equal((await j75Bots.list()).find((b) => b.primary)?.slug, "alpha", "joiner adopts primary's non-colliding alpha Main Bot");
    await p75SyncRef.syncAll();
    assert.equal((await p75Bots.list()).find((b) => b.primary)?.slug, "alpha", "primary keeps alpha Main Bot after follow-up syncAll");
    assert.equal((await j75Bots.list()).find((b) => b.primary)?.slug, "alpha");
  }
});
