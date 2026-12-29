import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};
const window = domWindow(new Window({ url: "https://tool-call-group.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "tool-call-group-test-entry",
      resolveId: (id) => (id.endsWith("virtual:tool-call-group-tests") ? "\0tool-call-group-tests" : undefined),
      load: (id) =>
        id === "\0tool-call-group-tests"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export { ToolCallGroup, isCanonicalAssetUrl } from ${JSON.stringify(`${src}components/ToolCallGroup.tsx`)};
            export { buildEntries, stableEntries } from ${JSON.stringify(`${src}lib/transcript.ts`)};
            export * as toolCalls from ${JSON.stringify(`${src}lib/toolCalls.ts`)};`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:tool-call-group-tests", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-tool-call-group-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, ToolCallGroup, isCanonicalAssetUrl, buildEntries, stableEntries, toolCalls } = await import(pathToFileURL(file).href);
after(async () => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const STAMP = "2026-12-08T10:00:00.000Z";
const bot = { slug: "dev", name: "Dev", workspaceRoot: "/repo" };
// The chat passes the parser from the lazily loaded tool activity chunk; without it, tool rows stay out.
const ctx = { bot, botsByThread: new Map(), tasks: [], requests: {}, toolCallSummary: toolCalls.toToolCallSummary };

function makeItem(type: string, extra: Record<string, unknown> = {}) {
  return {
    id: `${type}-${extra.ordinal ?? 1}`,
    threadId: "thread-1",
    runId: "run-1",
    ordinal: 1,
    status: "completed",
    title: null,
    type,
    startedAt: STAMP,
    completedAt: STAMP,
    updatedAt: STAMP,
    parentItemId: null,
    ...extra,
  };
}

let root: any;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

const renderGroup = async (entry: unknown, props: Record<string, unknown> = {}) => {
  await act(async () => root.render(h(ToolCallGroup, { entry, ...props })));
};
const click = async (el: Element | null) => {
  assert.ok(el, "expected interactive element");
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
};

test("Vault generation only displays a successful site's name in the transcript", () => {
  const call = { toolName: "vault_generate_login", input: { username: "private-user", hints: "private-hints" } };
  const entries = buildEntries([
    makeItem("dynamic_tool", { ...call, ordinal: 1, output: JSON.stringify({ saved: true, loginId: "private-id", site: "example.test" }) }),
    makeItem("dynamic_tool", { ...call, ordinal: 2, status: "failed", output: "private-error" }),
  ], ctx).filter(entry => entry.kind !== "date");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "event");
  assert.equal(entries[0].strong, "example.test");
  assert.doesNotMatch(JSON.stringify(entries), /private-/);
});

test("buildEntries groups consecutive completed tool calls into compact summary rows and preserves boundaries", () => {
  const reads = Array.from({ length: 6 }, (_, i) =>
    makeItem("dynamic_tool", {
      id: `read-${i + 1}`,
      ordinal: i + 1,
      toolName: "read_file",
      input: { path: `/repo/src/file${i + 1}.ts` },
    }),
  );
  // Reasoning between tool calls does not split a consecutive tool group; an assistant message does.
  const items = [
    ...reads.slice(0, 3),
    makeItem("reasoning", { id: "think-1", ordinal: 4, text: "thinking" }),
    ...reads.slice(3).map((it, idx) => ({ ...it, ordinal: 5 + idx })),
    makeItem("assistant_message", { id: "msg-1", ordinal: 9, text: "Inspecting commands next." }),
    makeItem("command_execution", { id: "cmd-1", ordinal: 10, input: "npm test", output: "ok" }),
    makeItem("command_execution", { id: "cmd-2", ordinal: 11, input: "npm run typecheck", output: "ok" }),
    makeItem("command_execution", { id: "cmd-3", ordinal: 12, input: "npm run build", output: "ok" }),
    makeItem("assistant_message", { id: "msg-2", ordinal: 13, text: "Applying edits." }),
    makeItem("file_change", { id: "edit-1", ordinal: 14, fileName: "/repo/src/a.ts", oldStr: "const x = 1;\n", newStr: "const x = 2;\n" }),
    makeItem("file_change", { id: "edit-2", ordinal: 15, fileName: "/repo/src/b.ts", diffStr: "@@ -1 +1 @@\n-old\n+new" }),
    // Vault tools and running tools stay out of grouped tool rows.
    makeItem("dynamic_tool", { id: "vault-1", ordinal: 16, toolName: "vault_save_login", status: "failed", input: { password: "secret" } }),
    makeItem("command_execution", { id: "running-1", ordinal: 17, status: "running", input: "sleep 10" }),
  ];

  const entries = buildEntries(items, ctx).filter((e: { kind: string }) => e.kind !== "date");
  const groups = entries.filter((e: { kind: string }) => e.kind === "tool-group");
  assert.equal(groups.length, 3);
  assert.equal(toolCalls.formatToolGroupSummary(groups[0].calls), "Read 6 files");
  assert.equal(toolCalls.formatToolGroupSummary(groups[1].calls), "Ran 3 commands");
  assert.equal(toolCalls.formatToolGroupSummary(groups[2].calls), "Edited 2 files");
  assert.equal(groups[0].calls[0].filePath, "src/file1.ts");
  assert.equal(groups[2].calls[0].additions, 1);
  assert.equal(groups[2].calls[0].deletions, 1);
  assert.equal(groups.flatMap((g: { calls: any[] }) => g.calls).some((c: { id: string }) => c.id === "vault-1" || c.id === "running-1"), false);
});

test("buildEntries leaves tool calls out until the tool activity parser is passed, keeping every other row", () => {
  const items = [
    makeItem("assistant_message", { id: "msg-1", ordinal: 1, text: "Reading." }),
    makeItem("dynamic_tool", { id: "read-1", ordinal: 2, toolName: "read_file", input: { path: "/repo/src/a.ts" } }),
    makeItem("assistant_message", { id: "msg-2", ordinal: 3, text: "Done." }),
  ];
  const { toolCallSummary: _parser, ...hidden } = ctx;
  const without = buildEntries(items, hidden).filter((e: { kind: string }) => e.kind !== "date");
  const withParser = buildEntries(items, ctx).filter((e: { kind: string }) => e.kind !== "date");
  assert.deepEqual(without.map((e: { kind: string }) => e.kind), ["bot", "bot"]);
  assert.deepEqual(withParser.map((e: { kind: string }) => e.kind), ["bot", "tool-group", "bot"]);
});

test("collapsed group expands via accessible button to reveal all items and diff previews with syntax-colored additions/deletions", async () => {
  const entries = buildEntries(
    [
      makeItem("file_change", {
        id: "edit-1",
        ordinal: 1,
        fileName: "/repo/src/math.ts",
        oldStr: "export const a = 1;\nexport const b = 2;\n",
        newStr: "export const a = 1;\nexport const b = 42;\nexport const c = 3;\n",
      }),
      makeItem("file_change", {
        id: "edit-2",
        ordinal: 2,
        fileName: "/repo/src/app.ts",
        diffStr: "@@ -10,2 +10,2 @@\n-console.log('old');\n+console.log('new');",
      }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  const trigger = host.querySelector<HTMLButtonElement>(".tool-group-trigger");
  assert.ok(trigger);
  assert.equal(trigger.tagName, "BUTTON");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.match(trigger.textContent ?? "", /Edited 2 files/);
  assert.match(trigger.textContent ?? "", /\+3/);
  assert.match(trigger.textContent ?? "", /-2/);
  assert.equal(host.querySelector(".tool-diff"), null, "diff stays collapsed until expanded");

  await click(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const controlsId = trigger.getAttribute("aria-controls");
  assert.ok(controlsId && document.getElementById(controlsId), "aria-controls points to the expanded panel");

  const diffs = host.querySelectorAll(".tool-diff");
  assert.equal(diffs.length, 2, "expanding reveals inline diff previews for both edits");
  const added = [...host.querySelectorAll('[data-diff-kind="add"]')].map((el) => el.textContent);
  const removed = [...host.querySelectorAll('[data-diff-kind="del"]')].map((el) => el.textContent);
  assert.deepEqual(added, ["+export const b = 42;", "+export const c = 3;", "+console.log('new');"]);
  assert.deepEqual(removed, ["-export const b = 2;", "-console.log('old');"]);
});

test("errors surface first, stay visibly expanded and red-badged while completed calls remain neatly collapsible", async () => {
  const entries = buildEntries(
    [
      makeItem("dynamic_tool", { id: "r1", ordinal: 1, toolName: "read_file", input: { path: "/repo/a.ts" } }),
      makeItem("dynamic_tool", { id: "r2", ordinal: 2, toolName: "read_file", input: { path: "/repo/b.ts" } }),
      makeItem("command_execution", {
        id: "cmd-fail",
        ordinal: 3,
        status: "failed",
        exitCode: 2,
        input: "npm run typecheck",
        output: "src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        error: "Typecheck failed with 1 error",
      }),
      makeItem("dynamic_tool", { id: "r3", ordinal: 4, toolName: "read_file", input: { path: "/repo/c.ts" } }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  const section = host.querySelector<HTMLElement>(".tool-call-group");
  assert.equal(section?.dataset.toolGroupStatus, "error");
  assert.match(host.querySelector(".tool-group-trigger")?.textContent ?? "", /4 tool calls/);
  assert.equal(host.querySelector(".tool-error-badge")?.textContent?.trim(), "1 failed");

  // Error surfaces immediately before clicking anything.
  const surface = host.querySelector('[data-tool-error-surface="true"]');
  assert.ok(surface, "failed call is surfaced visibly outside the collapsed list");
  assert.match(surface.textContent ?? "", /npm run typecheck/);
  assert.match(surface.textContent ?? "", /Failed · exit 2/);
  assert.match(surface.textContent ?? "", /Typecheck failed with 1 error/);
  assert.match(surface.textContent ?? "", /error TS2322/);

  // Completed reads remain tucked away until expanded.
  const trigger = host.querySelector<HTMLButtonElement>(".tool-group-trigger")!;
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(host.querySelector('[data-tool-id="r1"]'), null);

  await click(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const rows = [...host.querySelectorAll<HTMLElement>(".tool-row")].map((el) => el.dataset.toolId);
  assert.deepEqual(rows, ["cmd-fail", "r1", "r2", "r3"], "failed call stays ordered first above completed calls");
});

test("errors-only group starts expanded and can be collapsed via its accessible button", async () => {
  const entries = buildEntries(
    [
      makeItem("command_execution", {
        id: "only-err",
        ordinal: 1,
        status: "failed",
        exitCode: 1,
        input: "git push",
        stderr: "fatal: permission denied",
      }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  const trigger = host.querySelector<HTMLButtonElement>(".tool-group-trigger")!;
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.match(host.textContent ?? "", /fatal: permission denied/);

  await click(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(host.querySelector('[data-tool-id="only-err"]'), null);
});

test("shell commands show last-12-line output tail by default with Show full output toggle", async () => {
  const longOutput = Array.from({ length: 25 }, (_, i) => `log line ${i + 1}`).join("\n") + "\n";
  const shortOutput = "line 1\nline 2\nline 3\n";
  const entries = buildEntries(
    [
      makeItem("command_execution", { id: "cmd-long", ordinal: 1, input: "npm test", output: longOutput }),
      makeItem("command_execution", { id: "cmd-short", ordinal: 2, input: "git status", output: shortOutput }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  await click(host.querySelector(".tool-group-trigger"));

  const longRow = host.querySelector<HTMLElement>('[data-tool-id="cmd-long"]')!;
  const longPre = longRow.querySelector<HTMLElement>(".tool-shell-output")!;
  const labelId = longPre.getAttribute("aria-labelledby");
  assert.ok(labelId);
  const outputLabel = document.getElementById(labelId);
  assert.equal(outputLabel?.textContent, "Output · last 12 of 25 lines");
  assert.equal(longPre.dataset.outputTruncated, "true");
  assert.equal(longPre.textContent?.split("\n").length, 12, "tail displays exactly 12 lines");
  assert.doesNotMatch(longPre.textContent ?? "", /\blog line 1\b/);
  assert.match(longPre.textContent ?? "", /\blog line 14\b/);
  assert.match(longPre.textContent ?? "", /\blog line 25\b/);

  const toggle = longRow.querySelector<HTMLButtonElement>(".tool-output-toggle")!;
  assert.ok(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.match(toggle.textContent ?? "", /Show full output/);

  await click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(longPre.dataset.outputTruncated, "false");
  assert.equal(outputLabel?.textContent, "Output · 25 lines");
  assert.equal(longPre.textContent?.split("\n").length, 25);
  assert.match(longPre.textContent ?? "", /\blog line 1\b/);
  assert.match(toggle.textContent ?? "", /Show last 12 lines/);

  // Short output (<= 12 lines) shows directly with no toggle.
  const shortRow = host.querySelector<HTMLElement>('[data-tool-id="cmd-short"]')!;
  assert.equal(shortRow.querySelector(".tool-output-toggle"), null);
  assert.equal(shortRow.querySelector(".tool-shell-output")?.textContent, "line 1\nline 2\nline 3");
});

test("toToolCallSummary generates plain-English one-line labels and preserves structured verification fields", () => {
  const readSummary = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: "r-1", toolName: "read_file", input: { path: "/repo/site/wuhoo.js", StartLine: 1, EndLine: 50 } }),
    "/repo",
  );
  assert.equal(readSummary?.label, "Read site/wuhoo.js");
  assert.equal(readSummary?.filePath, "site/wuhoo.js");
  assert.deepEqual(readSummary?.input, [
    { name: "StartLine", value: "1" },
    { name: "EndLine", value: "50" },
  ]);

  const listSummary = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: "l-1", toolName: "list_dir", input: { path: "/repo/src" } }),
    "/repo",
  );
  assert.equal(listSummary?.label, "Listed src/");

  const editSummary = toolCalls.toToolCallSummary(
    makeItem("file_change", { id: "e-1", fileName: "/repo/site/wuhoo.js", oldStr: "a\n", newStr: "b\n" }),
    "/repo",
  );
  assert.equal(editSummary?.label, "Edited site/wuhoo.js");

  const createSummary = toolCalls.toToolCallSummary(
    makeItem("file_change", { id: "e-2", fileName: "/repo/site/new.js", kind: "create", newStr: "export {};\n" }),
    "/repo",
  );
  assert.equal(createSummary?.label, "Created site/new.js");

  const searchSummary = toolCalls.toToolCallSummary(
    makeItem("file_search", { id: "s-1", query: "hero" }),
    "/repo",
  );
  assert.equal(searchSummary?.label, 'Searched for "hero"');
  assert.equal(searchSummary?.target, "hero");

  const webSummary = toolCalls.toToolCallSummary(
    makeItem("web_search", { id: "w-1", query: "threebot release notes" }),
    "/repo",
  );
  assert.equal(webSummary?.label, 'Searched the web for "threebot release notes"');

  const cmdSummary = toolCalls.toToolCallSummary(
    makeItem("command_execution", { id: "c-1", command: "bash -lc 'git status --short'", exitCode: 0 }),
    "/repo",
  );
  assert.equal(cmdSummary?.label, "Ran git status --short");
  assert.equal(cmdSummary?.command, "bash -lc 'git status --short'");

  const navSummary = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: "b-1", toolName: "browser_navigate", input: { url: "https://example.com/docs" } }),
    "/repo",
  );
  assert.equal(navSummary?.label, "Opened https://example.com/docs");
  assert.equal(navSummary?.target, "https://example.com/docs");

  const shotSummary = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: "b-2", toolName: "take_screenshot", input: {} }),
    "/repo",
  );
  assert.equal(shotSummary?.label, "Took a screenshot");

  const memSummary = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: "m-1", toolName: "memory_search", input: { query: "deploy checklist" } }),
    "/repo",
  );
  assert.equal(memSummary?.label, 'Searched memory for "deploy checklist"');

  const mcpSummary = toolCalls.toToolCallSummary(
    makeItem("mcp_tool_call", { id: "t-1", toolName: "mcp__github__list_issues", input: { state: "open" } }),
    "/repo",
  );
  assert.equal(mcpSummary?.label, "Used list issues (github)");
  assert.deepEqual(mcpSummary?.input, [{ name: "state", value: "open" }]);
});

test("every tool call row is expandable even without output, diff, or error, and reveals structured inputs and raw log", async () => {
  const entries = buildEntries(
    [
      makeItem("dynamic_tool", {
        id: "read-no-output",
        ordinal: 1,
        toolName: "read_file",
        input: { path: "/repo/site/wuhoo.js", StartLine: 12, EndLine: 45, apiKey: "sk-live-secret-123" },
      }),
      makeItem("dynamic_tool", {
        id: "bare-tool",
        ordinal: 2,
        toolName: "custom_ping",
      }),
    ],
    ctx,
  );
  const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(group);

  // Collapsed group renders no rows or raw logs up front.
  assert.equal(host.querySelectorAll(".tool-row").length, 0);
  assert.equal(host.querySelector(".tool-raw-log"), null);

  await click(host.querySelector(".tool-group-trigger"));

  const readRow = host.querySelector<HTMLElement>('[data-tool-id="read-no-output"]')!;
  const readTrigger = readRow.querySelector<HTMLButtonElement>(".tool-row-trigger")!;
  assert.ok(readTrigger, "read row without output is still an expandable button");
  assert.equal(readTrigger.getAttribute("aria-expanded"), "false");
  assert.equal(readRow.querySelector(".tool-row-detail"), null);

  await click(readTrigger);
  assert.equal(readTrigger.getAttribute("aria-expanded"), "true");
  const detail = readRow.querySelector<HTMLElement>(".tool-row-detail")!;
  assert.ok(detail);
  assert.match(detail.textContent ?? "", /site\/wuhoo\.js/);
  assert.match(detail.textContent ?? "", /StartLine/);
  assert.match(detail.textContent ?? "", /12/);
  assert.match(detail.textContent ?? "", /\[redacted\]/, "secret input values are redacted");
  assert.doesNotMatch(detail.textContent ?? "", /sk-live-secret-123/);

  // Raw log starts collapsed and toggles on demand, with secrets redacted.
  const rawBtn = detail.querySelector<HTMLButtonElement>(".tool-raw-toggle")!;
  assert.equal(rawBtn.getAttribute("aria-expanded"), "false");
  assert.equal(detail.querySelector(".tool-raw-log"), null);
  assert.match(rawBtn.textContent ?? "", /Raw log/);

  await click(rawBtn);
  assert.equal(rawBtn.getAttribute("aria-expanded"), "true");
  assert.match(rawBtn.textContent ?? "", /Hide raw/);
  const rawPre = detail.querySelector<HTMLElement>(".tool-raw-log")!;
  assert.ok(rawPre);
  assert.match(rawPre.textContent ?? "", /"read_file"/);
  assert.match(rawPre.textContent ?? "", /"\[redacted\]"/);
  assert.doesNotMatch(rawPre.textContent ?? "", /sk-live-secret-123/);

  await click(rawBtn);
  assert.equal(rawBtn.getAttribute("aria-expanded"), "false");
  assert.equal(detail.querySelector(".tool-raw-log"), null);

  // Even a bare tool with no input/output expands to reveal tool name + raw log.
  const bareRow = host.querySelector<HTMLElement>('[data-tool-id="bare-tool"]')!;
  const bareTrigger = bareRow.querySelector<HTMLButtonElement>(".tool-row-trigger")!;
  await click(bareTrigger);
  assert.match(bareRow.querySelector(".tool-row-detail")?.textContent ?? "", /custom_ping/);
  assert.ok(bareRow.querySelector(".tool-raw-toggle"));
});

test("long commands display untruncated and exact in a wrapping code block with exit code badge, Copy button, and accessible copy failure state", async () => {
  const longCommand =
    "  git log --graph --pretty=format:'%Cred%h%Creset -%C(yellow)%d%Creset %s %Cgreen(%cr) %C(bold blue)<%an>%Creset' --abbrev-commit --since='2 weeks ago' -- web/src/components/ToolCallGroup.tsx web/src/lib/toolCalls.ts  ";
  let copiedText: string | null = null;
  let shouldFailCopy = false;
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (shouldFailCopy) throw new Error("Clipboard denied");
        copiedText = text;
      },
    },
  });

  try {
    const entries = buildEntries(
      [
        makeItem("command_execution", {
          id: "cmd-very-long",
          ordinal: 1,
          command: longCommand,
          exitCode: 0,
        }),
      ],
      ctx,
    );
    const group = entries.find((e: { kind: string }) => e.kind === "tool-group");
    await renderGroup(group);

    await click(host.querySelector(".tool-group-trigger"));
    const row = host.querySelector<HTMLElement>('[data-tool-id="cmd-very-long"]')!;
    // Summary label is shortened while full command block keeps every character verbatim.
    const labelText = row.querySelector(".tool-row-label")?.textContent ?? "";
    assert.ok(labelText.startsWith("Ran git log "), `expected plain-English prefix, got: ${labelText}`);
    assert.ok(labelText.length < longCommand.length, "row label stays concise");

    const cmdBlock = row.querySelector<HTMLElement>(".tool-command-block")!;
    assert.ok(cmdBlock);
    assert.equal(cmdBlock.textContent, longCommand, "exact recorded command is preserved without trimming");

    const exitBadge = row.querySelector<HTMLElement>(".tool-exit-badge")!;
    assert.equal(exitBadge.textContent?.trim(), "exit 0");
    assert.equal(exitBadge.dataset.exitCode, "0");

    const copyBtn = row.querySelector<HTMLButtonElement>(".tool-copy-btn")!;
    assert.ok(copyBtn);
    await click(copyBtn);
    assert.equal(copiedText, longCommand, "Copy writes exact recorded command");
    assert.equal(copyBtn.dataset.copyState, "copied");
    assert.match(copyBtn.textContent ?? "", /Copied/);

    // Failure state is exposed accessibly when copyText rejects.
    shouldFailCopy = true;
    await click(copyBtn);
    assert.equal(copyBtn.dataset.copyState, "failed");
    assert.match(copyBtn.textContent ?? "", /Copy failed/);
    assert.match(row.querySelector('[role="status"]')?.textContent ?? "", /Could not copy command/);
  } finally {
    if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
    else delete (navigator as unknown as Record<string, unknown>).clipboard;
  }

  // Verify CSS wrapping, scroll, and mobile metadata key wrapping rules.
  const css = await readFile(new URL("../src/components/ToolCallGroup.css", import.meta.url), "utf8");
  assert.match(css, /\.tool-row-label\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.doesNotMatch(css, /\.tool-row-label\s*\{[^}]*text-overflow:\s*ellipsis;/s);
  assert.match(css, /\.tool-command-block\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(css, /\.tool-command-block\s*\{[^}]*overflow-y:\s*auto;/s);
  assert.match(css, /\.tool-shell-output\s*\{[^}]*overflow-x:\s*auto;[^}]*overflow-y:\s*auto;/s);
  assert.match(css, /\.tool-meta-item\s*\{[^}]*grid-template-columns:\s*minmax\(56px,\s*min\(40%,\s*140px\)\)\s*minmax\(0,\s*1fr\);/s);
  assert.match(css, /\.tool-meta-key\s*\{[^}]*overflow-wrap:\s*anywhere;/s);
  assert.doesNotMatch(css, /\.tool-meta-key\s*\{[^}]*white-space:\s*nowrap;/s);
});

test("image extraction renders safe raster data URIs and trusted workspace assets while blocking external HTTPS and unsafe URIs", async () => {
  const pngDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  assert.equal(toolCalls.safeImageSrc(pngDataUrl), pngDataUrl);
  // External URLs must NEVER auto-load as img.src (prevents IP/timing leaks and local-network probing).
  assert.equal(toolCalls.safeImageSrc("https://cdn.example.com/shot.png"), null);
  assert.equal(toolCalls.safeImageSrc("https://192.168.1.1/admin.png"), null);
  assert.equal(toolCalls.safeImageSrc("http://insecure.example/a.png"), null);
  assert.equal(toolCalls.safeImageSrc("javascript:alert(1)"), null);
  assert.equal(toolCalls.safeImageSrc("vbscript:msgbox(1)"), null);
  assert.equal(toolCalls.safeImageSrc("data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4="), null);
  assert.equal(toolCalls.safeImageSrc("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), null);
  assert.equal(toolCalls.safeImageSrc("data:image/bmp;base64,Qk0="), null);

  const mcpShot = toolCalls.toToolCallSummary(
    makeItem("mcp_tool_call", {
      id: "mcp-shot",
      ordinal: 1,
      toolName: "browser_screenshot",
      output: {
        content: [
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" },
          { type: "image_url", image_url: { url: "https://tracker.example/pixel.png" } },
          { type: "image_url", image_url: { url: "javascript:alert(1)" } },
        ],
        imageUrl: "https://127.0.0.1:8080/internal.png",
        screenshotUrl: "vbscript:evil()",
      },
    }),
    "/repo",
  );
  assert.equal(mcpShot?.label, "Took a screenshot");
  assert.equal(mcpShot?.images?.length, 1, "external HTTPS and javascript:/vbscript: image URLs are omitted from auto-thumbnails");
  assert.equal(mcpShot?.images?.[0].kind, "url");

  // Literal filesystem paths preserve `#` and `%` instead of stripping URL fragments.
  const hashImage = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", {
      id: "read-hash-img",
      ordinal: 2,
      toolName: "read_file",
      input: { path: "/repo/shots/my#image%20.png" },
    }),
    "/repo",
  );
  assert.equal(hashImage?.label, "Read shots/my#image%20.png");
  assert.deepEqual(hashImage?.images, [{ kind: "workspace", path: "shots/my#image%20.png", alt: "my#image%20.png" }]);

  // Actual `file:` URLs strip URL fragments cleanly.
  const fileUrlImage = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", {
      id: "file-url-img",
      ordinal: 3,
      toolName: "take_screenshot",
      output: { screenshotPath: "file:///repo/shots/hero.png#preview" },
    }),
    "/repo",
  );
  assert.deepEqual(fileUrlImage?.images, [{ kind: "workspace", path: "shots/hero.png", alt: "hero.png" }]);

  // Outside the workspace a file is named by its own normalized path, never as a workspace file.
  const escapeImg = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", {
      id: "escape-img",
      ordinal: 4,
      toolName: "read_file",
      input: { path: "/repo/../etc/passwd.png" },
    }),
    "/repo",
  );
  assert.deepEqual(escapeImg?.images, [{ kind: "host", path: "/etc/passwd.png", alt: "passwd.png" }]);

  // A Windows workspace takes either separator, any drive-letter case and `file:///C:/` URLs, with the same containment.
  const windowsImages = (path: string, root = "C:\\Users\\me\\bot") => toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: `win-${path}`, ordinal: 5, toolName: "take_screenshot", output: { screenshotPath: path } }),
    root,
  )?.images;
  for (const [path, root] of [
    ["C:\\Users\\me\\bot\\shots\\chart.png", "C:\\Users\\me\\bot"], ["c:/users/ME/bot/shots/chart.png", "C:\\Users\\me\\bot"],
    ["C:\\Users\\me\\bot\\shots\\chart.png", "C:/Users/me/bot/"], ["shots\\chart.png", "C:\\Users\\me\\bot"], ["shots/chart.png", "C:\\Users\\me\\bot"],
    ["file:///C:/Users/me/bot/shots/chart.png#preview", "C:\\Users\\me\\bot"],
  ]) assert.deepEqual(windowsImages(path, root), [{ kind: "workspace", path: "shots/chart.png", alt: "chart.png" }], `${root} ${path}`);
  assert.deepEqual(windowsImages("C:\\Users\\me\\bot\\shots\\my#chart%20.png"), [{ kind: "workspace", path: "shots/my#chart%20.png", alt: "my#chart%20.png" }]);
  for (const [path, expected] of [
    ["C:\\Users\\me\\bot\\..\\secret.png", "C:\\Users\\me\\secret.png"], ["C:/Users/me/bot2/chart.png", "C:\\Users\\me\\bot2\\chart.png"], ["file:///D:/my%20shots/chart.png", "D:\\my shots\\chart.png"],
  ]) assert.deepEqual(windowsImages(path), [{ kind: "host", path: expected, alt: expected.split("\\").at(-1) }], path);
  for (const path of [
    "..\\secret.png", "C:\\Users\\me\\bot\\notes.txt", "C:\\Users\\me\\clip.mp4", "~other\\..\\..\\chart.png",
    "\\\\server\\share\\chart.png", "//server/share/chart.png", "file://server/share/chart.png", "C:chart.png", "\\Users\\me\\bot\\chart.png",
    "C:\\Users\\me\\bot\\chart.png:stream", "C:\\Users\\me\\bot\\bad\u0000.png", "https://tracker.example/chart.png",
  ]) assert.equal(windowsImages(path), undefined, JSON.stringify(path));
  assert.equal(windowsImages("C:\\chart.png", "C:\\")?.[0].kind, "host", "a drive root is no workspace");
  assert.equal(windowsImages("/repo/shots\\chart.png", "/repo"), undefined, "a POSIX workspace keeps refusing backslashes");

  // T3 names the file a tool viewed and serves no output image for it (issue #586).
  const read = (path: string, extra: Record<string, unknown> = {}) => toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: `read-${path}`, ordinal: 6, toolName: "Read", input: { path }, viewedImagePath: path, output: { content: [{ type: "image", mimeType: "image/png" }] }, ...extra }),
    "/repo",
  )?.images;
  assert.deepEqual(read("/other/shots/a#1.png"), [{ kind: "host", path: "/other/shots/a#1.png", alt: "a#1.png" }]);
  assert.deepEqual(read("~/shots/a.png"), [{ kind: "host", path: "~/shots/a.png", alt: "a.png" }]);
  // Every picture name T3 previews counts, or the item would wait for an output image T3 never serves.
  for (const extension of ["jfif", "heif", "HEIF", "apng"]) {
    assert.deepEqual(read(`/other/a.${extension}`), [{ kind: "host", path: `/other/a.${extension}`, alt: `a.${extension}` }]);
    assert.deepEqual(read(`/repo/a.${extension}`), [{ kind: "workspace", path: `a.${extension}`, alt: `a.${extension}` }]);
  }
  assert.deepEqual(read("/repo/shots/a.png"), [{ kind: "workspace", path: "shots/a.png", alt: "a.png" }]);
  // A path this app refuses to sign (Pi records it as the model wrote it) leaves no placeholder waiting for one either.
  for (const path of ["~root/../../a.png", "~/../a.png", "../a.png", "../other/a.png", "shots/../../other/a.png", "//server/a.png"]) assert.equal(read(path), undefined, path);
  assert.deepEqual(read("./shots/a.png"), [{ kind: "workspace", path: "shots/a.png", alt: "a.png" }]);
  assert.deepEqual(read("shots/a.png"), [{ kind: "workspace", path: "shots/a.png", alt: "a.png" }]);
  // Pi keeps the `@` it dropped from the viewed path in the input, which would name a file in the workspace.
  for (const input of [{ path: "@../other/a.png" }, { file_path: "@../other/a.png" }, { imagePath: "@../other/a.png" }]) assert.equal(read("../other/a.png", { input }), undefined, JSON.stringify(input));
  assert.deepEqual(read("shots/a.png", { input: { path: "@shots/a.png" } }), [{ kind: "workspace", path: "shots/a.png", alt: "a.png" }]);
  // The picture's own bytes still draw when its path is refused.
  assert.deepEqual(read("../other/a.png", { input: { path: "@../other/a.png" }, output: { content: [{ type: "image", mimeType: "image/png", data: pngDataUrl.split(",")[1] }] } })?.map((image) => image.kind), ["url"]);
  assert.equal(read("/etc/passwd", { viewedImagePath: undefined, output: "root" }), undefined);
  // An item with a picture of its own draws that one, not the outside file its path names as well.
  assert.deepEqual(read("/tmp/shot.png", { viewedImagePath: undefined })?.map((image) => image.kind), ["tool-output"]);

  // Component-level defense-in-depth: even hand-crafted external HTTPS or unsafe URLs never render as <img>.
  const openedFiles: string[] = [];
  const manualGroup = {
    kind: "tool-group" as const,
    id: "tg-images",
    runId: "run-1",
    calls: [
      {
        id: "img-call",
        category: "tool" as const,
        name: "browser_screenshot",
        label: "Took a screenshot",
        status: "completed" as const,
        images: [
          { kind: "url" as const, src: pngDataUrl, alt: "Safe screenshot" },
          { kind: "url" as const, src: "https://evil.example/leak.png", alt: "External" },
          { kind: "url" as const, src: "javascript:alert(1)", alt: "XSS" },
          { kind: "url" as const, src: "vbscript:msgbox(1)", alt: "VB" },
          { kind: "workspace" as const, path: "shots/hero.png", alt: "hero.png" },
          { kind: "host" as const, path: "/etc/passwd", alt: "Not an image" },
          { kind: "host" as const, path: "~root/a.png", alt: "Another user" },
          { kind: "tool-output" as const, itemId: "img-call", index: 0, alt: "Tool output" },
        ],
      },
    ],
  };

  await renderGroup(manualGroup, { onOpenFile: (path: string) => openedFiles.push(path) });
  await click(host.querySelector(".tool-group-trigger"));
  const row = host.querySelector<HTMLElement>('[data-tool-id="img-call"]')!;
  assert.match(row.querySelector(".tool-row-media-badge")?.getAttribute("aria-label") ?? "", /3 images/);

  await click(row.querySelector(".tool-row-trigger"));
  const imgs = [...row.querySelectorAll<HTMLImageElement>(".tool-image-thumb-img")];
  assert.equal(imgs.length, 1, "only the safe raster data URL renders as an <img>");
  assert.equal(imgs[0].getAttribute("src"), pngDataUrl);

  const chip = row.querySelector<HTMLButtonElement>(".tool-image-chip");
  assert.ok(chip, "workspace image renders clickable chip when no signed thread URL is active");
  await click(chip);
  assert.deepEqual(openedFiles, ["shots/hero.png"]);

  // Canonical asset route validation allows two-segment /api/file-snapshots/<sha256>/<filename>
  // and rejects single-segment snapshots, broad /api/ or /t3/ paths, traversal, and external URLs.
  const sha = "a".repeat(64);
  const snapshotUrl = `/api/file-snapshots/${sha}/hero.png`;
  assert.equal(isCanonicalAssetUrl(snapshotUrl), true);
  assert.equal(isCanonicalAssetUrl(`/api/file-snapshots/${sha}/my%20shot.png`), true);
  assert.equal(isCanonicalAssetUrl("/api/file-snapshots/snap-1"), false);
  assert.equal(isCanonicalAssetUrl("/api/file-snapshots/not-a-sha/hero.png"), false);
  assert.equal(isCanonicalAssetUrl("/api/workspace-file?path=shots/hero.png"), true);
  assert.equal(isCanonicalAssetUrl("/api/bots/dev/file?path=shots/hero.png"), true);
  assert.equal(isCanonicalAssetUrl("/t3/assets/signed-1"), true);
  assert.equal(isCanonicalAssetUrl("/t3/api/assets/fixture/hero.png?signature=ok"), true);
  assert.equal(isCanonicalAssetUrl("/t3/attachments/att-1"), true);
  assert.equal(isCanonicalAssetUrl("/t3/environments/env-1/api/assets/hero.png?token=abc"), true);
  assert.equal(isCanonicalAssetUrl("/api/settings"), false);
  assert.equal(isCanonicalAssetUrl("/api/logout"), false);
  assert.equal(isCanonicalAssetUrl("/t3/ws"), false);
  assert.equal(isCanonicalAssetUrl("/t3/redirect?to=https://evil.example"), false);
  assert.equal(isCanonicalAssetUrl("/t3/assets/../../api/logout"), false);
  assert.equal(isCanonicalAssetUrl("/t3/assets/%2e%2e/secret"), false);
  assert.equal(isCanonicalAssetUrl("https://evil.example/a.png"), false);
  assert.equal(isCanonicalAssetUrl("//evil.example/a.png"), false);

  // Resolved canonical URLs fetch with redirect:"error", verify raster MIME, create & revoke blob URLs,
  // accept cached offline blob: URLs without revoking shared cache handles, and reject broad /api/ paths,
  // redirects, and SVG responses.
  const originalFetch = globalThis.fetch;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const fetchCalls: { url: string; redirect?: string }[] = [];
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  let seq = 0;

  URL.createObjectURL = () => {
    const u = `blob:tool-call-test-${++seq}`;
    createdUrls.push(u);
    return u;
  };
  URL.revokeObjectURL = (u: string) => {
    revokedUrls.push(u);
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({ url, redirect: init?.redirect });
    if (url.includes("svg")) {
      return new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
      });
    }
    if (url.includes("redirect")) {
      throw new TypeError("Failed to fetch: redirect error");
    }
    return new Response(new Uint8Array([137, 80, 78, 71]), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  }) as typeof fetch;

  try {
    await renderGroup(manualGroup, {
      threadId: "thread-1",
      resolveImage: async (img: { kind: string; path?: string }) =>
        img.kind === "workspace" ? snapshotUrl : "/api/settings",
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(fetchCalls, [{ url: snapshotUrl, redirect: "error" }]);
    const resolvedImgs = [...host.querySelectorAll<HTMLImageElement>(".tool-image-thumb-img")].map((el) => el.getAttribute("src"));
    assert.deepEqual(resolvedImgs, [pngDataUrl, "blob:tool-call-test-1"]);

    // Offline cached blob: URL from assetCopies renders directly with no fetch and is not revoked on unmount.
    fetchCalls.length = 0;
    await renderGroup(manualGroup, {
      threadId: "thread-1",
      resolveImage: async (img: { kind: string }) =>
        img.kind === "workspace" ? "blob:offline-cached-thumb" : "/t3/attachments/svg-shot",
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(fetchCalls, [{ url: "/t3/attachments/svg-shot", redirect: "error" }]);
    const cachedImgs = [...host.querySelectorAll<HTMLImageElement>(".tool-image-thumb-img")].map((el) => el.getAttribute("src"));
    assert.deepEqual(cachedImgs, [pngDataUrl, "blob:offline-cached-thumb"]);
    assert.deepEqual(revokedUrls, ["blob:tool-call-test-1"], "owned fetch blob URL is revoked when replaced");

    // Redirected or SVG responses on canonical routes are rejected and never rendered as <img>.
    fetchCalls.length = 0;
    await renderGroup(manualGroup, {
      threadId: "thread-1",
      resolveImage: async (img: { kind: string }) =>
        img.kind === "workspace" ? "/t3/assets/redirect-shot" : "/t3/attachments/svg-shot",
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(fetchCalls.length, 2);
    assert.ok(fetchCalls.every((c) => c.redirect === "error"), "every resolved asset fetch sets redirect:error");
    const afterBadImgs = [...host.querySelectorAll<HTMLImageElement>(".tool-image-thumb-img")].map((el) => el.getAttribute("src"));
    assert.deepEqual(afterBadImgs, [pngDataUrl], "redirected and SVG responses never render as <img>");
    assert.deepEqual(revokedUrls, ["blob:tool-call-test-1"], "shared offline blob URL is never revoked by thumbnail unmount");
  } finally {
    globalThis.fetch = originalFetch;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

test("a viewed image draws once, however the tool's input spells its path", () => {
  // T3's ACP adapter records the resolved path next to the one the model wrote: one file, one thumbnail.
  const viewedOnce = (viewedImagePath: string, input: Record<string, unknown>, root = "/repo") => toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: `viewed-${viewedImagePath}`, ordinal: 7, toolName: "Read", input, viewedImagePath }), root,
  )?.images;
  for (const input of [{ path: "~/a.png" }, { file_path: "~/a.png" }, { filePath: "/home/u/../u/a.png" }, { imagePath: "~/a.png" }, { AbsolutePath: "~/a.png" }]) {
    assert.deepEqual(viewedOnce("/home/u/a.png", input), [{ kind: "host", path: "/home/u/a.png", alt: "a.png" }], JSON.stringify(input));
  }
  assert.deepEqual(viewedOnce("/repo/shots/a.png", { path: "~/repo/shots/a.png" }), [{ kind: "workspace", path: "shots/a.png", alt: "a.png" }]);
  assert.deepEqual(viewedOnce("C:\\foo\\A.png", { path: "c:\\foo\\a.png" }, "C:\\bot"), [{ kind: "host", path: "C:\\foo\\A.png", alt: "A.png" }]);
});

test("the files a tool names draw once each, matching Windows names in any case", () => {
  // Without a viewed path every file named draws, once each; Windows names match in any case, POSIX ones don't.
  const named = (outputPath: string, inputPath: string, root: string) => toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: `named-${outputPath}-${inputPath}`, ordinal: 8, toolName: "take_screenshot", output: { path: outputPath }, input: { path: inputPath } }), root,
  )?.images?.map((image) => image.kind === "workspace" || image.kind === "host" ? `${image.kind}:${image.path}` : image.kind);
  assert.deepEqual(named("C:\\foo\\A.png", "c:/foo/a.png", "C:\\bot"), ["host:C:\\foo\\A.png"]);
  assert.deepEqual(named("C:\\bot\\shots\\A.png", "SHOTS/a.png", "c:\\bot"), ["workspace:shots/A.png"]);
  assert.deepEqual(named("/tmp/A.png", "/tmp/a.png", "/repo"), ["host:/tmp/A.png", "host:/tmp/a.png"]);
  assert.deepEqual(named("shots/A.png", "shots/a.png", "/repo"), ["workspace:shots/A.png", "workspace:shots/a.png"]);
  assert.deepEqual(named("/tmp/after.png", "~/before.png", "/repo"), ["host:/tmp/after.png", "host:~/before.png"]);
});

test("an animated PNG served as image/apng draws as a thumbnail", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/apng" } })) as typeof fetch;
  try {
    await renderGroup({
      kind: "tool-group" as const, id: "tg-apng", runId: "run-1",
      calls: [{ id: "apng-call", category: "read" as const, name: "Read", label: "Read spinner.apng", status: "completed" as const, images: [{ kind: "workspace" as const, path: "spinner.apng", alt: "spinner.apng" }] }],
    }, { threadId: "thread-1", resolveImage: async () => "/t3/assets/spinner.apng" });
    await click(host.querySelector(".tool-group-trigger"));
    if (!host.querySelector(".tool-images")) await click(host.querySelector(".tool-row-trigger"));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    assert.match(host.querySelector(".tool-image-thumb-img")?.getAttribute("src") ?? "", /^blob:/);
    assert.equal(host.querySelectorAll(".tool-image-chip").length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("raw logs are lazy, enforce traversal budgets, and redact secrets inside JSON-encoded string inputs", () => {
  // 1. Lazy: toToolCallSummary does NOT eagerly serialize raw logs or touch unrelated raw fields.
  let rawFieldReads = 0;
  const lazyItem = makeItem("dynamic_tool", {
    id: "lazy-1",
    ordinal: 1,
    toolName: "custom_tool",
    input: JSON.stringify({
      endpoint: "https://api.example.com",
      apiKey: "sk-super-secret",
      headers: { Authorization: "Bearer secret-jwt" },
      nestedJson: JSON.stringify({ password: "pw-123", token: "tok-456", bypass: true }),
    }),
  });
  Object.defineProperty(lazyItem, "debugBlob", {
    enumerable: true,
    get() {
      rawFieldReads++;
      return "lazy-only-payload";
    },
  });

  const summary = toolCalls.toToolCallSummary(lazyItem, "/repo");
  assert.ok(summary);
  assert.equal(summary.raw, undefined, "summary does not eagerly hold serialized raw JSON");
  assert.equal(rawFieldReads, 0, "toToolCallSummary does not traverse raw-only fields");

  // 2. JSON-encoded string inputs are parsed & redacted in raw logs (while `bypass` stays intact).
  const raw = toolCalls.formatRawToolItem(summary);
  assert.equal(rawFieldReads, 1, "formatRawToolItem reads raw fields lazily on demand");
  assert.doesNotMatch(raw, /sk-super-secret/);
  assert.doesNotMatch(raw, /Bearer secret-jwt/);
  assert.doesNotMatch(raw, /pw-123/);
  assert.doesNotMatch(raw, /tok-456/);
  assert.match(raw, /"apiKey": "\[redacted\]"/);
  assert.match(raw, /"Authorization": "\[redacted\]"/);
  assert.match(raw, /"password": "\[redacted\]"/);
  assert.match(raw, /"token": "\[redacted\]"/);
  assert.match(raw, /"bypass": true/);

  // Leading whitespace before AND after `{` (>64 chars) is treated as JSON and redacted (or fails closed).
  const paddedJsonRaw = toolCalls.formatRawToolItem({
    input: `${" \n\t".repeat(40)}{${" ".repeat(100)}"apiKey": "sk-padded-secret", "ok": true}`,
    brokenPadded: `{${" ".repeat(100)}"apiKey": "sk-broken-secret"`,
  });
  assert.doesNotMatch(paddedJsonRaw, /sk-padded-secret/);
  assert.doesNotMatch(paddedJsonRaw, /sk-broken-secret/);
  assert.match(paddedJsonRaw, /"apiKey": "\[redacted\]"/);
  assert.match(paddedJsonRaw, /"brokenPadded": "\[omitted: embedded JSON\]"/);

  // Ordinary bracket-prefixed log lines (including `[2026-12-15] Build complete [cached]`) stay intact,
  // and plain bracketed scalar values like `INFO pin=[123456] status=ok` are masked cleanly.
  const bracketLogsRaw = toolCalls.formatRawToolItem({
    info: "[INFO] Build complete",
    err: "[ERROR] Failed to connect",
    dated: "[2026-12-15] Build complete [cached]",
    pinBracket: "INFO pin=[123456] status=ok",
    withEmbedded: '[INFO] Done {"tokens":["fixture-token"]}',
    jsonArray: '   [ {"apiKey": "sk-arr-secret"} ]',
    truncatedArray: '  [{"apiKey": "sk-arr-trunc',
  });
  assert.match(bracketLogsRaw, /"\[INFO\] Build complete"/);
  assert.match(bracketLogsRaw, /"\[ERROR\] Failed to connect"/);
  assert.match(bracketLogsRaw, /"\[2026-12-15\] Build complete \[cached\]"/);
  assert.doesNotMatch(bracketLogsRaw, /123456/);
  assert.match(bracketLogsRaw, /"INFO pin=\[redacted\] status=ok"/);
  assert.doesNotMatch(bracketLogsRaw, /fixture-token/);
  assert.doesNotMatch(bracketLogsRaw, /sk-arr-secret/);
  assert.doesNotMatch(bracketLogsRaw, /sk-arr-trunc/);
  assert.match(bracketLogsRaw, /"truncatedArray": "  \[omitted: embedded JSON\]"/);

  // Embedded JSON objects/arrays (including array values like "tokens":["fixture-token"]) and Bearer/token pairs
  // inside plain log lines are parsed/redacted once (no double-redaction of already-sanitized JSON); truncated embedded JSON fails closed.
  const embeddedLogRaw = toolCalls.formatRawToolItem({
    output: 'INFO {"tokens":["fixture-token"],"message":"token=fixture","apiKey":"sk-log-secret","pin":4321,"ok":true} Authorization: Bearer eyJSecretToken123 GET /x?token=tok_query_99&page=2',
    truncatedLog: 'WARN {"tokens":["leaked-array-token"',
  });
  assert.doesNotMatch(embeddedLogRaw, /fixture-token/);
  assert.doesNotMatch(embeddedLogRaw, /token=fixture/);
  assert.doesNotMatch(embeddedLogRaw, /\[redacted\]\]/, "already-sanitized embedded JSON must not be double-redacted");
  assert.match(embeddedLogRaw, /token=\[redacted\]/);
  assert.doesNotMatch(embeddedLogRaw, /leaked-array-token/);
  assert.doesNotMatch(embeddedLogRaw, /sk-log-secret/);
  assert.doesNotMatch(embeddedLogRaw, /4321/);
  assert.doesNotMatch(embeddedLogRaw, /eyJSecretToken123/);
  assert.doesNotMatch(embeddedLogRaw, /tok_query_99/);
  assert.match(embeddedLogRaw, /page=2/);
  assert.match(embeddedLogRaw, /\[omitted: embedded JSON\]/);

  // 302-character key with `access_token` in the middle is checked BEFORE truncating the key to 160 chars.
  const midTokenKey = `${"a".repeat(150)}access_token${"b".repeat(140)}`;
  assert.equal(midTokenKey.length, 302);
  const midTokenRaw = toolCalls.formatRawToolItem({ [midTokenKey]: "mid-secret-value" });
  assert.doesNotMatch(midTokenRaw, /mid-secret-value/);
  assert.match(midTokenRaw, /"\[redacted\]"/);
  const midTokenSummary = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", { id: "mid-key", toolName: "custom_tool", input: { [midTokenKey]: "mid-secret-value" } }),
    "/repo",
  );
  assert.equal(midTokenSummary?.input?.[0].value, "[redacted]");

  // Oversized object keys (>4,096 chars) fail closed (value redacted) and truncate the key to 160 chars.
  const hugeKey = "k".repeat(20_000);
  const oversizedKeyRaw = toolCalls.formatRawToolItem({ [hugeKey]: "oversized-key-val" }, 1_000);
  assert.ok(oversizedKeyRaw.length < 500, "oversized key is capped well within budget");
  assert.match(oversizedKeyRaw, /k{160}…/);
  assert.doesNotMatch(oversizedKeyRaw, /oversized-key-val/);
  assert.match(oversizedKeyRaw, /"\[redacted\]"/);

  // Malformed/truncated JSON-like strings fail closed without leaking secrets or non-string pins.
  const malformedRaw = toolCalls.formatRawToolItem({
    input: '{"apiKey": "sk-truncated-secret", "pin": 9876, "token": "tok-truncated',
  });
  assert.doesNotMatch(malformedRaw, /sk-truncated-secret/);
  assert.doesNotMatch(malformedRaw, /9876/);
  assert.doesNotMatch(malformedRaw, /tok-truncated/);
  assert.match(malformedRaw, /\[omitted: embedded JSON\]/);

  // Oversized JSON-like strings fail closed without leaking secrets or parsing huge payloads.
  const hugeJson = `{"secret": 999888, "pad": "${"hello world ".repeat(25_000)}"}`;
  const hugeJsonRaw = toolCalls.formatRawToolItem({ input: hugeJson });
  assert.doesNotMatch(hugeJsonRaw, /999888/);
  assert.match(hugeJsonRaw, /\[omitted: unparsed JSON payload\]/);

  // Deeply nested JSON strings exceeding RAW_DEPTH_LIMIT fail closed as well.
  const deepObj: Record<string, unknown> = { a: { b: { c: { d: { e: { f: { g: { h: '{"password": "deep-secret"}' } } } } } } } };
  const deepRaw = toolCalls.formatRawToolItem(deepObj);
  assert.doesNotMatch(deepRaw, /deep-secret/);

  // Wide objects stop iterating keys at RAW_KEY_LIMIT without eagerly reading all values via Object.entries.
  let wideGetterReads = 0;
  const wideObj: Record<string, unknown> = {};
  for (let i = 0; i < 200; i++) {
    Object.defineProperty(wideObj, `k${i}`, {
      enumerable: true,
      get() {
        wideGetterReads++;
        return `v${i}`;
      },
    });
  }
  const wideRaw = toolCalls.formatRawToolItem(wideObj);
  assert.ok(wideGetterReads <= 80, `wide object stopped reading keys at RAW_KEY_LIMIT (read ${wideGetterReads})`);
  assert.match(wideRaw, /truncated/);

  // 3. Budget enforced DURING traversal: huge objects stop being walked early.
  let visited = 0;
  const hugePayload: Record<string, unknown> = {
    id: "big-1",
    dataUrl: `data:image/png;base64,${"A".repeat(2_000)}`,
  };
  const proseChunk = "verified tool output line with spaces and punctuation; ".repeat(65);
  const lazyArray: unknown[] = [];
  for (let i = 0; i < 40; i++) {
    const entry: Record<string, unknown> = { idx: i };
    Object.defineProperty(entry, "text", {
      enumerable: true,
      get() {
        visited++;
        return proseChunk;
      },
    });
    lazyArray.push(entry);
  }
  hugePayload.nested = lazyArray;

  const bounded = toolCalls.formatRawToolItem(hugePayload, 12_000);
  assert.ok(bounded.length <= 12_200, "raw log respects budget");
  assert.ok(visited < 10, `traversal stopped early once budget was exhausted (visited ${visited} entries)`);
  assert.match(bounded, /image\/png data · \d+ characters omitted/);
  assert.match(bounded, /raw log truncated/);

  // 4. Cached summaries preserve memoized references across buildEntries + stableEntries.
  const item = makeItem("dynamic_tool", {
    id: "memo-1",
    ordinal: 1,
    toolName: "read_file",
    input: { path: "/repo/src/index.ts" },
  });
  const first = toolCalls.toToolCallSummary(item, "/repo");
  const second = toolCalls.toToolCallSummary(item, "/repo");
  assert.equal(first, second, "unchanged item reuses exact ToolCallSummary object reference");

  const prev = buildEntries([item], ctx);
  const next = stableEntries(prev, buildEntries([item], ctx));
  assert.equal(next, prev, "stableEntries preserves exact array identity for unchanged tool groups");
});

test("buildEntries routes tool_call, mcp_tool_call, preview screenshots, and read outputs cleanly into verifiable tool groups", async () => {
  const items = [
    makeItem("tool_call", {
      id: "tc-read",
      ordinal: 1,
      toolName: "read_file",
      input: { path: "/repo/site/wuhoo.js" },
      output: "export const greeting = 'hello';\n",
    }),
    makeItem("mcp_tool_call", {
      id: "mcp-1",
      ordinal: 2,
      toolName: "mcp__github__list_issues",
      input: { state: "open" },
      output: { content: [{ type: "text", text: "#402 Readable tool activity" }] },
    }),
    makeItem("mcp_tool_call", {
      id: "mcp-vault",
      ordinal: 3,
      toolName: "vault_save_login",
      status: "failed",
      input: { password: "secret" },
    }),
    makeItem("dynamic_tool", {
      id: "shot-1",
      ordinal: 4,
      toolName: "preview_screenshot",
      input: { url: "https://example.com" },
      outputImages: [{ type: "image" }],
    }),
  ];

  const entries = buildEntries(items, ctx).filter((e: { kind: string }) => e.kind !== "date");
  assert.equal(entries.some((e: { kind: string }) => e.kind === "unknown"), false, "tool_call and mcp_tool_call are never dropped to unknown");

  // Preview screenshot emits both the inline image card and a verifiable tool-group row.
  assert.equal(entries.filter((e: { kind: string }) => e.kind === "image").length, 1);
  const allCalls = entries
    .filter((e: { kind: string }) => e.kind === "tool-group")
    .flatMap((g: { calls: any[] }) => g.calls);
  assert.deepEqual(
    allCalls.map((c: { id: string }) => c.id),
    ["tc-read", "mcp-1", "shot-1"],
    "tool_call, mcp_tool_call, and preview_screenshot appear in tool groups while vault tools stay excluded",
  );

  // Expanded read_file row shows its extracted text output in the normal preview.
  const firstGroup = entries.find((e: { kind: string }) => e.kind === "tool-group");
  await renderGroup(firstGroup);
  await click(host.querySelector(".tool-group-trigger"));
  const readRow = host.querySelector<HTMLElement>('[data-tool-id="tc-read"]')!;
  await click(readRow.querySelector(".tool-row-trigger"));
  assert.equal(readRow.querySelector(".tool-shell-output")?.textContent, "export const greeting = 'hello';");
});

test("dynamic command tools preserve item.command and unclipped distinct input.script in its own full code block", async () => {
  const longScript = `set -euo pipefail\n${"echo script-step-line\n".repeat(150)}echo script-end`;
  assert.ok(longScript.length > 2_000);

  const fromItemCommand = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", {
      id: "dyn-cmd-1",
      toolName: "run_command",
      title: "Run command",
      command: "npm run typecheck",
      input: { script: longScript },
    }),
    "/repo",
  );
  assert.equal(fromItemCommand?.command, "npm run typecheck");
  assert.equal(fromItemCommand?.script, longScript, "distinct script is preserved in full without 2,000-char clipping");
  assert.equal(fromItemCommand?.label, "Ran npm run typecheck");
  assert.equal(fromItemCommand?.input, undefined, "script is not duplicated into clipped metadata");

  // Component renders both full Command and full Script code blocks.
  await renderGroup({
    kind: "tool-group",
    id: "tg-script",
    runId: "run-1",
    calls: [fromItemCommand],
  });
  await click(host.querySelector(".tool-group-trigger"));
  const blocks = [...host.querySelectorAll<HTMLElement>(".tool-command-block")].map((el) => el.textContent);
  assert.deepEqual(blocks, ["npm run typecheck", longScript]);
  assert.ok(host.querySelector('[data-command-kind="script"] .tool-copy-btn'));

  const fromInputScript = toolCalls.toToolCallSummary(
    makeItem("dynamic_tool", {
      id: "dyn-cmd-2",
      toolName: "bash",
      title: "Shell",
      input: { script: "set -euo pipefail\necho hello", cwd: "/repo" },
    }),
    "/repo",
  );
  assert.equal(fromInputScript?.command, "set -euo pipefail\necho hello");
  assert.equal(fromInputScript?.script, undefined);
  assert.equal(fromInputScript?.label, "Ran set -euo pipefail …");
  assert.deepEqual(fromInputScript?.input, [{ name: "cwd", value: "/repo" }]);
});

const parsed = (diff: string) => toolCalls.parseDiffLines(diff).map((line: { kind: string; text: string }) => `${line.kind}:${line.text}`);

test("edits to lines that look like diff file headers keep both sides and count them", () => {
  const cases = [
    { name: "SQL comment", before: "-- old comment", after: "-- new comment", lines: ["--- old comment", "+-- new comment"] },
    { name: "SQL comment to increment", before: "-- old", after: "++ new", lines: ["--- old", "+++ new"] },
    { name: "comment that reads like a path", before: "-- a/schema.sql", after: "++ b/schema.sql", lines: ["--- a/schema.sql", "+++ b/schema.sql"] },
  ];
  for (const { name, before, after, lines } of cases) {
    const calls = [
      toolCalls.toToolCallSummary(makeItem("dynamic_tool", { toolName: "Edit", input: { file_path: "/repo/q.sql", old_string: before, new_string: after } }), "/repo"),
      toolCalls.toToolCallSummary(makeItem("file_change", { fileName: "/repo/q.sql", oldStr: before, newStr: after }), "/repo"),
      toolCalls.toToolCallSummary(makeItem("file_change", { fileName: "/repo/q.sql", diffStr: `--- a/q.sql\r\n+++ b/q.sql\r\n@@ -1 +1 @@\r\n${lines.join("\r\n")}\r\n` }), "/repo"),
    ];
    for (const call of calls) {
      assert.deepEqual(parsed(call.diff).slice(1), [`del:${lines[0]}`, `add:${lines[1]}`], name);
      assert.deepEqual([call.additions, call.deletions], [1, 1], name);
    }
  }
});

test("multi-file diffs drop file headers but keep lines inside hunks that look like them", () => {
  const first = ["--- a/one.sql", "+++ b/one.sql", "@@ -1,3 +1,3 @@", " select 1;", "--- old", "+++ new", " select 2;"];
  const second = ["--- a/two.sql", "+++ b/two.sql", "@@ -4 +4 @@ -- section", "--- before", "+-- after"];
  const expected = [
    "hunk:@@ -1,3 +1,3 @@", "ctx: select 1;", "del:--- old", "add:+++ new", "ctx: select 2;",
    "hunk:@@ -4 +4 @@ -- section", "del:--- before", "add:+-- after",
  ];
  const git = [
    "diff --git a/one.sql b/one.sql", "index 1111111..2222222 100644", ...first,
    "diff --git a/old.sql b/two.sql", "old mode 100644", "new mode 100755", "similarity index 90%", "rename from old.sql", "rename to two.sql", "index 3333333..4444444", ...second,
  ];
  const expectedGit = [
    "hunk:@@ -1,3 +1,3 @@", "ctx: select 1;", "del:--- old", "add:+++ new", "ctx: select 2;",
    "ctx:old mode 100644", "ctx:new mode 100755", "ctx:similarity index 90%", "ctx:rename from old.sql", "ctx:rename to two.sql",
    "hunk:@@ -4 +4 @@ -- section", "del:--- before", "add:+-- after",
  ];
  for (const [name, diff, want] of [["bare", [...first, ...second], expected], ["git", git, expectedGit]] as const) {
    assert.deepEqual(parsed(diff.join("\n")), want, name);
    assert.deepEqual(parsed(`${diff.join("\r\n")}\r\n`), want, `${name} with CRLF`);
    assert.deepEqual(toolCalls.countDiffChanges(diff.join("\n")), { additions: 2, deletions: 2 }, name);
  }
  // Rename-only and mode-only diffs keep their metadata lines so the preview is not blank.
  assert.deepEqual(parsed("diff --git a/old.ts b/new.ts\nsimilarity index 100%\nrename from old.ts\nrename to new.ts"), [
    "ctx:similarity index 100%", "ctx:rename from old.ts", "ctx:rename to new.ts",
  ]);
  assert.deepEqual(parsed("diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755"), [
    "ctx:old mode 100644", "ctx:new mode 100755",
  ]);
  // Paths without a/ and b/ (git's noprefix, plain diff -u) are recognized by the hunk that follows.
  assert.deepEqual(parsed([...first, ...second].join("\n").replace(/ [ab]\//g, " ")), expected);
});

test("hunk line counts decide where file headers can start", () => {
  // Added and deleted files, with the missing-newline marker between two files.
  assert.deepEqual(parsed([
    "--- /dev/null", "+++ b/new.md", "@@ -0,0 +1,2 @@", "+++ title", "+body", "\\ No newline at end of file",
    "--- a/gone.md", "+++ /dev/null", "@@ -1,2 +0,0 @@", "--- title", "-body",
  ].join("\n")), [
    "hunk:@@ -0,0 +1,2 @@", "add:+++ title", "add:+body", "ctx:\\ No newline at end of file",
    "hunk:@@ -1,2 +0,0 @@", "del:--- title", "del:-body",
  ]);
  // The marker takes no line from either side, and a blank context line may have lost its space.
  assert.deepEqual(parsed([
    "@@ -1,2 +1,2 @@", "", "--- old", "\\ No newline at end of file", "+++ new", "\\ No newline at end of file",
    "--- a/b.sql", "+++ b/b.sql", "@@ -1 +1 @@", "-x", "+y",
  ].join("\n")), [
    "hunk:@@ -1,2 +1,2 @@", "ctx:", "del:--- old", "ctx:\\ No newline at end of file", "add:+++ new", "ctx:\\ No newline at end of file",
    "hunk:@@ -1 +1 @@", "del:-x", "add:+y",
  ]);
  // A cut-off hunk does not swallow the next file's headers.
  assert.deepEqual(parsed("@@ -1,9 +1,9 @@\n-x\ndiff --git a/b b/b\nindex 1..2\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n--- p\n+++ q"), [
    "hunk:@@ -1,9 +1,9 @@", "del:-x", "hunk:@@ -1 +1 @@", "del:--- p", "add:+++ q",
  ]);
});

test("diffs without numbered hunks keep header-shaped lines and drop real file headers", () => {
  assert.deepEqual(parsed("--- old\n+++ new"), ["del:--- old", "add:+++ new"]);
  assert.deepEqual(parsed("--- only a deletion"), ["del:--- only a deletion"]);
  assert.deepEqual(parsed("+++ only an addition"), ["add:+++ only an addition"]);
  assert.deepEqual(parsed("--- a/q.sql\n+++ b/q.sql\n--- old\n+++ new"), ["del:--- old", "add:+++ new"]);
  assert.deepEqual(parsed("diff --git a/q.sql b/q.sql\n--- q.sql\n+++ q.sql\n--- old\n+++ new"), ["del:--- old", "add:+++ new"]);
  assert.deepEqual(parsed("--- q.sql\n+++ q.sql\n@@\n-x\n+y"), ["hunk:@@", "del:-x", "add:+y"]);
  // apply_patch separates hunks with a bare @@ and never uses ---/+++ file headers inside an Update File block.
  assert.deepEqual(parsed("@@\n--- old\n+++ new\n@@ select\n-x\n+y"), ["hunk:@@", "del:--- old", "add:+++ new", "hunk:@@ select", "del:-x", "add:+y"]);
  assert.deepEqual(parsed("*** Begin Patch\n*** Update File: q.sql\n@@\n--- a/q.sql\n+++ b/q.sql\n*** End Patch"), [
    "ctx:*** Begin Patch", "ctx:*** Update File: q.sql", "hunk:@@", "del:--- a/q.sql", "add:+++ b/q.sql", "ctx:*** End Patch",
  ]);
  assert.deepEqual(toolCalls.countDiffChanges("*** Begin Patch\n*** Update File: q.sql\n@@\n--- a/q.sql\n+++ b/q.sql\n*** End Patch"), { additions: 1, deletions: 1 });
});

test("change badges and the expanded diff show edited lines that look like file headers", async () => {
  const entries = buildEntries(
    [
      makeItem("dynamic_tool", { id: "sql-edit", ordinal: 1, toolName: "Edit", input: { file_path: "/repo/q.sql", old_string: "-- old comment", new_string: "-- new comment" } }),
      makeItem("file_change", { id: "sql-diff", ordinal: 2, fileName: "/repo/r.sql", diffStr: "--- a/r.sql\n+++ b/r.sql\n@@ -1 +1 @@\n--- old\n+++ new" }),
    ],
    ctx,
  );
  await renderGroup(entries.find((entry: { kind: string }) => entry.kind === "tool-group"));
  const trigger = host.querySelector(".tool-group-trigger");
  assert.equal(trigger?.querySelector(".tool-group-diff-stats")?.getAttribute("aria-label"), "2 additions, 2 deletions");
  await click(trigger);
  for (const [id, removed, added] of [["sql-edit", "--- old comment", "+-- new comment"], ["sql-diff", "--- old", "+++ new"]]) {
    const row = host.querySelector(`[data-tool-id="${id}"]`)!;
    assert.equal(row.querySelector(".tool-stat-add")?.textContent, "+1");
    assert.equal(row.querySelector(".tool-stat-del")?.textContent, "-1");
    assert.deepEqual([...row.querySelectorAll('[data-diff-kind="del"]')].map((el) => el.textContent), [removed]);
    assert.deepEqual([...row.querySelectorAll('[data-diff-kind="add"]')].map((el) => el.textContent), [added]);
  }
});
