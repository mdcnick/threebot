import assert from "node:assert/strict";
import test from "node:test";
import { chatLimits, OLD_READING_MS } from "../src/lib/chatLimits.ts";
import { parseProviderUsageLimits } from "../../shared/usage.mts";

const now = Date.parse("2026-12-18T00:00:00Z");
const providers = parseProviderUsageLimits({ providers: [
  { instanceId: "hub-a", displayName: "CLIProxyAPI · codex 1", driver: "codex", usageLimits: {
    windows: [{ id: "weekly", usedPercent: 70 }],
  } },
  { instanceId: "local", displayName: "Local", driver: "codex", usageLimits: {
    windows: [
      { id: "weekly", usedPercent: 99.9, resetsAt: "2026-12-18T00:00:00Z" },
      { id: "session", usedPercent: 100 },
    ],
  } },
] });

test("switches accounts by exact instance without guessing from driver, name or prefix", () => {
  assert.equal(chatLimits(providers, "proxy", 0), null);
  const hub = chatLimits(providers, "hub-a", 0);
  assert.equal(hub?.name, "CLIProxyAPI · codex 1");
  assert.deepEqual(hub?.windows.map((w) => w.description.remainingPercent), [30]);
});

test("expires only the reset window, marks old readings and hides unavailable providers", () => {
  assert.deepEqual(chatLimits(providers, "local", now)?.windows.map((w) => w.id), ["session"]);
  assert.equal(chatLimits(providers.map((p) => ({ ...p, unavailable: true })), "local", now), null);
  const at = (age: number) => chatLimits(providers.map((p) => ({ ...p, checkedAt: new Date(now - age).toISOString() })), "local", now)?.old;
  assert.equal(at(60_000), false);
  assert.equal(at(OLD_READING_MS + 1), true);
});
