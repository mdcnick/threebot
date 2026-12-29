import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  ROUTINE_PROGRESS_MAX_BYTES,
  RoutineProgressTooLargeError,
  clearRoutineProgress,
  inspectRoutineProgress,
  readRoutineProgress,
  routineProgressFile,
  safeRoutineId,
  saveRoutineProgress,
} from "./routine-progress.mts";

async function botDir(t: import("node:test").TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "routine-progress-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("a safe id is a readable slug plus a hash of the exact id, never a path", () => {
  const first = safeRoutineId("task-1");
  assert.match(first, /^task-1-[0-9a-f]{12}$/u);
  assert.equal(safeRoutineId("task-1"), first, "the same routine keeps its file");
  // Characters T3 allows in an id but a file name should not: the hash keeps neighbours apart.
  assert.notEqual(safeRoutineId("task:a"), safeRoutineId("task-a"));
  assert.match(safeRoutineId("task:a"), /^task-a-[0-9a-f]{12}$/u);
  assert.match(safeRoutineId(".."), /^routine-[0-9a-f]{12}$/u);
  const long = safeRoutineId("x".repeat(600));
  assert.ok(long.length <= 64, long);
  assert.ok(!long.includes("/") && !long.includes("\\"));
  for (const value of ["", " ", "../../etc/passwd", "a/b", "a\\b", "a\u0000b", "rütine", "x".repeat(601), null, 7]) {
    assert.throws(() => safeRoutineId(value), /routineId/u, String(value));
  }
  assert.throws(() => routineProgressFile("/bots/alpha", "../../etc/passwd"), /routineId/u);
});

test("the note file always sits in .bot/routines inside the Bot's folder", () => {
  const directory = path.join("/bots", "alpha");
  for (const id of ["task-1", "scheduled-task:17f", "..", "%2e%2e"]) {
    const file = routineProgressFile(directory, id);
    assert.equal(path.dirname(file), path.join(directory, ".bot", "routines"));
    assert.ok(file.endsWith(".md"));
  }
});

test("a note is replaced whole, read back, and cleared with an empty save", async (t) => {
  const directory = await botDir(t);
  const empty = await readRoutineProgress({ botDir: directory, routineId: "task-1" });
  assert.deepEqual(empty, { routineId: "task-1", progress: null, updatedAt: null, bytes: 0, maxBytes: ROUTINE_PROGRESS_MAX_BYTES });

  const saved = await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "  Handled up to #40.\nNext: #41–#50.  " });
  assert.equal(saved.progress, "Handled up to #40.\nNext: #41–#50.");
  assert.equal(saved.bytes, Buffer.byteLength(saved.progress!, "utf8"));
  assert.equal(saved.maxBytes, ROUTINE_PROGRESS_MAX_BYTES);

  const read = await readRoutineProgress({ botDir: directory, routineId: "task-1" });
  assert.equal(read.progress, saved.progress);
  assert.equal(read.bytes, saved.bytes);
  assert.ok(read.updatedAt && Number.isFinite(Date.parse(read.updatedAt)));

  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #60." });
  assert.equal((await readRoutineProgress({ botDir: directory, routineId: "task-1" })).progress, "Handled up to #60.");

  const cleared = await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: " \n\t" });
  assert.deepEqual(cleared, { routineId: "task-1", progress: null, updatedAt: null, bytes: 0, maxBytes: ROUTINE_PROGRESS_MAX_BYTES });
  assert.equal((await readRoutineProgress({ botDir: directory, routineId: "task-1" })).progress, null);
  assert.equal(path.extname(routineProgressFile(directory, "task-1")), ".md");
});

test("one routine's note never appears in another's", async (t) => {
  const directory = await botDir(t);
  await saveRoutineProgress({ botDir: directory, routineId: "task:a", content: "the colon routine" });
  await saveRoutineProgress({ botDir: directory, routineId: "task-a", content: "the dash routine" });
  assert.equal((await readRoutineProgress({ botDir: directory, routineId: "task:a" })).progress, "the colon routine");
  assert.equal((await readRoutineProgress({ botDir: directory, routineId: "task-a" })).progress, "the dash routine");
});

test("a save past the cap, or carrying a secret or control character, is refused and the old note stays", async (t) => {
  const directory = await botDir(t);
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." });

  await assert.rejects(() => saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "x".repeat(ROUTINE_PROGRESS_MAX_BYTES + 1) }), /limit is 8192/u);
  await assert.rejects(() => saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "é".repeat(4097) }), /limit is 8192/u);
  await assert.rejects(() => saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "a\u0000b" }), /control character/u);
  await assert.rejects(() => saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "-----BEGIN RSA PRIVATE KEY-----\nnope" }), /private key/u);
  await assert.rejects(() => saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "token: ghp_abcdefghijklmnopqrstuvwxyz0123456789" }), /GitHub token/u);
  await assert.rejects(() => saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "key AKIAIOSFODNN7EXAMPLE" }), /AWS access key/u);
  await assert.rejects(() => saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz" }), /bearer token/u);
  assert.equal((await readRoutineProgress({ botDir: directory, routineId: "task-1" })).progress, "Handled up to #40.");
  await assert.rejects(() => saveRoutineProgress({ botDir: directory, routineId: "task-1", content: 42 }), /content is required/u);

  // Exactly the cap is allowed, including when the note is multi-byte.
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "é".repeat(4096) });
  assert.equal((await readRoutineProgress({ botDir: directory, routineId: "task-1" })).bytes, ROUTINE_PROGRESS_MAX_BYTES);
});

test("prose about tokens and passwords is not mistaken for a secret", async (t) => {
  const directory = await botDir(t);
  const note = "Rotate the newsletter token before Friday; the password policy is in the shared memory.";
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: note });
  assert.equal((await readRoutineProgress({ botDir: directory, routineId: "task-1" })).progress, note);
});

test("a note grown past the cap outside the gateway is refused on read, and can still be cleared", async (t) => {
  const directory = await botDir(t);
  const file = routineProgressFile(directory, "task-1");
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "small" });
  await writeFile(file, "x".repeat(ROUTINE_PROGRESS_MAX_BYTES + 1));
  await assert.rejects(() => readRoutineProgress({ botDir: directory, routineId: "task-1" }), /limit is 8192/u);
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "" });
  assert.equal((await readRoutineProgress({ botDir: directory, routineId: "task-1" })).progress, null);
});

test("a note past the cap is a state with its size and date, and an agent read still refuses it", async (t) => {
  const directory = await botDir(t);
  const file = routineProgressFile(directory, "task-1");
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." });
  const small = await inspectRoutineProgress({ botDir: directory, routineId: "task-1" });
  assert.equal(small.status, "ok");
  assert.equal(small.progress, "Handled up to #40.");

  await writeFile(file, "é".repeat(ROUTINE_PROGRESS_MAX_BYTES));
  const large = await inspectRoutineProgress({ botDir: directory, routineId: "task-1" });
  assert.equal(large.status, "too_large");
  assert.equal(large.progress, null);
  assert.equal(large.bytes, ROUTINE_PROGRESS_MAX_BYTES * 2);
  assert.equal(large.maxBytes, ROUTINE_PROGRESS_MAX_BYTES);
  assert.ok(large.updatedAt && Number.isFinite(Date.parse(large.updatedAt)));

  const error = await readRoutineProgress({ botDir: directory, routineId: "task-1" }).catch((cause: unknown) => cause);
  assert.ok(error instanceof RoutineProgressTooLargeError);
  assert.equal(error.code, "too_large");
  assert.equal(error.bytes, ROUTINE_PROGRESS_MAX_BYTES * 2);
  assert.equal(error.maxBytes, ROUTINE_PROGRESS_MAX_BYTES);
  assert.equal(error.updatedAt, large.updatedAt);
  assert.equal(error.routineId, "task-1");
  assert.match(error.message, /limit is 8192/u);
});

test("clearing a note never loads it, refuses a newer save, and treats a missing note as cleared", async (t) => {
  const directory = await botDir(t);
  const file = routineProgressFile(directory, "task-1");
  assert.deepEqual(await clearRoutineProgress({ botDir: directory, routineId: "task-1" }), { ok: true });
  assert.deepEqual(await clearRoutineProgress({ botDir: directory, routineId: "task-1", expectedUpdatedAt: null }), { ok: true });

  const saved = await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." });
  const current = await inspectRoutineProgress({ botDir: directory, routineId: "task-1" });
  assert.equal(current.status, "ok");
  const stale = await clearRoutineProgress({ botDir: directory, routineId: "task-1", expectedUpdatedAt: "2020-01-01T00:00:00.000Z" });
  assert.equal(stale.ok, false);
  assert.equal(stale.ok === false && stale.code, "conflict");
  assert.equal(stale.ok === false && stale.updatedAt, current.updatedAt);
  assert.equal((await readRoutineProgress({ botDir: directory, routineId: "task-1" })).progress, "Handled up to #40.");

  // A note that grew past the cap is still a known version, so it can be cleared without a read.
  await writeFile(file, "x".repeat(ROUTINE_PROGRESS_MAX_BYTES + 1));
  const large = await inspectRoutineProgress({ botDir: directory, routineId: "task-1" });
  assert.equal(large.status, "too_large");
  assert.equal(large.updatedAt === null, false);
  assert.deepEqual(await clearRoutineProgress({ botDir: directory, routineId: "task-1", expectedUpdatedAt: large.updatedAt }), { ok: true });
  assert.deepEqual(await readRoutineProgress({ botDir: directory, routineId: "task-1" }).then((note) => note.progress), null);
  assert.equal(saved.bytes > 0, true);

  await assert.rejects(() => clearRoutineProgress({ botDir: directory, routineId: "task-1", expectedUpdatedAt: "yesterday" }), /expectedUpdatedAt/u);
});

test("concurrent saves leave one whole note and no temporary files", async (t) => {
  const directory = await botDir(t);
  await Promise.all(Array.from({ length: 12 }, (_, index) => saveRoutineProgress({ botDir: directory, routineId: "task-1", content: `note ${index}` })));
  const result = await readRoutineProgress({ botDir: directory, routineId: "task-1" });
  assert.match(result.progress ?? "", /^note \d+$/u);
  const files = await readdir(path.join(directory, ".bot", "routines"));
  assert.deepEqual(files, [`${safeRoutineId("task-1")}.md`]);
  if (process.platform !== "win32") assert.equal((await stat(routineProgressFile(directory, "task-1"))).mode & 0o777, 0o600);
});

test("a note is plain Markdown on disk, so the user can read and edit it", async (t) => {
  const directory = await botDir(t);
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "## Where it stands\n- Handled #40\n- Next #41" });
  assert.equal(await readFile(routineProgressFile(directory, "task-1"), "utf8"), "## Where it stands\n- Handled #40\n- Next #41");
});

test("a linked .bot or routines folder can't lead a note outside the Bot's folder", async (t) => {
  const type = process.platform === "win32" ? "junction" : "dir";
  const directory = await botDir(t);
  const outside = await botDir(t);
  await symlink(outside, path.join(directory, ".bot"), type);
  await assert.rejects(saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." }), /outside the Bot's folder/u);
  assert.equal((await readRoutineProgress({ botDir: directory, routineId: "task-1" })).progress, null);
  assert.deepEqual(await readdir(outside), []);
  const other = await botDir(t);
  await mkdir(path.join(other, ".bot"));
  await symlink(outside, path.join(other, ".bot", "routines"), type);
  await assert.rejects(saveRoutineProgress({ botDir: other, routineId: "task-1", content: "x" }), /outside the Bot's folder/u);
});
