import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// T3 Code's link, move and feedback cards, newer requests and timeline items (pingdotgg/t3code
// packages/contracts orchestrationV2.ts). Real React DOM and store; only T3's RPC transport is mocked.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://t3-cards.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "t3-cards-test-entry", resolveId: (id) => id.endsWith("virtual:t3-cards-tests") ? "\0t3-cards-tests" : undefined,
    load: (id) => id === "\0t3-cards-tests" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { RequestCard, TimelineLine, UnknownItemLine } from ${JSON.stringify(`${src}components/T3Cards.tsx`)};
      export { buildEntries } from ${JSON.stringify(`${src}lib/transcript.ts`)};
      export { requestEntryId } from ${JSON.stringify(`${src}lib/runtimeRequests.ts`)};
      export * as cards from ${JSON.stringify(`${src}lib/t3Cards.ts`)};
      export { workState } from ${JSON.stringify(`${src}lib/workOverview.ts`)};
      export { threadDot } from ${JSON.stringify(`${src}lib/notificationDots.ts`)};
      export { useApp, botStatus } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:t3-cards-tests", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-t3-cards-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, RequestCard, TimelineLine, UnknownItemLine, buildEntries, requestEntryId, cards, workState, threadDot, useApp, botStatus, t3 } = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

const STAMP = "2026-12-08T10:00:00.000Z";
const item = (type, extra: Record<string, unknown> = {}): any => ({ id: `${type}-1`, threadId: "thread-1", runId: "run-1", ordinal: 1, status: "waiting", title: null, type, startedAt: STAMP, completedAt: null, updatedAt: STAMP, parentItemId: null, ...extra });
const link = (extra = {}) => item("link_request", { reason: "Run the tests on the build box.", hint: "build box", requestedAccess: "auto", linkStatus: "pending", ...extra });
const handoff = (extra = {}) => item("handoff_request", { environmentId: "env-studio", label: "Studio", continuationPrompt: "Finish the release", handoffStatus: "pending", ...extra });
const traceOf = (text) => ({ turns: 2, textTurns: text ? 1 : 0, truncated: false, entries: [{ turn: 1, type: "tool", tool: "t3_thread_read", outcome: "error", durationMs: 1200 }, { turn: 2, type: "user", length: 12, ...(text ? { text: "Hello there" } : {}) }] });
const feedback = (extra = {}) => item("feedback_request", { preview: { kind: "bug", subject: "t3_thread_read", expected: "The thread", actual: "An error", workaround: "", trace: traceOf(false) }, conversationTrace: traceOf(true), feedbackStatus: "pending", ...extra });
const ctx = (extra = {}) => ({ bot: { name: "Lab", slug: "lab", workspaceRoot: "/w" }, botsByThread: new Map(), tasks: [], requests: {}, threadId: "thread-1", ...extra });

let root, host, calls, answers;
beforeEach(() => {
  calls = [];
  answers = {};
  t3.call = async (tag, payload) => { calls.push({ tag, payload }); if (tag in answers) return typeof answers[tag] === "function" ? answers[tag](payload) : answers[tag]; return {}; };
  globalThis.fetch = () => assert.fail("HTTP is outside this test boundary");
  useApp.setState({ bots: {}, threads: {}, threadData: {}, previews: {}, machines: [{ environmentId: "env-local", label: "This machine", local: true, status: "online", route: "local" }], toast: null });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const render = async (entry, threadId = "thread-1") => { await act(async () => root.render(h(RequestCard, { entry, threadId }))); await flush(); };
const button = (text) => [...document.querySelectorAll("button")].find((el) => el.textContent.trim() === text);
const click = (el) => act(async () => { el.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); await Promise.resolve(); });
const type = (el, value) => act(async () => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  setter.call(el, value);
  el.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const choose = (el, value) => act(async () => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
  setter.call(el, value);
  el.dispatchEvent(new window.Event("change", { bubbles: true }));
});

test("a server startup warning takes one line until Details opens, without swallowing unrelated notices or sign-ins", async () => {
  const trace = "Send message error Transport [codex_rmcp_client::" + "Transport<Wrapper>".repeat(35) + "] HTTP 500: Internal Server Error";
  const warning = "MCP client for `calendar` failed to start: " + trace + ": " + trace + " https://example.test/approve?code=private";
  const items = [
    item("system_notice", { id: "first", message: warning }),
    item("system_notice", { id: "second", message: "Restarted the workspace", level: "error", ordinal: 2 }),
    item("system_notice", { id: "third", message: warning, mcpSignIn: { server: "docs" }, providerThreadId: "Codex:%3A001", ordinal: 3 }),
    item("system_notice", { id: "inherited", threadId: "parent", mcpSignIn: { server: "docs" }, providerThreadId: "pt", message: "Sign in in parent", ordinal: 4 }),
  ];
  const entries = buildEntries(items, ctx({ environmentId: "remote" }));
  const entry = entries.find((e) => e.id === "first");
  assert.equal(entries.find((e) => e.id === "second").tone, "danger");
  assert.equal(entries.find((e) => e.id === "second").text, "Restarted the workspace");
  assert.deepEqual(entries.filter((e) => e.kind === "mcp-sign-in").map((e) => e.notice), [
    { server: "docs", threadId: "thread-1", providerThreadId: "Codex:%3A001", itemId: "third", environmentId: "remote", at: STAMP },
  ]);
  await act(async () => root.render(h(TimelineLine, { entry, bot: ctx().bot, threadId: "thread-1" })));
  assert.match(host.textContent, /calendar \(HTTP 500\)/);
  assert.equal(host.textContent.match(/HTTP 500/g).length, 1);
  assert.doesNotMatch(host.textContent, /Transport|private/);
  assert.equal(button("Details").getAttribute("aria-expanded"), "false");
  await click(button("Details"));
  const details = document.getElementById(button("Hide details").getAttribute("aria-controls"));
  assert.ok(details.classList.contains("overflow-y-auto"));
  assert.match(details.textContent, /Transport/);
  assert.doesNotMatch(details.textContent, /private/);
  await click(button("Hide details"));
  assert.doesNotMatch(host.textContent, /Transport/);
});

test("the transcript turns every T3 card and timeline item into an entry, and keeps T3's internal items hidden", () => {
  const items = [
    item("user_message", { ordinal: 1, status: "completed", messageId: "m1", text: "Hi", attachments: [], createdBy: "user" }),
    item("thread_created", { id: "created", ordinal: 2, status: "completed", title: "Fix the login bug", targetThreadId: "thread-launched", targetRunId: null, targetProviderInstanceId: "codex", targetModel: "gpt" }),
    item("fork", { id: "fork", ordinal: 3, status: "completed", source: { type: "run", threadId: "thread-source", runId: "r" }, targetThreadId: "thread-1" }),
    item("handoff", { id: "handoff", ordinal: 4, status: "completed", fromModelSelections: [{ instanceId: "a", model: "fixture-opus" }], toModel: "fixture-sol", strategy: "full_thread_summary" }),
    item("compaction", { id: "compacted", ordinal: 5, status: "completed", driver: "claudeAgent", beforeTokenCount: 182_000, afterTokenCount: 12_400 }),
    item("compaction", { id: "compact-failed", ordinal: 6, status: "failed", driver: "claudeAgent", summary: "The provider refused" }),
    item("notification", { id: "notice", ordinal: 7, status: "completed", source: { kind: "background_task" }, outcome: "completed", summary: "Background build finished", detail: "x".repeat(200), detailTruncated: true }),
    item("system_notice", { id: "warn", ordinal: 8, status: "completed", message: "Sandbox restarted", level: "warning" }),
    item("checkpoint", { id: "checkpoint", ordinal: 9, status: "completed", checkpointId: "c", scopeId: "s", files: [] }),
    item("reasoning", { id: "thinking", ordinal: 10, status: "completed", text: "hmm", streaming: false }),
    item("user_message", { id: "idle-compact", ordinal: 11, status: "completed", messageId: "m2", text: "/compact", attachments: [], createdBy: "server", idleCompaction: "beforeCacheExpires" }),
    link({ ordinal: 12 }),
    handoff({ ordinal: 13 }),
    feedback({ ordinal: 14 }),
    item("calendar_request", { id: "future-request", ordinal: 15, title: "Pick a meeting time" }),
    item("image_generation", { id: "future-1", ordinal: 16, status: "completed", title: "Generated an image" }),
    item("image_generation", { id: "future-2", ordinal: 17, status: "completed", title: "Generated another image" }),
    item("assistant_message", { id: "after", ordinal: 18, status: "completed", messageId: "m3", text: "I asked to link a machine.", streaming: false, attachments: [] }),
    item("error", { id: "limit", ordinal: 19, status: "completed", failure: { class: "usage_limit", message: "Usage limit reached", code: null, retryable: true, resetAt: STAMP, verificationUrl: "https://accounts.google.com/signin/continue?x=1" }, retry: { attempt: 2, maxAttempts: 5, retryDelayMs: 1000 } }),
  ];
  const entries = buildEntries(items, ctx());
  const kinds = entries.filter((e) => e.kind !== "date").map((e) => [e.kind, e.id]);
  // Pending cards stay last, after the Bot's later message, like an open question.
  assert.deepEqual(kinds, [
    ["user", "user_message-1"], ["timeline", "created"], ["timeline", "fork"], ["timeline", "handoff"], ["timeline", "compacted"], ["timeline", "compact-failed"],
    ["timeline", "notice"], ["timeline", "warn"], ["unknown", "future-1"], ["bot", "after"], ["error", "limit"],
    ["card", "link_request-1"], ["card", "handoff_request-1"], ["card", "feedback_request-1"], ["card", "future-request"],
  ]);
  const byId = Object.fromEntries(entries.map((e) => [e.id, e]));
  assert.deepEqual([byId.created.text, byId.created.strong, byId.created.open], ["Created thread", "Fix the login bug", { threadId: "thread-launched", label: "Open chat" }]);
  assert.deepEqual([byId.fork.text, byId.fork.open], ["Forked from conversation", { threadId: "thread-source", label: "Open source conversation" }]);
  assert.deepEqual([byId.handoff.text, byId.handoff.detail], ["Context handoff", "fixture-opus → fixture-sol"]);
  assert.deepEqual([byId.compacted.text, byId.compacted.detail], ["Context compacted", "182k → 12.4k tokens"]);
  assert.deepEqual([byId["compact-failed"].text, byId["compact-failed"].detail, byId["compact-failed"].tone], ["Context compaction failed", "The provider refused", "danger"]);
  assert.deepEqual([byId.notice.text, byId.notice.strong, byId.notice.truncated], ["Background build finished", "Finished", true]);
  assert.match(byId.limit.detail, /^Retrying \(attempt 2 of 5\) · Resets /);
  assert.deepEqual(byId.limit.link, { href: "https://accounts.google.com/signin/continue?x=1", label: "Verify your Google account" });
  // A shell's pending request (T3 names a link card by its item id) finds its card.
  assert.equal(requestEntryId(entries, "link_request-1"), "link_request-1");
});

test("a card inherited from another thread is not answered here and doesn't jump to the end", () => {
  const entries = buildEntries([link({ threadId: "thread-source", ordinal: 1 }), item("assistant_message", { id: "after", ordinal: 2, status: "completed", messageId: "m", text: "Later", streaming: false, attachments: [] })], ctx());
  assert.deepEqual(entries.filter((e) => e.kind !== "date").map((e) => e.id), ["link_request-1", "after"]);
  assert.deepEqual(cards.cardState(entries[0].item, cards.askedHere(entries[0].item, "thread-1")), { kind: "elsewhere", label: "Waiting for an answer in the original thread" });
});

test("card states and payloads follow T3's client-runtime helpers word for word", () => {
  assert.deepEqual(cards.linkRequestState(link({ linkStatus: "linked", linkedLabel: "Build box", linkedAccess: "auto" })), { kind: "answered", outcome: "done", label: "Linked Build box · Auto" });
  assert.deepEqual(cards.linkRequestState(link({ linkStatus: "linked", url: "https://user@box.example:3773/path" })), { kind: "answered", outcome: "done", label: "Linked https://box.example:3773" });
  assert.equal(cards.linkRequestState(link({ linkStatus: "failed" })).label, "Could not link: the other environment refused");
  assert.equal(cards.linkRequestState(link({ linkStatus: "failed", failure: "pairing code expired" })).label, "Could not link: pairing code expired");
  assert.equal(cards.linkRequestState(link({ linkStatus: "cancelled" })).label, "Request ended");
  assert.equal(cards.handoffRequestState(handoff({ handoffStatus: "accepted", acceptedLabel: "Studio" })).label, "Accepted for Studio");
  assert.equal(cards.handoffRequestState(handoff({ handoffStatus: "cancelled" })).label, "Closed");
  assert.equal(cards.feedbackRequestState(feedback({ feedbackStatus: "declined" })).label, "Not sent");
  assert.equal(cards.feedbackRequestState(feedback({ feedbackStatus: "cancelled" })).label, "Closed without sending");
  assert.equal(cards.linkAnswerPayload("t", "i", { type: "link", url: " ", access: "auto", pairingCode: "x" }), null);
  assert.deepEqual(cards.linkAnswerPayload("t", "i", { type: "link", url: " https://box:1 ", access: "auto", pairingCode: " CODE " }), { threadId: "t", turnItemId: "i", answer: { type: "link", urls: ["https://box:1"], access: "auto", pairingCode: "CODE" } });
  assert.equal(cards.linkInitialMachine(link({ hint: "my build" }), [{ environmentId: "a", label: "Laptop" }, { environmentId: "b", label: "Build box" }]), "b");
  assert.equal(cards.linkInitialMachine(link({ hint: "nothing like it" }), [{ environmentId: "a", label: "Laptop" }]), null);
  assert.equal(cards.linkFailureMessage(new Error("This link request was already answered.")), "This link request was already answered.");
  assert.equal(cards.linkFailureMessage(new Error("Expected pairingCode SECRET-123 to be a string")), "Could not answer the request. Try again.");
  const preview = cards.feedbackPreview(feedback().preview);
  assert.deepEqual(cards.feedbackFields(preview).map((f) => f.label), ["Kind", "About", "Expected", "Happened"]);
  assert.equal(cards.feedbackTraceSummary(traceOf(false)), "Outline of 2 recent turns, no message text");
  assert.equal(cards.feedbackTraceSummary(traceOf(true)), "Outline of 2 recent turns, message text of the last turn");
  assert.deepEqual(cards.feedbackTraceLines(traceOf(true)).map((l) => l.line), ["Turn 1 · t3_thread_read · error · 1.2 s", "Turn 2 · You · 12 characters"]);
  assert.deepEqual(cards.handoffProgress({ handoff: { state: "departed", handoffId: "h", environmentId: "env-studio", label: "Studio", threadId: "moved" } }), { state: "departed", label: "Moved to Studio", environmentId: "env-studio", threadId: "moved" });
  assert.equal(cards.handoffProgress({ handoff: { state: "failed", handoffId: "h", environmentId: "e", label: "Studio", lastError: "offline" } }).error, "offline");
  assert.deepEqual(cards.linkedWaitingRequest(handoff()), { id: "handoff_request-1", title: "Asks to move this thread" });
  assert.equal(cards.linkedWaitingRequest(handoff({ handoffStatus: "accepted" })), null);
  assert.equal(cards.linkedWaitingRequest(handoff(), "thread-fork"), null, "a fork's inherited card isn't answered in the fork");
  assert.equal(cards.cardState(link({ linkStatus: "unheard-of" }), false).kind, "elsewhere", "an inherited card with a status this client doesn't know waits elsewhere");
  assert.deepEqual(cards.linkedWaitingRequest(item("calendar_request", { title: "Pick a time" })), { id: "calendar_request-1", title: "Pick a time" });
  const asyncQ = item("user_input_request", { status: "completed", responseMode: "message", requestId: "req-async" });
  assert.deepEqual(cards.linkedWaitingRequest(asyncQ, "thread-1", { id: "req-async", status: "pending", responseCapability: { type: "message" } }), { id: "user_input_request-1", title: "A question is waiting for your answer" });
  assert.equal(cards.linkedWaitingRequest(asyncQ, "thread-1"), null, "completed async question without pending request is not flagged");
  assert.equal(cards.linkedWaitingRequest({ ...asyncQ, questionAnswer: { requestId: "req-async", answers: { a: "b" } } }, "thread-1", { id: "req-async", status: "pending", responseCapability: { type: "message" } }), null);
  assert.equal(cards.linkedWaitingRequest(asyncQ, "thread-1", { id: "req-async", status: "pending", responseCapability: { type: "not_resumable" } }), null);
  assert.equal(cards.linkedWaitingRequest(asyncQ, "thread-1", { id: "req-async", status: "resolved", responseCapability: { type: "message" } }), null);
});

test("a move or feedback card waiting on the user counts as Needs you, a dot and a waiting Bot, though T3's shell doesn't flag it", () => {
  const shell = { id: "thread-1", projectId: "p", title: "Lab", status: "completed", activeRunId: null, latestRunId: "run-1", latestRunCompletedAt: STAMP, pendingRuntimeRequest: null, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" }, archivedAt: null, lastVisitedAt: STAMP, latestVisibleMessage: null, latestUserMessageAt: STAMP, createdAt: STAMP, updatedAt: STAMP };
  const items = { a: handoff(), b: feedback({ id: "fb", ordinal: 2, feedbackStatus: "sent" }) };
  const card = cards.pendingCardFor({ threadData: { "thread-1": { loaded: true, items } }, previews: {} }, "thread-1");
  assert.deepEqual(card, { id: "handoff_request-1", type: "handoff_request" });
  const overlaid = cards.withPendingCard(shell, card);
  assert.equal(cards.withPendingCard(shell, card), overlaid, "the same shell and card give the same object");
  assert.deepEqual(workState(overlaid), { group: "needs", status: "Needs you", request: { kind: "inline", id: "handoff_request-1" }, at: STAMP, startedAt: null, endedAt: null });
  assert.equal(threadDot(overlaid).state, "needs_you");
  const running = { ...shell, activeRunId: "run-2" };
  assert.equal(cards.withPendingCard(running, card), running, "a run still going is working, not waiting");
  assert.equal(cards.shellWithCard({ threads: { "thread-1": shell }, threadData: { "thread-1": { loaded: true, items } }, previews: {} }, "thread-1"), overlaid, "the chat header and lineage read the same shell");
  // An unloaded thread reads the gateway's preview; an answered card waits on nothing.
  assert.deepEqual(cards.pendingCardFor({ threadData: {}, previews: { "thread-1": { pendingCard: { id: "fb", type: "feedback_request" } } } }, "thread-1"), { id: "fb", type: "feedback_request" });
  assert.equal(cards.pendingCard([handoff({ handoffStatus: "declined" })], "thread-1"), null);
  // Items of a thread whose stream has closed can be out of date: the gateway's fresher preview wins.
  const loaded = { "thread-1": { loaded: true, items } };
  cards.setLiveThreads(() => false);
  assert.equal(cards.pendingCardFor({ threadData: loaded, previews: { "thread-1": { pendingCard: null } } }, "thread-1"), null);
  assert.deepEqual(cards.pendingCardFor({ threadData: loaded, previews: {} }, "thread-1"), card, "with no preview, the items are the best there is");
  cards.setLiveThreads(() => true);
  assert.equal(cards.pendingCard([handoff({ threadId: "thread-source" })], "thread-1"), null, "a fork's inherited card waits elsewhere");
  assert.equal(cards.keyThreadId("environment:env%3Aa:thread%2F1"), "thread/1");
  assert.equal(cards.keyThreadId("thread-1"), "thread-1");
  // The Bot's own status reads the same overlay.
  const bot = { slug: "lab", name: "Lab", mainThreadId: "thread-1", projectId: "p" };
  useApp.setState({ bots: { lab: bot }, threads: { "thread-1": shell }, threadData: { "thread-1": { loaded: true, items } } });
  assert.equal(botStatus(bot), "waiting");
});

test("link card: declines, uses a machine already linked (picked by the agent's hint), or links a new one with a pairing code", async () => {
  answers["peerLinks.list"] = { links: [{ environmentId: "env-laptop", label: "Laptop", status: "reachable", access: "full-access" }, { environmentId: "env-build", label: "Build box", status: "reachable", access: "auto" }, { environmentId: "env-old", label: "Old", status: "expired" }] };
  const entry = { kind: "card", id: "link_request-1", item: link() };
  await render(entry);
  assert.match(document.body.textContent, /Link a machine/);
  assert.match(document.body.textContent, /Run the tests on the build box\./);
  assert.match(document.body.textContent, /Asked for “build box”/);
  assert.match(document.body.textContent, /Suggests Auto/);
  assert.ok(!document.body.textContent.includes("Old"), "an expired link no longer counts");
  const use = button("Use Build box");
  assert.ok(use, "the hint preselects the matching machine");
  await click(use); await flush();
  assert.deepEqual(calls.at(-1), { tag: "peerLinks.answerRequest", payload: { threadId: "thread-1", turnItemId: "link_request-1", answer: { type: "use-existing", environmentId: "env-build" } } });
  assert.ok(document.querySelector("a[href^='t3code://']"), "T3 Code can mint the code itself");

  await act(async () => root.unmount()); root = createRoot(host);
  calls = [];
  await render({ ...entry, item: link({ id: "link-2" }) });
  await click(button("Decline")); await flush();
  assert.deepEqual(calls.at(-1), { tag: "peerLinks.answerRequest", payload: { threadId: "thread-1", turnItemId: "link-2", answer: { type: "decline" } } });

  await act(async () => root.unmount()); root = createRoot(host);
  calls = [];
  answers["peerLinks.answerRequest"] = () => { throw new Error("Expected pairingCode CODE-42 to match"); };
  await render({ ...entry, item: link({ id: "link-3", url: "https://box.example:3773", hint: undefined }) });
  assert.match(document.body.textContent, /Link https:\/\/box\.example:3773/);
  const [address, code] = [...document.querySelectorAll("input")];
  assert.equal(address.value, "https://box.example:3773");
  assert.equal(button("Link").disabled, true, "Link waits for a pairing code");
  await type(code, "CODE-42");
  await choose(document.querySelector("select"), "read-only");
  await act(async () => { document.querySelector("form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); await Promise.resolve(); });
  await flush();
  assert.deepEqual(calls.at(-1), { tag: "peerLinks.answerRequest", payload: { threadId: "thread-1", turnItemId: "link-3", answer: { type: "link", urls: ["https://box.example:3773"], access: "read-only", pairingCode: "CODE-42" } } });
  assert.match(document.body.textContent, /Could not answer the request\. Try again\./);
  assert.ok(!document.body.textContent.includes("CODE-42"), "the pairing code never shows in an error");

  for (const [status, label] of [["linked", "Linked Build box · Auto"], ["declined", "Declined"], ["failed", "Could not link: refused"]]) {
    await act(async () => root.render(h(RequestCard, { entry: { ...entry, item: link({ linkStatus: status, linkedLabel: "Build box", linkedAccess: "auto", failure: "refused" }) }, threadId: "thread-1" })));
    assert.match(document.body.textContent, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(document.querySelectorAll("button").length, 0, "an answered card has no actions");
  }
});

test("move card: offers the machines T3 says can take the thread, moves with T3's own RPC, or declines", async () => {
  answers["threadHandoff.options"] = { options: [
    { environmentId: "env-attic", label: "Attic", projectId: null, reason: "Its T3 Code is too old" },
    { environmentId: "env-studio", label: "Studio", projectId: "proj-studio", reason: null },
    { environmentId: "env-lab", label: "Lab", projectId: null, reason: "No project", projectSelectionRequired: true, projectChoices: [{ id: "proj-lab", title: "Lab app" }] },
  ] };
  const entry = { kind: "card", id: "handoff_request-1", item: handoff() };
  await render(entry);
  assert.deepEqual(calls[0], { tag: "threadHandoff.options", payload: { threadId: "thread-1" } });
  assert.match(document.body.textContent, /Move this thread to another machine\?/);
  assert.match(document.body.textContent, /Finish the release/);
  const select = document.querySelector("select");
  assert.equal(select.value, "env-studio", "the agent's suggestion is preselected");
  assert.equal([...select.options].find((o) => o.value === "env-attic").disabled, true);
  await click(button("Move")); await flush();
  assert.deepEqual(calls.at(-1), { tag: "threadHandoff.start", payload: { threadId: "thread-1", environmentId: "env-studio", projectId: "proj-studio", turnItemId: "handoff_request-1" } });

  await act(async () => root.unmount()); root = createRoot(host);
  calls = [];
  await render({ ...entry, item: handoff({ id: "h2", environmentId: undefined }) });
  await choose(document.querySelector("select"), "env-lab");
  assert.equal(button("Move").disabled, true, "a machine without the project waits for one to be picked");
  await choose(document.querySelectorAll("select")[1], "proj-lab");
  await click(button("Move")); await flush();
  assert.deepEqual(calls.at(-1), { tag: "threadHandoff.start", payload: { threadId: "thread-1", environmentId: "env-lab", projectId: "proj-lab", turnItemId: "h2" } });

  await act(async () => root.unmount()); root = createRoot(host);
  calls = [];
  await render({ ...entry, item: handoff({ id: "h3" }) });
  await click(button("Not now")); await flush();
  assert.deepEqual(calls.at(-1), { tag: "threadHandoff.cancel", payload: { threadId: "thread-1", turnItemId: "h3" } });

  // Accepted: the shell's handoff says how the move is going.
  await act(async () => useApp.setState({ threads: { "thread-1": { id: "thread-1", handoff: { state: "departing", handoffId: "x", environmentId: "env-studio", label: "Studio" } } } }));
  await act(async () => root.render(h(RequestCard, { entry: { ...entry, item: handoff({ handoffStatus: "accepted", acceptedLabel: "Studio" }) }, threadId: "thread-1" })));
  assert.match(document.body.textContent, /Accepted for Studio/);
  assert.match(document.body.textContent, /Moving to Studio…/);
  await act(async () => useApp.setState({ threads: { "thread-1": { id: "thread-1", handoff: { state: "failed", handoffId: "x", environmentId: "env-studio", label: "Studio", lastError: "Studio is offline" } } } }));
  await flush();
  assert.match(document.body.textContent, /Couldn't move to Studio: Studio is offline/);
});

test("feedback card: shows exactly what would be sent, can include the conversation, sends or doesn't", async () => {
  const entry = { kind: "card", id: "feedback_request-1", item: feedback() };
  await render(entry);
  assert.match(document.body.textContent, /Send this report to the T3 team\?/);
  assert.match(document.body.textContent, /KindBug/);
  assert.match(document.body.textContent, /Outline of 2 recent turns, no message text/);
  await click(document.querySelector("input[type=checkbox]"));
  assert.match(document.body.textContent, /message text of the last turn/, "the preview switches to the conversation trace");
  await click(button("Send")); await flush();
  assert.deepEqual(calls.at(-1), { tag: "agentFeedback.answerRequest", payload: { threadId: "thread-1", turnItemId: "feedback_request-1", answer: "send", includeConversation: true } });

  await act(async () => root.unmount()); root = createRoot(host);
  calls = [];
  await render({ ...entry, item: feedback({ id: "f2" }) });
  await click(button("Don't send")); await flush();
  assert.deepEqual(calls.at(-1), { tag: "agentFeedback.answerRequest", payload: { threadId: "thread-1", turnItemId: "f2", answer: "decline" } });
  await act(async () => root.render(h(RequestCard, { entry: { ...entry, item: feedback({ feedbackStatus: "sent" }) }, threadId: "thread-1" })));
  assert.match(document.body.textContent, /Feedback report · Sent/);
});

test("a request newer than this client and an unknown item never go invisible", async () => {
  await render({ kind: "card", id: "future", item: item("calendar_request", { id: "future", title: "Pick a meeting time", reason: "Two slots work." }) });
  assert.match(document.body.textContent, /Pick a meeting time/);
  assert.match(document.body.textContent, /Waiting for you/);
  assert.match(document.body.textContent, /Two slots work\./);
  const open = document.querySelector("a[href^='t3code://']");
  assert.equal(open.getAttribute("href"), "t3code://threads/env-local/thread-1", "T3's own app link: the gateway's thread link only knows linked machines");
  await act(async () => root.render(h(UnknownItemLine, { entry: { kind: "unknown", id: "u", item: item("image_generation", { status: "completed" }) }, threadId: "thread-1" })));
  assert.match(document.body.textContent, /Image generation\s*· Done/);
  await act(async () => root.render(h(TimelineLine, { entry: { kind: "timeline", id: "n", icon: "notice", text: "Build finished", detail: "a\nb", truncated: true }, bot: { slug: "lab" }, threadId: "thread-1" })));
  await click(button("Details"));
  assert.match(document.body.textContent, /Shortened\. The full text is in T3 Code\./);
});
