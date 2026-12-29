// Synthetic conversations and rosters shaped like the long-lived Bots the benchmarks stand in for:
// a deterministic mix of messages, tool calls, checklists, pages and cards. No real data, no network.

/** Small seeded generator (mulberry32), so every run and every version under test gets the same rows. */
export function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = "the build passed after moving a cache key into the shared module and checking each caller for stale rows before release notes went out".split(" ");
const THREAD = "thread-mega";
const ROOT = "/home/bot/work/alpha";
const START = Date.parse("2026-06-01T08:00:00Z");
const stamp = (minutes: number) => new Date(START + minutes * 60_000).toISOString();

export type Item = { id: string; type: string; runId: string | null; ordinal: number; status: string; [key: string]: unknown };
export type Transcript = { threadId: string; items: Record<string, Item>; runs: Record<string, any>; requests: Record<string, any>; subagents: Record<string, any>; lastReply: Item };

/** `count` turn items over as many turns as they fill (about 16 a turn). The last reply is still streaming. */
export function transcript(count: number, seed = 7): Transcript {
  const next = random(seed);
  const text = (words: number) => Array.from({ length: words }, () => WORDS[Math.floor(next() * WORDS.length)]).join(" ");
  const items: Record<string, Item> = {}, runs: Record<string, any> = {}, requests: Record<string, any> = {}, subagents: Record<string, any> = {};
  let ordinal = 0, turn = 0, lastReply!: Item;
  while (ordinal < count) {
    const runId = `${THREAD}:run:ordinal:${turn}`;
    const minute = turn * 25;
    const add = (type: string, fields: Record<string, unknown>): Item => {
      const at = stamp(minute + (ordinal % 20));
      const item = { id: `${THREAD}:item:${ordinal}`, threadId: THREAD, runId, ordinal: ordinal++, type, status: "completed", title: null, startedAt: at, completedAt: at, updatedAt: at, parentItemId: null, ...fields } as Item;
      items[item.id] = item;
      return item;
    };
    add("user_message", { messageId: `message-${turn}`, text: text(18), attachments: [] });
    add("reasoning", { text: text(30) });
    if (turn % 3 === 0) add("todo_list", { planId: turn % 2 ? `plan-${turn}` : null, items: [{ text: "Check", status: "completed" }] });
    for (let step = 0; step < 4; step++) {
      add("command_execution", { title: "Ran command", input: `npm test -- ${text(4)}`, output: text(40), exitCode: 0, nativeItemRef: { driver: "codex", nativeId: `call-${ordinal}` } });
      add("dynamic_tool", { toolName: "read_file", input: JSON.stringify({ path: `${ROOT}/src/file-${ordinal % 90}.ts` }), output: text(50) });
      add("file_change", { fileName: `${ROOT}/src/file-${ordinal % 90}.ts`, diffStr: `@@ -1 +1 @@\n-${text(6)}\n+${text(6)}` });
    }
    if (turn % 5 === 0) add("dynamic_tool", { toolName: "html_render", input: JSON.stringify({ path: `${ROOT}/pages/report-${turn}.html` }), output: { htmlRender: { attachmentId: `page-${turn}`, title: "Report", height: 480 } } });
    if (turn % 9 === 0) {
      const row = add("subagent", { subagentId: `agent-${turn}`, childThreadId: `child-${turn}`, title: "Review" });
      subagents[`agent-${turn}`] = { ...row, id: `agent-${turn}`, type: undefined, result: null };
    }
    if (turn % 7 === 0) {
      const requestId = `request-${turn}`;
      requests[requestId] = { id: requestId, kind: "command", status: "resolved" };
      add("approval_request", { requestId, requestKind: "command", prompt: "Run the tests?" });
    }
    add("checkpoint", {});
    lastReply = add("assistant_message", { messageId: `reply-${turn}`, text: `${text(60)}\n\nSee [the notes](library/notes-${turn}.md) and https://example.com/${turn}.`, attachments: [], streaming: false });
    runs[runId] = { id: runId, ordinal: turn, status: "completed", userMessageId: `message-${turn}`, requestedAt: stamp(minute), startedAt: stamp(minute), completedAt: stamp(minute + 20), modelSelection: { instanceId: "codex", model: turn % 200 < 100 ? "model-a" : "model-b" } };
    turn++;
  }
  const lastRun = runs[lastReply.runId!];
  lastRun.status = "running";
  lastRun.completedAt = null;
  lastReply = { ...lastReply, status: "running", streaming: true };
  items[lastReply.id] = lastReply;
  return { threadId: THREAD, items, runs, requests, subagents, lastReply };
}

export const bot = {
  slug: "alpha", name: "Alpha", label: "", workspaceRoot: ROOT, mainThreadId: THREAD, environmentId: "local", projectId: "project-alpha",
  shape: "sphere", color: "teal", section: null, pinned: false, hidden: false, primary: true, notifications: true, createdAt: stamp(0),
};

/** A roster of `bots` Bots and a shell of `threads` threads, the first of them the Bots' own chats. */
export function roster(bots: number, threads: number) {
  const list = Array.from({ length: bots }, (_, i) => ({ ...bot, slug: `bot-${i}`, name: `Bot ${i}`, mainThreadId: `thread-${i}`, projectId: `project-${i}`, primary: i === 0 }));
  const shells = Array.from({ length: threads }, (_, i) => ({
    id: `thread-${i}`, projectId: `project-${i % bots}`, title: `Conversation ${i}`, status: "idle", activeRunId: null, latestRunId: null,
    modelSelection: { instanceId: "codex", model: "model-a" }, runtimeMode: "auto", pendingRuntimeRequest: null, latestVisibleMessage: null, latestUserMessageAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: `thread-${i}` }, archivedAt: null, lastVisitedAt: null, createdAt: stamp(i), updatedAt: stamp(i),
  }));
  return { bots: list, shells };
}
