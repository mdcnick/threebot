#!/usr/bin/env node
// Measures this checkout, or compares it with another commit, on Threebot's heavy paths. Runs offline:
//   node scripts/bench/run.mts                                 this checkout alone
//   node scripts/bench/run.mts --base origin/main --rounds 10  alternating with a baseline
// Options: --suite web|server, --samples <per process>, --filter <part of a case's name>, --json <file>.
// Needs `npm run setup` once. Each round starts a fresh process per version and swaps which goes first,
// so a machine that slows down or warms up counts against both.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { compare, table, type Samples } from "./stats.mts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({ options: {
  base: { type: "string" }, rounds: { type: "string", default: "6" }, samples: { type: "string", default: "10" },
  suite: { type: "string" }, filter: { type: "string", default: "" }, json: { type: "string" },
} });
const rounds = Number(values.rounds), samples = Number(values.samples);
if (!(rounds >= 1) || !(samples >= 1) || (values.suite && !["web", "server"].includes(values.suite))) {
  console.error("Usage: run.mts [--base <commit>] [--rounds n] [--samples n] [--suite web|server] [--filter text] [--json file]");
  process.exit(2);
}
const suites = values.suite ? [values.suite] : ["web", "server"];
// Everything a run writes, the workers' databases included, goes in here and is gone when it ends, however it ends.
const scratch = mkdtempSync(path.join(tmpdir(), "threebot-bench-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(1));

function checked(command: string, args: string[], options: Parameters<typeof spawnSync>[2] = {}) {
  const result = spawnSync(command, args, { cwd: root, maxBuffer: 1 << 30, ...options });
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed: ${result.stderr}`);
  return result.stdout as Buffer;
}

/** The baseline's sources in a scratch folder, with this checkout's installed packages. */
function baseline(ref: string) {
  const dir = path.join(scratch, "base");
  mkdirSync(dir);
  checked("tar", ["-x"], { cwd: dir, input: checked("git", ["archive", ref, "web/src", "web/package.json", "server", "shared", "package.json"]) });
  for (const part of ["web", "server"]) symlinkSync(path.join(root, part, "node_modules"), path.join(dir, part, "node_modules"), "junction");
  return dir;
}

async function bundleWeb(name: string, dir: string) {
  const { build } = await import(pathToFileURL(createRequire(path.join(root, "web/package.json")).resolve("vite")).href);
  const outDir = path.join(scratch, `web-${name}`);
  await build({
    root: path.join(dir, "web"), configFile: false, logLevel: "error", ssr: { noExternal: true },
    resolve: { alias: { "@app": path.join(dir, "web/src") } },
    build: { ssr: path.join(root, "scripts/bench/web-entry.ts"), outDir, minify: false, rollupOptions: { output: { entryFileNames: "entry.mjs", codeSplitting: false } } },
  });
  return pathToFileURL(path.join(outDir, "entry.mjs")).href;
}

const versions = [...(values.base ? [{ name: "base", dir: baseline(values.base) }] : []), { name: "this", dir: root }];
const targets = new Map<string, string>();
for (const { name, dir } of versions) {
  targets.set(`server:${name}`, dir);
  if (suites.includes("web")) targets.set(`web:${name}`, await bundleWeb(name, dir));
}

const busy = loadavg()[0]! / availableParallelism();
if (busy > 0.25) console.error(`This machine is busy (load ${loadavg()[0]!.toFixed(1)}): expect noisy p95s.`);
const all = new Map<string, Samples>();
for (let round = 0; round < rounds; round++) {
  for (const { name } of round % 2 ? [...versions].reverse() : versions) {
    for (const suite of suites) {
      const output = String(checked(process.execPath, ["--expose-gc", "--no-warnings", "--max-old-space-size=3072", path.join(root, "scripts/bench/worker.mts"), suite, targets.get(`${suite}:${name}`)!, String(samples), values.filter],
        { env: { ...process.env, TMPDIR: scratch, TEMP: scratch, TMP: scratch } }));
      const measured = JSON.parse(output.slice(output.lastIndexOf("@@RESULT ") + 9));
      for (const [label, { unit, samples: taken }] of Object.entries<{ unit: string; samples: number[] }>(measured)) {
        const row = all.get(label) ?? { unit, versions: {} };
        (row.versions[name] ??= []).push(taken);
        all.set(label, row);
      }
      await new Promise(setImmediate); // Lets a signal that came during the run stop it here.
    }
  }
  console.error(`round ${round + 1} of ${rounds}`);
}
const rows = compare(all);
console.log(table(rows, Boolean(values.base)));
if (values.json) writeFileSync(values.json, JSON.stringify({ node: process.version, base: values.base ?? null, rounds, samples, rows }, null, 2) + "\n");
