import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { assertInside, FsSafeError, isPathInside, writeInside } from "./fs-safe.mts";

async function createDirLink(target: string, linkPath: string): Promise<boolean> {
  try {
    // Directory junctions work on Windows without Developer Mode or Administrator privileges.
    await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  }
}

async function createFileLink(target: string, linkPath: string): Promise<boolean> {
  try {
    await symlink(target, linkPath, "file");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  }
}

test("isPathInside handles containment, root flag, traversal, and Windows case-insensitivity", () => {
  assert.equal(isPathInside("/srv/root", "/srv/root/a/b.txt"), true);
  assert.equal(isPathInside("/srv/root", "/srv/root"), true);
  assert.equal(isPathInside("/srv/root", "/srv/root", { allowRoot: false }), false);
  assert.equal(isPathInside("/srv/root", "/srv/root-evil/a.txt"), false);
  assert.equal(isPathInside("/srv/root", "/srv/other"), false);
  assert.equal(isPathInside("/srv/root", "/srv/root/../etc/passwd"), false);
  assert.equal(isPathInside("C:\\Users\\Bot", "c:\\users\\bot\\notes.md", { platform: "win32" }), true);
});

test("assertInside allows normal nested paths and rejects path traversal, NUL bytes, and escapes", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "threebot-fs-safe-"));
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  try {
    await mkdir(path.join(root, "sub"), { recursive: true });
    await mkdir(outside, { recursive: true });
    const realRoot = await realpath(root);

    assert.equal(await assertInside(root, "sub/file.txt"), path.join(realRoot, "sub", "file.txt"));
    assert.equal(await assertInside(root, path.join(root, "sub", "new.txt")), path.join(realRoot, "sub", "new.txt"));
    assert.equal(await assertInside(root, "."), realRoot);

    await assert.rejects(
      () => assertInside(root, ".", { allowRoot: false }),
      (error: unknown) => error instanceof FsSafeError && error.code === "PATH_IS_ROOT",
    );
    await assert.rejects(
      () => assertInside(root, "../outside/secret.txt"),
      (error: unknown) => error instanceof FsSafeError && error.code === "PATH_TRAVERSAL",
    );
    await assert.rejects(
      () => assertInside(root, "sub/../../outside/secret.txt"),
      (error: unknown) => error instanceof FsSafeError && error.code === "PATH_TRAVERSAL",
    );
    await assert.rejects(
      () => assertInside(root, path.join(outside, "secret.txt")),
      (error: unknown) => error instanceof FsSafeError && error.code === "PATH_TRAVERSAL",
    );
    await assert.rejects(
      () => assertInside(root, "sub/bad\0name.txt"),
      (error: unknown) => error instanceof FsSafeError && error.code === "INVALID_PATH",
    );
    await assert.rejects(
      () => assertInside(root, "sub/missing.txt", { mustExist: true }),
      (error: unknown) => error instanceof FsSafeError && error.code === "ENOENT",
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("assertInside and writeInside reject directory symlink/junction escapes outside root", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "threebot-fs-symlink-"));
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  try {
    await mkdir(path.join(root, "inner"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "victim.txt"), "untouched");

    const escapeLink = path.join(root, "escape");
    const created = await createDirLink(outside, escapeLink);
    assert.equal(created, true, "directory symlink/junction must be creatable in test environment");

    // Direct escape through symlinked directory.
    await assert.rejects(
      () => assertInside(root, "escape/victim.txt"),
      (error: unknown) => error instanceof FsSafeError && error.code === "SYMLINK_ESCAPE",
    );
    await assert.rejects(
      () => assertInside(root, "escape/new-sub/file.txt"),
      (error: unknown) => error instanceof FsSafeError && error.code === "SYMLINK_ESCAPE",
    );
    await assert.rejects(
      () => writeInside(root, "escape/victim.txt", "pwned"),
      (error: unknown) => error instanceof FsSafeError && error.code === "SYMLINK_ESCAPE",
    );
    // Traversal through symlink (escape/../outside) must also fail.
    await assert.rejects(
      () => assertInside(root, "escape/../outside/victim.txt"),
      (error: unknown) => error instanceof FsSafeError && error.code === "SYMLINK_ESCAPE",
    );

    // Internal symlink stays allowed for assertInside (unless rejectSymlinks) but blocked on writeInside by default.
    const internalLink = path.join(root, "alias");
    assert.equal(await createDirLink(path.join(root, "inner"), internalLink), true);
    const realRoot = await realpath(root);
    assert.equal(await assertInside(root, "alias/note.txt"), path.join(realRoot, "inner", "note.txt"));
    await assert.rejects(
      () => assertInside(root, "alias/note.txt", { rejectSymlinks: true }),
      (error: unknown) => error instanceof FsSafeError && error.code === "SYMLINK_ESCAPE",
    );
    await assert.rejects(
      () => writeInside(root, "alias/note.txt", "blocked"),
      (error: unknown) => error instanceof FsSafeError && error.code === "SYMLINK_ESCAPE",
    );

    // Outside victim file remains untouched.
    assert.equal(await readFile(path.join(outside, "victim.txt"), "utf8"), "untouched");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("assertInside and writeInside reject dangling symlinks and file symlink escapes when supported", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "threebot-fs-dangling-"));
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  try {
    await mkdir(root, { recursive: true });
    await mkdir(outside, { recursive: true });

    const dangling = path.join(root, "dangling");
    const createdDirDangling = await createDirLink(path.join(outside, "nonexistent-dir"), dangling);
    if (createdDirDangling) {
      await assert.rejects(
        () => assertInside(root, "dangling/out.txt"),
        (error: unknown) => error instanceof FsSafeError && error.code === "SYMLINK_ESCAPE",
      );
      await assert.rejects(
        () => writeInside(root, "dangling/out.txt", "nope"),
        (error: unknown) => error instanceof FsSafeError && error.code === "SYMLINK_ESCAPE",
      );
    }

    const outsideFile = path.join(outside, "target.txt");
    await writeFile(outsideFile, "original");
    const fileLink = path.join(root, "file-link.txt");
    const createdFileLink = await createFileLink(outsideFile, fileLink);
    if (!createdFileLink) {
      t.diagnostic("File symlinks require elevated privileges on this Windows host; verified via directory junctions.");
      return;
    }

    await assert.rejects(
      () => assertInside(root, "file-link.txt"),
      (error: unknown) => error instanceof FsSafeError && error.code === "SYMLINK_ESCAPE",
    );
    await assert.rejects(
      () => writeInside(root, "file-link.txt", "overwritten"),
      (error: unknown) => error instanceof FsSafeError && error.code === "SYMLINK_ESCAPE",
    );
    assert.equal(await readFile(outsideFile, "utf8"), "original");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("writeInside writes atomically, creates nested dirs, rejects invalid targets, retries Windows EPERM/EBUSY, and cleans temp files on failure", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "threebot-fs-write-"));
  const root = path.join(base, "root");
  try {
    await mkdir(root, { recursive: true });
    const realRoot = await realpath(root);

    // Creates nested directories and writes string + binary content.
    const written = await writeInside(root, "a/b/config.json", '{"ok":true}\n', { fsync: true });
    assert.equal(written, path.join(realRoot, "a", "b", "config.json"));
    assert.equal(await readFile(written, "utf8"), '{"ok":true}\n');
    const entriesAfterOk = await readdir(path.join(realRoot, "a", "b"));
    assert.deepEqual(entriesAfterOk, ["config.json"], "no temp file remains after write");

    // Binary write overwrite.
    const binPath = await writeInside(root, "a/b/blob.bin", Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    assert.deepEqual(await readFile(binPath), Buffer.from([0xde, 0xad, 0xbe, 0xef]));

    // Reject absolute path, traversal, empty path, overwriting a directory.
    await assert.rejects(
      () => writeInside(root, path.join(root, "abs.txt"), "x"),
      (error: unknown) => error instanceof FsSafeError && error.code === "PATH_TRAVERSAL",
    );
    await assert.rejects(
      () => writeInside(root, "a/../escape.txt", "x"),
      (error: unknown) => error instanceof FsSafeError && error.code === "PATH_TRAVERSAL",
    );
    await assert.rejects(
      () => writeInside(root, "a/b", "x"),
      (error: unknown) => error instanceof FsSafeError && error.code === "TARGET_IS_DIRECTORY",
    );

    // Retry transient Windows EPERM / EBUSY rename errors and succeed on attempt 3.
    let attempts = 0;
    const { rename } = await import("node:fs/promises");
    await writeInside(root, "retry.txt", "recovered", {
      platform: "win32",
      retryDelayMs: 1,
      maxRetries: 4,
      renameImpl: async (from, to) => {
        attempts++;
        if (attempts === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        if (attempts === 2) throw Object.assign(new Error("perm"), { code: "EPERM" });
        await rename(from, to);
      },
    });
    assert.equal(attempts, 3);
    assert.equal(await readFile(path.join(realRoot, "retry.txt"), "utf8"), "recovered");

    // Permanent rename failure cleans up temp file in finally.
    await assert.rejects(
      () =>
        writeInside(root, "fail-clean.txt", "never", {
          platform: "win32",
          retryDelayMs: 1,
          maxRetries: 2,
          renameImpl: async () => {
            throw Object.assign(new Error("locked forever"), { code: "EBUSY" });
          },
        }),
      /locked forever/,
    );
    const rootEntries = await readdir(realRoot);
    assert.equal(
      rootEntries.some((name) => name.includes("fail-clean.txt")),
      false,
      `temp file must be cleaned up on rename failure (found: ${rootEntries.join(", ")})`,
    );

    // Verify file mode on POSIX.
    if (process.platform !== "win32") {
      const secretFile = await writeInside(root, "private.key", "secret", { mode: 0o600 });
      assert.equal((await lstat(secretFile)).mode & 0o777, 0o600);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("writeInside applies preserveMtimeMs to the temp file atomically before renaming into place (#558)", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "fs-safe-mtime-"));
  try {
    const preservedMs = Date.UTC(2025, 0, 1, 0, 0, 0);
    let observedTempMtimeMs: number | null = null;
    await writeInside(base, "AGENTS.md", "hello\n", {
      preserveMtimeMs: preservedMs,
      renameImpl: async (from, to) => {
        observedTempMtimeMs = Math.floor((await stat(from)).mtimeMs);
        await rename(from, to);
      },
    });
    assert.equal(observedTempMtimeMs, preservedMs, "temp file carries preserved mtime before rename");
    assert.equal(Math.floor((await stat(path.join(base, "AGENTS.md"))).mtimeMs), preservedMs, "published file never exposes a fresh mtime");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
