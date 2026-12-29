import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import { fileURLToPath } from "node:url";

// Real React DOM and the real Instructions tab; only HTTP is mocked.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://instructions-tab.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLTextAreaElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "instructions-tab-test-entry", resolveId: (id) => id.endsWith("virtual:instructions-tab-tests") ? "\0instructions-tab-tests" : undefined,
    load: (id) => id === "\0instructions-tab-tests" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { InstructionsTab } from ${JSON.stringify(`${src}components/Instructions.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:instructions-tab-tests", write: false },
});
const testDir = await mkdtemp(join(tmpdir(), "bot-instructions-tab-"));
const testEntry = join(testDir, "components.mjs");
await writeFile(testEntry, entryChunk(bundle).code);
const { createElement: h, act, createRoot, InstructionsTab, useApp } = await import(pathToFileURL(testEntry).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(testDir, { recursive: true }); });

const bot = { slug: "alpha", name: "Alpha", label: "Code reviewer" } as any;
const revision = (text: string) => `r${text.length}:${text.slice(-8)}`;
const baseText = "## What this Bot is for\n- Review code changes.\n";
let root, host, disk, puts;
beforeEach(() => {
  disk = {
    text: baseText, total: 19000, budgeted: false, projectDocWarning: undefined as { file: string; bytes: number; limitBytes: number } | undefined,
    // What a current gateway adds (#433); an older one sends neither.
    draft: undefined as { baseBytes: number; perTextBytes: number; maxTextBytes: number | null; memoryTrim?: { limitBytes: number; snapshotBytes: number; steps: [number, number][] }; files?: { baseBytes: number; memoryTrim?: { limitBytes: number; snapshotBytes: number; steps: [number, number][] } }[] } | undefined,
    clipped: undefined as string[] | undefined,
  };
  puts = [];
  useApp.setState({ bots: { alpha: bot } });
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    if (init.method === "PUT") {
      const body = JSON.parse(String(init.body));
      puts.push(body);
      if (body.expectedRevision !== revision(disk.text)) {
        return new Response(JSON.stringify({ ok: false, code: "conflict", message: "The instructions changed since you opened them.", revision: revision(disk.text), text: disk.text }), { status: 409 });
      }
      disk.text = body.text;
      return new Response(JSON.stringify({ ok: true, revision: revision(body.text), bytes: body.text.length, totalBytes: disk.total - 40 + body.text.length }), { status: 200 });
    }
    assert.match(String(url), /^\/api\/instructions\?slug=alpha$/u);
    return new Response(JSON.stringify({
      path: "AGENTS.md", text: disk.text, revision: revision(disk.text), bytes: disk.text.length,
      totalBytes: disk.total, totalFile: "AGENTS.md", maxChars: 12000, warnAt: 22000, maxTotalBytes: disk.projectDocWarning || disk.budgeted ? null : 32000, managed: true,
      projectDocWarning: disk.projectDocWarning,
      ...(disk.draft ? { draft: disk.draft, cutAt: 24_576 } : {}),
      ...(disk.clipped ? { clipped: disk.clipped, cutAt: 24_576 } : {}),
    }), { status: 200 });
  }) as typeof fetch;
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const button = (label: string, scope: Element = host) => [...scope.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label || candidate.textContent?.includes(label));
const dialog = () => document.querySelector('[role="dialog"]') as HTMLElement | null;
async function click(target: Element | undefined) { assert.ok(target); await act(async () => { target.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); }); await settle(); }
async function type(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

test("the Instructions tab shows the owner's part and saves an edit", async () => {
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  assert.match(host.textContent ?? "", /Review code changes/u);
  await click(button("Edit"));
  const modal = dialog();
  assert.ok(modal);
  const editor = modal.querySelector("textarea") as HTMLTextAreaElement;
  assert.equal(editor.value, baseText);
  await type(editor, `${editor.value}- Reproduce the bug first.\n`);
  await click(button("Save", modal));
  assert.deepEqual(puts.at(-1), { slug: "alpha", text: `${baseText}- Reproduce the bug first.\n`, expectedRevision: revision(baseText) });
  assert.equal(dialog(), null);
  assert.equal(host.querySelector("textarea"), null);
  assert.match(host.textContent ?? "", /Reproduce the bug first/u);
});

test("the text can't change while it is saving", async () => {
  const served = globalThis.fetch;
  let finish = () => {};
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT") await new Promise<void>((resolve) => { finish = resolve; });
    return served(url, init);
  }) as typeof fetch;
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  await click(button("Edit"));
  const editor = dialog()!.querySelector("textarea") as HTMLTextAreaElement;
  await type(editor, "- First\n");
  assert.equal(editor.readOnly, false);
  await click(button("Save", dialog()!));
  // A successful save closes the editor, so anything typed meanwhile would vanish.
  assert.equal(editor.readOnly, true);
  finish();
  await settle();
  assert.equal(dialog(), null);
  assert.equal(disk.text, "- First\n");
});

test("a Codex truncation warning doesn't prevent saving the owner's rules", async () => {
  disk.total = 34_000;
  disk.projectDocWarning = { file: "AGENTS.override.md", bytes: disk.total, limitBytes: 32_768 };
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  const warning = host.querySelector('[role="alert"]')?.textContent ?? "";
  assert.match(warning, /Codex may not read all your rules/u);
  assert.match(warning, /AGENTS\.override\.md/u);
  await click(button("Edit"));
  const modal = dialog();
  assert.ok(modal);
  const edited = `${baseText}- Never publish without asking.\n`;
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, edited);
  await click(button("Save", modal));
  assert.equal(disk.text, edited);
  assert.doesNotMatch(host.textContent ?? "", /The next session will read it/u);
});

test("an edit the Bot made meanwhile is never overwritten without asking", async () => {
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  await click(button("Edit"));
  const modal = dialog();
  assert.ok(modal);
  const editor = modal.querySelector("textarea") as HTMLTextAreaElement;
  await type(editor, "- Mine\n");
  disk.text = "## What this Bot is for\n- Bot edit\n";
  await click(button("Save", modal));
  assert.match(modal.querySelector('[role="alert"]')?.textContent ?? "", /These instructions changed while you were editing/u);
  assert.equal(disk.text, "## What this Bot is for\n- Bot edit\n");

  await click(button("Load theirs", modal));
  assert.equal((modal.querySelector("textarea") as HTMLTextAreaElement).value, "## What this Bot is for\n- Bot edit\n");
});

test("Load theirs is disabled while overwriting a conflict save", async () => {
  const served = globalThis.fetch;
  let calls = 0;
  let finish = () => {};
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT" && ++calls === 2) await new Promise<void>((resolve) => { finish = resolve; });
    return served(url, init);
  }) as typeof fetch;
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  await click(button("Edit"));
  const modal = dialog()!;
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, "- Mine\n");
  disk.text = "## What this Bot is for\n- Bot edit\n";
  await click(button("Save", modal));
  const loadTheirs = button("Load theirs", modal) as HTMLButtonElement;
  assert.equal(loadTheirs.disabled, false);
  await click(button("Save mine over it", modal));
  assert.equal(loadTheirs.disabled, true);
  finish();
  await settle();
  assert.equal(dialog(), null);
  assert.equal(disk.text, "- Mine\n");
});

test("an empty Instructions tab offers a written example and a way in", async () => {
  disk.text = "";
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  assert.match(host.textContent ?? "", /No instructions yet/u);
  assert.match(host.textContent ?? "", /Review code changes and tell me what blocks a merge/u);
  await click(button("Write"));
  assert.ok(dialog()?.querySelector("textarea"));
});

test("an older refresh cannot replace a newer file", async () => {
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  const pending: ((text: string) => void)[] = [];
  globalThis.fetch = (async () => await new Promise<Response>((resolve) => {
    pending.push((text) => resolve(new Response(JSON.stringify({
      path: "AGENTS.md", text, revision: revision(text), bytes: text.length,
      totalBytes: 19000, maxChars: 12000, warnAt: 24000, maxTotalBytes: 32000, managed: true,
    }), { status: 200 })));
  })) as typeof fetch;
  const refresh = () => host.querySelector('button[aria-label="Refresh instructions"]');
  await click(refresh()!);
  await click(refresh()!);
  assert.equal(pending.length, 2);
  await act(async () => { pending[1]!("## Newer\n"); });
  await settle();
  assert.match(host.textContent ?? "", /Newer/u);
  await act(async () => { pending[0]!("## Older\n"); });
  await settle();
  assert.match(host.textContent ?? "", /Newer/u);
  assert.doesNotMatch(host.textContent ?? "", /Older/u);
});

test("closing a dirty editor asks before throwing the draft away", async () => {
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  await click(button("Edit"));
  const modal = dialog();
  assert.ok(modal);
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, "- Unsaved\n");
  await click(button("Cancel", modal));
  assert.match(modal.textContent ?? "", /Discard unsaved changes\?/u);
  assert.ok(dialog());
  await click(button("Keep editing", modal));
  assert.equal(dialog(), modal);
  await click(button("Cancel", modal));
  await click(button("Discard", modal));
  assert.equal(dialog(), null);
});

test("the editor has a write/preview view switch", async () => {
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  await click(button("Edit"));
  const modal = dialog();
  assert.ok(modal);
  const shell = modal.querySelector(".instructions-editor-shell") as HTMLElement;
  assert.equal(shell.dataset.view, "write");
  await click(button("Preview", modal));
  assert.equal(shell.dataset.view, "preview");
  assert.match(modal.textContent ?? "", /Review code changes/u);
  await click(button("Write", modal));
  assert.equal(shell.dataset.view, "write");
});

test("a failed load is an error state with a retry, not a crashed tab", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Bot not found" }), { status: 404, headers: { "content-type": "application/json" } })) as typeof fetch;
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  assert.match(host.textContent ?? "", /Couldn't load instructions/u);
  assert.match(host.textContent ?? "", /Bot not found/u);
  assert.ok(button("Retry"));
});

test("past 22 KB the tab and the editor warn that a provider may cut the file, even when the gateway budgets it", async () => {
  // A gateway that budgets the rendered file sends no hard limit; the warning still shows.
  disk.budgeted = true;
  disk.total = 21_900;
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  assert.equal(host.querySelector(".instructions-size-warning"), null, "under 22 KB there is no warning");
  disk.total = 23_000;
  await click(host.querySelector('button[aria-label="Refresh instructions"]')!);
  const text = host.querySelector(".instructions-size-warning")?.textContent ?? "";
  assert.match(text, /Alpha’s instructions file \(AGENTS\.md\) is 22\.5 KB/u);
  assert.match(text, /Antigravity stops at 24 KB and Codex at 32 KB/u);
  assert.match(text, /Trim Alpha’s memory in the Memory tab, or shorten these instructions\./u);
  await click(button("Edit"));
  const modal = dialog();
  assert.ok(modal);
  assert.match(modal.textContent ?? "", /some AI providers may cut the end of this file \(Antigravity reads 24 KB, Codex 32 KB\)/u);
  assert.match(modal.textContent ?? "", /22\.5 KB total/u);
  assert.doesNotMatch(modal.textContent ?? "", /KB max/u);
  // Saving is still allowed: it's a warning, not a limit.
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, `${baseText}- One more rule.\n`);
  await click(button("Save", modal));
  assert.match(disk.text, /One more rule/u);
});

test("past Codex's 32 KB the tab shows both the Codex alert and the 24 KB size warning", async () => {
  disk.total = 34_000;
  disk.clipped = ["instructions", "guide", "memory"];
  disk.projectDocWarning = { file: "AGENTS.md", bytes: disk.total, limitBytes: 32_768 };
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  const alerts = [...host.querySelectorAll('[role="alert"]')].map((el) => el.textContent ?? "");
  assert.ok(
    alerts.some((text) => text.includes("Codex may not read all your rules") && text.includes((34_000).toLocaleString()) && text.includes((32_768).toLocaleString())),
    `Codex >32 KiB alert is shown: ${JSON.stringify(alerts)}`,
  );
  const sizeWarning = host.querySelector(".instructions-size-warning");
  assert.ok(sizeWarning, "24 KiB Antigravity size warning is shown alongside Codex alert");
  assert.equal(sizeWarning.getAttribute("role"), "alert");
  assert.match(sizeWarning.textContent ?? "", /Antigravity stops at 24 KB and Codex at 32 KB[\s\S]*your standing instructions, Threebot’s guide to its tools and Alpha’s memory/u);
});

test("the editor accounts for exact memory snapshot trimming when computing live draft size", async () => {
  disk.text = "";
  disk.total = 27_000;
  disk.budgeted = true;
  // Base file is 27,000 bytes (17,000 fixed + 10,000 memory snapshot). At 32,768 limit:
  // adding 8,000 bytes + 2 separator => 35,002 raw => 25,002 fixed => 7,766 available for memory => trimmed snapshot keeps 7,500 bytes => 32,502 total (31.7 KB).
  disk.draft = {
    baseBytes: 27_000,
    perTextBytes: 2,
    maxTextBytes: 20_000,
    memoryTrim: { limitBytes: 32_768, snapshotBytes: 10_000, steps: [[500, 480], [7_600, 7_500]] },
  };
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  await click(button("Write"));
  const modal = dialog()!;
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, "a".repeat(8_000));
  // 32,502 / 1024 = 31.74 -> 31.7 KB total (NOT 34.2 KB untrimmed!).
  assert.match(modal.textContent ?? "", /31\.7 KB total/u);
  assert.doesNotMatch(modal.textContent ?? "", /34\.2 KB total/u);
});

test("the editor's size counts the blank line before the managed block: 21,999 bytes plus one typed byte is 22,002", async () => {
  disk.text = "";
  disk.total = 21_999;
  disk.budgeted = true;
  disk.draft = { baseBytes: 21_999, perTextBytes: 2, maxTextBytes: 22_000 };
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  assert.equal(host.querySelector(".instructions-size-warning"), null);
  await click(button("Write"));
  const modal = dialog()!;
  assert.match(modal.textContent ?? "", /21\.5 KB total/u);
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, "x");
  // The old estimate (21,999 + 1 = 22,000) would not warn; the file will be 22,002 bytes.
  assert.match(modal.textContent ?? "", /At 21\.5 KB, some AI providers may cut the end of this file/u);
  assert.equal(modal.querySelector(".instructions-editor-save")?.hasAttribute("disabled"), false);
  // Whitespace around the text isn't saved, so it doesn't count.
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, "\n\n   \n");
  assert.doesNotMatch(modal.textContent ?? "", /some AI providers may cut/u);
});

test("an adopted Bot's estimate counts the Standing instructions heading around the text", async () => {
  disk.text = "";
  disk.total = 21_800;
  disk.budgeted = true;
  disk.draft = { baseBytes: 21_800, perTextBytes: 170, maxTextBytes: 2_000 };
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  await click(button("Write"));
  const modal = dialog()!;
  // 21,800 + 170 + 31 = 22,001: over the warning, though the text alone would not be.
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, "y".repeat(31));
  assert.match(modal.textContent ?? "", /some AI providers may cut the end of this file/u);
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, "y".repeat(29));
  assert.doesNotMatch(modal.textContent ?? "", /some AI providers may cut/u);
});

test("text that would push the safety rules past 24 KB can't be saved; an older, longer text can still be shortened", async () => {
  disk.budgeted = true;
  disk.draft = { baseBytes: 15_000, perTextBytes: 2, maxTextBytes: 100 };
  disk.text = "a".repeat(80);
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  await click(button("Edit"));
  let modal = dialog()!;
  // Multi-byte text is measured in bytes: 34 characters, 102 bytes.
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, "無".repeat(34));
  assert.match(modal.querySelector('[role="alert"]')?.textContent ?? "", /would push Threebot’s safety rules past the first 24\.0 KB of AGENTS\.md[\s\S]*Shorten it by 2 bytes/u);
  assert.equal(modal.querySelector(".instructions-editor-save")?.hasAttribute("disabled"), true);
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, "無".repeat(33));
  assert.equal(modal.querySelector(".instructions-editor-save")?.hasAttribute("disabled"), false);
  await click(button("Cancel", modal));
  await click(button("Discard", dialog()!));

  // A file from before the check, already past the room: shorter saves go through, with a note.
  disk.text = "b".repeat(150);
  await click(host.querySelector('button[aria-label="Refresh instructions"]')!);
  await click(button("Edit"));
  modal = dialog()!;
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, "b".repeat(140));
  assert.equal(modal.querySelector(".instructions-editor-save")?.hasAttribute("disabled"), false);
  assert.match(modal.querySelector(".instructions-editor-size")?.textContent ?? "", /go after Threebot’s safety rules[\s\S]*Shorten them by 40 bytes/u);
  await type(modal.querySelector("textarea") as HTMLTextAreaElement, "b".repeat(151));
  assert.equal(modal.querySelector(".instructions-editor-save")?.hasAttribute("disabled"), true);
});

test("the size warning names what a 24 KB cut drops, and is an alert when it is the rules or the instructions", async () => {
  disk.budgeted = true;
  disk.total = 22_500;
  disk.clipped = [];
  await act(async () => root.render(h(InstructionsTab, { bot })));
  await settle();
  let warning = host.querySelector(".instructions-size-warning")!;
  assert.equal(warning.getAttribute("role"), "status");
  assert.match(warning.textContent ?? "", /Nothing is past 24 KB yet; the end of the file, Alpha’s memory, is what would go first\./u);
  disk.total = 27_000;
  disk.clipped = ["guide", "memory"];
  await click(host.querySelector('button[aria-label="Refresh instructions"]')!);
  warning = host.querySelector(".instructions-size-warning")!;
  assert.equal(warning.getAttribute("role"), "status");
  assert.match(warning.textContent ?? "", /Past the first 24 KB, so missed by those providers: Threebot’s guide to its tools and Alpha’s memory\./u);
  disk.clipped = ["instructions"];
  await click(host.querySelector('button[aria-label="Refresh instructions"]')!);
  warning = host.querySelector(".instructions-size-warning")!;
  assert.equal(warning.getAttribute("role"), "alert");
  assert.match(warning.textContent ?? "", /missed by those providers: your standing instructions\./u);
  // Even under 22 KB, a clipped part is reported.
  disk.total = 21_000;
  disk.clipped = ["rules", "memory"];
  await click(host.querySelector('button[aria-label="Refresh instructions"]')!);
  assert.match(host.querySelector(".instructions-size-warning")?.textContent ?? "", /Threebot’s safety rules and Alpha’s memory/u);
});
