const failed = new Set<string>();
const recovered = new Map<string, unknown>();
let retrySequence = 0;

export type DynamicImporter = (url: string) => Promise<unknown>;

const defaultDynamicImport: DynamicImporter = (url) => import(/* @vite-ignore */ url);
const STATIC_IMPORT = /(?<![.$\w])(from|import)\s*(["'])(\.\/[^"'?#]+\.js)\2/g;
const CORE_CHUNK_URL = import.meta.url;

export type ChunkRetryHandler = <T>(
  specifier: string,
  baseUrl: string,
  load: () => Promise<T>,
  dynamicImport?: DynamicImporter,
) => Promise<T>;

declare global {
  var __threebotRetryImport: ChunkRetryHandler | undefined;
}

/**
 * Fallback for browsers without an active service worker when a transitive optional static
 * dependency is still poisoned in WebKit's module map: fetches the optional static subgraph
 * and rewrites relative optional imports to fresh Blob URLs while keeping the core chunk canonical.
 */
async function loadViaBlobGraph(
  entryUrl: string,
  baseUrl: string,
  dynamicImport: DynamicImporter,
): Promise<unknown> {
  if (
    typeof fetch !== "function" ||
    typeof Blob !== "function" ||
    typeof URL.createObjectURL !== "function" ||
    !/^https?:/.test(entryUrl)
  ) {
    throw new Error("Blob retry unavailable");
  }
  const blobs = new Map<string, string>();
  const visiting = new Set<string>();
  const build = async (url: string): Promise<string> => {
    const existing = blobs.get(url);
    if (existing) return existing;
    if (visiting.has(url)) throw new Error("Cyclic optional chunk graph");
    visiting.add(url);
    const res = await fetch(url, { credentials: "same-origin", cache: "reload" });
    if (!res.ok) throw new Error(`Chunk fetch failed (${res.status}): ${url}`);
    let code = await res.text();
    const deps = new Map<string, string>();
    for (const match of code.matchAll(STATIC_IMPORT)) {
      const rel = match[3];
      const depUrl = new URL(rel, url).href;
      const keepCanonical = depUrl === CORE_CHUNK_URL || depUrl === baseUrl;
      deps.set(rel, keepCanonical ? depUrl : await build(depUrl));
    }
    code = code
      .replace(STATIC_IMPORT, (full, kw: string, quote: string, rel: string) => {
        const target = deps.get(rel);
        return target ? `${kw}${quote}${target}${quote}` : full;
      })
      .replace(/\bimport\.meta\.url\b/g, JSON.stringify(url));
    const blobUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    blobs.set(url, blobUrl);
    visiting.delete(url);
    return blobUrl;
  };
  try {
    return await dynamicImport(await build(entryUrl));
  } finally {
    for (const blobUrl of blobs.values()) URL.revokeObjectURL(blobUrl);
  }
}

/**
 * Retries a failed Vite dynamic chunk `import()` with a fresh `?retry=N` specifier.
 * Affected WebKit builds (bug 327747) keep a parent module cached as errored in the module map
 * after one of its static dependencies fails to fetch; re-importing the exact same URL rejects
 * permanently even once the dependency recovers. With the PWA service worker active, `?retry=N`
 * propagates across every transitive optional static import; without it, a failed `?retry=N`
 * falls back to loading the optional static subgraph via Blob URLs.
 */
export function retryChunkImport<T>(
  specifier: string,
  baseUrl: string,
  load: () => Promise<T>,
  dynamicImport: DynamicImporter = defaultDynamicImport,
): Promise<T> {
  const key = new URL(specifier, baseUrl).href;
  if (recovered.has(key)) {
    return Promise.resolve(recovered.get(key) as T);
  }
  if (!failed.has(key)) {
    return load().catch((error: unknown) => {
      failed.add(key);
      throw error;
    });
  }
  const retryUrl = new URL(key);
  retryUrl.searchParams.set("retry", String(++retrySequence));
  return dynamicImport(retryUrl.href)
    .catch((retryError: unknown) =>
      loadViaBlobGraph(key, baseUrl, dynamicImport).catch(() => {
        throw retryError;
      }),
    )
    .then(
      (mod) => {
        recovered.set(key, mod);
        return mod as T;
      },
      (error: unknown) => {
        failed.add(key);
        throw error;
      },
    );
}

/** Registers the runtime handler used by `plugins/retryDynamicImport.ts` on emitted builds. */
export function installChunkRetry(handler: ChunkRetryHandler = retryChunkImport): void {
  globalThis.__threebotRetryImport ??= handler;
}

/** Test helper: clears cached failure/recovery state between isolated test cases. */
export function resetChunkRetry(): void {
  failed.clear();
  recovered.clear();
  retrySequence = 0;
}
