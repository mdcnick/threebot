import assert from "node:assert/strict";
import { existsSync, openSync, writeSync, closeSync, constants } from "node:fs";
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { rotatableLogs, rotateLogIfNeeded, rotateLogs, startLogRotation } from "./log-rotate.mts";

const posix = process.platform !== "win32";

async function dir(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(path.join(tmpdir(), "tb-logrotate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("a small or missing log is left alone", async (t) => {
  const root = await dir(t);
  const file = path.join(root, "gateway.log");
  assert.equal(await rotateLogIfNeeded(file, { maxBytes: 10 }), false);
  await writeFile(file, "short\n");
  assert.equal(await rotateLogIfNeeded(file, { maxBytes: 10 }), false);
  assert.equal(await readFile(file, "utf8"), "short\n");
  assert.equal(existsSync(`${file}.1`), false);
});

test("a big log is copied to .1 and emptied in place, keeping the same file", async (t) => {
  const root = await dir(t);
  const file = path.join(root, "gateway.log");
  const body = "x".repeat(200_000) + "\nlast line\n";
  await writeFile(file, body);
  const before = await lstat(file);
  assert.equal(await rotateLogIfNeeded(file, { maxBytes: 1000 }), true);
  assert.equal(await readFile(`${file}.1`, "utf8"), body);
  assert.equal((await lstat(file)).size, 0);
  // Same inode: systemd's open O_APPEND descriptor keeps writing to the live log.
  if (posix) assert.equal((await lstat(file)).ino, before.ino);
});

test("an O_APPEND writer that holds the log open keeps writing to it after a rotation", async (t) => {
  const root = await dir(t);
  const file = path.join(root, "gateway.log");
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND);
  t.after(() => closeSync(fd));
  writeSync(fd, "a".repeat(5000) + "\n");
  assert.equal(await rotateLogIfNeeded(file, { maxBytes: 100 }), true);
  writeSync(fd, "after rotation\n");
  // No hole of NUL bytes where the old content was: O_APPEND writes at the new end.
  assert.equal(await readFile(file, "utf8"), "after rotation\n");
  assert.match(await readFile(`${file}.1`, "utf8"), /^a{5000}\n$/);
});

test("older copies shift up and only `keep` of them stay", async (t) => {
  const root = await dir(t);
  const file = path.join(root, "update.log");
  for (const round of [1, 2, 3, 4, 5]) {
    await writeFile(file, `round ${round} `.padEnd(500, "."));
    assert.equal(await rotateLogIfNeeded(file, { maxBytes: 100, keep: 3 }), true);
  }
  assert.match(await readFile(`${file}.1`, "utf8"), /^round 5/);
  assert.match(await readFile(`${file}.2`, "utf8"), /^round 4/);
  assert.match(await readFile(`${file}.3`, "utf8"), /^round 3/);
  assert.equal(existsSync(`${file}.4`), false);
});

/** Links a file. Windows needs a privilege for that (CI has it); without it, a junction to the folder stands in. */
async function linkFile(target: string, at: string) {
  try { await symlink(target, at, "file"); } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    await symlink(path.dirname(target), at, "junction");
  }
}

test("a linked log is never followed or truncated", async (t) => {
  const root = await dir(t);
  const victim = path.join(root, "important.txt");
  const body = "do not touch ".repeat(1000);
  await writeFile(victim, body);
  const file = path.join(root, "gateway.log");
  await linkFile(victim, file);
  assert.equal(await rotateLogIfNeeded(file, { maxBytes: 10 }), false);
  assert.equal((await lstat(file)).isSymbolicLink(), true);
  assert.equal(await readFile(victim, "utf8"), body);
  assert.equal(existsSync(`${file}.1`), false);
});

test("a link planted at a rotated copy's path is replaced, not written through", async (t) => {
  const root = await dir(t);
  const victim = path.join(root, "victim.txt");
  await writeFile(victim, "keep me");
  const file = path.join(root, "gateway.log");
  await writeFile(file, "y".repeat(1000));
  // keep: 1 means file.1 is dropped first; a link there is removed, its target is not.
  await linkFile(victim, `${file}.1`);
  assert.equal(await rotateLogIfNeeded(file, { maxBytes: 10, keep: 1 }), true);
  assert.equal(await readFile(victim, "utf8"), "keep me");
  assert.equal((await lstat(`${file}.1`)).isSymbolicLink(), false);
  assert.equal(await readFile(`${file}.1`, "utf8"), "y".repeat(1000));
});

test("rotateLogs handles every growing log in the folder and reports failures without throwing", async (t) => {
  const root = await dir(t);
  await writeFile(path.join(root, "gateway.log"), "g".repeat(300));
  await writeFile(path.join(root, "update.log"), "u");
  const warnings: string[] = [];
  const rotated = await rotateLogs(root, { maxBytes: 100, files: ["gateway.log", "update.log"], warn: (message) => warnings.push(message) });
  assert.deepEqual(rotated, [path.join(root, "gateway.log")]);
  assert.deepEqual(warnings, []);
  await assert.rejects(() => rotateLogIfNeeded(path.join(root, "gateway.log"), { maxBytes: 0 }), /maxBytes/);
});

test("Windows leaves gateway.log alone: cmd's >> writer has no O_APPEND", () => {
  assert.deepEqual(rotatableLogs("win32"), ["update.log", "t3-serve.log"]);
  assert.deepEqual(rotatableLogs("linux"), ["gateway.log", "update.log", "t3-serve.log"]);
});

test("startLogRotation rotates right away and stops cleanly", async (t) => {
  const root = await dir(t);
  await writeFile(path.join(root, "gateway.log"), "z".repeat(300));
  const logged: string[] = [];
  const stop = startLogRotation(root, { maxBytes: 100, intervalMs: 60_000, files: ["gateway.log"], log: (message) => logged.push(message) });
  t.after(stop);
  const deadline = Date.now() + 5000;
  while (!logged.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(logged, [`[logs] Rotated ${path.join(root, "gateway.log")}`]);
});
