// A page loaded from an older Threebot build keeps the old lazy chunk URLs. After an update the
// gateway no longer has those files, so opening a lazy view fails with a browser-specific message.
// Reloading once picks up the new shell; the guard keeps a broken deploy from reloading forever.

const RELOAD_KEY = "threebot.shell.reloadAt";
const VERSION_KEY = "threebot.shell.version";
const RELOAD_WINDOW_MS = 60_000;

// Safari: "Importing a module script failed." Chrome: "Failed to fetch dynamically imported module".
// Firefox: "error loading dynamically imported module". Bundlers wrap the same failure as ChunkLoadError.
const STALE_MESSAGES = [
  /importing a module script failed/i,
  /failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /chunkloaderror/i,
  /unable to preload css/i,
];

/** Whether a rejected `import()` looks like a chunk from a build the page no longer matches. */
export function isStaleChunkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return STALE_MESSAGES.some((pattern) => pattern.test(message));
}

/** The one-reload-per-window rule, on its own so it can be tested without a browser. */
export function shouldReload(lastReloadAt: number, now: number, windowMs = RELOAD_WINDOW_MS): boolean {
  return !lastReloadAt || now - lastReloadAt > windowMs;
}

type Storage = Pick<globalThis.Storage, "getItem" | "setItem"> | null;
type ReloadEnv = {
  now?: () => number;
  reload?: () => void;
  storage?: Storage;
  fetchImpl?: typeof fetch;
};

function sessionStorageOrNull(): Storage {
  try { return globalThis.sessionStorage ?? null; } catch { return null; }
}

function read(storage: Storage, key: string): string | null {
  try { return storage?.getItem(key) ?? null; } catch { return null; }
}

function write(storage: Storage, key: string, value: string): void {
  try { storage?.setItem(key, value); } catch { /* private mode or full storage: reload anyway */ }
}

/**
 * Reload the page for an update, at most once per window. Returns whether it reloaded: when it did
 * not (a reload just happened and the app is still stale), the caller shows the error instead.
 */
export function reloadForUpdate({ now = Date.now, reload = () => location.reload(), storage = sessionStorageOrNull() }: ReloadEnv = {}): boolean {
  const at = now();
  if (!shouldReload(Number(read(storage, RELOAD_KEY) ?? 0), at)) return false;
  write(storage, RELOAD_KEY, String(at));
  reload();
  return true;
}

/**
 * Compare the gateway's running version with the one this page saw when it loaded, and reload if
 * they differ: an installed app can resume days later still running an old shell. Called when the
 * app becomes visible, where an installed iOS app gets no new page load. False when unknown.
 */
export async function checkShellVersion({ storage = sessionStorageOrNull(), fetchImpl = fetch, reload = () => location.reload(), now = Date.now }: ReloadEnv = {}): Promise<boolean> {
  try {
    const response = await fetchImpl("/api/health", { cache: "no-store" });
    const body: unknown = await response.json();
    const version = body && typeof body === "object" && "version" in body && typeof body.version === "string" ? body.version : "";
    if (!version) return false;
    const known = read(storage, VERSION_KEY);
    write(storage, VERSION_KEY, version);
    if (!known || known === version) return false;
    return reloadForUpdate({ storage, reload, now });
  } catch {
    // Offline, or a gateway too old to answer: nothing to compare.
    return false;
  }
}
