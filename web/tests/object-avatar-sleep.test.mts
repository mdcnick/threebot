import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { contrast, parseHex, SIDEBARS, toHex } from "../../shared/avatar-color.mts";
import { domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
} as typeof MessageChannel;

const win = domWindow(new Window({ url: "http://object-avatar-sleep.test" }));
const winRecord = win as unknown as Record<string, unknown>;
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "CustomEvent", "localStorage", "matchMedia", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: typeof winRecord[key] === "function" ? (winRecord[key] as Function).bind(win) : winRecord[key],
  });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await (await import("./support.mts")).buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "object-avatar-sleep-test",
    resolveId: (id) => id.endsWith("virtual:object-avatar-sleep-test") ? "\0object-avatar-sleep-test" : undefined,
    load: (id) => id === "\0object-avatar-sleep-test"
      ? `export { createElement, act } from "react"; export { createRoot } from "react-dom/client"; export { ObjectAvatar } from ${JSON.stringify(`${src}components/ObjectAvatar.tsx`)}; export { OBJECT_AVATARS, isLegacyDefinition, loadLegacyValidator, safeDefinition } from ${JSON.stringify(`${src}lib/objectAvatars.ts`)};`
      : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:object-avatar-sleep-test", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "object-avatar-sleep-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, ObjectAvatar, OBJECT_AVATARS, isLegacyDefinition, loadLegacyValidator, safeDefinition } = await import(pathToFileURL(file).href);

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await win.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const ghost = OBJECT_AVATARS[0];

async function renderObject(props: Record<string, unknown>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(h(ObjectAvatar, { definition: ghost, color: "teal", ...props }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 20)));
  });
  const rootEl = host.querySelector("[data-object-state]");
  const bodyEl = host.querySelector(".object-avatar-body");
  const zzzEl = host.querySelector('[data-sleep-indicator="zzz"]');
  const mountedHost = host.querySelector(".peer");
  const snapshot = {
    objectState: rootEl?.getAttribute("data-object-state"),
    motion: rootEl?.getAttribute("data-object-motion"),
    bodyClasses: [...(bodyEl?.classList ?? [])],
    hasZzz: !!zzzEl,
    zzzLive: !!zzzEl?.classList.contains("object-avatar-zzz-live"),
    zzzPaths: zzzEl ? zzzEl.querySelectorAll("path").length : 0,
    zzzPathInfo: zzzEl ? [...zzzEl.querySelectorAll("path")].map((p) => ({
      d: p.getAttribute("d") ?? "",
      stroke: p.getAttribute("stroke") ?? "",
      strokeWidth: Number(p.getAttribute("stroke-width")),
      opacity: Number(p.getAttribute("opacity")),
    })) : [],
    mountedHtml: mountedHost?.innerHTML ?? "",
  };
  await act(async () => { root.unmount(); });
  host.remove();
  return snapshot;
}

test("ObjectAvatar renders sleeping indicator and distinct closed-eye pose at small sizes (36, 44, 52) without live canvas repaints", async () => {
  for (const size of [36, 44, 52]) {
    const idle = await renderObject({ size, state: "idle" });
    const drowsy = await renderObject({ size, state: "drowsy" });
    const sleeping = await renderObject({ size, state: "sleeping" });

    assert.equal(idle.objectState, "idle");
    assert.equal(idle.hasZzz, false);
    assert.equal(idle.bodyClasses.includes("object-avatar-sleeping-live"), false);
    assert.equal(idle.bodyClasses.includes("object-avatar-drowsy-live"), false);

    assert.equal(drowsy.objectState, "drowsy");
    assert.equal(drowsy.motion, "live");
    assert.equal(drowsy.hasZzz, false);
    assert.ok(drowsy.bodyClasses.includes("object-avatar-drowsy"), `${size}px drowsy has drowsy class`);
    assert.ok(drowsy.bodyClasses.includes("object-avatar-drowsy-live"), `${size}px drowsy uses lightweight CSS breathing`);

    assert.equal(sleeping.objectState, "sleeping");
    assert.equal(sleeping.motion, "live");
    assert.equal(sleeping.hasZzz, true, `${size}px sleeping shows Zzz indicator`);
    assert.equal(sleeping.zzzLive, true, `${size}px sleeping animates Zzz`);
    assert.equal(sleeping.zzzPaths, 3, `${size}px sleeping renders 3 Z strokes`);
    assert.ok(sleeping.bodyClasses.includes("object-avatar-sleeping"), `${size}px sleeping has sleeping class`);
    assert.ok(sleeping.bodyClasses.includes("object-avatar-sleeping-live"), `${size}px sleeping uses lightweight CSS breathing`);

    // Still SVG rendered by open-bot-avatar below LIVE_FROM reflects each distinct pose.
    assert.match(sleeping.mountedHtml, /<svg\b/, `${size}px sleeping stays a static SVG (no live canvas loop)`);
    assert.notEqual(sleeping.mountedHtml, idle.mountedHtml, `${size}px sleeping SVG differs from idle`);
    assert.notEqual(drowsy.mountedHtml, idle.mountedHtml, `${size}px drowsy SVG differs from idle`);
    assert.notEqual(sleeping.mountedHtml, drowsy.mountedHtml, `${size}px sleeping SVG differs from drowsy`);
  }
});

test("ObjectAvatar renders sleeping and drowsy states at large sizes (64px+) with Zzz overlay and without double CSS breathing", async () => {
  const sleeping = await renderObject({ size: 64, state: "sleeping" });
  assert.equal(sleeping.objectState, "sleeping");
  assert.equal(sleeping.motion, "live");
  assert.equal(sleeping.hasZzz, true);
  assert.equal(sleeping.zzzLive, true);
  assert.equal(sleeping.zzzPaths, 3);
  assert.ok(sleeping.bodyClasses.includes("object-avatar-sleeping"));
  assert.equal(sleeping.bodyClasses.includes("object-avatar-sleeping-live"), false, "live >=56px relies on open-bot-avatar breathing instead of double-animating CSS");

  const drowsy = await renderObject({ size: 96, state: "drowsy" });
  assert.equal(drowsy.objectState, "drowsy");
  assert.equal(drowsy.motion, "live");
  assert.equal(drowsy.hasZzz, false);
  assert.ok(drowsy.bodyClasses.includes("object-avatar-drowsy"));
  assert.equal(drowsy.bodyClasses.includes("object-avatar-drowsy-live"), false);
});

test("ObjectAvatar respects still={true} and prefers-reduced-motion with a clean static sleeping look", async () => {
  for (const size of [36, 64]) {
    const stillSleep = await renderObject({ size, state: "sleeping", still: true });
    assert.equal(stillSleep.objectState, "sleeping");
    assert.equal(stillSleep.motion, "still");
    assert.equal(stillSleep.hasZzz, true, "static sleeping avatar still shows resting Zzz");
    assert.equal(stillSleep.zzzLive, false, "still={true} disables Zzz animation");
    assert.equal(stillSleep.bodyClasses.includes("object-avatar-sleeping-live"), false, "still={true} disables CSS breathing");

    const stillDrowsy = await renderObject({ size, state: "drowsy", still: true });
    assert.equal(stillDrowsy.motion, "still");
    assert.ok(stillDrowsy.bodyClasses.includes("object-avatar-drowsy"));
    assert.equal(stillDrowsy.bodyClasses.includes("object-avatar-drowsy-live"), false);
  }

  const original = win.matchMedia;
  win.matchMedia = ((query: string) => ({
    ...original.call(win, query),
    matches: query.includes("prefers-reduced-motion"),
    addEventListener() {},
    removeEventListener() {},
  })) as typeof win.matchMedia;
  try {
    const reduced = await renderObject({ size: 64, state: "sleeping" });
    const yellowReduced = await renderObject({ size: 36, state: "sleeping", color: "yellow" });
    assert.equal(reduced.motion, "still");
    assert.equal(reduced.hasZzz, true);
    assert.equal(reduced.zzzLive, false, "prefers-reduced-motion disables Zzz animation");
    assert.equal(reduced.bodyClasses.includes("object-avatar-sleeping-live"), false, "prefers-reduced-motion disables CSS breathing");

    // Parse float keyframe transforms from object-avatar.css and verify both resting and peak animated Z strokes stay inside 0..100.
    const css = await readFile(new URL("../src/components/object-avatar.css", import.meta.url), "utf8");
    const keyframeTransforms = [...css.matchAll(/translate\(\s*(-?[\d.]+)px\s*,\s*(-?[\d.]+)px\s*\)\s*scale\(\s*([\d.]+)\s*\)/g)]
      .map((m) => ({ tx: Number(m[1]), ty: Number(m[2]), scale: Number(m[3]) }));
    assert.equal(keyframeTransforms.length, 2, "object-avatar-zzz-float defines start and end transforms");
    const poses = [{ tx: 0, ty: 0, scale: 1 }, ...keyframeTransforms];

    const composite = (fg: string, bg: string, alpha: number) => {
      const [fr, fgC, fb] = parseHex(fg), [br, bgC, bb] = parseHex(bg);
      return toHex([br + (fr - br) * alpha, bgC + (fgC - bgC) * alpha, bb + (fb - bb) * alpha]);
    };

    for (const sample of [reduced, yellowReduced]) {
      for (const z of sample.zzzPathInfo) {
        const nums = (z.d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
        // Paths are `M x0 y0 H x1 L x0 y1 H x1` -> extract x and y coordinates explicitly.
        const [x0, y0, x1, x2, y1, x3] = nums;
        const minX = Math.min(x0, x1, x2, x3), maxX = Math.max(x0, x1, x2, x3);
        const minY = Math.min(y0, y1), maxY = Math.max(y0, y1);
        const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
        const hw = (maxX - minX) / 2, hh = (maxY - minY) / 2, pad = z.strokeWidth / 2;
        for (const pose of poses) {
          const left = cx + pose.tx - (hw + pad) * pose.scale;
          const right = cx + pose.tx + (hw + pad) * pose.scale;
          const top = cy + pose.ty - (hh + pad) * pose.scale;
          const bottom = cy + pose.ty + (hh + pad) * pose.scale;
          assert.ok(left >= 0 && right <= 100, `Z x [${left.toFixed(2)}, ${right.toFixed(2)}] stays inside 0..100 for tx=${pose.tx}, s=${pose.scale}`);
          assert.ok(top >= 0 && bottom <= 100, `Z y [${top.toFixed(2)}, ${bottom.toFixed(2)}] stays inside 0..100 for ty=${pose.ty}, s=${pose.scale}`);
        }
        assert.ok(z.opacity >= 0.8, `resting Z opacity ${z.opacity} stays legible`);
        const pair = z.stroke.match(/^light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)$/i);
        const lightHex = pair ? pair[1] : z.stroke;
        const darkHex = pair ? pair[2] : z.stroke;
        assert.ok(contrast(composite(lightHex, SIDEBARS.light, z.opacity), SIDEBARS.light) >= 3, `light sidebar contrast >= 3 for ${z.stroke}`);
        assert.ok(contrast(composite(darkHex, SIDEBARS.dark, z.opacity), SIDEBARS.dark) >= 3, `dark sidebar contrast >= 3 for ${z.stroke}`);
      }
    }
  } finally {
    win.matchMedia = original;
  }
});

test("legacy-only drawings transition in-place idle -> drowsy -> sleeping -> idle cleanly without double breathing", async () => {
  await loadLegacyValidator();
  const legacyFox = safeDefinition({
    version: 1,
    id: "fox",
    name: "Fox",
    body: { path: "M20 17Q47 23.37 80 18L80 80L20 80Z" },
    eyes: { x: 50, y: 27, spacing: 15, scale: 1 },
  });
  assert.ok(legacyFox && isLegacyDefinition(legacyFox), "fixture resolves through the 0.2 legacy validator");

  const flush = async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 25))); });
  };

  for (const [size, still] of [[36, false], [64, false], [64, true]] as const) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const snap = () => ({
      bodyClasses: [...(host.querySelector(".object-avatar-body")?.classList ?? [])],
      zzz: host.querySelector('[data-sleep-indicator="zzz"]'),
      html: host.querySelector(".peer")?.innerHTML ?? "",
    });
    try {
      // 1. Start awake (idle).
      await act(async () => { root.render(h(ObjectAvatar, { definition: legacyFox, color: "teal", size, still, state: "idle" })); });
      await flush();
      const idle = snap();
      assert.equal(idle.zzz, null);
      if (size >= 56 && !still) assert.match(idle.html, /data-avatar-scene/, "live legacy idle mounts awake scene");
      else assert.match(idle.html, /<svg\b/, "still legacy idle renders awake SVG");

      // 2. Transition in-place -> drowsy.
      await act(async () => { root.render(h(ObjectAvatar, { definition: legacyFox, color: "teal", size, still, state: "drowsy" })); });
      await flush();
      const drowsy = snap();
      assert.match(drowsy.html, /<svg\b/, `legacy ${size}px still=${still} drowsy uses reshaped SVG`);
      assert.doesNotMatch(drowsy.html, /data-avatar-scene/, `legacy ${size}px still=${still} drowsy stops live idle loop`);
      assert.doesNotMatch(drowsy.html, /<path d="M[^"]+Q[^"]+" fill="none" stroke="/, "drowsy renders half-lidded rects");
      assert.notEqual(drowsy.html, idle.html, "drowsy differs from idle");
      assert.equal(drowsy.zzz, null);
      assert.equal(drowsy.bodyClasses.includes("object-avatar-drowsy-live"), !still);

      // 3. Transition in-place -> sleeping.
      await act(async () => { root.render(h(ObjectAvatar, { definition: legacyFox, color: "teal", size, still, state: "sleeping" })); });
      await flush();
      const sleeping = snap();
      assert.match(sleeping.html, /<svg\b/, `legacy ${size}px still=${still} sleeping uses reshaped SVG`);
      assert.doesNotMatch(sleeping.html, /data-avatar-scene/, `legacy ${size}px still=${still} sleeping stops live idle loop`);
      assert.match(sleeping.html, /<path d="M[^"]+Q[^"]+" fill="none" stroke="/, "sleeping renders closed curved eyes");
      assert.notEqual(sleeping.html, drowsy.html, "sleeping differs from drowsy");
      assert.notEqual(sleeping.html, idle.html, "sleeping differs from idle");
      assert.ok(sleeping.zzz, "sleeping shows Zzz indicator");
      assert.equal(sleeping.zzz.classList.contains("object-avatar-zzz-live"), !still);
      assert.equal(sleeping.bodyClasses.includes("object-avatar-sleeping-live"), !still);

      // 4. Transition in-place back -> idle (waking up restores awake legacy renderer).
      await act(async () => { root.render(h(ObjectAvatar, { definition: legacyFox, color: "teal", size, still, state: "idle" })); });
      await flush();
      const woke = snap();
      assert.equal(woke.zzz, null, "returning to idle hides Zzz");
      assert.equal(woke.bodyClasses.includes("object-avatar-sleeping-live"), false);
      assert.equal(woke.bodyClasses.includes("object-avatar-drowsy-live"), false);
      if (size >= 56 && !still) assert.match(woke.html, /data-avatar-scene/, "returning to idle restores live legacy scene");
      else assert.equal(woke.html, idle.html, "returning to idle restores awake legacy SVG");
    } finally {
      const origGlobalRaf = globalThis.requestAnimationFrame;
      const origWinRaf = win.requestAnimationFrame;
      const origGlobalCaf = globalThis.cancelAnimationFrame;
      const origWinCaf = win.cancelAnimationFrame;
      const pending = new Map<number, FrameRequestCallback>();
      let nextId = 1, cancelled = 0, unmounted = false, scheduledAfterUnmount = 0;
      const trackRaf = ((cb: FrameRequestCallback) => {
        if (unmounted) scheduledAfterUnmount++;
        const id = nextId++;
        pending.set(id, cb);
        return id;
      }) as typeof requestAnimationFrame;
      const trackCaf = ((id: number) => {
        cancelled++;
        pending.delete(id);
        origGlobalCaf(id);
      }) as typeof cancelAnimationFrame;
      globalThis.requestAnimationFrame = trackRaf;
      win.requestAnimationFrame = trackRaf;
      globalThis.cancelAnimationFrame = trackCaf;
      win.cancelAnimationFrame = trackCaf;
      try {
        await act(async () => { root.unmount(); });
        unmounted = true;
        assert.equal(host.innerHTML, "", "unmount cleans up cleanly");
        if (size >= 56 && !still) assert.ok(cancelled > 0, "unmounting live awake legacy avatar cancels its animation frame");
        // Fire any leftover pending callback to confirm no new rAF loop restarts after unmount.
        for (const cb of [...pending.values()]) cb(performance.now());
        assert.equal(scheduledAfterUnmount, 0, `legacy ${size}px still=${still} schedules no rAF after unmount`);
      } finally {
        globalThis.requestAnimationFrame = origGlobalRaf;
        win.requestAnimationFrame = origWinRaf;
        globalThis.cancelAnimationFrame = origGlobalCaf;
        win.cancelAnimationFrame = origWinCaf;
      }
      host.remove();
    }
  }
});

test("crossing the 56px still-to-live threshold remounts cleanly with no stale failed mark on the very first live frame", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const flush = async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 25))); });
  };
  try {
    // Start live in failed state (blocked exclamation mark hides body view and populates front fx).
    await act(async () => { root.render(h(ObjectAvatar, { definition: ghost, color: "teal", size: 64, state: "failed" })); });
    await flush();
    const failedView = host.querySelector<HTMLElement>("[data-view]");
    const failedFront = host.querySelector<HTMLElement>('[data-fx="front"]');
    assert.ok(failedView && failedFront, "live failed avatar mounts scene");
    assert.notEqual(failedFront.innerHTML, "", "failed state renders blocked exclamation mark");

    // Shrink below LIVE_FROM while transitioning to sleeping.
    await act(async () => { root.render(h(ObjectAvatar, { definition: ghost, color: "teal", size: 36, state: "sleeping" })); });
    await flush();
    assert.ok(host.querySelector(".peer svg"), "below 56px renders still sleeping SVG");

    // Capture the very first live frame right after growing above LIVE_FROM (well before the 420ms blend window).
    const origGlobalRaf = globalThis.requestAnimationFrame;
    const origWinRaf = win.requestAnimationFrame;
    const queued: FrameRequestCallback[] = [];
    let firstFrame: { elapsedMs: number; frontHtml: string; viewDisplay: string; hasScene: boolean } | null = null;
    const t0 = performance.now();
    const captureRaf = ((cb: FrameRequestCallback) => {
      queued.push(cb);
      return queued.length;
    }) as typeof requestAnimationFrame;
    globalThis.requestAnimationFrame = captureRaf;
    win.requestAnimationFrame = captureRaf;
    try {
      await act(async () => { root.render(h(ObjectAvatar, { definition: ghost, color: "teal", size: 64, state: "sleeping" })); });
      // Execute the first batch of queued rAF callbacks (frame 1 only, t0 + 16ms << 420ms MOOD_MS).
      const batch = queued.splice(0);
      assert.ok(batch.length > 0, "resumed live avatar scheduled its first animation frame");
      for (const cb of batch) cb(t0 + 16);
      const view = host.querySelector<HTMLElement>("[data-view]");
      const front = host.querySelector<HTMLElement>('[data-fx="front"]');
      firstFrame = {
        elapsedMs: performance.now() - t0,
        frontHtml: front?.innerHTML ?? "",
        viewDisplay: view?.style.display ?? "",
        hasScene: !!host.querySelector("[data-avatar-scene]"),
      };
    } finally {
      globalThis.requestAnimationFrame = origGlobalRaf;
      win.requestAnimationFrame = origWinRaf;
    }

    assert.ok(firstFrame && firstFrame.hasScene, "frame 1 mounted the live scene");
    assert.ok(firstFrame.elapsedMs < 200, `checked immediately on frame 1 (${firstFrame.elapsedMs.toFixed(1)}ms < 420ms blend)`);
    assert.equal(firstFrame.frontHtml, "", "frame 1 has no stale blocked exclamation mark");
    assert.notEqual(firstFrame.viewDisplay, "none", "frame 1 keeps the sleeping body visible immediately");
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test("in-place prefers-reduced-motion changes toggle sleeping motion without unmounting the scene", async () => {
  const original = win.matchMedia;
  const listeners = new Set<(event: { matches: boolean }) => void>();
  const media = {
    matches: false,
    media: "(prefers-reduced-motion: reduce)",
    addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => listeners.delete(listener),
  };
  win.matchMedia = ((query: string) => query.includes("prefers-reduced-motion") ? media : original.call(win, query)) as typeof win.matchMedia;

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(h(ObjectAvatar, { definition: ghost, color: "teal", size: 64, state: "sleeping" })); });
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 20))); });
    const initialScene = host.querySelector("[data-avatar-scene]");
    assert.ok(initialScene, "64px sleeping avatar mounts scene");
    assert.equal(host.querySelector("[data-object-state]")?.getAttribute("data-object-motion"), "live");
    assert.equal(host.querySelector('[data-sleep-indicator="zzz"]')?.classList.contains("object-avatar-zzz-live"), true);

    await act(async () => {
      media.matches = true;
      for (const listener of listeners) listener({ matches: true });
    });
    assert.equal(host.querySelector("[data-avatar-scene]"), initialScene, "toggling reduced motion keeps the scene mounted");
    assert.equal(host.querySelector("[data-object-state]")?.getAttribute("data-object-motion"), "still");
    assert.equal(host.querySelector('[data-sleep-indicator="zzz"]')?.classList.contains("object-avatar-zzz-live"), false);

    await act(async () => {
      media.matches = false;
      for (const listener of listeners) listener({ matches: false });
    });
    assert.equal(host.querySelector("[data-object-state]")?.getAttribute("data-object-motion"), "live");
    assert.equal(host.querySelector('[data-sleep-indicator="zzz"]')?.classList.contains("object-avatar-zzz-live"), true);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    win.matchMedia = original;
  }
});
