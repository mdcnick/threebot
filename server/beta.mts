// Labs features: experimental, opt-in parts of the app, each switched on or off in Settings → Labs.
// (The settings key stays `beta` so older settings files keep working.)
// The switches live in settings.json under `beta`, because they change what Bots get.

import fs from "node:fs/promises";

/** The beta switches, each one on or off. */
/**
 * projects: the Projects board. settleBotThreads: keep Bot threads settled in T3 Code's sidebar.
 * profiles: other user profiles, each with its own gateway and T3 Code environment (see profiles.mts).
 * executor: Executor's connected apps (docs/architecture.md). T3 Code's own MCP servers are the default way to
 * connect apps; Executor is for people who already run it.
 * myBrowser: the bridge to the user's own browser (browser-bridge.mts). No switch in the app yet.
 */
export type BetaSettings = { projects: boolean; settleBotThreads: boolean; profiles: boolean; executor: boolean; myBrowser: boolean };
/** Saved switches as read from settings.json: anything, until `betaSettings` cleans it up. */
export type SavedBeta = { readonly [key: string]: unknown } | null | undefined;
/** settings.json as saved, with the `beta` switches somewhere inside. */
export type SavedSettings = { beta?: SavedBeta; [key: string]: unknown };

export const BETA_DEFAULTS: Readonly<BetaSettings> = Object.freeze({ projects: false, settleBotThreads: false, profiles: false, executor: false, myBrowser: false });

/** The saved switches with defaults filled in. Unknown keys and non-booleans are dropped. */
export function betaSettings(saved: SavedBeta): BetaSettings {
  const out: BetaSettings = { ...BETA_DEFAULTS };
  for (const key of Object.keys(BETA_DEFAULTS) as (keyof BetaSettings)[]) if (typeof saved?.[key] === "boolean") out[key] = saved[key];
  return out;
}

/** Merge a patch from the app into the current switches; anything but a known key with a boolean is refused. */
export function patchBeta(current: SavedBeta, patch: unknown): BetaSettings {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw Object.assign(new Error("beta must be an object"), { status: 400 });
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in BETA_DEFAULTS)) throw Object.assign(new Error(`Unknown beta feature: ${key}`), { status: 400 });
    if (typeof value !== "boolean") throw Object.assign(new Error(`beta.${key} must be true or false`), { status: 400 });
  }
  return { ...betaSettings(current), ...patch };
}

/** True when a Projects board file exists with at least one item. A file that can't be parsed but isn't empty counts, so a damaged board isn't hidden. */
export async function boardHasItems(file: string): Promise<boolean> {
  let text: string;
  try { text = await fs.readFile(file, "utf8"); } catch { return false; }
  try {
    const raw = JSON.parse(text);
    return !!raw?.items && typeof raw.items === "object" && Object.keys(raw.items).length > 0;
  } catch {
    return text.trim().length > 0;
  }
}

/**
 * Fill switches older settings don't have, once. Settings saved before the Beta tab existed have no
 * `beta.projects`: installs that already use the board keep it on, new installs start with it off. Settings
 * saved before Executor moved to Labs have no `beta.executor`: an install with Executor configured keeps it,
 * others start with it off. Returns the settings to save, or null when nothing changes. It is saved once, so
 * emptying the board or removing Executor later doesn't flip a switch.
 */
export async function settleBetaDefaults(saved: SavedSettings | null | undefined, { projectsFile, executorConfigured = false }: { projectsFile: string; executorConfigured?: boolean }): Promise<(SavedSettings & { beta: BetaSettings }) | null> {
  const projects = typeof saved?.beta?.projects === "boolean", executor = typeof saved?.beta?.executor === "boolean";
  if (projects && executor) return null;
  return { ...(saved ?? {}), beta: {
    ...betaSettings(saved?.beta),
    ...(projects ? {} : { projects: await boardHasItems(projectsFile) }),
    ...(executor ? {} : { executor: executorConfigured }),
  } };
}
