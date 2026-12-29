import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildOnce, entryChunk } from "./support.mts";

// A Bot's topics: which T3 threads are one more conversation with it, held back while they may be a routine's run.
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent",
  plugins: [{
    name: "topics-test-entry",
    resolveId: (id) => id.endsWith("virtual:topics-test") ? "\0topics-test" : undefined,
    load: (id) => id === "\0topics-test" ? `
      export * from ${JSON.stringify(`${src}lib/topics.ts`)};
      export { threadIdentity, variantShape } from ${JSON.stringify(`${src}lib/threadFamily.ts`)};
      export { threadKey } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:topics-test", write: false },
});
const { botTopics, threadIdentity, variantShape, threadKey } = await import(`data:text/javascript;base64,${Buffer.from(entryChunk(bundle).code).toString("base64")}`);

type Patch = Record<string, unknown>;
type Topic = { key: string; closed: boolean; at: string };
const at = "2026-12-01T10:00:00.000Z";
const minute = (n: number) => new Date(Date.parse(at) + n * 60_000).toISOString();
const bot = { slug: "roka", name: "Roka", projectId: "project", mainThreadId: "main", workspaceRoot: "/bots/roka", shape: "blob", color: "blue", avatarImage: "/avatars/roka.png" };
const topic = (id: string, extra: Patch = {}) => ({
  id, projectId: "project", title: id, status: "idle", activeRunId: null, latestRunId: null, pendingRuntimeRequest: null, archivedAt: null,
  latestUserMessageAt: at, latestUserAuthoredMessageAt: at, createdBy: "user", settledOverride: null, settledAt: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, createdAt: at, updatedAt: at, lastVisitedAt: at, ...extra,
});
const fromMain = (relationshipToParent: string, extra: Patch = {}) => ({ lineage: { parentThreadId: "main", relationshipToParent, rootThreadId: "main", ...extra } });
const topicsOf = (threads: Record<string, unknown>, options: Patch = {}, owner: Patch = bot) => botTopics(owner, { threads, tasks: [], rooms: {}, origins: {}, ...options });
const keys = (threads: Record<string, unknown>, options: Patch = {}, owner: Patch = bot) => topicsOf(threads, options, owner).topics.map((t: Topic) => t.key);
/** Whether `t`, a topic until patched, is still one. */
const listed = (patch: Patch, { key = "t", options = {}, owner = bot }: { key?: string; options?: Patch; owner?: Patch } = {}) =>
  keys({ main: topic("main"), [key]: topic(key, patch) }, options, owner).includes(key);

test("an ordinary conversation in the Bot's project is a topic, and so is a person's fork, an empty one a person made, and an older shell", () => {
  assert.equal(listed({}), true, "a plain top-level thread");
  assert.equal(listed(fromMain("fork")), true, "a person's fork of the main conversation");
  assert.equal(listed({ latestUserMessageAt: null, latestUserAuthoredMessageAt: null, createdBy: "user" }), true, "empty, created by a person");
  assert.equal(listed({ latestUserAuthoredMessageAt: undefined }), true, "a T3 that doesn't say who wrote");
});

test("each kind of thread that isn't a topic is left out", () => {
  const out: [string, Patch, Parameters<typeof listed>[1]?][] = [
    ["the main conversation", {}, { key: "main" }],
    ["another project", { projectId: "other" }],
    ["archived", { archivedAt: at }],
    ["a subagent", fromMain("subagent")],
    ["a side chat", fromMain("fork", { sideChat: true })],
    ["a workflow step", fromMain("fork", { workflowStep: true })],
    ["delegated from another machine", { delegatedFrom: { environmentId: "desk", threadId: "x" } }],
    ["an avatar drawing job", { title: "Avatar drawing job" }],
    ["a Threebot routine thread", {}, { key: "threebot-routine:daily" }],
    ["moved to another machine", { handoff: { state: "departed" } }],
    ["a worktree elsewhere", { worktreePath: "/work/branch" }],
    ["only automation wrote", { latestUserAuthoredMessageAt: null }],
    ["empty, created by an agent", { latestUserMessageAt: null, latestUserAuthoredMessageAt: null, createdBy: "agent" }],
    ["a room's thread", {}, { options: { rooms: { r: { threadIds: ["t"] } } } }],
    ["the main conversation of a Bot that shares the project", {}, { options: { mains: new Set(["main", "t"]) } }],
    ["the main conversation of another placement", {}, { owner: { ...bot, placements: { old: { environmentId: "local", projectId: "project", mainThreadId: "t", role: "main", updatedAt: at } } } }],
    ["any thread of an adopted Bot", {}, { owner: { ...bot, adopted: true } }],
  ];
  for (const [what, patch, where] of out) assert.equal(listed(patch, where), false, what);
  assert.equal(listed({ handoff: { state: "departing" } }), true, "still leaving: it stays");
  assert.equal(listed({ worktreePath: "/bots/roka/" }), true, "the Bot's own folder, with a trailing slash");
});

test("a Bot on a paired machine lists only that machine's threads, by their store key", () => {
  const desk = { ...bot, environmentId: "desk", activeEnvironmentId: "desk" };
  const deskKey = threadKey({ environmentId: "desk", threadId: "t" });
  const threads = { [threadKey({ environmentId: "desk", threadId: "main" })]: topic("main"), [deskKey]: topic("t"), local: topic("local") };
  assert.deepEqual(keys(threads, {}, desk), [deskKey]);
  assert.equal(keys(threads).includes("local"), true, "the same project id on this machine belongs to a local Bot");
});

test("a thread that may be a routine's run waits for the gateway, then follows what it says", () => {
  const brief = { id: "brief", title: "Morning brief", projectId: "project", threadId: null };
  const run = { title: "Morning brief", latestRunId: "r1" };
  const threads = { main: topic("main"), t: topic("t", run) };
  const ask = (origins: Patch, tasks: unknown[] = [brief], shells = threads) => {
    const { topics, unchecked } = topicsOf(shells, { tasks, origins });
    return { listed: topics.map((t: Topic) => t.key), unchecked };
  };
  assert.deepEqual(ask({}), { listed: [], unchecked: ["t"] }, "named like the routine: held back until asked");
  assert.deepEqual(ask({}, [{ ...brief, title: "Other", threadId: "t" }]), { listed: [], unchecked: ["t"] }, "bound to the routine");
  assert.deepEqual(ask({ t: true }), { listed: [], unchecked: [] }, "a routine started it");
  assert.deepEqual(ask({ t: true }, []), { listed: [], unchecked: [] }, "and that stands once its routine is renamed or deleted");
  assert.deepEqual(ask({ t: false }), { listed: ["t"], unchecked: [] }, "the user started it");
  assert.deepEqual(ask({ t: null }), { listed: ["t"], unchecked: ["t"] }, "the gateway couldn't say: listed, and asked again");
  assert.deepEqual(ask({}, [{ ...brief, projectId: "other" }]), { listed: ["t"], unchecked: [] }, "a routine of another project");
  assert.deepEqual(ask({}, [{ ...brief, environmentId: "desk" }]), { listed: ["t"], unchecked: [] }, "a routine on another machine");
});

test("open topics come first and newest activity first; a visit doesn't reorder, and settlesQuiet closes none", () => {
  const threads = {
    main: topic("main"),
    a: topic("a", { latestUserMessageAt: minute(10) }),
    b: topic("b", { latestRunCompletedAt: minute(30) }),
    c: topic("c", { latestUserMessageAt: minute(50), settledOverride: "settled", settledAt: minute(60) }),
    d: topic("d", { updatedAt: minute(90), lastVisitedAt: minute(90) }),
  };
  const { topics } = topicsOf(threads);
  assert.deepEqual(topics.map((t: Topic) => [t.key, t.closed]), [["b", false], ["a", false], ["d", false], ["c", true]]);
  assert.equal(topics[0].at, minute(30), "a finished run is activity");
  assert.deepEqual(topicsOf(threads, { settlesQuiet: true }).topics.map((t: Topic) => [t.key, t.closed]), [["c", false], ["b", false], ["a", false], ["d", false]]);
});

test("a topic looks like the Bot with its own title; what it starts gets the variant a main-thread subagent would", () => {
  const sub = topic("s", { title: "Check flights", lineage: { parentThreadId: "t", relationshipToParent: "subagent", rootThreadId: "t" } });
  const threads = { main: topic("main"), t: topic("t", { title: "Trip to Japan" }), s: sub };
  const topics = new Set(topicsOf(threads).topics.map((t: Topic) => t.key));
  const own = threadIdentity(bot, "t", threads, topics);
  assert.deepEqual([own.name, own.shape, own.color, own.avatarImage], ["Trip to Japan", bot.shape, bot.color, bot.avatarImage]);
  assert.notEqual(threadIdentity(bot, "t", threads).shape, bot.shape, "a thread the list leaves out, such as a routine's run, keeps its variant");
  const child = threadIdentity(bot, "s", threads, topics);
  const underMain = threadIdentity(bot, "s", { ...threads, s: { ...sub, ...fromMain("subagent") } });
  assert.equal(child.shape, underMain.shape);
  assert.equal(child.shape, variantShape(bot.shape, "s"));
  assert.notEqual(child.shape, bot.shape);
  assert.equal(child.avatarImage, undefined);
});
