// My Browser bridge (Labs): the gateway side of the browser extension.
// It owns the device registry, pairing, the extension's WebSockets and the leases over its tab groups, and
// `run(bot, command)` is the only door through which a Bot reaches a browser: every check lives behind it.
// They share this one file because revoking a device has to cut its socket, leases and registration at once.

import { isIP } from "node:net";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import type { WebSocket } from "ws";
import {
  BROWSER_PROTOCOL, CLOSE, HELLO_TIMEOUT_MS, MAX_DEVICE_LEASES, MAX_FRAME_BYTES, MAX_HELLO_FRAME_BYTES, MAX_LEASE_TABS, MAX_ORIGIN_CHARS, MAX_UNAUTHENTICATED_FRAME_BYTES, RETRYABLE,
  SOCKET_SILENCE_MS, canonicalHost, checkUrl,
  type BrowserAction, type BrowserCommand, type BrowserErrorCode, type BrowserResult, type BrowserStatus, type ClientFrame, type LeaseControl,
  type LeaseEndReason, type LeaseSnapshot, type LeaseTab, type ServerFrame, type UrlPolicy, type WireCommand,
} from "../shared/browser-protocol.mts";
import type { AuditInput } from "./db.mts";
import { withFileLock } from "./file-lock.mts";
import { writeTextAtomic } from "./memory.mts";
import { trustedHosts } from "./request-host.mts";
import { safeEqual } from "./safe-equal.mts";
import { localInterfaceIps } from "./tailnet-peer.mts";
import { messageBytes, sendWithin } from "./ws-limits.mts";

export type BrowserBotRef = { slug: string; instance: string; name: string };
export type PublicBrowserDevice = { id: string; label: string; createdAt: string; lastSeenAt: string | null; online: boolean; allowedBots: AllowedBot[] };
export type SelfPolicy = Pick<UrlPolicy, "selfHosts" | "localNames" | "localPorts">;

export type BridgeTiming = {
  helloMs: number; silenceMs: number; sweepMs: number; commandMs: number; openMs: number; graceMs: number;
  leaseIdleMs: number; pairingMs: number; lastSeenMs: number; rejectWindowMs: number;
};
const TIMING: BridgeTiming = {
  helloMs: HELLO_TIMEOUT_MS, silenceMs: SOCKET_SILENCE_MS, sweepMs: 5_000, commandMs: 30_000, openMs: 45_000, graceMs: 5_000,
  leaseIdleMs: 30 * 60_000, pairingMs: 10 * 60_000, lastSeenMs: 60_000, rejectWindowMs: 60_000,
};

export const MAX_UNAUTHENTICATED_SOCKETS = 16;
const MAX_DEVICES = 20;
const MAX_ENDED_REMEMBERED = 100;
const MAX_PAIRING_FAILURES = 5;
const MAX_BLOCKED_HOSTS = 500;
/** 32 symbols without 0/O or 1/I: ten of them are 50 bits. */
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

type AllowedBot = { slug: string; instance: string };
type StoredDevice = {
  id: string; label: string; extensionOrigin: string; tokenHash: string; createdAt: string; lastSeenAt: string | null;
  allowedBots: AllowedBot[];
};
type Registry = { version: 1; devices: StoredDevice[]; blockedHosts: string[] };

type Lease = {
  leaseId: string; deviceId: string; bot: BrowserBotRef; tabGroupId: number; control: LeaseControl; epoch: number;
  tabs: LeaseTab[]; lastActivityAt: number; busy: boolean;
  /** Tabs the Bot has looked at since control last changed; `act` needs its tab here. */
  snapped: Set<number>;
  /** The first epoch the browser reported, to notice a change of hands while the group opened. */
  firstEpoch: number | null;
};

type ResultFrame = Extract<ClientFrame, { type: "result" }>;
type Outcome = { type: "result"; frame: ResultFrame } | { type: "offline" | "timeout" | "ended" };
type Pending = { leaseId: string; opening: boolean; mutates: boolean; tabId: number | null; settle: (outcome: Outcome) => void };

type Connection = {
  ws: WebSocket; origin: string; host: string; deviceId: string | null; dead: boolean; lastHeardAt: number;
  queue: Promise<void>; helloTimer: NodeJS.Timeout | null; pending: Map<string, Pending>;
};

const END_REASONS: ReadonlySet<string> = new Set<LeaseEndReason>(["stopped", "group_closed", "tabs_gone", "debugger_cancelled",
  "browser_lost", "bot_closed", "bot_not_allowed", "device_revoked", "expired", "labs_off", "open_failed", "unknown_lease", "epoch_regression"]);
const ERROR_CODES: ReadonlySet<string> = new Set<BrowserErrorCode>(["labs_off", "bot_not_allowed", "no_device", "device_offline",
  "multiple_devices", "no_lease", "lease_ended", "lease_busy", "too_many_leases", "human_in_control", "stale_epoch",
  "snapshot_required", "ambiguous_outcome", "timeout", "url_blocked", "tab_not_in_lease", "stale_ref", "sensitive_field",
  "refused_by_user", "invalid_arguments", "browser_error"]);
/** Failed while running; every other code is a rule that stopped the command (`denied` in the audit log). */
const EXECUTION_ERRORS: ReadonlySet<BrowserErrorCode> = new Set<BrowserErrorCode>(["device_offline", "timeout", "ambiguous_outcome", "stale_ref", "browser_error"]);

const MESSAGES: Record<BrowserErrorCode, string> = {
  labs_off: "My Browser is turned off in Settings → Labs.",
  bot_not_allowed: "This Bot isn't allowed to use that browser.",
  no_device: "No browser is paired.",
  device_offline: "The browser isn't connected.",
  multiple_devices: "Several browsers allow this Bot; say which one.",
  no_lease: "There's no such browser tab group.",
  lease_ended: "That browser tab group has ended. Open a new one.",
  lease_busy: "Another command is running on this tab group.",
  too_many_leases: "That browser already has as many tab groups as allowed.",
  human_in_control: "The user has taken control of the browser.",
  stale_epoch: "Control of the browser changed while the command ran.",
  snapshot_required: "Take a snapshot before acting.",
  ambiguous_outcome: "The browser didn't confirm the action. Take a snapshot to see whether it happened; don't just repeat it.",
  timeout: "The browser didn't answer in time.",
  url_blocked: "That address is not allowed.",
  tab_not_in_lease: "That tab doesn't belong to this tab group.",
  stale_ref: "That element is gone. Take a new snapshot.",
  sensitive_field: "That field is protected.",
  refused_by_user: "The user refused.",
  invalid_arguments: "The command's arguments are invalid.",
  browser_error: "The browser reported an error.",
};

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const failure = (status: number, message: string) => Object.assign(new Error(message), { status });
const cleanLabel = (value: unknown) => String(value ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 60) || "Browser";

function isStoredDevice(value: unknown): value is StoredDevice {
  return isRecord(value) && ["id", "label", "extensionOrigin", "tokenHash", "createdAt"].every((key) => typeof value[key] === "string")
    && (value.lastSeenAt === null || typeof value.lastSeenAt === "string")
    && Array.isArray(value.allowedBots) && value.allowedBots.every((bot) => isRecord(bot) && typeof bot.slug === "string" && typeof bot.instance === "string");
}

function parseSnapshot(value: unknown): LeaseSnapshot | null {
  if (!isRecord(value) || !isText(value.leaseId, 64) || !isCount(value.epoch) || (value.control !== "bot" && value.control !== "human")
    || !Number.isSafeInteger(value.tabGroupId) || !Array.isArray(value.tabs) || value.tabs.length > MAX_LEASE_TABS) return null;
  const tabs: LeaseTab[] = [];
  for (const tab of value.tabs) {
    if (!isRecord(tab) || !isCount(tab.tabId) || typeof tab.origin !== "string" || tab.origin.length > MAX_ORIGIN_CHARS) return null;
    tabs.push({ tabId: tab.tabId, origin: tab.origin });
  }
  return { leaseId: value.leaseId, epoch: value.epoch, control: value.control, tabGroupId: value.tabGroupId as number, tabs };
}

/** A frame from the extension, rebuilt field by field; null when it isn't one of the protocol's. */
function parseFrame(raw: Record<string, unknown>): ClientFrame | null {
  const v = BROWSER_PROTOCOL;
  switch (raw.type) {
    case "ping": return { v, type: "ping" };
    case "pair": return isText(raw.code, 64) && typeof raw.label === "string" ? { v, type: "pair", code: raw.code, label: raw.label } : null;
    case "hello": {
      if (!isText(raw.deviceId, 64) || !isText(raw.token, 128) || !isText(raw.extensionVersion, 64) || !Array.isArray(raw.leases) || raw.leases.length > MAX_DEVICE_LEASES) return null;
      const leases = raw.leases.map(parseSnapshot);
      return leases.every((lease): lease is LeaseSnapshot => lease !== null) ? { v, type: "hello", deviceId: raw.deviceId, token: raw.token, extensionVersion: raw.extensionVersion, leases } : null;
    }
    case "lease.update": {
      const lease = parseSnapshot(raw.lease);
      return lease ? { v, type: "lease.update", lease } : null;
    }
    case "lease.ended": return isText(raw.leaseId, 64) && END_REASONS.has(raw.reason as string) ? { v, type: "lease.ended", leaseId: raw.leaseId, reason: raw.reason as LeaseEndReason } : null;
    case "result": {
      if (!isText(raw.id, 64)) return null;
      if (raw.ok === true) {
        const lease = parseSnapshot(raw.lease);
        return lease ? { v, type: "result", id: raw.id, ok: true, lease, data: raw.data } : null;
      }
      if (raw.ok !== false || !isRecord(raw.error)) return null;
      const code = (ERROR_CODES.has(raw.error.code as string) ? raw.error.code : "browser_error") as BrowserErrorCode;
      return { v, type: "result", id: raw.id, ok: false, error: { code, message: String(raw.error.message ?? "").slice(0, 500) } };
    }
    default: return null;
  }
}

function parseAction(raw: unknown): BrowserAction | null {
  if (!isRecord(raw)) return null;
  const ref = isText(raw.ref, 200) ? raw.ref : undefined;
  if (raw.ref !== undefined && !ref) return null;
  switch (raw.type) {
    case "click":
    case "hover": return ref ? { type: raw.type, ref } : null;
    case "type": return ref && typeof raw.text === "string" && raw.text.length <= 100_000 && (raw.clear === undefined || typeof raw.clear === "boolean")
      ? { type: "type", ref, text: raw.text, ...(raw.clear === undefined ? {} : { clear: raw.clear }) } : null;
    case "press": return isText(raw.key, 100) ? { type: "press", ...(ref ? { ref } : {}), key: raw.key } : null;
    case "select": return ref && Array.isArray(raw.values) && raw.values.length <= 100 && raw.values.every((value) => typeof value === "string" && value.length <= 2000)
      ? { type: "select", ref, values: [...raw.values as string[]] } : null;
    case "scroll": {
      if ([raw.deltaX, raw.deltaY].some((delta) => delta !== undefined && !Number.isFinite(delta))) return null;
      return { type: "scroll", ...(ref ? { ref } : {}), ...(raw.deltaX === undefined ? {} : { deltaX: raw.deltaX as number }), ...(raw.deltaY === undefined ? {} : { deltaY: raw.deltaY as number }) };
    }
    case "navigate": return isText(raw.url, 8192) ? { type: "navigate", url: raw.url } : null;
    default: return null;
  }
}

/** A Bot's command, rebuilt field by field so nothing outside the protocol ever reaches the wire. */
function parseCommand(raw: unknown): BrowserCommand | null {
  if (!isRecord(raw)) return null;
  const lease = isText(raw.lease, 64) ? raw.lease : undefined;
  if (raw.lease !== undefined && !lease) return null;
  if (raw.tab !== undefined && !isCount(raw.tab)) return null;
  const tab = raw.tab === undefined ? {} : { tab: raw.tab as number };
  if (raw.op === "open") {
    if (!isText(raw.url, 8192) || (raw.device !== undefined && !isText(raw.device, 64))) return null;
    return { op: "open", url: raw.url, ...(lease ? { lease } : {}), ...(raw.device ? { device: raw.device as string } : {}) };
  }
  if (!lease) return null;
  if (raw.op === "snapshot" || raw.op === "screenshot" || raw.op === "close") return { op: raw.op, lease, ...tab };
  if (raw.op !== "act") return null;
  const action = parseAction(raw.action);
  return action ? { op: "act", lease, ...tab, action } : null;
}

/** Whether a Bot gets the browser tools. `null` when settings can't be read: that isn't "off", so T3 Code keeps what it has. */
export async function browserToolsAllowed(getSettings: () => Promise<{ beta: { myBrowser?: boolean } }>, botAllowed: () => boolean | null): Promise<boolean | null> {
  const on = await getSettings().then((settings) => !!settings.beta.myBrowser, () => null);
  return on ? botAllowed() : on;
}

export function createBrowserBridge(deps: {
  file: string;
  labOn: () => Promise<boolean>;
  self: () => SelfPolicy | Promise<SelfPolicy>;
  recordAudit: (entry: AuditInput) => void;
  /** Something `overview` shows has changed. */
  onChange?: () => void;
  now?: () => number;
  timing?: Partial<BridgeTiming>;
}) {
  const { file, recordAudit, onChange = () => {} } = deps;
  const now = deps.now ?? Date.now;
  const timing = { ...TIMING, ...deps.timing };
  const labOn = () => deps.labOn().catch(() => false);
  const iso = () => new Date(now()).toISOString();

  const connections = new Set<Connection>();
  const online = new Map<string, Connection>();
  const leases = new Map<string, Lease>();
  const ended = new Map<string, { bot: BrowserBotRef; reason: LeaseEndReason }>();
  /** Revoked in this process, even if the file couldn't be written. */
  const revoked = new Set<string>();
  const seenWritten = new Map<string, number>();
  const rejected = new Map<string, { since: number; count: number }>();
  let pairing: { code: string; expiresAt: number; failures: number } | null = null;
  let closed = false;

  // ---------- registry ----------

  /** The registry on disk, read on every use; null when it isn't ours to read or overwrite. */
  function load(): Registry | null {
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? { version: 1, devices: [], blockedHosts: [] } : null;
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.devices) || !raw.devices.every(isStoredDevice)
        || !Array.isArray(raw.blockedHosts) || !raw.blockedHosts.every((host) => typeof host === "string")) return null;
      return raw as unknown as Registry;
    } catch { return null; }
  }

  function requireRegistry(): Registry {
    const registry = load();
    if (!registry) throw failure(503, "My Browser is unavailable: browser-devices.json can't be read. The file was left untouched.");
    return registry;
  }

  /** One change at a time, on a fresh read. `change` returns false to leave the file as it is. */
  function mutate(change: (registry: Registry) => boolean): Promise<boolean> {
    return withFileLock(file, async () => {
      const registry = requireRegistry();
      if (!change(registry)) return false;
      await writeTextAtomic(file, JSON.stringify(registry, null, 2) + "\n", 0o600);
      return true;
    });
  }

  function touch(deviceId: string) {
    const at = now();
    if (at - (seenWritten.get(deviceId) ?? -Infinity) < timing.lastSeenMs) return;
    seenWritten.set(deviceId, at);
    void mutate((registry) => {
      const device = registry.devices.find((entry) => entry.id === deviceId);
      if (!device || revoked.has(deviceId)) return false;
      device.lastSeenAt = new Date(at).toISOString();
      return true;
    }).catch((error) => console.error("my browser: saving lastSeenAt failed", (error as Error).message));
  }

  const allows = (device: StoredDevice, bot: AllowedBot) =>
    !revoked.has(device.id) && device.allowedBots.some((entry) => entry.slug === bot.slug && entry.instance === bot.instance);

  // ---------- audit ----------

  function reject(reason: string) {
    const entry = rejected.get(reason);
    if (entry) entry.count++;
    else rejected.set(reason, { since: now(), count: 1 });
  }

  function flushRejected(all = false) {
    for (const [reason, entry] of rejected) {
      if (!all && now() - entry.since < timing.rejectWindowMs) continue;
      rejected.delete(reason);
      recordAudit({ action: "browser.rejected", status: "denied", details: { reason, count: entry.count } });
    }
  }

  // ---------- sockets ----------

  function send(connection: Connection, frame: ServerFrame) {
    if (!connection.dead) sendWithin(connection.ws, JSON.stringify(frame), MAX_FRAME_BYTES);
  }

  /** Stops listening to the socket at once; what it was running counts as unanswered. */
  function detach(connection: Connection) {
    if (connection.dead) return;
    connection.dead = true;
    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    if (connection.deviceId && online.get(connection.deviceId) === connection) {
      online.delete(connection.deviceId);
      // A person holding control keeps the lease fresh for as long as they are connected.
      for (const lease of leases.values()) if (lease.deviceId === connection.deviceId && lease.control === "human") lease.lastActivityAt = now();
      onChange();
    }
    for (const pending of [...connection.pending.values()]) {
      const lease = leases.get(pending.leaseId);
      if (lease && pending.mutates && pending.tabId !== null) lease.snapped.delete(pending.tabId);
      pending.settle({ type: "offline" });
      // The group may or may not exist: end it, so `welcome` leaves it out and the extension closes it.
      if (lease && pending.opening) endLease(lease, "open_failed");
    }
  }

  function drop(connection: Connection, code: number) {
    if (connection.dead) return;
    detach(connection);
    connection.ws.close(code);
    // A peer that never answers the close must not keep holding its slot.
    setTimeout(() => connection.ws.terminate(), 1_000).unref();
  }

  function refuse(connection: Connection, reason: string, code: number) {
    reject(reason);
    drop(connection, code);
  }

  function armHello(connection: Connection) {
    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    connection.helloTimer = setTimeout(() => refuse(connection, "hello_timeout", CLOSE.AUTH_FAILED), timing.helloMs);
  }

  function accept(ws: WebSocket, peer: { origin: string; host: string }) {
    const connection: Connection = {
      ws, origin: peer.origin, host: peer.host, deviceId: null, dead: false, lastHeardAt: now(),
      queue: Promise.resolve(), helloTimer: null, pending: new Map(),
    };
    // Full of strangers who haven't signed in: the oldest one goes, so they can't keep a paired browser out.
    const waiting = [...connections].filter((entry) => !entry.deviceId && !entry.dead);
    if (waiting.length >= MAX_UNAUTHENTICATED_SOCKETS) {
      reject("too_many_waiting");
      detach(waiting[0]!);
      waiting[0]!.ws.terminate();
    }
    connections.add(connection);
    ws.on("error", () => {});
    ws.on("close", () => { detach(connection); connections.delete(connection); });
    if (closed) return drop(connection, CLOSE.SHUTDOWN);
    armHello(connection);
    // One frame at a time, also while a pairing is being saved.
    ws.on("message", (data, binary) => {
      connection.queue = connection.queue.then(() => receive(connection, data as Buffer, binary)).catch((error) => {
        console.error("my browser:", (error as Error).message);
        drop(connection, CLOSE.TRY_LATER);
      });
    });
  }

  async function receive(connection: Connection, data: Buffer, binary: boolean) {
    if (connection.dead) return;
    const bytes = connection.deviceId ? 0 : messageBytes(data);
    if (bytes > MAX_HELLO_FRAME_BYTES) return refuse(connection, "frame_too_large", CLOSE.TOO_LARGE);
    let raw: unknown;
    try { raw = binary ? null : JSON.parse(String(data)); } catch { raw = null; }
    if (bytes > MAX_UNAUTHENTICATED_FRAME_BYTES && !(isRecord(raw) && raw.type === "hello")) return refuse(connection, "frame_too_large", CLOSE.TOO_LARGE);
    const frame = isRecord(raw) && raw.v === BROWSER_PROTOCOL ? parseFrame(raw) : null;
    if (!frame) return refuse(connection, "protocol", CLOSE.PROTOCOL);
    connection.lastHeardAt = now();
    if (!connection.deviceId) {
      if (frame.type === "pair") return pair(connection, frame);
      if (frame.type === "hello") return hello(connection, frame);
      return refuse(connection, "protocol", CLOSE.PROTOCOL);
    }
    const deviceId = connection.deviceId;
    switch (frame.type) {
      case "ping":
        touch(deviceId);
        return send(connection, { v: BROWSER_PROTOCOL, type: "pong" });
      case "lease.update": {
        const lease = leases.get(frame.lease.leaseId);
        if (lease?.deviceId === deviceId) return adopt(lease, frame.lease);
        // Ended or never ours: it is not brought back.
        return send(connection, { v: BROWSER_PROTOCOL, type: "lease.close", leaseId: frame.lease.leaseId, reason: ended.get(frame.lease.leaseId)?.reason ?? "unknown_lease" });
      }
      case "lease.ended": {
        const lease = leases.get(frame.leaseId);
        if (lease?.deviceId === deviceId) endLease(lease, frame.reason, false);
        return;
      }
      case "result": {
        const pending = connection.pending.get(frame.id);
        if (!pending) return; // Late: the command was already answered.
        if (frame.ok) {
          const lease = leases.get(pending.leaseId);
          if (frame.lease.leaseId !== pending.leaseId) return refuse(connection, "protocol", CLOSE.PROTOCOL);
          if (lease) adopt(lease, frame.lease);
        }
        return pending.settle({ type: "result", frame });
      }
      default: return refuse(connection, "protocol", CLOSE.PROTOCOL);
    }
  }

  async function pair(connection: Connection, frame: Extract<ClientFrame, { type: "pair" }>) {
    if (!(await labOn())) return refuse(connection, "labs_off", CLOSE.SHUTDOWN);
    if (connection.dead || connection.ws.readyState !== connection.ws.OPEN) return;
    const code = frame.code.toUpperCase().replace(/[^0-9A-Z]/g, "");
    if (pairing && now() >= pairing.expiresAt) pairing = null;
    if (!pairing || !safeEqual(code, pairing.code)) {
      if (pairing && ++pairing.failures >= MAX_PAIRING_FAILURES) { pairing = null; onChange(); }
      return refuse(connection, "bad_code", CLOSE.AUTH_FAILED);
    }
    pairing = null; // Single use: spent before anything is awaited.
    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    const deviceId = `dev_${randomBytes(8).toString("hex")}`;
    const token = randomBytes(32).toString("base64url");
    const label = cleanLabel(frame.label);
    let aborted = false;
    const saved = await mutate((registry) => {
      if (connection.dead || connection.ws.readyState !== connection.ws.OPEN) { aborted = true; return false; }
      if (registry.devices.length >= MAX_DEVICES) return false;
      registry.devices.push({ id: deviceId, label, extensionOrigin: connection.origin, tokenHash: sha256(token), createdAt: iso(), lastSeenAt: null, allowedBots: [] });
      return true;
    });
    if (aborted) return;
    if (!saved) return refuse(connection, "too_many_devices", CLOSE.TRY_LATER);
    // Socket dropped while persisting: roll back so an unreachable device doesn't occupy a slot.
    if (connection.dead || connection.ws.readyState !== connection.ws.OPEN) {
      await mutate((registry) => {
        const before = registry.devices.length;
        registry.devices = registry.devices.filter((entry) => entry.id !== deviceId);
        return registry.devices.length !== before;
      }).catch(() => {});
      return;
    }
    recordAudit({ action: "browser.paired", details: { device: deviceId, label } });
    onChange();
    send(connection, { v: BROWSER_PROTOCOL, type: "paired", deviceId, token });
    armHello(connection);
  }

  async function hello(connection: Connection, frame: Extract<ClientFrame, { type: "hello" }>) {
    if (!(await labOn())) return refuse(connection, "labs_off", CLOSE.SHUTDOWN);
    if (connection.dead || connection.ws.readyState !== connection.ws.OPEN) return;
    const registry = load();
    if (!registry) return drop(connection, CLOSE.TRY_LATER);
    const device = registry.devices.find((entry) => entry.id === frame.deviceId);
    const tokenOk = safeEqual(sha256(frame.token), device?.tokenHash ?? sha256(""));
    if (!device || !tokenOk || device.extensionOrigin !== connection.origin || revoked.has(device.id)) return refuse(connection, "bad_token", CLOSE.AUTH_FAILED);
    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    const previous = online.get(device.id);
    if (previous) drop(previous, CLOSE.REPLACED);
    connection.deviceId = device.id;
    online.set(device.id, connection);

    const reported = new Map(frame.leases.map((lease) => [lease.leaseId, lease]));
    const kept: Array<[Lease, LeaseSnapshot]> = [];
    for (const lease of [...leases.values()]) {
      if (lease.deviceId !== device.id || expire(lease)) continue;
      const theirs = reported.get(lease.leaseId);
      if (!theirs) endLease(lease, "browser_lost", false);
      else if (theirs.epoch < lease.epoch) endLease(lease, "epoch_regression", false);
      else kept.push([lease, theirs]);
    }
    // Every list is emptied before any is assigned, so a tab moved between groups while offline finds its new one.
    for (const [lease] of kept) lease.tabs = [];
    for (const [lease, theirs] of kept) {
      adopt(lease, theirs);
      lease.snapped.clear();
    }
    send(connection, { v: BROWSER_PROTOCOL, type: "welcome", leases: kept.map(([lease]) => lease.leaseId), blockedHosts: registry.blockedHosts });
    touch(device.id);
    onChange();
  }

  // ---------- leases ----------

  /** The extension's word on a lease: an older epoch is ignored, and a tab stays with the lease that had it first. */
  function adopt(lease: Lease, theirs: LeaseSnapshot) {
    if (theirs.epoch < lease.epoch) return;
    // Handing control back takes a new epoch: without one, a person keeps it.
    const control = theirs.epoch === lease.epoch && lease.control === "human" ? "human" : theirs.control;
    if (theirs.epoch !== lease.epoch || control !== lease.control) lease.snapped.clear();
    lease.firstEpoch ??= theirs.epoch;
    const taken = new Set<number>();
    for (const other of leases.values()) if (other !== lease && other.deviceId === lease.deviceId) for (const tab of other.tabs) taken.add(tab.tabId);
    lease.epoch = theirs.epoch;
    lease.control = control;
    lease.tabGroupId = theirs.tabGroupId;
    lease.tabs = theirs.tabs.filter((tab) => !taken.has(tab.tabId));
    for (const tabId of lease.snapped) if (!lease.tabs.some((tab) => tab.tabId === tabId)) lease.snapped.delete(tabId);
    lease.lastActivityAt = now();
  }

  /** Terminal: an ended lease never comes back. `notify` also tells a connected browser to close it. */
  function endLease(lease: Lease, reason: LeaseEndReason, notify = true) {
    if (!leases.delete(lease.leaseId)) return;
    ended.set(lease.leaseId, { bot: lease.bot, reason });
    if (ended.size > MAX_ENDED_REMEMBERED) ended.delete(ended.keys().next().value!);
    const connection = online.get(lease.deviceId);
    if (connection) {
      if (notify) send(connection, { v: BROWSER_PROTOCOL, type: "lease.close", leaseId: lease.leaseId, reason });
      for (const pending of [...connection.pending.values()]) if (pending.leaseId === lease.leaseId) pending.settle({ type: "ended" });
    }
    recordAudit({ botSlug: lease.bot.slug, action: "browser.lease_ended", details: { device: lease.deviceId, lease: lease.leaseId.slice(0, 8), reason } });
  }

  function expire(lease: Lease): boolean {
    if (lease.control === "human" && online.has(lease.deviceId)) lease.lastActivityAt = now();
    if (lease.busy || now() - lease.lastActivityAt < timing.leaseIdleMs) return false;
    endLease(lease, "expired");
    return true;
  }

  // ---------- commands ----------

  function exchange(connection: Connection, pending: Omit<Pending, "settle">, frame: (id: string) => ServerFrame, deadlineMs: number): Promise<Outcome> {
    const id = randomUUID();
    return new Promise((resolve) => {
      const settle = (outcome: Outcome) => {
        if (!connection.pending.delete(id)) return;
        clearTimeout(timer);
        resolve(outcome);
      };
      const timer = setTimeout(() => settle({ type: "timeout" }), deadlineMs + timing.graceMs);
      connection.pending.set(id, { ...pending, settle });
      send(connection, frame(id));
    });
  }

  type Failure = Extract<BrowserResult, { ok: false }>;
  const deny = (code: BrowserErrorCode, extra: Partial<Failure["error"]> = {}): Failure =>
    ({ ok: false, error: { code, message: MESSAGES[code], retryable: RETRYABLE.has(code), ...extra } });

  async function policyNow(): Promise<(blockedHosts: readonly string[]) => UrlPolicy> {
    const self = await deps.self();
    return (blockedHosts) => {
      const selfHosts = new Set(self.selfHosts);
      const localNames = new Set(self.localNames);
      // Whatever name the extension reached the gateway by is Threebot too.
      for (const connection of online.values()) {
        const url = URL.parse(`http://${connection.host}`);
        if (!url) continue;
        const name = canonicalHost(url.hostname);
        selfHosts.add(url.port && url.port !== "443" ? `${name}:${url.port}` : name);
        localNames.add(name);
      }
      return { blockedHosts, selfHosts, localNames, localPorts: self.localPorts };
    };
  }

  /** The lease, only for the Bot that owns it: anyone else gets the answer for one that doesn't exist. */
  function ownLease(bot: BrowserBotRef, leaseId: string): Lease | Failure {
    const owns = (entry: BrowserBotRef) => entry.slug === bot.slug && entry.instance === bot.instance;
    const lease = leases.get(leaseId);
    if (lease && owns(lease.bot) && !expire(lease)) return lease;
    const past = ended.get(leaseId);
    return past && owns(past.bot) ? deny("lease_ended", { reason: past.reason }) : deny("no_lease");
  }

  type Audit = { host: string | null; device?: string; lease?: string };

  async function openLease(bot: BrowserBotRef, command: Extract<BrowserCommand, { op: "open" }>, note: Audit): Promise<BrowserResult> {
    const policyFor = await policyNow();
    const registry = load();
    if (!registry) return deny("browser_error");
    if (!registry.devices.some((device) => !revoked.has(device.id))) return deny("no_device");
    const usable = registry.devices.filter((device) => allows(device, bot) && (!command.device || device.id === command.device));
    if (!usable.length) return deny("bot_not_allowed");
    if (usable.length > 1) return deny("multiple_devices", { devices: usable.map(({ id, label }) => ({ id, label })) });
    const device = usable[0]!;
    note.device = device.id;
    const verdict = checkUrl(command.url, policyFor(registry.blockedHosts));
    if (!verdict.ok) return deny("url_blocked");
    const connection = online.get(device.id);
    if (!connection) return deny("device_offline");
    let held = 0;
    for (const lease of [...leases.values()]) if (lease.deviceId === device.id && !expire(lease)) held++;
    if (held >= MAX_DEVICE_LEASES) return deny("too_many_leases");

    const leaseId = randomBytes(16).toString("base64url");
    const lease: Lease = {
      leaseId, deviceId: device.id, bot: { ...bot }, tabGroupId: -1, control: "bot", epoch: 0,
      tabs: [], lastActivityAt: now(), snapped: new Set(), firstEpoch: null, busy: true,
    };
    leases.set(leaseId, lease);
    note.lease = leaseId;
    const url = new URL(command.url).href;
    const outcome = await exchange(connection, { leaseId, opening: true, mutates: true, tabId: null },
      (id) => ({ v: BROWSER_PROTOCOL, type: "lease.open", id, leaseId, bot: { slug: bot.slug, name: bot.name }, url, deadlineMs: timing.openMs }), timing.openMs);
    const on = await labOn();
    lease.busy = false;
    const giveUp = (result: Failure, reason: LeaseEndReason = "open_failed") => {
      endLease(lease, reason);
      return result;
    };
    if (!on) return giveUp(deny("labs_off"), "labs_off");
    if (!leases.has(leaseId)) {
      const reason = ended.get(leaseId)?.reason;
      if (outcome.type === "offline") return deny("device_offline");
      return deny("lease_ended", { reason });
    }
    if (outcome.type !== "result") return giveUp(deny(outcome.type === "offline" ? "device_offline" : "timeout"));
    if (!outcome.frame.ok) return giveUp(deny(outcome.frame.error.code));
    lease.lastActivityAt = now();
    // Read again: the extension may have changed it while the group opened.
    if ((lease.control as LeaseControl) === "human") return { ok: true, lease: leaseId, tab: null, origin: null };
    // What the data was read from is what the answer itself reports, not where the tab is by now.
    const captured = outcome.frame.lease.tabs.find((entry) => lease.tabs.some((tab) => tab.tabId === entry.tabId));
    if (!captured) return giveUp(deny("browser_error"));
    // A redirect may have landed somewhere the address asked for didn't.
    const policy = policyFor(load()?.blockedHosts ?? registry.blockedHosts);
    const live = lease.tabs.find((tab) => tab.tabId === captured.tabId)!;
    if (![captured, live].every((tab) => checkUrl(tab.origin, policy).ok)) return giveUp(deny("url_blocked"));
    // Read before a change of hands: the group stands, the data doesn't.
    const stale = outcome.frame.lease.epoch !== lease.epoch || lease.firstEpoch !== lease.epoch;
    return { ok: true, lease: leaseId, tab: captured.tabId, origin: captured.origin, ...(stale ? {} : { data: outcome.frame.data }) };
  }

  async function onLease(bot: BrowserBotRef, command: BrowserCommand & { lease: string }, note: Audit): Promise<BrowserResult> {
    const policyFor = await policyNow();
    // Nothing is awaited from here until the command is sent, so what is checked is what runs.
    const found = ownLease(bot, command.lease);
    if ("ok" in found) return found;
    const lease = found;
    note.device = lease.deviceId;
    note.lease = lease.leaseId;
    const registry = load();
    if (!registry) return deny("browser_error");
    const device = registry.devices.find((entry) => entry.id === lease.deviceId);
    if (!device || !allows(device, bot) || (command.op === "open" && command.device && command.device !== device.id)) return deny("bot_not_allowed");
    const policy = policyFor(registry.blockedHosts);
    const destination = command.op === "open" ? command.url : command.op === "act" && command.action.type === "navigate" ? command.action.url : null;
    if (destination !== null && !checkUrl(destination, policy).ok) return deny("url_blocked");
    const connection = online.get(lease.deviceId);
    if (!connection) return deny("device_offline");
    if (lease.control === "human") return deny("human_in_control");
    if (lease.busy) return deny("lease_busy");
    // Closing the whole group ends the lease here, whatever the browser answers.
    if (command.op === "close" && command.tab === undefined) {
      endLease(lease, "bot_closed");
      return { ok: true, lease: lease.leaseId, tab: null, origin: null };
    }

    let wire: WireCommand;
    let tabId: number | null = null;
    if (command.op === "open") {
      if (lease.tabs.length >= MAX_LEASE_TABS) return deny("invalid_arguments", { message: "This tab group has as many tabs as allowed." });
      wire = { op: "openTab", url: new URL(command.url).href };
    } else {
      if (command.tab === undefined && lease.tabs.length > 1) return deny("invalid_arguments", { message: `Say which tab: ${lease.tabs.map((tab) => tab.tabId).join(", ")}.` });
      const tab = command.tab === undefined ? lease.tabs[0] : lease.tabs.find((entry) => entry.tabId === command.tab);
      if (!tab) return deny("tab_not_in_lease");
      const verdict = checkUrl(tab.origin, policy);
      note.host ??= URL.parse(tab.origin)?.hostname || null;
      if (!verdict.ok) return deny("url_blocked");
      tabId = tab.tabId;
      if (command.op === "act") {
        if (!lease.snapped.has(tab.tabId)) return deny("snapshot_required");
        const action = command.action.type === "navigate" ? { type: "navigate" as const, url: new URL(command.action.url).href } : command.action;
        wire = { op: "act", tabId, action };
      } else wire = { op: command.op === "close" ? "closeTab" : command.op, tabId };
    }

    const mutates = wire.op === "act" || wire.op === "openTab" || wire.op === "closeTab";
    const { epoch } = lease;
    const before = new Set(lease.tabs.map((tab) => tab.tabId));
    lease.busy = true;
    lease.lastActivityAt = now();
    const outcome = await exchange(connection, { leaseId: lease.leaseId, opening: false, mutates, tabId },
      (id) => ({ v: BROWSER_PROTOCOL, type: "cmd", id, leaseId: lease.leaseId, epoch, command: wire, deadlineMs: timing.commandMs }), timing.commandMs);
    const on = await labOn();
    lease.busy = false;
    lease.lastActivityAt = now();
    // Whatever came back is dropped unless the lease is still the one the command was sent under.
    const discard = (code: BrowserErrorCode, extra: Partial<Failure["error"]> = {}) => {
      if (mutates && tabId !== null) lease.snapped.delete(tabId);
      return deny(code, extra);
    };
    if (!on) return discard("labs_off");
    if (!leases.has(lease.leaseId)) return discard("lease_ended", { reason: ended.get(lease.leaseId)?.reason });
    if ((lease.control as LeaseControl) === "human") return discard("human_in_control");
    if (lease.epoch !== epoch) return discard("stale_epoch");
    if (outcome.type !== "result") return discard(mutates ? "ambiguous_outcome" : outcome.type === "offline" ? "device_offline" : "timeout");
    if (!outcome.frame.ok) {
      const { code } = outcome.frame.error;
      if (mutates && (code === "timeout" || code === "device_offline" || code === "ambiguous_outcome")) return discard("ambiguous_outcome");
      return deny(code);
    }
    if (command.op === "close") return { ok: true, lease: lease.leaseId, tab: tabId, origin: null };
    // The data was read from the tab as this answer reports it; the lease's live list only says it is still ours.
    const answered = outcome.frame.lease;
    if (answered.epoch !== epoch) return discard("stale_epoch");
    const captured = answered.tabs.find((entry) => (wire.op === "openTab" ? !before.has(entry.tabId) : entry.tabId === tabId));
    const live = captured && lease.tabs.find((entry) => entry.tabId === captured.tabId);
    const policyThen = policyFor(load()?.blockedHosts ?? registry.blockedHosts);
    if ([captured, live].some((tab) => tab && !checkUrl(tab.origin, policyThen).ok)) return discard("url_blocked");
    // An action may close its own tab; anything else must still have the one it read.
    if (!captured || !live) {
      if (wire.op !== "act") return discard("tab_not_in_lease");
      return { ok: true, lease: lease.leaseId, tab: tabId, origin: captured?.origin ?? null };
    }
    // A reconnect while this answer was being checked asks for a new look.
    if (wire.op === "snapshot" && online.get(lease.deviceId) === connection) lease.snapped.add(captured.tabId);
    return { ok: true, lease: lease.leaseId, tab: captured.tabId, origin: captured.origin, data: outcome.frame.data };
  }

  async function run(bot: BrowserBotRef, input: BrowserCommand): Promise<BrowserResult> {
    const started = now();
    const command = parseCommand(input);
    const note: Audit = { host: command?.op === "open" ? URL.parse(command.url)?.hostname || null : null };
    if (command?.op === "act" && command.action.type === "navigate") note.host = URL.parse(command.action.url)?.hostname || null;
    let result: BrowserResult;
    try {
      if (!(await labOn())) result = deny("labs_off");
      else if (!command) result = deny("invalid_arguments");
      else if (command.lease !== undefined) result = await onLease(bot, command as BrowserCommand & { lease: string }, note);
      else result = await openLease(bot, command as Extract<BrowserCommand, { op: "open" }>, note);
    } catch (error) {
      console.error("my browser:", (error as Error).message);
      result = deny("browser_error");
    }
    const op = isRecord(input) && ["open", "snapshot", "act", "screenshot", "close"].includes(input.op) ? input.op : null;
    if (op) {
      recordAudit({
        botSlug: bot.slug,
        action: `browser.${op}`,
        target: note.host,
        status: result.ok ? "ok" : EXECUTION_ERRORS.has(result.error.code) ? "error" : "denied",
        details: {
          ...(note.device ? { device: note.device } : {}),
          ...(note.lease ? { lease: note.lease.slice(0, 8) } : {}),
          ...(command?.op === "act" ? { verb: command.action.type } : {}),
          ...(result.ok ? {} : { code: result.error.code }),
          ms: now() - started,
        },
      });
    }
    return result;
  }

  /** What the Bot may use, read-only. Not audited: it touches no page and Bots ask often. */
  async function status(bot: BrowserBotRef): Promise<BrowserStatus | Failure> {
    if (!(await labOn())) return deny("labs_off");
    const policyFor = await policyNow();
    const registry = load();
    if (!registry) return deny("browser_error");
    const policy = policyFor(registry.blockedHosts);
    const devices = registry.devices.filter((device) => allows(device, bot));
    const ids = new Set(devices.map((device) => device.id));
    return {
      ok: true,
      browsers: devices.map(({ id, label }) => ({ device: id, label, online: online.has(id) })),
      groups: [...leases.values()]
        .filter((lease) => ids.has(lease.deviceId) && lease.bot.slug === bot.slug && lease.bot.instance === bot.instance && !expire(lease))
        .map((lease) => ({ lease: lease.leaseId, device: lease.deviceId, control: lease.control,
          tabs: lease.tabs.map((tab) => ({ tab: tab.tabId, origin: checkUrl(tab.origin, policy).ok ? tab.origin : null })) })),
    };
  }

  // ---------- settings ----------

  function overview(): { devices: PublicBrowserDevice[]; blockedHosts: string[]; pairing: { expiresAt: string } | null } {
    const { devices: stored, blockedHosts } = requireRegistry();
    const devices = stored.filter((device) => !revoked.has(device.id))
      .map(({ id, label, createdAt, lastSeenAt, allowedBots }) => ({ id, label, createdAt, lastSeenAt, online: online.has(id), allowedBots }));
    return { devices, blockedHosts, pairing: pairing && now() < pairing.expiresAt ? { expiresAt: new Date(pairing.expiresAt).toISOString() } : null };
  }

  function createPairingCode() {
    if (requireRegistry().devices.length >= MAX_DEVICES) throw failure(409, "Remove a browser before pairing another.");
    const code = Array.from({ length: 10 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
    pairing = { code, expiresAt: now() + timing.pairingMs, failures: 0 };
    recordAudit({ action: "browser.pairing_code" });
    onChange();
    return { code: `${code.slice(0, 5)}-${code.slice(5)}`, expiresAt: new Date(pairing.expiresAt).toISOString() };
  }

  async function revokeDevice(id: string): Promise<boolean> {
    // Cut first: this has to work even when the registry can't be read.
    revoked.add(id);
    for (const lease of [...leases.values()]) if (lease.deviceId === id) endLease(lease, "device_revoked");
    const connection = online.get(id);
    if (connection) drop(connection, CLOSE.REVOKED);
    const device = load()?.devices.find((entry) => entry.id === id);
    if (device || connection) recordAudit({ action: "browser.revoked", details: { device: id, ...(device ? { label: device.label } : {}) } });
    onChange();
    requireRegistry();
    if (!device) {
      revoked.delete(id);
      return false;
    }
    try {
      await mutate((registry) => {
        registry.devices = registry.devices.filter((entry) => entry.id !== id);
        return true;
      });
    } catch {
      throw failure(500, "The browser is disconnected, but removing it couldn't be saved: it can connect again after a restart.");
    }
    return true;
  }

  /** One Bot on one browser, so two open tabs of the app can't undo each other. */
  async function setBotAllowed(id: string, bot: BrowserBotRef, allowed: boolean): Promise<boolean> {
    const done = await mutate((registry) => {
      const device = registry.devices.find((entry) => entry.id === id);
      if (!device || revoked.has(id)) return false;
      // Any older instance of the slug goes too: it belonged to a Bot that no longer exists.
      device.allowedBots = device.allowedBots.filter((entry) => entry.slug !== bot.slug);
      if (allowed) device.allowedBots.push({ slug: bot.slug, instance: bot.instance });
      return true;
    });
    if (!done) return false;
    for (const lease of [...leases.values()]) {
      if (lease.deviceId === id && lease.bot.slug === bot.slug && !(allowed && lease.bot.instance === bot.instance)) endLease(lease, "bot_not_allowed");
    }
    recordAudit({ botSlug: bot.slug, action: allowed ? "browser.bot_allowed" : "browser.bot_removed", details: { device: id } });
    onChange();
    return true;
  }

  /** Whether any browser allows the Bot; null when the registry can't be read, so nobody acts on a guess. */
  function botAllowed(bot: AllowedBot): boolean | null {
    const registry = load();
    return registry ? registry.devices.some((device) => allows(device, bot)) : null;
  }

  async function setBlockedHosts(hosts: string[]): Promise<void> {
    if (hosts.length > MAX_BLOCKED_HOSTS) throw failure(400, `Block at most ${MAX_BLOCKED_HOSTS} sites.`);
    const clean = hosts.map((host) => {
      // A name already covers its subdomains; a wildcard would be stored and never match.
      if (String(host).includes("*")) throw failure(400, "Give site names without *: a name already includes its subdomains.");
      const url = URL.parse(`http://${String(host).trim()}`);
      const name = url && url.pathname === "/" && !url.username && !url.search && !url.port ? canonicalHost(url.hostname) : "";
      // `.bank.com` or `a.com,b.com` would be stored, shown as blocked and never match.
      if (!isIP(name) && !/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(name)) throw failure(400, "Give site names such as example.com.");
      return name;
    });
    await mutate((registry) => {
      registry.blockedHosts = [...new Set(clean)];
      return true;
    });
    recordAudit({ action: "browser.blocked_hosts", details: { count: new Set(clean).size } });
    onChange();
  }

  // ---------- housekeeping ----------

  let sweeping = false;
  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      flushRejected();
      // Nothing to watch: don't read the settings on every install that never uses this.
      if (!connections.size && !leases.size && !pairing) return;
      if (!(await labOn())) {
        pairing = null;
        for (const lease of [...leases.values()]) endLease(lease, "labs_off");
        for (const connection of connections) drop(connection, CLOSE.SHUTDOWN);
        return;
      }
      for (const connection of online.values()) {
        if (now() - connection.lastHeardAt < timing.silenceMs) continue;
        detach(connection);
        connection.ws.terminate();
      }
      for (const lease of [...leases.values()]) expire(lease);
    } finally {
      sweeping = false;
    }
  }
  const sweeper = setInterval(() => void sweep(), timing.sweepMs);
  sweeper.unref();

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(sweeper);
    for (const connection of connections) drop(connection, CLOSE.SHUTDOWN);
    flushRejected(true);
  }

  /** Why a new socket can't be taken right now, or null. */
  function unavailable(): string | null {
    return closed || !load() ? "unavailable" : null;
  }

  return { overview, createPairingCode, revokeDevice, setBotAllowed, botAllowed, setBlockedHosts, accept, unavailable, status, run, close };
}

export type BrowserBridge = ReturnType<typeof createBrowserBridge>;

// ---------- which addresses are Threebot or T3 Code ----------

const SELF_TTL_MS = 30_000;

/** `host[:port]` of a URL the way `checkUrl` compares it, plus the bare name. */
function hostParts(value: string): { key: string; name: string } | null {
  const url = URL.parse(value);
  if (!url?.hostname) return null;
  const name = canonicalHost(url.hostname);
  return { key: url.port ? `${name}:${url.port}` : name, name };
}

/**
 * Everything this gateway and T3 Code answer on, so a Bot can't drive the browser into them with the user's
 * session. `urls` are public addresses of Threebot or T3 Code; `ports` are their local ports.
 */
export function createSelfPolicy({ urls, ports, remote, env = process.env, now = Date.now }: {
  urls: () => string[];
  ports: () => number[];
  /** Addresses that need asking (Tailscale, tunnel); cached for a little while. */
  remote: () => Promise<{ urls: string[]; names: string[] }>;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
}): () => Promise<SelfPolicy> {
  let cached: { at: number; value: Promise<{ urls: string[]; names: string[] }> } | null = null;
  let last = { urls: [] as string[], names: [] as string[] };
  return async () => {
    if (!cached || now() - cached.at >= SELF_TTL_MS) {
      // A failing `tailscale status` answers with nothing: the names already known stay Threebot's.
      const keep = (value: typeof last) => {
        const names = value.names.length ? value.names : last.names;
        const known = new Set(names.map(canonicalHost));
        const kept = last.urls.filter((url) => !value.names.length || known.has(hostParts(url)?.name ?? ""));
        return (last = { names, urls: [...new Set([...value.urls, ...kept])] });
      };
      cached = { at: now(), value: remote().then(keep, () => last) };
    }
    const found = await cached.value;
    const selfHosts = new Set<string>();
    const localNames = new Set<string>(trustedHosts(env, hostname()));
    const localPorts = new Set<number>(ports().filter((port) => port > 0));
    for (const url of [...urls(), ...found.urls]) {
      const parts = hostParts(url);
      if (!parts) continue;
      selfHosts.add(parts.key);
    }
    for (const address of [...localInterfaceIps(), ...found.names]) {
      const parts = hostParts(`http://${address.includes(":") ? `[${address}]` : address}`);
      if (parts) localNames.add(parts.name);
    }
    return { selfHosts, localNames, localPorts };
  };
}
