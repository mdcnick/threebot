import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Bot } from "./main-bot.mts";
import type { RoutineRecord } from "./routine-alerts.mts";
import { ROUTINE_PROGRESS_MAX_BYTES, routineProgressFile, saveRoutineProgress } from "./routine-progress.mts";
import { AMBIGUOUS_PROGRESS, CONFLICT_PROGRESS, REMOTE_PROGRESS, RUNNING_PROGRESS, createRoutineProgressRoutes, type ProgressRoutineTask } from "./routes/routine-progress.mts";

type TestBot = Pick<Bot, "slug" | "workspaceRoot" | "environmentId" | "projectId" | "mainThreadId" | "adopted">;

async function folder(t: TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "routine-progress-route-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const botOf = (slug: string, workspaceRoot: string, patch: Partial<TestBot> = {}): TestBot => ({
  slug, workspaceRoot, environmentId: "local", projectId: "project", mainThreadId: `thread-${slug}`, adopted: false, ...patch,
});

const request = (method: string) => ({ method, url: "/", on: () => {} }) as unknown as IncomingMessage;
const response = () => {
  const result = { status: 0, body: "", headers: {} as Record<string, string> };
  return Object.assign(result, {
    setHeader() {},
    writeHead: (status: number, headers?: Record<string, string>) => { result.status = status; Object.assign(result.headers, headers); return result; },
    end: (body: string) => { result.body = body; },
  }) as unknown as ServerResponse & { status: number; body: string; headers: Record<string, string> };
};
const url = (slug: string, routineId: string) => new URL(`/api/bots/${slug}/routines/${encodeURIComponent(routineId)}/progress`, "http://x");

function routesFor({ bots, tasks, records = {}, localId = "local", body }: {
  bots: TestBot[];
  tasks: ProgressRoutineTask[];
  records?: Record<string, RoutineRecord>;
  localId?: string | null;
  body?: unknown;
}) {
  const seen = { tasks: 0, bodies: 0 };
  const routes = createRoutineProgressRoutes({
    getBot: async (slug) => (bots.find((bot) => bot.slug === slug) ?? null) as Bot | null,
    listBots: async () => bots as Bot[],
    records: async () => records,
    listTasks: async () => { seen.tasks++; return tasks; },
    localEnvironmentId: async () => localId,
    readBody: async () => { seen.bodies++; return body ?? {}; },
  });
  return { routes, seen };
}

test("GET returns a local Bot's note with its date and size", async (t) => {
  const directory = await folder(t);
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." });
  const { routes } = routesFor({ bots: [botOf("lab", directory)], tasks: [{ id: "task-1", projectId: "project", threadId: null }] });
  const res = response();
  assert.equal(await routes.handle(request("GET"), res, url("lab", "task-1")), true);
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.available, true);
  assert.equal(body.status, "ok");
  assert.equal(body.progress, "Handled up to #40.");
  assert.equal(body.maxBytes, ROUTINE_PROGRESS_MAX_BYTES);
  assert.ok(Number.isFinite(Date.parse(body.updatedAt)));
  assert.match(res.headers["cache-control"], /no-store/u);
});

test("GET reports a note past the cap as too_large instead of an error, and DELETE can still clear it", async (t) => {
  const directory = await folder(t);
  const file = routineProgressFile(directory, "task-1");
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "small" });
  await writeFile(file, "x".repeat(ROUTINE_PROGRESS_MAX_BYTES + 10));
  const { routes } = routesFor({ bots: [botOf("lab", directory)], tasks: [{ id: "task-1", projectId: "project", threadId: null }] });

  const read = response();
  await routes.handle(request("GET"), read, url("lab", "task-1"));
  assert.equal(read.status, 200);
  const note = JSON.parse(read.body);
  assert.equal(note.status, "too_large");
  assert.equal(note.progress, null);
  assert.equal(note.bytes, ROUTINE_PROGRESS_MAX_BYTES + 10);
  assert.equal(note.maxBytes, ROUTINE_PROGRESS_MAX_BYTES);

  const clear = routesFor({ bots: [botOf("lab", directory)], tasks: [{ id: "task-1", projectId: "project", threadId: null }], body: { expectedUpdatedAt: note.updatedAt } });
  const cleared = response();
  await clear.routes.handle(request("DELETE"), cleared, url("lab", "task-1"));
  assert.equal(cleared.status, 200);
  assert.deepEqual(JSON.parse(cleared.body), { available: true, cleared: true });
  assert.equal((await readFile(file, "utf8").catch(() => null)), null);
});

test("DELETE refuses a newer note and keeps it, then clears the version the user reviewed", async (t) => {
  const directory = await folder(t);
  const file = routineProgressFile(directory, "task-1");
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." });
  const stale = routesFor({ bots: [botOf("lab", directory)], tasks: [{ id: "task-1", projectId: "project", threadId: null }], body: { expectedUpdatedAt: "2020-01-01T00:00:00.000Z" } });
  const conflict = response();
  await stale.routes.handle(request("DELETE"), conflict, url("lab", "task-1"));
  assert.equal(conflict.status, 409);
  assert.equal(JSON.parse(conflict.body).code, "conflict");
  assert.match(JSON.parse(conflict.body).updatedAt, /^\d{4}-/u);
  assert.equal(JSON.parse(conflict.body).message, CONFLICT_PROGRESS);
  assert.equal(await readFile(file, "utf8"), "Handled up to #40.");

  const read = response();
  await stale.routes.handle(request("GET"), read, url("lab", "task-1"));
  const current = routesFor({ bots: [botOf("lab", directory)], tasks: [{ id: "task-1", projectId: "project", threadId: null }], body: { expectedUpdatedAt: JSON.parse(read.body).updatedAt } });
  const cleared = response();
  await current.routes.handle(request("DELETE"), cleared, url("lab", "task-1"));
  assert.equal(cleared.status, 200);
  assert.equal(await readFile(file, "utf8").catch(() => null), null);
});

test("DELETE without a version clears, and an invalid version is refused", async (t) => {
  const directory = await folder(t);
  const file = routineProgressFile(directory, "task-1");
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." });
  const invalid = routesFor({ bots: [botOf("lab", directory)], tasks: [{ id: "task-1", projectId: "project", threadId: null }], body: { expectedUpdatedAt: "yesterday" } });
  const bad = response();
  await invalid.routes.handle(request("DELETE"), bad, url("lab", "task-1"));
  assert.equal(bad.status, 400);
  assert.equal(await readFile(file, "utf8"), "Handled up to #40.");

  const plain = routesFor({ bots: [botOf("lab", directory)], tasks: [{ id: "task-1", projectId: "project", threadId: null }] });
  const res = response();
  await plain.routes.handle(request("DELETE"), res, url("lab", "task-1"));
  assert.equal(res.status, 200);
  assert.equal(await readFile(file, "utf8").catch(() => null), null);
});

test("DELETE refuses while a run is in progress", async (t) => {
  const directory = await folder(t);
  const file = routineProgressFile(directory, "task-1");
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." });
  const { routes } = routesFor({ bots: [botOf("lab", directory)], tasks: [{ id: "task-1", projectId: "project", threadId: null, lastRunStatus: "running" }] });
  const res = response();
  await routes.handle(request("DELETE"), res, url("lab", "task-1"));
  assert.equal(res.status, 409);
  assert.deepEqual(JSON.parse(res.body), { code: "running", message: RUNNING_PROGRESS });
  assert.equal(await readFile(file, "utf8"), "Handled up to #40.");
});

test("DELETE refuses when lastRunStatus is succeeded with lastRunInProgress=true, but allows queued or non-succeeded statuses", async (t) => {
  const directory = await folder(t);
  const file = routineProgressFile(directory, "task-1");
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." });

  // Succeeded dispatch with triggered turn still in progress -> 409 running.
  const inProgress = routesFor({
    bots: [botOf("lab", directory)],
    tasks: [{ id: "task-1", projectId: "project", threadId: null, lastRunStatus: "succeeded", lastRunInProgress: true }],
  });
  const blocked = response();
  await inProgress.routes.handle(request("DELETE"), blocked, url("lab", "task-1"));
  assert.equal(blocked.status, 409);
  assert.deepEqual(JSON.parse(blocked.body), { code: "running", message: RUNNING_PROGRESS });
  assert.equal(await readFile(file, "utf8"), "Handled up to #40.");

  // Queued takes precedence over lastRunInProgress (reported status is "queued", not "running").
  const queued = routesFor({
    bots: [botOf("lab", directory)],
    tasks: [{ id: "task-1", projectId: "project", threadId: null, lastRunStatus: "succeeded", lastRunQueued: true, lastRunInProgress: true }],
  });
  const allowedQueued = response();
  await queued.routes.handle(request("DELETE"), allowedQueued, url("lab", "task-1"));
  assert.equal(allowedQueued.status, 200);
  assert.equal(await readFile(file, "utf8").catch(() => null), null);

  // Non-succeeded statuses ignore lastRunInProgress.
  for (const lastRunStatus of ["failed", "never", null] as const) {
    await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #50." });
    const nonSucceeded = routesFor({
      bots: [botOf("lab", directory)],
      tasks: [{ id: "task-1", projectId: "project", threadId: null, lastRunStatus, lastRunInProgress: true }],
    });
    const res = response();
    await nonSucceeded.routes.handle(request("DELETE"), res, url("lab", "task-1"));
    assert.equal(res.status, 200, `status ${String(lastRunStatus)} must not be blocked`);
    assert.equal(await readFile(file, "utf8").catch(() => null), null);
  }
});

test("an ambiguous routine is refused on both reads and never touches the note", async (t) => {
  const directory = await folder(t);
  const file = routineProgressFile(directory, "task-1");
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." });
  const lab = botOf("lab", directory);
  const other = botOf("other", directory);
  const { routes } = routesFor({ bots: [lab, other], tasks: [{ id: "task-1", projectId: "project", threadId: "own-thread" }] });
  for (const method of ["GET", "DELETE"]) {
    const res = response();
    await routes.handle(request(method), res, url("lab", "task-1"));
    assert.equal(res.status, 409, method);
    assert.deepEqual(JSON.parse(res.body), { code: "ambiguous", message: AMBIGUOUS_PROGRESS });
  }
  assert.equal(await readFile(file, "utf8"), "Handled up to #40.");
});

test("another Bot's routine is not found, and its note stays", async (t) => {
  const directory = await folder(t);
  const file = routineProgressFile(directory, "task-1");
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." });
  const lab = botOf("lab", directory);
  const other = botOf("other", directory, { projectId: "elsewhere" });
  const { routes } = routesFor({ bots: [lab, other], tasks: [{ id: "task-1", projectId: "project", threadId: other.mainThreadId }] });
  const res = response();
  await routes.handle(request("GET"), res, url("lab", "task-1"));
  assert.equal(res.status, 404);
  assert.equal(await readFile(file, "utf8"), "Handled up to #40.");
});

test("a Bot hosted on another machine never reaches this disk", async (t) => {
  const directory = await folder(t);
  const file = routineProgressFile(directory, "task-1");
  await saveRoutineProgress({ botDir: directory, routineId: "task-1", content: "Handled up to #40." });
  const { routes, seen } = routesFor({ bots: [botOf("lab", directory, { environmentId: "elsewhere" })], tasks: [{ id: "task-1", projectId: "project", threadId: null }], localId: "local-id" });
  const read = response();
  await routes.handle(request("GET"), read, url("lab", "task-1"));
  assert.equal(read.status, 200);
  assert.deepEqual(JSON.parse(read.body), { available: false, reason: "remote" });
  const clear = response();
  await routes.handle(request("DELETE"), clear, url("lab", "task-1"));
  assert.equal(clear.status, 409);
  assert.deepEqual(JSON.parse(clear.body), { code: "remote", message: REMOTE_PROGRESS });
  assert.equal(seen.tasks, 0, "a remote Bot's routines are never looked up on this machine");
  assert.equal(await readFile(file, "utf8"), "Handled up to #40.");
});

test("an unknown Bot or routine is 404 and a missing note reads as empty", async (t) => {
  const directory = await folder(t);
  const { routes } = routesFor({ bots: [botOf("lab", directory)], tasks: [{ id: "task-1", projectId: "project", threadId: null }] });
  const missingBot = response();
  await routes.handle(request("GET"), missingBot, url("ghost", "task-1"));
  assert.equal(missingBot.status, 404);
  const missingRoutine = response();
  await routes.handle(request("GET"), missingRoutine, url("lab", "task-2"));
  assert.equal(missingRoutine.status, 404);
  const empty = response();
  await routes.handle(request("GET"), empty, url("lab", "task-1"));
  assert.equal(empty.status, 200);
  assert.equal(JSON.parse(empty.body).status, "ok");
  assert.equal(JSON.parse(empty.body).progress, null);
  assert.equal(JSON.parse(empty.body).updatedAt, null);
});

test("an unavailable T3 routine list is a retryable 503, and other paths are not this route's", async (t) => {
  const directory = await folder(t);
  const routes = createRoutineProgressRoutes({
    getBot: async () => botOf("lab", directory) as Bot,
    listBots: async () => [botOf("lab", directory) as Bot],
    records: async () => ({}),
    listTasks: async () => { throw new Error("T3 timed out"); },
    localEnvironmentId: async () => "local",
    readBody: async () => ({}),
  });
  const res = response();
  await routes.handle(request("GET"), res, url("lab", "task-1"));
  assert.equal(res.status, 503);
  const other = response();
  assert.equal(await routes.handle(request("GET"), other, new URL("/api/bots/lab/routines/task-1", "http://x")), false);
  assert.equal(other.status, 0);
});
