import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { contrast, parseHex, SIDEBARS, toHex } from "../shared/avatar-color.mts";
import { decorateT3Avatar } from "./avatar-t3.mts";
import { Character, RADIUS, VIEW_HALF } from "./character.mts";

const { document } = parseHTML("<!doctype html><html><body></body></html>");

function boundsOf(d: string) {
  const nums = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < nums.length; i += 2) {
    xs.push(nums[i]);
    ys.push(nums[i + 1]);
  }
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  return { minX, maxX, minY, maxY, width: maxX - minX, height: maxY - minY };
}

function makeCharacter(shape: string, state: string, options: { reduceMotion?: boolean } = {}) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const character = new Character(svg, { shape, state, inkFlat: "#1CC3B0", eyeColor: "#000000", sizePx: 36, random: () => 0.5, ...options });
  return { svg, character };
}

function visibleFrontRibbons(svg: SVGSVGElement) {
  const layers = [...svg.children].filter((el) => el.tagName.toLowerCase() === "g" && el.getAttribute("aria-hidden") === "true");
  const front = layers.at(-1)!;
  return [...front.querySelectorAll("path")].filter((p) => Number(p.getAttribute("opacity")) > 0);
}

test("sleeping eyes are clearly closed and thinner than drowsy eyes across SVG shapes", () => {
  for (const shape of ["ball", "cloud", "squircle"]) {
    const idle = makeCharacter(shape, "idle", { reduceMotion: true });
    const drowsy = makeCharacter(shape, "drowsy", { reduceMotion: true });
    const sleeping = makeCharacter(shape, "sleeping", { reduceMotion: true });

    assert.ok(sleeping.character.current.length < drowsy.character.current.length, `${shape}: sleeping eye length (${sleeping.character.current.length}) must be smaller than drowsy (${drowsy.character.current.length})`);
    assert.ok(drowsy.character.current.length < idle.character.current.length, `${shape}: drowsy eye length must be smaller than idle`);

    const idleEye = boundsOf(idle.character.parts().eyes[0].getAttribute("d")!);
    const drowsyEye = boundsOf(drowsy.character.parts().eyes[0].getAttribute("d")!);
    const sleepEye = boundsOf(sleeping.character.parts().eyes[0].getAttribute("d")!);

    assert.ok(idleEye.height > idleEye.width, `${shape}: idle eyes are upright vertical bars`);
    assert.ok(drowsyEye.width > drowsyEye.height, `${shape}: drowsy eyes are horizontal half-lidded`);
    assert.ok(sleepEye.width > sleepEye.height, `${shape}: sleeping eyes are horizontal closed arcs`);
    // Sleeping eye vertical cross-section at the center (bend shifts the whole curve downward, while thickness is length).
    assert.notEqual(sleeping.character.parts().eyes[0].getAttribute("d"), drowsy.character.parts().eyes[0].getAttribute("d"));
    assert.doesNotMatch(sleeping.svg.outerHTML, /NaN|Infinity|undefined/);
    assert.doesNotMatch(drowsy.svg.outerHTML, /NaN|Infinity|undefined/);
  }
});

test("sleeping renders floating Zzz strokes both frozen and live, and clears them when waking or idle", () => {
  const frozen = makeCharacter("ball", "sleeping", { reduceMotion: true });
  const staticZ = visibleFrontRibbons(frozen.svg);
  const viewMin = RADIUS - VIEW_HALF, viewMax = RADIUS + VIEW_HALF;
  assert.equal(staticZ.length, 3, "frozen sleeping frame shows 3 static Z strokes");
  for (const path of staticZ) {
    assert.match(path.getAttribute("d")!, /^M-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?L-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?L-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?L-?\d+(?:\.\d+)? -?\d+(?:\.\d+)?$/, "each Z is a 3-segment zigzag path");
    assert.equal(path.getAttribute("stroke-linejoin"), "round");
    const sw = Number(path.getAttribute("stroke-width"));
    assert.ok(sw >= 7, "Z stroke stays crisp at 36px");
    const box = boundsOf(path.getAttribute("d")!);
    assert.ok(box.minX - sw / 2 >= viewMin && box.maxX + sw / 2 <= viewMax, "static Z stays inside viewBox width");
    assert.ok(box.minY - sw / 2 >= viewMin && box.maxY + sw / 2 <= viewMax, "static Z stays inside viewBox height");
    assert.ok(Number(path.getAttribute("opacity")) >= 0.75, "static Z stays clearly legible");
  }

  const live = makeCharacter("cloud", "sleeping");
  live.character.step(0.05);
  const firstPaths = visibleFrontRibbons(live.svg).map((p) => p.getAttribute("d"));
  assert.ok(firstPaths.length >= 2, "live sleeping frame shows floating Z strokes");
  const initialBody = live.character.parts().body.getAttribute("d")!;
  let maxHeight = boundsOf(initialBody).height;
  let minHeight = maxHeight;
  for (let i = 0; i < 40; i++) {
    live.character.step(0.1);
    const h = boundsOf(live.character.parts().body.getAttribute("d")!).height;
    maxHeight = Math.max(maxHeight, h);
    minHeight = Math.min(minHeight, h);
    for (const path of visibleFrontRibbons(live.svg)) {
      const sw = Number(path.getAttribute("stroke-width"));
      const box = boundsOf(path.getAttribute("d")!);
      assert.ok(box.minX - sw / 2 >= viewMin && box.maxX + sw / 2 <= viewMax, "animated Z stays inside viewBox width");
      assert.ok(box.minY - sw / 2 >= viewMin && box.maxY + sw / 2 <= viewMax, "animated Z stays inside viewBox height");
    }
  }
  const laterPaths = visibleFrontRibbons(live.svg).map((p) => p.getAttribute("d"));
  assert.notDeepEqual(laterPaths, firstPaths, "live Z strokes float over time");
  assert.ok((maxHeight - minHeight) / maxHeight > 0.06, "sleeping breathing amplitude is clearly visible (>6% peak-to-peak)");

  // Leaving sleeping clears Z strokes immediately.
  live.character.setState("idle");
  live.character.step(0.05);
  assert.equal(visibleFrontRibbons(live.svg).length, 0, "idle hides Zzz strokes");

  const drowsy = makeCharacter("ball", "drowsy", { reduceMotion: true });
  assert.equal(visibleFrontRibbons(drowsy.svg).length, 0, "drowsy does not show Zzz strokes");
});

test("T3 special avatar renders cleanly in sleeping and drowsy states", () => {
  for (const state of ["sleeping", "drowsy"] as const) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const character = new Character(svg, { shape: "ball", state, inkFlat: "#A97EFE", eyeColor: "#ffffff", sizePx: 44, random: () => 0.5 });
    const skin = decorateT3Avatar(svg, character.parts());
    skin.setState(state);
    skin.setSize(44);
    skin.holdFrame();
    character.holdFrame();
    const moon = svg.querySelector('[data-layer="moon"]');
    assert.ok(moon && Number(moon.getAttribute("opacity")) > 0, `T3 ${state} shows moon`);
    assert.equal(visibleFrontRibbons(svg).length, state === "sleeping" ? 3 : 0);
    assert.doesNotMatch(svg.outerHTML, /NaN|Infinity|undefined/);
  }
});

function composite(fg: string, bg: string, alpha: number) {
  const [fr, fgC, fb] = parseHex(fg), [br, bgC, bb] = parseHex(bg);
  return toHex([br + (fr - br) * alpha, bgC + (fgC - bgC) * alpha, bb + (fb - bb) * alpha]);
}

function resolveLightDark(cssValue: string): { light: string; dark: string } {
  const match = cssValue.match(/^light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)$/i);
  if (match) return { light: match[1], dark: match[2] };
  assert.match(cssValue, /^#[0-9a-f]{6}$/i, `expected hex or light-dark pair, got ${cssValue}`);
  return { light: cssValue, dark: cssValue };
}

test("SVG sleep Zzz strokes keep >= 3:1 composited contrast on both light and dark sidebars, including yellow and t3", () => {
  const cases: Array<{ label: string; fill: string; t3?: boolean }> = [
    { label: "yellow", fill: "#FF9800" },
    { label: "amber", fill: "#FFAF38" },
    { label: "teal", fill: "#1CC3B0" },
    { label: "white", fill: "#f2f2f0" },
    { label: "black", fill: "#000000" },
    { label: "t3", fill: "#A97EFE", t3: true },
  ];
  for (const entry of cases) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const character = new Character(svg, { shape: "ball", state: "sleeping", inkFlat: entry.fill, eyeColor: "#000000", sizePx: 36, random: () => 0.5 });
    if (entry.t3) {
      const skin = decorateT3Avatar(svg, character.parts());
      skin.setState("sleeping");
      skin.setSize(36);
      skin.holdFrame();
    }
    character.holdFrame();
    const ribbons = visibleFrontRibbons(svg);
    assert.equal(ribbons.length, 3, `${entry.label}: renders 3 Z strokes`);
    for (const r of ribbons) {
      assert.match(r.getAttribute("stroke")!, /^var\(--sleep-z,/, `${entry.label}: Z stroke uses --sleep-z, not --fg`);
    }
    const sleepZ = svg.style.getPropertyValue("--sleep-z").trim();
    const { light, dark } = resolveLightDark(sleepZ);
    const minOpacity = Math.min(...ribbons.map((r) => Number(r.getAttribute("opacity"))));
    const lightRatio = contrast(composite(light, SIDEBARS.light, minOpacity), SIDEBARS.light);
    const darkRatio = contrast(composite(dark, SIDEBARS.dark, minOpacity), SIDEBARS.dark);
    assert.ok(lightRatio >= 3, `${entry.label}: light sidebar contrast ${lightRatio.toFixed(2)} >= 3 (color=${light}, opacity=${minOpacity})`);
    assert.ok(darkRatio >= 3, `${entry.label}: dark sidebar contrast ${darkRatio.toFixed(2)} >= 3 (color=${dark}, opacity=${minOpacity})`);

    // Leaving sleeping for another ribbon state restores --fg stroke.
    character.frozen = false;
    character.setState("humming");
    character.step(0.05);
    for (const r of visibleFrontRibbons(svg)) {
      assert.match(r.getAttribute("stroke")!, /^var\(--fg,/, `${entry.label}: non-sleep ribbons restore --fg stroke`);
    }
  }
});

test("T3 special avatar ignores pointer parallax and eye gaze while sleeping, then resumes when awake", () => {
  const build = (pointer: { x: number; y: number } | null) => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    (svg as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 64, height: 64, right: 64, bottom: 64, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const character = new Character(svg, { shape: "ball", state: "sleeping", inkFlat: "#A97EFE", eyeColor: "#ffffff", sizePx: 64, random: () => 0.5 });
    const skin = decorateT3Avatar(svg, character.parts());
    skin.setState("sleeping");
    skin.setSize(64);
    skin.setGazeTarget(pointer);
    for (let i = 0; i < 10; i++) {
      character.setGazeTarget(skin.eyeTarget());
      character.step(0.05);
      skin.setFold(character.overlay.x);
      skin.step(0.05);
    }
    return { svg, skin, character };
  };

  const withPointer = build({ x: 64, y: 64 });
  const withoutPointer = build(null);
  assert.equal(withPointer.skin.eyeTarget(), null, "sleeping T3 returns null eye target");
  assert.equal(
    withPointer.svg.querySelector('[data-layer="moon"]')!.getAttribute("transform"),
    withoutPointer.svg.querySelector('[data-layer="moon"]')!.getAttribute("transform"),
    "sleeping T3 moon does not shift under pointer parallax",
  );
  assert.equal(
    withPointer.svg.querySelector('[data-layer="clouds-near"]')!.getAttribute("transform"),
    withoutPointer.svg.querySelector('[data-layer="clouds-near"]')!.getAttribute("transform"),
    "sleeping T3 clouds do not shift under pointer parallax",
  );

  // Waking up restores pointer tracking immediately.
  withPointer.skin.setState("idle");
  withPointer.character.setState("idle");
  withoutPointer.skin.setState("idle");
  assert.deepEqual(withPointer.skin.eyeTarget(), { x: 64, y: 64 });
  for (let i = 0; i < 10; i++) {
    withPointer.skin.step(0.05);
    withoutPointer.skin.step(0.05);
  }
  assert.notEqual(
    withPointer.svg.querySelector('[data-layer="clouds-near"]')!.getAttribute("transform"),
    withoutPointer.svg.querySelector('[data-layer="clouds-near"]')!.getAttribute("transform"),
    "awake T3 resumes pointer parallax",
  );
});
