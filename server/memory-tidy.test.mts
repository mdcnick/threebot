import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryTidyPrompt, MEMORY_TIDY_PROMPT, MEMORY_TIDY_TITLE, findMemoryTidy, listScheduledTasks, memoryTidySchedule, memoryTidyTime, setMemoryTidy, type MemoryTidyTask } from "./memory-tidy.mts";

function fakeClient(tasks: MemoryTidyTask[]) {
  const calls: { tag: string; payload: Record<string, unknown> }[] = [];
  return {
    calls,
    stream(tag: string, _payload: unknown, onItem: (event: { tasks: MemoryTidyTask[] }) => void) {
      calls.push({ tag, payload: {} });
      queueMicrotask(() => onItem({ tasks }));
      return { cancel() {}, done: Promise.resolve() };
    },
    async call(tag: string, payload: any) {
      calls.push({ tag, payload });
      if (tag === "scheduledTasks.upsert") return { task: { ...payload, id: payload.id ?? "task-1", title: MEMORY_TIDY_TITLE, projectId: "project-1", threadId: payload.threadId ?? null } };
      if (tag === "scheduledTasks.setEnabled") return { task: { ...tasks[0], enabled: payload.enabled } };
      return {};
    },
  };
}

const bot = { slug: "alpha", name: "Alpha", projectId: "project-1", mainThreadId: "thread-1", dataDir: "/tmp", workspaceRoot: "/tmp" } as any;
const modelSelection = { instanceId: "pi", model: "cheap" };
const task: MemoryTidyTask = {
  id: "task-1", title: MEMORY_TIDY_TITLE, enabled: true, threadId: "routine-thread", threadMode: "fresh_session",
  schedule: { type: "fixed_time", timeOfDay: "03:30" }, projectId: "project-1", lastRunAt: null, lastRunStatus: null, lastRunError: null,
};

test("the prompt uses the current memory model and its snapshot budget", () => {
  assert.match(MEMORY_TIDY_PROMPT, /200 lines/u);
  assert.match(MEMORY_TIDY_PROMPT, /8,000 characters/u);
  assert.match(MEMORY_TIDY_PROMPT, /memory\/log\.md/u);
  assert.match(MEMORY_TIDY_PROMPT, /memory\/notes\/<topic>\.md/u);
  assert.match(MEMORY_TIDY_PROMPT, /past-dated future items/u);
  assert.match(MEMORY_TIDY_PROMPT, /one short paragraph/u);
});

test("nightly and weekly schedules use the server clock and Monday for weekly", () => {
  assert.deepEqual(memoryTidySchedule("nightly"), { type: "fixed_time", timeOfDay: "03:30" });
  assert.deepEqual(memoryTidySchedule("weekly"), { type: "fixed_time", timeOfDay: "03:30", weekdays: [1] });
  assert.deepEqual(memoryTidySchedule("weekly", "04:12"), { type: "fixed_time", timeOfDay: "04:12", weekdays: [1] });
});

test("memoryTidyTime is deterministic, stays in 03:00–04:29, and separates bots in a shared project", () => {
  // Pinned vectors guard the SHA-256 uint32 BE % 90 mapping across both 03:xx and 04:xx halves.
  assert.equal(memoryTidyTime({ projectId: "project-1", slug: "alpha" }), "03:36");
  assert.equal(memoryTidyTime({ projectId: "project-1", slug: "delta" }), "04:05");
  assert.notEqual(
    memoryTidyTime({ projectId: "shared-project", slug: "alpha" }),
    memoryTidyTime({ projectId: "shared-project", slug: "beta" }),
  );
  for (let i = 0; i < 60; i++) {
    const time = memoryTidyTime({ projectId: `proj-${i}`, slug: `bot-${i}` });
    assert.match(time, /^0(?:3:[0-5]\d|4:[0-2]\d)$/, `out of window: ${time}`);
  }
});

test("creating the routine uses a dedicated fresh-session thread and auto-accept edits", async () => {
  const client = fakeClient([]);
  const result = await setMemoryTidy({ client, bot, frequency: "nightly", modelSelection });
  assert.equal(result.created, true);
  const upsert = client.calls.find((call) => call.tag === "scheduledTasks.upsert")!.payload;
  assert.equal(upsert.threadId, null);
  assert.equal(upsert.threadMode, "fresh_session");
  assert.equal(upsert.runtimeMode, "auto-accept-edits");
  assert.equal(upsert.enabled, true);
  assert.equal(upsert.title, MEMORY_TIDY_TITLE);
  assert.equal(upsert.prompt, MEMORY_TIDY_PROMPT);
  assert.deepEqual(upsert.schedule, { type: "fixed_time", timeOfDay: memoryTidyTime(bot) });
  assert.equal("gateScript" in upsert, false);
  assert.deepEqual(upsert.modelSelection, modelSelection);
  assert.equal(upsert.createdBy, "user");
});

test("editing the frequency keeps the same task and its bound conversation, and staggers legacy 03:30", async () => {
  const client = fakeClient([task]);
  const result = await setMemoryTidy({ client, bot, frequency: "weekly", modelSelection });
  assert.equal(result.created, false);
  const upsert = client.calls.find((call) => call.tag === "scheduledTasks.upsert")!.payload;
  assert.equal(upsert.id, "task-1");
  assert.equal(upsert.requireExisting, true);
  assert.equal(upsert.threadId, "routine-thread");
  assert.equal(upsert.threadMode, "fresh_session");
  assert.deepEqual(upsert.schedule, { type: "fixed_time", timeOfDay: memoryTidyTime(bot), weekdays: [1] });
  assert.equal("gateScript" in upsert, false);
});

test("a custom timeOfDay survives weekly -> off -> nightly, while non-fixed or invalid schedules get staggered", async () => {
  const customTask: MemoryTidyTask = { ...task, schedule: { type: "fixed_time", timeOfDay: "05:15", weekdays: [1] } };
  const c1 = fakeClient([customTask]);
  await setMemoryTidy({ client: c1, bot, frequency: "off", modelSelection });
  const c2 = fakeClient([{ ...customTask, enabled: false }]);
  await setMemoryTidy({ client: c2, bot, frequency: "nightly", modelSelection });
  const upsertCustom = c2.calls.find((call) => call.tag === "scheduledTasks.upsert")!.payload;
  assert.deepEqual(upsertCustom.schedule, { type: "fixed_time", timeOfDay: "05:15" });

  // Single-digit H:MM from T3/MCP is normalized: 5:15 is preserved as 05:15, while 3:30 is treated as legacy.
  const cSingle = fakeClient([{ ...task, schedule: { type: "fixed_time", timeOfDay: "5:15" } }]);
  await setMemoryTidy({ client: cSingle, bot, frequency: "weekly", modelSelection });
  assert.deepEqual(cSingle.calls.find((call) => call.tag === "scheduledTasks.upsert")!.payload.schedule, { type: "fixed_time", timeOfDay: "05:15", weekdays: [1] });

  const cLegacySingle = fakeClient([{ ...task, schedule: { type: "fixed_time", timeOfDay: "3:30" } }]);
  await setMemoryTidy({ client: cLegacySingle, bot, frequency: "weekly", modelSelection });
  assert.deepEqual(cLegacySingle.calls.find((call) => call.tag === "scheduledTasks.upsert")!.payload.schedule, { type: "fixed_time", timeOfDay: memoryTidyTime(bot), weekdays: [1] });

  for (const badSchedule of [{ type: "interval", everyMs: 3_600_000 }, { type: "fixed_time", timeOfDay: "25:99" }]) {
    const c = fakeClient([{ ...task, schedule: badSchedule }]);
    await setMemoryTidy({ client: c, bot, frequency: "weekly", modelSelection });
    const upsert = c.calls.find((call) => call.tag === "scheduledTasks.upsert")!.payload;
    assert.deepEqual(upsert.schedule, { type: "fixed_time", timeOfDay: memoryTidyTime(bot), weekdays: [1] });
  }
});

test("off pauses the routine and keeps it", async () => {
  const client = fakeClient([task]);
  const result = await setMemoryTidy({ client, bot, frequency: "off", modelSelection });
  assert.equal(result.created, false);
  assert.equal((result.task as MemoryTidyTask).enabled, false);
  assert.ok(!client.calls.some((call) => call.tag === "scheduledTasks.upsert"));
  assert.deepEqual(client.calls.find((call) => call.tag === "scheduledTasks.setEnabled")!.payload, { id: "task-1", enabled: false });
});

test("off with no routine creates nothing", async () => {
  const client = fakeClient([]);
  assert.deepEqual(await setMemoryTidy({ client, bot, frequency: "off", modelSelection }), { task: null, created: false });
  assert.ok(!client.calls.some((call) => call.tag === "scheduledTasks.upsert" || call.tag === "scheduledTasks.setEnabled"));
});

test("a linked id wins over the title, and a legacy title still links", async () => {
  const renamed = { ...task, title: "Nightly cleanup" };
  assert.equal((await findMemoryTidy(fakeClient([renamed]), { ...bot, memoryTidyRoutineId: "task-1" }))?.id, "task-1");
  assert.equal((await findMemoryTidy(fakeClient([task]), bot))?.id, "task-1");
  assert.equal(await findMemoryTidy(fakeClient([{ ...task, projectId: "other" }]), bot), null);
});

test("the routine list waits for the first snapshot", async () => {
  const client = fakeClient([task]);
  assert.deepEqual(await listScheduledTasks(client), [task]);
});


test("adopted Bot tidy targets only its .bot/memory folder", async () => {
  const adopted = { ...bot, adopted: true };
  const prompt = memoryTidyPrompt(adopted);
  assert.match(prompt, /`\.bot\/memory\/` folder/);
  assert.match(prompt, /`\.bot\/memory\/MEMORY.md`/);
  assert.match(prompt, /`\.bot\/memory\/log.md`/);
  assert.doesNotMatch(prompt, /`memory\//);
  const client = fakeClient([]);
  await setMemoryTidy({ client, bot: adopted, frequency: "nightly", modelSelection });
  assert.equal(client.calls.find((call) => call.tag === "scheduledTasks.upsert")!.payload.prompt, prompt);
});

test("changing the frequency keeps the model chosen for the tidy", async () => {
  const chosen = { instanceId: "pi", model: "tidy-model", options: [{ id: "thinking", value: "low" }] };
  const client = fakeClient([{ ...task, modelSelection: chosen }]);
  await setMemoryTidy({ client, bot, frequency: "weekly", modelSelection });
  const upsert = client.calls.find((call) => call.tag === "scheduledTasks.upsert")!.payload;
  assert.deepEqual(upsert.modelSelection, chosen);
});
