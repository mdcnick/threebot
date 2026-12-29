// The gateway's heavy paths: the roster on disk, conversation previews on several machines, and SQLite.
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { roster } from "./fixtures.mts";
import type { Case } from "./worker.mts";

export async function serverCases(root: string): Promise<{ cases: Case[]; close: () => Promise<void> }> {
  const load = (file: string) => import(pathToFileURL(path.join(root, "server", file)).href);
  const [{ createMainBotRegistry }, { createBotPolicyStore }, { createThreadPreviews }, { createBotEnvironments }, { createDatabase }] = await Promise.all(
    ["main-bot.mts", "bot-policy.mts", "thread-meta.mts", "bot-environments.mts", "db.mts"].map(load));
  const home = await mkdtemp(path.join(tmpdir(), "threebot-bench-"));
  const cases: Case[] = [];

  for (const [count, machines] of [[20, 1], [80, 4]]) {
    const botsRoot = path.join(home, `bots-${count}`);
    const environment = (index: number) => (index % machines ? `machine-${index % machines}` : "local");
    const { bots } = roster(count, count);
    const still = new Date(Date.now() - 60_000);
    for (const [index, bot] of bots.entries()) {
      const file = path.join(botsRoot, bot.slug, ".bot", "bot.json");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ ...bot, activeEnvironmentId: environment(index) }));
      // Settled files, as on a gateway that has been up for a while: the registry trusts their stamps.
      await utimes(file, still, still);
    }
    const registry = createMainBotRegistry({ botsRoot });
    const policy = createBotPolicyStore({ file: path.join(home, `policy-${count}.json`) });
    let rosterReads = 0;
    const listBots = async () => {
      rosterReads++;
      const list = await registry.list();
      return Promise.all(list.map(async (bot: any) => { await policy.resolveForBot(bot.slug, bot); return bot; }));
    };
    await listBots();
    await utimes(botsRoot, still, still);
    const projection = (threadId: string) => ({
      visibleTurnItems: Array.from({ length: 75 }, (_, i) => ({ item: { id: `${threadId}-${i}`, threadId, ordinal: i, type: i % 5 ? "command_execution" : "assistant_message", status: "completed", text: `Reply **${i}** in ${threadId}`, completedAt: "2026-06-01T08:00:00Z" } })),
      runs: [], messages: [], runtimeRequests: [], subagents: [],
    });
    const pool = { observeThreadProjection: async (_env: string, threadId: string) => projection(threadId) };
    const envs = createBotEnvironments({ pool, listBots, rooms: { list: async () => [] }, localEnvironmentId: async () => "local", remoteOnly: false, settleEnabled: async () => false });
    const previews = createThreadPreviews({
      projection: envs.previewProjection,
      localEnvironmentId: async () => "local",
      nameFor: async () => {
        const names = new Map((await listBots()).map((bot: any) => [bot.mainThreadId, bot.name]));
        return (threadId: string) => names.get(threadId) ?? null;
      },
    });
    let revision = 0;
    const label = `${count} Bots on ${machines} machine${machines === 1 ? "" : "s"}`;
    const stamps = () => Object.fromEntries(bots.map((bot) => [bot.mainThreadId, `stamp-${revision}`]));
    cases.push({ name: `roster read, ${label}`, run: () => listBots() });
    cases.push({ name: `all previews stale, ${label}`, prepare() { revision++; }, run: () => previews(stamps()) });
    cases.push({
      name: `all previews stale, ${label} (roster reads)`, unit: "reads",
      prepare() { revision++; rosterReads = 0; },
      run: async () => { await previews(stamps()); return rosterReads; },
    });
    cases.push({ name: `previews unchanged, ${label}`, run: () => previews(stamps()) });
  }

  const dbPath = path.join(home, "app.sqlite");
  const db = createDatabase(dbPath);
  let written = 0;
  cases.push({
    name: "1,000 audit rows written",
    run() { for (let i = 0; i < 1_000; i++) db.recordAudit({ botSlug: `bot-${written % 80}`, action: "bench.write", status: "ok", details: { n: written++ } }); },
  });
  cases.push({ name: "newest audit rows of one Bot", run: () => { db.listAudit({ botSlug: "bot-3", limit: 100 }); } });
  cases.push({ name: "WAL size after writes", unit: "KiB", run: async () => (await stat(`${dbPath}-wal`)).size / 1024 });
  cases.push({ name: "gateway heap in use", unit: "KiB", run: () => { globalThis.gc?.(); return process.memoryUsage().heapUsed / 1024; } });
  return { cases, close: async () => { db.close(); await rm(home, { recursive: true, force: true, maxRetries: 5 }); } };
}
