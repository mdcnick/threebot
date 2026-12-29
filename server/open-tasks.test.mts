import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isPathInside } from "./fs-safe.mts";
import {
  assertSafeOpenTasksDir,
  deleteBotOpenTasks,
  generateOpenTaskId,
  OPEN_TASK_FIELD_MAX,
  OPEN_TASK_TITLE_MAX,
  OPEN_TASKS_CLOSED_MAX_AGE_MS,
  OPEN_TASKS_MAX_CLOSED,
  OPEN_TASKS_MAX_CLOSED_IDS,
  OPEN_TASKS_MAX_FILE_BYTES,
  OPEN_TASKS_MAX_OPEN,
  OpenTaskConflictError,
  OpenTaskStorageError,
  OpenTaskValidationError,
  openTasksFile,
  patchOpenTask,
  pathsOverlap,
  pruneClosedIds,
  pruneOldClosedTasks,
  readOpenTasks,
  resolveOpenTasksDir,
  safeOpenTaskId,
  safeOpenTasksBotSlug,
  updateOpenTaskStatus,
  upsertOpenTask,
} from "./open-tasks.mts";

async function makeStateDir(t: import("node:test").TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-open-tasks-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("resolveOpenTasksDir chooses a gateway-owned directory strictly outside botsRoot and adopted workspaces", async (t) => {
  const dataRoot = path.resolve("/tmp/threebot-home");
  const botsRoot = path.join(dataRoot, "bots");
  const vaultKeyFile = path.join(dataRoot, ".vault-key");

  const resolved = resolveOpenTasksDir(botsRoot, vaultKeyFile, dataRoot);
  assert.equal(resolved, path.join(dataRoot, "open-tasks"));
  assert.equal(isPathInside(botsRoot, resolved, { allowRoot: true }), false);

  // Even if vaultKeyFile were inside botsRoot, falls back to dataRoot outside botsRoot
  const fallback = resolveOpenTasksDir(botsRoot, path.join(botsRoot, ".vault-key"), dataRoot);
  assert.equal(fallback, path.join(dataRoot, "open-tasks"));
  assert.equal(isPathInside(botsRoot, fallback, { allowRoot: true }), false);

  // Regression: BOTS_ROOT=<THREEBOT_HOME>/open-tasks (or nested inside it) MUST NOT overlap the resolved dir
  const botsAtOpenTasks = path.join(dataRoot, "open-tasks");
  const nonOverlapping = resolveOpenTasksDir(botsAtOpenTasks, vaultKeyFile, dataRoot);
  assert.equal(pathsOverlap(nonOverlapping, botsAtOpenTasks), false);
  assert.equal(nonOverlapping, path.join(dataRoot, ".threebot-open-tasks"));

  const botsInsideOpenTasks = path.join(dataRoot, "open-tasks", "nested");
  const nonOverlappingNested = resolveOpenTasksDir(botsInsideOpenTasks, vaultKeyFile, dataRoot);
  assert.equal(pathsOverlap(nonOverlappingNested, botsInsideOpenTasks), false);
  assert.equal(nonOverlappingNested, path.join(dataRoot, ".threebot-open-tasks"));

  // Regression: adopted Bot workspace overlapping <THREEBOT_HOME>/open-tasks falls back cleanly
  const adoptedAtOpenTasks = path.join(dataRoot, "open-tasks");
  const avoidingAdopted = resolveOpenTasksDir(botsRoot, vaultKeyFile, dataRoot, [adoptedAtOpenTasks]);
  assert.equal(pathsOverlap(avoidingAdopted, adoptedAtOpenTasks), false);
  assert.equal(pathsOverlap(avoidingAdopted, botsRoot), false);

  // assertSafeOpenTasksDir rejects equal, parent, or child workspace overlaps
  const tmpState = await makeStateDir(t);
  await assert.rejects(() => assertSafeOpenTasksDir(tmpState, tmpState), OpenTaskStorageError);
  await assert.rejects(() => assertSafeOpenTasksDir(tmpState, path.dirname(tmpState)), OpenTaskStorageError);
  await assert.rejects(() => assertSafeOpenTasksDir(tmpState, path.join(tmpState, "sub")), OpenTaskStorageError);

  // Regression: realpathDeepest catches symlinked parent aliases even BEFORE open-tasks/ exists on disk
  const symlinkRoot = await makeStateDir(t);
  const realHome = path.join(symlinkRoot, "real-home");
  const aliasHome = path.join(symlinkRoot, "alias-home");
  await mkdir(realHome, { recursive: true });
  await symlink(realHome, aliasHome, process.platform === "win32" ? "junction" : "dir");
  const aliasBotsAtOpenTasks = path.join(aliasHome, "open-tasks");
  const realVaultKey = path.join(realHome, ".vault-key");
  // Neither realHome/open-tasks nor aliasHome/open-tasks exists yet!
  const resolvedAcrossAlias = resolveOpenTasksDir(aliasBotsAtOpenTasks, realVaultKey, realHome);
  assert.equal(pathsOverlap(resolvedAcrossAlias, path.join(realHome, "open-tasks")), false);
  assert.equal(resolvedAcrossAlias, path.join(realHome, ".threebot-open-tasks"));
  await assert.rejects(
    () => assertSafeOpenTasksDir(path.join(realHome, "open-tasks"), path.join(aliasHome, "open-tasks")),
    OpenTaskStorageError,
  );
});

test("instance-bound stores isolate replacement Bots, reject stale in-flight writes, and propagate non-ENOENT cleanup errors", async (t) => {
  const stateDir = await makeStateDir(t);
  const slug = "atlas";

  // Instance A writes a task to atlas.inst_a.json
  await upsertOpenTask(
    stateDir,
    slug,
    { id: "task-a", title: "Belongs to instance A" },
    { instanceId: "inst_a" },
  );
  // Replacement instance B sees empty list even without deleting instance A's file
  assert.deepEqual(await readOpenTasks(stateDir, slug, { instanceId: "inst_b" }), []);
  assert.equal((await readOpenTasks(stateDir, slug, { instanceId: "inst_a" })).length, 1);

  // Stale in-flight write from deleted instance A fails verifyInstance inside the lock
  let activeInstance = "inst_b";
  await assert.rejects(
    () =>
      upsertOpenTask(
        stateDir,
        slug,
        { id: "late-save", title: "Late save from deleted bot" },
        { instanceId: "inst_a", verifyInstance: () => activeInstance === "inst_a" },
      ),
    (error: unknown) => error instanceof OpenTaskConflictError && error.code === "stale_task",
  );
  assert.equal((await readOpenTasks(stateDir, slug, { instanceId: "inst_a" })).length, 1);

  // deleteBotOpenTasks cleans instance A and propagates non-ENOENT errors (e.g. symlinked stateDir)
  assert.equal(await deleteBotOpenTasks(stateDir, slug, "inst_a"), true);
  assert.equal(await deleteBotOpenTasks(stateDir, slug, "inst_a"), false);
  const parentDir = await makeStateDir(t);
  const linkedDir = path.join(parentDir, "linked-state");
  await symlink(stateDir, linkedDir, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(() => deleteBotOpenTasks(linkedDir, slug, "inst_b"), OpenTaskStorageError);
});

test("patchOpenTask enforces expectedUpdatedAt optimistic concurrency guard", async (t) => {
  const stateDir = await makeStateDir(t);
  const slug = "atlas";
  let clock = Date.parse("2026-12-15T10:00:00.000Z");
  const now = () => {
    clock += 1000;
    return clock;
  };

  const created = await upsertOpenTask(stateDir, slug, { id: "resume-race", title: "Deploy", status: "paused" }, { now });
  const preDispatchUpdatedAt = created.task.updatedAt;

  // Newer pause saved after dispatch advances updatedAt
  const newer = await upsertOpenTask(
    stateDir,
    slug,
    { id: "resume-race", status: "paused", nextStep: "Newer checkpoint" },
    { now },
  );
  assert.notEqual(newer.task.updatedAt, preDispatchUpdatedAt);

  // Older Resume PATCH with stale expectedUpdatedAt MUST fail with 409 stale_task
  await assert.rejects(
    () => patchOpenTask(stateDir, slug, "resume-race", { status: "active", expectedUpdatedAt: preDispatchUpdatedAt }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.status === 409 && error.code === "stale_task",
  );
  // Newer paused checkpoint stays intact
  const current = await readOpenTasks(stateDir, slug);
  assert.equal(current[0]?.status, "paused");
  assert.equal(current[0]?.nextStep, "Newer checkpoint");

  // Matching expectedUpdatedAt succeeds
  const matched = await patchOpenTask(
    stateDir,
    slug,
    "resume-race",
    { status: "active", expectedUpdatedAt: newer.task.updatedAt },
    { now },
  );
  assert.equal(matched?.task.status, "active");

  // Two writes in the exact same millisecond still advance updatedAt monotonically (+1ms)
  const fixedMs = Date.parse("2026-12-15T11:00:00.000Z");
  const frozenNow = () => fixedMs;
  const first = await upsertOpenTask(stateDir, slug, { id: "same-ms", title: "Same ms", status: "paused" }, { now: frozenNow });
  const second = await upsertOpenTask(stateDir, slug, { id: "same-ms", status: "paused", nextStep: "Updated same ms" }, { now: frozenNow });
  assert.equal(Date.parse(second.task.updatedAt), Date.parse(first.task.updatedAt) + 1);
  // Stale expectedUpdatedAt from first write is rejected even within the same millisecond
  await assert.rejects(
    () => patchOpenTask(stateDir, slug, "same-ms", { status: "active", expectedUpdatedAt: first.task.updatedAt }, { now: frozenNow }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.code === "stale_task",
  );
});

test("deleteBotOpenTasks removes a Bot's open-tasks file and supports clean slug reuse", async (t) => {
  const stateDir = await makeStateDir(t);
  assert.equal(await deleteBotOpenTasks(stateDir, "atlas"), false);

  await upsertOpenTask(stateDir, "atlas", { id: "old-task", title: "Belonged to deleted bot" });
  assert.equal((await readOpenTasks(stateDir, "atlas")).length, 1);

  assert.equal(await deleteBotOpenTasks(stateDir, "atlas"), true);
  assert.equal(await deleteBotOpenTasks(stateDir, "atlas"), false);
  assert.deepEqual(await readOpenTasks(stateDir, "atlas"), []);
});

test("task ids matching Object.prototype properties (like 'constructor') do not trigger false tombstone conflicts", async (t) => {
  const stateDir = await makeStateDir(t);
  const slug = "atlas";

  const created = await upsertOpenTask(stateDir, slug, { id: "constructor", title: "Build constructor helper" });
  assert.equal(created.created, true);
  assert.equal(created.task.id, "constructor");

  const updated = await upsertOpenTask(stateDir, slug, { id: "constructor", status: "paused", nextStep: "Add tests" });
  assert.equal(updated.created, false);
  assert.equal(updated.task.status, "paused");

  const patched = await patchOpenTask(stateDir, slug, "constructor", { status: "done" });
  assert.equal(patched?.task.status, "done");

  // Once genuinely closed, reopening without reopen: true IS properly rejected
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { id: "constructor", title: "Build constructor helper", status: "active" }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.code === "closed_task",
  );
});

test("readOpenTasks returns empty list for missing, corrupt, or oversized files while writes refuse to overwrite unreadable or malformed stores", async (t) => {
  const stateDir = await makeStateDir(t);
  const slug = "atlas";
  assert.deepEqual(await readOpenTasks(stateDir, slug), []);

  const file = openTasksFile(stateDir, slug);
  await mkdir(path.dirname(file), { recursive: true });

  // Corrupt JSON: readOpenTasks returns [], but upsert/patch refuse to wipe the file
  await writeFile(file, "{not valid json");
  assert.deepEqual(await readOpenTasks(stateDir, slug), []);
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { title: "Must not wipe" }),
    (error: unknown) => error instanceof OpenTaskStorageError && /invalid JSON/u.test(error.message),
  );
  assert.equal(await readFile(file, "utf8"), "{not valid json");

  // Unrecognized shape
  await writeFile(file, JSON.stringify({ version: 1, tasks: "wrong" }));
  assert.deepEqual(await readOpenTasks(stateDir, slug), []);
  await assert.rejects(
    () => patchOpenTask(stateDir, slug, "any", { status: "done" }),
    (error: unknown) => error instanceof OpenTaskStorageError && /unrecognized structure/u.test(error.message),
  );

  // Oversized file (bounded FileHandle read cap): readOpenTasks returns [], write refuses to overwrite
  const oversized = " ".repeat(OPEN_TASKS_MAX_FILE_BYTES + 10);
  await writeFile(file, oversized);
  assert.deepEqual(await readOpenTasks(stateDir, slug), []);
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { title: "Must not wipe oversized" }),
    (error: unknown) => error instanceof OpenTaskStorageError && /exceeds/u.test(error.message),
  );
  assert.equal((await readFile(file, "utf8")).length, oversized.length);

  // Malformed stored task record (invalid status) MUST be rejected on write path without discarding data
  const withBadRecord = JSON.stringify({
    version: 1,
    tasks: [
      {
        id: "valid-task",
        title: "Valid task",
        status: "active",
        createdAt: "2026-12-15T10:00:00.000Z",
        updatedAt: "2026-12-15T10:00:00.000Z",
      },
      {
        id: "broken-task",
        title: "Has bogus status",
        status: "in_limbo",
        createdAt: "2026-12-15T10:01:00.000Z",
        updatedAt: "2026-12-15T10:01:00.000Z",
      },
    ],
  });
  await writeFile(file, withBadRecord);
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { id: "new-task", title: "Should refuse" }),
    (error: unknown) => error instanceof OpenTaskStorageError && /malformed task records/u.test(error.message),
  );
  await assert.rejects(
    () => patchOpenTask(stateDir, slug, "valid-task", { status: "done" }),
    (error: unknown) => error instanceof OpenTaskStorageError && /malformed task records/u.test(error.message),
  );
  assert.equal(await readFile(file, "utf8"), withBadRecord, "malformed store file must remain untouched");

  // Malformed closedIds tombstone map MUST also be rejected on write path
  const withBadTombstones = JSON.stringify({
    version: 1,
    tasks: [],
    closedIds: { "bad-ts": "not-a-date" },
  });
  await writeFile(file, withBadTombstones);
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { title: "Should refuse bad tombstones" }),
    (error: unknown) => error instanceof OpenTaskStorageError && /malformed closed-task tombstones/u.test(error.message),
  );
  assert.equal(await readFile(file, "utf8"), withBadTombstones);
});

test("CRUD lifecycle: create, update, pause, close, sort order, and serialized byte limit check before commit", async (t) => {
  const stateDir = await makeStateDir(t);
  const slug = "atlas";
  let clock = Date.parse("2026-12-15T10:00:00.000Z");
  const now = () => {
    clock += 1000;
    return clock;
  };

  // Auto-generated id on create always carries the `task-` prefix
  const created = await upsertOpenTask(
    stateDir,
    slug,
    { title: "Migrate OAuth clients", lastVerified: "Audited 3 apps", nextStep: "Update redirect URIs" },
    { now },
  );
  assert.equal(created.created, true);
  assert.match(created.task.id, /^task-migrate-oauth-clients-[0-9a-f]{8}$/u);
  assert.equal(created.task.status, "active");
  assert.equal(created.task.lastVerified, "Audited 3 apps");
  assert.equal(created.task.nextStep, "Update redirect URIs");

  // Explicit id + paused status
  const paused = await upsertOpenTask(
    stateDir,
    slug,
    { id: "release-notes", title: "Draft v0.2 release notes", status: "paused", nextStep: "Summarize PR #400" },
    { now },
  );
  assert.equal(paused.created, true);
  assert.equal(paused.task.id, "release-notes");
  assert.equal(paused.task.status, "paused");

  // Sorting: active before paused
  const list1 = await readOpenTasks(stateDir, slug);
  assert.deepEqual(list1.map((x) => x.id), [created.task.id, "release-notes"]);

  // Update existing task preserves createdAt, advances updatedAt, allows clearing note with empty string
  const updated = await upsertOpenTask(
    stateDir,
    slug,
    { id: created.task.id, status: "paused", lastVerified: "", nextStep: "Deploy staging build" },
    { now },
  );
  assert.equal(updated.created, false);
  assert.equal(updated.task.createdAt, created.task.createdAt);
  assert.notEqual(updated.task.updatedAt, created.task.updatedAt);
  assert.equal(updated.task.title, "Migrate OAuth clients");
  assert.equal(updated.task.status, "paused");
  assert.equal(updated.task.lastVerified, undefined);
  assert.equal(updated.task.nextStep, "Deploy staging build");

  // Both paused: newest updatedAt first
  const list2 = await readOpenTasks(stateDir, slug);
  assert.deepEqual(list2.map((x) => x.id), [created.task.id, "release-notes"]);

  // Serialized byte cap checked before commit, leaving existing file intact
  const beforeBytes = await readFile(openTasksFile(stateDir, slug), "utf8");
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { id: "too-big", title: "Exceeds tight byte cap" }, { now, maxFileBytes: beforeBytes.length + 10 }),
    (error: unknown) => error instanceof OpenTaskValidationError && /limit is/u.test(error.message),
  );
  assert.equal(await readFile(openTasksFile(stateDir, slug), "utf8"), beforeBytes);

  // updateOpenTaskStatus marks task done and removes it from default open list
  const done = await updateOpenTaskStatus(stateDir, slug, "release-notes", "done", { now });
  assert.equal(done?.status, "done");
  assert.deepEqual((await readOpenTasks(stateDir, slug)).map((x) => x.id), [created.task.id]);
  assert.deepEqual((await readOpenTasks(stateDir, slug, { includeClosed: true, now: clock })).map((x) => x.id), [created.task.id, "release-notes"]);

  // patchOpenTask returns null for missing id
  assert.equal(await patchOpenTask(stateDir, slug, "nonexistent", { status: "cancelled" }), null);

  // Atomic writes leave no .tmp debris in gateway stateDir
  const stateEntries = await readdir(stateDir);
  assert.deepEqual(stateEntries, ["atlas.json"]);
  const raw = JSON.parse(await readFile(openTasksFile(stateDir, slug), "utf8"));
  assert.equal(raw.version, 1);
  assert.equal(raw.tasks.length, 2);
  assert.equal(typeof raw.closedIds?.["release-notes"], "string");
});

test("generated task IDs never trip the secret guard, including titles like 'SK project deployment checklist'", async (t) => {
  const stateDir = await makeStateDir(t);
  const slug = "atlas";

  const riskyTitles = [
    "SK project deployment checklist",
    "Deploy SK project deployment checklist now",
    "Audit xoxb slack integration migration plan",
    "AKIA key rotation checklist for staging",
  ];

  for (const title of riskyTitles) {
    const generated = generateOpenTaskId(title);
    assert.ok(generated.startsWith("task-"), `expected task- prefix for "${title}", got "${generated}"`);
    assert.equal(safeOpenTaskId(generated), generated, `generated id "${generated}" must pass safeOpenTaskId`);

    const created = await upsertOpenTask(stateDir, slug, { title });
    assert.ok(created.task.id.startsWith("task-"));
    assert.equal(safeOpenTaskId(created.task.id), created.task.id);

    // Updating and patching the auto-generated id must succeed without tripping the secret guard
    const paused = await upsertOpenTask(stateDir, slug, { id: created.task.id, status: "paused", nextStep: "Verify step 2" });
    assert.equal(paused.created, false);
    assert.equal(paused.task.status, "paused");

    const done = await patchOpenTask(stateDir, slug, created.task.id, { status: "done" });
    assert.equal(done?.task.status, "done");
  }
});

test("prevents stale updates from silently reopening done, cancelled, or pruned closed tasks unless reopen: true is passed", async (t) => {
  const stateDir = await makeStateDir(t);
  const slug = "atlas";
  let clock = Date.parse("2026-12-15T10:00:00.000Z");
  const now = () => {
    clock += 1000;
    return clock;
  };

  await upsertOpenTask(stateDir, slug, { id: "ship-pr", title: "Ship PR #405", status: "paused" }, { now });
  await updateOpenTaskStatus(stateDir, slug, "ship-pr", "done", { now });

  // Stale upsert attempting to set active or paused without reopen: true throws OpenTaskConflictError
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { id: "ship-pr", title: "Ship PR #405", status: "active" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.status === 409 && /reopen: true/u.test(error.message),
  );
  await assert.rejects(
    () => patchOpenTask(stateDir, slug, "ship-pr", { status: "paused" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.code === "closed_task",
  );

  // Explicit reopen: true succeeds
  const reopened = await upsertOpenTask(
    stateDir,
    slug,
    { id: "ship-pr", title: "Ship PR #405", status: "active", reopen: true },
    { now },
  );
  assert.equal(reopened.task.status, "active");

  // Same protection for cancelled tasks
  await updateOpenTaskStatus(stateDir, slug, "ship-pr", "cancelled", { now });
  await assert.rejects(
    () => patchOpenTask(stateDir, slug, "ship-pr", { status: "active" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError,
  );
  const reopenedCancelled = await patchOpenTask(stateDir, slug, "ship-pr", { status: "paused", reopen: true }, { now });
  assert.equal(reopenedCancelled?.task.status, "paused");

  // Tombstone protection: close "ship-pr", then close OPEN_TASKS_MAX_CLOSED + 2 newer tasks so "ship-pr" body is pruned
  await updateOpenTaskStatus(stateDir, slug, "ship-pr", "done", { now });
  for (let i = 0; i < OPEN_TASKS_MAX_CLOSED + 2; i++) {
    const id = `later-closed-${i}`;
    await upsertOpenTask(stateDir, slug, { id, title: `Later task ${i}`, status: "done" }, { now });
  }

  const stored = JSON.parse(await readFile(openTasksFile(stateDir, slug), "utf8"));
  assert.equal(stored.tasks.some((x: { id: string }) => x.id === "ship-pr"), false, "closed body should be pruned past display cap");
  assert.equal(typeof stored.closedIds?.["ship-pr"], "string", "tombstone must remain in closedIds");

  // Stale upsert with the pruned closed id MUST still be refused without reopen: true — for BOTH open AND closed statuses
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { id: "ship-pr", title: "Stale recreation attempt" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.code === "closed_task" && /reopen: true/u.test(error.message),
  );
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { id: "ship-pr", title: "Stale done save", status: "done" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.code === "closed_task",
  );
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { id: "ship-pr", title: "Stale cancelled save", status: "cancelled" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.code === "closed_task",
  );
  await assert.rejects(
    () => patchOpenTask(stateDir, slug, "ship-pr", { status: "active" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.code === "closed_task",
  );
  await assert.rejects(
    () => patchOpenTask(stateDir, slug, "ship-pr", { status: "done" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.code === "closed_task",
  );

  // Tombstone retention persists past 14 days while under the 200-entry cap
  clock += 30 * 24 * 60 * 60 * 1000;
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { id: "ship-pr", title: "Stale save 30 days later", status: "active" }, { now }),
    (error: unknown) => error instanceof OpenTaskConflictError && error.code === "closed_task",
  );
  const stillNotRecreated = JSON.parse(await readFile(openTasksFile(stateDir, slug), "utf8"));
  assert.equal(stillNotRecreated.tasks.some((x: { id: string }) => x.id === "ship-pr"), false);

  // Explicit reopen: true recreates it and clears the tombstone
  const resurrected = await upsertOpenTask(
    stateDir,
    slug,
    { id: "ship-pr", title: "Explicitly reopened", status: "active", reopen: true },
    { now },
  );
  assert.equal(resurrected.task.status, "active");
  const afterReopen = JSON.parse(await readFile(openTasksFile(stateDir, slug), "utf8"));
  assert.equal(afterReopen.closedIds?.["ship-pr"], undefined, "reopening must clear tombstone");
});

test("enforces max 20 open tasks, prunes closed tasks + tombstones by age/count, and applies 14-day retention on read", async (t) => {
  const stateDir = await makeStateDir(t);
  const slug = "atlas";
  let clock = Date.parse("2026-12-15T10:00:00.000Z");
  const now = () => {
    clock += 1000;
    return clock;
  };

  for (let i = 1; i <= OPEN_TASKS_MAX_OPEN; i++) {
    await upsertOpenTask(stateDir, slug, { id: `task-${i}`, title: `Task ${i}` }, { now });
  }
  assert.equal((await readOpenTasks(stateDir, slug)).length, OPEN_TASKS_MAX_OPEN);

  // 21st open task is refused
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { id: "task-21", title: "One too many" }, { now }),
    /Too many open tasks/u,
  );

  // Updating an existing open task at the cap still succeeds
  const edited = await upsertOpenTask(stateDir, slug, { id: "task-1", status: "paused", nextStep: "Wait for CI" }, { now });
  assert.equal(edited.task.status, "paused");

  // Closing one frees a slot
  await updateOpenTaskStatus(stateDir, slug, "task-1", "done", { now });
  const added = await upsertOpenTask(stateDir, slug, { id: "task-21", title: "Now fits" }, { now });
  assert.equal(added.task.id, "task-21");

  // Read-time 14-day retention filter drops expired closed entries without waiting for the next write
  const readDir = await makeStateDir(t);
  const baseTime = Date.parse("2026-12-15T12:00:00.000Z");
  const freshClosed = {
    id: "recent-done",
    title: "Finished yesterday",
    status: "done" as const,
    createdAt: new Date(baseTime - 86_400_000).toISOString(),
    updatedAt: new Date(baseTime - 86_400_000).toISOString(),
  };
  const expiredClosed = {
    id: "expired-done",
    title: "Finished 15 days ago",
    status: "done" as const,
    createdAt: new Date(baseTime - OPEN_TASKS_CLOSED_MAX_AGE_MS - 86_400_000).toISOString(),
    updatedAt: new Date(baseTime - OPEN_TASKS_CLOSED_MAX_AGE_MS - 86_400_000).toISOString(),
  };
  const oldPaused = {
    id: "old-paused",
    title: "Old paused task stays visible",
    status: "paused" as const,
    createdAt: new Date(baseTime - 60 * 86_400_000).toISOString(),
    updatedAt: new Date(baseTime - 60 * 86_400_000).toISOString(),
  };
  await writeFile(openTasksFile(readDir, slug), JSON.stringify({ version: 1, tasks: [oldPaused, freshClosed, expiredClosed] }));
  const included = await readOpenTasks(readDir, slug, { includeClosed: true, now: baseTime });
  assert.deepEqual(included.map((x) => x.id), ["old-paused", "recent-done"]);

  // Direct pruneOldClosedTasks check
  const manyClosed = Array.from({ length: OPEN_TASKS_MAX_CLOSED + 5 }, (_, i) => ({
    id: `closed-${i}`,
    title: `Closed ${i}`,
    status: "done" as const,
    createdAt: new Date(baseTime - (i + 1) * 60_000).toISOString(),
    updatedAt: new Date(baseTime - (i + 1) * 60_000).toISOString(),
  }));
  const pruned = pruneOldClosedTasks([oldPaused, expiredClosed, ...manyClosed], { now: baseTime });
  assert.equal(pruned.filter((x) => x.status === "paused").length, 1);
  assert.equal(pruned.filter((x) => x.status === "done" || x.status === "cancelled").length, OPEN_TASKS_MAX_CLOSED);
  assert.ok(!pruned.some((x) => x.id === "expired-done"));

  // Direct pruneClosedIds check: retains older entries under cap, evicts oldest past OPEN_TASKS_MAX_CLOSED_IDS
  const underCap = pruneClosedIds(
    { "old-tombstone": new Date(baseTime - 60 * 86_400_000).toISOString() },
    { now: baseTime },
  );
  assert.equal(Object.hasOwn(underCap, "old-tombstone"), true, "tombstones under the cap are retained past 14 days");
  assert.equal(Object.getPrototypeOf(underCap), null, "closedIds must use a null-prototype map");

  const rawClosedIds: Record<string, string> = {};
  for (let i = 0; i < OPEN_TASKS_MAX_CLOSED_IDS + 25; i++) {
    rawClosedIds[`tomb-${i}`] = new Date(baseTime - i * 1_000).toISOString();
  }
  const prunedIds = pruneClosedIds(rawClosedIds, { now: baseTime });
  assert.equal(Object.keys(prunedIds).length, OPEN_TASKS_MAX_CLOSED_IDS);
  assert.ok(Object.hasOwn(prunedIds, "tomb-0"));
  assert.equal(Object.hasOwn(prunedIds, `tomb-${OPEN_TASKS_MAX_CLOSED_IDS + 24}`), false, "oldest tombstones evicted past cap");
});

test("rejects invalid slugs, invalid ids, secret-shaped raw ids, field bounds, control chars, secrets, and symlinks", async (t) => {
  const stateDir = await makeStateDir(t);
  const slug = "atlas";

  assert.throws(() => safeOpenTasksBotSlug("../escape"), /Invalid bot slug/u);
  assert.throws(() => safeOpenTasksBotSlug("BadSlug"), /Invalid bot slug/u);
  assert.throws(() => safeOpenTasksBotSlug("a/b"), /Invalid bot slug/u);
  assert.throws(() => safeOpenTasksBotSlug(""), /Invalid bot slug/u);

  assert.throws(() => safeOpenTaskId("../escape"), /Task id/u);
  assert.throws(() => safeOpenTaskId(""), /Task id/u);
  assert.throws(() => safeOpenTaskId("a/b"), /Task id/u);
  // Raw caller-provided id screened for secrets BEFORE lowercasing/normalization
  assert.throws(() => safeOpenTaskId("ghp_abcdefghijklmnopqrstuvwxyz0123456789"), /Vault/u);
  assert.throws(() => safeOpenTaskId("AKIAIOSFODNN7EXAMPLE"), /Vault/u);
  assert.throws(() => safeOpenTaskId("sk-proj-abcdefghijklmnopqrstuvwxyz123456"), /Vault/u);
  assert.throws(() => safeOpenTaskId("bad\u0007id"), /control character/u);

  await assert.rejects(() => upsertOpenTask(stateDir, slug, { title: "   " }), /title is required/u);
  await assert.rejects(() => upsertOpenTask(stateDir, slug, { title: "x".repeat(OPEN_TASK_TITLE_MAX + 1) }), /limit is/u);
  await assert.rejects(() => upsertOpenTask(stateDir, slug, { title: "Ok", nextStep: "x".repeat(OPEN_TASK_FIELD_MAX + 1) }), /limit is/u);
  await assert.rejects(() => upsertOpenTask(stateDir, slug, { title: "Bad\u0007bell" }), /control character/u);
  await assert.rejects(() => upsertOpenTask(stateDir, slug, { title: "Bad\u000bvtab" }), /control character/u);
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { title: "Use token", lastVerified: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" }),
    /Vault/u,
  );
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { title: "Key", nextStep: "sk-proj-abcdefghijklmnopqrstuvwxyz123456" }),
    /Vault/u,
  );
  await assert.rejects(
    () => upsertOpenTask(stateDir, slug, { title: "Auth", lastVerified: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0In0.sig1234567890" }),
    /Vault/u,
  );

  // Symlink/junction at stateDir itself is refused on read and write (works on Windows via junction too)
  const outside = await mkdtemp(path.join(tmpdir(), "threebot-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const parentDir = await makeStateDir(t);
  const linkedStateDir = path.join(parentDir, "linked-open-tasks");
  await symlink(outside, linkedStateDir, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(() => readOpenTasks(linkedStateDir, slug), /regular directory/u);
  await assert.rejects(() => upsertOpenTask(linkedStateDir, slug, { title: "Should fail" }), /regular directory/u);

  // Symlink directly at <stateDir>/<slug>.json is refused on both read and write (O_NOFOLLOW / lstat)
  const outsideFile = path.join(outside, "target.json");
  await writeFile(outsideFile, JSON.stringify({ version: 1, tasks: [] }));
  let fileLinkCreated = false;
  try {
    await symlink(outsideFile, openTasksFile(stateDir, slug), "file");
    fileLinkCreated = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.diagnostic("File symlinks require elevated privileges on this Windows host; directory junction guard verified.");
  }
  if (fileLinkCreated) {
    await assert.rejects(() => readOpenTasks(stateDir, slug), /regular file/u);
    await assert.rejects(() => upsertOpenTask(stateDir, slug, { title: "Must not follow file symlink" }), /regular file/u);
  }
});

test("serializes concurrent upserts without losing entries", async (t) => {
  const stateDir = await makeStateDir(t);
  const slug = "atlas";
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      upsertOpenTask(stateDir, slug, { id: `concurrent-${i}`, title: `Concurrent task ${i}` }),
    ),
  );
  const tasks = await readOpenTasks(stateDir, slug);
  assert.equal(tasks.length, 8);
});
