import { validateAvatar, type AvatarDefinition, type AvatarMood, type AvatarState as ObjectState, type AvatarStateDefinition } from "open-bot-avatar";
import type { CanvasMaterial } from "open-bot-avatar/dom";
import type { AvatarMotion as LegacyMood, validateAvatar as ValidateLegacyAvatar } from "open-bot-avatar-legacy";
import gallery from "../../../server/object-avatars.json";
import type { AvatarState } from "./character";
import type { Bot } from "./types";

// Object looks from Open Bot Avatar. Definitions can come from agents, and the renderer writes
// them with innerHTML, so only validateAvatar's rebuilt output ever reaches it.
const PREFIX = "object:";
const checked = new WeakMap<object, AvatarDefinition | null>();
const legacy = new WeakSet<AvatarDefinition>();
export const isLegacyDefinition = (definition: AvatarDefinition) => legacy.has(definition);

// Finer curve sampling can reject a drawing the first renderer accepted. That renderer's validator
// loads only once some definition fails the current one, so it stays out of the startup code.
let validateLegacyAvatar: typeof ValidateLegacyAvatar | undefined;
let loadingLegacy: Promise<void> | undefined;
let legacyRevision = 0;
const legacyListeners = new Set<() => void>();

/** Loads the 0.2 validator. Resolves either way: offline, definitions only it accepts stay unresolved. */
export function loadLegacyValidator(): Promise<void> {
  if (validateLegacyAvatar) return Promise.resolve();
  loadingLegacy ??= import("open-bot-avatar-legacy").then((module) => {
    validateLegacyAvatar = module.validateAvatar;
    legacyRevision++;
    for (const listener of legacyListeners) listener();
  }, () => { loadingLegacy = undefined; });
  return loadingLegacy;
}
/** For useSyncExternalStore: changes once the 0.2 validator has loaded, so rejected definitions get a second look. */
export const subscribeLegacyValidator = (listener: () => void) => { legacyListeners.add(listener); return () => { legacyListeners.delete(listener); }; };
export const legacyValidatorRevision = () => legacyRevision;

/** `final` is false while a rejection still waits on the 0.2 validator. */
function validateObject(value: unknown) {
  const result = validateAvatar(value);
  if (result.ok) return { result, final: true };
  if (!validateLegacyAvatar) { void loadLegacyValidator(); return { result, final: false }; }
  const original = validateLegacyAvatar(value);
  if (!original.ok) return { result, final: true };
  legacy.add(original.value);
  return { result: original, final: true };
}

export const OBJECT_AVATARS = gallery as AvatarDefinition[];
const builtIn = new Map(OBJECT_AVATARS.map((definition) => [definition.id, definition]));

export const isObjectShape = (shape: string) => shape.startsWith(PREFIX);
export const objectShape = (id: string) => `${PREFIX}${id}`;

export function safeDefinition(value: unknown): AvatarDefinition | null {
  if (typeof value !== "object" || value === null) return null;
  if (!checked.has(value)) {
    const { result, final } = validateObject(value);
    if (!final) return null;
    checked.set(value, result.ok ? result.value : null);
  }
  return checked.get(value) ?? null;
}

type Owner = Pick<Bot, "shape" | "avatarDefinition">;
/** Gallery objects first, so a Bot's own file can't restyle another Bot's object. */
export function objectDefinition(shape: string, owners: Iterable<Owner>) {
  const id = shape.slice(PREFIX.length);
  const known = builtIn.get(id);
  if (known) return known;
  for (const owner of owners) {
    if (owner.shape !== shape) continue;
    const own = safeDefinition(owner.avatarDefinition);
    if (own?.id === id) return own;
  }
  return null;
}

/** Objects Bots have drawn for themselves, deduplicated, excluding the built-in gallery. */
export function sharedObjects(bots: Iterable<Owner>): AvatarDefinition[] {
  const found = new Map<string, AvatarDefinition>();
  for (const bot of bots) {
    if (!isObjectShape(bot.shape)) continue;
    const own = safeDefinition(bot.avatarDefinition);
    if (own && !builtIn.has(own.id) && !found.has(own.id) && bot.shape === objectShape(own.id)) found.set(own.id, own);
  }
  return [...found.values()];
}

/** Pasted JSON becomes a definition with its own id, or a sentence saying what's wrong. Await loadLegacyValidator() first to accept 0.2-only drawings. */
export function importDefinition(json: string): { ok: true; definition: AvatarDefinition } | { ok: false; error: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(json); }
  catch { return { ok: false, error: "That isn't valid JSON." }; }
  const { result } = validateObject(parsed);
  if (!result.ok) return { ok: false, error: result.errors[0] };
  let hash = 0;
  for (const char of result.value.body.path) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return { ok: true, definition: { ...result.value, id: `own-${hash.toString(36)}` } };
}

const WORKING: AvatarState[] = ["searching", "working", "listening", "loading", "dictating", "writing", "sending", "receiving", "uploading", "spawning", "radar", "orbit", "progress"];
const HAPPY: AvatarState[] = ["happy", "excited", "celebrate", "proud", "laughing", "playful", "humming", "bouncing"];

/** The 0.2 compatibility renderer only has the original three moods. */
export function legacyObjectMood(state: AvatarState): LegacyMood {
  if (state === "thinking" || state === "waiting" || WORKING.includes(state)) return "thinking";
  return HAPPY.includes(state) ? "happy" : "idle";
}

const LEGACY_EYE_RECT = /<rect x="(-?[\d.]+)" y="(-?[\d.]+)" width="([\d.]+)" height="([\d.]+)" rx="[\d.]+" fill="([^"]+)"\/>/g;

/**
 * The 0.2 compatibility renderer only draws open vertical pill eyes for `idle`.
 * Reshape those eye rects into half-lidded (drowsy) or closed-arc (sleeping) eyes.
 */
export function applyLegacySleepyEyes(svg: string, state: "drowsy" | "sleeping"): string {
  const fmt = (n: number) => (Math.round(n * 100) / 100).toString();
  return svg.replace(LEGACY_EYE_RECT, (_match, xs, ys, ws, hs, ink) => {
    const x = Number(xs), y = Number(ys), w = Number(ws), h = Number(hs);
    const cx = x + w / 2, cy = y + h / 2;
    if (state === "drowsy") {
      const nw = w * 1.35, nh = Math.max(h * 0.42, w * 0.55);
      const nx = cx - nw / 2, ny = cy + h * 0.14 - nh / 2;
      return `<rect x="${fmt(nx)}" y="${fmt(ny)}" width="${fmt(nw)}" height="${fmt(nh)}" rx="${fmt(Math.min(nw, nh) / 2)}" fill="${ink}"/>`;
    }
    const hw = w * 0.9, ey = cy + h * 0.18, bend = w * 0.48, sw = Math.max(w * 0.42, 1.5);
    return `<path d="M${fmt(cx - hw)} ${fmt(ey)}Q${fmt(cx)} ${fmt(ey + bend)} ${fmt(cx + hw)} ${fmt(ey)}" fill="none" stroke="${ink}" stroke-width="${fmt(sw)}" stroke-linecap="round"/>`;
  });
}

/** Heavy-lidded, gently nodding pose for a Bot that has been quiet for a while. */
export const DROWSY_OBJECT_STATE: AvatarStateDefinition = {
  id: "drowsy",
  pose({ live, sway, wave, base }) {
    const breath = wave(4.2, -Math.PI / 2);
    const heavyBlink = Math.pow(Math.max(0, wave(5.8, 1.2)), 14);
    return {
      yaw: base.yaw + 0.04 * sway * wave(7.2),
      pitch: base.pitch - 0.08 + 0.035 * wave(5.4, 0.7),
      roll: -3.5 + 1.5 * wave(5.4, 1.4),
      lift: 0.4 - 0.35 * breath * live,
      sx: 1.01 - 0.014 * breath,
      sy: 0.985 + 0.022 * breath,
      gazeX: 0.08 * wave(8.4),
      gazeY: 0.35,
      blink: 0.32 + 0.58 * heavyBlink,
      squintL: 0.5,
      squintR: 0.5,
      eyes: { arc: 0, slit: 0.45 + 0.45 * heavyBlink },
    };
  },
};

/** Closed-eye, head-tilted breathing pose for a sleeping Bot. */
export const SLEEPING_OBJECT_STATE: AvatarStateDefinition = {
  id: "sleeping",
  pose({ live, sway, wave, base }) {
    const breath = wave(4.6, -Math.PI / 2);
    return {
      yaw: base.yaw + 0.03 * sway * wave(8.5),
      pitch: base.pitch - 0.16 + 0.025 * breath,
      roll: -6.5 + 1.6 * wave(4.6),
      lift: 0.9 - 0.55 * breath * live,
      sx: 1.025 - 0.024 * breath,
      sy: 0.965 + 0.036 * breath,
      gazeX: 0,
      gazeY: 0.45,
      blink: 0.2,
      squintL: 0,
      squintR: 0,
      eyes: { arc: 0, slit: 1 },
    };
  },
};

export function objectLook(state: AvatarState): { state: ObjectState | AvatarStateDefinition; mood: AvatarMood } {
  if (state === "thinking") return { state: "thinking", mood: "neutral" };
  if (state === "waiting" || state === "notifying") return { state: "waiting", mood: "neutral" };
  if (state === "failed" || state === "alerting") return { state: "blocked", mood: "neutral" };
  if (state === "happy" || state === "celebrate") return { state: "done", mood: "happy" };
  if (state === "sleeping") return { state: SLEEPING_OBJECT_STATE, mood: "neutral" };
  if (state === "drowsy") return { state: DROWSY_OBJECT_STATE, mood: "neutral" };
  if (state === "waking" || WORKING.includes(state)) return { state: "working", mood: "neutral" };
  return { state: "idle", mood: HAPPY.includes(state) ? "happy" : "neutral" };
}

export function resolvedObjectColor(element: HTMLElement, value: string) {
  element.style.color = value;
  return getComputedStyle(element).color;
}

/**
 * Hex colors for a still avatar. Live canvases take CSS colors since Open Bot Avatar 0.2, but stills
 * go through renderAvatarSvg, which only accepts hex, so CSS colors (and the eye cut-out) resolve here.
 */
export function objectColors(element: HTMLElement, css: string, eye: string) {
  const resolve = (value: string, fallback: string) => {
    const parts = resolvedObjectColor(element, value).match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map(Number);
    return parts?.length === 3 ? `#${parts.map((part) => Math.round(part).toString(16).padStart(2, "0")).join("")}` : fallback;
  };
  return { color: resolve(css, css), eyeColor: resolve(eye, "#151515") };
}

/**
 * Open Bot Avatar's WebGL2 materials (`fluffy`, `glass`) reuse one growing canvas across sizes
 * and clear only the active lower-left sub-rect with `gl.scissor`. When a smaller avatar is
 * drawn after a larger one, bilinear `drawImage` samples past the sub-rect's top/right border
 * into stale pixels (amplified into a corner seam by low-contrast `drop-shadow` outlines).
 * Copying strict sub-rects 1:1 into an exact-sized scratch canvas keeps all four edges clean.
 */
export function isolateMaterialSubrect(
  material: CanvasMaterial,
  createCanvas: () => HTMLCanvasElement = () => document.createElement("canvas"),
): CanvasMaterial {
  let scratch: HTMLCanvasElement | null = null;
  let scratchCtx: CanvasRenderingContext2D | null = null;
  return {
    ...material,
    render(shape, view, look, scale) {
      const image = material.render(shape, view, look, scale);
      if (!image) return image;
      const { canvas, x, y, size } = image;
      if (size <= 0 || (x === 0 && y === 0 && size === canvas.width && size === canvas.height)) return image;
      if (!scratch) {
        scratch = createCanvas();
        scratchCtx = scratch.getContext("2d");
      }
      if (!scratchCtx) return image;
      if (scratch.width !== size || scratch.height !== size) {
        scratch.width = size;
        scratch.height = size;
      } else {
        scratchCtx.clearRect(0, 0, size, size);
      }
      scratchCtx.imageSmoothingEnabled = false;
      scratchCtx.drawImage(canvas, x, y, size, size, 0, 0, size, size);
      return { ...image, canvas: scratch, x: 0, y: 0 };
    },
  };
}
