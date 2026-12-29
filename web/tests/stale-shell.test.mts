import assert from "node:assert/strict";
import { test } from "node:test";
import { checkShellVersion, isStaleChunkError, reloadForUpdate, shouldReload } from "../src/lib/staleShell.ts";

const memory = () => {
  const items = new Map<string, string>();
  return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) };
};

test("the chunk failure of each browser counts as a stale shell", () => {
  for (const message of [
    "Importing a module script failed.",
    "Failed to fetch dynamically imported module: https://bot.example/assets/Settings-abc.js",
    "error loading dynamically imported module",
    "ChunkLoadError: Loading chunk 12 failed",
  ]) assert.equal(isStaleChunkError(new Error(message)), true, message);
  assert.equal(isStaleChunkError(new TypeError("NetworkError when attempting to fetch resource.")), false);
  assert.equal(isStaleChunkError(new Error("Permission denied")), false);
  assert.equal(isStaleChunkError(null), false);
});

test("the reload happens once per window, not in a loop", () => {
  assert.equal(shouldReload(0, 1_000), true);
  assert.equal(shouldReload(1_000, 30_000), false);
  assert.equal(shouldReload(1_000, 62_000), true);
  const storage = memory();
  let reloads = 0;
  const env = { storage, reload: () => { reloads += 1; }, now: () => 1_000 };
  assert.equal(reloadForUpdate(env), true);
  assert.equal(reloadForUpdate({ ...env, now: () => 2_000 }), false, "a second failure right after the reload shows the error instead");
  assert.equal(reloads, 1);
  assert.equal(reloadForUpdate({ ...env, now: () => 90_000 }), true, "a later update may reload again");
  assert.equal(reloads, 2);
});

test("a page loaded from another build reloads when the gateway's version changes", async () => {
  const storage = memory();
  let reloads = 0;
  const env = (version: string) => ({ storage, reload: () => { reloads += 1; }, now: () => 1_000, fetchImpl: async () => Response.json({ ok: true, version }) });
  assert.equal(await checkShellVersion(env("0.1.63")), false, "the first check only records the version");
  assert.equal(await checkShellVersion(env("0.1.63")), false);
  assert.equal(reloads, 0);
  assert.equal(await checkShellVersion(env("0.1.64")), true);
  assert.equal(reloads, 1);
  assert.equal(storage.getItem("threebot.shell.version"), "0.1.64");
});

test("offline or an old gateway that cannot answer changes nothing", async () => {
  const storage = memory();
  let reloads = 0;
  const failing = { storage, reload: () => { reloads += 1; }, fetchImpl: async () => { throw new TypeError("Failed to fetch"); } };
  assert.equal(await checkShellVersion(failing), false);
  const empty = { storage, reload: () => { reloads += 1; }, fetchImpl: async () => Response.json({}) };
  assert.equal(await checkShellVersion(empty), false);
  assert.equal(reloads, 0);
});
