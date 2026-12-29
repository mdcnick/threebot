import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { selectUniqueBotByThread } from "./gateway-services.mts";
import { createVault } from "./vault.mts";
import { createBotTools, type BotToolsDeps, type BrowserTab, type ThreadLineage, type ToolResult } from "./vault-mcp.mts";

// A Bot delegates browser work: the child thread opens the tab under its own thread id. It may
// fill into that tab, on the login's site only, and no thread outside the Bot's tree may.

const PASSWORD = "hunter2-Sup3r$ecret";
const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("\n");

/** T3's thread tree: main-1 (Bot scout) > child-1 > grandchild-1; main-2 (Bot other) > child-2; stray has no Bot. */
const LINEAGE: Record<string, ThreadLineage> = {
  "main-1": { parentThreadId: null, rootThreadId: null },
  "child-1": { parentThreadId: "main-1", rootThreadId: "main-1" },
  "grandchild-1": { parentThreadId: "child-1", rootThreadId: null },
  "main-2": { parentThreadId: null, rootThreadId: null },
  "child-2": { parentThreadId: "main-2", rootThreadId: "main-2" },
  stray: { parentThreadId: null, rootThreadId: null },
  loop: { parentThreadId: "loop", rootThreadId: null },
};
const BOT_LIST: Array<{ slug: string; mainThreadId: string | null }> = [
  { slug: "scout", mainThreadId: "main-1" },
  { slug: "other", mainThreadId: "main-2" },
  { slug: "roamer", mainThreadId: "main-r" },
  { slug: "rover", mainThreadId: "main-r2" },
  { slug: "orphan", mainThreadId: null },
  { slug: "empty", mainThreadId: "" },
  { slug: "dup-a", mainThreadId: "main-dup" },
  { slug: "dup-b", mainThreadId: "main-dup" },
];
const MAIN_THREADS: Record<string, string | null> = {
  ...Object.fromEntries(BOT_LIST.map((b) => [b.slug, b.mainThreadId])),
  mismatch: "main-1",
};
const findUniqueBotByThread = async (id: string) => {
  const bot = selectUniqueBotByThread(BOT_LIST, id);
  return bot ? { slug: bot.slug } : null;
};
/** Remote machine's thread tree: unknown to local T3, only returned when queried via a remote Bot's main thread. */
const REMOTE: Record<string, ThreadLineage> = {
  "main-r": { parentThreadId: null, rootThreadId: null },
  "child-r": { parentThreadId: "main-r", rootThreadId: "main-r" },
  "grandchild-r": { parentThreadId: "child-r", rootThreadId: null },
  "main-r2": { parentThreadId: null, rootThreadId: null },
  "child-r2": { parentThreadId: "main-r2", rootThreadId: "main-r2" },
  "loop-r": { parentThreadId: "loop-r", rootThreadId: null },
};
const onMachines = async (id: string, via?: string): Promise<ThreadLineage | null> =>
  (via === "main-r" || via === "main-r2" ? REMOTE[id] : LINEAGE[id]) ?? null;

async function setup(
  tabsByThread: Record<string, BrowserTab[]>,
  opts: {
    lineage?: (id: string, via?: string) => Promise<ThreadLineage | null>;
    mainThreadOf?: (slug: string) => Promise<string | null>;
    findBotByThread?: (id: string) => Promise<{ slug: string } | null>;
  } = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-vault-delegated-"));
  const vault = createVault({ file: path.join(dir, "vault.json"), keyFile: path.join(dir, "vault.key") });
  const login = await vault.create({ type: "login", website: "https://github.com", username: "octo", password: PASSWORD });
  const typed: Parameters<BotToolsDeps["typeIntoTab"]>[0][] = [];
  const listed: Array<[string, string | undefined]> = [];
  const lineageCalls: Array<[string, string | undefined]> = [];
  const lineageFn = opts.lineage ?? (async (id: string) => LINEAGE[id] ?? null);
  const mainThreadOfFn = opts.mainThreadOf ?? (async (slug: string) => MAIN_THREADS[slug] ?? null);
  const findBotFn = opts.findBotByThread ?? findUniqueBotByThread;
  const tools = createBotTools({
    vault,
    findBotByThread: findBotFn,
    mainThreadOf: mainThreadOfFn,
    listTabs: async (threadId, via) => { listed.push([threadId, via]); return tabsByThread[threadId] ?? []; },
    typeIntoTab: async ({ confirmPage: _confirmPage, ...input }) => { typed.push(input); },
    threadLineage: async (id, via) => { lineageCalls.push([id, via]); return lineageFn(id, via); },
    secretsDir: path.join(dir, "t3-secrets"),
    tokenDir: path.join(dir, "bot-secrets"),
  });
  await tools.ready;
  return { tools, typed, listed, lineageCalls, loginId: login.id, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const scout = { botSlug: "scout", legacy: false };

test("a delegated child fills into its own tab on the login's site, passing the main thread or its own id", async () => {
  const t = await setup({ "child-1": [{ tabId: "tab-c", url: "https://github.com/login" }] });
  try {
    const viaMain = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "main-1", tabThreadId: "child-1", tabId: "tab-c" }, scout);
    assert.equal(viaMain.isError, undefined, textOf(viaMain));
    assert.deepEqual(JSON.parse(textOf(viaMain)), { filled: true, field: "password", site: "github.com", tabId: "tab-c" });
    const viaOwn = await t.tools.callTool("vault_fill_username", { loginId: t.loginId, threadId: "child-1" }, scout);
    assert.equal(viaOwn.isError, undefined, textOf(viaOwn));
    assert.ok(!textOf(viaMain).includes(PASSWORD));
    // The tab is looked up and typed into under the child's thread, on the Bot's machine.
    assert.deepEqual(t.listed, [["child-1", "main-1"], ["child-1", "main-1"]]);
    assert.deepEqual(t.typed, [
      { threadId: "child-1", tabId: "tab-c", text: PASSWORD, via: "main-1" },
      { threadId: "child-1", tabId: "tab-c", text: "octo", via: "main-1" },
    ]);
  } finally { await t.cleanup(); }
});

test("a thread a delegated child started again can fill too", async () => {
  const t = await setup({ "grandchild-1": [{ tabId: "tab-g", url: "https://github.com/session" }] });
  try {
    const result = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "main-1", tabThreadId: "grandchild-1" }, scout);
    assert.equal(result.isError, undefined, textOf(result));
    assert.deepEqual(t.typed.map((x) => x.threadId), ["grandchild-1"]);
  } finally { await t.cleanup(); }
});

test("a delegated child's tab on a lookalike domain is refused and nothing is typed", async () => {
  const t = await setup({ "child-1": [{ tabId: "tab-c", url: "https://github.com.evil.io/login" }] });
  try {
    for (const args of [{ threadId: "main-1", tabThreadId: "child-1" }, { threadId: "child-1" }]) {
      const result = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, tabId: "tab-c", ...args }, scout);
      assert.equal(result.isError, true);
      assert.match(textOf(result), /Refused: your tab is on github\.com\.evil\.io/);
      assert.ok(!textOf(result).includes(PASSWORD));
    }
    assert.equal(t.typed.length, 0);
  } finally { await t.cleanup(); }
});

test("an unrelated thread can't fill into its tab, nor into a Bot's delegated tab", async () => {
  const tabs = { stray: [{ tabId: "tab-s", url: "https://github.com/login" }], "child-2": [{ tabId: "tab-o", url: "https://github.com/login" }], loop: [{ tabId: "tab-l", url: "https://github.com/login" }] };
  const t = await setup(tabs);
  try {
    const attempts: Array<[Record<string, string>, typeof scout | undefined, RegExp]> = [
      // A thread with no Bot above it names itself as the tab's thread under scout's main thread.
      [{ threadId: "main-1", tabThreadId: "stray" }, scout, /isn't one your main conversation started/],
      // Another Bot's delegated thread, named under scout's main thread.
      [{ threadId: "main-1", tabThreadId: "child-2" }, scout, /isn't one your main conversation started/],
      // Another Bot's main thread directly, with scout's token.
      [{ threadId: "main-2" }, scout, /belongs to another Bot/],
      // Another Bot's delegated thread passing its own id, with scout's token: fails closed without probing other's environment.
      [{ threadId: "child-2" }, scout, /isn't a Bot's main conversation or one it started/],
      // A thread with no Bot passing its own id, even on the legacy shared token.
      [{ threadId: "stray" }, undefined, /isn't a Bot's main conversation or one it started/],
      // A thread whose lineage loops never reaches the Bot.
      [{ threadId: "main-1", tabThreadId: "loop" }, scout, /isn't one your main conversation started/],
      // A thread T3 doesn't know.
      [{ threadId: "main-1", tabThreadId: "ghost" }, scout, /isn't one your main conversation started/],
    ];
    for (const [args, auth, message] of attempts) {
      const result = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, ...args }, auth);
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(textOf(result), message, JSON.stringify(args));
    }
    assert.equal(t.typed.length, 0, "nothing typed for an unrelated thread");
    assert.deepEqual(t.listed, [], "no other thread's tabs are even listed");
  } finally { await t.cleanup(); }
});

test("the main thread's own tab still fills, and a missing tab points at tabThreadId", async () => {
  const t = await setup({ "main-1": [{ tabId: "tab-m", url: "https://github.com/login" }] });
  try {
    const ok = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "main-1" }, scout);
    assert.equal(ok.isError, undefined, textOf(ok));
    assert.deepEqual(t.typed, [{ threadId: "main-1", tabId: "tab-m", text: PASSWORD, via: "main-1" }]);
    const missing = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "main-1", tabId: "tab-c" }, scout);
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /pass that thread's id as tabThreadId/);
  } finally { await t.cleanup(); }
});

const roamer = { botSlug: "roamer", legacy: false };

test("a remote Bot's delegated child passing only its own id fills, looked up on the Bot's machine", async () => {
  const t = await setup(
    {
      "child-r": [{ tabId: "tab-rc", url: "https://github.com/login" }],
      "grandchild-r": [{ tabId: "tab-rg", url: "https://github.com/session" }],
    },
    { lineage: onMachines },
  );
  try {
    const childRes = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "child-r" }, roamer);
    assert.equal(childRes.isError, undefined, textOf(childRes));
    assert.ok(!textOf(childRes).includes(PASSWORD));
    const grandRes = await t.tools.callTool("vault_fill_username", { loginId: t.loginId, threadId: "grandchild-r" }, roamer);
    assert.equal(grandRes.isError, undefined, textOf(grandRes));
    assert.deepEqual(t.listed, [["child-r", "main-r"], ["grandchild-r", "main-r"]]);
    assert.deepEqual(t.typed, [
      { threadId: "child-r", tabId: "tab-rc", text: PASSWORD, via: "main-r" },
      { threadId: "grandchild-r", tabId: "tab-rg", text: "octo", via: "main-r" },
    ]);
    assert.ok(t.lineageCalls.length > 0);
    assert.ok(t.lineageCalls.every(([, via]) => via === "main-r"), JSON.stringify(t.lineageCalls));
  } finally { await t.cleanup(); }
});

test("a remote child's own id still fails closed without the right Bot behind the bearer", async () => {
  const t = await setup(
    {
      "child-1": [{ tabId: "tab-c1", url: "https://github.com/login" }],
      "child-r": [{ tabId: "tab-rc", url: "https://github.com/login" }],
      "child-r2": [{ tabId: "tab-r2", url: "https://github.com/login" }],
      "loop-r": [{ tabId: "tab-rl", url: "https://github.com/login" }],
      "child-dup": [{ tabId: "tab-d", url: "https://github.com/login" }],
      "main-dup": [{ tabId: "tab-dm", url: "https://github.com/login" }],
    },
    {
      lineage: async (id, via) => {
        if (via === "main-dup" && id === "child-dup") return { parentThreadId: "main-dup", rootThreadId: "main-dup" };
        return onMachines(id, via);
      },
      mainThreadOf: async (slug) => {
        if (slug === "exploding") throw new Error("bot store error: secret-internal-path");
        return MAIN_THREADS[slug] ?? null;
      },
    },
  );
  try {
    const attempts: Array<{
      args: Record<string, string>;
      auth: { botSlug: string | null; legacy: boolean } | undefined;
      message: RegExp;
      allowedVias: Array<string | undefined>;
    }> = [
      // Legacy shared bearer has no botSlug: queries local lineage only (no remote fan-out).
      { args: { threadId: "child-r" }, auth: undefined, message: /isn't a Bot's main conversation or one it started/, allowedVias: [undefined] },
      // Local Bot's bearer can't claim a remote Bot's child, and only queries its own main thread.
      { args: { threadId: "child-r" }, auth: scout, message: /isn't a Bot's main conversation or one it started/, allowedVias: ["main-1"] },
      // Another Bot's child on the same remote machine: only queries roamer's own main thread.
      { args: { threadId: "child-r2" }, auth: roamer, message: /isn't a Bot's main conversation or one it started/, allowedVias: ["main-r"] },
      // Looping lineage on the remote machine.
      { args: { threadId: "loop-r" }, auth: roamer, message: /isn't a Bot's main conversation or one it started/, allowedVias: ["main-r"] },
      // Unknown thread on the remote machine.
      { args: { threadId: "ghost-r" }, auth: roamer, message: /isn't a Bot's main conversation or one it started/, allowedVias: ["main-r"] },
      // Bot with null mainThreadId: zero lineage RPCs.
      { args: { threadId: "child-r" }, auth: { botSlug: "orphan", legacy: false }, message: /isn't a Bot's main conversation or one it started/, allowedVias: [] },
      // Bot with empty-string mainThreadId: zero lineage RPCs.
      { args: { threadId: "child-r" }, auth: { botSlug: "empty", legacy: false }, message: /isn't a Bot's main conversation or one it started/, allowedVias: [] },
      // Throwing mainThreadOf lookup: fails closed with distinct ownership error, no leak, zero lineage RPCs.
      { args: { threadId: "child-r" }, auth: { botSlug: "exploding", legacy: false }, message: /Couldn't verify your Bot's main thread/, allowedVias: [] },
      // Deleted or unknown Bot slug in bearer: zero lineage RPCs.
      { args: { threadId: "child-r" }, auth: { botSlug: "gone", legacy: false }, message: /isn't a Bot's main conversation or one it started/, allowedVias: [] },
      // Stale/mismatched mainThreadId pointing to a different Bot's slug: zero lineage RPCs.
      { args: { threadId: "child-1" }, auth: { botSlug: "mismatch", legacy: false }, message: /isn't a Bot's main conversation or one it started/, allowedVias: [] },
      // Ambiguous duplicate mainThreadId ownership (direct and delegated): distinct ownership error, zero lineage RPCs.
      { args: { threadId: "main-dup" }, auth: { botSlug: "dup-a", legacy: false }, message: /Couldn't verify which Bot owns that threadId/, allowedVias: [] },
      { args: { threadId: "child-dup" }, auth: { botSlug: "dup-a", legacy: false }, message: /Couldn't verify which Bot owns that threadId/, allowedVias: [] },
      // Own remote child thread id is valid, but tabThreadId points to another Bot's remote child.
      { args: { threadId: "child-r", tabThreadId: "child-r2" }, auth: roamer, message: /isn't one your main conversation started/, allowedVias: ["main-r"] },
      // Own remote child thread id is valid, but tabThreadId points to an unrelated local thread.
      { args: { threadId: "child-r", tabThreadId: "child-1" }, auth: roamer, message: /isn't one your main conversation started/, allowedVias: ["main-r"] },
      { args: { threadId: "child-r", tabThreadId: "stray" }, auth: roamer, message: /isn't one your main conversation started/, allowedVias: ["main-r"] },
    ];
    for (const { args, auth, message, allowedVias } of attempts) {
      const start = t.lineageCalls.length;
      const result = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, ...args }, auth);
      const calls = t.lineageCalls.slice(start);
      assert.equal(result.isError, true, JSON.stringify({ args, auth }));
      assert.match(textOf(result), message, JSON.stringify({ args, auth }));
      assert.ok(!textOf(result).includes("secret-internal-path"), JSON.stringify({ args, auth }));
      assert.ok(
        calls.every(([, via]) => allowedVias.includes(via)),
        `unexpected lineage destinations for ${JSON.stringify({ args, auth })}: ${JSON.stringify(calls)}`,
      );
      if (allowedVias.length === 0) assert.deepEqual(calls, [], JSON.stringify({ args, auth }));
    }
    assert.equal(t.typed.length, 0);
    assert.deepEqual(t.listed, []);
  } finally { await t.cleanup(); }
});

test("a remote child fails closed when the Bot's machine can't be reached", async () => {
  const t = await setup(
    { "child-r": [{ tabId: "tab-rc", url: "https://github.com/login" }] },
    {
      lineage: async (id, via) => {
        if (via === "main-r") throw new Error("remote T3 offline: secret-internal-host");
        return LINEAGE[id] ?? null;
      },
    },
  );
  try {
    const result = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "child-r" }, roamer);
    assert.equal(result.isError, true);
    assert.match(textOf(result), /isn't a Bot's main conversation or one it started/);
    assert.ok(!textOf(result).includes("secret-internal-host"));
    assert.deepEqual(t.lineageCalls, [["child-r", "main-r"]]);
    assert.equal(t.typed.length, 0);
    assert.deepEqual(t.listed, []);
  } finally { await t.cleanup(); }
});

test("a remote child's lookalike tab is refused and nothing is typed", async () => {
  const t = await setup(
    { "child-r": [{ tabId: "tab-rc", url: "https://github.com.evil.io/login" }] },
    { lineage: onMachines },
  );
  try {
    const result = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "child-r" }, roamer);
    assert.equal(result.isError, true);
    assert.match(textOf(result), /Refused: your tab is on github\.com\.evil\.io/);
    assert.ok(!textOf(result).includes(PASSWORD));
    assert.equal(t.typed.length, 0);
  } finally { await t.cleanup(); }
});

test("a throwing ownership lookup fails closed without leaking internal errors", async () => {
  const t = await setup(
    { "child-r": [{ tabId: "tab-rc", url: "https://github.com/login" }] },
    {
      lineage: onMachines,
      findBotByThread: async (id) => {
        if (id === "main-r") throw new Error("bot registry io failure: secret-internal-registry");
        return findUniqueBotByThread(id);
      },
    },
  );
  try {
    const result = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "child-r" }, roamer);
    assert.equal(result.isError, true);
    assert.match(textOf(result), /Couldn't verify which Bot owns that threadId/);
    assert.ok(!textOf(result).includes("secret-internal-registry"));
    assert.deepEqual(t.lineageCalls, []);
    const direct = await t.tools.callTool("vault_fill_password", { loginId: t.loginId, threadId: "main-r" }, roamer);
    assert.equal(direct.isError, true);
    assert.match(textOf(direct), /Couldn't verify which Bot owns that threadId/);
    assert.ok(!textOf(direct).includes("secret-internal-registry"));
    assert.deepEqual(t.lineageCalls, []);
    assert.equal(t.typed.length, 0);
    assert.deepEqual(t.listed, []);
  } finally { await t.cleanup(); }
});
