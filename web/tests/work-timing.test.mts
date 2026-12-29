import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// Work's run timing (start, end, duration, elapsed), its status words and the Idle section, with the real
// store and React DOM. Clock times are checked in UTC; the page's clock is pinned for the render.
process.env.TZ = "UTC";
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://work-timing.test", width: 390, height: 800 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "localStorage", "location", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver", "IntersectionObserver", "ResizeObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
window.HTMLElement.prototype.getClientRects = () => [{ width: 32, height: 32 }] as unknown as DOMRectList;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "work-timing-test-entry", resolveId: (id) => id.endsWith("virtual:work-timing") ? "\0work-timing" : undefined,
    load: (id) => id === "\0work-timing" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { WorkPage } from ${JSON.stringify(`${src}components/Work.tsx`)};
      export { WorkRows, useWorkOverview } from ${JSON.stringify(`${src}components/useWorkOverview.ts`)};
      export { needsYouCount, WORK_DAY } from ${JSON.stringify(`${src}lib/workOverview.ts`)};
      export { syncRemoteShells } from ${JSON.stringify(`${src}store/threadsSlice.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3, environmentT3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:work-timing", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-work-timing-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, WorkPage, WorkRows, useWorkOverview, needsYouCount, WORK_DAY, syncRemoteShells, useApp, t3, environmentT3 } = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const bot = (slug: string, extra = {}) => ({ slug, name: slug[0].toUpperCase() + slug.slice(1), projectId: slug, mainThreadId: `${slug}-main`, shape: "blob", color: "blue", createdAt: "2026-01-01", workspaceRoot: `/${slug}`, hidden: false, ...extra });
const lab = bot("lab");
const quiet = bot("quiet");
const fresh = bot("fresh");
const shy = bot("shy", { hidden: true });
const row = (id: string, extra) => ({ id, bot: lab, title: id, inApp: true, ...extra });
const midnightStart = "2026-11-27T23:50:00.000Z";
const midnightEnd = "2026-11-28T00:20:00.000Z";
const rows = [
  row("Ask", { group: "needs", status: "Needs you", request: { kind: "linked" }, at: minutesAgo(1), startedAt: minutesAgo(20), endedAt: null }),
  row("Broken", { group: "needs", status: "Failed", request: null, at: minutesAgo(10), startedAt: minutesAgo(25), endedAt: minutesAgo(10) }),
  row("Busy", { group: "working", status: "Working", at: minutesAgo(65), startedAt: minutesAgo(65), endedAt: null }),
  row("Shipped", { group: "done", status: "Completed", at: minutesAgo(30), startedAt: minutesAgo(60), endedAt: minutesAgo(30) }),
  row("Overnight", { group: "done", status: "Completed", at: midnightEnd, startedAt: midnightStart, endedAt: midnightEnd }),
  row("Halted", { group: "done", status: "Stopped", at: minutesAgo(20), startedAt: null, endedAt: minutesAgo(20) }),
  // Older than a day: off Work's lists, but it is when Quiet was last at work.
  { ...row("Old", { group: "done", status: "Failed", at: minutesAgo(3 * 24 * 60), startedAt: null, endedAt: minutesAgo(3 * 24 * 60) }), bot: quiet },
];

let root, host;
const realNow = Date.now;
beforeEach(() => {
  t3.call = async () => ({ sequence: 1 });
  t3.dispatch = async () => ({ sequence: 1 });
  t3.stream = () => ({ cancel() {}, live: () => true, done: new Promise(() => {}) });
  useApp.setState({ bots: { lab, quiet, fresh, shy }, threads: {}, machines: [], threadData: {}, settings: { sections: [] }, selected: null, selectedThreadId: null, page: "work", dialog: null, toast: null, tasks: [], quietRuns: {}, previews: {}, historicalBots: {}, archivedThreads: {} });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); Date.now = realNow; process.env.TZ = "UTC"; });
const render = async (value, at = NOW) => {
  Date.now = () => at;
  await act(async () => root.render(h(WorkRows.Provider, { value }, h(WorkPage, {}))));
};
const text = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const item = (title: string) => [...document.querySelectorAll("[data-work-row]")].find((el) => text(el.querySelector(".break-words")) === title);
const button = (name: string) => [...document.querySelectorAll("button")].find((el) => text(el) === name);
const click = async (el) => { assert.ok(el, "control exists"); await act(async () => el.click()); };

test("each row says plainly whether it is working, waiting, completed, failed or stopped", async () => {
  await render(rows);
  const statuses = [...document.querySelectorAll("[data-work-row] [data-work-status]")].map((el) => [text(el.closest("[data-work-row]").querySelector(".break-words")), el.getAttribute("data-work-status"), text(el)]);
  assert.deepEqual(statuses, [
    ["Ask", "Needs you", "Needs you"], ["Broken", "Failed", "Failed"], ["Busy", "Working", "Working"],
    ["Shipped", "Completed", "Completed"], ["Overnight", "Completed", "Completed"], ["Halted", "Stopped", "Stopped"],
    ["Quiet", "Idle", "Idle"], ["Fresh", "Idle", "Idle"],
  ]);
});

test("every status and its optional age share a right-aligned tabular column", async () => {
  const style = document.createElement("style");
  style.textContent = await readFile(join(src, "components/Work.css"), "utf8");
  document.body.append(style);
  await render(rows);
  const badges = document.querySelectorAll("[data-work-row] [data-work-status]");
  assert.equal(badges.length, 8);
  for (const badge of badges) {
    const column = getComputedStyle(badge.parentElement);
    assert.equal(column.alignItems, "flex-end");
    assert.equal(column.fontVariantNumeric, "tabular-nums");
    assert.equal(badge.parentElement.nextElementSibling?.getAttribute("aria-hidden"), "true");
  }
  assert.equal(text(item("Busy").querySelector("[data-work-status] + time")), "1h 5m");
  assert.equal(text(item("Quiet").querySelector("[data-work-status] + time")), "3d ago");
});

test("a working run shows when it started and how long it has been going", async () => {
  await render(rows);
  const busy = item("Busy");
  const started = busy.querySelector("[data-work-timing]");
  assert.equal(text(started), "Started 10:55 AM");
  assert.equal(started.tagName, "TIME");
  assert.equal(started.getAttribute("dateTime"), minutesAgo(65));
  assert.match(started.getAttribute("title"), /Saturday, November 28, 2026/);
  const elapsed = [...busy.querySelectorAll("time")].find((el) => el.getAttribute("dateTime") === "PT1H5M");
  assert.equal(text(elapsed), "1h 5m");
  assert.equal(elapsed.getAttribute("title"), "Running for 1h 5m");
  assert.ok(elapsed.classList.contains("tabular-nums"));
  // A request inside a running turn keeps its start, without an end.
  assert.equal(text(item("Ask").querySelector("[data-work-timing]")), "Started 11:40 AM");
});

test("a finished run shows its start-to-stop range, how long it ran and how long ago it ended", async () => {
  await render(rows);
  const shipped = item("Shipped");
  assert.equal(text(shipped.querySelector("[data-work-timing]")), "11:00 AM–11:30 AM · 30m");
  assert.deepEqual([...shipped.querySelectorAll("[data-work-timing] time")].map((el) => el.getAttribute("dateTime")), [minutesAgo(60), minutesAgo(30), "PT30M"]);
  assert.match(shipped.querySelector("[data-work-timing] [title]").getAttribute("title"), /^Saturday, November 28, 2026 at 11:00 AM to Saturday, November 28, 2026 at 11:30 AM$/);
  assert.match(text(shipped), /30m ago/);
  // A failure waiting on the user shows its range too.
  assert.equal(text(item("Broken").querySelector("[data-work-timing]")), "11:35 AM–11:50 AM · 15m");
  // Across midnight both ends carry their date.
  assert.equal(text(item("Overnight").querySelector("[data-work-timing]")), "Nov 27, 11:50 PM–Nov 28, 12:20 AM · 30m");
  // An older shell with no start shows when the run ended.
  const halted = item("Halted").querySelector("[data-work-timing]");
  assert.equal(text(halted), "Ended 11:40 AM");
  assert.equal(halted.getAttribute("dateTime"), minutesAgo(20));
  // Rows from before timing existed still render.
  await render([row("Legacy", { group: "done", status: "Completed", at: minutesAgo(5) })]);
  assert.equal(item("Legacy").querySelector("[data-work-timing]"), null);
  assert.match(text(item("Legacy")), /Completed/);
});

test("Idle lists visible Bots with nothing current, with their last activity, behind its own filter", async () => {
  await render(rows);
  const pills = [...document.querySelectorAll("[aria-label=Show] button")].map((el) => [text(el), el.getAttribute("aria-pressed")]);
  assert.deepEqual(pills, [["All 8", "true"], ["Needs you 2", "false"], ["Working 1", "false"], ["Done 3", "false"], ["Idle 2", "false"]]);
  const idle = document.querySelector("[data-work-idle]");
  assert.equal(text(idle.querySelector("h2")), "Idle");
  assert.deepEqual([...idle.querySelectorAll("[data-idle-bot]")].map((el) => el.getAttribute("data-idle-bot")), ["quiet", "fresh"], "the hidden Bot and the busy one stay out");
  const quietRow = idle.querySelector("[data-idle-bot=quiet]");
  assert.equal(text(quietRow.querySelector("[data-work-timing]")), "Last active Nov 25, 12:00 PM");
  assert.match(text(quietRow), /Last run failed/);
  assert.match(text(quietRow), /3d ago/);
  assert.equal(text(idle.querySelector("[data-idle-bot=fresh] [data-work-timing]")), "No recent activity");

  await click(button("Idle 2"));
  assert.deepEqual([...document.querySelectorAll("[data-work-row]")].map((el) => el.getAttribute("data-idle-bot")), ["quiet", "fresh"]);
  assert.ok(document.querySelector("#work-idle").classList.contains("sr-only"));
  // j/k reach idle Bots too, and opening one goes to its conversation.
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true })); });
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true })); });
  assert.equal(document.activeElement?.getAttribute("data-idle-bot"), "fresh");
  await act(async () => (document.activeElement as HTMLElement).click());
  assert.equal(useApp.getState().selected, "fresh");
  assert.equal(useApp.getState().selectedThreadId, null);

  // Every visible Bot busy: the Idle filter says so.
  await act(async () => useApp.setState({ page: "work", bots: { lab } }));
  await render(rows.slice(0, 3));
  await click(button("Idle 0"));
  assert.match(text(host), /No idle Bots\./);
});

test("empty filters announce the selected view and let keyboard users return to all work", async () => {
  useApp.setState({ bots: { lab } });
  await render(rows.slice(0, 1));
  for (const [filter, message] of [["Done", "No recent activity"], ["Working", "No work to show."], ["Idle", "No idle Bots."]]) {
    await click(button(filter + " 0"));
    assert.equal(button(filter + " 0").getAttribute("aria-pressed"), "true");
    const status = document.querySelector('[role="status"]');
    assert.ok(status);
    assert.ok(text(status).includes(filter));
    assert.ok(text(status).includes(message));
    await click(button("All"));
    assert.equal(document.activeElement, button("All 1"));
    assert.ok(item("Ask"));
  }
  await act(async () => useApp.setState({ bots: {} }));
  await render([]);
  assert.match(text(document.querySelector('[role="status"]')), /No work to show/);
  assert.equal(button("All"), undefined, "no reset when all work is already visible");
});

test("a run without a recorded start or end shows no invented time", async () => {
  await render([
    // Ordered by its last message a day ago, but T3 never said when the run started.
    row("Guessed", { group: "working", status: "Working", at: minutesAgo(24 * 60), startedAt: null, endedAt: null }),
    // Finished on an older shell: its start is known, its end isn't.
    row("Unended", { group: "done", status: "Completed", at: minutesAgo(5), startedAt: minutesAgo(40), endedAt: null }),
  ]);
  const guessed = item("Guessed");
  assert.equal(guessed.querySelector("[data-work-timing]"), null);
  assert.equal([...guessed.querySelectorAll("time")].length, 0, "no elapsed time from the last message");
  assert.doesNotMatch(text(guessed), /24h/);
  const unended = item("Unended");
  assert.equal(text(unended.querySelector("[data-work-timing]")), "Started 11:20 AM");
  assert.equal([...unended.querySelectorAll("time")].some((el) => /^PT/.test(el.getAttribute("dateTime") ?? "")), false, "no duration without an end");
  assert.match(text(unended), /5m ago/);
});

test("an unseen failure past a day leaves Needs you and its Bot shows Idle on the page's clock", async () => {
  useApp.setState({ bots: { lab, quiet } });
  const failure = { ...row("Late failure", { group: "needs", status: "Failed", request: null, at: minutesAgo(24 * 60 + 1), startedAt: minutesAgo(24 * 60 + 10), endedAt: minutesAgo(24 * 60 + 1) }), bot: quiet };
  await render([rows[2], failure]);
  const pills = [...document.querySelectorAll("[aria-label=Show] button")].map((el) => text(el));
  assert.deepEqual(pills, ["All 2", "Needs you 0", "Working 1", "Done 0", "Idle 1"]);
  assert.equal(item("Late failure"), undefined);
  const quietRow = document.querySelector("[data-idle-bot=quiet]");
  assert.ok(quietRow, "the Bot is idle once its failure is past the cutoff");
  assert.match(text(quietRow), /Last run failed/);
});

test("All with only idle Bots lists them without saying there is nothing to show", async () => {
  await render([]);
  assert.equal(text(button("All 3")), "All 3");
  assert.doesNotMatch(text(host), /No work to show/);
  assert.equal(document.querySelectorAll("[data-idle-bot]").length, 3);
  await click(button("Working 0"));
  assert.match(text(host), /No work to show/);
});

test("a long range can break after its dash instead of pushing into the status", async () => {
  await render(rows);
  const timing = item("Overnight").querySelector("[data-work-timing]");
  assert.ok(timing.classList.contains("min-w-0") && timing.classList.contains("break-words"), "the range wraps like text inside its row");
  assert.ok(timing.querySelector("wbr"), "a break opportunity right after the dash");
  const [start, end] = [...timing.querySelectorAll("time")];
  // Even "Nov 27, 11:50 PM" may wrap inside itself on a 320px screen in an indented group.
  for (const time of [start, end]) assert.equal(time.closest(".whitespace-nowrap"), null, `${text(time)} is free to wrap`);
  assert.equal(timing.querySelectorAll(".whitespace-nowrap").length, 1, "only the short duration keeps together");
  for (const title of ["Halted", "Busy"]) assert.ok(!item(title).querySelector("[data-work-timing]").classList.contains("whitespace-nowrap"), `${title}'s single time wraps too`);
});

test("a range across a daylight saving change names each time zone", async () => {
  process.env.TZ = "America/New_York";
  // US clocks fall back at 2:00 AM EDT on Sunday, November 1, 2026.
  const start = "2026-11-01T05:50:00.000Z"; // 1:50 AM EDT
  const end = "2026-11-01T06:10:00.000Z"; // 1:10 AM EST
  await render([row("Fall back", { group: "done", status: "Completed", at: end, startedAt: start, endedAt: end })], Date.parse("2026-11-01T12:00:00.000Z"));
  const timing = item("Fall back").querySelector("[data-work-timing]");
  assert.equal(text(timing), "1:50 AM EDT–1:10 AM EST · 20m");
  const title = timing.querySelector("[title]").getAttribute("title");
  assert.match(title, /1:50 AM EDT to .*1:10 AM EST$/);
  // An ordinary range the same day stays short. (The plain clock's formatter is cached from the UTC tests
  // above, so only its shape is checked here.)
  await render([row("Plain", { group: "done", status: "Completed", at: "2026-11-01T16:30:00.000Z", startedAt: "2026-11-01T16:00:00.000Z", endedAt: "2026-11-01T16:30:00.000Z" })], Date.parse("2026-11-01T17:00:00.000Z"));
  assert.match(text(item("Plain").querySelector("[data-work-timing]")), /^\d{1,2}:\d{2} [AP]M–\d{1,2}:\d{2} [AP]M · 30m$/);
});

test("a Bot on a machine Work can't watch live is never called idle", async () => {
  // The studio's shell stream is held as syncRemoteShells holds it; its liveness is switched by hand.
  let streaming = true;
  const studio = environmentT3("studio");
  studio.call = async () => ({});
  studio.stream = () => ({ cancel() {}, done: new Promise(() => {}), live: () => streaming });
  const machine = (environmentId: string, extra = {}) => ({ environmentId, label: environmentId, local: false, status: "online", lastSeenAt: null, t3Version: null, threebotVersion: null, laptop: false, route: "direct", paired: true, lastError: null, ...extra });
  const streamed = bot("streamed", { environmentId: "studio", mainThreadId: "s-main" });
  const linked = bot("linked", { environmentId: "attic", mainThreadId: "a-main" });
  const shellOf = (id: string) => ({ id, projectId: "p", title: id, status: "idle", latestRunId: null, activeRunId: null, pendingRuntimeRequest: null, lineage: { parentThreadId: null, rootThreadId: id, relationshipToParent: null }, createdAt: "2026-11-01", updatedAt: "2026-11-01", archivedAt: null });
  useApp.setState({ bots: { streamed, linked }, machines: [machine("here", { local: true, route: "local" }), machine("studio"), machine("attic", { route: "linked" })],
    threads: { "environment:studio:s-main": shellOf("s-main"), "environment:attic:a-main": shellOf("a-main") } });
  syncRemoteShells(useApp.getState().machines);
  try {
    await render([]);
    assert.deepEqual([...document.querySelectorAll("[data-idle-bot]")].map((el) => el.getAttribute("data-idle-bot")), ["streamed"], "the linked-only Bot might be busy without Work knowing");
    // The machine still reads online, but its stream dropped: its stored shell may be stale.
    streaming = false;
    await render([], NOW + 15_000);
    assert.equal(document.querySelectorAll("[data-idle-bot]").length, 0);
    streaming = true;
    await render([], NOW + 30_000);
    assert.deepEqual([...document.querySelectorAll("[data-idle-bot]")].map((el) => el.getAttribute("data-idle-bot")), ["streamed"], "back once it reconnects");
  } finally {
    syncRemoteShells([]);
  }
});

test("the overview rebuilds its rows when an unseen failure turns a day old, so the sidebar count follows", async () => {
  const failedAt = Date.parse("2026-11-28T12:00:00.000Z");
  const failed = { id: "lab-main", projectId: "lab", title: "Main", status: "failed", latestRunId: "r", activeRunId: null, latestRunStartedAt: new Date(failedAt - 60_000).toISOString(), latestRunCompletedAt: new Date(failedAt).toISOString(),
    pendingRuntimeRequest: null, latestVisibleMessage: null, latestUserMessageAt: null, lastVisitedAt: null, modelSelection: { instanceId: "x", model: "x" }, runtimeMode: "auto",
    lineage: { parentThreadId: null, rootThreadId: "lab-main", relationshipToParent: null }, createdAt: "2026-11-01", updatedAt: new Date(failedAt).toISOString(), archivedAt: null };
  useApp.setState({ bots: { lab }, connection: "closed", threads: { "lab-main": failed } });
  const Probe = () => h("output", null, String(needsYouCount(useWorkOverview(false))));
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: failedAt + WORK_DAY - 60_000 });
  try {
    await act(async () => root.render(h(Probe)));
    assert.equal(text(host), "1", "a minute before the cutoff the failure still waits on the user");
    await act(async () => { mock.timers.tick(30_000); });
    assert.equal(text(host), "1");
    await act(async () => { mock.timers.tick(31_000); });
    assert.equal(text(host), "0", "one timer at the cutoff rebuilds the rows, without the user opening Work");
  } finally {
    mock.timers.reset();
  }
});
