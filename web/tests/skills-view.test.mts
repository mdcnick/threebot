import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { after, afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import { buildOnce, domWindow } from "./support.mts";

// Real React DOM, a generic fixture and no live server: happy-dom has no layout engine.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://skills-view.test", width: 390, height: 844, settings: { device: { prefersReducedMotion: "reduce" } } }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "ResizeObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// Layout stand-in: happy-dom does no layout, so an element that is not hidden counts as on screen.
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) { return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList; };

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "skills-view-test", resolveId: (id) => id.endsWith("virtual:skills-view") ? "\0skills-view" : undefined,
    load: (id) => id === "\0skills-view" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { Details } from ${JSON.stringify(`${src}components/Details.tsx`)};
      export { SkillsView } from ${JSON.stringify(`${src}components/SkillsView.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3, T3Client, environmentT3, threadKey } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:skills-view", write: false, rollupOptions: { output: { entryFileNames: "entry.mjs", chunkFileNames: "[name]-[hash].mjs" } } },
});
const testDir = await mkdtemp(join(tmpdir(), "bot-skills-view-"));
for (const output of bundle.output) { const file = join(testDir, output.fileName); await mkdir(dirname(file), { recursive: true }); await writeFile(file, output.type === "chunk" ? output.code : output.source); }
const testEntry = join(testDir, "entry.mjs");
const { createElement: h, act, createRoot, Details, SkillsView, useApp, t3, T3Client, environmentT3, threadKey } = await import(pathToFileURL(testEntry).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(testDir, { recursive: true, force: true }); });

const bot = (slug = "alpha", extra = {}) => ({ slug, name: slug === "alpha" ? "Alpha" : "Beta", mainThreadId: "main", projectId: null, workspaceRoot: "/lab", model: { instanceId: "codex", model: "example" }, shape: "sphere", color: "teal", createdAt: "2026-01-01", ...extra });
const providerSkill = (name, extra = {}) => ({ name, displayName: name, enabled: true, ...extra });
const localSkill = (folder, name, description = "") => ({ name, title: name, description, folder, path: `${folder}/${name}/SKILL.md` });
const localAnswer = (skills, incomplete = false) => Response.json({ available: true, skills, incomplete });
const providersAnswer = (providers) => ({ providers });

let root, host, requests, reply, rpc;
const answer = (providers) => providersAnswer(providers);
beforeEach(() => {
  requests = [];
  reply = () => new Response("{}", { status: 404 });
  rpc = async (method) => {
    if (method === "preview.list") return { sessions: [] };
    if (method === "projects.listEntries") return { entries: [], truncated: false };
    if (method === "server.getConfig") return answer([]);
    return null;
  };
  t3.call = async (method) => rpc(method);
  t3.stream = () => ({ cancel() {}, done: Promise.resolve(), live: () => false });
  globalThis.fetch = async (url, init = {}) => { requests.push({ url: String(url), ...init }); return reply(String(url), init); };
  useApp.setState({
    bots: { alpha: bot() }, selected: "alpha", threads: {}, threadData: {}, projects: {}, providers: [], tasks: [],
    routineAlerts: {}, routineRuns: {}, routineRunsStale: {}, detailsTab: "details", detailsOpen: true,
    dialog: null, toast: null, toastLink: null, exchangeBotSlug: null, page: null,
    sidebarCompact: false, sidebarWidth: 280, detailsWidth: 320,
    settings: { userName: "", sections: [], theme: "system" },
  });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const render = async (element) => act(async () => root.render(element));
const settle = async () => act(async () => { await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); });
const click = async (element) => { assert.ok(element, "control exists"); await act(async () => element.click()); };
const key = async (name, target = window) => act(async () => target.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
const input = async (element, value) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(element, value);
  element.dispatchEvent(new window.Event("input", { bubbles: true }));
  element.dispatchEvent(new window.Event("change", { bubbles: true }));
});
const text = () => host.textContent ?? "";
const page = () => host.querySelector(".skills-view");
const heading = () => host.querySelector(".skills-view h2");
const desktopTrigger = () => host.querySelector(".details-skills button");
const mobileTrigger = () => [...host.querySelectorAll(".profile-actions button")].find((element) => element.textContent?.trim() === "Skills");
const backButton = () => host.querySelector('[aria-label="Back to details"]');
const sectionTitles = () => [...host.querySelectorAll(".skills-section h3")].map((node) => node.textContent);
const sections = () => [...host.querySelectorAll(".skills-section")].map((section) => ({ title: section.querySelector("h3")?.textContent ?? "", note: section.querySelector(".skills-note")?.textContent ?? "", rows: [...section.querySelectorAll("li.skill-row")].map((row) => row.textContent ?? "") }));
const skillRequests = () => requests.filter((request) => request.url === "/api/bots/alpha/skills");
const details = async (target = bot(), threadId: string | null = "main") => { await render(h(Details, { bot: target, threadId })); };
const openSkills = async (target = bot(), threadId: string | null = "main") => { await details(target, threadId); await click(desktopTrigger()); await settle(); };
/** A closed drawer, as a fresh visit to the Bot's Details: the page is not kept between visits. */
const openFresh = async (target = bot(), threadId: string | null = "main") => { await act(async () => root.render(null)); await openSkills(target, threadId); };

test("Details reads no skill folder until Skills opens, and the page takes the focus when it does", async () => {
  await details();
  assert.equal(skillRequests().length, 0, "opening Details is free");
  assert.equal(page(), null);
  assert.equal(Boolean(mobileTrigger()), true, "the mobile entry sits with the other pages");
  assert.equal(Boolean(desktopTrigger()), true);
  assert.ok(desktopTrigger()!.className.includes("min-h-11"), "the row keeps a 44px target");
  assert.equal(host.querySelector(".details-skills h3")?.textContent, "Skills");
  assert.equal(desktopTrigger()!.textContent, "View skills");
  for (const tab of host.querySelectorAll('.details-tabs [role="tab"]')) {
    assert.equal(tab.getAttribute("aria-label"), tab.textContent);
    assert.equal(tab.title, tab.textContent);
    assert.equal(tab.querySelector("svg")?.getAttribute("aria-hidden"), "true");
  }

  await click(desktopTrigger()); await settle();
  assert.equal(skillRequests().length, 1);
  assert.equal(document.activeElement, heading(), "the heading, not an input, takes the focus");
  assert.equal(heading()!.textContent, "Skills");
  assert.equal(heading()!.getAttribute("tabindex"), "-1");
  assert.equal(host.querySelectorAll(".skills-view h2").length, 1, "one accessible heading, and the mobile bar is a span");
  assert.match(host.querySelector(".details-page-title")?.textContent ?? "", /Skills/);
  assert.match(text(), /Skills reported for this Bot by its provider, plus skills found in its workspace\./);
  assert.equal(useApp.getState().detailsOpen, true, "the drawer stays open");
});

test("Back and Escape leave Skills without closing the drawer, and the trigger gets the focus back", async () => {
  await openSkills();
  await click(backButton()); await settle();
  assert.equal(page(), null);
  assert.equal(useApp.getState().detailsOpen, true, "Back is a page, not the drawer");
  assert.equal(document.activeElement, desktopTrigger(), "the row that opened the page is focused again");
  assert.ok(host.querySelector(".details-profile"));
  assert.equal(skillRequests().length, 1, "coming back reads nothing new");

  await click(desktopTrigger()); await settle();
  await key("Escape");
  assert.equal(page(), null, "Escape leaves the page first");
  assert.equal(useApp.getState().detailsOpen, true);
  assert.equal(document.activeElement, desktopTrigger());
});

test("Escape belongs to an open dialog before it can leave Skills", async () => {
  await openSkills();
  const modal = document.createElement("div");
  modal.setAttribute("data-bot-modal", "");
  modal.setAttribute("role", "dialog");
  document.body.append(modal);
  await key("Escape");
  assert.ok(page(), "the dialog closes first, and the page stays");
  modal.remove();
});

test("the mobile entry opens the same page and gets the focus back after it remounts", async () => {
  await details();
  await click(mobileTrigger()); await settle();
  assert.equal(page()?.querySelector("h2")?.textContent, "Skills");
  await key("Escape");
  assert.equal(page(), null);
  assert.equal(document.activeElement, mobileTrigger(), "focus returns to the button the user pressed");
});

test("switching Bot or tab closes the page and cancels the read it started", async () => {
  let signals = [];
  reply = (url, init) => {
    if (url.includes("/skills")) {
      signals.push(init.signal);
      return new Promise(() => {});
    }
    return new Response("{}", { status: 404 });
  };
  const beta = bot("beta");
  useApp.setState({ bots: { alpha: bot(), beta } });
  await openSkills();
  await details(beta);
  assert.equal(page(), null, "another Bot is another page");
  assert.equal(signals.length, 1, "the next Bot's folder is never read on the way out");
  assert.equal(signals[0].aborted, true, "the previous Bot's read is cancelled");

  await click(desktopTrigger()); await settle();
  assert.equal(signals.length, 2);
  // Another tab is another page, wherever the change comes from.
  await act(async () => { useApp.setState({ detailsTab: "memory" }); });
  assert.equal(page(), null, "leaving Details closes the page");
  assert.equal(signals[1].aborted, true);
});

test("the Bot's own provider is the one its model resolves to, and other providers are never mixed in", async () => {
  const config = () => answer([
    { instanceId: "codex", displayName: "Codex", models: [], skills: [providerSkill("review", { displayName: "Review tool", scope: "workspace" })] },
    { instanceId: "claude", displayName: "Claude", models: [], skills: [providerSkill("handbook", { displayName: "Handbook", scope: "global" })] },
  ]);
  rpc = async (method) => method === "server.getConfig" ? config() : method === "preview.list" ? { sessions: [] } : method === "projects.listEntries" ? { entries: [], truncated: false } : null;
  useApp.setState({ providers: [{ instanceId: "codex", displayName: "Codex", driver: "codex", models: [] }, { instanceId: "claude", displayName: "Claude", driver: "claudeAgent", models: [] }] });

  // bot.model is null: the model comes from the Bot's conversation.
  useApp.setState({ bots: { alpha: bot("alpha", { model: null }) }, threads: { main: { id: "main", projectId: "p", title: "Chat", status: "idle", lineage: { parentThreadId: null }, modelSelection: { instanceId: "claude", model: "opus" } } } });
  await openSkills();
  assert.match(text(), /Handbook/);
  assert.doesNotMatch(text(), /Review tool/, "a provider this Bot does not answer with is not its provider");
  assert.match(text(), /Claude/, "the row and its notes name the provider that reported it");

  // No conversation model either: the project's default decides.
  useApp.setState({ threads: {}, projects: { p: { id: "p", title: "Lab", workspaceRoot: "/lab", defaultModelSelection: { instanceId: "codex", model: "gpt" } } }, bots: { alpha: bot("alpha", { model: null, projectId: "p" }) } });
  await openFresh(bot("alpha", { model: null, projectId: "p" }));
  assert.match(text(), /Review tool/);
  assert.doesNotMatch(text(), /Handbook/);
});

test("an exact workspace snapshot separates this Bot's skills from the provider's own", async () => {
  rpc = async (method) => {
    if (method === "server.getConfig") return answer([{ instanceId: "codex", displayName: "Codex", models: [], workspaceSnapshots: [{ cwd: "/lab", skills: [providerSkill("review", { displayName: "Review tool", scope: "workspace" }), providerSkill("release", { displayName: "Release notes", scope: "global" })] }] }]);
    if (method === "preview.list") return { sessions: [] };
    if (method === "projects.listEntries") return { entries: [], truncated: false };
    return null;
  };
  useApp.setState({ providers: [{ instanceId: "codex", displayName: "Codex", driver: "codex", models: [] }] });
  reply = (url) => url === "/api/bots/alpha/skills" ? localAnswer([
    localSkill(".agents/skills", "review", "Reported above."),
    localSkill(".claude/skills", "handbook", "Team rules."),
    localSkill(".codex/skills", "other", "Found here only."),
  ]) : new Response("{}", { status: 404 });
  await openSkills();
  // One unified Part 1 list: loose workspace skills first, then the workspace report, then verified globals.
  assert.deepEqual(sectionTitles(), ["This Bot's skills and harness skills"]);
  const [part1] = sections();
  assert.match(part1.rows.join(" "), /Review tool/);
  assert.match(part1.rows.join(" "), /Release notes/);
  assert.match(part1.rows.join(" "), /Global · Codex · global/, "the verified global row is labelled global");
  // A skill the provider reports can still be shared from its folder, so that folder gets a row of its own.
  assert.match(part1.rows.join(" "), /In \.agents\/skills · Not shared with the other skill folders yet\./);
  assert.match(part1.rows.join(" "), /In \.claude\/skills · Codex doesn't discover skills from this folder\./);
  assert.match(part1.rows.join(" "), /In \.codex\/skills · Not shared with the other skill folders yet\./);
  assert.equal(Boolean(host.querySelector('[aria-label="Make review from .agents/skills available across harnesses"]')), true, "the folder that was confirmed above still offers to make it available");
  assert.equal(Boolean(host.querySelector(".skills-section li.skill-row button")), true, "reported rows can copy a command");
  const looseButtons = [...host.querySelectorAll("[data-skill-row^='loose:'] button")];
  assert.equal(looseButtons.length > 0 && looseButtons.every((button) => (button.getAttribute("aria-label") ?? "").startsWith("Make ")), true, "a disk-only row offers the make-available action, never a command");
});

test("without a snapshot the list stays one honest provider section", async () => {
  rpc = async (method) => method === "server.getConfig"
    ? answer([{ instanceId: "codex", displayName: "Codex", models: [], skills: [providerSkill("review", { displayName: "Review tool", scope: "workspace" }), providerSkill("release", { displayName: "Release notes", scope: "global" })] }])
    : method === "preview.list" ? { sessions: [] } : method === "projects.listEntries" ? { entries: [], truncated: false } : null;
  await openSkills();
  assert.deepEqual(sectionTitles(), ["This Bot's skills and harness skills"]);
  assert.match(sections()[0].rows.join(" "), /Review tool.*Release notes/s);
  assert.doesNotMatch(sections()[0].rows.join(" "), /Global ·/, "an unclassified report is never labelled a verified global");
  // A scope this view cannot place is the same answer: no guessed split.
  rpc = async (method) => method === "server.getConfig"
    ? answer([{ instanceId: "codex", displayName: "Codex", models: [], workspaceSnapshots: [{ cwd: "/lab", skills: [providerSkill("review", { displayName: "Review tool", scope: "provider" })] }] }])
    : method === "preview.list" ? { sessions: [] } : method === "projects.listEntries" ? { entries: [], truncated: false } : null;
  await openFresh();
  assert.deepEqual(sectionTitles(), ["This Bot's skills and harness skills"]);
});

test("a Bot with no model says so, still lists its folder, and still refreshes it", async () => {
  rpc = async (method) => {
    if (method === "server.refreshProviders") assert.fail("no model means nothing to refresh");
    if (method === "server.getConfig") return answer([]);
    if (method === "preview.list") return { sessions: [] };
    if (method === "projects.listEntries") return { entries: [], truncated: false };
    return null;
  };
  reply = (url) => url === "/api/bots/alpha/skills" ? localAnswer([localSkill(".agents/skills", "handbook", "Team rules.")]) : new Response("{}", { status: 404 });
  useApp.setState({ bots: { alpha: bot("alpha", { model: null }) } });
  await openSkills(bot("alpha", { model: null }));
  assert.match(text(), /No provider is selected for this Bot\. Workspace skills are shown when available\./);
  assert.equal(sectionTitles().includes("Provider skills"), false, "no provider means no provider list");
  assert.match(text(), /handbook/);
  await click(host.querySelector(".skills-controls button")); await settle();
  assert.equal(skillRequests().length, 2, "the folder is re-read anyway");
  assert.match(text(), /Pick a model for this Bot to refresh its provider skills\./);
});

test("a remote Bot explains the missing folder and routes provider reads and refresh to its host machine", async () => {
  const origConnect = T3Client.prototype.connect;
  T3Client.prototype.connect = () => {};
  try {
    const localCalls: string[] = [];
    rpc = async (method) => {
      if (method === "server.getConfig" || method === "server.refreshProviders") localCalls.push(method);
      if (method === "preview.list") return { sessions: [] };
      if (method === "projects.listEntries") return { entries: [], truncated: false };
      return null;
    };
    const remote = environmentT3("env-remote");
    const remoteCalls: { method: string; payload: unknown }[] = [];
    remote.call = async (method, payload) => {
      remoteCalls.push({ method, payload });
      if (method === "server.getConfig" || method === "server.refreshProviders") {
        return answer([
          { instanceId: "claude", displayName: "Claude", models: [], skills: [providerSkill("remote-skill", { displayName: "Remote review" })] },
          { instanceId: "codex", displayName: "Codex", models: [], skills: [providerSkill("other-skill", { displayName: "Other skill" })] },
        ]);
      }
      return null;
    };
    remote.stream = () => ({ cancel() {}, done: Promise.resolve(), live: () => false });
    reply = (url) => url === "/api/bots/alpha/skills" ? Response.json({ available: false, reason: "remote" }) : new Response("{}", { status: 404 });
    const remoteBot = bot("alpha", { model: null, environmentId: "env-remote", activeEnvironmentId: "env-remote", projectId: "p-remote" });
    const scopedThread = threadKey({ environmentId: "env-remote", threadId: "main" });
    const scopedProject = threadKey({ environmentId: "env-remote", threadId: "p-remote" });
    useApp.setState({
      bots: { alpha: remoteBot },
      threads: { [scopedThread]: { id: "main", projectId: "p-remote", title: "Chat", status: "idle", lineage: { parentThreadId: null }, modelSelection: { instanceId: "claude", model: "opus" } } },
      projects: { [scopedProject]: { id: "p-remote", title: "Lab", workspaceRoot: "/lab", defaultModelSelection: { instanceId: "codex", model: "gpt" } } },
    });
    await openSkills(remoteBot, scopedThread);
    assert.match(text(), /This Bot's workspace can't be checked from this device\. Provider-reported skills are shown when available\./);
    assert.match(text(), /Remote review/);
    assert.doesNotMatch(text(), /Other skill/, "scoped remote thread model overrides project default");
    assert.equal(Boolean(host.querySelector('[role="alert"]')), false, "a remote Bot is not an error");
    assert.deepEqual(localCalls, [], "remote provider discovery never falls back to local T3");
    assert.equal(remoteCalls.some((entry) => entry.method === "server.getConfig"), true);

    await click(host.querySelector(".skills-controls button")); await settle();
    assert.deepEqual(localCalls, [], "remote refresh never falls back to local T3");
    assert.equal(remoteCalls.some((entry) => entry.method === "server.refreshProviders"), true);
  } finally {
    T3Client.prototype.connect = origConnect;
  }
});

test("an incomplete folder scan says the list may be missing something", async () => {
  reply = (url) => url === "/api/bots/alpha/skills" ? localAnswer([], true) : new Response("{}", { status: 404 });
  await openSkills();
  assert.match(text(), /Some skill folders couldn't be checked\. This list may be incomplete\./);
});

test("each source fails on its own and each Retry retries only its own read", async () => {
  let workspaceCalls = 0, providerCalls = 0, providerFails = true;
  rpc = async (method) => {
    if (method === "preview.list") return { sessions: [] };
    if (method === "projects.listEntries") return { entries: [], truncated: false };
    if (method !== "server.getConfig") return null;
    providerCalls++;
    if (providerFails) throw new Error("providers unavailable");
    return answer([{ instanceId: "codex", displayName: "Codex", models: [], skills: [providerSkill("later", { displayName: "Later skill" })] }]);
  };
  reply = (url) => {
    if (url !== "/api/bots/alpha/skills") return new Response("{}", { status: 404 });
    return ++workspaceCalls === 1 ? new Response(JSON.stringify({ error: "unreadable" }), { status: 500 }) : localAnswer([localSkill(".agents/skills", "later")]);
  };
  await openSkills();
  assert.match(text(), /Couldn't check this Bot's workspace\. Provider skills are still shown\./);
  assert.match(text(), /Couldn't load provider skills\. Workspace skills are still shown\./);
  assert.equal(host.querySelectorAll('[role="alert"]').length, 2, "each source keeps its own message");
  providerFails = false;
  await click(host.querySelectorAll('[role="alert"]')[0].querySelector("button")); await settle();
  assert.equal(workspaceCalls, 2, "the workspace read is retried");
  assert.equal(providerCalls, 1, "retrying one source does not reset the other");
  assert.doesNotMatch(text(), /Couldn't check this Bot's workspace/);
  await click(host.querySelectorAll('[role="alert"]')[0].querySelector("button")); await settle();
  assert.equal(providerCalls, 2);
  assert.match(text(), /Later skill/);
  assert.equal(Boolean(host.querySelector('[role="alert"]')), false, "both sources recovered");
});

test("search filters both sources, and both empty answers say what they know", async () => {
  rpc = async (method) => method === "server.getConfig"
    ? answer([{ instanceId: "codex", displayName: "Codex", models: [], skills: [providerSkill("review", { displayName: "Review tool", description: "Reviews a diff." }), providerSkill("deploy", { displayName: "Deploy tool" })] }])
    : method === "preview.list" ? { sessions: [] } : method === "projects.listEntries" ? { entries: [], truncated: false } : null;
  reply = (url) => url === "/api/bots/alpha/skills" ? localAnswer([localSkill(".claude/skills", "handbook", "Team rules.")]) : new Response("{}", { status: 404 });
  await openSkills();
  const search = host.querySelector('[aria-label="Search skills"]');
  await input(search, "diff");
  assert.match(text(), /Review tool/);
  assert.doesNotMatch(text(), /Deploy tool|handbook/);
  await input(search, ".claude");
  assert.match(text(), /handbook/);
  assert.doesNotMatch(text(), /Review tool/);
  await input(search, "nowhere");
  assert.match(text(), /No skills match your search\./);

  reply = (url) => url === "/api/bots/alpha/skills" ? localAnswer([]) : new Response("{}", { status: 404 });
  rpc = async (method) => method === "server.getConfig" ? answer([{ instanceId: "codex", displayName: "Codex", models: [], skills: [] }]) : method === "preview.list" ? { sessions: [] } : method === "projects.listEntries" ? { entries: [], truncated: false } : null;
  await openFresh();
  assert.match(text(), /No skills were reported or found for this Bot\./);
});

test("a disabled or agent-only skill keeps its state instead of a command", async () => {
  rpc = async (method) => method === "server.getConfig"
    ? answer([{ instanceId: "codex", displayName: "Codex", models: [], skills: [providerSkill("off", { displayName: "Off skill", enabled: false }), providerSkill("quiet", { displayName: "Quiet skill", userInvocable: false })] }])
    : method === "preview.list" ? { sessions: [] } : method === "projects.listEntries" ? { entries: [], truncated: false } : null;
  await openSkills();
  const buttons = [...host.querySelectorAll(".skills-section button")];
  assert.deepEqual(buttons.map((button) => button.textContent), ["Disabled", "Agent only"]);
  assert.equal(buttons.every((button) => button.disabled), true);
  assert.equal(buttons.some((button) => button.getAttribute("aria-label")), false, "a row with no command has no command label");
});

test("the view shares one heading ref and announces loading without moving focus", async () => {
  const headingRef = { current: null };
  reply = (url) => url === "/api/bots/alpha/skills" ? localAnswer([localSkill(".agents/skills", "demo")]) : new Response("{}", { status: 404 });
  await render(h(SkillsView, { mode: "bot", bot: bot(), headingRef, onBack() {} }));
  await settle();
  assert.equal(headingRef.current, host.querySelector("h2"), "the caller focuses the heading it owns");
  const status = host.querySelector('[role="status"]');
  assert.ok(status, "loading is announced");
  assert.equal(status.getAttribute("aria-live"), "polite");
  assert.ok(status.className.includes("sr-only"), "the announcement is not shown as a line of text");
});

test("a shared skill has one switch to pause it and a separate action to remove it from this Bot", async () => {
  const skill = { slug: "notes", title: "Team notes", description: "" };
  let disabled = false, enabled = true;
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills/policy") disabled = JSON.parse(String(init.body)).disabled;
    else if (url === "/api/bots/alpha/skills/shared") enabled = JSON.parse(String(init.body)).enabled;
    else if (url !== "/api/bots/alpha/skills") return new Response("{}", { status: 404 });
    return Response.json({ available: true, skills: [], shared: [{ ...skill, enabled, availability: "available", targets: [], usedBy: [] }],
      effective: { skills: enabled ? [{ ...skill, origin: "shared", source: "shared library", harnesses: ["codex"], enforcement: "enforced", disabled }] : [], incomplete: true } });
  };
  await openSkills();
  const switches = () => host.querySelectorAll('li[data-skill-row="shared:notes"] [role="switch"]');
  assert.equal(switches().length, 1);
  assert.equal(sections()[0].rows.length, 1);
  assert.match(text(), /This list may be incomplete/);
  await click(switches()[0]); await settle();
  assert.equal(disabled, true);
  assert.equal(enabled, true);
  assert.equal(switches()[0].getAttribute("aria-checked"), "false");
  await click(switches()[0]); await settle();
  assert.equal(disabled, false);
  await click(host.querySelector('[aria-label="Remove Team notes from this Bot"]')); await settle();
  assert.equal(enabled, false);
  assert.equal(switches().length, 0);
  assert.match(text(), /Team notes/);
});

test("disk origins share one searchable list with the existing controls, and only a managed copy gets a switch", async () => {
  const effective = {
    skills: [
      { slug: "demo", title: "Demo", description: "Owned by this Bot.", origin: "bot", source: ".bot/skills/demo", harnesses: ["claude", "codex"], enforcement: "enforced", disabled: false },
      { slug: "house", title: "House style", description: "", origin: "user", source: "~/.claude/skills/house", harnesses: ["claude"], enforcement: "suggested", disabled: false },
    ],
    shadowed: [], incomplete: false,
  };
  const canonical = [{ slug: "demo", title: "Demo", description: "Owned by this Bot.", targets: [] }];
  const answerWith = (skills) => Response.json({ available: true, skills: [], canonical, incomplete: false, effective: { ...effective, skills } });
  let policyBody = null;
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills") return answerWith(effective.skills);
    if (url === "/api/bots/alpha/skills/policy") {
      policyBody = JSON.parse(String(init.body));
      // The managed copies leave, and the loose copy the harness still reads stays visible.
      return Response.json({
        available: true, skills: [localSkill(".claude/skills", "demo", "Independent copy")], incomplete: false,
        canonical: [{ ...canonical[0], disabled: true, targets: [{ root: ".agents/skills", destination: ".agents/skills/demo", status: "pending" }] }],
        summary: { written: 0, unchanged: 0, deleted: 1, conflicts: 0 },
        effective: {
          ...effective,
          skills: [
            ...effective.skills.map((skill) => skill.slug === "demo" && skill.enforcement === "enforced" ? { ...skill, disabled: true } : skill),
            { slug: "demo", title: "Demo workspace copy", description: "", origin: "bot", source: ".claude/skills", harnesses: ["claude"], enforcement: "suggested", disabled: false },
          ],
        },
      });
    }
    return new Response("{}", { status: 404 });
  };

  await openSkills();
  assert.deepEqual(sectionTitles(), ["This Bot's skills and harness skills"]);
  assert.match(text(), /This Bot's folder/);
  assert.match(text(), /Your harness folders/);
  assert.match(text(), /Managed/);
  assert.match(text(), /Read only/);
  const rows = sections()[0].rows;
  assert.equal(rows.length, 2);
  assert.match(rows[0], /Claude, Codex/);
  const search = host.querySelector('[aria-label="Search skills"]');
  await input(search, "codex");
  assert.equal(sections()[0].rows.length, 1);
  await input(search, "house");
  assert.match(sections()[0].rows[0], /House style/);
  assert.doesNotMatch(text(), /No skills match/);
  await input(search, "nothing matches");
  assert.deepEqual(sections(), []);
  await input(search, "");
  const filter = (label) => [...host.querySelectorAll(".skills-filters button")].find((item) => item.textContent === label);
  await click(filter("Global"));
  assert.equal(sections()[0].rows.length, 1);
  assert.match(sections()[0].rows[0], /House style/);
  await click(filter("All"));

  // The inherited copy has no switch: Threebot can label it, not turn it off for this Bot alone.
  const inherited = host.querySelector('li[data-skill-row="effective:user:house"]');
  assert.equal(inherited?.querySelector('[role="switch"]'), null);
  const owned = host.querySelector('li[data-skill-row="canonical:demo"] [role="switch"]');
  assert.equal(owned?.getAttribute("aria-checked"), "true");
  await click(owned); await settle();
  assert.deepEqual(policyBody, { slug: "demo", disabled: true });
  assert.equal(host.querySelector('li[data-skill-row="canonical:demo"] [role="switch"]')?.getAttribute("aria-checked"), "false");
  assert.doesNotMatch(text(), /Retry sync/);
  // The surviving copy is its own row, not hidden behind the turned-off one.
  assert.equal(sections()[0].rows.length, 3);
  assert.match(host.querySelector('li[data-skill-row="loose:.claude\/skills/demo"]')?.textContent ?? "", /Independent copy/);
  assert.match(text(), /1 managed copy removed\./);
});

const selectState = async (control: HTMLSelectElement, value: string) => {
  await act(async () => {
    control.value = value;
    control.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
};

test("an inherited Claude or Codex skill gets Inherit / Enable / Disable only where the gateway verified it, and other rows say why not", async () => {
  const control = (name, extra = {}) => ({ name, state: "inherit", environmentOff: false, off: false, editable: true, copies: 1, ...extra });
  const effective = (reviewState = "inherit") => ({
    skills: [
      { slug: "demo", title: "Demo", description: "", origin: "bot", source: ".bot/skills/demo", harnesses: ["claude", "codex"], enforcement: "enforced", disabled: false, t3: control("demo", { editable: false, readOnly: "managed" }) },
      { slug: "review", title: "review", description: "Reviews.", origin: "user", source: "~/.claude/skills/review", harnesses: ["claude"], enforcement: "suggested", disabled: false, t3: control("review", { state: reviewState, off: reviewState === "disable", copies: 2 }) },
      { slug: "notes", title: "notes", description: "", origin: "user", source: "~/.codex/skills/notes", harnesses: ["codex"], enforcement: "suggested", disabled: false, t3: control("notes", { environmentOff: true, off: true }) },
      { slug: "everywhere", title: "everywhere", description: "", origin: "user", source: "~/.agents/skills/everywhere", harnesses: ["codex", "pi", "antigravity"], enforcement: "suggested", disabled: false, t3: control("everywhere", { partial: { reaches: ["codex"], untouched: ["pi", "antigravity"] } }) },
      { slug: "pionly", title: "pionly", description: "", origin: "user", source: "~/.pi/agent/skills/pionly", harnesses: ["pi"], enforcement: "suggested", disabled: false, t3: control("pionly", { editable: false, readOnly: "other-harness" }) },
      { slug: "plugged", title: "plugged", description: "", origin: "plugin", source: "~/.claude/plugins/x/skills", harnesses: ["claude"], enforcement: "suggested", disabled: false, t3: control("plugged", { editable: false, readOnly: "plugin" }) },
    ],
    shadowed: [], incomplete: false, inherited: { available: true },
  });
  const canonical = [{ slug: "demo", title: "Demo", description: "", targets: [] }];
  let sent = null;
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills") return Response.json({ available: true, skills: [], canonical, incomplete: false, effective: effective() });
    if (url === "/api/bots/alpha/skills/inherited") {
      sent = JSON.parse(String(init.body));
      return Response.json({ available: true, skills: [], canonical, incomplete: false, effective: effective("disable"), inheritedChanged: sent });
    }
    return new Response("{}", { status: 404 });
  };

  await openSkills();
  assert.match(text(), /Enable lifts a T3-wide block for this Bot\./);
  assert.match(text(), /Provider settings still apply\./);
  const group = (slug) => host.querySelector(`li[data-skill-row="effective:user:${slug}"] select`);
  const review = group("review");
  assert.equal(review?.getAttribute("aria-label"), "Setting for review in this Bot");
  assert.deepEqual([...review.options].map(item => [item.textContent, item.selected]), [["Inherit", true], ["Enable", false], ["Disable", false]]);
  assert.doesNotMatch(review.closest("li").textContent, /Read only/);
  assert.doesNotMatch(text(), /Switches control only this Bot/);
  assert.match(host.querySelector('li[data-skill-row="effective:user:review"]')?.textContent ?? "", /Covers all 2 copies named review/);
  // A T3-wide disable shows through Inherit, and Enable is how this Bot turns it back on.
  assert.match(host.querySelector('li[data-skill-row="effective:user:notes"]')?.textContent ?? "", /Off in T3 Code for every project/);
  // The folder Codex shares with Pi and Antigravity: a control, and the row says exactly who it reaches.
  assert.ok(group("everywhere"));
  assert.match(host.querySelector('li[data-skill-row="effective:user:everywhere"]')?.textContent ?? "", /Switches Codex only\. Pi and Antigravity still load it: T3 can't switch it for them\./);
  assert.doesNotMatch(host.querySelector('li[data-skill-row="effective:user:review"]')?.textContent ?? "", /still load it/);
  // Read only rows: no control, and a reason.
  assert.equal(group("pionly"), null);
  assert.match(host.querySelector('li[data-skill-row="effective:user:pionly"]')?.textContent ?? "", /Only Pi or Antigravity load a copy of pionly/);
  assert.equal(host.querySelector('li[data-skill-row="effective:plugin:plugged"] select'), null);
  assert.match(text(), /Claude plugin skills can't be switched for one Bot/);
  // The managed copy keeps its own switch and gets no second control.
  assert.equal(host.querySelector('li[data-skill-row="canonical:demo"] select'), null);
  assert.ok(host.querySelector('li[data-skill-row="canonical:demo"] [role="switch"]'));

  await selectState(review, "disable"); await settle();
  assert.deepEqual(sent, { name: "review", state: "disable" });
  assert.equal(group("review").value, "disable");
  assert.match(host.querySelector('li[data-skill-row="effective:user:review"]')?.textContent ?? "", /Off for new Claude and Codex sessions/);
  assert.match(text(), /Saved for review\. The next session T3 starts for this Bot uses it\./);
});

test("switching Bots during an inherited change releases the controls and ignores the earlier response", async () => {
  const headingRef = { current: null };
  const view = (slug: string) => h(SkillsView, { mode: "bot", bot: bot(slug), headingRef, onBack() {} });
  const answerFor = (slug: string) => Response.json({
    available: true, skills: [], canonical: [], incomplete: false,
    effective: { skills: [{
      slug, title: slug, description: "", origin: "user", source: "~/.codex/skills/" + slug, harnesses: ["codex"], enforcement: "suggested", disabled: false,
      t3: { name: slug, state: "inherit", environmentOff: false, off: false, editable: true, copies: 1 },
    }], shadowed: [], incomplete: false, inherited: { available: true } },
  });
  let resolveSave: (response: Response) => void;
  const save = new Promise<Response>(resolve => { resolveSave = resolve; });
  reply = url => url === "/api/bots/alpha/skills/inherited" ? save : answerFor(url.split("/")[3]);
  const disable = () => host.querySelector("li[data-skill-row] select");
  await render(view("alpha")); await settle();
  await selectState(disable(), "disable");
  assert.equal(disable()?.disabled, true);
  await render(view("beta")); await settle();
  assert.equal(disable()?.disabled, false);
  await act(async () => { resolveSave!(answerFor("alpha")); await save; });
  await settle();
  assert.ok(host.querySelector('li[data-skill-row="effective:user:beta"]'));
  assert.equal(disable()?.disabled, false);
  assert.doesNotMatch(text(), /Saved for alpha/);
});

test("a stale project setting on a now read-only name offers Inherit alone, on the managed row too", async () => {
  const stale = { state: "disable", environmentOff: false, off: true, editable: false, copies: 2, clearable: true };
  const effective = (cleared = false) => ({
    skills: [
      { slug: "demo", title: "Demo", description: "", origin: "bot", source: ".bot/skills/demo", harnesses: ["claude", "codex", "pi", "antigravity"], enforcement: "enforced", disabled: false,
        t3: cleared ? { name: "demo", state: "inherit", environmentOff: true, off: true, editable: false, readOnly: "managed", copies: 2 } : { name: "demo", readOnly: "managed", ...stale } },
      { slug: "demo", title: "demo", description: "", origin: "user", source: "~/.agents/skills/demo", harnesses: ["codex", "pi", "antigravity"], enforcement: "suggested", disabled: false,
        t3: cleared ? { name: "demo", state: "inherit", environmentOff: false, off: false, editable: false, readOnly: "managed-copy", copies: 2 } : { name: "demo", readOnly: "managed-copy", ...stale } },
    ],
    shadowed: [], incomplete: false, inherited: { available: true },
  });
  const canonical = [{ slug: "demo", title: "Demo", description: "", targets: [] }];
  let sent = null;
  reply = (url, init) => {
    if (url === "/api/bots/alpha/skills") return Response.json({ available: true, skills: [], canonical, incomplete: false, effective: effective() });
    if (url === "/api/bots/alpha/skills/inherited") {
      sent = JSON.parse(String(init.body));
      return Response.json({ available: true, skills: [], canonical, incomplete: false, effective: effective(true), inheritedChanged: sent });
    }
    return new Response("{}", { status: 404 });
  };

  await openFresh();
  const managed = host.querySelector('li[data-skill-row="canonical:demo"]');
  assert.ok(managed?.querySelector('[role="switch"]'), "the Managed switch stays");
  assert.match(managed?.textContent ?? "", /This Bot's T3 project still has a setting for demo\. Choose Inherit to clear it\./);
  assert.equal(managed.querySelector("select"), null, "can't set another override");
  const reset = managed.querySelector('button[aria-label^="Inherit"]');
  assert.equal(reset?.textContent, "Inherit");
  assert.equal(reset.disabled, false);
  assert.match(host.querySelector('li[data-skill-row="effective:user:demo"]')?.textContent ?? "", /Threebot also manages a copy named demo/);

  await click(reset); await settle();
  assert.deepEqual(sent, { name: "demo", state: "inherit" });
  assert.equal(host.querySelector('li[data-skill-row="canonical:demo"] button[aria-label^="Inherit"]'), null, "nothing left to clear");
  assert.match(host.querySelector('li[data-skill-row="canonical:demo"]')?.textContent ?? "", /Off in T3 Code for every project/, "a managed file can still be suppressed by T3");
  assert.equal(host.querySelector('li[data-skill-row] select'), null);
});

test("older T3 Code or a project shared with another Bot leaves inherited skills read only, with the reason", async () => {
  const cases: [string, RegExp][] = [["t3-unsupported", /Update T3 Code to 0\.1\.14 or newer/], ["shared-project", /Another Bot uses this T3 project/], ["adopted", /existing project's folder/]];
  for (const [reason, note] of cases) {
    reply = (url) => url === "/api/bots/alpha/skills"
      ? Response.json({ available: true, skills: [], canonical: [], incomplete: false, effective: {
        skills: [{ slug: "review", title: "review", description: "", origin: "user", source: "~/.claude/skills/review", harnesses: ["claude"], enforcement: "suggested", disabled: false }],
        shadowed: [], incomplete: false, inherited: { available: false, reason } } })
      : new Response("{}", { status: 404 });
    await openFresh();
    assert.match(text(), note);
    assert.equal(host.querySelector('li[data-skill-row] select'), null);
  }
});
