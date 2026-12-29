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
const window = domWindow(new Window({ url: "http://chat-activity.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IntersectionObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof IntersectionObserver;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  root: fileURLToPath(new URL("..", import.meta.url)),
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "chat-activity-test-entry",
      resolveId: (id) => (id.endsWith("virtual:chat-activity-tests") ? "\0chat-activity-tests" : undefined),
      load: (id) =>
        id === "\0chat-activity-tests"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export { ChatActivityLine } from ${JSON.stringify(`${src}components/ChatActivity.tsx`)};
            export { describeActivity, withBackground } from ${JSON.stringify(`${src}lib/transcript.ts`)};`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:chat-activity-tests", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-chat-activity-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, ChatActivityLine, describeActivity, withBackground } = await import(pathToFileURL(file).href);
after(async () => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

let root: any;
let host: HTMLElement;
beforeEach(() => {
  localStorage.clear();
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

const click = async (el: Element | null) => {
  assert.ok(el, "expected interactive element");
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
};

const look = {
  shape: "sphere",
  color: "teal",
  picture: undefined,
  petdex: undefined,
  animation: undefined,
};

test("describeActivity prefers string input/command/script over generic title and preserves unclipped title-only commands (>2k chars)", () => {
  const longCommand = `echo start\n${"flag --arg=value ".repeat(1_200)}\necho end`;
  const longTitleCommand = `git log ${"--grep=pattern ".repeat(200)}--stat`;
  assert.ok(longCommand.length > 16_000);
  assert.ok(longTitleCommand.length > 2_000);
  const run = { id: "run-1", ordinal: 1, status: "running", startedAt: "2026-12-08T10:00:00Z" };
  const items = [
    {
      id: "cmd-1",
      runId: "run-1",
      ordinal: 1,
      type: "command_execution",
      status: "running",
      title: "Run command",
      command: longCommand,
      updatedAt: "2026-12-08T10:00:01Z",
    },
    {
      id: "dyn-str-1",
      runId: "run-1",
      ordinal: 2,
      type: "dynamic_tool",
      toolName: "run_command",
      status: "running",
      title: "Run command",
      input: "git status --porcelain",
      updatedAt: "2026-12-08T10:00:02Z",
    },
    {
      id: "title-only-1",
      runId: "run-1",
      ordinal: 3,
      type: "command_execution",
      status: "running",
      title: longTitleCommand,
      input: { path: "/repo" },
      updatedAt: "2026-12-08T10:00:03Z",
    },
    {
      id: "script-1",
      runId: "run-1",
      ordinal: 4,
      type: "dynamic_tool",
      toolName: "bash",
      status: "running",
      title: "Shell",
      input: { script: "set -e\necho from-script" },
      updatedAt: "2026-12-08T10:00:04Z",
    },
    {
      id: "read-1",
      runId: "run-1",
      ordinal: 5,
      type: "mcp_tool_call",
      toolName: "read_file",
      status: "completed",
      title: "Read file",
      input: { path: "/repo/web/src/components/deeply/nested/ToolCallGroup.tsx" },
      updatedAt: "2026-12-08T10:00:05Z",
    },
    {
      id: "read-str-1",
      runId: "run-1",
      ordinal: 6,
      type: "dynamic_tool",
      toolName: "read_file",
      status: "completed",
      title: "Read file",
      input: "src/config.ts",
      updatedAt: "2026-12-08T10:00:06Z",
    },
  ];

  const verbose = describeActivity({ items, run, toolDetails: true });
  assert.equal(verbose?.steps[0].detail, longCommand, "full recorded command is never clipped at 16k chars");
  assert.equal(verbose?.steps[1].detail, "git status --porcelain", "dynamic command tool prefers string input over generic title");
  assert.equal(verbose?.steps[2].detail, longTitleCommand, "command_execution keeps title ahead of input.path and does not clip at 2,000 chars");
  assert.equal(verbose?.steps[3].detail, "set -e\necho from-script", "input.script is preserved over generic title");
  assert.equal(verbose?.steps[4].detail, "/repo/web/src/components/deeply/nested/ToolCallGroup.tsx");
  assert.equal(verbose?.steps[5].detail, "src/config.ts", "non-command tool prefers plain-string input over generic title");

  const quiet = describeActivity({ items, run, toolDetails: false });
  assert.equal(quiet?.steps[0].detail, null, "tool details stay hidden when toolDetails is false");
});

test("ChatActivityLine lets long step details and helper progress expand instead of permanently clipping them, and surfaces background work", async () => {
  const longCommand =
    "node --test --test-concurrency=1 --test-timeout=120000 web/tests/tool-call-group.test.mts web/tests/chat-activity.test.mts";
  const longProgress =
    "Checking all 14 files in web/src/components and verifying every screenshot thumbnail and raw tool log payload";

  const run = { id: "run-1", ordinal: 1, status: "running", startedAt: "2026-12-08T10:00:00Z" };
  const items = [
    {
      id: "cmd-long",
      runId: "run-1",
      ordinal: 1,
      type: "command_execution",
      status: "running",
      title: null,
      command: longCommand,
      updatedAt: "2026-12-08T10:00:01Z",
    },
    {
      id: "helper-1",
      runId: "run-1",
      ordinal: 2,
      type: "subagent",
      subagentId: "agent-verify",
      status: "running",
      title: "Verifier helper",
      progress: longProgress,
      updatedAt: "2026-12-08T10:00:02Z",
    },
  ];
  const activity = withBackground(describeActivity({ items, run, toolDetails: true }), true);

  await act(async () => {
    root.render(h(ChatActivityLine, { ...look, threadId: null, activity, live: true }));
  });

  await click(host.querySelector(".chat-activity-toggle"));
  const details = host.querySelector<HTMLElement>(".chat-activity-details")!;
  assert.ok(details);

  const toggles = [...details.querySelectorAll<HTMLButtonElement>(".chat-activity-detail-toggle")];
  assert.equal(toggles.length, 2, "both long step detail and long helper progress render expandable toggles");
  assert.equal(toggles[0].textContent, longCommand);
  assert.equal(toggles[0].getAttribute("aria-expanded"), "false");
  assert.equal(toggles[0].classList.contains("is-expanded"), false);

  await click(toggles[0]);
  assert.equal(toggles[0].getAttribute("aria-expanded"), "true");
  assert.equal(toggles[0].classList.contains("is-expanded"), true);

  assert.equal(toggles[1].textContent, longProgress);
  await click(toggles[1]);
  assert.equal(toggles[1].getAttribute("aria-expanded"), "true");

  // Background work section is clearly surfaced.
  const bgSection = details.querySelector(".chat-activity-background");
  assert.ok(bgSection, "background activity section is visible");
  assert.match(bgSection.textContent ?? "", /Background work is still running/);

  // Background-only phase (no active run, no helpers) still shows a clear background note when expanded.
  const bgOnly = withBackground(null, true);
  await act(async () => {
    root.render(h(ChatActivityLine, { ...look, threadId: null, activity: bgOnly, live: true }));
  });
  const bgDetails = host.querySelector<HTMLElement>(".chat-activity-details")!;
  assert.ok(bgDetails.querySelector(".chat-activity-background"), "background-only activity details are never empty");
  assert.match(bgDetails.textContent ?? "", /Background work is still running/);

  // Verify CSS allows wrapping for short details and pre-wrap + scroll when expanded.
  const css = await readFile(new URL("../src/components/ChatActivity.css", import.meta.url), "utf8");
  assert.match(css, /\.chat-activity-detail\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(css, /\.chat-activity-detail-toggle\.is-expanded\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/s);
});

test("live and waiting activity keep a solid label and a visible disclosure control", async () => {
  const style = document.createElement("style");
  style.textContent = ".chat-activity { --fg: #1c1c1c; --fg-muted: #888888; }\n" +
    await readFile(join(src, "styles/base.css"), "utf8") +
    await readFile(join(src, "components/ChatActivity.css"), "utf8");
  host.before(style);
  const run = { id: "run", ordinal: 1, status: "running", startedAt: "2026-12-08T10:00:00Z" };
  const working = describeActivity({ items: [], run });
  for (const activity of [working, { ...working, phase: "waiting-user", key: "chat.status.waiting" }]) {
    await act(async () => root.render(h(ChatActivityLine, { ...look, threadId: null, activity, live: true })));
    const label = window.getComputedStyle(host.querySelector(".chat-activity-label")!);
    assert.equal(label.color, window.getComputedStyle(host.querySelector(".chat-activity")!).getPropertyValue("--fg"));
    assert.ok(parseFloat(label.fontSize) >= 14);
    assert.ok(Number(host.querySelector(".chat-activity-chevron")!.getAttribute("width")) >= 16);
  }
});
