// Shared typing for the web tests: they build the app with Vite and drive it through happy-dom.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Window as HappyWindow } from "happy-dom";
import { build, type InlineConfig, type Plugin } from "vite";

/** One finished Vite build: the tests never pass several outputs or `watch`. */
export type BuildOutput = Extract<Awaited<ReturnType<typeof build>>, { output: unknown }>;

/**
 * The app loads Mermaid and PDF.js only for a chat with a diagram or a PDF, but a test bundle inlines
 * dynamic imports, so every bundle with Chat in it spent most of its build on 10 MB of them. Leave them
 * in node_modules, for the test that gets as far as importing one.
 */
const lazyLibraries: Plugin = {
  name: "lazy-libraries",
  enforce: "pre",
  async resolveId(id, importer) {
    if (!/^(mermaid|pdfjs-dist)(\/|$)/.test(id) || id.includes("?")) return;
    const found = await this.resolve(id, importer, { skipSelf: true });
    // Some tests list Mermaid under `ssr.external` themselves and resolve it by name.
    return found && !found.external ? { id: pathToFileURL(found.id).href, external: true } : found;
  },
};

/** Run a single, non-watching Vite build and return its bundle. */
export async function buildOnce(config: InlineConfig): Promise<BuildOutput> {
  let effective = config;
  if (config.build?.ssr && config.build.write === false) {
    const rollupOptions = config.build.rollupOptions ?? {};
    const existingOutput = rollupOptions.output;
    const plugins = [...(config.plugins ?? []), lazyLibraries];
    effective = { ...config, plugins };
    if (!Array.isArray(existingOutput) && existingOutput?.codeSplitting === undefined) {
      effective = {
        ...config,
        plugins,
        build: {
          ...config.build,
          rollupOptions: { ...rollupOptions, output: { ...existingOutput, codeSplitting: false } },
        },
      };
    }
  }
  const result = await build(effective);
  assert.ok(!Array.isArray(result) && "output" in result, "Vite returned one finished build");
  return result;
}

/**
 * happy-dom's window, typed as the DOM one. happy-dom implements the DOM, but declares it as its own
 * parallel class tree, which TypeScript won't accept where DOM types are expected (and the app's code
 * the tests drive expects DOM types). `happyDOM` stays reachable for closing the window.
 */
export type TestWindow = Window & typeof globalThis & { happyDOM: HappyWindow["happyDOM"] };
export const domWindow = (window: HappyWindow): TestWindow => window as unknown as TestWindow;

/**
 * Whether a plugin's module id is the file at `expected`. Vite reports ids with the platform's
 * separators, so Windows gives `C:\app\web\src\x.tsx` where Linux gives `/app/web/src/x.tsx`.
 */
export function isModule(id: string, expected: string): boolean {
  return id === expected || id.replaceAll("\\", "/") === expected.replaceAll("\\", "/");
}

/** The entry chunk of an SSR test bundle: the module the test imports. */
export function entryChunk(bundle: BuildOutput) {
  const entry = bundle.output.find((output) => output.type === "chunk" && output.isEntry);
  assert.ok(entry?.type === "chunk", "the bundle has an entry chunk");
  return entry;
}

/**
 * Read a CSS entry file and recursively inline local `@import "./..."` / `"../..."` rules so
 * PostCSS and regex assertions inspect the same modularized stylesheet tree Vite bundles.
 */
export async function readBundledCss(target: string | URL, seen = new Set<string>()): Promise<string> {
  const filePath = target instanceof URL ? fileURLToPath(target) : resolve(target);
  if (seen.has(filePath)) return "";
  seen.add(filePath);
  const raw = await readFile(filePath, "utf8");
  const baseDir = dirname(filePath);
  const parts: string[] = [];
  const pattern = /@import\s+(?:url\(\s*)?["'](\.[^"']+)["']\s*\)?\s*;/gu;
  let lastIndex = 0;
  for (const match of raw.matchAll(pattern)) {
    const start = match.index ?? 0;
    parts.push(raw.slice(lastIndex, start));
    parts.push(await readBundledCss(resolve(baseDir, match[1]!), seen));
    lastIndex = start + match[0].length;
  }
  parts.push(raw.slice(lastIndex));
  return parts.join("\n");
}
