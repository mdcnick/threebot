// Which GitHub issues a Threebot build already contains, computed offline from git history so the app can
// tell a user "the bug you reported shipped in the version you run" without asking GitHub or a model.
//
// Release builds write the manifest next to the server (server/shipped-issues.json, see
// scripts/release-files.mts). A development checkout without that file builds it from its own git history
// on first use. Missing, unreadable or corrupt data is an empty manifest: this never throws at startup.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { compareVersions } from "./release.mts";

export const SHIPPED_ISSUES_FILE = "shipped-issues.json";
export const SHIPPED_ISSUES_SCHEMA = 1;
export const SHIPPED_ISSUES_REPO = "swk-tools/threebot";

/** `sha` is the (abbreviated) commit that fixed it last: a user who said "still broken" is asked again only when it changes. */
export type ShippedIssue = { version: string; pr?: number; title?: string; sha?: string };
export type ShippedIssues = Record<string, ShippedIssue>;
export type ShippedManifest = { schema: number; repo: string; version: string; issues: ShippedIssues };

const VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,64})?$/;
const MAX_ISSUE = 10_000_000;
const MAX_TITLE = 140;
const SHA_RE = /^[0-9a-f]{7,40}$/;
/** A branch number further than this below its pull request is more likely "fix/404-page" than an issue. */
const BRANCH_ISSUE_WINDOW = 100;

export function isCleanVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION_RE.test(value);
}

/** -1/0/1 like compareVersions, or null when either side isn't a version (never throws). */
export function safeCompareVersions(a: string, b: string): number | null {
  try {
    const diff = compareVersions(a, b);
    return diff < 0 ? -1 : diff > 0 ? 1 : 0;
  } catch {
    return null;
  }
}

const validIssue = (n: number) => Number.isInteger(n) && n > 0 && n <= MAX_ISSUE;

/**
 * Issue numbers a commit message closes with GitHub's linking keywords (close/closes/closed,
 * fix/fixes/fixed, resolve/resolves/resolved), followed by `#N`, `owner/repo#N` or the issue URL of
 * `repo`. A bare `#N` (a PR reference in a squash title, a "see #N") is never treated as a fix.
 */
export function parseClosingRefs(message: string, repo = SHIPPED_ISSUES_REPO): number[] {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const target = `(?:#(\\d+)|${escaped}#(\\d+)|https?://github\\.com/${escaped}/issues/(\\d+))`;
  const re = new RegExp(`(?<![\\w-])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\b:?[ \\t]+${target}(?![\\w/])`, "gi");
  const found = new Set<number>();
  const text = String(message);
  for (const match of text.matchAll(re)) {
    // "Doesn't fix #7", "won't fix #9", "not fixed #8 yet" close nothing.
    const before = text.slice(Math.max(0, (match.index ?? 0) - 24), match.index).split(/\r?\n/).pop() ?? "";
    if (/(?:\bnot|n't|\bnever|\bno)\s+$/i.test(before)) continue;
    const n = Number(match[1] ?? match[2] ?? match[3]);
    if (validIssue(n)) found.add(n);
  }
  return [...found];
}

/**
 * A GitHub merge commit names the branch it merged: "Merge pull request #360 from someone/fix/359-slug".
 * By convention that branch carries the issue it fixes. Only an explicit fix/feature/issue prefix
 * followed by the number counts, and the issue must be older than the pull request and close to it in
 * number (so "fix/404-page" or "fix/1-click-install" isn't read as issue 404 or 1).
 */
export function parseMergedBranchIssue(subject: string): { issue: number; pr: number } | null {
  const merge = /^Merge pull request #(\d+) from [\w.-]+\/(\S+)$/.exec(String(subject).trim());
  if (!merge) return null;
  const pr = Number(merge[1]);
  const branch = /^(?:fix|fixes|bugfix|hotfix|bug|issue|issues|feat|feature)[/-](\d+)(?:[-_][\w.-]*)?$/i.exec(merge[2]);
  if (!branch) return null;
  const issue = Number(branch[1]);
  return validIssue(issue) && validIssue(pr) && issue < pr && pr - issue <= BRANCH_ISSUE_WINDOW ? { issue, pr } : null;
}

/** The pull request a commit came from: GitHub's merge subject or a squash title ending in "(#N)". */
export function prFromSubject(subject: string): number | undefined {
  const s = String(subject).trim();
  const n = Number(/^Merge pull request #(\d+)\b/.exec(s)?.[1] ?? /\(#(\d+)\)$/.exec(s)?.[1]);
  return validIssue(n) ? n : undefined;
}

export function cleanTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE - 1).trimEnd()}…` : text;
}

/** Validate untrusted manifest JSON into a clean map; anything malformed is dropped, never thrown. */
export function parseShippedManifest(raw: unknown): ShippedManifest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const data = raw as { schema?: unknown; repo?: unknown; version?: unknown; issues?: unknown };
  if (data.schema !== SHIPPED_ISSUES_SCHEMA) return null;
  if (!data.issues || typeof data.issues !== "object" || Array.isArray(data.issues)) return null;
  const issues: ShippedIssues = Object.create(null);
  for (const [key, value] of Object.entries(data.issues as Record<string, unknown>)) {
    if (!/^\d{1,8}$/.test(key) || !validIssue(Number(key))) continue;
    if (!value || typeof value !== "object") continue;
    const entry = value as { version?: unknown; pr?: unknown; title?: unknown; sha?: unknown };
    if (!isCleanVersion(entry.version)) continue;
    const clean: ShippedIssue = { version: entry.version };
    if (typeof entry.pr === "number" && validIssue(entry.pr)) clean.pr = entry.pr;
    const title = cleanTitle(entry.title);
    if (title) clean.title = title;
    if (typeof entry.sha === "string" && SHA_RE.test(entry.sha)) clean.sha = entry.sha;
    issues[String(Number(key))] = clean;
  }
  return {
    schema: SHIPPED_ISSUES_SCHEMA,
    repo: typeof data.repo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(data.repo) ? data.repo : SHIPPED_ISSUES_REPO,
    version: isCleanVersion(data.version) ? data.version : "0.0.0",
    issues,
  };
}

export function readShippedManifest(file: string): ShippedManifest | null {
  try {
    if (!existsSync(file)) return null;
    return parseShippedManifest(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/**
 * The version a fix is in, when the running build already has it: the manifest's version if it is not
 * newer than `currentVersion`. A Nightly built from main has every fix merged before it, so a fix whose
 * version is that same nightly (or an older one, or an older stable) counts; a newer version never does.
 */
export function shippedVersionFor(entry: ShippedIssue | undefined, currentVersion: string): string | null {
  if (!entry || !isCleanVersion(entry.version)) return null;
  const order = safeCompareVersions(entry.version, currentVersion);
  return order !== null && order <= 0 ? entry.version : null;
}

export type GitRunner = (args: string[], cwd: string) => Promise<string>;

export const defaultGit: GitRunner = (args, cwd) => new Promise((resolve, reject) => {
  execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 60_000 }, (error, stdout) => {
    if (error) reject(error);
    else resolve(String(stdout));
  });
});

const isStable = (version: string) => !version.includes("-");

function lowest(versions: string[]): string | null {
  let best: string | null = null;
  for (const v of versions) if (best === null || (safeCompareVersions(v, best) ?? 1) < 0) best = v;
  return best;
}

/**
 * Build the manifest for the commit checked out in `cwd`, which ships as `version`. Each issue maps to the
 * first release that contained its fix: the earliest stable tag, else the earliest nightly tag, else
 * `version` itself (a fix merged since the last tag ships in this very build). Never newer than `version`.
 */
export async function buildShippedIssues({
  cwd,
  version,
  repo = SHIPPED_ISSUES_REPO,
  git = defaultGit,
  warn = () => {},
  concurrency = 8,
}: {
  cwd: string;
  version: string;
  repo?: string;
  git?: GitRunner;
  warn?: (line: string) => void;
  concurrency?: number;
}): Promise<ShippedManifest> {
  if (!isCleanVersion(version)) throw new Error(`Bad version: ${version}`);
  const manifest: ShippedManifest = { schema: SHIPPED_ISSUES_SCHEMA, repo, version, issues: {} };
  if ((await git(["rev-parse", "--is-shallow-repository"], cwd).catch(() => "")).trim() === "true") {
    warn("shipped-issues: this is a shallow clone, so older fixes are missing. Check out with full history (fetch-depth: 0).");
  }
  // Unit and record separators keep arbitrary commit text apart.
  const log = await git(["log", "--format=%H%x1f%s%x1f%B%x1e", "HEAD"], cwd);
  type Fix = { sha: string; issue: number; pr?: number; title?: string };
  const fixes: Fix[] = [];
  for (const record of log.split("\x1e")) {
    const [sha, subject = "", body = ""] = record.replace(/^\s+/, "").split("\x1f");
    if (!sha || !/^[0-9a-f]{40}$/.test(sha)) continue;
    const pr = prFromSubject(subject);
    const title = cleanTitle(subject);
    for (const issue of parseClosingRefs(body, repo)) {
      if (issue !== pr) fixes.push({ sha, issue, pr, title });
    }
    const merged = parseMergedBranchIssue(subject);
    if (merged) fixes.push({ sha, issue: merged.issue, pr: merged.pr, title: cleanTitle(body.split(/\r?\n/).find((line, i) => i > 0 && line.trim())) ?? title });
  }

  const shas = [...new Set(fixes.map((fix) => fix.sha))];
  const releaseOf = new Map<string, string>();
  let next = 0;
  const worker = async () => {
    while (next < shas.length) {
      const sha = shas[next++];
      const out = await git(["tag", "--contains", sha, "--list", "v*"], cwd).catch(() => "");
      const tags = out.split(/\r?\n/).map((tag) => tag.trim().replace(/^v/, "")).filter((tag) => isCleanVersion(tag) && (safeCompareVersions(tag, version) ?? 1) <= 0);
      releaseOf.set(sha, lowest(tags.filter(isStable)) ?? lowest(tags) ?? version);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, shas.length)) }, worker));

  // A fix that was reopened and fixed again ships in the later release. The log is newest first, so
  // within one release the first fix seen is the latest commit.
  for (const fix of fixes) {
    const release = releaseOf.get(fix.sha) ?? version;
    const key = String(fix.issue);
    const existing = manifest.issues[key];
    if (existing && (safeCompareVersions(existing.version, release) ?? 0) >= 0) continue;
    manifest.issues[key] = { version: release, ...(fix.pr ? { pr: fix.pr } : {}), ...(fix.title ? { title: fix.title } : {}), sha: fix.sha.slice(0, 12) };
  }
  // Stable key order keeps the generated file reproducible.
  manifest.issues = Object.fromEntries(Object.entries(manifest.issues).sort(([a], [b]) => Number(a) - Number(b)));
  return manifest;
}

/**
 * The manifest this copy runs with: the bundled file when present, else (in a development checkout) one
 * built from the checkout's git history, else empty. Resolves once and never rejects.
 */
export function createShippedIssuesSource({
  serverDir,
  version,
  git = defaultGit,
  timeoutMs = 20_000,
  log = () => {},
}: {
  serverDir: string;
  version: string;
  git?: GitRunner;
  timeoutMs?: number;
  log?: (line: string) => void;
}): () => Promise<ShippedManifest | null> {
  let pending: Promise<ShippedManifest | null> | null = null;
  return () => {
    pending ??= (async () => {
      const bundled = readShippedManifest(path.join(serverDir, SHIPPED_ISSUES_FILE));
      if (bundled) return bundled;
      const root = path.resolve(serverDir, "..");
      if (!existsSync(path.join(root, ".git")) || !isCleanVersion(version)) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          buildShippedIssues({ cwd: root, version, git, warn: log }),
          new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); timer.unref?.(); }),
        ]);
      } catch (error) {
        log(`shipped-issues: could not read git history (${error instanceof Error ? error.message : String(error)})`);
        return null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    return pending;
  };
}
