import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeSync } from "node:fs";
import { link, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { get, type IncomingMessage } from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFileLock } from "./file-lock.mts";
import {
  createManagedT3Supervisor,
  findT3Binary,
  pickManagedT3Port,
  profileChildEnv,
  provisionManagedT3,
  terminateProvisioningChildren,
  type ManagedT3Status,
} from "./profile-t3-manager.mts";
import { T3Client, differentEnvironmentError, environmentCheckFailure, unavailableError, type T3Dispatcher } from "./t3rpc.mts";
import { createPlainT3Dispatcher, createVerifiedT3Dispatcher } from "./verified-t3-connection.mts";

/**
 * Another user profile: its own gateway process, data folder and T3 Code environment. It never gets
 * the default profile's T3 token, Vault or sessions, and only answers on this device.
 */
export type Profile = {
  id: string; name: string; port: number; color?: ProfileColor; avatar?: ProfileAvatar; archived?: boolean;
  t3Url: string; environmentId: string; t3SecretsDir?: string;
  managedT3?: boolean; managedT3Port?: number;
};
export type UserProfile = {
  id: string; name: string; url: string; port?: number; color?: ProfileColor; avatar?: ProfileAvatar;
  archived?: boolean; t3Url?: string; t3SecretsDir?: string;
  managedT3?: boolean; managedT3Port?: number;
};
const ID = /^[a-z][a-z0-9-]{0,31}$/;
export const PROFILE_COLORS = ["slate", "blue", "green", "purple", "rose", "amber"] as const;
type ProfileColor = typeof PROFILE_COLORS[number];
const PROFILE_AVATARS = ["initials", "person", "work", "book", "code", "star"] as const;
type ProfileAvatar = typeof PROFILE_AVATARS[number];
const BACKOFF_MS = [5_000, 10_000, 30_000, 60_000] as const;
const HEALTHY_RESET_MS = 30_000;
function profileStyle(value: { name?: unknown; color?: unknown; avatar?: unknown }) {
  if (typeof value.name !== "string" || !value.name.trim() || value.name.trim().length > 40) throw new Error("Profile names must be 1–40 characters");
  if (value.color !== undefined && !PROFILE_COLORS.includes(value.color as ProfileColor)) throw new Error("Choose a profile color");
  if (value.avatar !== undefined && !PROFILE_AVATARS.includes(value.avatar as ProfileAvatar)) throw new Error("Choose a profile avatar");
  return { name: value.name.trim(), color: (value.color ?? "slate") as ProfileColor, avatar: (value.avatar ?? "initials") as ProfileAvatar };
}

const primary = { id: "personal", name: "Personal" };
/** The default profile's Tailscale listener, when none is configured (remote-access.mts). Profiles keep off it. */
const tailnetDefault = (primaryPort: number) => primaryPort + 1;
const profileFile = (home: string) => path.join(home, "profiles.json");
const personalFile = (home: string) => path.join(home, "personal-profile.json");
export function personalProfile(home: string) {
  const file = personalFile(home);
  return existsSync(file) ? { ...primary, ...profileStyle(JSON.parse(readFileSync(file, "utf8"))) } : primary;
}
const profileHome = (home: string, id: string) => path.join(home, "profiles", id);
const profileHost = (id: string) => `${id}.threebot.localhost`;
export const profileUrl = (p: { id: string; port: number }) => `http://${p.id === primary.id ? "127.0.0.1" : profileHost(p.id)}:${p.port}`;

/** Where the default profile's T3 Code leaves secret-card values, as the gateway works it out. */
export const defaultT3SecretsDir = (env: NodeJS.ProcessEnv = process.env) => env.T3_SECRETS_DIR ?? path.join(homedir(), ".t3", "userdata", "secrets", "files");
/** The real path, through symlinks (macOS's /tmp is /private/tmp), even for a folder that doesn't exist yet. */
function canonical(dir: string): string {
  const resolved = path.resolve(dir);
  try { return realpathSync(resolved); }
  catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(canonical(parent), path.basename(resolved));
  }
}
/** A profile reading another profile's secrets folder (or one inside or around it) would take its Vault logins. */
function sharesSecrets(dir: string, other: string) {
  const a = canonical(dir), b = canonical(other);
  const within = (root: string, candidate: string) => { const rel = path.relative(root, candidate); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); };
  return within(a, b) || within(b, a);
}

function effectiveSecretsDir(home: string, profile: Pick<Profile, "id" | "t3SecretsDir">): string {
  return profile.t3SecretsDir ?? path.join(profileHome(home, profile.id), "t3-secrets");
}

function assertNoSecretsOverlap(
  home: string,
  candidateDir: string,
  primaryT3SecretsDir: string,
  profiles: Profile[],
  excludeId?: string,
) {
  if ([candidateDir, ...(excludeId ? [profileHome(home, excludeId)] : [])].some(dir => sharesSecrets(dir, primaryT3SecretsDir))) {
    throw new Error("Choose the secrets directory of this profile's own T3 Code environment");
  }
  for (const other of profiles) {
    if (other.id === excludeId) continue;
    // Removing a profile deletes its folder, so no secrets directory may sit in or around another's.
    const theirs = [profileHome(home, other.id), ...(other.t3SecretsDir ? [other.t3SecretsDir] : [])];
    const ours = excludeId ? [candidateDir, profileHome(home, excludeId)] : [candidateDir];
    if (theirs.some(dir => ours.some(mine => sharesSecrets(mine, dir)))) {
      throw new Error("Choose a secrets directory that does not overlap with another profile's T3 secrets directory");
    }
  }
}

export function normalizeT3Url(input: string) {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("T3 URL must be an HTTP origin, such as http://127.0.0.1:4773");
  }
  return url.origin;
}

export function readProfiles(home: string, primaryPort: number): Profile[] {
  const file = profileFile(home);
  if (!existsSync(file)) return [];
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(value)) throw new Error("profiles.json must contain an array");
  const ids = new Set([primary.id]);
  const ports = new Set([primaryPort]);
  const t3Urls = new Set<string>();
  const environments = new Set<string>();
  for (const profile of value as Profile[]) {
    if (!profile || typeof profile.id !== "string" || !ID.test(profile.id) || ids.has(profile.id)) throw new Error("Invalid or duplicate profile ID");
    profileStyle(profile);
    if (profile.archived !== undefined && typeof profile.archived !== "boolean") throw new Error("Invalid archived flag");
    if (profile.managedT3 !== undefined && typeof profile.managedT3 !== "boolean") throw new Error("Invalid managedT3 flag");
    if (profile.managedT3Port !== undefined && (!Number.isInteger(profile.managedT3Port) || profile.managedT3Port < 1024 || profile.managedT3Port > 65535)) {
      throw new Error("Invalid managedT3Port");
    }
    if (!Number.isInteger(profile.port) || profile.port < 1024 || profile.port > 65535 || ports.has(profile.port)) throw new Error("Each profile needs its own port between 1024 and 65535");
    ids.add(profile.id);
    ports.add(profile.port);
    if (typeof profile.t3Url !== "string") throw new Error("Each profile needs a T3 URL");
    profile.t3Url = normalizeT3Url(profile.t3Url);
    if (typeof profile.environmentId !== "string" || !profile.environmentId || environments.has(profile.environmentId) || t3Urls.has(profile.t3Url)) throw new Error("Each profile needs its own T3 Code environment");
    if (profile.t3SecretsDir !== undefined && (typeof profile.t3SecretsDir !== "string" || !path.isAbsolute(profile.t3SecretsDir))) throw new Error("T3 secrets directory must be an absolute path");
    t3Urls.add(profile.t3Url);
    environments.add(profile.environmentId);
  }
  return value as Profile[];
}

// The environment check carries no credential, so it never needs a verified connection: a profile gateway
// verifies its own connections process-wide (gateway.mts), and the check must still tell a 409 from a 503.
// Constructed lazily via `createPlainT3Dispatcher()` so standalone CLI runs without node_modules work too.
let checkDispatcher: T3Dispatcher | undefined;
const getCheckDispatcher = () => (checkDispatcher ??= createPlainT3Dispatcher());

async function readEnvironment(url: string, signal = AbortSignal.timeout(3000)) {
  const response = await fetch(`${url}/.well-known/t3/environment`, {
    signal,
    redirect: "error",
    dispatcher: getCheckDispatcher(),
  } as RequestInit);
  if (!response.ok) throw new Error(`T3 Code at ${url} returned HTTP ${response.status}`);
  const descriptor = await response.json();
  if (typeof descriptor?.environmentId !== "string" || !descriptor.environmentId) throw new Error(`T3 Code at ${url} did not give an environment ID`);
  return descriptor;
}

async function environmentDescriptor(url: string, signal?: AbortSignal) {
  const descriptor = await readEnvironment(url, signal);
  return {
    id: descriptor.environmentId as string,
    label: typeof descriptor.label === "string" ? descriptor.label.slice(0, 120) : null,
    version: typeof descriptor.serverVersion === "string" ? descriptor.serverVersion.slice(0, 80) : null,
  };
}

export function createProfileT3Guard(url: string, expected: string) {
  if (!expected) throw new Error("Missing T3 Code environment identity for this profile");
  let pending: Promise<Awaited<ReturnType<typeof readEnvironment>>> | undefined;
  return () => {
    // Coalesce only overlapping reads; a finished check cannot authorize a later connection.
    pending ??= readEnvironment(url)
      .catch(() => { throw unavailableError(); })
      .then(descriptor => {
        if (descriptor.environmentId !== expected) throw differentEnvironmentError();
        return descriptor;
      })
      .finally(() => { pending = undefined; });
    return pending;
  };
}

/**
 * Signs in to a profile's T3 Code once, to prove its token works. Each connection first proves it reaches
 * `environment` (verified-t3-connection.mts), so the token can't reach a server that took the address
 * after the environment was read.
 */
async function checkSignIn(t3Url: string, token: string, environment: string, clientLabel: string) {
  const dispatcher = createVerifiedT3Dispatcher(t3Url, environment);
  const client = new T3Client({ baseUrl: t3Url, token, clientLabel, beforeRequest: createProfileT3Guard(t3Url, environment), dispatcher });
  try { await client.connect(); }
  catch { throw new Error("Could not sign in to the T3 Code environment. Check its URL and token"); }
  finally {
    client.close();
    void dispatcher.close().catch(() => {});
  }
}
const environmentId = async (url: string) => (await environmentDescriptor(url)).id;

export type ProfileGatewayDiagnostic = {
  gatewayError: string | null;
  retryInMs: number | null;
  managedT3?: ManagedT3Status;
};

export type ProfileConnection = {
  url: string; label?: string | null; version?: string | null;
  status: "connected" | "offline" | "different-environment" | "token-required" | "unchecked" | "archived";
  gateway?: "available" | "unavailable" | "archived";
  gatewayError?: string | null;
  retryInMs?: number | null;
  managedT3?: ManagedT3Status;
  /** Enabled providers whose status is not "ready" on this T3 (a sign-in is usually missing). */
  unreadyProviders?: Array<{ id: string; name: string; status: string; message?: string | null }>;
};

/** Enabled providers that are not ready on the target T3 (a sign-in is usually missing). Best-effort: any failure reads as none. */
async function unreadyProvidersFor(url: string, token: string, dispatcher?: T3Dispatcher): Promise<Array<{ id: string; name: string; status: string; message?: string | null }>> {
  const client = new T3Client({ baseUrl: url, token, clientLabel: "threebot profile diagnostics", timeoutMs: 2000, dispatcher });
  try {
    await client.connect();
    const config = await client.call("server.getConfig", {}, 1500);
    const providers = Array.isArray(config?.providers) ? config.providers : [];
    const unready: Array<{ id: string; name: string; status: string; message?: string | null }> = [];
    for (const provider of providers as Array<Record<string, unknown>>) {
      if (!provider || typeof provider !== "object" || provider.enabled === false) continue;
      const id = typeof provider.instanceId === "string" && provider.instanceId ? provider.instanceId : typeof provider.id === "string" ? provider.id : "";
      if (!id) continue;
      const status = typeof provider.status === "string" && provider.status ? provider.status : "unknown";
      if (status === "ready") continue;
      const name = typeof provider.displayName === "string" && provider.displayName ? provider.displayName : typeof provider.name === "string" && provider.name ? provider.name : id;
      const message = [provider.message, provider.error, provider.detail, provider.statusMessage].find((value: unknown): value is string => typeof value === "string" && value.length > 0) ?? null;
      unready.push({ id, name, status, message: message ? message.slice(0, 200) : null });
    }
    return unready;
  } catch (error) {
    // A verified connection caught a different T3 Code environment at this address: don't mask it as "connected".
    if (environmentCheckFailure(error)?.status === 409) throw error;
    return [];
  } finally {
    client.close();
  }
}

async function inspectProfileConnection(url: string, token: string, expected?: string): Promise<ProfileConnection> {
  const signal = AbortSignal.timeout(2000);
  let descriptor;
  try { descriptor = await environmentDescriptor(url, signal); }
  catch { return { url, status: "offline" }; }
  const info = { url, label: descriptor.label, version: descriptor.version };
  // The credential stays with its original T3 environment even if the configured address is reused.
  if (expected && descriptor.id !== expected) return { ...info, status: "different-environment" };
  if (!token) return { ...info, status: "token-required" };
  // The descriptor was read on another connection: each one carrying the token proves the environment first.
  const dispatcher = expected ? createVerifiedT3Dispatcher(url, expected) : undefined;
  try {
    try {
      const response = await fetch(`${url}/api/auth/session`, {
        signal, redirect: "error", headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        ...(dispatcher ? { dispatcher } : {}),
      } as RequestInit);
      if (response.status === 401 || response.status === 403) return { ...info, status: "token-required" };
      if (response.ok) {
        const session = await response.json();
        if (typeof session?.authenticated === "boolean") {
          if (!session.authenticated) return { ...info, status: "token-required" };
          return { ...info, status: "connected", unreadyProviders: await unreadyProvidersFor(url, token, dispatcher) };
        }
      }
    } catch (error) {
      // The address changed hands after the descriptor was read (either before session or during provider diagnostics).
      if (environmentCheckFailure(error)?.status === 409) return { ...info, status: "different-environment" };
      /* Older or unreachable auth endpoints leave the descriptor independently verified. */
    }
    try {
      return { ...info, status: "unchecked", unreadyProviders: await unreadyProvidersFor(url, token, dispatcher) };
    } catch (error) {
      if (environmentCheckFailure(error)?.status === 409) return { ...info, status: "different-environment" };
      return { ...info, status: "unchecked", unreadyProviders: [] };
    }
  } finally {
    void dispatcher?.close().catch(() => {});
  }
}

const profileTokenFile = (home: string, id: string) => path.join(profileHome(home, id), "t3-token");
const profileTokenMetaFile = (home: string, id: string) => path.join(profileHome(home, id), "t3-token.meta.json");
const tokenDigest = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Writes `t3-token.meta.json` (binding token digest to `environmentId`) before `t3-token` so an
 * interrupted edit fails closed. If writing `t3-token` fails, restores the previous metadata binding
 * so an ordinary write error does not disable a previously working profile.
 */
export async function writeBoundToken(
  home: string,
  id: string,
  token: string,
  environmentId: string,
  writeAtomic: (file: string, content: string) => Promise<void> = writeFileAtomically,
) {
  const metaFile = profileTokenMetaFile(home, id);
  const tokenFile = profileTokenFile(home, id);
  let previousMeta: string | null = null;
  try {
    previousMeta = await readFile(metaFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await writeAtomic(metaFile, JSON.stringify({ environmentId, sha256: tokenDigest(token) }) + "\n");
  try {
    await writeAtomic(tokenFile, token + "\n");
  } catch (tokenError) {
    try {
      if (previousMeta !== null) await writeAtomic(metaFile, previousMeta);
      else await unlink(metaFile);
    } catch (rollbackError) {
      throw new Error(
        `Failed to save profile token (${(tokenError as Error).message}) and could not restore previous token metadata (${(rollbackError as Error).message})`,
        { cause: tokenError },
      );
    }
    throw tokenError;
  }
}

/**
 * Reads a profile's `t3-token` and verifies its companion `t3-token.meta.json` binding against `expectedEnvironmentId`.
 * Returns `null` (fail closed) if the binding exists and does not match the token digest or expected environment.
 */
async function readBoundProfileToken(home: string, id: string, expectedEnvironmentId?: string): Promise<string | null> {
  let token: string;
  try {
    token = (await readFile(profileTokenFile(home, id), "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  let metaRaw: string;
  try {
    metaRaw = await readFile(profileTokenMetaFile(home, id), "utf8");
  } catch (error) {
    // Legacy profiles written before environment-bound metadata have only `t3-token`.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return token;
    throw error;
  }
  try {
    const meta = JSON.parse(metaRaw) as { environmentId?: unknown; sha256?: unknown };
    if (typeof meta?.environmentId !== "string" || typeof meta?.sha256 !== "string") return null;
    if (expectedEnvironmentId && meta.environmentId !== expectedEnvironmentId) return null;
    if (meta.sha256 !== tokenDigest(token)) return null;
    return token;
  } catch {
    return null;
  }
}

function reservedProfilePorts(
  profiles: Profile[],
  primaryPort: number,
  reservedPorts: number[] = [],
  excludeId?: string,
): Set<number> {
  const ports = new Set<number>([
    primaryPort,
    tailnetDefault(primaryPort),
    ...reservedPorts,
  ]);
  for (const other of profiles) {
    if (other.id === excludeId) continue;
    ports.add(other.port);
    if (typeof other.managedT3Port === "number") ports.add(other.managedT3Port);
  }
  return ports;
}

async function releaseOwnedLock(lockPath: string, ownerToken: string) {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { token?: unknown };
    if (parsed?.token !== ownerToken) return;
    await unlink(lockPath);
  } catch { /* already gone or replaced */ }
}

let sqliteModule: Promise<typeof import("node:sqlite")> | undefined;
/** Lazy-loaded so commands that never lock (e.g. `profile list --json`) don't trigger Node 22's SQLite warning. */
const loadSqlite = () => (sqliteModule ??= import("node:sqlite"));

const isSqliteBusy = (error: unknown) => {
  const err = error as { errcode?: unknown; code?: unknown; message?: unknown } | null;
  return err?.errcode === 5 || err?.errcode === 6 || /database is locked|database table is locked/iu.test(String(err?.message ?? ""));
};

export function writeExclusiveSync(filePath: string, body: string) {
  const fd = openSync(filePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  const buf = Buffer.from(body, "utf8");
  try {
    let written = 0;
    while (written < buf.length) {
      written += writeSync(fd, buf, written, buf.length - written);
    }
    closeSync(fd);
  } catch (error) {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(filePath); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Acquires the profiles store lock across both in-process callers (`withFileLock`) and OS processes
 * (SQLite `BEGIN IMMEDIATE` on `profiles.lock.sqlite`, backed by OS `LockFileEx`/`fcntl` kernel locks
 * that automatically release if a process crashes). Inside the kernel lock, also maintains the legacy
 * `profiles.json.lock` marker (tagged `kernel: true`) so crashed kernel-backed holders recover cleanly
 * even if their PID was recycled, while live external legacy markers are still respected.
 */
export async function withProfilesLock<T>(
  home: string,
  work: () => Promise<T>,
  {
    waitMs = 0,
    createHome = true,
    publishMarkerTmp = (tmpPath, body) => writeFile(tmpPath, body, { mode: 0o600 }),
    linkMarker = (src, dest) => link(src, dest),
  }: {
    waitMs?: number;
    createHome?: boolean;
    publishMarkerTmp?: (tmpPath: string, body: string) => Promise<void>;
    linkMarker?: (src: string, dest: string) => Promise<void>;
  } = {},
): Promise<T> {
  return withFileLock(profileFile(home), async () => {
    if (!createHome && !existsSync(home)) return work();
    if (createHome) await mkdir(home, { recursive: true, mode: 0o700 });
    const { DatabaseSync } = await loadSqlite();
    const lockDbPath = path.join(home, "profiles.lock.sqlite");
    const lock = profileFile(home) + ".lock";
    const ownerToken = randomBytes(12).toString("hex");
    const lockBody = JSON.stringify({ pid: process.pid, token: ownerToken, kernel: true, createdAt: Date.now() }) + "\n";
    const tmpLock = `${lock}.${ownerToken}.tmp`;
    const deadline = Date.now() + waitMs;
    const db = new DatabaseSync(lockDbPath);
    let inTx = false;
    let wroteMarker = false;
    let wroteTmp = false;
    // Publish the marker via write(tmp) + atomic no-replace link(tmp, lock). If hard links are unsupported
    // on the filesystem, fall back to synchronous O_CREAT|O_EXCL (`writeExclusiveSync`) so a concurrent
    // legacy writer can never be overwritten and JS event-loop callbacks cannot interrupt between open and write.
    const placeMarker = async () => {
      if (!wroteTmp) {
        wroteTmp = true;
        await publishMarkerTmp(tmpLock, lockBody);
      }
      try {
        await linkMarker(tmpLock, lock);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS") {
          writeExclusiveSync(lock, lockBody);
          return;
        }
        throw error;
      }
    };
    const cleanupTmp = async () => {
      if (!wroteTmp) return;
      wroteTmp = false;
      await unlink(tmpLock).catch(() => {});
    };
    try {
      db.exec("PRAGMA busy_timeout = 0");
      for (;;) {
        try {
          db.exec("BEGIN IMMEDIATE");
          inTx = true;
        } catch (error) {
          if (!isSqliteBusy(error)) throw error;
          if (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 15));
            continue;
          }
          throw new Error("Another profile change is being saved. Try again");
        }
        // We now hold the OS-kernel write lock: at most one process can inspect or clean `profiles.json.lock`.
        try {
          await placeMarker();
          wroteMarker = true;
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          if (clearStaleLockSync(lock, { holdsKernelLock: true })) {
            try {
              await placeMarker();
              wroteMarker = true;
              break;
            } catch (retryError) {
              if ((retryError as NodeJS.ErrnoException).code !== "EEXIST") throw retryError;
            }
          }
          // A live legacy/external holder owns `profiles.json.lock`: release the kernel lock before waiting.
          db.exec("ROLLBACK");
          inTx = false;
          if (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 20));
            continue;
          }
          throw new Error("Another profile change is being saved. Try again");
        }
      }
      await cleanupTmp();
      return await work();
    } finally {
      await cleanupTmp();
      if (wroteMarker) await releaseOwnedLock(lock, ownerToken);
      if (inTx) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } }
      try { db.close(); } catch { /* ignore */ }
    }
  });
}

/**
 * Reads a secondary profile's T3 token atomically against `profiles.json` under the store lock,
 * verifying that the profile is still active, still points to `expectedUrl` + `expectedEnvironment`,
 * and that the token's environment binding (`t3-token.meta.json`) matches.
 * Returns `null` if anything disagrees (or the profile was archived/removed/edited) so the child exits
 * cleanly without ever pairing mismatched credentials with an environment.
 */
export async function readProfileStartupToken(
  home: string,
  primaryPort: number,
  id: string,
  expectedUrl: string,
  expectedEnvironment: string,
): Promise<string | null> {
  return withProfilesLock(home, async () => {
    const profile = readProfiles(home, primaryPort).find((p) => p.id === id);
    if (!profile || profile.archived) return null;
    if (normalizeT3Url(profile.t3Url) !== normalizeT3Url(expectedUrl) || profile.environmentId !== expectedEnvironment) {
      return null;
    }
    return readBoundProfileToken(home, id, expectedEnvironment);
  }, { waitMs: 5_000, createHome: false });
}

export async function profileConnections({
  home, profiles, primaryPort, current, t3Url, token, currentEnvironmentId, gatewayStatus,
}: {
  home: string; profiles?: Profile[]; primaryPort?: number; current: string; t3Url: string; token: string;
  /** The running secondary gateway's startup environment ID; never overridden by a newer disk edit. */
  currentEnvironmentId?: string;
  gatewayStatus?: Record<string, ProfileGatewayDiagnostic>;
}) {
  // Read profile metadata and each profile's bound token together under the store lock so a concurrent
  // URL+token edit can never pair an old environmentId with a newly written token (or vice versa).
  const snapshot = await withProfilesLock(home, async () => {
    const list = profiles ?? (primaryPort !== undefined ? readProfiles(home, primaryPort) : []);
    const own = list.find(profile => profile.id === current);
    type Target = { id: string; t3Url: string; environmentId?: string; archived?: boolean; port?: number; managedT3?: boolean; mismatchedConfig?: boolean };
    let targets: Target[];
    if (current === primary.id) {
      targets = [{ id: current, t3Url }, ...list];
    } else {
      // Secondary gateway: bind in-memory (t3Url, token) to its own startup environmentId, never to a newer
      // disk edit's environmentId. If disk config has already moved elsewhere, fail closed without sending `token`.
      const expectedEnv = currentEnvironmentId || own?.environmentId;
      const mismatchedConfig = Boolean(
        currentEnvironmentId && own && (normalizeT3Url(own.t3Url) !== normalizeT3Url(t3Url) || own.environmentId !== currentEnvironmentId),
      );
      targets = [{ id: current, t3Url, environmentId: expectedEnv, managedT3: own?.managedT3, mismatchedConfig }];
    }
    return Promise.all(targets.map(async target => {
      if (target.archived || target.mismatchedConfig) return { target, credential: "" };
      if (target.id === current) return { target, credential: token };
      const bound = await readBoundProfileToken(home, target.id, target.environmentId).catch(() => null);
      return { target, credential: bound ?? "" };
    }));
  }, { waitMs: 2_000, createHome: false });

  const results = await Promise.all(snapshot.map(async ({ target, credential }): Promise<[string, ProfileConnection]> => {
    const url = normalizeT3Url(target.t3Url);
    if (target.archived) return [target.id, { url, status: "archived", gateway: "archived" }];
    if (target.mismatchedConfig) return [target.id, { url, status: "different-environment", gateway: "available" }];
    // Each profile is checked with its own token; the default one's never goes to another environment.
    const [connection, available] = await Promise.all([
      inspectProfileConnection(url, credential, target.environmentId),
      target.id === current || (target.port !== undefined && profileGatewayAvailable({ id: target.id, port: target.port })),
    ]);
    const diag = target.id !== current ? gatewayStatus?.[target.id] : undefined;
    return [target.id, {
      ...connection,
      gateway: available ? "available" : "unavailable",
      ...(diag ? {
        gatewayError: available ? null : diag.gatewayError,
        retryInMs: available ? null : diag.retryInMs,
        ...(diag.managedT3 ? { managedT3: diag.managedT3 } : {}),
      } : {}),
    }];
  }));
  return Object.fromEntries(results);
}

function profileGatewayAvailable(profile: { id: string; port: number }) {
  return new Promise<boolean>(resolve => {
    // Keep the probe on IPv4 loopback and preserve the profile's Host, even where *.localhost
    // only resolves in the browser. `agent: false` bypasses `http.globalAgent` (and any `--use-env-proxy`
    // HTTP_PROXY, which rejects a Host header differing from 127.0.0.1).
    const req = get({ hostname: "127.0.0.1", port: profile.port, path: "/api/health", agent: false,
      headers: { host: new URL(profileUrl(profile)).host }, signal: AbortSignal.timeout(700),
    }, res => {
      if (res.statusCode !== 200) { res.resume(); resolve(false); return; }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        body += chunk;
        if (body.length > 4096) { resolve(false); res.destroy(); }
      });
      res.once("end", () => {
        try {
          const health = JSON.parse(body);
          resolve(health?.ok === true && health.profile === profile.id);
        } catch { resolve(false); }
      });
      res.once("error", () => resolve(false));
    });
    req.once("error", () => resolve(false));
  });
}

async function writeFileAtomically(file: string, content: string) {
  const temporary = file + `.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(() => {}); }
}

export async function renewProfileToken(home: string, primaryPort: number, id: string, input: unknown, primaryToken?: string) {
  if (typeof input !== "string" || !input.trim() || /\s/.test(input.trim())) throw new Error("Enter one T3 Code access token");
  const token = input.trim();
  if (primaryToken && token === primaryToken.trim()) throw new Error("Use a token from this profile's own T3 Code environment");
  const profile = readProfiles(home, primaryPort).find(p => p.id === id && !p.archived);
  if (!profile) throw new Error("Choose an active additional profile");
  if (profile.managedT3) throw new Error("Managed T3 connection settings are automatic");
  const connection = await inspectProfileConnection(profile.t3Url, token, profile.environmentId);
  if (connection.status === "different-environment") throw new Error("This address now points to a different T3 Code environment");
  if (connection.status === "offline") throw new Error("Start this profile's T3 Code environment first");
  if (connection.status !== "connected") throw new Error("T3 Code could not verify this access token");
  await updateProfiles(home, primaryPort, async profiles => {
    const latest = profiles.find(p => p.id === id && !p.archived);
    if (!latest || latest.t3Url !== profile.t3Url || latest.environmentId !== profile.environmentId) throw new Error("The profile connection changed. Try again");
    await writeBoundToken(home, id, token, latest.environmentId);
  });
}

type AddProfileInput = {
  home: string; primaryPort: number; primaryT3Url: string; primaryT3SecretsDir?: string; primaryToken?: string; reservedPorts?: number[];
  id: string; name: string; port: number; t3Url: string; token: string; t3SecretsDir?: string; color?: unknown; avatar?: unknown;
  managedT3?: boolean; managedT3Port?: number;
  /** The environment a managed T3 Code reported when it issued `token`; the address must still answer as it. */
  expectedEnvironmentId?: string;
};

async function addProfileInternal(
  { home, primaryPort, primaryT3Url, primaryT3SecretsDir = defaultT3SecretsDir(), primaryToken, reservedPorts = [], id, name, port, t3Url, token, t3SecretsDir, color, avatar, managedT3, managedT3Port, expectedEnvironmentId }: AddProfileInput,
  ownership: { dirReserved: boolean; dirCreated: boolean },
) {
  if (!ID.test(id) || id === primary.id) throw new Error("Choose a profile ID such as work. Personal is the existing profile");
  const style = profileStyle({ name, color, avatar });
  if (!token || /\s/.test(token)) throw new Error("Enter one T3 Code access token");
  // Personal's token is never sent to another environment, not even to be refused there.
  if (primaryToken && token === primaryToken.trim()) throw new Error("Use a token from this profile's own T3 Code environment");
  t3Url = normalizeT3Url(t3Url);
  const dir = profileHome(home, id);
  const dirKey = canonical(dir);
  const existing = readProfiles(home, primaryPort);
  if (existing.some(p => p.id === id) || (!ownership.dirReserved && pendingProfileDirs.has(dirKey)) || (!ownership.dirCreated && existsSync(dir))) {
    throw new Error(`Profile ${id} already exists`);
  }
  if (t3SecretsDir !== undefined) {
    if (!path.isAbsolute(t3SecretsDir)) throw new Error("T3 secrets directory must be an absolute path");
    assertNoSecretsOverlap(home, t3SecretsDir, primaryT3SecretsDir, existing, id);
  } else {
    assertNoSecretsOverlap(home, path.join(dir, "t3-secrets"), primaryT3SecretsDir, existing, id);
  }
  const reserved = reservedProfilePorts(existing, primaryPort, reservedPorts);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || reserved.has(port) || port === managedT3Port) throw new Error("Choose an unused profile port between 1024 and 65535");
  const [personalEnvironment, targetEnvironment] = await Promise.all([
    managedT3 ? environmentId(normalizeT3Url(primaryT3Url)).catch(() => null) : environmentId(normalizeT3Url(primaryT3Url)),
    environmentId(t3Url),
  ]);
  // A managed T3 Code that exited after issuing the token may have left its address to another environment.
  if (expectedEnvironmentId !== undefined && targetEnvironment !== expectedEnvironmentId) throw new Error("This address now points to a different T3 Code environment");
  if ((personalEnvironment && targetEnvironment === personalEnvironment) || existing.some(p => p.environmentId === targetEnvironment || p.t3Url === t3Url)) throw new Error("Choose a different T3 Code environment for this profile");
  await checkSignIn(t3Url, token, targetEnvironment, "threebot profile setup");

  const selfReserved = !ownership.dirReserved;
  if (selfReserved) {
    if (pendingProfileDirs.has(dirKey)) throw new Error(`Profile ${id} already exists`);
    pendingProfileDirs.add(dirKey);
  }
  try {
    return await updateProfiles(home, primaryPort, async (latest, save) => {
      const latestReserved = reservedProfilePorts(latest, primaryPort, reservedPorts);
      if (latest.some(p => p.id === id || p.environmentId === targetEnvironment || p.t3Url === t3Url) || latestReserved.has(port) || port === managedT3Port) {
        throw new Error("That profile ID, port, or T3 environment is already in use");
      }
      const candidateSecrets = t3SecretsDir ?? path.join(dir, "t3-secrets");
      assertNoSecretsOverlap(home, candidateSecrets, primaryT3SecretsDir, latest, id);
      const tokenFile = path.join(dir, "t3-token");
      let createdDir = false;
      if (!ownership.dirCreated) {
        await mkdir(path.join(home, "profiles"), { recursive: true, mode: 0o700 });
        try {
          await mkdir(dir, { mode: 0o700 });
          createdDir = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new Error(`Profile ${id} already exists`);
          }
          throw error;
        }
      }
      try {
        await writeFile(tokenFile, token + "\n", { flag: "wx", mode: 0o600 });
        await writeFileAtomically(profileTokenMetaFile(home, id), JSON.stringify({ environmentId: targetEnvironment, sha256: tokenDigest(token) }) + "\n");
        const profile: Profile = {
          id, ...style, port, t3Url, environmentId: targetEnvironment,
          ...(t3SecretsDir ? { t3SecretsDir } : {}),
          ...(managedT3 ? { managedT3: true, ...(managedT3Port ? { managedT3Port } : {}) } : {}),
        };
        await save([...latest, profile]);
        return profile;
      } catch (error) {
        await unlink(tokenFile).catch(() => {});
        await unlink(profileTokenMetaFile(home, id)).catch(() => {});
        if (createdDir) await rm(dir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    });
  } finally {
    if (selfReserved) pendingProfileDirs.delete(dirKey);
  }
}

export async function addProfile(input: AddProfileInput) {
  return addProfileInternal(input, { dirReserved: false, dirCreated: false });
}

/**
 * Synchronously checks whether a legacy `profiles.json.lock` marker is stale and, if so, unlinks it
 * in the same synchronous turn (no async yield between read/stat and unlink). Modern Threebot processes
 * are already serialized by SQLite's OS-kernel `BEGIN IMMEDIATE` lock before calling this helper.
 * Returns `true` if the path was cleared (or already absent), `false` if a live holder owns it.
 */
function clearStaleLockSync(lockPath: string, { holdsKernelLock = false } = {}): boolean {
  let raw: string;
  let mtimeMs: number;
  try {
    raw = readFileSync(lockPath, "utf8");
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  let stale: boolean | undefined;
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; kernel?: unknown };
    // A kernel-backed marker is only written while holding SQLite's BEGIN IMMEDIATE lock; if we now
    // hold that kernel lock ourselves, the previous holder is guaranteed gone even if its PID was recycled.
    if (holdsKernelLock && parsed?.kernel === true) {
      stale = true;
    } else if (typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      try {
        process.kill(parsed.pid, 0);
        stale = false;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ESRCH") stale = true;
        else if (code === "EPERM") stale = false;
      }
    }
  } catch { /* Legacy empty or truncated lock falls back to mtime age. */ }
  if (stale === undefined) stale = Date.now() - mtimeMs > 30_000;
  if (!stale) return false;
  try {
    unlinkSync(lockPath);
  } catch (unlinkError) {
    if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
  }
  return true;
}

async function updateProfiles<T>(home: string, port: number, update: (current: Profile[], save: (profiles: Profile[]) => Promise<void>) => Promise<T>) {
  return withProfilesLock(home, async () => {
    const temp = profileFile(home) + `.${process.pid}.tmp`;
    try {
      return await update(readProfiles(home, port), async profiles => {
        await writeFile(temp, JSON.stringify(profiles, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        await rename(temp, profileFile(home));
      });
    } finally {
      await unlink(temp).catch(() => {});
    }
  });
}

export async function editProfile(
  home: string,
  primaryPort: number,
  id: string,
  patch: {
    name?: unknown; color?: unknown; avatar?: unknown; archived?: boolean;
    port?: unknown; t3Url?: unknown; t3SecretsDir?: unknown; t3Token?: unknown;
  },
  context: {
    primaryT3Url?: string;
    primaryT3SecretsDir?: string;
    primaryToken?: string;
    reservedPorts?: number[];
  } = {},
) {
  const { primaryT3Url, primaryT3SecretsDir = defaultT3SecretsDir(), primaryToken, reservedPorts = [] } = context;

  // Validate pre-lock async T3 connection / token changes.
  let nextT3Url: string | undefined;
  let nextEnvironmentId: string | undefined;
  let nextToken: string | undefined;
  let checkedExistingConnection: { t3Url: string; environmentId: string } | undefined;

  if (patch.t3Token !== undefined) {
    if (id === primary.id) throw new Error("Cannot edit connection settings on the default profile");
    if (typeof patch.t3Token !== "string" || !patch.t3Token.trim() || /\s/.test(patch.t3Token.trim())) {
      throw new Error("Enter one T3 Code access token");
    }
    nextToken = patch.t3Token.trim();
    if (primaryToken && nextToken === primaryToken.trim()) {
      throw new Error("Use a token from this profile's own T3 Code environment");
    }
  }

  if (patch.t3Url !== undefined) {
    if (id === primary.id) throw new Error("Cannot edit connection settings on the default profile");
    if (typeof patch.t3Url !== "string" || !patch.t3Url.trim()) throw new Error("Enter a valid T3 Code URL");
    nextT3Url = normalizeT3Url(patch.t3Url.trim());
    const existing = readProfiles(home, primaryPort).find(p => p.id === id);
    if (!existing) throw new Error("Choose an additional profile to edit");
    checkedExistingConnection = { t3Url: existing.t3Url, environmentId: existing.environmentId };
    // The same address is no connection change.
    if (nextT3Url === existing.t3Url) nextT3Url = undefined;
    // A token belongs to one environment: never send the old one to a new address.
    else if (!nextToken) throw new Error("Enter this environment's T3 Code access token to change its URL");
  }
  if (nextT3Url) {
    if (primaryT3Url && nextT3Url === normalizeT3Url(primaryT3Url)) {
      throw new Error("Choose a different T3 Code environment for this profile");
    }
    const [personalEnv, targetEnv] = await Promise.all([
      primaryT3Url ? environmentId(normalizeT3Url(primaryT3Url)).catch(() => null) : Promise.resolve(null),
      environmentId(nextT3Url),
    ]);
    if (personalEnv && targetEnv === personalEnv) {
      throw new Error("Choose a different T3 Code environment for this profile");
    }
    nextEnvironmentId = targetEnv;
    // Another profile's environment is never signed in to from here, not even to be refused.
    if (readProfiles(home, primaryPort).some(p => p.id !== id && (p.t3Url === nextT3Url || p.environmentId === targetEnv))) {
      throw new Error("Choose a different T3 Code environment for this profile");
    }

    await checkSignIn(nextT3Url, nextToken!, nextEnvironmentId, "threebot profile edit");
  } else if (nextToken) {
    const existing = readProfiles(home, primaryPort).find(p => p.id === id);
    if (!existing) throw new Error("Choose an additional profile to edit");
    if (existing.managedT3) throw new Error("Managed T3 connection settings are automatic");
    checkedExistingConnection = { t3Url: existing.t3Url, environmentId: existing.environmentId };
    await checkSignIn(existing.t3Url, nextToken, existing.environmentId, "threebot profile edit");
  }

  return updateProfiles(home, primaryPort, async (profiles, save) => {
    if (id === primary.id) {
      if (patch.archived !== undefined) throw new Error("The default profile stays available");
      if (patch.port !== undefined || patch.t3Url !== undefined || patch.t3SecretsDir !== undefined || patch.t3Token !== undefined) {
        throw new Error("Cannot edit connection settings on the default profile");
      }
      const current = personalProfile(home);
      const style = profileStyle({ name: patch.name ?? current.name, color: patch.color ?? ("color" in current ? current.color : undefined), avatar: patch.avatar ?? ("avatar" in current ? current.avatar : undefined) });
      const file = personalFile(home);
      const temp = `${file}.${process.pid}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(style) + "\n", { flag: "wx", mode: 0o600 });
        await rename(temp, file);
      } finally { await unlink(temp).catch(() => {}); }
      return;
    }
    const profile = profiles.find(p => p.id === id);
    if (!profile) throw new Error("Choose an additional profile to edit");
    if (profile.managedT3 && (patch.t3Url !== undefined || patch.t3SecretsDir !== undefined || patch.t3Token !== undefined)) {
      throw new Error("Managed T3 connection settings are automatic");
    }
    if (checkedExistingConnection && (profile.t3Url !== checkedExistingConnection.t3Url || profile.environmentId !== checkedExistingConnection.environmentId)) {
      throw new Error("The profile connection changed. Try again");
    }

    const reserved = reservedProfilePorts(profiles, primaryPort, reservedPorts, id);
    let nextPort = profile.port;
    if (patch.port !== undefined) {
      if (typeof patch.port !== "number" || !Number.isInteger(patch.port) || patch.port < 1024 || patch.port > 65535) {
        throw new Error("Choose a profile port between 1024 and 65535");
      }
      if (reserved.has(patch.port) || patch.port === profile.managedT3Port) {
        throw new Error("Choose an unused profile port between 1024 and 65535");
      }
      nextPort = patch.port;
    }

    if (nextT3Url && nextEnvironmentId) {
      if (profiles.some(p => p.id !== id && (p.t3Url === nextT3Url || p.environmentId === nextEnvironmentId))) {
        throw new Error("Choose a different T3 Code environment for this profile");
      }
    }

    let nextSecretsDir = profile.t3SecretsDir;
    if (patch.t3SecretsDir !== undefined) {
      if (patch.t3SecretsDir === null || patch.t3SecretsDir === "") {
        nextSecretsDir = undefined;
        assertNoSecretsOverlap(home, effectiveSecretsDir(home, { id }), primaryT3SecretsDir, profiles, id);
      } else {
        if (typeof patch.t3SecretsDir !== "string" || !path.isAbsolute(patch.t3SecretsDir)) {
          throw new Error("T3 secrets directory must be an absolute path");
        }
        assertNoSecretsOverlap(home, patch.t3SecretsDir, primaryT3SecretsDir, profiles, id);
        nextSecretsDir = patch.t3SecretsDir;
      }
    }

    const updated: Profile = {
      ...profile,
      ...profileStyle({ name: patch.name ?? profile.name, color: patch.color ?? profile.color, avatar: patch.avatar ?? profile.avatar }),
      port: nextPort,
      ...(nextT3Url ? { t3Url: nextT3Url } : {}),
      ...(nextEnvironmentId ? { environmentId: nextEnvironmentId } : {}),
      ...(patch.archived === undefined ? {} : { archived: patch.archived }),
    };
    if (nextSecretsDir) updated.t3SecretsDir = nextSecretsDir;
    else delete updated.t3SecretsDir;
    // Last, so a rejected edit never leaves a new environment's token beside the old URL.
    // writeBoundToken writes t3-token.meta.json (new environmentId + sha256) before t3-token, so even a
    // hard crash between writes or a failed rollback fails closed on subsequent startup/diagnostics.
    const tokenFile = profileTokenFile(home, id);
    const metaFile = profileTokenMetaFile(home, id);
    let previousToken: string | null = null;
    let previousMeta: string | null = null;
    if (nextToken) {
      try {
        previousToken = await readFile(tokenFile, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      try {
        previousMeta = await readFile(metaFile, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await writeBoundToken(home, id, nextToken, updated.environmentId);
    }
    try {
      await save(profiles.map(p => p.id === id ? updated : p));
    } catch (saveError) {
      if (nextToken) {
        try {
          if (previousToken !== null) await writeFileAtomically(tokenFile, previousToken.trim() + "\n");
          else await unlink(tokenFile);
          if (previousMeta !== null) await writeFileAtomically(metaFile, previousMeta);
          else await unlink(metaFile).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
        } catch (rollbackError) {
          throw new Error(
            `Failed to save profile changes (${(saveError as Error).message}) and could not restore the previous token (${(rollbackError as Error).message})`,
            { cause: saveError },
          );
        }
      }
      throw saveError;
    }
    return updated;
  });
}

/**
 * Forget an archived additional profile and delete its own folder (profiles/<id>), nothing else: a
 * custom T3 secrets directory belongs to that profile's T3 Code environment and stays.
 */
export async function removeProfile(home: string, primaryPort: number, id: string): Promise<Profile> {
  if (id === primary.id) throw new Error("The default profile cannot be removed");
  if (!ID.test(id)) throw new Error("Profile not found");
  let doomed: string | undefined;
  const removed = await updateProfiles(home, primaryPort, async (profiles, save) => {
    const target = profiles.find(p => p.id === id);
    if (!target) throw new Error("Profile not found");
    if (!target.archived) throw new Error("Archive this profile before deleting it");
    // A gateway that never heard of the archive (Windows has no SIGHUP) still has the folder open.
    if (await profileGatewayAvailable(target)) throw new Error("This profile's gateway is still running. Restart Threebot, then delete it");
    // Move the folder aside while the lock is held, so a profile added again under this ID right
    // after can't lose its new folder to the delete below.
    const dir = profileHome(home, id);
    if (existsSync(dir)) {
      doomed = path.join(home, "profiles", `.removed-${id}-${randomBytes(6).toString("hex")}`);
      await rename(dir, doomed);
    }
    try { await save(profiles.filter(p => p.id !== id)); }
    catch (error) {
      if (doomed) await rename(doomed, dir).catch(() => {});
      doomed = undefined;
      throw error;
    }
    return target;
  });
  if (doomed) await rm(doomed, { recursive: true, force: true });
  return removed;
}

/**
 * Listeners bound to a new profile's port, held until its gateway takes them over (see `startOnce`), so
 * nothing else can take the port between picking it and the gateway listening on it.
 */
const heldListeners = new Map<string, Server>();
/** Canonical profile directories currently being provisioned or added in this process. */
const pendingProfileDirs = new Set<string>();
/** Managed T3 ports currently reserved by in-flight provisioning calls in this process. */
const pendingManagedT3Ports = new Set<number>();
function releaseHeldListener(id: string) {
  const held = heldListeners.get(id);
  heldListeners.delete(id);
  held?.close();
}

/** Binds a free port for a new profile and returns the listener, still open. */
async function bindProfilePort(primaryPort: number, avoidPorts: Set<number>): Promise<Server> {
  const bind = (port: number) => new Promise<Server | null>((resolve, reject) => {
    // Nothing serves the port until the gateway takes it over: refuse early connections instead of leaving them hanging.
    const listener = createServer(socket => socket.destroy());
    listener.once("error", (error: NodeJS.ErrnoException) => {
      if (port !== 0 && (error.code === "EADDRINUSE" || error.code === "EACCES")) resolve(null);
      else reject(error);
    });
    listener.listen(port, "127.0.0.1", () => resolve(listener.unref()));
  });
  let candidate = primaryPort + 1;
  for (let tried = 0; tried < 200; tried++, candidate++) {
    if (candidate > 65535) candidate = 3781;
    if (avoidPorts.has(candidate)) continue;
    const listener = await bind(candidate);
    if (listener) return listener;
  }
  return (await bind(0))!;
}

/** Validate a caller-chosen profile ID (the CLI's `profile add <id>`), matching addProfile's rules. */
function normalizeProfileId(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value) || value === primary.id) {
    throw new Error("Choose a profile ID such as work. Personal is the existing profile");
  }
  return value;
}

export async function addLocalProfile({ home, primaryPort, primaryT3Url, primaryT3SecretsDir, primaryToken, reservedPorts = [], id: requestedId, name, color, avatar, managedT3, t3Url, token, t3SecretsDir, t3Bin, readyTimeoutMs }: {
  home: string; primaryPort: number; primaryT3Url: string; primaryT3SecretsDir?: string; primaryToken?: string;
  /** Ports the default profile may still listen on, such as a Tailscale listener. */
  reservedPorts?: number[];
  /** Caller-chosen ID (the CLI passes its `<id>` argument); derived from `name` when omitted. */
  id?: string;
  name: unknown; color: unknown; avatar: unknown;
  managedT3?: unknown; t3Url?: unknown; token?: unknown; t3SecretsDir?: unknown; t3Bin?: string; readyTimeoutMs?: number;
}) {
  const style = profileStyle({ name, color, avatar });
  if (managedT3 !== undefined && typeof managedT3 !== "boolean") throw new Error("Invalid managedT3 flag");

  const existing = readProfiles(home, primaryPort);
  const avoidPorts = reservedProfilePorts(existing, primaryPort, reservedPorts);
  try {
    const parsedPrimaryPort = Number(new URL(primaryT3Url).port);
    if (Number.isInteger(parsedPrimaryPort) && parsedPrimaryPort > 0) avoidPorts.add(parsedPrimaryPort);
  } catch { /* ignore */ }

  if (managedT3) {
    // Only offer the automatic path when a `t3` binary already exists; never install from here.
    const resolvedT3Bin = t3Bin ?? findT3Binary();
    if (!resolvedT3Bin) throw new Error("Managed local T3 Code is not available (t3 binary not found)");

    // Atomically claim the profile directory before provisioning so concurrent adds can never
    // pick the same slug or delete another call's directory on rollback.
    await mkdir(path.join(home, "profiles"), { recursive: true, mode: 0o700 });
    let id: string;
    let reservedDirKey: string | undefined;
    let ownsProfileDir = false;

    const reserveManagedDir = async (candidateId: string): Promise<boolean> => {
      const dir = profileHome(home, candidateId);
      const key = canonical(dir);
      if (readProfiles(home, primaryPort).some(p => p.id === candidateId) || pendingProfileDirs.has(key)) {
        return false;
      }
      pendingProfileDirs.add(key);
      try {
        await mkdir(dir, { mode: 0o700 });
        reservedDirKey = key;
        ownsProfileDir = true;
        return true;
      } catch (error) {
        pendingProfileDirs.delete(key);
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
    };

    if (requestedId !== undefined) {
      id = normalizeProfileId(requestedId);
      if (!(await reserveManagedDir(id))) {
        throw new Error(`Profile ${id} already exists`);
      }
    } else {
      const base = style.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
      const prefix = /^[a-z]/.test(base) && base !== primary.id ? base : "profile";
      let chosen: string | undefined;
      for (let n = 1; n <= 10_000; n++) {
        const candidate = n === 1 ? prefix : `${prefix}-${n}`;
        if (await reserveManagedDir(candidate)) {
          chosen = candidate;
          break;
        }
      }
      if (!chosen) throw new Error("Could not allocate a profile ID");
      id = chosen;
    }

    let listener: Server | undefined;
    let reservedT3Port: number | undefined;
    let provisioned: Awaited<ReturnType<typeof provisionManagedT3>> | undefined;
    let committed = false;
    try {
      const currentAvoidPorts = reservedProfilePorts(readProfiles(home, primaryPort), primaryPort, reservedPorts);
      for (const p of avoidPorts) currentAvoidPorts.add(p);
      listener = await bindProfilePort(primaryPort, currentAvoidPorts);
      const port = (listener.address() as AddressInfo).port;
      currentAvoidPorts.add(port);

      let t3Port: number;
      while (true) {
        const probeAvoid = new Set([...currentAvoidPorts, ...pendingManagedT3Ports]);
        const candidate = await pickManagedT3Port(probeAvoid);
        if (!pendingManagedT3Ports.has(candidate)) {
          pendingManagedT3Ports.add(candidate);
          reservedT3Port = candidate;
          t3Port = candidate;
          break;
        }
      }

      provisioned = await provisionManagedT3({
        t3Bin: resolvedT3Bin,
        profileDir: profileHome(home, id),
        port: t3Port,
        avoidPorts: currentAvoidPorts,
        label: `Threebot ${id}`,
        readyTimeoutMs,
      });
      const profile = await addProfileInternal({
        home, primaryPort, primaryT3Url, primaryT3SecretsDir, primaryToken, reservedPorts,
        id, ...style, port,
        t3Url: provisioned.t3Url,
        token: provisioned.token,
        t3SecretsDir: provisioned.secretsDir,
        managedT3: true,
        managedT3Port: provisioned.port,
        expectedEnvironmentId: provisioned.environmentId,
      }, { dirReserved: true, dirCreated: true });
      committed = true;
      releaseHeldListener(profile.id);
      heldListeners.set(profile.id, listener);
      listener = undefined;
      await provisioned.stop();
      return profile;
    } catch (error) {
      listener?.close();
      if (provisioned) await provisioned.stop().catch(() => {});
      // Only roll back the profile folder if this call created it, has not committed the profile,
      // and profiles.json under the store lock still has no committed profile with this ID.
      if (ownsProfileDir && !committed) {
        const dir = profileHome(home, id);
        await updateProfiles(home, primaryPort, async (latest) => {
          if (!latest.some(p => p.id === id)) {
            await rm(dir, { recursive: true, force: true }).catch(() => {});
          }
        }).catch(() => {});
      }
      throw error;
    } finally {
      if (reservedT3Port !== undefined) pendingManagedT3Ports.delete(reservedT3Port);
      if (reservedDirKey) pendingProfileDirs.delete(reservedDirKey);
    }
  }

  let id: string;
  if (requestedId !== undefined) {
    id = normalizeProfileId(requestedId);
    if (existing.some(p => p.id === id) || existsSync(profileHome(home, id)) || pendingProfileDirs.has(canonical(profileHome(home, id)))) {
      throw new Error(`Profile ${id} already exists`);
    }
  } else {
    const base = style.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
    const prefix = /^[a-z]/.test(base) && base !== primary.id ? base : "profile";
    id = prefix;
    for (let n = 2; existing.some(p => p.id === id) || existsSync(profileHome(home, id)) || pendingProfileDirs.has(canonical(profileHome(home, id))); n++) {
      id = `${prefix}-${n}`;
    }
  }

  if (typeof token !== "string" || typeof t3Url !== "string") throw new Error("Enter a T3 Code URL and access token");
  if (t3SecretsDir != null && typeof t3SecretsDir !== "string") throw new Error("T3 secrets directory must be an absolute path");
  const url = new URL(normalizeT3Url(t3Url.trim()));
  if (url.hostname !== "127.0.0.1") throw new Error("Enter a local T3 Code URL using 127.0.0.1");
  const connection = { t3Url: url.origin, token: token.trim(), ...(t3SecretsDir?.trim() ? { t3SecretsDir: t3SecretsDir.trim() } : {}) };
  try {
    const parsedPort = Number(url.port);
    if (Number.isInteger(parsedPort) && parsedPort > 0) avoidPorts.add(parsedPort);
  } catch { /* ignore */ }
  const reservedDirKey = canonical(profileHome(home, id));
  if (pendingProfileDirs.has(reservedDirKey)) throw new Error(`Profile ${id} already exists`);
  pendingProfileDirs.add(reservedDirKey);
  const listener = await bindProfilePort(primaryPort, avoidPorts);
  const port = (listener.address() as AddressInfo).port;
  try {
    const profile = await addProfileInternal(
      { home, primaryPort, primaryT3Url, primaryT3SecretsDir, primaryToken, reservedPorts, id, ...style, port, ...connection },
      { dirReserved: true, dirCreated: false },
    );
    releaseHeldListener(profile.id);
    heldListeners.set(profile.id, listener);
    return profile;
  } catch (error) {
    listener.close();
    throw error;
  } finally {
    pendingProfileDirs.delete(reservedDirKey);
  }
}


export function isLocalProfileRequest(req: IncomingMessage, id: string, port: number, { allowLoopbackHost = false }: { allowLoopbackHost?: boolean } = {}) {
  const host = req.headers.host;
  const address = req.socket.remoteAddress;
  const loopbackHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address ?? "")
    && !["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "cf-ray", "tailscale-user-login"].some(key => key in req.headers)
    && (id === primary.id
      ? loopbackHosts.includes(host ?? "")
      : host === `${profileHost(id)}:${port}` || (allowLoopbackHost && loopbackHosts.includes(host ?? "")));
}

export function profileDirectory(
  profiles: Profile[],
  rootPort: number,
  current: string,
  home?: string,
  options: { includeConnectionDetails?: boolean; managedT3Available?: boolean } = {},
) {
  const { includeConnectionDetails = false, managedT3Available } = options;
  const entries: UserProfile[] = [{ ...(home ? personalProfile(home) : primary), port: rootPort }, ...profiles].map((p) => {
    const full = p as Partial<Profile>;
    return {
      id: p.id,
      name: p.name,
      url: profileUrl(p),
      port: p.port,
      ...(full.color && full.color !== "slate" ? { color: full.color } : {}),
      ...(full.avatar && full.avatar !== "initials" ? { avatar: full.avatar } : {}),
      ...(full.archived ? { archived: true } : {}),
      ...(full.managedT3 ? { managedT3: true, ...(full.managedT3Port ? { managedT3Port: full.managedT3Port } : {}) } : {}),
      ...(includeConnectionDetails && p.id !== primary.id && !full.managedT3
        ? { t3Url: full.t3Url, ...(full.t3SecretsDir ? { t3SecretsDir: full.t3SecretsDir } : {}) }
        : {}),
    };
  });
  return {
    current,
    entries,
    ...(managedT3Available !== undefined ? { managedT3Available } : {}),
  };
}

function profileConfigChanged(a: Profile, b: Profile): boolean {
  return a.port !== b.port
    || a.t3Url !== b.t3Url
    || a.environmentId !== b.environmentId
    || a.t3SecretsDir !== b.t3SecretsDir
    || Boolean(a.managedT3) !== Boolean(b.managedT3)
    || a.managedT3Port !== b.managedT3Port;
}

/** Run each extra gateway in its own process, with only its own data and T3 credentials. */
export function startProfileGateways({ home, profiles, primaryPort, primaryT3Url, primaryT3SecretsDir = defaultT3SecretsDir(), staticDir }: {
  home: string; profiles: Profile[]; primaryPort: number; primaryT3Url: string; primaryT3SecretsDir?: string; staticDir: string;
}) {
  type Entry = {
    profile: Profile;
    child?: ChildProcess;
    timer?: ReturnType<typeof setTimeout>;
    healthyTimer?: ReturnType<typeof setTimeout>;
    restart?: boolean;
    /** A start is under way: a second one would spawn a child nobody tracks. */
    starting?: boolean;
    /** The T3 token this gateway started with: it reads its token file only once. */
    token?: string;
    failures: number;
    lastError: string | null;
    nextRetryAt: number | null;
    t3?: ReturnType<typeof createManagedT3Supervisor>;
  };
  const running = new Map<string, Entry>();
  const stopping = new Map<string, Promise<void>>();
  const restarting = new WeakSet<ChildProcess>();
  let stopped = false;
  const gateway = fileURLToPath(new URL("./gateway.mjs", import.meta.url));
  const inherited = profileChildEnv();
  const wanted = (entry: Entry) => !stopped && running.get(entry.profile.id) === entry;
  const currentToken = (id: string) => { try { return readFileSync(profileTokenFile(home, id), "utf8").trim(); } catch { return undefined; } };

  function clearEntryTimers(entry: Entry) {
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = undefined; }
    if (entry.healthyTimer) { clearTimeout(entry.healthyTimer); entry.healthyTimer = undefined; }
    entry.nextRetryAt = null;
  }

  function schedule(entry: Entry) {
    if (!wanted(entry)) return;
    const idx = Math.min(Math.max(entry.failures - 1, 0), BACKOFF_MS.length - 1);
    const delayMs = BACKOFF_MS[idx];
    entry.nextRetryAt = Date.now() + delayMs;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      entry.nextRetryAt = null;
      void start(entry);
    }, delayMs);
    entry.timer.unref();
  }

  async function start(entry: Entry) {
    if (entry.starting) return;
    entry.starting = true;
    try { await startOnce(entry); } finally { entry.starting = false; }
  }
  async function startOnce(entry: Entry) {
    const { profile } = entry;
    try {
      const pendingStop = stopping.get(profile.id);
      if (pendingStop) await pendingStop;
      if (!wanted(entry)) return;
      // The default server can be offline while this profile starts.
      const personal = await environmentId(primaryT3Url).catch(() => null);
      if (!wanted(entry)) return;
      if (profile.t3Url === primaryT3Url || personal === profile.environmentId) throw new Error("The profile and default gateway point to the same T3 environment");
      const activeProfiles = [...running.values()].map(e => e.profile);
      assertNoSecretsOverlap(home, effectiveSecretsDir(home, profile), primaryT3SecretsDir, activeProfiles, profile.id);
      const dir = profileHome(home, profile.id);
      const t3 = {
        T3_URL: profile.t3Url, T3_TOKEN_FILE: path.join(dir, "t3-token"),
        THREEBOT_PROFILE_ENVIRONMENT: profile.environmentId, T3_SECRETS_DIR: effectiveSecretsDir(home, profile),
        ...(profile.managedT3 ? { T3_STATE_DIR: path.join(dir, "t3-data", "userdata") } : {}),
      };
      entry.token = currentToken(profile.id);
      // A new profile's port is still held here: the gateway asks for the listener and takes it over.
      let held = heldListeners.get(profile.id);
      if (held && (held.address() as AddressInfo | null)?.port !== profile.port) { releaseHeldListener(profile.id); held = undefined; }
      const child = spawn(process.execPath, [gateway], { stdio: ["ignore", "inherit", "inherit", "ipc"], windowsHide: true, env: {
        ...inherited, ...(held ? { THREEBOT_LISTENER: "parent" } : {}), THREEBOT_HOME: dir, THREEBOT_PROFILE_ROOT: home, THREEBOT_PROFILE_ID: profile.id,
        THREEBOT_PROFILE_ROOT_PORT: String(primaryPort), HOST: "127.0.0.1", PORT: String(profile.port),
        ...t3, STATIC_DIR: staticDir,
        APP_URL: profileUrl(profile), BOT_MCP_URL: `http://127.0.0.1:${profile.port}/mcp/bot`,
      } });
      entry.child = child;
      if (held) {
        const listener = held;
        heldListeners.delete(profile.id);
        const release = () => { if (listener.listening) listener.close(); };
        child.on("message", (message: { type?: unknown } | null) => {
          // Close this copy only once the gateway has the handle: closing it while in flight can lose it.
          if (message?.type === "threebot:listener!") return release();
          if (message?.type !== "threebot:listener?" || !listener.listening) return;
          child.send({ type: "threebot:listener" }, listener, error => {
            if (!error) return;
            release();
            child.kill();
          });
        });
        // The gateway never took it (it failed first, or never started): free the port for the next start.
        child.once("exit", release);
        child.once("error", release);
      }
      entry.healthyTimer = setTimeout(() => {
        entry.healthyTimer = undefined;
        if (entry.child === child && wanted(entry)) {
          entry.failures = 0;
          entry.lastError = null;
        }
      }, HEALTHY_RESET_MS);
      entry.healthyTimer.unref();

      const onExit = (code?: number | null, signal?: NodeJS.Signals | null) => {
        if (entry.child !== child) return;
        entry.child = undefined;
        if (entry.healthyTimer) { clearTimeout(entry.healthyTimer); entry.healthyTimer = undefined; }
        if (!wanted(entry)) return;
        if (entry.restart) {
          entry.restart = false;
          entry.failures = 0;
          entry.lastError = null;
          entry.nextRetryAt = null;
          void start(entry);
        } else {
          entry.failures += 1;
          entry.lastError = signal
            ? `Profile gateway exited with signal ${signal}`
            : `Profile gateway exited with code ${code ?? 1}`;
          schedule(entry);
        }
      };
      child.once("exit", (code, signal) => onExit(code, signal));
      child.once("error", error => {
        console.error(`Threebot profile ${profile.id}:`, error.message);
        if (!child.pid) {
          onExit(1, null);
          entry.lastError = error.message;
        }
      });
    } catch (error) {
      if (!wanted(entry)) return;
      entry.failures += 1;
      entry.lastError = error instanceof Error ? error.message : String(error);
      console.error(`Threebot profile ${profile.id}:`, entry.lastError);
      schedule(entry);
    }
  }

  function stopEntry(id: string, entry: Entry) {
    running.delete(id);
    releaseHeldListener(id);
    clearEntryTimers(entry);
    const prevStopping = stopping.get(id);
    const t3Stop = entry.t3?.stop().catch(() => {});
    const child = entry.child;
    if (child && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const done = new Promise<void>(resolve => {
        const fallback = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }, 2000);
        fallback.unref();
        child.once("exit", () => {
          clearTimeout(fallback);
          resolve();
        });
      }).then(() => Promise.all([prevStopping, t3Stop]).then(() => undefined)).finally(() => {
        if (stopping.get(id) === done) stopping.delete(id);
      });
      stopping.set(id, done);
      if (child.connected) child.disconnect();
      else if (!restarting.has(child)) child.kill();
    } else if (t3Stop || prevStopping) {
      const done = Promise.all([prevStopping, t3Stop]).then(() => undefined).finally(() => {
        if (stopping.get(id) === done) stopping.delete(id);
      });
      stopping.set(id, done);
    }
  }

  function sync(nextProfiles: Profile[]) {
    const active = nextProfiles.filter(p => !p.archived);
    const byId = new Map(active.map(p => [p.id, p]));
    for (const [id, entry] of running) {
      const next = byId.get(id);
      if (!next || profileConfigChanged(entry.profile, next)) stopEntry(id, entry);
      // A token renewed from the CLI reaches a running gateway only through this sync (SIGHUP).
      else if (entry.child && entry.token !== currentToken(id)) reload(id);
    }
    for (const profile of active) {
      if (running.has(profile.id)) continue;
      let t3Supervisor: ReturnType<typeof createManagedT3Supervisor> | undefined;
      let lastError: string | null = null;
      if (profile.managedT3 && profile.managedT3Port) {
        const t3Bin = findT3Binary();
        if (t3Bin) {
          t3Supervisor = createManagedT3Supervisor({
            t3Bin,
            profileId: profile.id,
            profileDir: profileHome(home, profile.id),
            port: profile.managedT3Port,
            secretsDir: effectiveSecretsDir(home, profile),
            waitForPriorStop: stopping.get(profile.id),
          });
          t3Supervisor.start();
        } else {
          lastError = "Managed local T3 Code binary (t3) not found on PATH";
        }
      }
      const entry: Entry = { profile, failures: 0, lastError, nextRetryAt: null, t3: t3Supervisor };
      running.set(profile.id, entry);
      if (!lastError) void start(entry);
    }
  }
  sync(profiles);
  function stopChildForRestart(child: ChildProcess) {
    // Idempotent per child: a second reload while graceful disconnect is already in flight must not immediately kill().
    if (child.exitCode !== null || child.signalCode !== null || restarting.has(child)) return;
    restarting.add(child);
    const fallback = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }, 2000);
    fallback.unref();
    child.once("exit", () => clearTimeout(fallback));
    if (child.connected) child.disconnect();
    else child.kill();
  }
  function reload(id: string) {
    const entry = running.get(id);
    if (!entry) return;
    if (entry.child) {
      entry.restart = true;
      stopChildForRestart(entry.child);
    } else if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.nextRetryAt = null;
      void start(entry);
    }
  }
  function restart(id: string) {
    const entry = running.get(id);
    if (!entry) return;
    clearEntryTimers(entry);
    entry.failures = 0;
    entry.lastError = null;
    if (!entry.t3 && entry.profile.managedT3 && entry.profile.managedT3Port) {
      const t3Bin = findT3Binary();
      if (!t3Bin) {
        entry.lastError = "Managed local T3 Code binary (t3) not found on PATH";
        return;
      }
      entry.t3 = createManagedT3Supervisor({
        t3Bin,
        profileId: entry.profile.id,
        profileDir: profileHome(home, entry.profile.id),
        port: entry.profile.managedT3Port,
        secretsDir: effectiveSecretsDir(home, entry.profile),
        waitForPriorStop: stopping.get(entry.profile.id),
      });
      entry.t3.start();
    } else {
      entry.t3?.restart();
    }
    if (entry.child) {
      entry.restart = true;
      stopChildForRestart(entry.child);
    } else {
      void start(entry);
    }
  }
  function status(): Record<string, ProfileGatewayDiagnostic> {
    const now = Date.now();
    const out: Record<string, ProfileGatewayDiagnostic> = {};
    for (const [id, entry] of running) {
      out[id] = {
        gatewayError: entry.lastError,
        retryInMs: entry.nextRetryAt !== null ? Math.max(0, entry.nextRetryAt - now) : null,
        ...(entry.t3
          ? { managedT3: entry.t3.status() }
          : entry.profile.managedT3
            ? { managedT3: { running: false, lastError: entry.lastError } }
            : {}),
      };
    }
    return out;
  }
  async function stopAndWait(id: string): Promise<void> {
    const entry = running.get(id);
    if (entry) stopEntry(id, entry);
    const pending = stopping.get(id);
    if (pending) await pending;
  }
  // Parent exit must not orphan supervised or in-flight provisioning `t3 serve` children.
  const onParentExit = () => {
    for (const entry of [...running.values()]) entry.t3?.terminate("SIGKILL");
    terminateProvisioningChildren("SIGKILL");
  };
  process.once("exit", onParentExit);
  function stopAll(): void {
    stopped = true;
    // Terminate managed `t3 serve` children (both supervised and in-flight provisioning)
    // synchronously while `onParentExit` is still registered, then run the usual cleanup.
    for (const entry of [...running.values()]) entry.t3?.terminate("SIGKILL");
    terminateProvisioningChildren("SIGKILL");
    sync([]);
    process.off("exit", onParentExit);
  }
  return { sync, reload, restart, status, stopAndWait, stop: stopAll };
}
