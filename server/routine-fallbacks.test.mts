import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createRoutineFallbackRoutes, createRoutineFallbacks, createTaskDeletionTracker } from "./routine-fallbacks.mts";

const A = { instanceId: "codex", model: "gpt-6.1-sol" };
const B = { instanceId: "claude", model: "claude-opus-5-5" };

test("a routine's chain is stored, cleaned, replaced, removed and pruned", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "routine-fallbacks-"));
  const file = path.join(dir, "routine-fallbacks.json");
  try {
    const store = createRoutineFallbacks({ file });
    assert.deepEqual(await store.get("task-1"), []);
    assert.deepEqual(await store.set("task-1", [A, { ...A }, { instanceId: " claude ", model: "claude-opus-5-5 " }]), [A, B], "duplicates dropped, ids trimmed");
    const saved = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(saved.tasks["task-1"].fallbackModels, [A, B]);
    // A fresh store reads the same chain back.
    assert.deepEqual(await createRoutineFallbacks({ file }).get("task-1"), [A, B]);
    await assert.rejects(store.set("task-1", Array.from({ length: 7 }, (_, i) => ({ instanceId: `p${i % 2}`, model: `m${i}` }))), /up to 6/);
    await assert.rejects(store.set("task-1", "nope"), /must be a list/);
    await assert.rejects(store.set("__proto__", [A]), /invalid routine id/);
    assert.deepEqual(await store.get("toString"), [], "an object's own names are not routines");
    await assert.rejects(store.set("../escape", [A]), /invalid routine id/);
    // Four accounts of three providers is allowed here: the editor checks provider families with drivers.
    await store.set("task-2", [A, B, { instanceId: "codex-work", model: "x" }, { instanceId: "gemini", model: "y" }]);
    assert.equal((await store.get("task-2")).length, 4);
    assert.deepEqual(await store.set("task-2", []), [], "an empty chain removes the record");
    assert.equal("task-2" in await store.all(), false);
    await store.set("task-3", [B]);
    assert.deepEqual(await store.prune(["task-3", "unknown"]), ["task-3"]);
    assert.equal(await store.remove("task-1"), true);
    assert.equal(await store.remove("task-1"), false);
    assert.deepEqual(await store.all(), {});
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an unreadable store fails loudly instead of being replaced", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "routine-fallbacks-"));
  const file = path.join(dir, "routine-fallbacks.json");
  try {
    await writeFile(file, "{not json");
    const store = createRoutineFallbacks({ file, log: () => {} });
    await assert.rejects(store.get("task-1"), /unavailable/);
    assert.equal(await readFile(file, "utf8"), "{not json");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("deletion needs two snapshots on one subscription", () => {
  const tracker = createTaskDeletionTracker();
  assert.deepEqual(tracker.observe([{ id: "a" }, { id: "b" }]), []);
  assert.deepEqual(tracker.observe([{ id: "b" }]), ["a"]);
  tracker.reset();
  assert.deepEqual(tracker.observe([]), [], "a new connection only seeds");
  assert.deepEqual(tracker.observe("nope"), []);
});

test("routes read, replace and delete a chain", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "routine-fallbacks-"));
  try {
    const store = createRoutineFallbacks({ file: path.join(dir, "f.json") });
    const changed: string[] = [];
    const routes = createRoutineFallbackRoutes({
      store, onChange: (id) => changed.push(id),
      readBody: async (req) => { let text = ""; for await (const chunk of req) text += chunk; return JSON.parse(text); },
    });
    const call = async (method: string, pathname: string, body?: unknown, contentType = "application/json") => {
      const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), { method, headers: { "content-type": contentType } });
      let status = 0; let text = "";
      const res = { setHeader() {}, writeHead(code: number) { status = code; }, end(value: string) { text = value; } } as any;
      const handled = await routes.handle(req as any, res, new URL(`http://x${pathname}`));
      return { handled, status, body: text ? JSON.parse(text) : null };
    };
    assert.equal((await call("GET", "/api/other")).handled, false);
    const put = await call("PUT", "/api/routine-fallbacks/task%3A1", { fallbackModels: [A, B] });
    assert.deepEqual([put.status, put.body.fallbackModels], [200, [A, B]]);
    assert.deepEqual(changed, ["task:1"]);
    assert.deepEqual((await call("GET", "/api/routine-fallbacks/task%3A1")).body.fallbackModels, [A, B]);
    assert.deepEqual(Object.keys((await call("GET", "/api/routine-fallbacks")).body.tasks), ["task:1"]);
    assert.equal((await call("PUT", "/api/routine-fallbacks/task%3A1", { fallbackModels: [A] }, "text/plain")).status, 415);
    assert.equal((await call("PUT", "/api/routine-fallbacks/task%3A1", { fallbackModels: [{ instanceId: "" }] })).status, 400);
    assert.equal((await call("POST", "/api/routine-fallbacks/task%3A1", {})).status, 405);
    assert.deepEqual((await call("DELETE", "/api/routine-fallbacks/task%3A1")).body, { taskId: "task:1", removed: true });
    assert.deepEqual((await call("GET", "/api/routine-fallbacks/task%3A1")).body.fallbackModels, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
