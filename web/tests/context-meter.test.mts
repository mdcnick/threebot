import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const win = domWindow(new Window({ url: "http://context-meter.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Event", "PointerEvent", "KeyboardEvent", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: win[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "context-meter-test",
    resolveId: (id) => id.endsWith("virtual:context-meter") ? "\0context-meter" : undefined,
    load: (id) => id === "\0context-meter" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { I18nProvider } from ${JSON.stringify(join(src, "i18n/index.tsx"))};
      export { default as zhCN } from ${JSON.stringify(join(src, "../../shared/i18n/locales/zh-CN.mts"))};
      export * from ${JSON.stringify(join(src, "components/ContextMeter.tsx"))};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:context-meter", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "context-meter-test-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const mod = await import(pathToFileURL(file).href);
const {
  createElement: h,
  act,
  createRoot,
  I18nProvider,
  zhCN,
  ContextMeter,
  evaluateContextUsage,
} = mod;

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await win.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

async function render(node: unknown) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

test("evaluateContextUsage classifies <60% neutral, 60-80% amber, and >80% red", () => {
  const low = evaluateContextUsage(59_000, 100_000);
  assert.equal(low.tone, "neutral");
  assert.equal(low.percent, 59);
  assert.equal(low.remainingTokens, 41_000);
  assert.equal(low.summaryLabel, "Context usage: 59.0k / 100k tokens (59%)");

  const boundaryAmberLow = evaluateContextUsage(60_000, 100_000);
  assert.equal(boundaryAmberLow.tone, "amber");
  assert.equal(boundaryAmberLow.percent, 60);

  const boundaryAmberHigh = evaluateContextUsage(80_000, 100_000);
  assert.equal(boundaryAmberHigh.tone, "amber");
  assert.equal(boundaryAmberHigh.percent, 80);

  const high = evaluateContextUsage(81_000, 100_000);
  assert.equal(high.tone, "red");
  assert.equal(high.percent, 81);

  const overflow = evaluateContextUsage(240_000, 200_000);
  assert.equal(overflow.tone, "red");
  assert.equal(overflow.percent, 100);
  assert.equal(overflow.clampedRatio, 1);
  assert.equal(overflow.remainingTokens, 0);

  const zeroMax = evaluateContextUsage(500, 0);
  assert.equal(zeroMax.tone, "neutral");
  assert.equal(zeroMax.summaryLabel, "Context usage unavailable");
});

test("ContextMeter renders SVG ring with accurate tone, aria-label, and opens a plain popover", async () => {
  const view = await render(
    h(ContextMeter, {
      usage: {
        usedTokens: 130_000,
        maxTokens: 200_000,
        breakdown: { system: 10_000, input: 70_000, cached: 40_000, output: 10_000 },
      },
      onCompact: () => {},
      onStartFresh: () => {},
    }),
  );
  try {
    const trigger = view.container.querySelector<HTMLButtonElement>("[data-context-meter]");
    assert.ok(trigger);
    assert.equal(trigger.getAttribute("data-context-tone"), "amber");
    assert.equal(trigger.getAttribute("data-context-percent"), "65");
    assert.equal(trigger.getAttribute("aria-label"), "Context usage: 130k / 200k tokens (65%)");
    assert.equal(trigger.getAttribute("title"), "Context usage: 130k / 200k tokens (65%)");

    const progress = trigger.querySelector("[data-ring-progress]");
    assert.ok(progress, "SVG progress circle rendered");
    const dasharray = Number(progress.getAttribute("stroke-dasharray"));
    const dashoffset = Number(progress.getAttribute("stroke-dashoffset"));
    assert.ok(dasharray > 0 && Math.abs(dashoffset - dasharray * 0.35) < 0.5, "arc length matches 65%");

    // Popover closed initially
    assert.equal(view.container.querySelector("[role='dialog']"), null);

    // Click to open popover
    await act(async () => { trigger.click(); });
    const dialog = view.container.querySelector("[role='dialog']");
    assert.ok(dialog);
    const text = dialog.textContent ?? "";
    assert.match(text, /65%/);
    assert.match(text, /130k of 200k used/);
    // No IDE internals: no token breakdown, slash command or continuation markup.
    assert.doesNotMatch(text, /System|Cached|\/compact|continued-from/);
  } finally {
    await view.unmount();
  }
});

test("Compact and Start fresh actions trigger callbacks with expected payloads and handle errors", async () => {
  let compactCalls = 0;
  const freshArgs: unknown[][] = [];

  const view = await render(
    h(ContextMeter, {
      usage: { usedTokens: 170_000, maxTokens: 200_000 },
      onCompact: async () => { compactCalls += 1; },
      onStartFresh: async (...args: unknown[]) => { freshArgs.push(args); },
    }),
  );
  try {
    const trigger = view.container.querySelector<HTMLButtonElement>("[data-context-meter]")!;
    assert.equal(trigger.getAttribute("data-context-tone"), "red");

    await act(async () => { trigger.click(); });
    const compactBtn = view.container.querySelector<HTMLButtonElement>("[data-context-action='compact']")!;
    await act(async () => { compactBtn.click(); });
    assert.equal(compactCalls, 1);
    assert.equal(view.container.querySelector("[role='dialog']"), null, "popover closes after compact");

    await act(async () => { trigger.click(); });
    const freshBtn = view.container.querySelector<HTMLButtonElement>("[data-context-action='start-fresh']")!;
    await act(async () => { freshBtn.click(); });
    assert.deepEqual(freshArgs, [[]], "Start fresh carries no message payload");
    assert.equal(view.container.querySelector("[role='dialog']"), null, "popover closes after start fresh");
  } finally {
    await view.unmount();
  }

  // Verify Escape closes the popover and errors show role="alert"
  const failing = await render(
    h(ContextMeter, {
      usage: { usedTokens: 20_000, maxTokens: 200_000 },
      onCompact: async () => { throw new Error("boom"); },
    }),
  );
  try {
    const trigger = failing.container.querySelector<HTMLButtonElement>("[data-context-meter]")!;
    assert.equal(trigger.getAttribute("data-context-tone"), "neutral");
    await act(async () => { trigger.click(); });
    const compactBtn = failing.container.querySelector<HTMLButtonElement>("[data-context-action='compact']")!;
    await act(async () => { compactBtn.click(); });
    const alert = failing.container.querySelector("[role='alert']");
    assert.ok(alert);
    assert.match(alert.textContent ?? "", /Couldn't compact context/);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    assert.equal(failing.container.querySelector("[role='dialog']"), null);
  } finally {
    await failing.unmount();
  }
});

test("ContextMeter renders localized zh-CN strings when wrapped in I18nProvider", async () => {
  const view = await render(
    h(
      I18nProvider,
      { initialLocale: "zh-CN", persist: false, syncDocument: false, loaders: { "zh-CN": async () => zhCN } },
      h(ContextMeter, {
        usage: { usedTokens: 130_000, maxTokens: 200_000 },
        onCompact: () => {},
        onStartFresh: () => {},
      }),
    ),
  );
  try {
    await act(async () => { await Promise.resolve(); });
    const trigger = view.container.querySelector<HTMLButtonElement>("[data-context-meter]")!;
    assert.equal(trigger.getAttribute("aria-label"), "上下文用量：130k / 200k 个 token（65%）");
    await act(async () => { trigger.click(); });
    const dialog = view.container.querySelector("[role='dialog']")!;
    assert.equal(dialog.getAttribute("aria-label"), "上下文窗口使用情况");
    const text = dialog.textContent ?? "";
    assert.match(text, /上下文窗口/);
    assert.match(text, /已用 130k \/ 200k/);
    assert.match(text, /压缩/);
    assert.match(text, /重新开始/);
  } finally {
    await view.unmount();
  }
});
