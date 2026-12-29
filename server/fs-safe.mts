// Symlink-safe filesystem containment and atomic write guard.
// Walks path components with lstat/realpath to defeat path traversal, symlink escapes,
// and dangling-symlink redirections, and writes atomically via temp file + rename
// with Windows EPERM/EBUSY retry and guaranteed finally cleanup.
import { randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";

export type FsSafeErrorCode =
  | "INVALID_PATH"
  | "PATH_TRAVERSAL"
  | "SYMLINK_ESCAPE"
  | "PATH_IS_ROOT"
  | "NOT_A_DIRECTORY"
  | "TARGET_IS_DIRECTORY"
  | "ENOENT";

export class FsSafeError extends Error {
  readonly code: FsSafeErrorCode;
  readonly status: number;

  constructor(message: string, code: FsSafeErrorCode, status = 403) {
    super(message);
    this.name = "FsSafeError";
    this.code = code;
    this.status = status;
  }
}

export interface AssertInsideOptions {
  /** Whether `targetPath` resolving to `root` itself is permitted. Defaults to true. */
  allowRoot?: boolean;
  /** Reject ANY symlink component (even one pointing inside `root`). Defaults to false. */
  rejectSymlinks?: boolean;
  /** Require that `targetPath` already exists on disk. Defaults to false. */
  mustExist?: boolean;
}

export interface WriteInsideOptions {
  /** Text encoding when `content` is a string. Defaults to "utf8". */
  encoding?: BufferEncoding;
  /** File mode for the newly created file (POSIX). Defaults to 0o644. */
  mode?: number;
  /** Directory mode when creating missing parent directories (POSIX). Defaults to 0o755. */
  dirMode?: number;
  /** Automatically create missing parent directories inside `root`. Defaults to true. */
  createDirs?: boolean;
  /** Call fsync on the temp file handle before renaming. Defaults to false. */
  fsync?: boolean;
  /** Optional mtime (in ms) to set on the temp file handle atomically before renaming into place. */
  preserveMtimeMs?: number;
  /** Permit internal symlinks (still rejects escapes and dangling symlinks). Defaults to false. */
  allowSymlinks?: boolean;
  /** Maximum retries on transient Windows EPERM/EBUSY/EACCES rename errors. Defaults to 5. */
  maxRetries?: number;
  /** Base delay in ms for rename retries (scaled linearly per attempt). Defaults to 50. */
  retryDelayMs?: number;
  /** Override rename implementation for deterministic tests. */
  renameImpl?: (from: string, to: string) => Promise<void>;
  /** Override platform check for retry tests (defaults to process.platform). */
  platform?: NodeJS.Platform;
}

const WIN_DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function pathApiFor(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function normalizeForCompare(filePath: string, platform: NodeJS.Platform = process.platform): string {
  const api = pathApiFor(platform);
  const resolved = api.resolve(filePath);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Pure lexical containment check handling Windows case-insensitivity and cross-drive paths. */
export function isPathInside(
  root: string,
  candidate: string,
  options: { allowRoot?: boolean; platform?: NodeJS.Platform } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const allowRoot = options.allowRoot ?? true;
  const api = pathApiFor(platform);
  const normRoot = normalizeForCompare(root, platform);
  const normCandidate = normalizeForCompare(candidate, platform);
  const rel = api.relative(normRoot, normCandidate);
  if (rel === "") return allowRoot;
  if (rel === ".." || rel.startsWith(`..${api.sep}`) || api.isAbsolute(rel)) return false;
  return true;
}

function splitRelativeSegments(relPath: string): string[] {
  if (relPath.includes("\0")) {
    throw new FsSafeError("Path contains a NUL byte.", "INVALID_PATH", 400);
  }
  if (WIN_DRIVE_RELATIVE.test(relPath)) {
    throw new FsSafeError("Drive-relative paths are not allowed.", "INVALID_PATH", 400);
  }
  const rawParts = relPath.split(/[\\/]+/);
  const parts: string[] = [];
  for (const part of rawParts) {
    if (!part || part === ".") continue;
    parts.push(part);
  }
  return parts;
}

async function resolveRootDirectory(root: string): Promise<string> {
  if (typeof root !== "string" || !root.trim() || root.includes("\0")) {
    throw new FsSafeError("Root directory path is invalid.", "INVALID_PATH", 400);
  }
  const realRoot = await fs.realpath(path.resolve(root));
  const stat = await fs.lstat(realRoot);
  if (!stat.isDirectory()) {
    throw new FsSafeError("Root path is not a directory.", "NOT_A_DIRECTORY", 400);
  }
  return realRoot;
}

/**
 * Verify that `targetPath` (relative to `root` or absolute) resolves strictly inside `root`.
 * Walks every existing path component with `lstat` and `realpath` so path traversal (`..`),
 * symlink escapes, and dangling symlinks pointing outside `root` are always rejected.
 * Returns the canonical resolved path inside `root`.
 */
export async function assertInside(
  root: string,
  targetPath: string,
  options: AssertInsideOptions = {},
): Promise<string> {
  const allowRoot = options.allowRoot ?? true;
  const rejectSymlinks = options.rejectSymlinks ?? false;
  const mustExist = options.mustExist ?? false;

  if (typeof targetPath !== "string" || targetPath.includes("\0")) {
    throw new FsSafeError("Target path is invalid.", "INVALID_PATH", 400);
  }

  const realRoot = await resolveRootDirectory(root);
  const resolvedRootRaw = path.resolve(root);

  let relInput: string;
  if (path.isAbsolute(targetPath)) {
    const resolvedTarget = path.resolve(targetPath);
    if (isPathInside(realRoot, resolvedTarget, { allowRoot: true })) {
      relInput = path.relative(realRoot, resolvedTarget);
    } else if (isPathInside(resolvedRootRaw, resolvedTarget, { allowRoot: true })) {
      relInput = path.relative(resolvedRootRaw, resolvedTarget);
    } else {
      throw new FsSafeError("Target path escapes root directory.", "PATH_TRAVERSAL", 403);
    }
  } else {
    if (WIN_DRIVE_RELATIVE.test(targetPath)) {
      throw new FsSafeError("Drive-relative paths are not allowed.", "INVALID_PATH", 400);
    }
    relInput = targetPath;
  }

  const rawSegments = splitRelativeSegments(relInput);

  // Walk segments in order without collapsing `..` first, so `symlink/../outside` cannot slip past.
  let current = realRoot;
  let missingIndex = -1;

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (seg === "..") {
      const parent = path.dirname(current);
      if (parent === current || !isPathInside(realRoot, parent, { allowRoot: true })) {
        throw new FsSafeError("Path traversal escapes root directory.", "PATH_TRAVERSAL", 403);
      }
      current = parent;
      continue;
    }

    const next = path.join(current, seg);
    if (!isPathInside(realRoot, next, { allowRoot: true })) {
      throw new FsSafeError("Resolved path escapes root directory.", "PATH_TRAVERSAL", 403);
    }

    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (mustExist) {
          throw new FsSafeError("Target path does not exist.", "ENOENT", 404);
        }
        missingIndex = i;
        break;
      }
      throw error;
    }

    if (stat.isSymbolicLink()) {
      if (rejectSymlinks) {
        throw new FsSafeError("Symbolic links are not permitted on this path.", "SYMLINK_ESCAPE", 403);
      }
      let realTarget: string;
      try {
        realTarget = await fs.realpath(next);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new FsSafeError("Dangling symbolic link rejected.", "SYMLINK_ESCAPE", 403);
        }
        throw error;
      }
      if (!isPathInside(realRoot, realTarget, { allowRoot: true })) {
        throw new FsSafeError("Symbolic link escapes root directory.", "SYMLINK_ESCAPE", 403);
      }
      // If more path components follow, the resolved symlink target must be a directory.
      if (i < rawSegments.length - 1) {
        const realStat = await fs.stat(realTarget);
        if (!realStat.isDirectory()) {
          throw new FsSafeError("Path parent is not a directory.", "NOT_A_DIRECTORY", 400);
        }
      }
      current = realTarget;
      continue;
    }

    if (i < rawSegments.length - 1 && !stat.isDirectory()) {
      throw new FsSafeError("Path parent is not a directory.", "NOT_A_DIRECTORY", 400);
    }

    current = next;
  }

  // Append any not-yet-existing trailing components while still enforcing lexical containment.
  if (missingIndex >= 0) {
    for (let i = missingIndex; i < rawSegments.length; i++) {
      const seg = rawSegments[i];
      if (seg === "..") {
        throw new FsSafeError("Path traversal through non-existent components is not allowed.", "PATH_TRAVERSAL", 403);
      }
      current = path.join(current, seg);
      if (!isPathInside(realRoot, current, { allowRoot: true })) {
        throw new FsSafeError("Target path escapes root directory.", "PATH_TRAVERSAL", 403);
      }
    }
  }

  if (!isPathInside(realRoot, current, { allowRoot })) {
    if (isPathInside(realRoot, current, { allowRoot: true })) {
      throw new FsSafeError("Target path cannot be the root directory itself.", "PATH_IS_ROOT", 400);
    }
    throw new FsSafeError("Target path escapes root directory.", "PATH_TRAVERSAL", 403);
  }

  return current;
}

async function ensureDirsInside(
  realRoot: string,
  targetDir: string,
  options: { dirMode?: number; allowSymlinks: boolean },
): Promise<string> {
  const rel = path.relative(realRoot, targetDir);
  if (!rel) return realRoot;
  const segments = splitRelativeSegments(rel);
  let current = realRoot;

  for (const seg of segments) {
    if (seg === "..") {
      throw new FsSafeError("Directory path escapes root.", "PATH_TRAVERSAL", 403);
    }
    const next = path.join(current, seg);
    let stat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
    try {
      stat = await fs.lstat(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (!stat) {
      try {
        await fs.mkdir(next, options.dirMode !== undefined ? { mode: options.dirMode } : undefined);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      stat = await fs.lstat(next);
    }

    if (stat.isSymbolicLink()) {
      if (!options.allowSymlinks) {
        throw new FsSafeError("Refusing to traverse symbolic link while creating directories.", "SYMLINK_ESCAPE", 403);
      }
      const resolved = await fs.realpath(next).catch(() => {
        throw new FsSafeError("Dangling symbolic link rejected.", "SYMLINK_ESCAPE", 403);
      });
      if (!isPathInside(realRoot, resolved, { allowRoot: true })) {
        throw new FsSafeError("Symbolic link escapes root directory.", "SYMLINK_ESCAPE", 403);
      }
      const realStat = await fs.stat(resolved);
      if (!realStat.isDirectory()) {
        throw new FsSafeError("Path parent is not a directory.", "NOT_A_DIRECTORY", 400);
      }
      current = resolved;
      continue;
    }

    if (!stat.isDirectory()) {
      throw new FsSafeError("Path parent is not a directory.", "NOT_A_DIRECTORY", 400);
    }
    current = next;
  }

  const canonicalDir = await fs.realpath(current);
  if (!isPathInside(realRoot, canonicalDir, { allowRoot: true })) {
    throw new FsSafeError("Parent directory escapes root.", "SYMLINK_ESCAPE", 403);
  }
  return canonicalDir;
}

/**
 * Atomically write `content` to `relPath` strictly inside `root`.
 * Rejects absolute paths, path traversal (`..`), symlink escapes, and symlinks by default.
 * Writes via a unique temp file in the verified parent directory + `rename` with Windows
 * `EPERM`/`EBUSY`/`EACCES` retries, always cleaning up temp files in `finally`.
 */
export async function writeInside(
  root: string,
  relPath: string,
  content: string | Uint8Array,
  options: WriteInsideOptions = {},
): Promise<string> {
  if (typeof relPath !== "string" || !relPath.trim() || relPath.includes("\0")) {
    throw new FsSafeError("Relative write path is invalid.", "INVALID_PATH", 400);
  }
  if (path.isAbsolute(relPath) || WIN_DRIVE_RELATIVE.test(relPath)) {
    throw new FsSafeError("writeInside requires a relative path inside root.", "PATH_TRAVERSAL", 403);
  }

  const rawSegments = splitRelativeSegments(relPath);
  if (rawSegments.length === 0) {
    throw new FsSafeError("writeInside target cannot be the root directory.", "PATH_IS_ROOT", 400);
  }
  if (rawSegments.some((seg) => seg === "..")) {
    throw new FsSafeError("Path traversal ('..') is not permitted in writeInside.", "PATH_TRAVERSAL", 403);
  }

  const allowSymlinks = options.allowSymlinks ?? false;
  const createDirs = options.createDirs ?? true;
  const encoding = options.encoding ?? "utf8";
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 5));
  const retryDelayMs = Math.max(0, Math.floor(options.retryDelayMs ?? 50));
  const renameImpl = options.renameImpl ?? ((from, to) => fs.rename(from, to));
  const platform = options.platform ?? process.platform;

  const realRoot = await resolveRootDirectory(root);
  const safeTarget = await assertInside(realRoot, relPath, {
    allowRoot: false,
    rejectSymlinks: !allowSymlinks,
  });

  const targetParent = path.dirname(safeTarget);
  const fileName = path.basename(safeTarget);

  let verifiedParent: string;
  if (createDirs) {
    verifiedParent = await ensureDirsInside(realRoot, targetParent, {
      dirMode: options.dirMode,
      allowSymlinks,
    });
  } else {
    verifiedParent = await assertInside(realRoot, targetParent, {
      allowRoot: true,
      rejectSymlinks: !allowSymlinks,
      mustExist: true,
    });
    const parentStat = await fs.lstat(verifiedParent);
    if (!parentStat.isDirectory()) {
      throw new FsSafeError("Parent path is not a directory.", "NOT_A_DIRECTORY", 400);
    }
  }

  const finalTarget = path.join(verifiedParent, fileName);
  if (!isPathInside(realRoot, finalTarget, { allowRoot: false })) {
    throw new FsSafeError("Final write target escapes root directory.", "PATH_TRAVERSAL", 403);
  }

  // Verify existing target (if any) is not a directory or disallowed symlink.
  let existingMode: number | undefined;
  try {
    const targetStat = await fs.lstat(finalTarget);
    if (targetStat.isSymbolicLink() && !allowSymlinks) {
      throw new FsSafeError("Refusing to overwrite a symbolic link.", "SYMLINK_ESCAPE", 403);
    }
    if (targetStat.isDirectory()) {
      throw new FsSafeError("Cannot overwrite a directory with a file.", "TARGET_IS_DIRECTORY", 400);
    }
    existingMode = targetStat.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const mode = options.mode ?? existingMode ?? 0o644;
  const tempPath = path.join(
    verifiedParent,
    `.${fileName}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );

  const openFlags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

  let handle: fs.FileHandle | undefined;
  let renamed = false;

  try {
    handle = await fs.open(tempPath, openFlags, mode);
    if (typeof content === "string") {
      await handle.writeFile(content, { encoding });
    } else {
      await handle.writeFile(content);
    }
    if (options.fsync) {
      await handle.sync();
    }
    await handle.close();
    handle = undefined;
    if (typeof options.preserveMtimeMs === "number" && Number.isFinite(options.preserveMtimeMs) && options.preserveMtimeMs > 0) {
      const sec = (Math.floor(options.preserveMtimeMs) + 0.5) / 1000;
      await fs.utimes(tempPath, sec, sec);
    }

    // Re-verify parent containment right before rename to narrow TOCTOU windows.
    const parentReal = await fs.realpath(verifiedParent);
    if (!isPathInside(realRoot, parentReal, { allowRoot: true })) {
      throw new FsSafeError("Parent directory moved outside root before commit.", "SYMLINK_ESCAPE", 403);
    }

    for (let attempt = 0; ; attempt++) {
      try {
        await renameImpl(tempPath, finalTarget);
        renamed = true;
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        const retryable = platform === "win32" && RETRYABLE_RENAME_CODES.has(code);
        if (!retryable || attempt >= maxRetries) throw error;
        if (retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)));
        }
      }
    }
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
    if (!renamed) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
    }
  }

  return finalTarget;
}
