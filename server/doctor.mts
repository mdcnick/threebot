// `threebot doctor`: one read-only screen of what a self-hosted Threebot (most often on a small Linux
// VPS) needs, each problem with the command that fixes it. It writes nothing: it reads files, asks
// systemd and loginctl, and makes loopback HTTP requests.
import { existsSync, promises as fs, statfsSync } from "node:fs";
import { arch, release, totalmem } from "node:os";
import path from "node:path";
import { antigravityBridgeStatus } from "./harness-bridge.mts";
import { run } from "./release.mts";
import { lingerCommand, lingerState, serviceActiveState, serviceFile, serviceInstalled, serviceSupported, SYSTEM_UNIT_DIR, systemdRunning, type ServiceSpec } from "./service.mts";
import { sandboxWarning } from "./sandbox.mts";
import { findT3, isHeadless, isLoopbackT3Url, probeT3 } from "./t3-setup.mts";

export type DoctorStatus = "ok" | "warn" | "fail" | "info";
export type DoctorCheck = { id: string; title: string; status: DoctorStatus; summary: string; details?: string[]; fix?: string[] };
export type DoctorReport = { ok: boolean; checks: DoctorCheck[] };

export const MIN_NODE = "22.18.0";
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/** Everything doctor decides on, gathered first so the decisions stay pure and testable. */
export type DoctorFacts = {
  platform: NodeJS.Platform;
  osName: string;
  arch: string;
  totalMem: number;
  /** Bytes of swap, or null where it can't be read (not Linux). */
  swapTotal: number | null;
  nodeVersion: string;
  home: string;
  diskFree: number | null;
  diskTotal: number | null;
  gatewayLog: { file: string; bytes: number | null };
  service: {
    supported: boolean;
    installed: boolean;
    scope: "user" | "system";
    file: string | null;
    /** systemd's ActiveState on Linux, null elsewhere or when it can't be asked. */
    active: string | null;
    /** Whether systemd runs this machine (Linux only; null elsewhere). */
    systemd: boolean | null;
    /** A user-scope check that found root's system unit in /etc/systemd/system instead. */
    systemUnitElsewhere?: boolean;
  };
  linger: { user: string; state: "yes" | "no" | "unknown" } | null;
  gateway: { running: boolean; version: string | null; url: string };
  t3: { url: string; binary: string | null; loopback: boolean; reachable: boolean; version: string | null };
  access: { host: string; password: boolean; cfAccess: boolean; tailscale: boolean; tunnel: boolean; tunnelUrl: string | null; tunnelError: string | null };
  bridge: { path: string; exists: boolean; antigravity: boolean | null };
  /** Set when THREEBOT_SANDBOX_* asks for a sandbox Threebot doesn't have. */
  sandboxWarning?: string | null;
  headless: boolean;
  /** `user@host`-ish target for an SSH port forward, when this shell came in over SSH. */
  sshTarget: string | null;
  port: number;
};

// ---------- parsing ----------

/** MemTotal and SwapTotal from /proc/meminfo, in bytes. */
export function parseMeminfo(text: string): { total: number | null; swap: number | null } {
  const field = (name: string) => {
    const match = text.match(new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, "m"));
    return match ? Number(match[1]) * 1024 : null;
  };
  return { total: field("MemTotal"), swap: field("SwapTotal") };
}

/** PRETTY_NAME from /etc/os-release. */
export function parseOsRelease(text: string): string | null {
  const match = text.match(/^PRETTY_NAME=(.*)$/m);
  return match ? match[1].trim().replace(/^(['"])(.*)\1$/, "$2") : null;
}

/** a.b.c ≥ min.b.c */
export function nodeAtLeast(version: string, min = MIN_NODE): boolean {
  const parse = (v: string) => v.replace(/^v/, "").split(/[.-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parse(version), parse(min)];
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

/** The host part of SSH_CONNECTION (`client port server port`) as seen by the client. */
export function sshTargetFrom(env: NodeJS.ProcessEnv, user: string): string | null {
  const parts = (env.SSH_CONNECTION ?? "").trim().split(/\s+/);
  if (parts.length < 4) return null;
  const server = parts[2];
  if (!/^[0-9A-Fa-f.:]+$/.test(server)) return null;
  const safeUser = /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(user) ? user : "you";
  // Behind NAT (AWS, GCP, most clouds) the server sees its private address, which a laptop can't reach.
  if (isPrivateAddress(server)) return `${safeUser}@<your-server>`;
  const host = server.includes(":") ? `[${server}]` : server;
  return `${safeUser}@${host}`;
}

/** RFC 1918, CGNAT (100.64/10), loopback, link-local and IPv6 ULA / link-local addresses. */
export function isPrivateAddress(address: string): boolean {
  const v4 = address.replace(/^::ffff:/i, "").match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
  }
  const lower = address.toLowerCase();
  return lower === "::1" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
}

export const formatBytes = (bytes: number) =>
  bytes >= GiB ? `${(bytes / GiB).toFixed(1)} GiB` : bytes >= MiB ? `${Math.round(bytes / MiB)} MiB` : `${Math.max(0, Math.round(bytes / 1024))} KiB`;

const isLoopbackHost = (host: string) => ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host.trim().toLowerCase());

// ---------- decisions ----------

const SWAP_FIX = [
  "sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile",
  "sudo mkswap /swapfile && sudo swapon /swapfile",
  "echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab",
];

export function evaluateDoctor(f: DoctorFacts): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const linux = f.platform === "linux";

  // 1. Host, RAM and swap.
  {
    const ram = formatBytes(f.totalMem);
    const swap = f.swapTotal === null ? null : f.swapTotal;
    const summary = `${f.osName} (${f.arch}), ${ram} RAM${swap === null ? "" : `, ${swap > 0 ? `${formatBytes(swap)} swap` : "no swap"}`}`;
    if (linux && f.totalMem <= 2 * GiB && swap === 0) {
      checks.push({ id: "memory", title: "Host & memory", status: "warn", summary,
        details: ["2 GiB or less with no swap: one heavy Bot build can get T3 Code or the gateway OOM-killed."],
        fix: SWAP_FIX });
    } else if (linux && f.totalMem <= 4 * GiB && swap === 0) {
      checks.push({ id: "memory", title: "Host & memory", status: "info", summary,
        details: ["A small swap file gives a 4 GiB server headroom for builds."], fix: SWAP_FIX });
    } else {
      checks.push({ id: "memory", title: "Host & memory", status: "ok", summary });
    }
  }

  // 2. Disk and the gateway log.
  {
    const logBytes = f.gatewayLog.bytes;
    const logText = logBytes === null ? "no gateway.log yet" : `gateway.log ${formatBytes(logBytes)}`;
    if (f.diskFree === null) {
      checks.push({ id: "disk", title: "Disk", status: "info", summary: `Couldn't read free space under ${f.home}; ${logText}` });
    } else {
      const summary = `${formatBytes(f.diskFree)} free under ${f.home}; ${logText}`;
      const status: DoctorStatus = f.diskFree < 512 * MiB ? "fail" : f.diskFree < 2 * GiB ? "warn" : logBytes !== null && logBytes > 100 * MiB ? "warn" : "ok";
      const fix: string[] = [];
      if (status !== "ok") {
        if (f.diskFree < 2 * GiB) fix.push(linux ? "sudo journalctl --vacuum-size=200M   # trim the system journal" : "Free some disk space");
        fix.push(`du -sh ${path.join(f.home, "*")} | sort -h   # see what is large`);
        if (logBytes !== null && logBytes > 100 * MiB) fix.push(`: > ${f.gatewayLog.file}   # empty the log (the gateway rotates it at 10 MiB from now on)`);
      }
      checks.push({ id: "disk", title: "Disk", status, summary, ...(fix.length ? { fix } : {}) });
    }
  }

  // 3. Node.js.
  checks.push(nodeAtLeast(f.nodeVersion)
    ? { id: "node", title: "Node.js", status: "ok", summary: f.nodeVersion }
    : { id: "node", title: "Node.js", status: "fail", summary: `${f.nodeVersion}: Threebot needs ${MIN_NODE} or newer`,
      fix: linux ? ["curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs   # Debian/Ubuntu"] : ["Install Node.js 24 LTS from https://nodejs.org"] });

  // 4. Background service and linger.
  {
    const s = f.service;
    const kind = f.platform === "darwin" ? "launchd agent" : f.platform === "win32" ? "Startup-folder runner" : s.scope === "system" ? "systemd system unit" : "systemd user unit";
    const details: string[] = [];
    const fix: string[] = [];
    let status: DoctorStatus = "ok";
    let summary: string;
    if (!s.supported) {
      status = "info"; summary = "No background service on this platform: run `threebot serve` under a supervisor";
    } else if (linux && s.systemd === false) {
      status = s.installed ? "warn" : "info";
      summary = "systemd isn't running here (container or WSL)";
      fix.push("threebot up --no-service   # then run `threebot serve` under tmux, supervisord, s6 or Docker");
    } else if (!s.installed && s.systemUnitElsewhere) {
      status = "info"; summary = "Installed as root's system unit (/etc/systemd/system/threebot.service)";
      details.push("Manage it as root: sudo threebot service status");
    } else if (!s.installed) {
      status = "warn"; summary = `Not installed (${kind})`;
      fix.push("threebot up");
    } else {
      summary = `${kind}${s.active ? `, ${s.active}` : ""}${s.file ? ` (${s.file})` : ""}`;
      if (s.active && s.active !== "active" && s.active !== "activating" && s.active !== "reloading") {
        status = "fail";
        fix.push(s.scope === "system" ? "journalctl -u threebot.service -n 50 --no-pager" : `tail -n 50 ${f.gatewayLog.file}`);
        fix.push(s.scope === "system" ? "threebot service restart   # as root" : "threebot service restart");
      }
    }
    if (f.linger) {
      details.push(`Linger for ${f.linger.user}: ${f.linger.state}`);
      if (f.linger.state === "no" && (s.installed || s.scope === "user")) {
        if (status === "ok" || status === "info") status = "warn";
        details.push(s.scope === "system"
          ? "Threebot itself is a system service, but T3 Code's t3.service and in-app updates (systemd-run --user) need this account's user manager, which stops when you log out."
          : "systemd stops threebot.service and T3 Code's t3.service when your last SSH session closes.");
        fix.push(lingerCommand(f.linger.user));
      }
    }
    if (f.gateway.running) details.push(`Gateway answers at ${f.gateway.url}${f.gateway.version ? ` (${f.gateway.version})` : ""}`);
    else {
      details.push(`Gateway doesn't answer at ${f.gateway.url}`);
      if (status === "ok") { status = "warn"; fix.push(s.installed ? "threebot service restart" : "threebot up"); }
    }
    checks.push({ id: "service", title: "Background service", status, summary, details, ...(fix.length ? { fix } : {}) });
  }

  // 5. T3 Code.
  {
    const where = f.t3.binary ? `t3 at ${f.t3.binary}` : "no `t3` on PATH";
    if (f.t3.reachable) {
      checks.push({ id: "t3", title: "T3 Code", status: "ok", summary: `Answers at ${f.t3.url}${f.t3.version ? ` (${f.t3.version})` : ""}; ${where}` });
    } else {
      const fix = f.t3.loopback
        ? (f.t3.binary ? ["t3 service install   # or: threebot up"] : ["threebot up   # installs and starts T3 Code"])
        : [`Check that the T3 Code server at ${f.t3.url} is running and reachable from here`];
      checks.push({ id: "t3", title: "T3 Code", status: "fail", summary: `Doesn't answer at ${f.t3.url}; ${where}`, fix });
    }
  }

  // 6. Remote access.
  {
    const ways = [f.access.tailscale && "Tailscale", f.access.tunnel && (f.access.tunnelUrl ? `Cloudflare tunnel ${f.access.tunnelUrl}` : "Cloudflare tunnel (no link yet)")].filter(Boolean) as string[];
    const exposed = !isLoopbackHost(f.access.host);
    const details = [`Listening on ${f.access.host}:${f.port}`, `Password: ${f.access.password ? "set" : "none"}${f.access.cfAccess ? "; Cloudflare Access on" : ""}`];
    if (f.access.tunnelError) details.push(`Tunnel error: ${f.access.tunnelError}`);
    if (exposed && !f.access.password && !f.access.cfAccess) {
      checks.push({ id: "access", title: "Remote access", status: "fail", summary: `HOST=${f.access.host} with no password: anyone who can reach port ${f.port} can drive your agents`, details,
        fix: ["threebot password", "or set HOST=127.0.0.1 in ~/.threebot/.env and put Tailscale, a tunnel or a reverse proxy in front"] });
    } else if (f.access.tunnel && !f.access.password && !f.access.cfAccess) {
      checks.push({ id: "access", title: "Remote access", status: "fail", summary: "A public Cloudflare tunnel is on with no password", details, fix: ["threebot password"] });
    } else if (f.access.tunnel && f.access.tunnelError) {
      checks.push({ id: "access", title: "Remote access", status: "warn", summary: ways.join(", "), details, fix: ["threebot tunnel off && threebot tunnel on"] });
    } else if (ways.length) {
      checks.push({ id: "access", title: "Remote access", status: "ok", summary: ways.join(", "), details });
    } else {
      const fix = ["threebot tailscale on      # private link for your devices", "threebot up --tunnel      # public HTTPS link + QR code (asks for a password)"];
      if (f.sshTarget) fix.push(`ssh -L ${f.port}:127.0.0.1:${f.port} ${f.sshTarget}   # from your computer, then open http://127.0.0.1:${f.port}`);
      checks.push({ id: "access", title: "Remote access", status: f.headless ? "info" : "ok", summary: "Local only (loopback)", details, ...(f.headless ? { fix } : {}) });
    }
  }

  // 7. MCP bridge (Antigravity on older T3 / standalone CLI reaches Bot tools through it).
  {
    const antigravity = f.bridge.antigravity === null ? "" : f.bridge.antigravity ? "; in Antigravity's global config" : "; not in Antigravity's global config (T3 Code injects Bot tools directly when supported; older T3 uses the bridge automatically)";
    checks.push(f.bridge.exists
      ? { id: "bridge", title: "MCP bridge", status: "ok", summary: `${f.bridge.path}${antigravity}` }
      : { id: "bridge", title: "MCP bridge", status: "fail", summary: `Missing: ${f.bridge.path}`, fix: ["threebot update   # reinstall the current release"] });
  }

  // 8. A sandbox setting that protects nothing. Only shown when someone set one.
  if (f.sandboxWarning) {
    checks.push({ id: "sandbox", title: "Bot sandbox", status: "warn", summary: f.sandboxWarning,
      fix: [`Remove THREEBOT_SANDBOX_* from ${path.join(f.home, ".env")}, then: threebot service restart`] });
  }
  return checks;
}

export const doctorReport = (checks: DoctorCheck[]): DoctorReport => ({ ok: !checks.some((check) => check.status === "fail"), checks });

const MARK: Record<DoctorStatus, string> = { ok: "✓", warn: "!", fail: "✗", info: "·" };
const COLOR: Record<DoctorStatus, string> = { ok: "\x1b[32m", warn: "\x1b[33m", fail: "\x1b[31m", info: "\x1b[36m" };

export function formatDoctor(report: DoctorReport, { color = false }: { color?: boolean } = {}): string {
  const paint = (status: DoctorStatus, text: string) => (color ? `${COLOR[status]}${text}\x1b[0m` : text);
  const lines: string[] = [];
  for (const check of report.checks) {
    lines.push(`${paint(check.status, MARK[check.status])} ${check.title.padEnd(19)} ${check.summary}`);
    for (const detail of check.details ?? []) lines.push(`    ${detail}`);
    for (const fix of check.fix ?? []) lines.push(`    ${paint(check.status, "→")} ${fix}`);
  }
  const counts = (["fail", "warn"] as const).map((status) => [status, report.checks.filter((check) => check.status === status).length] as const);
  const [fails, warns] = counts.map(([, n]) => n);
  lines.push("");
  lines.push(fails ? `${fails} problem${fails === 1 ? "" : "s"} and ${warns} warning${warns === 1 ? "" : "s"}.` : warns ? `No problems; ${warns} warning${warns === 1 ? "" : "s"}.` : "Everything looks good.");
  return lines.join("\n");
}

// ---------- gathering ----------

export type DoctorInput = {
  home: string;
  port: number;
  t3Url: string;
  host: string;
  spec: ServiceSpec;
  /** THREEBOT_HOME/bots/.botapp, where access.json and tunnel-url live. */
  appDir: string;
  bridgePath: string;
  botPasswordSet: boolean;
  cfAccess: boolean;
  user: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exec?: typeof run;
  health?: (port: number) => Promise<{ ok?: boolean; version?: string } | null>;
  probe?: typeof probeT3;
  readText?: (file: string) => Promise<string | null>;
};

const readTextOrNull = async (file: string) => fs.readFile(file, "utf8").catch(() => null);

async function defaultHealth(port: number) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok ? (await res.json()) as { ok?: boolean; version?: string } : null;
  } catch { return null; }
}

export async function collectDoctorFacts(input: DoctorInput): Promise<DoctorFacts> {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const exec = input.exec ?? run;
  const readText = input.readText ?? readTextOrNull;
  const linux = platform === "linux";

  const meminfo = linux ? parseMeminfo((await readText("/proc/meminfo")) ?? "") : { total: null, swap: null };
  const osName = linux ? (parseOsRelease((await readText("/etc/os-release")) ?? "") ?? `Linux ${release()}`) : platform === "darwin" ? `macOS (Darwin ${release()})` : platform === "win32" ? `Windows ${release()}` : `${platform} ${release()}`;

  let diskFree: number | null = null, diskTotal: number | null = null;
  try {
    // statfs needs a path that exists: the home, or the nearest parent that does.
    let probePath = input.home;
    while (!existsSync(probePath) && path.dirname(probePath) !== probePath) probePath = path.dirname(probePath);
    const stats = statfsSync(probePath);
    diskFree = stats.bavail * stats.bsize;
    diskTotal = stats.blocks * stats.bsize;
  } catch { /* unsupported filesystem */ }

  const logFile = path.join(input.home, "logs", "gateway.log");
  const logBytes = await fs.stat(logFile).then((s) => s.size, () => null);

  const supported = serviceSupported(platform);
  const systemd = linux ? systemdRunning() : null;
  const installed = supported && serviceInstalled(input.spec, platform);
  const active = installed && linux && systemd ? await serviceActiveState(input.spec, { platform, exec }) : null;
  const linger = linux && systemd ? { user: input.user, state: await lingerState(input.user, exec) } : null;

  const [health, probed] = await Promise.all([(input.health ?? defaultHealth)(input.port), (input.probe ?? probeT3)(input.t3Url)]);

  let access: Record<string, any> = {};
  try { access = JSON.parse((await readText(path.join(input.appDir, "access.json"))) ?? "{}"); } catch { access = {}; }
  const tunnelUrl = ((await readText(path.join(input.appDir, "tunnel-url"))) ?? "").trim() || null;

  let antigravity: boolean | null = null;
  try { antigravity = (await antigravityBridgeStatus({ bridgePath: input.bridgePath, env })).installed; } catch { antigravity = null; }

  return {
    platform, osName, arch: arch(),
    totalMem: meminfo.total ?? totalmem(),
    swapTotal: linux ? meminfo.swap : null,
    nodeVersion: process.version,
    home: input.home, diskFree, diskTotal,
    gatewayLog: { file: logFile, bytes: logBytes },
    service: {
      supported, installed, scope: input.spec.scope, file: supported ? serviceFile(input.spec, platform) : null, active, systemd,
      systemUnitElsewhere: linux && !installed && input.spec.scope === "user" && existsSync(path.posix.join(SYSTEM_UNIT_DIR, input.spec.unit)),
    },
    linger,
    gateway: { running: Boolean(health?.ok), version: health?.version ?? null, url: `http://127.0.0.1:${input.port}` },
    t3: { url: input.t3Url, binary: findT3({ platform, env }), loopback: isLoopbackT3Url(input.t3Url), reachable: probed.reachable, version: probed.version },
    access: {
      host: input.host,
      password: Boolean(access.password) || input.botPasswordSet,
      cfAccess: input.cfAccess,
      tailscale: Boolean(access.tailscale?.enabled),
      tunnel: Boolean(access.tunnel?.enabled),
      tunnelUrl,
      tunnelError: typeof access.tunnel?.error === "string" ? access.tunnel.error : null,
    },
    bridge: { path: input.bridgePath, exists: existsSync(input.bridgePath), antigravity },
    sandboxWarning: sandboxWarning(env),
    headless: isHeadless({ platform, env }) || Boolean(env.SSH_CONNECTION),
    sshTarget: sshTargetFrom(env, input.user),
    port: input.port,
  };
}

export async function runDoctor(input: DoctorInput): Promise<DoctorReport> {
  return doctorReport(evaluateDoctor(await collectDoctorFacts(input)));
}
