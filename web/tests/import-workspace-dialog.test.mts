import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The import dialog, driven end to end: a Hermes preview that ran into the import limit, then the result
// screen Bot by Bot (what came over, what was skipped and why, what failed). Only the gateway is replaced.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://import.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLInputElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "IntersectionObserver", "MutationObserver", "Response", "FormData"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] ?? (globalThis as Record<string, unknown>)[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** What the gateway answers: the preview, then the import result. */
let preview: unknown = null;
let result: unknown = null;
let importStatus = 200;
/** Optional custom handler for POST /api/import/workspace (e.g. deferred in-flight tab-switch race tests). */
let importAnswer: ((body: Record<string, unknown>) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown }) | null = null;
/** The dialog's "Load this Bot's content" asks for one Bot; a test can answer that call by hand. */
let previewAnswer: ((body: Record<string, unknown>) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown }) | null = null;
/** What the MCP tab finds in the other agents, for the tab that has to keep its fields out of a label. */
let mcpServers: unknown[] | null = null;
/** What the MCP import answers it saved; by default the names it was given. */
let mcpImportSaved: string[] | null = null;
/** What the Sessions tab can list, and the Bots importing them creates. */
let agentSessions: unknown[] | null = null;
let sessionImportBots: Array<{ id: string; threadId: string; slug: string }> = [];
const calls: Array<{ path: string; body: Record<string, unknown> | null }> = [];
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
  calls.push({ path, body });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  if (path.startsWith("/api/t3/features")) return json({ features: { agentMcpServers: "supported", agentSessions: "supported" } });
  if (path === "/api/import/workspace/preview") {
    if (previewAnswer) { const answer = await previewAnswer(body ?? {}); return json(answer.body, answer.status); }
    return json({ preview });
  }
  if (path === "/api/import/workspace") {
    if (importAnswer) { const answer = await importAnswer(body ?? {}); return json(answer.body, answer.status); }
    return importStatus === 200 ? json(result) : json({ error: "Couldn't import." }, importStatus);
  }
  if (path === "/api/import/agent-mcp-servers") {
    if (init?.method === "POST") return json({ supported: true, saved: mcpImportSaved ?? (mcpServers ?? []).map((server) => (server as { name: string }).name) });
    return json({ supported: true, servers: mcpServers ?? [] });
  }
  if (path === "/api/import/agent-sessions") {
    if (init?.method === "POST") return json({ supported: true, bots: sessionImportBots });
    return json({ supported: true, sessions: agentSessions ?? [] });
  }
  return json({}, 404);
};

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "import-workspace-dialog-test",
    resolveId: (id) => id.endsWith("virtual:import-workspace") ? "\0import-workspace" : undefined,
    load: (id) => id === "\0import-workspace" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ImportWorkspaceDialog } from ${JSON.stringify(join(src, "components/ImportWorkspaceDialog.tsx"))};
      export { resetT3Features } from ${JSON.stringify(join(src, "lib/t3Extensions.ts"))};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:import-workspace", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "import-workspace-test-"));
const file = join(directory, "import-workspace.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, ImportWorkspaceDialog, resetT3Features } = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const dialogText = () => document.body.textContent ?? "";
const button = (label: string) => {
  const found = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label);
  assert.ok(found, `a "${label}" button`);
  return found as HTMLButtonElement;
};
const click = async (element: Element) => act(async () => { (element as HTMLElement).click(); await flush(); });
const summary = (label: string | RegExp) => {
  const found = [...document.querySelectorAll("summary")].find((candidate) => typeof label === "string" ? candidate.textContent?.trim() === label : label.test(candidate.textContent ?? ""));
  assert.ok(found, `a "${label}" summary`);
  return found as HTMLElement;
};
const heading = (level: string) => [...document.querySelectorAll(level)].map((element) => element.textContent?.trim());
/** A memory row as the gateway sends it: a bounded fragment, never the file. */
const memoryRow = (name: string, preview = "Notes.", over: Record<string, unknown> = {}) => ({
  key: `m_${name}`, name, preview, truncated: false, bytes: preview.length, ...over,
});
/** A skill row: what the dialog shows, never its `SKILL.md`. */
const skillRow = (name: string, over: Record<string, unknown> = {}) => ({
  key: `s_${name}`, name, description: "", supportFileCount: 0, ...over,
});
const bot = (over: Record<string, unknown>) => ({
  key: "profiles/sena", name: "sena", instructions: "", memory: [], skills: [], color: null,
  skipped: [], skippedMemory: 0, skippedSkills: 0, ...over,
});
const imported = (over: Record<string, unknown>) => ({
  key: "profiles/sena", slug: "sena", name: "sena", instructions: true, memory: 2, skills: 5,
  skippedMemory: 0, skippedSkills: 0, skipped: [], ...over,
});

let root: ReturnType<typeof createRoot> | null = null;
let closed = 0;
/** The argument onClose last received: whether a Bot or session came over during the dialog's run. */
let closedImported: boolean | undefined;
let openedBots: string[] = [];
let openedSettings: string[] = [];
const mount = async (tab: "hermes" | "openclaw" | "mcp" | "sessions" = "hermes", extraProps: Record<string, unknown> = {}) => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root!.render(h(ImportWorkspaceDialog, {
      initialTab: tab,
      onClose: (importedBots?: boolean) => { closed += 1; closedImported = importedBots; },
      onOpenBot: (slug: string) => { openedBots.push(slug); },
      onOpenSettings: (pane: string) => { openedSettings.push(pane); },
      ...extraProps,
    }));
    await flush();
  });
};
/** Start the dialog over with the same preview, as a second import from the picker would. */
const remount = async (tab: "hermes" | "openclaw" | "mcp" | "sessions" = "hermes") => {
  const previous = root;
  root = null;
  await act(async () => previous!.unmount());
  document.body.innerHTML = "";
  calls.length = 0;
  await mount(tab);
};
/** Preview, pick, import: the three clicks a person makes. */
/** The footer button, whose label counts the Bots picked. */
const importButton = () => {
  const found = [...document.querySelectorAll("button")].find((candidate) => /^Import(ing)?\b/.test(candidate.textContent?.trim() ?? ""));
  assert.ok(found, "the Import button");
  return found as HTMLButtonElement;
};
const importAll = async () => {
  await mount();
  if (importButton().disabled) {
    const selectAll = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === "Select all");
    if (selectAll) await click(selectAll);
  }
  await click(importButton());
};

beforeEach(async () => {
  if (root) { const previous = root; root = null; await act(async () => previous.unmount()); }
  document.body.innerHTML = "";
  calls.length = 0;
  closed = 0;
  closedImported = undefined;
  openedBots = [];
  openedSettings = [];
  importStatus = 200;
  importAnswer = null;
  preview = null;
  result = null;
  previewAnswer = null;
  mcpServers = null;
  mcpImportSaved = null;
  agentSessions = null;
  sessionImportBots = [];
  resetT3Features();
});

test("preview: a preview out of budget says so, and each Bot shows what it would bring and what was skipped", async () => {
  preview = {
    source: "hermes", root: "/home/me/.hermes",
    bots: [
      bot({ key: "profiles/alpha", name: "alpha", skipped: [{ path: "profiles/alpha/memories/notes.md", reason: "limit" }], skippedMemory: 1 }),
      bot({ name: "sena", instructions: "You are Sena.", memory: [memoryRow("MEMORY.md")], skills: [skillRow("weather", { description: "Forecast." })] }),
    ],
    skipped: [
      { path: "profiles/alpha/memories/notes.md", reason: "limit" },
      { path: "profiles/alpha/auth.json", reason: "secret" },
    ],
  };
  await mount();
  const text = dialogText();
  assert.match(text, /This preview reached the import limit\. When you import, the limit applies only to the Bots you select\./, "the limit is explained before the picker, not charged to whoever is first");
  assert.match(text, /No content available in this preview/, "an emptied Bot says it has nothing to show");
  assert.match(text, /1 item skipped in this preview/);
  assert.match(text, /Instructions · 1 memory file · 1 skill/, "a Bot with content shows what it brings");
  assert.equal(summary("View 2 skipped items").parentElement?.textContent?.includes("profiles/alpha/auth.json · may hold secrets, never read (use the Vault)"), true, "every skipped file is listed with its reason");
  assert.equal(summary("View 2 skipped items").parentElement?.textContent?.includes("profiles/alpha/memories/notes.md · over the import limit"), true);
});

test("result: a clean import says so, moves focus to it and sends the picked keys", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({})], notImported: [], failed: [], skipped: [] };
  await importAll();
  assert.deepEqual(calls.find((call) => call.path === "/api/import/workspace")?.body, { source: "hermes", keys: ["profiles/sena"] });
  assert.deepEqual(heading("h3"), ["Import complete"]);
  assert.match(dialogText(), /Instructions imported · 2 memory files imported · 5 skills imported/);
  const title = [...document.querySelectorAll("h3")][0];
  assert.equal(document.activeElement === title, true, "focus follows the result instead of falling back into the page");
  assert.equal(document.querySelectorAll("details").length, 0, "nothing was skipped, so there is nothing to expand");
  assert.equal(document.querySelector('[role="status"]')?.textContent, "1 Bot imported");
});

test("result: what was skipped is counted by kind and listed with the reason behind each file", async () => {
  const skipped = [
    { path: "profiles/sena/skills/heavy/SKILL.md", reason: "too-large" },
    { path: "profiles/sena/skills/late/SKILL.md", reason: "limit" },
    { path: "profiles/sena/skills/other/SKILL.md", reason: "limit" },
    { path: "profiles/sena/memories/huge.md", reason: "too-large" },
    { path: "profiles/sena/memories/credentials.md", reason: "secret" },
    { path: "profiles/sena/memory/photo.png", reason: "unsupported" },
  ];
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({ skills: 48, skipped, skippedSkills: 3, skippedMemory: 1 })], notImported: [], failed: [], skipped };
  await importAll();
  assert.deepEqual(heading("h3"), ["Import completed with skipped items"]);
  assert.match(dialogText(), /Instructions imported · 2 memory files imported · 48 skills imported · 3 skills skipped · 1 memory file skipped · 2 other files skipped/,
    "skipped skills aren't charged to memory, and a secret or an image isn't charged to either");
  const section = summary("View 6 skipped items for sena").parentElement;
  assert.equal(section?.textContent?.includes("profiles/sena/skills/heavy/SKILL.md · too large"), true);
  assert.equal(section?.textContent?.includes("profiles/sena/memories/credentials.md · may hold secrets, never read (use the Vault)"), true);
  assert.equal(document.querySelectorAll('[role="status"]').length, 1);
});

test("result: no Bot imported keeps the reason, and the skips no Bot section shows are not listed twice", async () => {
  const senaSkip = { path: "profiles/sena/SOUL.md", reason: "limit" };
  const otherSkip = { path: "profiles/alpha/skills/one/SKILL.md", reason: "too-large" };
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [], notImported: [{ key: "profiles/sena", name: "sena", reason: "limit", skipped: [senaSkip] }], failed: [], skipped: [senaSkip, otherSkip] };
  await importAll();
  assert.deepEqual(heading("h3"), ["No Bots imported"]);
  const text = dialogText();
  assert.match(text, /Bot not created/);
  assert.match(text, /All available content was skipped because the import limit was reached\./);
  assert.equal(summary("View 1 skipped item for sena").parentElement?.textContent?.includes("profiles/sena/SOUL.md · over the import limit"), true);
  const others = summary("Other skipped items (1)").parentElement;
  assert.equal(others?.textContent?.includes("profiles/alpha/skills/one/SKILL.md"), true, "the item already shown under its Bot is left out");
  assert.equal(others?.textContent?.includes("profiles/sena/SOUL.md"), false);
  assert.equal(document.querySelector('[role="status"]')?.textContent, "No Bots imported · 1 Bot not created");
});

test("result: a Bot that failed is announced as an alert, and one that stayed half written says so", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." }), bot({ key: "profiles/coder", name: "coder", instructions: "You write code." })], skipped: [] };
  result = {
    imported: [imported({})],
    notImported: [],
    failed: [{ key: "profiles/coder", name: "coder", slug: "coder", error: "Couldn't save all files for this Bot." }],
    skipped: [],
  };
  await importAll();
  assert.deepEqual(heading("h3"), ["Import finished with errors"]);
  const alerts = [...document.querySelectorAll('section[role="alert"]')];
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].textContent ?? "", /coder/);
  assert.match(alerts[0].textContent ?? "", /Couldn't save all files for this Bot\./);
  assert.match(alerts[0].textContent ?? "", /The Bot was created as coder, but some of its files are missing\./);
  assert.equal(document.querySelectorAll('[role="status"]').length, 0, "the alert announces it; the count isn't read out a second time");
  assert.match(dialogText(), /2 Bots imported|1 Bot imported · 1 Bot failed/);
});

test("preview: a Bot with skill files says how many come along, and says nothing when none do", async () => {
  preview = {
    source: "hermes", root: "/home/me/.hermes",
    bots: [
      bot({ name: "sena", instructions: "You are Sena.", skills: [skillRow("deploy", { supportFileCount: 4, files: [{ path: "scripts/run.sh" }] })], skillFiles: 4 }),
      bot({ key: "profiles/plain", name: "plain", instructions: "You are Plain.", skills: [skillRow("weather")] }),
    ],
    skipped: [],
  };
  await mount();
  const text = dialogText();
  assert.match(text, /Instructions · No memory files · 1 skill · 4 skill files/, "the support files a skill brings are counted");
  const plainRow = [...document.querySelectorAll("label")].find((label) => label.textContent?.includes("plain"))?.closest("section");
  assert.equal(plainRow?.textContent?.includes("Instructions · No memory files · 1 skill"), true, "a Bot without skill files keeps the row it had");
  assert.equal([...plainRow?.querySelectorAll("p") ?? []].some((row) => row.textContent?.includes("skill file")), false);
  assert.doesNotMatch(text, /0 skill files/);
  assert.equal(document.querySelectorAll("details").length, 0, "nothing was skipped");
});

test("result: skill files imported and skipped are told apart from skills and other files", async () => {
  const skipped = [
    { path: "profiles/sena/skills/a/SKILL.md", reason: "too-large" },
    { path: "profiles/sena/skills/b/SKILL.md", reason: "limit" },
    { path: "profiles/sena/skills/deploy/scripts/huge.sh", reason: "limit" },
    { path: "profiles/sena/skills/deploy/scripts/photo.png", reason: "unsupported" },
  ];
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({ skillFiles: 12, skippedSkillFiles: 1, skipped, skippedSkills: 2 })], notImported: [], failed: [], skipped };
  await importAll();
  assert.match(dialogText(), /Instructions imported · 2 memory files imported · 5 skills imported · 12 skill files imported · 2 skills skipped · 1 skill file skipped · 1 other file skipped/,
    "an unsupported file is not charged to skill files, and no count is invented for a Bot without them");
  assert.equal(summary("View 4 skipped items for sena").parentElement?.textContent?.includes("profiles/sena/skills/deploy/scripts/huge.sh · over the import limit"), true);
});

test("result: a Bot with no skill files keeps the summary it had", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({})], notImported: [], failed: [], skipped: [] };
  await importAll();
  const section = [...document.querySelectorAll("section")].find((candidate) => candidate.textContent?.includes("Instructions imported"));
  assert.equal(section?.textContent?.includes("Instructions imported · 2 memory files imported · 5 skills imported"), true);
  assert.equal(section?.textContent?.includes("skill file"), false, "no skill file line is invented for a Bot without them");
});

test("result: Close closes the dialog", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({})], notImported: [], failed: [], skipped: [] };
  await importAll();
  await click(button("Close"));
  assert.equal(closed, 1);
  assert.equal(closedImported, true, "a Bot came over: the caller can refresh and close its own form");
});

test("close: cancelling or an import that created no Bot reports that none came over", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  await mount();
  const dismiss = document.querySelector<HTMLButtonElement>('.import-workspace-modal button[aria-label="Close"]');
  assert.ok(dismiss, "the dialog's Close control");
  await click(dismiss);
  assert.equal(closed, 1);
  assert.equal(closedImported, false, "cancelling brings no Bot over");

  result = { imported: [], notImported: [{ key: "profiles/sena", name: "sena", reason: "limit", skipped: [] }], failed: [], skipped: [] };
  await remount();
  await click(importButton());
  await click(button("Close"));
  assert.equal(closed, 2);
  assert.equal(closedImported, false, "nothing was created, so there is no Bot to refresh for");
});

test("close: a Bot that came over still counts after switching tabs or a partial failure", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({})], notImported: [], failed: [], skipped: [] };
  await importAll();
  // Switching tabs clears the result screen, not the fact that a Bot came over.
  const mcpTab = [...document.querySelectorAll<HTMLButtonElement>('.import-workspace-modal [role="tab"]')].find((tab) => tab.dataset.tab === "mcp");
  assert.ok(mcpTab, "the MCP tab");
  await click(mcpTab);
  const dismiss = document.querySelector<HTMLButtonElement>('.import-workspace-modal button[aria-label="Close"]');
  assert.ok(dismiss, "the dialog's Close control");
  await click(dismiss);
  assert.equal(closedImported, true, "switching tabs does not forget the Bot that was imported");

  result = {
    imported: [imported({})],
    notImported: [],
    failed: [{ key: "profiles/coder", name: "coder", slug: "coder", error: "Couldn't save all files for this Bot." }],
    skipped: [],
  };
  await remount();
  await click(importButton());
  await click(button("Close"));
  assert.equal(closedImported, true, "a partial failure that still created a Bot counts");
});

test("close: MCP-only imports and empty session imports bring no Bot, while an adopted session does", async () => {
  resetT3Features({ agentMcpServers: "supported", agentSessions: "supported" });
  mcpServers = [{
    key: "claude:postgres", agent: "claude", originalName: "postgres", name: "postgres", transport: "stdio",
    command: "npx", args: ["-y", "pg-mcp"], valuesToEnter: ["PGPASSWORD"], envReferences: [], warnings: [],
  }];
  await mount("mcp");
  const serverRow = [...document.querySelectorAll("label")].find((element) => element.textContent?.includes("postgres"));
  assert.ok(serverRow, "the MCP server row");
  await clickCheckbox(serverRow.querySelector('input[type="checkbox"]') as HTMLInputElement);
  await typeInto(document.querySelector('input[type="password"]') as HTMLInputElement, "hunter2");
  await click(button("Import servers"));
  assert.match(dialogText(), /Imported postgres\./);
  await click(button("Close"));
  assert.equal(closedImported, false, "importing MCP servers creates no Bot");

  agentSessions = [{ id: "claude:abc", agent: "claude", title: "Fix the build", workspaceRoot: "/home/me/app", messageCount: 12, updatedAt: "2026-01-01T00:00:00Z" }];
  sessionImportBots = [];
  await remount("sessions");
  const sessionRow = () => [...document.querySelectorAll("label")].find((element) => element.textContent?.includes("Fix the build"));
  assert.ok(sessionRow(), "the session row");
  await clickCheckbox(sessionRow()!.querySelector('input[type="checkbox"]') as HTMLInputElement);
  await click(button("Adopt as Bots"));
  assert.match(dialogText(), /Adopted 0 sessions as Bots\./);
  await click(button("Close"));
  assert.equal(closedImported, false, "a session import that created no Bot does not count");

  sessionImportBots = [{ id: "claude:abc", threadId: "thread-1", slug: "fix-the-build" }];
  await remount("sessions");
  assert.ok(sessionRow(), "the session row");
  await clickCheckbox(sessionRow()!.querySelector('input[type="checkbox"]') as HTMLInputElement);
  await click(button("Adopt as Bots"));
  assert.match(dialogText(), /Adopted 1 session as a Bot\./);
  await click(button("Close"));
  assert.equal(closedImported, true, "an adopted session becomes a Bot, so it counts");
});

test("truncated skips: an empty per-Bot list never prints 'Only the first 0' or '0+'", async () => {
  const retained = [
    { path: "profiles/alpha/memory/photo-1.png", reason: "unsupported" },
    { path: "profiles/alpha/memory/photo-2.png", reason: "unsupported" },
  ];
  preview = {
    source: "hermes", root: "/home/me/.hermes",
    bots: [
      bot({ key: "profiles/alpha", name: "alpha", instructions: "Alpha.", skipped: retained, skippedTruncated: true }),
      bot({ key: "profiles/sena", name: "sena", skipped: [], skippedTruncated: true, skippedSkills: 3 }),
    ],
    skipped: retained,
    skippedTruncated: true,
  };
  await mount();
  const previewText = dialogText();
  assert.match(previewText, /2\+ items skipped in this preview/);
  assert.match(previewText, /More items were skipped than can be listed\./);
  assert.doesNotMatch(previewText, /0\+/);

  result = {
    imported: [
      imported({ key: "profiles/alpha", slug: "alpha", name: "alpha", skipped: retained, skippedTruncated: true }),
      imported({ key: "profiles/beta", slug: "beta", name: "beta", skipped: [], skippedSkills: 2, skippedTruncated: true }),
    ],
    notImported: [{ key: "profiles/sena", name: "sena", reason: "limit", skipped: [], skippedTruncated: true }],
    failed: [],
    skipped: retained,
    skippedTruncated: true,
  };
  await click(button("Select all"));
  await click(importButton());
  const doneText = dialogText();
  assert.match(doneText, /Only the first 2 are listed\./);
  assert.match(doneText, /More items were skipped than can be listed\./);
  assert.doesNotMatch(doneText, /Only the first 0/);
});

// ---------- PR C: choosing what each Bot brings ----------

/** The section a heading belongs to (Skills, Memory), found by its text. */
const sectionFor = (heading: string) => {
  const found = [...document.querySelectorAll("h4")].find((element) => element.textContent?.includes(heading));
  assert.ok(found, `the ${heading} section`);
  return found.closest("section") as HTMLElement;
};
const sectionButton = (heading: string, label: string) => {
  const found = [...sectionFor(heading).querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
  assert.ok(found, `a "${label}" button in ${heading}`);
  return found as HTMLButtonElement;
};
const rowOf = (text: string) => {
  const found = [...document.querySelectorAll("li")].find((element) => element.textContent?.includes(text));
  assert.ok(found, `the row for ${text}`);
  return found as HTMLElement;
};
const rowCheckbox = (text: string) => {
  const found = rowOf(text).querySelector('input[type="checkbox"]');
  assert.ok(found, `the checkbox of ${text}`);
  return found as HTMLInputElement;
};
const clickCheckbox = async (input: HTMLInputElement) => act(async () => { input.click(); await flush(); });
/** The whole card of one Bot, found by the label that names it. */
const botSection = (name: string) => {
  const found = [...document.querySelectorAll("label")].find((element) => element.textContent?.trim() === name);
  assert.ok(found, `the ${name} card`);
  return found.closest("section") as HTMLElement;
};
const typeInto = async (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await flush();
});
const importBody = () => calls.find((call) => call.path === "/api/import/workspace")?.body;

test("content: a Bot unfolds into skills with descriptions and file counts, and search filters without changing the choice", async () => {
  const skills = Array.from({ length: 12 }, (_, n) => skillRow(`skill-${String(n).padStart(2, "0")}`, {
    description: n === 0 ? "" : `Does thing ${n}.`,
    supportFileCount: n === 1 ? 5 : 0,
  }));
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions: "You are Sena.", skills })], skipped: [] };
  result = { imported: [imported({ skills: 11 })], notImported: [], failed: [], skipped: [] };
  await mount();
  await click(button("Choose content"));
  const text = dialogText();
  assert.match(text, /skill-01/, "every skill is listed");
  assert.match(text, /\+5 files/, "a skill says how many files come beside it");
  assert.match(text, /No description available/, "a skill with no description says so");
  assert.match(text, /Does thing 1\./, "the description of the skill is shown");
  assert.equal(document.querySelectorAll('input[role="searchbox"]').length, 1, "ten skills or more get a search box");
  assert.match(text, /Applies to all items, including filtered items\./, "the section action is explained next to search");

  // Uncheck one skill, then filter it away: the choice survives the filter.
  await clickCheckbox(rowCheckbox("skill-00"));
  const search = document.querySelector('input[role="searchbox"]') as HTMLInputElement;
  await typeInto(search, "skill-11");
  assert.equal(dialogText().includes("skill-00"), false, "the filtered-out skill is not rendered");
  await click(importButton());
  assert.deepEqual(importBody(), {
    source: "hermes", keys: ["profiles/sena"],
    selections: [{ botKey: "profiles/sena", skills: { mode: "all", exclude: ["s_skill-00"] } }],
  }, "the search never changes what is imported");
});

test("content: Clear all, Select all and Restore all content send exactly what was chosen", async () => {
  const skills = [skillRow("alpha", { description: "A." }), skillRow("beta", { description: "B." }), skillRow("gamma", { description: "C." })];
  const memory = [memoryRow("MEMORY.md"), memoryRow("USER.md")];
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions: "You are Sena.", skills, memory })], skipped: [] };
  result = { imported: [imported({ skills: 0, memory: 0, instructions: true })], notImported: [], failed: [], skipped: [] };
  await mount();
  await click(button("Choose content"));

  await click(sectionButton("Skills", "Clear all"));
  assert.match(sectionFor("Skills").textContent ?? "", /0 of 3 skills selected/);
  assert.match(sectionFor("Memory").textContent ?? "", /2 of 2 memory files selected/, "the other section is untouched");
  assert.match(dialogText(), /Custom selection/);
  await click(sectionButton("Skills", "Select all"));
  assert.match(sectionFor("Skills").textContent ?? "", /3 of 3 skills selected/, "selecting all is the default again");
  assert.equal(dialogText().includes("Restore all content"), false, "nothing is customized, so there is nothing to restore");

  // Uncheck one of each kind, then restore: the Bot is back to all content, and nothing is sent for it.
  await clickCheckbox(rowCheckbox("beta"));
  await clickCheckbox(rowCheckbox("USER.md"));
  assert.equal(dialogText().includes("Restore all content"), true, "a customized Bot offers to go back to everything");
  await click(button("Restore all content"));
  assert.equal(dialogText().includes("Restore all content"), false, "there is nothing left to restore");
  assert.match(sectionFor("Skills").textContent ?? "", /3 of 3 skills selected/);
  await click(importButton());
  assert.deepEqual(importBody(), { source: "hermes", keys: ["profiles/sena"] }, "all content is the default: no choice travels");

  // Clearing a section sends `only` with nothing in it, which keeps nothing.
  await remount();
  await click(button("Choose content"));
  await click(sectionButton("Skills", "Clear all"));
  await click(importButton());
  assert.deepEqual(importBody()?.selections, [{ botKey: "profiles/sena", skills: { mode: "only", include: [] } }]);
});

test("content: memory previews open one at a time, show text literally and say when they were cut", async () => {
  const memory = [
    memoryRow("MEMORY.md", "<b>not bold</b> & <script>alert(1)</script>\nsecond line", { truncated: true, bytes: 6400 }),
    memoryRow("USER.md", "Prefers metric units.", { bytes: 21 }),
  ];
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions: "You are Sena.", memory })], skipped: [] };
  await mount();
  await click(button("Choose content"));
  const previewButton = (name: string) => {
    const found = [...rowOf(name).querySelectorAll("button")].find((element) => /Preview|Hide preview/.test(element.textContent?.trim() ?? ""));
    assert.ok(found, `the preview button of ${name}`);
    return found as HTMLButtonElement;
  };
  await click(previewButton("MEMORY.md"));
  assert.equal(rowOf("MEMORY.md").textContent?.includes("<b>not bold</b> & <script>alert(1)</script>"), true, "the fragment is text, not markup");
  assert.equal(document.querySelector("script") === null, true, "no markup is executed");
  assert.equal(rowOf("MEMORY.md").querySelector("b") === null, true, "no tag from the file is rendered");
  assert.match(dialogText(), /Preview truncated \(.* of 6\.3 KB\)\. The full file will be imported from disk\./);
  assert.equal(previewButton("MEMORY.md").getAttribute("aria-expanded"), "true");

  // One at a time: opening the second row closes the first.
  await click(previewButton("USER.md"));
  assert.equal(dialogText().includes("<b>not bold</b>"), false, "the first preview is closed");
  assert.match(dialogText(), /Prefers metric units\./);
  assert.equal(previewButton("USER.md").getAttribute("aria-expanded"), "true");
  assert.equal(previewButton("MEMORY.md").getAttribute("aria-expanded"), "false");
});

test("incomplete: Load this Bot's content reads one Bot alone, keeps the other choices, and retries after an error", async () => {
  const root = "/home/me/.hermes";
  const partial = { source: "hermes", root, bots: [
    bot({ key: "profiles/alpha", name: "alpha", instructions: "Alpha.", incomplete: { skills: true }, skills: [skillRow("alpha-one")] }),
    bot({ key: "profiles/sena", name: "sena", instructions: "You are Sena.", memory: [memoryRow("MEMORY.md")], skills: [skillRow("sena-one"), skillRow("sena-two")] }),
  ], skipped: [] };
  preview = partial;
  let attempts = 0;
  previewAnswer = (body) => {
    if (!body.keys) return { status: 200, body: { preview: partial } };
    attempts += 1;
    if (attempts === 1) return { status: 500, body: { error: "Couldn't read that folder." } };
    return { status: 200, body: { preview: { source: "hermes", root, bots: [
      bot({ key: "profiles/alpha", name: "alpha", instructions: "Alpha.", skills: [skillRow("alpha-one"), skillRow("alpha-two", { supportFileCount: 3 })] }),
    ], skipped: [] } } };
  };
  result = { imported: [imported({ key: "profiles/alpha", name: "alpha", instructions: true, memory: 0, skills: 2 }), imported({ key: "profiles/sena", slug: "sena", name: "sena", skills: 1 })], notImported: [], failed: [], skipped: [] };
  await mount();

  // A choice made on the complete Bot stays while the incomplete one is read.
  await click(button("Choose content"));
  await click(sectionButton("Skills", "Clear all"));
  assert.match(sectionFor("Skills").textContent ?? "", /0 of 2 skills selected/);
  assert.match(dialogText(), /Custom selection/);

  // The incomplete Bot is offered as a load, and the warning says what it means.
  assert.match(dialogText(), /This preview is incomplete\. Importing all content may include items not shown here\./);
  const load = [...document.querySelectorAll("button")].find((element) => element.textContent?.includes("Load this Bot's content"));
  assert.ok(load, "the incomplete Bot offers to load its content");
  await click(load);
  const alert = document.querySelector('[role="alert"]');
  assert.ok(alert, "a failed load is announced");
  assert.match(alert.textContent ?? "", /Couldn't read that folder\./);
  await click([...alert.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Try again") as HTMLButtonElement);
  assert.match(sectionFor("Skills").textContent ?? "", /2 of 2 skills selected/, "the Bot's row now shows all of its skills");
  assert.equal(dialogText().includes("This preview is incomplete"), false, "read alone, its preview is complete");

  // Select alpha too (sena was auto-selected when its skills were customized) and import both.
  await clickCheckbox(botSection("alpha").querySelector('input[id$="-bot"]') as HTMLInputElement);
  await click(importButton());
  const sent = importBody();
  assert.deepEqual(sent?.keys, ["profiles/sena", "profiles/alpha"]);
  assert.deepEqual(sent?.selections, [{ botKey: "profiles/sena", skills: { mode: "only", include: [] } }]);
});

test("nothing selected: instructions keep a Bot, a Bot without them holds Import until it's unchecked", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [
    bot({ key: "profiles/voice", name: "voice", instructions: "You are Voice.", memory: [memoryRow("MEMORY.md")], skills: [skillRow("weather")] }),
    bot({ key: "profiles/bare", name: "bare", memory: [memoryRow("Bare.md")], skills: [skillRow("plain")] }),
  ], skipped: [] };
  result = {
    imported: [imported({ key: "profiles/voice", slug: "voice", name: "voice", memory: 0, skills: 0, instructions: true, excludedSkills: 1, excludedMemory: 1 })],
    notImported: [{ key: "profiles/bare", name: "bare", reason: "nothing-selected", skipped: [] }],
    failed: [], skipped: [],
  };
  await mount();
  await click(button("Choose content"));
  await click(sectionButton("Skills", "Clear all"));
  await click(sectionButton("Memory", "Clear all"));
  assert.match(dialogText(), /Instructions only/, "a Bot with a soul and nothing else is still a Bot");
  assert.equal(importButton().disabled, false);

  // The second Bot has no instructions: uncheck everything and Import waits.
  const bareSection = botSection("bare");
  await click([...bareSection.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Choose content") as HTMLButtonElement);
  for (const candidate of [...bareSection.querySelectorAll("button")].filter((element) => element.textContent?.trim() === "Clear all")) await click(candidate);
  assert.match(dialogText(), /Nothing selected to import for this Bot\./);
  assert.equal(importButton().disabled, true, "an empty Bot can't be imported");
  // Unchecking that Bot is the other way out.
  const bots = [...document.querySelectorAll('input[type="checkbox"]')].filter((element) => element.id.endsWith("-bot"));
  await clickCheckbox(bots[1] as HTMLInputElement);
  assert.equal(importButton().disabled, false);
  await click(importButton());
  const sent = importBody();
  assert.deepEqual(sent?.keys, ["profiles/voice"]);
  // The result tells the two apart: a choice is not a skipped item.
  assert.deepEqual(heading("h3"), ["Import complete"], "leaving content out never reads as a skip");
  const text = dialogText();
  assert.match(text, /2 items not selected/);
  assert.match(text, /Nothing was selected to import\./);
});

test("a11y: no control inside a label, aria-expanded and aria-controls, one live region and focus kept on bulk actions", async () => {
  const skills = Array.from({ length: 3 }, (_, n) => skillRow(`skill-${n}`, { description: `Thing ${n}.` }));
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions: "You are Sena.", memory: [memoryRow("MEMORY.md")], skills })], skipped: [] };
  await mount();
  assert.equal(document.querySelectorAll("label button").length, 0, "no button sits inside a label");
  const nameLabels = [...document.querySelectorAll("label")].filter((element) => element.textContent?.trim() === "sena");
  assert.equal(nameLabels.length, 1);
  assert.equal(Boolean(nameLabels[0].querySelector("input, button")), false, "the Bot's checkbox and its unfold button are siblings of the label");

  const expand = button("Choose content");
  assert.equal(expand.getAttribute("aria-expanded"), "false");
  const panelId = expand.getAttribute("aria-controls") ?? "";
  assert.ok(panelId);
  assert.equal(Boolean(document.getElementById(panelId)), false, "nothing is unfolded yet");
  await click(expand);
  assert.equal(button("Choose content").getAttribute("aria-expanded"), "true");
  assert.ok(document.getElementById(panelId), "the button controls the panel it opened");

  // A section action keeps focus where it was and announces once, in a single status region.
  const clear = sectionButton("Skills", "Clear all");
  clear.focus();
  await click(clear);
  assert.equal(document.activeElement, sectionButton("Skills", "Select all"), "focus stays on the action, whose label changed");
  const statuses = [...document.querySelectorAll('[role="status"]')];
  assert.equal(statuses.length, 1, "one live region, never one per checkbox");
  assert.match(statuses[0].textContent ?? "", /Custom selection for sena\./);
  for (const label of document.querySelectorAll("label")) assert.equal(label.querySelectorAll("input, button").length <= 1, true, "a row label holds at most its own checkbox");

  // Rows keep their own labels: checking one doesn't announce anything.
  await clickCheckbox(rowCheckbox("skill-1"));
  assert.match(document.querySelector('[role="status"]')?.textContent ?? "", /Custom selection for sena\./, "no second announcement");
});

test("a Bot emptied by the shared preview limit stays importable directly in All content mode", async () => {
  preview = {
    source: "hermes",
    root: "/home/me/.hermes",
    bots: [
      bot({ key: "profiles/first", name: "first", instructions: "First.", skills: [skillRow("alpha")] }),
      bot({ key: "profiles/second", name: "second", instructions: "", memory: [], skills: [], incomplete: { bot: true }, skipped: [{ path: "profiles/second/SOUL.md", reason: "limit" }] }),
    ],
    skipped: [{ path: "profiles/second/SOUL.md", reason: "limit" }],
  };
  await mount();
  const botCheckboxes = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  await clickCheckbox(botCheckboxes[1]); // pick only the limit-emptied "second"
  assert.doesNotMatch(document.body.textContent ?? "", /Nothing selected to import for this Bot\./);
  const submit = button("Import 1 Bot");
  assert.equal(submit.disabled, false, "a limit-emptied Bot in All content mode can still be imported directly");
});

// ---------- Layout, tabs, search and the MCP tab: the shell a person moves around in ----------

test("layout: the action and the count wait in a footer that never scrolls with the body", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [
    bot({ name: "sena", instructions: "You are Sena." }),
    bot({ key: "profiles/bare", name: "bare", memory: [memoryRow("Bare.md")], skills: [skillRow("plain")] }),
  ], skipped: [] };
  await mount();
  const footer = document.querySelector(".import-workspace-footer");
  assert.ok(footer, "the tab's action has a footer of its own");
  assert.equal(footer.closest(".import-workspace-body") === null, true, "the footer is outside the scrolling body");
  const body = document.querySelector(".import-workspace-body");
  assert.ok(body, "the body is the one region that scrolls");
  assert.equal(footer.contains(importButton()), true, "Import stays put while the Bots scroll");
  assert.equal(body.contains(importButton()), false);
  assert.match(footer.textContent ?? "", /Select Bots to import/, "multi-profile previews start unchecked with a clear footer prompt");
  assert.equal(importButton().disabled, true);
  assert.equal(document.querySelector(".import-workspace-modal") !== null, true, "the panel clips, so List and footer can't scroll together");

  // Select all moves the footer count up, and unchecking a Bot counts back down.
  await click(button("Select all"));
  assert.match(document.querySelector(".import-workspace-footer")?.textContent ?? "", /2 Bots selected/, "the footer counts what is going to be imported");
  await clickCheckbox(document.querySelector('input[id$="-bot"]') as HTMLInputElement);
  assert.match(document.querySelector(".import-workspace-footer")?.textContent ?? "", /1 Bot selected/);

  // A picked Bot with nothing left to import holds Import, and the footer says which one does it.
  const bare = botSection("bare");
  await click([...bare.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Choose content") as HTMLButtonElement);
  for (const candidate of [...bare.querySelectorAll("button")].filter((element) => element.textContent?.trim() === "Clear all")) await click(candidate);
  assert.match(document.querySelector(".import-workspace-footer")?.textContent ?? "", /1 selected Bot has nothing to import/);
  assert.equal(importButton().disabled, true, "the reason sits beside the button it holds");
});

test("tabs: one tablist, and the arrows, Home and End move the selection with the focus", async () => {
  resetT3Features({ agentMcpServers: "supported", agentSessions: "supported" });
  await mount();
  const strip = document.querySelector('[role="tablist"]');
  assert.ok(strip, "the tabs are a tablist");
  assert.equal(strip.getAttribute("aria-label"), "Import sources", "the strip says what it switches");
  const tab = (id: string) => strip.querySelector(`[data-tab="${id}"]`) as HTMLButtonElement;
  const ids = () => [...strip.querySelectorAll('[role="tab"]')].map((element) => element.getAttribute("data-tab"));
  const selected = () => [...strip.querySelectorAll('[role="tab"]')].filter((element) => element.getAttribute("aria-selected") === "true").map((element) => element.getAttribute("data-tab"));
  assert.deepEqual(ids(), ["mcp", "sessions", "openclaw", "hermes"]);
  assert.deepEqual(selected(), ["hermes"], "the tab the dialog was opened on is the selected one");
  assert.equal(tab("hermes").getAttribute("tabindex"), "0", "the strip is one tab stop");
  assert.equal(tab("mcp").getAttribute("tabindex"), "-1");
  const press = async (key: string) => act(async () => {
    document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
    await flush();
  });

  tab("hermes").focus();
  await press("ArrowRight");
  assert.deepEqual(selected(), ["mcp"], "the arrows wrap around the ends of the strip");
  assert.equal(document.activeElement, tab("mcp"), "the focus follows the selection");
  await press("End");
  assert.deepEqual(selected(), ["hermes"]);
  await press("Home");
  assert.deepEqual(selected(), ["mcp"]);
  await press("ArrowLeft");
  assert.deepEqual(selected(), ["hermes"], "the left arrow wraps from the first tab to the last one");
  await press("ArrowLeft");
  assert.deepEqual(selected(), ["openclaw"]);
  const panel = document.querySelector('[role="tabpanel"]');
  assert.ok(panel, "the whole content is one tabpanel");
  assert.equal(panel.getAttribute("aria-labelledby"), tab("openclaw").id);
  assert.equal(tab("openclaw").getAttribute("aria-controls"), panel.id, "each tab points at the panel it fills");
});

test("search: the X empties the filter, gives the focus back and leaves with its text", async () => {
  const skills = Array.from({ length: 10 }, (_, n) => skillRow(`skill-${n}`, { description: `Thing ${n}.` }));
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions: "You are Sena.", skills })], skipped: [] };
  await mount();
  await click(button("Choose content"));
  const box = () => document.querySelector('input[role="searchbox"]') as HTMLInputElement;
  const clearButton = () => [...document.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === "Clear search");
  assert.equal(clearButton(), undefined, "an empty field offers nothing to clear");
  await typeInto(box(), "skill-3");
  assert.equal(box().value, "skill-3");
  assert.equal(dialogText().includes("skill-0"), false, "the filter hides the rest");
  const clear = clearButton();
  assert.ok(clear, "a search with text can be cleared without reaching for the keyboard");
  await click(clear);
  assert.equal(box().value, "", "the search is empty again");
  assert.equal(dialogText().includes("skill-0"), true, "every skill is listed again");
  assert.equal(document.activeElement, box(), "the focus goes back to the field it just cleared");
  assert.equal(clearButton(), undefined, "the button leaves with the text");
});

test("instructions: Show more reveals the note that the file itself comes from disk", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions: "You are Sena.", instructionsTruncated: true })], skipped: [] };
  await mount();
  await click(button("Choose content"));
  assert.equal(dialogText().includes("cut to fit the preview"), false, "the note waits until the whole text on screen is shown");
  await click(button("Show more"));
  assert.match(dialogText(), /These instructions are cut to fit the preview\. The full file is imported from disk\./);
  assert.equal(button("Show less").getAttribute("aria-expanded"), "true");
  await click(button("Show less"));
  assert.equal(dialogText().includes("cut to fit the preview"), false);
});

test("instructions: a long preview breaks on a word boundary, says the file comes from disk, and expands to the whole text", async () => {
  const words = Array.from({ length: 90 }, (_, n) => `word${n}`);
  const instructions = words.join(" ");
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions })], skipped: [] };
  await mount();
  await click(button("Choose content"));
  const previewText = () => [...sectionFor("Instructions").querySelectorAll("p")].find((element) => element.className.includes("whitespace-pre-wrap"))?.textContent ?? "";
  const shown = previewText();
  assert.equal(shown.endsWith("…"), true, "the shortened text marks where it was cut");
  const head = shown.slice(0, -1);
  assert.equal(head.length <= 400, true, "at most 400 code points are shown while collapsed");
  assert.equal(head.length > 300, true, "the cut keeps a useful amount of text");
  assert.equal(head.endsWith(" "), false, "no trailing space sits before the ellipsis");
  assert.deepEqual(head.split(" "), words.slice(0, head.split(" ").length), "every word before the ellipsis is whole");
  assert.equal(dialogText().includes(instructions), false, "the whole text waits for Show more");
  assert.match(dialogText(), /Preview snippet — the full file is imported from disk\./);
  await click(button("Show more"));
  assert.equal(previewText(), instructions, "Show more reveals the whole text");
  assert.equal(dialogText().includes("Preview snippet — the full file is imported from disk."), false, "the muted hint leaves once the whole text is on screen");
  assert.equal(button("Show less").getAttribute("aria-expanded"), "true");
});

test("instructions: 400 emoji still fit without a cut, counted by code point", async () => {
  const instructions = "😀".repeat(400);
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions })], skipped: [] };
  await mount();
  await click(button("Choose content"));
  assert.equal(dialogText().includes(instructions), true, "all 400 code points are shown");
  assert.equal([...document.querySelectorAll("button")].some((element) => element.textContent?.trim() === "Show more"), false, "nothing was cut, so there is nothing to expand");
  assert.equal(dialogText().includes("Preview snippet — the full file is imported from disk."), false);
});

test("mcp: the value a server asks for is outside the row's label, and its action waits in the footer", async () => {
  resetT3Features({ agentMcpServers: "supported", agentSessions: "supported" });
  mcpServers = [{
    key: "claude:postgres", agent: "claude", originalName: "postgres", name: "postgres", transport: "stdio",
    command: "npx", args: ["-y", "pg-mcp"], valuesToEnter: ["PGPASSWORD"], envReferences: [], warnings: [],
  }];
  await mount("mcp");
  assert.match(dialogText(), /postgres/);
  const row = [...document.querySelectorAll("label")].find((element) => element.textContent?.includes("postgres"));
  assert.ok(row, "the server's row is a label, so the whole row picks it");
  assert.equal(document.querySelector('input[type="password"]') === null, true, "nothing is asked before the server is picked");
  await clickCheckbox(row.querySelector('input[type="checkbox"]') as HTMLInputElement);
  const secret = document.querySelector('input[type="password"]') as HTMLInputElement;
  assert.ok(secret, "a picked server asks for the value it needs");
  assert.equal(secret.closest("label") === null, true, "the field sits outside the label whose click picks the server");
  for (const label of document.querySelectorAll("label")) assert.equal(label.querySelectorAll("input, button").length <= 1, true, "a row label holds only its own checkbox");
  const footer = document.querySelector(".import-workspace-footer");
  assert.equal(footer?.contains(button("Import servers")), true, "the action is in the footer, not at the end of the list");
  assert.equal(button("Import servers").disabled, true, "it waits for the value the server needs");
  await typeInto(secret, "hunter2");
  assert.equal(button("Import servers").disabled, false);
});

test("bots toolbar: multi-profile previews start unchecked with Select all, and search picks without losing choices", async () => {
  const bots = Array.from({ length: 7 }, (_, n) => bot({
    key: `profiles/bot-${n}`,
    name: n === 6 ? "sena" : `bot-${n}`,
    instructions: `Bot ${n}.`,
  }));
  preview = { source: "hermes", root: "/home/me/.hermes", bots, skipped: [] };
  result = { imported: [imported({ key: "profiles/bot-6", name: "sena", instructions: true })], notImported: [], failed: [], skipped: [] };
  await mount();
  assert.match(dialogText(), /0 of 7 Bots selected/);
  assert.equal(importButton().disabled, true);
  assert.equal(document.querySelectorAll('input[role="searchbox"]').length, 1, "six Bots or more get a search box");
  assert.match(dialogText(), /Applies to all items, including filtered items\./);

  // Each Bot checkbox keeps a real 44x44 native hit target directly on the box (never 1x1 sr-only).
  const firstCheck = document.querySelector('input[id$="-bot"]') as HTMLInputElement;
  assert.equal(firstCheck.className.includes("sr-only"), false, "the native checkbox must stay clickable on touch");
  assert.equal(firstCheck.className.includes("size-11"), true, "the checkbox provides a 44px hit target");

  // Select all ticks every Bot in one tap, Clear all resets them, then searching for sena lets you pick only sena.
  await click(button("Select all"));
  assert.match(dialogText(), /7 of 7 Bots selected/);
  await click(button("Clear all"));
  assert.match(dialogText(), /0 of 7 Bots selected/);
  assert.equal(importButton().disabled, true);

  const box = document.querySelector('input[role="searchbox"]') as HTMLInputElement;
  await typeInto(box, "nope");
  assert.match(dialogText(), /No Bots match your search\./);
  await click(document.querySelector('button[aria-label="Clear search"]') as HTMLButtonElement);
  assert.equal(document.activeElement === box, true, "clearing the Bots search returns focus to the input");

  await typeInto(box, "sena");
  assert.equal(dialogText().includes("bot-0"), false);
  const senaCheck = botSection("sena").querySelector('input[id$="-bot"]') as HTMLInputElement;
  await clickCheckbox(senaCheck);
  assert.match(dialogText(), /1 of 7 Bots selected/);
  await click(importButton());
  assert.deepEqual(importBody(), { source: "hermes", keys: ["profiles/bot-6"] });
});

test("solo incomplete Bot: picking one incomplete Bot reloads it automatically and clears stale skips", async () => {
  const root = "/home/me/.hermes";
  const shared = {
    source: "hermes" as const,
    root,
    bots: [
      bot({ key: "profiles/other", name: "other", instructions: "Other.", skills: [skillRow("a")] }),
      bot({
        key: "profiles/sena",
        name: "sena",
        instructions: "You are Sena.",
        skills: [skillRow("alpha")],
        incomplete: { skills: true },
        skipped: [{ path: "profiles/sena/skills/beta/SKILL.md", reason: "limit" }],
      }),
    ],
    skipped: [
      { path: "profiles/other/skills/x/SKILL.md", reason: "limit" as const },
      { path: "profiles/sena/skills/beta/SKILL.md", reason: "limit" as const },
    ],
    skippedTruncated: true,
  };
  preview = shared;
  previewAnswer = (body) => {
    if (!body.keys) return { status: 200, body: { preview: shared } };
    return {
      status: 200,
      body: {
        preview: {
          source: "hermes",
          root,
          bots: [bot({
            key: "profiles/sena",
            name: "sena",
            instructions: "You are Sena.",
            skills: [skillRow("alpha"), skillRow("beta")],
            skipped: [],
          })],
          skipped: [],
        },
      },
    };
  };
  await mount();
  assert.match(dialogText(), /This preview is incomplete/);
  assert.match(dialogText(), /View 2 skipped items/);

  // Multi-profile preview starts unchecked: picking sena alone auto-reloads sena and clears the stale warnings and skips.
  const senaCheck = botSection("sena").querySelector('input[id$="-bot"]') as HTMLInputElement;
  await clickCheckbox(senaCheck);
  const reloadedCalls = calls.filter((call) => call.path === "/api/import/workspace/preview" && Array.isArray(call.body?.keys));
  assert.equal(reloadedCalls.length, 1, "picking one incomplete Bot re-reads it once with the full budget");
  assert.deepEqual(reloadedCalls[0]?.body?.keys, ["profiles/sena"]);
  assert.equal(dialogText().includes("This preview is incomplete"), false, "the stale incomplete warning clears");
  assert.equal(dialogText().includes("View 2 skipped items"), false, "the stale shared skip list clears");
  assert.match(botSection("sena").textContent ?? "", /2 skills/);
});

test("single incomplete Bot in the initial preview does not trigger a duplicate auto-reload", async () => {
  preview = {
    source: "hermes",
    root: "/home/me/.hermes",
    bots: [bot({ key: "profiles/sena", name: "sena", instructions: "You are Sena.", incomplete: { skills: true }, skills: [skillRow("alpha")] })],
    skipped: [{ path: "profiles/sena/skills/beta/SKILL.md", reason: "limit" }],
  };
  await mount();
  assert.equal(dialogText().includes("Load this Bot's content"), false, "a single-Bot preview already used the full budget");
  await click(button("Choose content"));
  const previewCalls = calls.filter((call) => call.path === "/api/import/workspace/preview");
  assert.equal(previewCalls.length, 1, "unfolding a single-Bot incomplete preview does not re-fetch");
});

test("409 recovery: clicking Look on the same folder refreshes the preview and clears the error", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions: "You are Sena." })], skipped: [] };
  importStatus = 409;
  await mount();
  await click(importButton());
  assert.match(dialogText(), /Couldn't import\./);
  const before = calls.filter((call) => call.path === "/api/import/workspace/preview").length;
  await click(button("Look"));
  const after = calls.filter((call) => call.path === "/api/import/workspace/preview").length;
  assert.equal(after, before + 1, "Look re-reads the same folder after a stale-preview 409");
  assert.equal(dialogText().includes("Couldn't import."), false, "the stale failure clears on refresh");
});

test("reloading an incomplete Bot expands grouped Hermes memory keys for rows already unchecked", async () => {
  const root = "/home/me/.hermes";
  const shared = {
    source: "hermes" as const,
    root,
    bots: [
      bot({ key: "profiles/other", name: "other", instructions: "Other." }),
      bot({
        key: "profiles/sena",
        name: "sena",
        instructions: "You are Sena.",
        incomplete: { memory: true },
        memory: [memoryRow("MEMORY.md", "Same notes.", { key: "m_copy1" })],
      }),
    ],
    skipped: [],
  };
  preview = shared;
  let callsForBot = 0;
  previewAnswer = (body) => {
    if (!body.keys) return { status: 200, body: { preview: shared } };
    callsForBot += 1;
    if (callsForBot === 1) return { status: 500, body: { error: "Temporary error." } };
    return {
      status: 200,
      body: {
        preview: {
          source: "hermes",
          root,
          bots: [bot({
            key: "profiles/sena",
            name: "sena",
            instructions: "You are Sena.",
            memory: [memoryRow("MEMORY.md", "Same notes.", { key: "m_copy1", keys: ["m_copy1", "m_copy2"] })],
          })],
          skipped: [],
        },
      },
    };
  };
  result = { imported: [imported({ memory: 0, skills: 0 })], notImported: [], failed: [], skipped: [] };
  await mount();
  const senaCard = botSection("sena");
  await click([...senaCard.querySelectorAll("button")].find((el) => el.textContent?.includes("Load this Bot's content")) as HTMLButtonElement);
  // Panel is open with initial partial MEMORY.md (key: m_copy1); uncheck it, then retry the reload.
  await clickCheckbox(rowCheckbox("MEMORY.md"));
  await click([...senaCard.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Try again") as HTMLButtonElement);
  assert.equal(rowCheckbox("MEMORY.md").checked, false, "the grouped row stays unchecked after reload");
  await click(importButton());
  assert.deepEqual(importBody()?.selections, [
    { botKey: "profiles/sena", memory: { mode: "all", exclude: ["m_copy1", "m_copy2"] } },
  ], "both backing keys of the grouped Hermes copy are excluded");
});

// ---------- Step 4 (#330): guided flow, post-import checklist and actions ----------

test("guided flow: scope note explains what stays untouched, tabs have 44px touch targets, and customizing selects the Bot", async () => {
  preview = {
    source: "hermes",
    root: "/home/me/.hermes",
    bots: [
      bot({ key: "profiles/alpha", name: "alpha", instructions: "Alpha.", skills: [skillRow("a"), skillRow("b")] }),
      bot({ key: "profiles/sena", name: "sena", instructions: "Sena.", skills: [skillRow("x"), skillRow("y")] }),
    ],
    skipped: [],
  };
  await mount();
  assert.match(dialogText(), /Models, Apps\/MCP, Vault secrets and routines stay untouched/);
  for (const tabButton of document.querySelectorAll('[role="tab"]')) {
    assert.equal(tabButton.className.includes("min-h-11"), true, "every import source tab meets the 44px touch target");
  }
  const senaCard = botSection("sena");
  const senaCheck = senaCard.querySelector('input[id$="-bot"]') as HTMLInputElement;
  assert.equal(senaCheck.checked, false, "multi-profile preview starts unchecked");
  await click([...senaCard.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Choose content") as HTMLButtonElement);
  await clickCheckbox(rowCheckbox("x"));
  assert.equal(senaCheck.checked, true, "tailoring content inside an unchecked Bot selects that Bot automatically");
  assert.match(dialogText(), /1 of 2 Bots selected/);
});

test("post-import checklist: Open Bot and Settings actions fire, and What's next hides when no Bot was imported", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({ slug: "sena-2", name: "sena" })], notImported: [], failed: [], skipped: [] };
  await importAll();

  const openBotBtn = document.querySelector('button[aria-label="Open sena"]') as HTMLButtonElement | null;
  assert.ok(openBotBtn, "each imported Bot offers an Open Bot action");
  await click(openBotBtn);
  assert.deepEqual(openedBots, ["sena-2"]);

  assert.match(dialogText(), /What's next/);
  assert.match(dialogText(), /Open each Bot's Details to choose its model/);
  await click(button("Open Apps"));
  await click(button("Open Vault"));
  assert.deepEqual(openedSettings, ["apps", "vault"]);

  const guide = document.querySelector('a[href="https://threebot.dev/docs/migrate-from-hermes/"]') as HTMLAnchorElement | null;
  assert.ok(guide, "Hermes imports link to the migration guide");
  assert.equal(guide.getAttribute("target"), "_blank");
  assert.equal(guide.getAttribute("rel"), "noopener noreferrer");

  // OpenClaw imports show What's next without the Hermes-specific migration guide link.
  await remount();
  await act(async () => {
    root!.unmount();
    document.body.innerHTML = "";
  });
  preview = { source: "openclaw", root: "/home/me/.openclaw/workspace", bots: [bot({ key: ".", name: "openclaw", instructions: "Hi." })], skipped: [] };
  result = { imported: [imported({ key: ".", slug: "openclaw", name: "openclaw" })], notImported: [], failed: [], skipped: [] };
  await mount("openclaw");
  await click(importButton());
  assert.match(dialogText(), /What's next/);
  assert.equal(document.querySelector('a[href="https://threebot.dev/docs/migrate-from-hermes/"]') === null, true, "OpenClaw does not show the Hermes guide");

  // Empty import result never presents What's next as if the migration succeeded.
  await remount();
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [], notImported: [{ key: "profiles/sena", name: "sena", reason: "limit", skipped: [] }], failed: [], skipped: [] };
  await click(importButton());
  assert.equal(dialogText().includes("What's next"), false, "empty imports prioritize the reason instead of next steps");
});

test("races: switching tabs mid-import never overwrites the new tab, and a failed Open Bot shows an inline alert", async () => {
  let resolveImport!: (value: { status: number; body: unknown }) => void;
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  importAnswer = () => new Promise((resolve) => { resolveImport = resolve; });
  await mount("hermes");
  await act(async () => { importButton().click(); await flush(); });
  // Switch from Hermes to OpenClaw while Hermes import is still in flight.
  await click(document.querySelector('[role="tab"][data-tab="openclaw"]') as HTMLButtonElement);
  await act(async () => {
    resolveImport({ status: 200, body: { imported: [imported({})], notImported: [], failed: [], skipped: [] } });
    await flush();
  });
  assert.equal(document.querySelector('[role="tab"][data-tab="openclaw"]')?.getAttribute("aria-selected"), "true");
  assert.equal(dialogText().includes("Import complete"), false, "a stale Hermes import never overwrites the OpenClaw tab");

  // When onOpenBot returns false, the result screen stays open with an inline alert.
  await act(async () => { root!.unmount(); document.body.innerHTML = ""; });
  importAnswer = null;
  result = { imported: [imported({ slug: "sena", name: "sena" })], notImported: [], failed: [], skipped: [] };
  await mount("hermes", { onOpenBot: async () => false });
  await click(importButton());
  await click(document.querySelector('button[aria-label="Open sena"]') as HTMLButtonElement);
  assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /Couldn't open that Bot yet/);
});

test("races: an older failed loadBot never leaves a stale error after a newer load succeeds", async () => {
  const rootPath = "/home/me/.hermes";
  const shared = {
    source: "hermes" as const,
    root: rootPath,
    bots: [
      bot({ key: "profiles/other", name: "other", instructions: "Other." }),
      bot({ key: "profiles/sena", name: "sena", instructions: "You are Sena.", incomplete: { skills: true }, skills: [skillRow("a")] }),
    ],
    skipped: [],
  };
  let resolveFirst!: (value: { status: number; body: unknown }) => void;
  let resolveSecond!: (value: { status: number; body: unknown }) => void;
  let reloads = 0;
  preview = shared;
  previewAnswer = (body) => {
    if (!body.keys) return { status: 200, body: { preview: shared } };
    reloads += 1;
    return new Promise((resolve) => {
      if (reloads === 1) resolveFirst = resolve;
      else resolveSecond = resolve;
    });
  };
  await mount();
  // First: checking sena triggers auto-reload #1. Second: clicking Load this Bot's content triggers reload #2.
  await clickCheckbox(botSection("sena").querySelector('input[id$="-bot"]') as HTMLInputElement);
  const loadBtn = [...botSection("sena").querySelectorAll("button")].find((el) => el.textContent?.includes("Load this Bot's content")) as HTMLButtonElement;
  await click(loadBtn);
  await act(async () => {
    resolveSecond({ status: 200, body: { preview: { source: "hermes", root: rootPath, bots: [bot({ key: "profiles/sena", name: "sena", instructions: "You are Sena.", skills: [skillRow("a"), skillRow("b")] })], skipped: [] } } });
    await flush();
    resolveFirst({ status: 500, body: { error: "Stale failure." } });
    await flush();
  });
  assert.equal(dialogText().includes("Stale failure."), false, "a superseded load failure never overwrites a newer success");
  assert.match(botSection("sena").textContent ?? "", /2 skills/);
});
