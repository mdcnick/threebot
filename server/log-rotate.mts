// Size-based rotation for the logs Threebot appends to forever: logs/gateway.log (the service's
// stdout and stderr), logs/update.log and logs/t3-serve.log. A small VPS disk must not fill up over
// months, and there is no logrotate config to rely on.
//
// It copies and truncates rather than renaming: systemd (`StandardOutput=append:`), launchd and the
// Windows runner hold the file open with O_APPEND, so the same inode has to stay in place. After the
// truncate their next write lands at the new end, offset 0, with nothing lost but whatever is written
// in the moment between the copy and the truncate.
//
// Never follows a link: a log path, or a rotated copy's path, that is a symlink is left alone, so a
// planted link can't make this overwrite or truncate a file elsewhere.
import { constants, promises as fs } from "node:fs";
import path from "node:path";

export const LOG_MAX_BYTES = 10 * 1024 * 1024;
export const LOG_KEEP = 3;
/** How often the gateway checks: often enough that 10 MiB is the most a log overshoots by on a quiet box. */
export const LOG_ROTATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** The logs under THREEBOT_HOME/logs that only ever grow. */
export const ROTATED_LOGS = ["gateway.log", "update.log", "t3-serve.log"];

/**
 * The logs that are safe to copy-truncate here. On Windows the runner writes gateway.log through cmd's
 * `>>`, which seeks to the end once and keeps its own offset (no O_APPEND): after a truncate its next
 * write lands at the old offset, so the file would never shrink. It is left alone there.
 */
export const rotatableLogs = (platform: NodeJS.Platform = process.platform) =>
  platform === "win32" ? ROTATED_LOGS.filter((name) => name !== "gateway.log") : [...ROTATED_LOGS];

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const CHUNK = 64 * 1024;

export type RotateOptions = { maxBytes?: number; keep?: number };

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

/** lstat that answers null for a missing path. */
async function lstatOrNull(file: string) {
  try { return await fs.lstat(file); } catch (error) { if (isMissing(error)) return null; throw error; }
}

/**
 * When `file` is a regular file over `maxBytes`, keep a copy as `file.1` (older copies move to
 * `.2` … `.keep`, the oldest is dropped) and empty `file` in place. Returns whether it rotated.
 * A missing file, a small one, a symlink or anything that isn't a regular file is left alone.
 */
export async function rotateLogIfNeeded(file: string, { maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP }: RotateOptions = {}): Promise<boolean> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new Error("maxBytes must be a positive number.");
  const copies = Math.max(1, Math.floor(keep));
  const info = await lstatOrNull(file);
  if (!info || !info.isFile() || info.size <= maxBytes) return false;

  // O_NOFOLLOW: if the path became a link since the lstat, this fails instead of opening its target.
  const source = await fs.open(file, constants.O_RDWR | NOFOLLOW);
  try {
    const opened = await source.stat();
    if (!opened.isFile() || opened.size <= maxBytes) return false;

    // Shift older copies up: file.(n-1) → file.n, dropping the oldest. rename moves a link itself,
    // never its target, and unlink removes a link, not what it points at.
    await fs.rm(`${file}.${copies}`, { force: true });
    for (let n = copies - 1; n >= 1; n -= 1) {
      try { await fs.rename(`${file}.${n}`, `${file}.${n + 1}`); } catch (error) { if (!isMissing(error)) throw error; }
    }

    // O_EXCL + O_NOFOLLOW: a file (or link) someone put at file.1 in the meantime is never written through.
    const target = await fs.open(`${file}.1`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    try {
      const buffer = Buffer.allocUnsafe(CHUNK);
      let position = 0;
      for (;;) {
        const { bytesRead } = await source.read(buffer, 0, CHUNK, position);
        if (bytesRead === 0) break;
        await target.write(buffer, 0, bytesRead);
        position += bytesRead;
      }
    } finally {
      await target.close();
    }
    await source.truncate(0);
    return true;
  } finally {
    await source.close();
  }
}

/** Rotate every log in `dir` that only grows. Failures are reported per file and never thrown. */
export async function rotateLogs(dir: string, options: RotateOptions & { files?: string[]; warn?: (message: string) => void } = {}): Promise<string[]> {
  const { files = rotatableLogs(), warn = (message: string) => console.warn(message), ...rotate } = options;
  const rotated: string[] = [];
  for (const name of files) {
    const file = path.join(dir, name);
    try {
      if (await rotateLogIfNeeded(file, rotate)) rotated.push(file);
    } catch (error) {
      warn(`[logs] Couldn't rotate ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return rotated;
}

/**
 * Rotate now and then every LOG_ROTATE_INTERVAL_MS. The timer is unref'd, so it never keeps a
 * process alive. Returns a function that stops it.
 */
export function startLogRotation(dir: string, { intervalMs = LOG_ROTATE_INTERVAL_MS, log = (message: string) => console.log(message), ...options }: RotateOptions & { files?: string[]; intervalMs?: number; log?: (message: string) => void; warn?: (message: string) => void } = {}): () => void {
  const tick = () => void rotateLogs(dir, options).then((rotated) => {
    for (const file of rotated) log(`[logs] Rotated ${file}`);
  });
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
