// Installed Threebot lives in $THREEBOT_HOME/runtime, laid out like T3 Code's: one folder per
// version, a `current` link the service runs, and the version before it kept for a rollback.
// Releases are GitHub release assets checked against the release's SHA256SUMS.
import { createHash, timingSafeEqual } from "node:crypto";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { promises as fs } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO = "swk-tools/threebot";

/** Supported release channels. Legacy `"preview"` is normalized to `"nightly"`. */
export type ReleaseChannel = "stable" | "nightly";
/** Accepted channel inputs, including legacy `"preview"` alias. */
export type ReleaseChannelInput = ReleaseChannel | "preview";
/** Backwards-compatible alias for `ReleaseChannel`. */
export type Channel = ReleaseChannel;

/** Normalize a configured or user-supplied release channel, mapping legacy `"preview"` to `"nightly"`. */
export function normalizeReleaseChannel(value: unknown, fallback: ReleaseChannel = "stable"): ReleaseChannel {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "nightly" || normalized === "preview") return "nightly";
  if (normalized === "stable") return "stable";
  return fallback;
}

/** Parse an explicit channel input, rejecting unknown channel names. */
export function parseReleaseChannel(value: unknown): ReleaseChannel {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "stable") return "stable";
    if (normalized === "nightly" || normalized === "preview") return "nightly";
  }
  throw new Error(`Unknown release channel: ${String(value)}. Expected "stable" or "nightly".`);
}
type HeaderRecord = Headers | Record<string, string | undefined> | undefined;
type Reply<Body> = ({ ok: true; status: number; headers?: HeaderRecord; url?: string } & Body) | { ok: false; status: number; headers?: HeaderRecord; url?: string };
/** The parts of `fetch` this file uses, so a mirror or a test can stand in for it. */
export type FetchJson = (url: string, init?: RequestInit) => Promise<Reply<{ json(): Promise<unknown> }>>;
export type FetchBytes = (url: string, init?: RequestInit) => Promise<Reply<{ arrayBuffer(): Promise<ArrayBuffer> }>>;
/** The fields of a GitHub release (from the releases API) this file reads. */
interface GitHubRelease {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
  body?: string | null;
  html_url?: string | null;
  published_at?: string | null;
  assets?: { name: string; browser_download_url: string }[];
}
/** A release found by findRelease: its version, channel, download links and what GitHub says about it. */
export interface Release {
  version: string;
  channel: ReleaseChannel;
  prerelease: boolean;
  archive: string;
  sums: string;
  windowsInstaller?: string | null;
  windowsSums?: string | null;
  notes: string;
  url: string;
  publishedAt: string | null;
}

export type InstallKind = "runtime" | "windows-installer" | "source";

export const packageRoot = path.resolve(here, "..");
export function currentVersion(root: string = packageRoot): string {
  // server/package.json carries the same version (pack-release writes both), for when only server/ is readable.
  for (const file of [path.join(root, "package.json"), path.join(root, "server", "package.json")]) {
    try { const version = JSON.parse(readFileSync(file, "utf8")).version; if (version) return version; } catch {}
  }
  return "0.0.0";
}

export function homeDir(env = process.env) {
  return env.THREEBOT_HOME || path.join(homedir(), ".threebot");
}
export function runtimePaths(home: string = homeDir()) {
  const runtime = path.join(home, "runtime");
  return { home, runtime, versions: path.join(runtime, "versions"), current: path.join(runtime, "current"), previous: path.join(runtime, "previous") };
}

/** True when this copy runs from an installed runtime, so it can update itself. */
export function installedRuntime(root: string = packageRoot, home: string = homeDir()): boolean {
  // Compare real paths: Node resolves the running file's links (/tmp is /private/tmp on macOS).
  const real = (p: string) => { try { return realpathSync(p); } catch { return path.resolve(p); } };
  return path.dirname(real(root)) === real(runtimePaths(home).versions);
}

/**
 * True when this copy runs from the Windows installer / portable launcher layout
 * (`<installDir>/Threebot.exe` beside `<installDir>/app` with a stamped `VERSION` file),
 * or when launched by `Threebot.exe` (`THREEBOT_WINDOWS_LAUNCHER=1`).
 * Never matches non-Windows hosts, managed runtime installs, or git source checkouts.
 */
export function isWindowsInstallerInstall({
  root = packageRoot,
  home = homeDir(),
  env = process.env,
  platform = process.platform,
}: {
  root?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
} = {}): boolean {
  if (platform !== "win32") return false;
  if (installedRuntime(root, home)) return false;
  const real = (p: string) => { try { return realpathSync(p); } catch { return path.resolve(p); } };
  const safeExists = (p: string) => { try { return existsSync(p); } catch { return false; } };
  const resolvedRoot = real(root);
  if (safeExists(path.join(resolvedRoot, ".git"))) return false;
  if (env.THREEBOT_WINDOWS_LAUNCHER === "0") return false;
  if (env.THREEBOT_WINDOWS_LAUNCHER === "1") return true;
  const parent = path.dirname(resolvedRoot);
  return (
    path.basename(resolvedRoot).toLowerCase() === "app" &&
    safeExists(path.join(parent, "Threebot.exe")) &&
    safeExists(path.join(resolvedRoot, "VERSION"))
  );
}

/** Classify how this Threebot copy was installed so the updater and UI pick the right flow. */
export function detectInstallKind(options: {
  root?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
} = {}): InstallKind {
  if (installedRuntime(options.root, options.home)) return "runtime";
  if (isWindowsInstallerInstall(options)) return "windows-installer";
  return "source";
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const NUMERIC_IDENTIFIER = /^\d+$/;
const NIGHTLY_PRERELEASE = /^nightly\.(\d{8})\.(\d+)$/;

export interface ParsedNightly {
  baseVersion: string;
  date: string;
  runNumber: number;
}

/** Parse a nightly prerelease version (`X.Y.Z-nightly.YYYYMMDD.N`, with optional leading `v`). */
export function parseNightlyVersion(version: string): ParsedNightly | null {
  const m = SEMVER.exec(String(version).replace(/^v/, ""));
  if (!m?.[4]) return null;
  const nightly = NIGHTLY_PRERELEASE.exec(m[4]);
  if (!nightly) return null;
  return { baseVersion: `${m[1]}.${m[2]}.${m[3]}`, date: nightly[1], runNumber: Number(nightly[2]) };
}

export const isNightlyVersion = (version: string): boolean => parseNightlyVersion(version) !== null;

export function isPrereleaseVersion(version: string): boolean {
  const m = SEMVER.exec(String(version).replace(/^v/, ""));
  return Boolean(m?.[4]);
}

function comparePrerelease(a: string, b: string): number {
  const pa = a.split("."), pb = b.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const ia = pa[i], ib = pb[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = NUMERIC_IDENTIFIER.test(ia), nb = NUMERIC_IDENTIFIER.test(ib);
    if (na && nb) {
      const diff = BigInt(ia) - BigInt(ib);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
      continue;
    }
    if (na !== nb) return na ? -1 : 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

export function compareVersions(a: string, b: string): number {
  const x = SEMVER.exec(String(a).replace(/^v/, "")), y = SEMVER.exec(String(b).replace(/^v/, ""));
  if (!x || !y) throw new Error(`Not a version: ${!x ? a : b}`);
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
  // Prereleases (e.g. 0.2.0-nightly.20261210.1 or 1.0.0-preview.1) come before their final release.
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  return comparePrerelease(x[4], y[4]);
}

export const assetName = (version: string) => `threebot-${version}.tar.gz`;
export const windowsInstallerAssetName = (version: string) => `Threebot-Setup-${version}.exe`;
export const WINDOWS_SUMS_ASSET = "SHA256SUMS-windows";
/**
 * Inno Setup flags matching `windows/installer.iss`:
 * - `/SILENT /SP- /SUPPRESSMSGBOXES` runs unattended with a small progress bar and triggers `WizardSilent`
 *   so `[Run]` relaunches `Threebot.exe --background` after the upgrade.
 * - `/NORESTART` prevents unexpected OS reboots.
 * - `/CLOSEAPPLICATIONS /RESTARTAPPLICATIONS` cleanly closes any open Threebot desktop window holding files.
 */
export const WINDOWS_INSTALLER_FLAGS = [
  "/SILENT",
  "/SP-",
  "/SUPPRESSMSGBOXES",
  "/NORESTART",
  "/CLOSEAPPLICATIONS",
  "/RESTARTAPPLICATIONS",
] as const;

const TRUSTED_WINDOWS_REDIRECT_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const SAFE_WINDOWS_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const MAX_WINDOWS_REDIRECTS = 5;
const MAX_WINDOWS_SUMS_BYTES = 256 * 1024;
const MAX_WINDOWS_INSTALLER_BYTES = 512 * 1024 * 1024;

/**
 * Strictly validate a Windows release asset URL before fetching or redirecting to it.
 * - Initial asset URLs (`allowRedirectTarget: false`) MUST be canonical HTTPS `github.com` URLs
 *   matching `/${repo}/releases/download/v${version}/${filename}`.
 * - Redirect hops (`allowRedirectTarget: true`) may additionally target GitHub's release asset CDNs
 *   (`objects.githubusercontent.com` or `release-assets.githubusercontent.com`) over HTTPS port 443.
 */
export function validateWindowsReleaseUrl(
  rawUrl: string,
  {
    version,
    filename,
    allowRedirectTarget = false,
    repo = REPO,
  }: {
    version?: string;
    filename?: string;
    allowRedirectTarget?: boolean;
    repo?: string;
  } = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Windows release URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS Windows release URL (${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Refusing Windows release URL with embedded credentials");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new Error(`Refusing Windows release URL with non-standard port: ${parsed.port}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowRedirectTarget) {
    if (host !== "github.com") {
      throw new Error(`Refusing untrusted Windows release host: ${host}`);
    }
  } else if (!TRUSTED_WINDOWS_REDIRECT_HOSTS.has(host)) {
    throw new Error(`Refusing untrusted Windows release host: ${host}`);
  }
  const segments = parsed.pathname.split("/");
  if (segments.some((seg) => seg === ".." || seg === ".")) {
    throw new Error("Refusing Windows release URL with path traversal segments");
  }
  if (/%2e|%2f|%5c|\\/i.test(parsed.pathname)) {
    throw new Error("Refusing Windows release URL with encoded path separators");
  }
  if (host === "github.com") {
    const normalizedRepo = repo.toLowerCase();
    if (!allowRedirectTarget) {
      if (!version || !filename) {
        throw new Error("Missing version or filename for canonical GitHub release URL check");
      }
      const expectedPath = `/${normalizedRepo}/releases/download/v${version}/${filename}`;
      if (parsed.pathname.toLowerCase() !== expectedPath.toLowerCase()) {
        throw new Error(`Refusing unexpected GitHub release path: ${parsed.pathname}`);
      }
    } else {
      const prefix = `/${normalizedRepo}/releases/download/`;
      if (!parsed.pathname.toLowerCase().startsWith(prefix)) {
        throw new Error(`Refusing unexpected GitHub redirect path: ${parsed.pathname}`);
      }
    }
  }
  return parsed;
}

function getHeader(headers: HeaderRecord, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | undefined>)) {
    if (k.toLowerCase() === lower && typeof v === "string") return v;
  }
  return null;
}

interface ListReleasesOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchJson;
  etag?: string | null;
  cached?: GitHubRelease[];
}

interface ListReleasesResult {
  releases: GitHubRelease[];
  etag: string | null;
}

/** GitHub's newest releases, drafts left out. Supports Conditional Requests via If-None-Match ETag to avoid rate limits. */
async function listReleases({ env = process.env, fetchImpl = fetch, etag, cached }: ListReleasesOptions = {}): Promise<ListReleasesResult> {
  const api = env.THREEBOT_RELEASES_URL || `https://api.github.com/repos/${REPO}/releases?per_page=50`;
  const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "threebot-updater" };
  if (etag) headers["if-none-match"] = etag;
  const res = await fetchImpl(api, { headers });
  if (res.status === 304) {
    return { releases: cached ?? [], etag: etag ?? null };
  }
  if (!res.ok) {
    // GitHub answers an exhausted rate limit with 403 (and remaining 0) or 429; other 403s are not that.
    if (res.status === 429 || (res.status === 403 && getHeader(res.headers, "x-ratelimit-remaining") === "0")) {
      const reset = Number(getHeader(res.headers, "x-ratelimit-reset"));
      throw new Error(reset > 0 ? `GitHub API rate limit exceeded (resets at ${new Date(reset * 1000).toISOString()})` : `GitHub API rate limit exceeded (HTTP ${res.status})`);
    }
    throw new Error(`Couldn't list releases (HTTP ${res.status})`);
  }
  const newEtag = getHeader(res.headers, "etag"); // a list without one can't be revalidated
  const list = await res.json();
  const releases = Array.isArray(list) ? (list as GitHubRelease[]).filter((r) => r && typeof r.tag_name === "string" && !r.draft) : [];
  return { releases, etag: newEtag };
}

const releaseUrl = (r: GitHubRelease) => r.html_url ?? `https://github.com/${REPO}/releases/tag/v${r.tag_name.replace(/^v/, "")}`;

/** Pick the release to install from a listing: the newest on the channel, or an exact version. THREEBOT_RELEASE_BASE_URL swaps the download host. */
function pickRelease(all: GitHubRelease[], { version, channel = "stable", env = process.env }: { version?: string; channel?: ReleaseChannelInput; env?: NodeJS.ProcessEnv }): Release | null {
  const normalizedChannel = normalizeReleaseChannel(channel, "stable");
  const isStableCandidate = (r: GitHubRelease) => !r.prerelease && !isPrereleaseVersion(r.tag_name);
  const releases = all.filter((r) => normalizedChannel === "nightly" || isStableCandidate(r));
  const toRelease = (item: GitHubRelease): Release | null => {
    const v = item.tag_name.replace(/^v/, "");
    const base = env.THREEBOT_RELEASE_BASE_URL ? `${env.THREEBOT_RELEASE_BASE_URL.replace(/\/$/, "")}/v${v}` : null;
    const asset = (name: string) => base ? `${base}/${name}` : item.assets?.find((a) => a.name === name)?.browser_download_url;
    const archive = asset(assetName(v)), sums = asset("SHA256SUMS");
    if (!archive || !sums) return null;
    const windowsInstaller = asset(windowsInstallerAssetName(v)) ?? null;
    const windowsSums = asset(WINDOWS_SUMS_ASSET) ?? null;
    const prerelease = Boolean(item.prerelease || isPrereleaseVersion(v));
    return {
      version: v,
      channel: prerelease ? "nightly" : "stable",
      prerelease,
      archive,
      sums,
      windowsInstaller,
      windowsSums,
      notes: item.body ?? "",
      url: releaseUrl(item),
      publishedAt: item.published_at ?? null,
    };
  };
  if (version) {
    const target = String(version).replace(/^v/, "");
    const wanted = releases.find((r) => r.tag_name.replace(/^v/, "") === target);
    return wanted ? toRelease(wanted) : null;
  }
  const candidates = releases
    .filter((r) => SEMVER.test(r.tag_name.replace(/^v/, "")))
    .map(toRelease)
    .filter((r): r is Release => r !== null)
    .sort((a, b) => compareVersions(b.version, a.version));
  return candidates[0] ?? null;
}

/** The release to install: the newest on the requested channel (`stable` or `nightly`, with legacy `preview` mapped to `nightly`), or an exact version. */
export async function findRelease({ version, channel = "stable", env = process.env, fetchImpl = fetch }: { version?: string; channel?: ReleaseChannelInput; env?: NodeJS.ProcessEnv; fetchImpl?: FetchJson } = {}): Promise<Release | null> {
  const { releases } = await listReleases({ env, fetchImpl });
  return pickRelease(releases, { version, channel, env });
}

export function expectedSum(sumsText: string, name: string): string | null {
  for (const line of String(sumsText).split("\n")) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (m && m[2].trim() === name) return m[1].toLowerCase();
  }
  return null;
}

async function download(url: string, fetchImpl: FetchBytes): Promise<Buffer> {
  const res = await fetchImpl(url, { headers: { "user-agent": "threebot-updater" }, redirect: "follow" });
  if (!res.ok) throw new Error(`Download failed: ${url} (HTTP ${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function downloadWindowsAsset(
  rawUrl: string,
  {
    version,
    filename,
    maxBytes,
    timeoutMs,
    fetchImpl,
  }: {
    version: string;
    filename: string;
    maxBytes: number;
    timeoutMs: number;
    fetchImpl: FetchBytes;
  },
): Promise<Buffer> {
  let currentUrl = validateWindowsReleaseUrl(rawUrl, { version, filename }).toString();
  const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  for (let hop = 0; hop <= MAX_WINDOWS_REDIRECTS; hop++) {
    const res = await fetchImpl(currentUrl, {
      headers: { "user-agent": "threebot-updater" },
      redirect: "manual",
      ...(signal ? { signal } : {}),
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      if (hop === MAX_WINDOWS_REDIRECTS) {
        throw new Error(`Too many redirects while downloading ${filename}`);
      }
      const location = getHeader(res.headers, "location");
      if (!location) {
        throw new Error(`Redirect response (${res.status}) missing Location header for ${filename}`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = validateWindowsReleaseUrl(nextUrl, { allowRedirectTarget: true }).toString();
      continue;
    }
    if (typeof res.url === "string" && res.url) {
      validateWindowsReleaseUrl(res.url, { allowRedirectTarget: true });
    }
    if (!res.ok) {
      throw new Error(`Download failed for ${filename} (HTTP ${res.status})`);
    }
    const contentLength = Number(getHeader(res.headers, "content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error(`Downloaded file ${filename} exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0) {
      throw new Error(`Downloaded file ${filename} is empty`);
    }
    if (buf.byteLength > maxBytes) {
      throw new Error(`Downloaded file ${filename} exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    return buf;
  }
  throw new Error(`Too many redirects while downloading ${filename}`);
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

// Spawn the verified installer through a short-lived Node trampoline that exits immediately after
// `"spawn"`. Because `windows/installer.iss` runs `taskkill /F /T` on the gateway's PID during
// `PrepareToInstall`, launching the installer directly as a child of the gateway would put it in
// the gateway's process tree and kill the installer mid-upgrade. An already-exited trampoline breaks
// that parent-PID chain cleanly with zero shell interpolation.
const DETACHED_INSTALLER_TRAMPOLINE =
  'const { spawn } = require("node:child_process");' +
  'const [exe, ...args] = process.argv.slice(1);' +
  'const child = spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: false });' +
  'child.once("spawn", () => { child.unref(); process.exit(0); });' +
  'child.once("error", (err) => { process.stderr.write(String(err && err.message || err)); process.exit(1); });';

function launchDetachedInstallerViaTrampoline(installerPath: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const tramp = spawn(
      process.execPath,
      ["-e", DETACHED_INSTALLER_TRAMPOLINE, "--", installerPath, ...args],
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
    );
    let stderr = "";
    tramp.stderr?.on("data", (chunk) => { stderr += chunk; });
    tramp.once("error", reject);
    tramp.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Failed to launch Windows installer (${code}): ${stderr.trim() || "unknown error"}`));
    });
  });
}

export interface WindowsInstallerUpdateResult {
  version: string;
  installerPath: string;
  sha256: string;
  args: readonly string[];
}

/**
 * Download `Threebot-Setup-<version>.exe` and `SHA256SUMS-windows` from trusted HTTPS GitHub
 * release URLs into a private temp directory, strictly verify the SHA-256 digest of the downloaded
 * `.exe`, and launch the verified Inno Setup installer detached. Fails closed and deletes the temp
 * directory on any URL, redirect, checksum, or spawn error.
 */
export async function downloadAndLaunchWindowsInstaller(
  release: Pick<Release, "version" | "windowsInstaller" | "windowsSums">,
  {
    fetchImpl = fetch,
    spawnImpl,
    log = () => {},
    tmpRoot = tmpdir(),
    timeoutMs = 5 * 60 * 1000,
  }: {
    fetchImpl?: FetchBytes;
    spawnImpl?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
    log?: (line: string) => void;
    tmpRoot?: string;
    timeoutMs?: number;
  } = {},
): Promise<WindowsInstallerUpdateResult> {
  if (!SAFE_WINDOWS_VERSION.test(release.version)) {
    throw new Error(`Invalid release version for Windows installer: ${release.version}`);
  }
  const exeName = windowsInstallerAssetName(release.version);
  if (!release.windowsInstaller || !release.windowsSums) {
    throw new Error(`Release v${release.version} is missing verified Windows installer assets (${exeName} and ${WINDOWS_SUMS_ASSET}).`);
  }
  // Validate both URLs before touching the filesystem or making any network request.
  const installerUrl = validateWindowsReleaseUrl(release.windowsInstaller, {
    version: release.version,
    filename: exeName,
  }).toString();
  const sumsUrl = validateWindowsReleaseUrl(release.windowsSums, {
    version: release.version,
    filename: WINDOWS_SUMS_ASSET,
  }).toString();

  const tempDir = await fs.mkdtemp(path.join(tmpRoot, "threebot-win-update-"));
  let launched = false;
  try {
    log(`Downloading Threebot ${release.version} Windows installer`);
    const [sumsBuf, exeBuf] = await Promise.all([
      downloadWindowsAsset(sumsUrl, {
        version: release.version,
        filename: WINDOWS_SUMS_ASSET,
        maxBytes: MAX_WINDOWS_SUMS_BYTES,
        timeoutMs: Math.min(timeoutMs, 30_000),
        fetchImpl,
      }),
      downloadWindowsAsset(installerUrl, {
        version: release.version,
        filename: exeName,
        maxBytes: MAX_WINDOWS_INSTALLER_BYTES,
        timeoutMs,
        fetchImpl,
      }),
    ]);

    const sumsPath = path.join(tempDir, WINDOWS_SUMS_ASSET);
    const exePath = path.join(tempDir, exeName);
    await fs.writeFile(sumsPath, sumsBuf, { flag: "wx", mode: 0o600 });
    await fs.writeFile(exePath, exeBuf, { flag: "wx", mode: 0o600 });

    const expected = expectedSum(await fs.readFile(sumsPath, "utf8"), exeName);
    if (!expected) {
      throw new Error(`${WINDOWS_SUMS_ASSET} has no entry for ${exeName}`);
    }
    const actual = await sha256File(exePath);
    const expectedBytes = Buffer.from(expected, "hex");
    const actualBytes = Buffer.from(actual, "hex");
    if (expectedBytes.length !== actualBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
      throw new Error(`Checksum mismatch for ${exeName}: expected ${expected}, got ${actual}`);
    }
    log(`Checksum OK (${actual.slice(0, 12)}…)`);
    await fs.rm(sumsPath, { force: true }).catch(() => {});

    const args = [...WINDOWS_INSTALLER_FLAGS];
    log(`Launching verified Windows installer ${exeName}`);
    if (spawnImpl) {
      const child = spawnImpl(exePath, args, { detached: true, stdio: "ignore", windowsHide: false });
      child?.unref?.();
    } else {
      await launchDetachedInstallerViaTrampoline(exePath, args);
    }
    launched = true;
    return { version: release.version, installerPath: exePath, sha256: actual, args };
  } finally {
    if (!launched) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** Where the desktop launcher records how its last update trial ended (windows/launcher/rollback.go). */
export const WINDOWS_UPDATE_RECORD = "windows-update.json";
export interface WindowsUpdateRecord {
  kind: "updated" | "rolledBack" | "failed";
  from: string;
  to: string;
  at: string;
  healthy: boolean;
  reason?: string;
}

/** The launcher's record of its last update trial, or null when there is none or it doesn't parse. */
export function readWindowsUpdateRecord(home: string = homeDir()): WindowsUpdateRecord | null {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path.join(home, WINDOWS_UPDATE_RECORD), "utf8")); } catch { return null; }
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.kind !== "updated" && r.kind !== "rolledBack" && r.kind !== "failed") return null;
  if (typeof r.from !== "string" || typeof r.to !== "string" || !SAFE_WINDOWS_VERSION.test(r.from) || !SAFE_WINDOWS_VERSION.test(r.to)) return null;
  return {
    kind: r.kind,
    from: r.from,
    to: r.to,
    at: typeof r.at === "string" ? r.at : "",
    healthy: r.healthy === true,
    ...(typeof r.reason === "string" ? { reason: r.reason.slice(0, 500) } : {}),
  };
}

/** For the automatic-update notice: true when the desktop launcher tried `version`, saw it fail and put the previous one back. */
export const windowsRolledBack = (home: string = homeDir()) => (version: string): boolean => {
  const record = readWindowsUpdateRecord(home);
  return record?.kind === "rolledBack" && record.to === version;
};

const WINDOWS_DOWNLOAD_DIR = /^threebot-win-update-[A-Za-z0-9]{6}$/;

/**
 * Remove installer downloads (`threebot-win-update-*` in the temp folder) older than `maxAgeMs`: a
 * launched installer keeps its folder while it runs, so nothing else deletes it. Only real folders
 * with that exact name are touched, never a link.
 */
export async function pruneWindowsInstallerDownloads({
  tmpRoot = tmpdir(),
  maxAgeMs = 60 * 60 * 1000,
  now = Date.now,
}: { tmpRoot?: string; maxAgeMs?: number; now?: () => number } = {}): Promise<string[]> {
  const removed: string[] = [];
  for (const name of await fs.readdir(tmpRoot).catch(() => [] as string[])) {
    if (!WINDOWS_DOWNLOAD_DIR.test(name)) continue;
    const dir = path.join(tmpRoot, name);
    const stat = await fs.lstat(dir).catch(() => null);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || now() - stat.mtimeMs < maxAgeMs) continue;
    try { await fs.rm(dir, { recursive: true, force: true }); removed.push(name); } catch { /* the installer still runs from it */ }
  }
  return removed;
}

/** What run() rejects with when the command fails: its exit code and output come along. */
export type RunError = Error & { code?: number | string | null; stdout?: string; stderr?: string };
const quoteCmdToken = (value: string) => `"${String(value).replace(/"/g, '""')}"`;

export function run(command: string, args: string[], options: SpawnOptions = {}, spawnImpl: typeof spawn = spawn): Promise<string> {
  // Windows only starts .cmd/.bat scripts through cmd.exe; spawn() rejects them with EINVAL.
  // `/d /s /c` with every token quoted keeps paths with spaces (C:\Users\Some Name) working.
  const viaCmd = process.platform === "win32" && !options.shell && /\.(cmd|bat)$/i.test(command);
  if (viaCmd) {
    // The outer pair is what `/s` strips, leaving the inner quoting untouched (npm does the same).
    const line = `"${[command, ...args].map(quoteCmdToken).join(" ")}"`;
    command = process.env.ComSpec || "cmd.exe";
    args = ["/d", "/s", "/c", line];
  }
  return new Promise((resolve, reject) => {
    const child = spawnImpl(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsVerbatimArguments: viaCmd, ...options, windowsHide: options.windowsHide ?? true });
    let out = "", err = "";
    child.stdout?.on("data", (d) => { out += d; });
    child.stderr?.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(out) : reject(Object.assign(new Error(`${command} ${args.join(" ")} failed (${code}): ${(err || out).trim().slice(-800)}`), { code, stdout: out, stderr: err })));
  });
}

/**
 * The tar that unpacks releases. On Windows that is the bsdtar Windows ships in System32: Git Bash puts
 * its GNU tar first on PATH, and GNU tar reads an archive named `C:\...` as `host:path` on a remote
 * machine. installRelease also passes only relative names, so even GNU tar finds the file.
 */
export function tarCommand({
  platform = process.platform,
  env = process.env,
  exists = existsSync,
}: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; exists?: (file: string) => boolean } = {}): string {
  if (platform !== "win32") return "tar";
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || env.windir || env.WINDIR || "C:\\Windows";
  const bsdtar = path.win32.join(systemRoot, "System32", "tar.exe");
  return path.win32.isAbsolute(bsdtar) && exists(bsdtar) ? bsdtar : "tar";
}

/** Download, verify and unpack a release into versions/<version>, with its server dependencies installed. */
export async function installRelease(release: Pick<Release, "version" | "archive" | "sums">, { home = homeDir(), fetchImpl = fetch, log = () => {}, npm = "npm" }: { home?: string; fetchImpl?: FetchBytes; log?: (line: string) => void; npm?: string } = {}): Promise<string> {
  const paths = runtimePaths(home);
  const target = path.join(paths.versions, release.version);
  if (existsSync(path.join(target, ".install-complete"))) return target;
  await fs.mkdir(paths.versions, { recursive: true });
  log(`Downloading Threebot ${release.version}`);
  const [archive, sums] = await Promise.all([download(release.archive, fetchImpl), download(release.sums, fetchImpl)]);
  const expected = expectedSum(sums.toString("utf8"), assetName(release.version));
  if (!expected) throw new Error(`SHA256SUMS has no entry for ${assetName(release.version)}`);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error(`Checksum mismatch for ${assetName(release.version)}: expected ${expected}, got ${actual}`);
  log(`Checksum OK (${actual.slice(0, 12)}…)`);
  const staging = await fs.mkdtemp(path.join(paths.versions, ".staging-"));
  try {
    const file = path.join(staging, assetName(release.version));
    await fs.writeFile(file, archive);
    // Relative names from inside the staging folder: no drive letter for GNU tar to read as a host.
    await run(tarCommand(), ["-xzf", assetName(release.version), "-C", ".", "--strip-components=1"], { cwd: staging });
    await fs.rm(file);
    const unpacked = currentVersion(staging);
    if (unpacked !== release.version) throw new Error(`The archive holds version ${unpacked}, not ${release.version}`);
    log("Installing server dependencies");
    await run(npm, ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: path.join(staging, "server"), shell: process.platform === "win32" });
    await fs.writeFile(path.join(staging, ".install-complete"), new Date().toISOString() + "\n");
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(staging, target);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
  return target;
}

/**
 * logs/update.log. Every update writes its steps here, each line with the time, whoever started it:
 * `threebot update` in a terminal, Settings → Updates, or the automatic update. `print` also shows the
 * line (the terminal); pass null to only write it down.
 */
export const updateLogFile = (home: string = homeDir()) => path.join(home, "logs", "update.log");
export function updateLogger(home: string = homeDir(), { print = (line: string) => void process.stdout.write(line + "\n"), now = () => new Date() }: { print?: ((line: string) => void) | null; now?: () => Date } = {}) {
  const file = updateLogFile(home);
  return (line: string) => {
    print?.(line);
    // Written at once, so a line is down even when the process exits right after.
    try { mkdirSync(path.dirname(file), { recursive: true }); appendFileSync(file, `${now().toISOString()} ${line}\n`); } catch {}
  };
}

/**
 * Start `threebot update --yes <version>` in the background, the way Settings → Updates and the automatic
 * update do. It writes update.log itself (see updateLogger): on Linux systemd-run runs it with no
 * output of ours to write to, because systemd stops every process in the service's cgroup on restart,
 * so the updater has to run outside it. systemd-run also starts it with a clean environment, so pass
 * on what the updater needs.
 *
 * Root (a system unit on a VPS, see service.mts) asks the system manager: a root account often has no
 * user manager or session bus at all, and `systemd-run --user` then fails. Everyone else asks their
 * own user manager, which a non-root account can always reach and the system one would refuse.
 */
export function startUpdater(
  version: string,
  {
    channel,
    preview = false,
    allowDowngrade = false,
    cli = path.join(here, "cli.mjs"),
    env = process.env,
    platform = process.platform,
    uid = process.getuid?.() ?? -1,
    spawnImpl = spawn,
  }: {
    channel?: ReleaseChannelInput;
    preview?: boolean;
    allowDowngrade?: boolean;
    cli?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    /** Who runs this: 0 (root) uses the system manager on Linux. */
    uid?: number;
    spawnImpl?: typeof spawn;
  } = {},
): ChildProcess {
  const resolvedChannel = channel !== undefined
    ? normalizeReleaseChannel(channel)
    : (preview ? "nightly" : undefined);
  const args = [
    process.execPath,
    cli,
    "update",
    "--yes",
    ...(resolvedChannel ? ["--channel", resolvedChannel] : []),
    ...(allowDowngrade ? ["--allow-downgrade"] : []),
    version,
  ];
  const command = platform === "linux" ? [...updaterLauncher({ uid, env }), ...args] : args;
  const child = spawnImpl(command[0], command.slice(1), { detached: true, stdio: "ignore", windowsHide: true, env });
  child.unref();
  return child;
}

/**
 * The `systemd-run` prefix that starts the updater outside the gateway's cgroup on Linux: the system
 * manager for root, the account's own user manager otherwise (see startUpdater).
 */
export function updaterLauncher({ uid, env }: { uid: number; env: NodeJS.ProcessEnv }): string[] {
  const system = uid === 0;
  // A transient system unit gets no XDG_RUNTIME_DIR; pass on the gateway's, so an updater restarting
  // a root user unit from before system units can still reach `systemctl --user`.
  const names = ["PATH", "HOME", "THREEBOT_HOME", "THREEBOT_RELEASES_URL", "THREEBOT_RELEASE_BASE_URL", ...(system ? ["XDG_RUNTIME_DIR"] : [])];
  const keep = names.filter((k) => env[k]).map((k) => `--setenv=${k}=${env[k]}`);
  return ["systemd-run", ...(system ? [] : ["--user"]), "--collect", "--quiet", ...keep];
}

/**
 * Remove a link (a symlink, or a junction on Windows) without ever following it: deleting `current`
 * must never delete the version folder it points at. Refuses a real folder or file.
 */
async function removeLink(link: string): Promise<void> {
  let stat;
  try { stat = await fs.lstat(link); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  // Node reports a Windows junction as a symbolic link too.
  if (!stat.isSymbolicLink()) throw new Error(`Refusing to remove ${link}: it is a real ${stat.isDirectory() ? "folder" : "file"}, not a link.`);
  try { await fs.unlink(link); } catch (error) {
    // Older Windows builds remove a directory link only through rmdir; that removes the link, not its target.
    if (process.platform === "win32") await fs.rmdir(link);
    else throw error;
  }
}

/**
 * Point `link` at `target`. POSIX renames a fresh link over the old one, which is atomic. Windows can't
 * rename over a junction, so the old one is renamed aside first and put back if the new one can't take
 * its place: at no point is `current` missing because of an error, and nothing under it is deleted.
 */
async function swapLink(link: string, target: string) {
  const temp = `${link}.${process.pid}.tmp`;
  await removeLink(temp);
  const existing = await fs.lstat(link).catch(() => null);
  if (existing && !existing.isSymbolicLink()) throw new Error(`Refusing to replace ${link}: it is a real folder, not a link.`);
  if (process.platform !== "win32") {
    await fs.symlink(target, temp);
    await fs.rename(temp, link); // rename over a link is never missing.
    return;
  }
  await fs.symlink(target, temp, "junction");
  const aside = `${link}.${process.pid}.old`;
  await removeLink(aside);
  let movedAside = false;
  try {
    if (existing) { await fs.rename(link, aside); movedAside = true; }
    await fs.rename(temp, link);
  } catch (error) {
    if (movedAside) await fs.rename(aside, link).catch(() => {});
    await removeLink(temp).catch(() => {});
    throw error;
  }
  if (movedAside) await removeLink(aside).catch(() => {});
}
export async function readLink(link: string): Promise<string | null> {
  try { return path.resolve(path.dirname(link), await fs.readlink(link)); } catch { return null; }
}

/** Point `current` at a version and remember the one it replaces. Returns that previous folder. */
export async function activate(versionDir: string, home: string = homeDir()): Promise<string | null> {
  const paths = runtimePaths(home);
  await fs.mkdir(paths.runtime, { recursive: true });
  const before = await readLink(paths.current);
  if (before && path.resolve(before) !== path.resolve(versionDir)) await swapLink(paths.previous, before);
  await swapLink(paths.current, versionDir);
  return before;
}

/** Undo the last activate. */
export async function rollback(home: string = homeDir()): Promise<string> {
  const paths = runtimePaths(home);
  const previous = await readLink(paths.previous);
  if (!previous || !existsSync(previous)) throw new Error("There is no earlier version to go back to.");
  await swapLink(paths.current, previous);
  await removeLink(paths.previous);
  return previous;
}

/** Remove versions other than current and previous. */
export async function prune(home: string = homeDir()): Promise<string[]> {
  const paths = runtimePaths(home);
  // Compare real paths, without case on Windows: a junction made from a short (8.3) or differently cased
  // THREEBOT_HOME must still keep the version it points at.
  const key = async (p: string) => {
    const real = await fs.realpath(p).catch(() => path.resolve(p));
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  const links = [await readLink(paths.current), await readLink(paths.previous)].filter((p): p is string => Boolean(p));
  const keep = new Set(await Promise.all(links.map(key)));
  const removed: string[] = [];
  for (const name of await fs.readdir(paths.versions).catch(() => [])) {
    const dir = path.resolve(paths.versions, name);
    if (keep.has(await key(dir))) continue;
    await fs.rm(dir, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

export type SwitchResult =
  | { ok: true; removed: string[] }
  | { ok: false; back: string; backHealthy: boolean };

/**
 * The part of `threebot update` after a release is installed, for a copy run as a service: point
 * `current` at it, restart, and keep it only if it answers as that version. Otherwise put the previous
 * version back (a symlink swap on macOS and Linux, a junction swap on Windows) and restart that.
 */
export async function switchVersion(
  versionDir: string,
  {
    home = homeDir(),
    version,
    restart,
    healthy,
    log = () => {},
  }: {
    home?: string;
    version: string;
    restart: () => Promise<unknown>;
    /** Resolves true once the gateway answers, as `version` when one is given. */
    healthy: (version: string | null) => Promise<boolean>;
    log?: (line: string) => void;
  },
): Promise<SwitchResult> {
  // A restart that throws must not leave an unchecked version selected: it rolls back like one that never answers.
  // try/catch rather than .catch(): a restart that throws before returning its promise counts too.
  const restartFailure = async () => {
    try {
      await restart();
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  await activate(versionDir, home);
  log(`Switched to ${version}`);
  const failed = await restartFailure();
  if (failed === null) {
    log(`Restarted on ${version}; waiting for it to answer`);
    if (await healthy(version)) return { ok: true, removed: await prune(home) };
    log(`${version} didn't answer; rolling back`);
  } else {
    log(`Couldn't restart on ${version} (${failed}); rolling back`);
  }
  const back = await rollback(home);
  const backFailed = await restartFailure();
  if (backFailed !== null) log(`Couldn't restart on ${path.basename(back)} (${backFailed})`);
  return { ok: false, back, backHealthy: backFailed === null && await healthy(null) };
}

export const channelFor = (version: string): ReleaseChannel =>
  isPrereleaseVersion(version) || String(version).includes("-") ? "nightly" : "stable";

/**
 * What the app shows in Settings → Updates, and the footer's update button. The answer is stored and
 * reused until it is `ttlMs` old, so any number of tabs costs one GitHub call per period; concurrent
 * callers share one request. A failed check keeps the last good answer and waits longer each time
 * (up to `maxBackoffMs`) before trying again. A nightly install follows nightly releases by default.
 */
/** A release as the app shows it. `notes` is the raw release body, which the app parses as untrusted text. */
export interface ReleaseInfo {
  version: string;
  url: string;
  notes: string;
  publishedAt: string | null;
  windowsInstallerUrl?: string;
}
// Enough for the full changelog of a big release; the app shows at most 100 of its changes.
const MAX_NOTES = 60_000;
const releaseInfo = (r: {
  version: string;
  url: string;
  notes: string;
  publishedAt: string | null;
  windowsInstaller?: string | null;
  windowsSums?: string | null;
}): ReleaseInfo => {
  let windowsInstallerUrl: string | undefined;
  if (r.windowsInstaller && r.windowsSums) {
    try {
      validateWindowsReleaseUrl(r.windowsInstaller, { version: r.version, filename: windowsInstallerAssetName(r.version) });
      validateWindowsReleaseUrl(r.windowsSums, { version: r.version, filename: WINDOWS_SUMS_ASSET });
      windowsInstallerUrl = r.windowsInstaller;
    } catch {
      // Never surface unvalidated or untrusted installer URLs to the UI.
    }
  }
  return {
    version: r.version,
    url: r.url,
    notes: r.notes.slice(0, MAX_NOTES),
    publishedAt: r.publishedAt,
    ...(windowsInstallerUrl ? { windowsInstallerUrl } : {}),
  };
};
export interface UpdateStatus {
  channel: ReleaseChannel;
  latest: ReleaseInfo | null;
  /** The release this copy runs, for "what changed" after an update. Null when GitHub doesn't list it (a dev build). */
  current: ReleaseInfo | null;
  updateAvailable: boolean;
  error: string | null;
  checkedAt: string | null;
}
/** How often the gateway looks for a release. With an ETag an unchanged list costs no rate limit. */
export const DEFAULT_UPDATE_INTERVAL_MS = 15 * 60 * 1000;
/** ±15% on each wait, so gateways started together don't keep asking GitHub at the same moment. */
export const DEFAULT_UPDATE_JITTER_RATIO = 0.15;

export function createUpdateChecker({
  env = process.env,
  fetchImpl = fetch,
  ttlMs = DEFAULT_UPDATE_INTERVAL_MS,
  maxBackoffMs = 2 * 60 * 60 * 1000,
  version = currentVersion(),
  channel: configuredChannel,
  now = Date.now,
  jitterRatio = 0,
  random = Math.random,
}: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchJson;
  ttlMs?: number;
  maxBackoffMs?: number;
  version?: string;
  channel?: ReleaseChannelInput | (() => ReleaseChannelInput);
  now?: () => number;
  jitterRatio?: number;
  random?: () => number;
} = {}) {
  const versionChannel = channelFor(version);
  const resolveChannel = (): ReleaseChannel => configuredChannel !== undefined
    ? normalizeReleaseChannel(typeof configuredChannel === "function" ? configuredChannel() : configuredChannel, versionChannel)
    : versionChannel;
  let value: UpdateStatus = { channel: resolveChannel(), latest: null, current: null, updateAvailable: false, error: null, checkedAt: null };
  let nextAt = 0, failures = 0, inflight: Promise<UpdateStatus> | null = null, inflightForced = false;
  let lastEtag: string | null = null, cachedReleases: GitHubRelease[] = [];

  const intervalWithJitter = (baseMs: number) => {
    if (jitterRatio <= 0) return baseMs;
    const factor = 1 + (random() * 2 - 1) * jitterRatio;
    return Math.round(baseMs * factor);
  };

  // A forced check ("Check now") asks for the whole list: no If-None-Match, so nothing cached answers it.
  const refresh = async (force: boolean): Promise<UpdateStatus> => {
    const at = now();
    const channel = resolveChannel();
    try {
      const { releases: all, etag } = await listReleases({ env, fetchImpl, etag: force ? null : lastEtag, cached: cachedReleases });
      lastEtag = etag;
      cachedReleases = all;
      const latest = pickRelease(all, { channel, env });
      // The running release needs no download links, only its notes.
      const mine = all.find((r) => r.tag_name.replace(/^v/, "") === version);
      const current = mine ? releaseInfo({ version, url: releaseUrl(mine), notes: mine.body ?? "", publishedAt: mine.published_at ?? null }) : null;
      const updateAvailable = Boolean(latest && (compareVersions(latest.version, version) > 0 || (channel !== versionChannel && latest.version !== version)));
      value = { channel, latest: latest && releaseInfo(latest), current, updateAvailable, error: null, checkedAt: new Date(at).toISOString() };
      failures = 0;
      nextAt = at + intervalWithJitter(ttlMs);
    } catch (error) {
      value = { ...value, channel, error: error instanceof Error ? error.message : String(error), checkedAt: new Date(at).toISOString() };
      const backoff = Math.min(ttlMs * 2 ** failures++, maxBackoffMs);
      nextAt = at + intervalWithJitter(backoff);
    }
    return value;
  };
  return async function check({ force = false }: { force?: boolean } = {}): Promise<UpdateStatus> {
    const channelChanged = resolveChannel() !== value.channel;
    if (!force && !channelChanged && now() < nextAt) return value;
    if (inflight && (inflightForced || (!force && !channelChanged))) return inflight;
    // A forced check doesn't take a conditional check's (possibly 304) answer: it runs after it.
    const run: Promise<UpdateStatus> = (inflight ?? Promise.resolve()).then(() => refresh(force)).finally(() => {
      if (inflight === run) { inflight = null; inflightForced = false; }
    });
    inflight = run;
    inflightForced = force;
    return run;
  };
}

/**
 * Keep a checker's stored answer fresh with nobody asking: look now, then every `everyMs`. Each look
 * only reaches GitHub when the checker says a check is due. Returns a function that stops it.
 */
export function startUpdateChecks(check: () => unknown, { everyMs = 60 * 1000 }: { everyMs?: number } = {}): () => void {
  const tick = () => void check();
  tick();
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
