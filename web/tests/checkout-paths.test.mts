// A checkout under a folder with a space (C:\Users\Some Name\...) must pass the tests (#362).
// `new URL(..., import.meta.url).pathname` percent-encodes the space (`Some%20Name`), which a bundler
// then can't find on disk; fileURLToPath gives the real path.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { buildOnce, entryChunk } from "./support.mts";

const repo = fileURLToPath(new URL("../../", import.meta.url));

// Bundles a virtual entry that re-exports `answer` from `file`, the way office-files and usage-panel do,
// and imports the result.
async function bundleAndImport(dir: string, file: string): Promise<number> {
  const bundle = await buildOnce({
    configFile: false,
    logLevel: "silent",
    build: { ssr: true, write: false, rollupOptions: { input: "virtual:spaced" } },
    plugins: [{
      name: "spaced",
      resolveId: (id) => (id === "virtual:spaced" ? "\0spaced" : undefined),
      load: (id) => (id === "\0spaced" ? `export { answer } from ${JSON.stringify(file)};` : undefined),
    }],
  });
  const out = join(dir, `entry-${Math.random().toString(36).slice(2)}.mjs`);
  await writeFile(out, entryChunk(bundle).code);
  return (await import(pathToFileURL(out).href)).answer;
}

test("a test in a checkout whose path has a space finds its source files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "threebot checkout with space-"));
  try {
    await mkdir(join(dir, "src", "lib"), { recursive: true });
    await writeFile(join(dir, "src", "lib", "helper.ts"), "export const answer: number = 42;\n");
    // What import.meta.url is for web/tests/<name>.test.mts in that checkout.
    const testUrl = pathToFileURL(join(dir, "tests", "spaced.test.mts")).href;

    // The fixed pattern: fileURLToPath keeps the space, so the bundler finds the file.
    const src = fileURLToPath(new URL("../src/lib/", testUrl));
    assert.ok(src.includes(" "));
    assert.equal(await bundleAndImport(dir, src + "helper.ts"), 42);

    // The old pattern percent-encodes the space and names no file on disk.
    const old = new URL("../src/lib/", testUrl).pathname;
    assert.match(old, /%20/);
    await assert.rejects(bundleAndImport(dir, old + "helper.ts"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Every .ts/.mts file under folder, skipping installed and built code.
async function* sources(folder: string): AsyncGenerator<string> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!["node_modules", "dist", ".git"].includes(entry.name)) yield* sources(join(folder, entry.name));
    } else if (/\.m?ts$/.test(entry.name)) {
      yield join(folder, entry.name);
    }
  }
}

test("no test turns its own location into a path with URL.pathname", async () => {
  const offenders: string[] = [];
  for (const folder of ["web/tests", "web/src", "server", "scripts", "shared"]) {
    for await (const file of sources(join(repo, folder))) {
      if (file.endsWith("checkout-paths.test.mts")) continue; // this file names the pattern
      // `new URL("…", import.meta.url).pathname`, the pattern that broke office-files and usage-panel.
      if (/import\.meta\.url\s*\)\s*\.pathname/.test(await readFile(file, "utf8"))) offenders.push(relative(repo, file));
    }
  }
  assert.deepEqual(offenders, [], "use fileURLToPath(new URL(..., import.meta.url)) instead");
});
