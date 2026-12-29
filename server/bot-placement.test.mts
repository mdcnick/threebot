import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildContextSnapshot,
  executeBotFailover,
  pickFailoverTarget,
  writeContextSnapshot,
} from "./bot-placement.mts";
import type { Bot } from "./main-bot.mts";
import type { Machine } from "./machines.mts";

const machine = (overrides: Partial<Machine>): Machine => ({
  environmentId: "m", label: "M", local: false, status: "online", lastSeenAt: null,
  t3Version: "0.1.15", threebotVersion: "0.1.35", laptop: false, route: "direct",
  paired: true, lastError: null, alwaysOn: true, ...overrides,
});

const baseBot = (workspaceRoot: string): Bot => ({
  slug: "ops", workspaceRoot, name: "Ops", label: "Infra", shape: "hex", color: "#22aa88",
  section: null, pinned: false, hidden: false, primary: false, creator: false, notifications: true,
  projectId: "proj-nas", mainThreadId: "thread-nas", createdAt: "2026-12-01T00:00:00Z",
  adopted: false, environmentId: "env-nas", activeEnvironmentId: "env-nas", homeEnvironmentId: "env-nas",
  dataDir: workspaceRoot, policy: "portable",
});

test("pickFailoverTarget honors fallbackOrder and skips offline, linked-only, and pinned Bots", () => {
  const machines = [
    machine({ environmentId: "env-nas", label: "NAS", status: "unreachable", local: false }),
    machine({ environmentId: "env-m5", label: "Air M5", status: "online", local: true, route: "local", laptop: true, alwaysOn: false }),
    machine({ environmentId: "env-vps", label: "VPS", status: "online", route: "direct", alwaysOn: true }),
    machine({ environmentId: "env-linked", label: "LinkedOnly", status: "online", route: "linked" }),
  ];
  const bot = baseBot("/tmp/ops");
  // Default prefers always-on direct server over laptop.
  assert.equal(pickFailoverTarget(bot, machines, "env-m5")?.environmentId, "env-vps");
  // Explicit fallbackOrder wins.
  assert.equal(pickFailoverTarget({ ...bot, fallbackOrder: ["env-m5", "env-vps"] }, machines, "env-m5")?.environmentId, "env-m5");
  // Adopted or pinned Bots never auto-failover.
  assert.equal(pickFailoverTarget({ ...bot, policy: "pinned" }, machines, "env-m5"), null);
  assert.equal(pickFailoverTarget({ ...bot, adopted: true }, machines, "env-m5"), null);
});

test("buildContextSnapshot and executeBotFailover wake a NAS Bot on Air M5 with bounded context and bumped epoch", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-failover-"));
  try {
    const bot = baseBot(dir);
    const snap = buildContextSnapshot("Ops", {
      turnItems: [
        { type: "user_message", text: "Check nginx status", updatedAt: "2026-12-06T20:00:00Z" },
        { type: "assistant_message", text: "Nginx is healthy and serving TLS.", updatedAt: "2026-12-06T20:00:05Z" },
      ],
    }, "2026-12-06T20:01:00Z");
    assert.match(snap, /Check nginx status/);
    assert.match(snap, /Nginx is healthy/);
    await writeContextSnapshot(dir, snap);

    const dispatched: Array<Record<string, unknown>> = [];
    const result = await executeBotFailover({
      bot,
      targetEnvironmentId: "env-m5",
      previousLabel: "truenas",
      targetWorkspaceRoot: dir,
      modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
      userMessage: "Are the backups done?",
      dispatchOnTarget: async (cmd) => { dispatched.push(cmd as Record<string, unknown>); },
      findOrCreateProject: async () => "proj-m5",
      saveBot: async (_slug, patch) => ({ ...bot, ...patch }),
      now: () => "2026-12-06T21:00:00Z",
      localId: "env-m5",
    });

    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[0].type, "thread.launch");
    assert.equal(dispatched[0].projectId, "proj-m5");
    assert.deepEqual(dispatched[0].modelSelection, { instanceId: "codex", model: "gpt-6.1-sol" }, "the resolved target model is sent unchanged");
    assert.equal(dispatched[1].type, "message.dispatch");
    assert.match(String(dispatched[1].text), /Nginx is healthy/);
    assert.match(String(dispatched[1].text), /Are the backups done\?/);
    assert.equal(result.bot.activeEnvironmentId, "env-m5");
    assert.equal(result.bot.placementEpoch, 1);
    assert.equal((result.bot.placements as any)["env-nas"].role, "superseded");
    assert.equal((result.bot.placements as any)["env-m5"].role, "active");
  } finally {
    await rm(dir, { recursive: true });
  }
});
