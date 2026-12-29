import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk, readBundledCss } from "./support.mts";
import { measureMemorySnapshot } from "../../shared/memory-snapshot.mts";
import { fileURLToPath } from "node:url";

// Real React DOM and the real Memory tab; only HTTP is mocked.
// React schedules through MessageChannel; the ports are closed at the end so the run can exit.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://memory-tab.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLTextAreaElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "memory-tab-test-entry", resolveId: (id) => id.endsWith("virtual:memory-tab-tests") ? "\0memory-tab-tests" : undefined,
    load: (id) => id === "\0memory-tab-tests" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { MemoryTab } from ${JSON.stringify(`${src}components/Memory.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { environmentT3, t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:memory-tab-tests", write: false },
});
const testDir = await mkdtemp(join(tmpdir(), "bot-memory-tab-"));
const testEntry = join(testDir, "components.mjs");
await writeFile(testEntry, entryChunk(bundle).code);
const { createElement: h, act, createRoot, MemoryTab, useApp, environmentT3, t3 } = await import(pathToFileURL(testEntry).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(testDir, { recursive: true }); });

const bot = { slug: "alpha", name: "Alpha", mainThreadId: "t-alpha" };
const revision = (text: string) => `r${text.length}:${text.slice(-8)}`;
let root, host, disk, puts, tidies, notes;
beforeEach(() => {
  useApp.setState({ tasks: [] });
  disk = { bot: "# Alpha memory\n\n## People\n- **Ana** runs payroll.\n", shared: "", instructionsSize: undefined as { file: string; bytes: number; warnAt: number; cutAt?: number; clipped?: string[] } | undefined };
  puts = [];
  tidies = [];
  notes = {};
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    if (/^\/api\/bots\/[^/]+\/memory\/notes$/u.test(String(url))) return new Response(JSON.stringify({ notes: Object.keys(notes) }), { status: 200 });
    if (/^\/api\/bots\/[^/]+\/memory\/notes\//u.test(String(url))) {
      const name = decodeURIComponent(String(url).split("/").at(-1)!);
      return new Response(JSON.stringify({ name, text: notes[name] }), { status: 200 });
    }
    if (String(url) === "/api/memory/tidy") {
      const body = JSON.parse(String(init.body));
      tidies.push(body);
      return new Response(JSON.stringify({ frequency: body.frequency, task: { id: "task-1", enabled: body.frequency !== "off", threadId: null, schedule: {} } }), { status: 200 });
    }
    if (init.method === "PUT") {
      const body = JSON.parse(String(init.body));
      puts.push(body);
      const current = disk[body.scope];
      if (body.expectedRevision !== revision(current)) return new Response(JSON.stringify({ ok: false, code: "conflict", message: "Memory changed since you opened it.", revision: revision(current), text: current }), { status: 409 });
      disk[body.scope] = body.text;
      return new Response(JSON.stringify({ ok: true, revision: revision(body.text) }), { status: 200 });
    }
    if (/^\/api\/memory\/external/u.test(String(url))) return new Response(JSON.stringify({
      settings: { provider: "none", endpoint: "", tool: "", textArgument: "content", namespaceArgument: null, credentialId: null, timeoutMs: 5000 },
      credentials: [], bot: { slug: "alpha", name: "Alpha", enabled: false, autoRetain: true, namespace: "bot:alpha" }, enabledBots: [],
    }), { status: 200 });
    assert.match(String(url), /^\/api\/memory\?slug=alpha$/u);
    return new Response(JSON.stringify({
      bot: { path: "memory/MEMORY.md", text: disk.bot, revision: revision(disk.bot), snapshot: measureMemorySnapshot(disk.bot, "bot") },
      shared: { path: ".botapp/shared-memory.md", text: disk.shared, revision: revision(disk.shared), snapshot: measureMemorySnapshot(disk.shared, "shared") },
      tidyPrompt: "Tidy your memory now.\n",
      instructionsSize: disk.instructionsSize,
    }), { status: 200 });
  }) as typeof fetch;
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const button = (label: string, scope: Element = host) => [...scope.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label || candidate.textContent?.includes(label));
const section = (label: string) => host.querySelector(`section[aria-label="${label}"]`);
/** The "Auto-loaded in new sessions" meter, with or without the `Draft · ` prefix. */
const meter = (scope: Element) => [...scope.querySelectorAll("p")].find((node) => node.textContent?.includes("Auto-loaded in new sessions"));
/** The inline box for a snapshot that doesn't fit, by its visible title. */
const notice = (scope: Element, title: string) => [...scope.querySelectorAll("div")].find((node) => node.classList.contains("bg-elevated") && node.textContent?.includes(title));
/** What a textarea points its description at, following the ids to the elements themselves. */
const describedBy = (textarea: HTMLTextAreaElement) => (textarea.getAttribute("aria-describedby") ?? "").split(/\s+/u).filter(Boolean).map((id) => document.getElementById(id));
// Touch targets are a class contract here: happy-dom lays nothing out. Tailwind's spacing step is
// 0.25rem at the 16px root the app keeps (index.css sets no `--spacing`), so `min-h-11` is 44px.
assert.doesNotMatch(await readBundledCss(new URL("../src/index.css", import.meta.url)), /--spacing\s*:/u, "the app keeps Tailwind's default spacing step");
const target = (element: Element | null | undefined, label: string) => {
  assert.ok(element, `${label} is rendered`);
  const heights = [...element.classList].flatMap((name) => {
    const match = /^min-h-(\d+)$/u.exec(name);
    return match ? [Number(match[1]) * 4] : [];
  });
  assert.ok(heights.length > 0, `${label} keeps a min-height utility: "${element.className}"`);
  return Math.max(...heights);
};
async function click(target: Element | undefined) { assert.ok(target); await act(async () => { target.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); }); await settle(); }
async function type(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

test("topic notes expand and render Markdown inside the Memory tab", async () => {
  notes["Work.md"] = "# Work\n- **Important** detail\n";
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const note = section("Topic notes")?.querySelector("details");
  assert.ok(note);
  await act(async () => { note.open = true; note.dispatchEvent(new window.Event("toggle")); });
  await settle();
  assert.equal(note.querySelector("strong")?.textContent, "Important");
});

test("a topic note heading is a 44px target with a visible focus ring, and its loading state is announced", async () => {
  notes["Work.md"] = "# Work\n";
  // Hold the reply so the expanded note stays in its loading state.
  const served = globalThis.fetch;
  let releaseNote = () => {};
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (/memory\/notes\/Work\.md$/u.test(String(url))) {
      await new Promise<void>((resolve) => { releaseNote = resolve; });
      return new Response(JSON.stringify({ name: "Work.md", text: "# Work\n" }), { status: 200 });
    }
    return served(url, init);
  }) as typeof fetch;
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();

  const note = section("Topic notes")?.querySelector("details");
  assert.ok(note, "the topic note is listed");
  const summary = note.querySelector("summary");
  assert.ok(target(summary, "the topic note heading") >= 44, "expanding a note needs a 44px target");
  for (const name of ["flex", "items-center", "cursor-pointer", "break-words", "focus-visible:outline-2", "focus-visible:outline-offset-2"]) {
    assert.ok(summary.classList.contains(name), `the topic note heading keeps ${name}`);
  }

  await act(async () => { note.open = true; note.dispatchEvent(new window.Event("toggle")); });
  await settle();
  assert.equal(note.querySelector('[role="status"]')?.textContent, "Loading…");
  releaseNote();
  await settle();
  assert.equal(Boolean(note.querySelector('[role="status"]')), false, "the loading state leaves with the reply");
  assert.match(note.querySelector(".md")?.textContent ?? "", /Work/u);
});

test("Retry after a topic note fails to load is a 44px target", async () => {
  notes["Work.md"] = "# Work\n";
  const served = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => /memory\/notes\/Work\.md$/u.test(String(url))
    ? new Response(JSON.stringify({ error: "Note is unavailable" }), { status: 500 })
    : served(url, init)) as typeof fetch;
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const note = section("Topic notes")?.querySelector("details");
  assert.ok(note);
  await act(async () => { note.open = true; note.dispatchEvent(new window.Event("toggle")); });
  await settle();
  const alert = note.querySelector('[role="alert"]');
  assert.match(alert?.textContent ?? "", /Note is unavailable/u);
  const retry = alert?.querySelector("button");
  assert.equal(retry?.textContent, "Retry");
  assert.ok(target(retry, "Retry in a failed note") >= 44, "Retry needs a 44px target");
  assert.ok(retry.classList.contains("inline-flex") && retry.classList.contains("focus-visible:outline-2"));
});

test("topic notes that fail to list say so without an empty card", async () => {
  const served = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => /memory\/notes$/u.test(String(url))
    ? new Response(JSON.stringify({ error: "Notes are unavailable" }), { status: 500 })
    : served(url, init)) as typeof fetch;
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const notesSection = section("Topic notes");
  assert.ok(notesSection, "the section reports the failure");
  const alert = notesSection.querySelector('[role="alert"]');
  assert.match(alert?.textContent ?? "", /Notes are unavailable/u);
  assert.equal(notesSection.querySelectorAll("details").length, 0, "no notes are listed");
  assert.equal(notesSection.querySelectorAll(".rounded-xl").length, 0, "an empty card is not drawn around nothing");
  const retry = alert?.querySelector("button");
  assert.equal(retry?.textContent, "Retry");
  assert.ok(target(retry, "Retry in the topic notes error") >= 44, "Retry needs a 44px target");
  assert.ok(retry.classList.contains("focus-visible:outline-2"));
});

test("the Memory tab shows the file as formatted Markdown and saves an edit", async () => {
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const mine = section("Alpha");
  assert.ok(mine);
  assert.equal(mine.querySelector(".memory-view h2")?.textContent, "People");
  assert.equal(mine.querySelector(".memory-view strong")?.textContent, "Ana");
  assert.match(mine.textContent ?? "", /memory\/MEMORY\.md/u);
  assert.match(section("Shared by all Bots")?.textContent ?? "", /Nothing shared yet/u);

  await click(button("Edit", mine));
  const editor = mine.querySelector("textarea") as HTMLTextAreaElement;
  assert.equal(editor.value, "# Alpha memory\n\n## People\n- **Ana** runs payroll.\n");
  await type(editor, `${editor.value}- Prefers short answers.\n`);
  await click(button("Save", mine));
  assert.deepEqual(puts.at(-1), { slug: "alpha", scope: "bot", text: "# Alpha memory\n\n## People\n- **Ana** runs payroll.\n- Prefers short answers.\n", expectedRevision: revision("# Alpha memory\n\n## People\n- **Ana** runs payroll.\n") });
  assert.equal(mine.querySelector("textarea"), null);
  assert.match(mine.querySelector(".memory-view")?.textContent ?? "", /Prefers short answers/u);
});

test("an edit the Bot made meanwhile is never overwritten without asking", async () => {
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const mine = section("Alpha")!;
  await click(button("Edit", mine));
  const editor = mine.querySelector("textarea") as HTMLTextAreaElement;
  await type(editor, "- Mine\n");
  disk.bot = "# Alpha memory\n\n- Bot edit\n";
  await click(button("Save", mine));
  assert.match(mine.querySelector('[role="alert"]')?.textContent ?? "", /Alpha changed this file while you were editing/u);
  assert.equal(disk.bot, "# Alpha memory\n\n- Bot edit\n");

  await click(button("Load theirs", mine));
  assert.equal((mine.querySelector("textarea") as HTMLTextAreaElement).value, "# Alpha memory\n\n- Bot edit\n");
  await type(mine.querySelector("textarea") as HTMLTextAreaElement, "# Alpha memory\n\n- Bot edit\n- Mine\n");
  await click(button("Save", mine));
  assert.equal(disk.bot, "# Alpha memory\n\n- Bot edit\n- Mine\n");
});

test("a draft can't change or be dropped while it is saving", async () => {
  const served = globalThis.fetch;
  let finish = () => {};
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT") await new Promise<void>((resolve) => { finish = resolve; });
    return served(url, init);
  }) as typeof fetch;
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const mine = section("Alpha")!;
  await click(button("Edit", mine));
  const editor = mine.querySelector("textarea") as HTMLTextAreaElement;
  await type(editor, "- First\n");
  assert.equal(editor.readOnly, false);
  await click(button("Save", mine));
  // A successful save closes the editor, so anything typed or reopened meanwhile would vanish.
  assert.equal(editor.readOnly, true);
  assert.equal(button("Cancel", mine)?.disabled, true);
  finish();
  await settle();
  assert.equal(mine.querySelector("textarea"), null);
  assert.equal(disk.bot, "- First\n");
});

test("only one file is open in the editor at a time, so a draft is never dropped", async () => {
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  await click(button("Edit", section("Alpha")!));
  await type(section("Alpha")!.querySelector("textarea") as HTMLTextAreaElement, "- Draft\n");
  const shared = section("Shared by all Bots")!;
  assert.ok([...shared.querySelectorAll("button")].every((control) => control.disabled));
  await click(button("Cancel", section("Alpha")!));
  assert.ok([...section("Shared by all Bots")!.querySelectorAll("button")].some((control) => !control.disabled));
});

test("a late reply for the previous Bot doesn't land under the next one", async () => {
  const served = globalThis.fetch;
  let releaseAlpha = () => {};
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("slug=alpha")) await new Promise<void>((resolve) => { releaseAlpha = resolve; });
    if (String(url).endsWith("slug=beta")) return new Response(JSON.stringify({
      bot: { path: "memory/MEMORY.md", text: "# Beta memory\n\n- Beta's own fact.\n", revision: "beta" },
      shared: { path: ".botapp/shared-memory.md", text: "", revision: "s" },
    }), { status: 200 });
    return served(url, init);
  }) as typeof fetch;
  await act(async () => root.render(h(MemoryTab, { bot })));
  await act(async () => root.render(h(MemoryTab, { bot: { slug: "beta", name: "Beta", mainThreadId: "t-beta" } })));
  await settle();
  releaseAlpha();
  await settle();
  assert.match(section("Beta")?.querySelector(".memory-view")?.textContent ?? "", /Beta's own fact/u);
});

test("choosing a tidy frequency posts it and keeps the manual action", async () => {
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  await click(button("Weekly"));
  assert.deepEqual(tidies, [{ slug: "alpha", frequency: "weekly" }]);
  assert.ok(button("Ask Alpha to tidy"));
});

test("the tidy frequency is one choice of three, and the routine link names its Bot", async () => {
  await act(async () => root.render(h(MemoryTab, { bot: { ...bot, projectId: "p-alpha" } })));
  await settle();
  const group = host.querySelector('[role="radiogroup"][aria-label="Tidy frequency"]');
  assert.ok(group);
  const options = [...group.querySelectorAll('[role="radio"]')];
  assert.deepEqual(options.map((option) => option.textContent), ["Off", "Weekly", "Nightly"]);
  assert.deepEqual(options.map((option) => option.getAttribute("aria-checked")), ["true", "false", "false"]);

  await act(async () => useApp.setState({ tasks: [{ id: "task-9", title: "Tidy memory", projectId: "p-alpha", enabled: true, threadId: "t-tidy", schedule: { type: "fixed_time", timeOfDay: "03:30" } }] }));
  await settle();
  const view = button("View runs");
  assert.equal(view?.getAttribute("aria-label"), "View tidy runs for Alpha");
});

test("the tidy model row keeps its own conversation and shows the chosen model", async () => {
  const task = { id: "task-9", title: "Tidy memory", projectId: "p-alpha", enabled: true, threadId: "t-tidy", schedule: { type: "fixed_time", timeOfDay: "03:30" } };
  await act(async () => root.render(h(MemoryTab, { bot: { ...bot, projectId: "p-alpha" } })));
  await act(async () => useApp.setState({ tasks: [task], threads: { "t-tidy": { modelSelection: { instanceId: "pi", model: "tidy-model", options: [] } } }, providers: [] }));
  await settle();
  assert.match(host.textContent ?? "", /Tidy model/u);
  assert.match(host.textContent ?? "", /Runs in its own conversation on this model/u);
  assert.match(host.textContent ?? "", /tidy-model/u);
});

test("picking the tidy model already shown saves it when the routine still stores another account", async () => {
  const running = { instanceId: "account-2", model: "big", options: [] };
  const task = {
    id: "task-9", title: "Tidy memory", prompt: "Tidy.", projectId: "p-alpha", enabled: true, threadId: "t-tidy", threadMode: "fresh_session",
    schedule: { type: "fixed_time", timeOfDay: "03:30" }, workspaceStrategy: { type: "root" }, runtimeMode: "full-access", interactionMode: "default", runCount: 0,
    modelSelection: { instanceId: "account-1", model: "big", options: [] },
  };
  const providers = ["account-1", "account-2"].map((instanceId) => ({ instanceId, driver: "claudeAgent", displayName: instanceId, enabled: true, status: "ready", models: [{ slug: "big", name: "Big" }] }));
  const sent: Array<[string, Record<string, unknown>]> = [];
  const saved = { call: t3.call, dispatch: t3.dispatch };
  t3.call = (async (tag: string, payload: Record<string, unknown> = {}) => { sent.push([tag, payload]); return { task: { ...task, ...payload } }; }) as typeof t3.call;
  t3.dispatch = (async (command: Record<string, unknown>) => { sent.push(["dispatch", command]); return { sequence: 1 }; }) as typeof t3.dispatch;
  try {
    await act(async () => useApp.setState({ tasks: [task], threads: {}, providers, toast: null }));
    await act(async () => root.render(h(MemoryTab, { bot: { ...bot, projectId: "p-alpha" } })));
    await settle();
    assert.equal(host.querySelector("#tidy-saved-model"), null, "nothing to compare until the conversation has loaded");
    await act(async () => useApp.setState({ threads: { "t-tidy": { modelSelection: running } } }));
    assert.equal(host.querySelector("#tidy-saved-model")?.textContent, "Saved model: Big (1). Pick Big (2) again to update it.");
    await click(host.querySelector(".model-trigger") ?? undefined);
    await click([...document.querySelectorAll(".model-row")].find((row) => row.getAttribute("aria-checked") === "true"));
    await settle();
    const writes = sent.filter(([tag]) => tag === "scheduledTasks.upsert" || tag === "dispatch");
    assert.deepEqual(writes.map(([tag]) => tag), ["scheduledTasks.upsert"], "the conversation already runs it");
    assert.deepEqual(writes[0][1].modelSelection, running);
    assert.equal(writes[0][1].threadId, "t-tidy");
    assert.equal(host.querySelector("#tidy-saved-model"), null, "nothing extra once both agree");
  } finally { Object.assign(t3, saved); }
});

test("an option picked before the tidy conversation has loaded still reaches that conversation", async () => {
  const stored = { instanceId: "account-1", model: "big", options: [{ id: "effort", value: "high" }] };
  const task = {
    id: "task-9", title: "Tidy memory", prompt: "Tidy.", projectId: "p-alpha", enabled: true, threadId: "t-tidy", threadMode: "fresh_session",
    schedule: { type: "fixed_time", timeOfDay: "03:30" }, workspaceStrategy: { type: "root" }, runtimeMode: "full-access", interactionMode: "default", runCount: 0, modelSelection: stored,
  };
  const optionDescriptors = [{ id: "effort", type: "select", label: "Effort", options: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }];
  const providers = [{ instanceId: "account-1", driver: "claudeAgent", displayName: "account-1", enabled: true, status: "ready", models: [{ slug: "big", name: "Big", capabilities: { optionDescriptors } }] }];
  const writes: string[] = [];
  const saved = { call: t3.call, dispatch: t3.dispatch };
  t3.call = (async (tag: string, payload: Record<string, unknown> = {}) => { if (tag === "scheduledTasks.upsert") writes.push(tag); return { task: { ...task, ...payload } }; }) as typeof t3.call;
  t3.dispatch = (async (command: { type: string }) => { writes.push(command.type); return { sequence: 1 }; }) as typeof t3.dispatch;
  try {
    await act(async () => useApp.setState({ tasks: [task], threads: {}, providers, toast: null }));
    await act(async () => root.render(h(MemoryTab, { bot: { ...bot, projectId: "p-alpha" } })));
    await settle();
    await click(host.querySelector(".model-trigger") ?? undefined);
    await click([...document.querySelectorAll('.mp-seg [role="radio"]')].find((option) => option.textContent === "High"));
    await settle();
    assert.deepEqual(writes, ["thread.model-selection.set", "scheduledTasks.upsert"]);
  } finally { Object.assign(t3, saved); }
});

test("option buttons on a disabled or signed-out tidy account never write to the routine", async () => {
  const optionDescriptors = [
    { id: "effort", type: "select", label: "Effort", options: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
    { id: "fastMode", type: "boolean", label: "Fast" },
  ];
  const running = { instanceId: "account-2", model: "big", options: [{ id: "effort", value: "high" }] };
  const task = {
    id: "task-9", title: "Tidy memory", prompt: "Tidy.", projectId: "p-alpha", enabled: true, threadId: "t-tidy", threadMode: "fresh_session",
    schedule: { type: "fixed_time", timeOfDay: "03:30" }, workspaceStrategy: { type: "root" }, runtimeMode: "full-access", interactionMode: "default", runCount: 0,
    modelSelection: { instanceId: "account-1", model: "big", options: [{ id: "effort", value: "low" }] },
  };
  const unavailable = [
    { label: "disabled", provider: { instanceId: "account-2", driver: "claudeAgent", displayName: "account-2", enabled: false, status: "ready", models: [{ slug: "big", name: "Big", capabilities: { optionDescriptors } }] } },
    { label: "signed-out", provider: { instanceId: "account-2", driver: "claudeAgent", displayName: "account-2", enabled: true, status: "unavailable", auth: { status: "unauthenticated" }, models: [{ slug: "big", name: "Big", capabilities: { optionDescriptors } }] } },
  ];
  const writes: string[] = [];
  const saved = { call: t3.call, dispatch: t3.dispatch };
  t3.call = (async (tag: string, payload: Record<string, unknown> = {}) => { if (tag === "scheduledTasks.upsert") writes.push(tag); return { task: { ...task, ...payload } }; }) as typeof t3.call;
  t3.dispatch = (async (command: { type: string }) => { writes.push(command.type); return { sequence: 1 }; }) as typeof t3.dispatch;
  try {
    for (const { label, provider } of unavailable) {
      const providers = [
        { instanceId: "account-1", driver: "claudeAgent", displayName: "account-1", enabled: true, status: "ready", models: [{ slug: "big", name: "Big", capabilities: { optionDescriptors } }] },
        provider,
      ];
      await act(async () => useApp.setState({ tasks: [task], threads: { "t-tidy": { modelSelection: running } }, providers, toast: null }));
      await act(async () => root.render(h(MemoryTab, { bot: { ...bot, projectId: "p-alpha" } })));
      await settle();
      await click(host.querySelector(".model-trigger") ?? undefined);
      const radio = [...document.querySelectorAll('.mp-seg [role="radio"]')].find((option) => option.textContent === "High") as HTMLButtonElement | undefined;
      const toggle = document.querySelector('.mp-flag[role="switch"]') as HTMLButtonElement | undefined;
      assert.ok(radio && toggle, label);
      assert.equal(radio.disabled, true, `${label} radio is disabled`);
      assert.equal(toggle.disabled, true, `${label} switch is disabled`);
      await click(radio);
      await click(toggle);
      await settle();
      assert.deepEqual(writes, [], `${label} account must not write on option click`);
    }
  } finally { Object.assign(t3, saved); }
});

test("a linked machine's tidy routine: the picker lists that machine's accounts only, and the change is written there", async () => {
  // End to end through a real caller: Memory tab -> ModelPicker -> provider data -> setRoutineModel.
  const opus = { slug: "claude-opus-5-5", name: "Claude Opus 5.5" };
  const sonnet = { slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" };
  const localClaude = { instanceId: "claude-local", driver: "claudeAgent", displayName: "Claude (Local)", enabled: true, status: "ready", models: [opus, sonnet] };
  const task = {
    id: "tidy-r", environmentId: "remote-mac", title: "Tidy memory", prompt: "Tidy.", projectId: "p-alpha", enabled: true, threadId: "t-tidy",
    schedule: { type: "fixed_time", timeOfDay: "03:30" }, workspaceStrategy: { type: "root" }, runtimeMode: "full-access", interactionMode: "default", runCount: 0,
    modelSelection: { instanceId: "remote-claude", model: opus.slug },
  };
  const memoryFetch = globalThis.fetch;
  // The linked machine's own reachability check is not under test.
  globalThis.fetch = (async (url: string, init?: RequestInit) => String(url).startsWith("/t3/") ? new Response("{}", { status: 404 }) : memoryFetch(url, init)) as typeof fetch;
  const local: string[] = [];
  const remoteCalls: Array<[string, Record<string, unknown>]> = [];
  const saved = { call: t3.call, dispatch: t3.dispatch, stream: t3.stream };
  t3.call = (async (tag: string) => { local.push(tag); throw new Error("local T3 must not be asked"); }) as typeof t3.call;
  t3.dispatch = (async (command: { type: string }) => { local.push(command.type); throw new Error("local T3 must not be written"); }) as typeof t3.dispatch;
  t3.stream = ((tag: string) => { local.push(tag); return { cancel() {}, done: new Promise(() => {}), live: () => true }; }) as typeof t3.stream;
  const remote = environmentT3("remote-mac");
  remote.call = (async (tag: string, payload: Record<string, unknown> = {}) => {
    remoteCalls.push([tag, payload]);
    if (tag === "server.getConfig") return {
      providers: [
        { instanceId: "remote-claude", driver: "claudeAgent", displayName: "Claude (Mac Studio)", enabled: true, status: "ready", models: [opus, sonnet] },
        { instanceId: "remote-codex", driver: "codex", displayName: "Codex (Mac Studio)", enabled: true, status: "unavailable", auth: { status: "unauthenticated" }, models: [] },
      ],
      settings: {},
    };
    if (tag === "scheduledTasks.upsert") return { task: { ...task, ...payload } };
    return {};
  }) as typeof remote.call;
  remote.stream = (() => ({ cancel() {}, done: new Promise(() => {}), live: () => true })) as typeof remote.stream;
  remote.dispatch = (async (command: Record<string, unknown>) => { remoteCalls.push(["dispatch", command]); return { sequence: 1 }; }) as typeof remote.dispatch;
  try {
    await act(async () => useApp.setState({ tasks: [task], threads: {}, providers: [localClaude], allProviders: [localClaude], machines: null, toast: null }));
    await act(async () => root.render(h(MemoryTab, { bot: { ...bot, projectId: "p-alpha", environmentId: "remote-mac", memoryTidyRoutineId: "tidy-r" } })));
    await settle();
    // The row names the routine's model from its own machine (watched while the tab is open).
    assert.match(host.textContent ?? "", /Opus 5\.5/u);
    assert.doesNotMatch(host.textContent ?? "", /claude-opus-5-5/u, "not a bare slug");
    await click(host.querySelector(".model-trigger") ?? undefined);
    const text = document.body.textContent ?? "";
    assert.match(text, /Claude \(Mac Studio\)/u);
    assert.doesNotMatch(text, /Claude \(Local\)/u, "no local accounts on a linked machine's routine");
    assert.doesNotMatch(text, /Add provider/u, "no local sign-in or provider writes from here");
    const row = [...document.querySelectorAll(".model-row")].find((candidate) => candidate.textContent?.includes("Claude Sonnet 4.5"));
    await click(row);
    await settle();
    const sonnetPick = { instanceId: "remote-claude", model: sonnet.slug };
    const dispatched = remoteCalls.find(([tag]) => tag === "dispatch")?.[1];
    assert.equal(dispatched?.type, "thread.model-selection.set");
    assert.equal(dispatched?.threadId, "t-tidy", "the remote client gets the raw thread id");
    const { instanceId, model } = dispatched?.modelSelection as { instanceId: string; model: string };
    assert.deepEqual({ instanceId, model }, sonnetPick);
    const upsert = remoteCalls.find(([tag]) => tag === "scheduledTasks.upsert")?.[1];
    assert.equal((upsert?.modelSelection as { model?: string })?.model, sonnet.slug);
    assert.deepEqual(local, [], "nothing reached this machine's T3");
    assert.match(useApp.getState().toast ?? "", /^Tidy runs on (Claude )?Sonnet 4\.5\.$/u, "named from the linked machine's accounts");
  } finally {
    Object.assign(t3, saved);
    globalThis.fetch = memoryFetch;
  }
});

test("each file says how much of it a new session loads, above its content", async () => {
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const mine = section("Alpha")!;
  assert.equal(meter(mine)?.textContent, "Auto-loaded in new sessions · 2 / 200 lines · 34 / 8,000 characters");
  assert.equal(meter(section("Shared by all Bots")!)?.textContent, "Auto-loaded in new sessions · 0 / 60 lines · 0 / 2,500 characters");
  const view = mine.querySelector(".memory-view");
  assert.ok(view, "the file's Markdown is shown");
  assert.equal(meter(mine)!.nextElementSibling === view, true, "the meter comes right before the content");
  // A meter is a note, not something that keeps announcing itself.
  for (const role of ["alert", "status", "progressbar"]) assert.equal(Boolean(host.querySelector(`[role="${role}"]`)), false, `no ${role} region while reading`);
  assert.equal(Boolean(notice(mine, "Memory exceeds the session limit")), false, "a file that fits gets no notice");
});

test("an empty file shows zero counters and keeps its empty state", async () => {
  disk.bot = "";
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const mine = section("Alpha")!;
  assert.equal(meter(mine)?.textContent, "Auto-loaded in new sessions · 0 / 200 lines · 0 / 8,000 characters");
  assert.match(mine.textContent ?? "", /Nothing yet\. Alpha adds things here as it learns them/u);
  assert.equal(Boolean(mine.querySelector("p.text-attention")), false);
  assert.equal(Boolean(notice(mine, "Memory exceeds the session limit")), false);
});

test("a file close to a limit says so plainly, with no box and no extra button", async () => {
  disk.bot = Array.from({ length: 170 }, (_, index) => `- fact ${index}`).join("\n");
  disk.shared = Array.from({ length: 45 }, () => `- ${"x".repeat(46)}`).join("\n");
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const mine = section("Alpha")!;
  const lineWarn = mine.querySelector("p.text-attention");
  assert.equal(lineWarn?.textContent, "Approaching the automatic loading limit for lines. Consider tidying this memory.");
  assert.equal(lineWarn?.tagName, "P", "the warning is a line, not a box");
  assert.equal(Boolean(lineWarn?.querySelector("button")), false, "the warning has no button of its own");
  assert.equal(Boolean(mine.querySelector(".bg-elevated")), false, "a warning is not a box");
  const sharedWarn = section("Shared by all Bots")!.querySelector("p.text-attention");
  assert.equal(sharedWarn?.textContent, "Approaching the automatic loading limit for characters. Consider tidying this memory.");
  // The tidying action stays where it was, and Edit is still one button per file.
  assert.ok(button("Ask Alpha to tidy"));
  assert.equal([...mine.querySelectorAll("button")].filter((control) => /Edit/u.test(control.textContent ?? "")).length, 1);
});

test("a file close to both limits warns about both", async () => {
  disk.bot = Array.from({ length: 170 }, () => `- ${"x".repeat(38)}`).join("\n");
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  assert.equal(section("Alpha")!.querySelector("p.text-attention")?.textContent, "Approaching the automatic loading limits for lines and characters. Consider tidying this memory.");
});

test("a Bot memory past the line limit explains what is left out, without an alert region", async () => {
  disk.bot = Array.from({ length: 201 }, (_, index) => `- fact ${index}`).join("\n");
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const mine = section("Alpha")!;
  const box = notice(mine, "Memory exceeds the session limit");
  assert.ok(box, "the notice is shown");
  assert.match(box.textContent ?? "", /^Memory exceeds the session limit/u);
  assert.match(box.textContent ?? "", /Some of this memory won't load automatically in new sessions\. The full file is still saved\. The line limit is reached\. Edit it to make it shorter, or use Ask Alpha to tidy below\.$/u);
  assert.ok(box.querySelector("svg"), "the notice carries its icon");
  assert.equal(Boolean(box.querySelector("button")), false, "no duplicate actions inside the notice");
  assert.equal(Boolean(mine.querySelector('[role="alert"]')), false, "reading is not an alert");
  assert.equal(Boolean(box.nextElementSibling?.classList.contains("memory-view")), true, "the notice sits above the content");
  assert.equal(Boolean(mine.querySelector("p.text-attention")), false, "a truncated file is not also warned about");
});

test("shared memory that is cut short speaks for every Bot", async () => {
  disk.shared = `- ${"x".repeat(2_598)}`;
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const shared = section("Shared by all Bots")!;
  const box = notice(shared, "Memory exceeds the session limit");
  assert.ok(box);
  assert.match(box.textContent ?? "", /Some shared memory won't load automatically in new sessions for any Bot\. The full file is still saved\. The next line doesn't fit within the character limit\. Edit it to make it shorter\.$/u);
  assert.doesNotMatch(box.textContent ?? "", /Ask Alpha/u, "there is nothing to tidy on the shared file's behalf");
  assert.equal(Boolean(section("Alpha")!.querySelector(".bg-elevated")), false, "the Bot's own file is unaffected");
});

test("shared memory cut at the character limit names that limit", async () => {
  disk.shared = [...Array.from({ length: 25 }, () => `- ${"x".repeat(97)}`), `- ${"x".repeat(97)}`].join("\n");
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const box = notice(section("Shared by all Bots")!, "Memory exceeds the session limit");
  assert.ok(box);
  assert.match(box.textContent ?? "", /The character limit is reached\./u);
});

test("a draft is measured as it is typed, and only a change of state is announced", async () => {
  disk.bot = "- short\n";
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const mine = section("Alpha")!;
  await click(button("Edit", mine));
  const editor = mine.querySelector("textarea") as HTMLTextAreaElement;
  const status = mine.querySelector('[role="status"]');
  assert.equal(status?.getAttribute("aria-live"), "polite");
  assert.equal(status?.className, "sr-only");
  assert.equal(status?.textContent, "", "opening the editor announces nothing");
  assert.equal(meter(mine)?.textContent, "Draft · Auto-loaded in new sessions · 1 / 200 lines · 8 / 8,000 characters");
  const described = describedBy(editor);
  assert.equal(described.length, 1);
  assert.equal(described[0] === meter(mine), true, "the counter describes the editor");

  await type(editor, `- ${"x".repeat(6_898)}`);
  const nearDescribed = describedBy(editor);
  assert.equal(nearDescribed.length, 2, "the proximity warning also describes the editor");
  assert.equal(nearDescribed[0]?.textContent, "Draft · Auto-loaded in new sessions · 1 / 200 lines · 6,901 / 8,000 characters");
  assert.equal(nearDescribed[1]?.textContent, "Approaching the automatic loading limit for characters. Consider tidying this draft.");
  assert.equal(mine.querySelector("p.text-attention")?.textContent, "Approaching the automatic loading limit for characters. Consider tidying this draft.");
  assert.equal(status?.textContent, "Draft is approaching the automatic loading limit.");

  // More characters, same state: the numbers move but nothing is announced again.
  await type(editor, `- ${"x".repeat(6_998)}`);
  assert.match(describedBy(editor)[0]?.textContent ?? "", /7,001 \/ 8,000 characters/u);
  assert.equal(status?.textContent, "Draft is approaching the automatic loading limit.");

  await type(editor, `- ${"x".repeat(8_098)}`);
  assert.equal(status?.textContent, "Draft exceeds the automatic loading limit, so only part of it loads in new sessions.");
  const box = notice(mine, "Draft exceeds the session limit");
  assert.ok(box);
  assert.match(box.textContent ?? "", /Some of this draft won't load automatically in new sessions if saved\. The saved file hasn't changed\. The next line doesn't fit within the character limit\.$/u);
  assert.match(box.textContent ?? "", /^Draft exceeds the session limit/u);
  assert.equal(Boolean(mine.querySelector('[role="alert"]')), false, "a draft over the limit is not an alert");
  const both = describedBy(editor);
  assert.equal(both.length, 2);
  assert.equal(both.includes(box), true, "the draft notice describes the editor");
  assert.equal(both.includes(meter(mine)), true, "the draft counter describes the editor");

  await type(editor, "- short\n");
  assert.equal(status?.textContent, "Draft fits within the automatic loading limit.");
  assert.equal(Boolean(notice(mine, "Draft exceeds the session limit")), false);
  assert.equal(Boolean(mine.querySelector("p.text-attention")), false);
  assert.equal(describedBy(editor).length, 1);
});

test("the conflict banner keeps its priority beside the draft's limit notice", async () => {
  disk.bot = Array.from({ length: 201 }, (_, index) => `- fact ${index}`).join("\n");
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const mine = section("Alpha")!;
  await click(button("Edit", mine));
  const editor = mine.querySelector("textarea") as HTMLTextAreaElement;
  await type(editor, `${editor.value}- one more\n`);
  assert.ok(notice(mine, "Draft exceeds the session limit"), "the draft is over the limit before the conflict");

  disk.bot = "# Alpha memory\n\n- Bot edit\n";
  await click(button("Save", mine));
  const conflict = mine.querySelector('[role="alert"]');
  assert.match(conflict?.textContent ?? "", /Alpha changed this file while you were editing/u);
  assert.equal(Boolean(conflict?.querySelector("button")), true, "the conflict keeps its own controls");
  assert.ok(notice(mine, "Draft exceeds the session limit"), "the limit notice is still shown");
  assert.ok(meter(mine), "the counter is still shown");
  assert.equal(Boolean(notice(mine, "Memory exceeds the session limit")), false, "the saved file's notice waits for reading");
  assert.equal(describedBy(editor).length, 2);

  await click(button("Load theirs", mine));
  assert.equal((mine.querySelector("textarea") as HTMLTextAreaElement).value, "# Alpha memory\n\n- Bot edit\n");
  assert.equal(Boolean(notice(mine, "Draft exceeds the session limit")), false);
});

test("the Memory tab warns when the instructions file memory is copied into passes 22 KB", async () => {
  const warning = () => host.querySelector(".instructions-size-warning");
  // An older gateway sends no size: no warning.
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  assert.equal(warning(), null);
  await act(async () => root.unmount());

  disk.instructionsSize = { file: "AGENTS.md", bytes: 21_999, warnAt: 22_000 };
  root = createRoot(host);
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  assert.equal(warning(), null, "under the threshold, nothing to say");
  await act(async () => root.unmount());

  disk.instructionsSize = { file: "AGENTS.md", bytes: 23_552, warnAt: 22_000 };
  root = createRoot(host);
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  const text = warning()?.textContent ?? "";
  assert.equal(warning()?.getAttribute("role"), "status");
  assert.match(text, /Alpha’s instructions file \(AGENTS\.md\) is 23\.0 KB/u);
  assert.match(text, /Antigravity stops at 24 KB and Codex at 32 KB/u);
  assert.match(text, /Your instructions and the safety rules come first/u);
  assert.match(text, /Tidy Alpha’s memory below, or shorten its instructions in the Instructions tab\./u);
});

test("the Memory tab names what a 24 KB cut drops from the instructions file", async () => {
  const warning = () => host.querySelector(".instructions-size-warning");
  disk.instructionsSize = { file: "AGENTS.override.md", bytes: 26_000, warnAt: 22_000, cutAt: 24_576, clipped: ["memory", "project"] };
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  assert.equal(warning()?.getAttribute("role"), "status");
  assert.match(warning()?.textContent ?? "", /\(AGENTS\.override\.md\) is 25\.4 KB[\s\S]*missed by those providers: Alpha’s memory and the project’s own instructions\./u);
  await act(async () => root.unmount());

  disk.instructionsSize = { file: "AGENTS.md", bytes: 30_000, warnAt: 22_000, cutAt: 24_576, clipped: ["instructions", "guide", "memory"] };
  root = createRoot(host);
  await act(async () => root.render(h(MemoryTab, { bot })));
  await settle();
  assert.equal(warning()?.getAttribute("role"), "alert");
  assert.match(warning()?.textContent ?? "", /your standing instructions, Threebot’s guide to its tools and Alpha’s memory\./u);
});
