#!/usr/bin/env node
// The `threebot` command: set up, run, update and reach Threebot, the way `t3` does for T3 Code.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import { homedir, userInfo } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { activate, channelFor, compareVersions, currentVersion, findRelease, homeDir, installRelease, installedRuntime, parseReleaseChannel, rollback, runtimePaths, switchVersion, updateLogFile, updateLogger, type ReleaseChannel } from "./release.mts";
import { ensureLinger, installService, resolveServiceScope, restartService, serviceActiveState, serviceFile, serviceInstalled, serviceSpec, serviceSupported, systemdRunning, uninstallService, type ServiceScope } from "./service.mts";
import { formatDoctor, runDoctor, sshTargetFrom } from "./doctor.mts";
import { rotateLogIfNeeded } from "./log-rotate.mts";
import { terminalQr } from "./qr.mts";
import { randomBytes } from "node:crypto";
import { addLocalProfile, addProfile, defaultT3SecretsDir, editProfile, profileConnections, profileDirectory, readProfiles, removeProfile, renewProfileToken } from "./profiles.mts";
import { createAccessStore, createTailscale, findCloudflared, hashPassword, installCloudflared, MIN_PASSWORD, pickServePort, serveOwner, tailnetUrl, type AccessState } from "./remote-access.mts";
import { antigravityBridgeStatus, antigravityBridgeStatusLines, BRIDGE_FILE, installAntigravityBridge, uninstallAntigravityBridge } from "./harness-bridge.mts";
import { findT3, isHeadless, isLoopbackT3Url, probeT3, setupT3, startT3Service } from "./t3-setup.mts";
import { openBrowser, shouldOpenBrowser } from "./open-browser.mts";

const here = path.dirname(fileURLToPath(import.meta.url));
const HELP = `threebot ${currentVersion()}

Usage: threebot <command> [options]

  up                 Set up Threebot on this machine and start it in the background.
                       Installs and starts T3 Code automatically if it isn't on this machine yet.
                       --port <n>       Port for the app (default 3780)
                       --t3-url <url>   T3 Code server (default http://127.0.0.1:3773)
                       --no-install-t3  Don't download or start T3 Code automatically
                       --no-start-t3    Don't start T3 Code's background service (you run T3 Desktop or \`t3 serve\`)
                       --no-service     Write the settings only; start it yourself with \`threebot serve\`
                       --tailscale      Also reach it from your devices over Tailscale
                       --tunnel         Also open a public HTTPS link (Cloudflare quick tunnel) and print it
                                        with a QR code to scan from your phone. Asks for a password first.
                       --system         Linux: install a system unit (/etc/systemd/system), the default for root
                       --user           Linux: install a systemd user unit even when run as root
                       --no-open        Don't open the app in the browser when it's running
  serve              Run the gateway in this terminal.
  profile list       List local profiles and their app URLs.
  profile add <id> --name <name> --port <n> --t3-url <url> --t3-token-file <file>
                     Add a profile using a separate T3 Code environment.
                       --t3-secrets-dir <dir>  T3's file delivery directory, if used.
  profile add <id> --name <name> --managed
                     Add a profile with a managed local T3 Code environment Threebot runs for you
                     (needs an existing \`t3\` binary; nothing is installed).
  profile archive <id>    Archive an additional profile and stop its gateway.
  profile restore <id>    Restore an archived profile and start its gateway.
  profile remove <id>     Permanently delete an archived profile and its data.
  profile renew-token <id> --t3-token-file <file>
                          Update an additional profile's T3 Code access token.
  profile status [--json] Show T3 and gateway connection status for all profiles.
  status [--json]    Show the version, the service, T3 Code and remote access.
  update [version]   Install the newest release (or <version>) and restart the service.
                       --check                    Only say whether there is a newer release
                       --channel <stable|nightly> Release channel (preview aliases nightly)
                       --preview                  Alias for --channel nightly
                       --yes                      Don't ask before restarting
  rollback           Go back to the version before the last update.
  service <install|uninstall|restart|status> [--system|--user]
                     Linux: root uses a system unit, other users a systemd user unit.
  doctor [--json]    Check this machine: memory and swap, disk, Node, the service and linger,
                     T3 Code, remote access and the MCP bridge, with a fix for each problem.
  tailscale <on|off|status>   Private link for your tailnet, through Tailscale Serve.
  tunnel <on|off|status>      Public Cloudflare quick-tunnel link. Needs a password.
  bridge <install|uninstall|status>  Configure Antigravity's global MCP bridge.
  password           Set the password the app asks for (reads it from the terminal or stdin).
  version            Print the version.

Data, settings and installed versions live in THREEBOT_HOME (default ~/.threebot).
`;

class CliError extends Error {
  code: number;
  constructor(message: string, code = 1) { super(message); this.code = code; }
}
const say = (line = "") => process.stdout.write(line + "\n");
function fail(message: string, code = 1): never { throw new CliError(message, code); }

/** `--name value`, `--name=value`, `--name` (true) and `--no-name` (false). */
type Flags = Record<string, string | boolean | undefined>;
function parseArgs(argv: string[]) {
  const flags: Flags = {}, rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--no-")) flags[a.slice(5)] = false;
    else if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (["port", "t3-url", "name", "t3-token-file", "t3-secrets-dir", "channel"].includes(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

// ---------- settings ----------

const home = homeDir();
const envFile = path.join(home, ".env");
const tokenFile = path.join(home, "t3-token");

function readEnvFile(file = envFile) {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}
/** Set KEY=value lines in THREEBOT_HOME/.env, keeping everything else. */
async function setEnv(values: Record<string, string | number>) {
  let text = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const pattern = new RegExp(`^\\s*${key}\\s*=.*$`, "m");
    text = pattern.test(text) ? text.replace(pattern, line) : `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
    process.env[key] = String(value);
  }
  await fs.writeFile(envFile, text, { mode: 0o600 });
}
const settings = () => ({ ...readEnvFile(), ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PORT|T3_URL|T3_TOKEN|T3_TOKEN_FILE|HOST)$/.test(k))) });
const portOf = () => Number(settings().PORT || 3780);
const appDirOf = () => path.join(settings().BOTS_ROOT || path.join(home, "bots"), ".botapp");
const accessStore = () => createAccessStore(path.join(appDirOf(), "access.json"));

/** The CLI the service runs: the `current` link when installed, so an update is only a link swap. */
function serviceCli() {
  return installedRuntime() ? path.join(runtimePaths(home).current, "server", "cli.mjs") : path.join(here, "cli.mjs");
}
/** --system / --user, as asked on this command line. */
const requestedScope = (): ServiceScope | null => (flags.system === true ? "system" : flags.user === true ? "user" : null);
/** The service to install (`up`, `service install`) or to manage (everything else). */
const spec = (purpose: "install" | "manage" = "manage") => serviceSpec({ cli: serviceCli(), home, scope: resolveServiceScope({ requested: requestedScope(), purpose }) });
/**
 * BOT_PASSWORD as the gateway sees it: from ~/.threebot/.env, or, where no background service is
 * installed (Docker, `threebot serve` under a supervisor), from this environment, which the gateway
 * then shares. A systemd or launchd service never sees the shell that runs this command.
 */
const envPassword = () => readEnvFile().BOT_PASSWORD || (serviceSupported() && serviceInstalled(spec()) ? "" : process.env.BOT_PASSWORD ?? "");
const currentUser = () => { try { return userInfo().username; } catch { return process.env.USER || process.env.LOGNAME || ""; } };

/** The fields of the gateway's /api/health answer this file reads. */
type Health = { ok?: boolean; version?: string };
async function health(port = portOf(), timeoutMs = 2000): Promise<Health | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : null;
  } catch { return null; }
}
async function waitForHealth({ port = portOf(), version, timeoutMs = 60000 }: { port?: number; version?: string; timeoutMs?: number } = {}): Promise<Health | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const h = await health(port);
    if (h?.ok && (!version || h.version === version)) return h;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}

async function ask(question: string, { secret = false }: { secret?: boolean } = {}): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8").split("\n")[0];
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  // readline's own (untyped) hook for echoing input; replacing it hides what is typed.
  if (secret) (rl as typeof rl & { _writeToOutput: (s: string) => void })._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(s); };
  const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
  rl.close();
  if (secret) say();
  return answer;
}
async function confirm(question: string, yes?: string | boolean) {
  if (yes) return true;
  if (!process.stdin.isTTY) return false;
  return /^y(es)?$/i.test((await ask(`${question} [y/N] `)).trim());
}

// ---------- commands ----------

async function up(flags: Flags) {
  await fs.mkdir(home, { recursive: true });
  const port = Number(flags.port || settings().PORT || 3780);
  const t3Url = String(flags["t3-url"] || settings().T3_URL || "http://127.0.0.1:3773").replace(/\/$/, "");

  if (!existsSync(envFile)) {
    await fs.writeFile(envFile, `# Threebot settings. See .env.example in the release for every option.
T3_URL=${t3Url}
T3_TOKEN_FILE=${tokenFile}
HOST=127.0.0.1
PORT=${port}
`, { mode: 0o600 });
    say(`Wrote ${envFile}`);
  } else {
    // Options given on this run win over what an earlier `up` saved.
    const changed = { ...(flags.port ? { PORT: port } : {}), ...(flags["t3-url"] ? { T3_URL: t3Url } : {}) };
    if (Object.keys(changed).length) { await setEnv(changed); say(`Updated ${envFile}`); }
  }

  // A T3 token lets the gateway drive T3 Code. Reuse one, or install/start T3 Code and ask for one.
  const haveToken = process.env.T3_TOKEN || settings().T3_TOKEN || (existsSync(settings().T3_TOKEN_FILE || tokenFile) && readFileSync(settings().T3_TOKEN_FILE || tokenFile, "utf8").trim());
  const installIfMissing = flags["install-t3"] !== false;
  // Opting out of installing also opts out of starting: people on T3 Desktop or their own `t3 serve`
  // shouldn't end up with a T3 background service they didn't ask for.
  const startT3 = installIfMissing && flags["start-t3"] !== false;
  const notRunning = `Warning: T3 Code doesn't answer at ${t3Url}. Start it (\`t3 serve\`, \`t3 service install\` or the desktop app) before creating Bots.`;
  if (!haveToken) {
    const tokenPath = settings().T3_TOKEN_FILE || tokenFile;
    const result = await setupT3({
      t3Url,
      tokenFile: tokenPath,
      installIfMissing,
      startIfStopped: startT3,
      onProgress: (_step, message) => say(message),
      deps: { serveLogFile: path.join(home, "logs", "t3-serve.log") },
    });
    if (result.installed) say(`Installed T3 Code (${result.t3Path})`);
    if (result.method === "service") say(`Started T3 Code's background service at ${t3Url}`);
    if (result.method === "serve") {
      say(`Started T3 Code at ${t3Url} with \`t3 serve\` (this machine has no user service manager).`);
      say("It stops on reboot: run it under tmux, systemd or your container's start command to keep it running.");
    }
    say(`Saved the T3 token to ${tokenPath} (valid for a year)`);
    if (result.warning) say(`Warning: ${result.warning}`);
  } else {
    const probed = await probeT3(t3Url);
    const t3 = probed.reachable || !isLoopbackT3Url(t3Url) || !startT3 ? null : findT3();
    if (t3) {
      try {
        say("Starting T3 Code…");
        const started = await startT3Service(t3, t3Url, { serveLogFile: path.join(home, "logs", "t3-serve.log") });
        say(`Started T3 Code at ${t3Url}${started.method === "serve" ? " with `t3 serve` (it stops on reboot)" : ""}`);
      } catch (error) {
        say(`Warning: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (!probed.reachable) {
      say(notRunning);
    }
  }

  if (flags.tailscale) await tailscaleCommand(["on"], { restart: false });
  if (flags.tunnel) await prepareTunnel();

  if (flags.service === false) {
    // T3 Code's own background service is a systemd user unit too, so linger still matters here.
    if (process.platform === "linux" && systemdRunning()) await keepRunningAfterLogout();
    say("Settings are ready. Start Threebot with `threebot serve`.");
    if (flags.tunnel) say("The Cloudflare link starts with it; `threebot tunnel status` shows it.");
    return;
  }
  if (!serviceSupported()) fail("Background services work on macOS, Linux and Windows. Start Threebot with `threebot serve`.");
  const file = await installBackgroundService();
  say(`Installed the background service (${file})`);
  const h = await waitForHealth({ port, timeoutMs: 45000 });
  if (!h) fail(`The service started but the app doesn't answer on port ${port}. Logs: ${path.join(home, "logs", "gateway.log")}`);
  const appUrl = `http://127.0.0.1:${port}`;
  say(`\nThreebot ${h.version} is running: ${appUrl}`);
  const opened = shouldOpenBrowser({ flag: flags.open }) && await openBrowser(appUrl);
  say(opened
    ? "Opened it in your browser: connect an AI provider (Claude, Codex, Antigravity, OpenCode, etc.) and create your first Bot."
    : "Open it to finish connecting an AI provider (Claude, Codex, Antigravity, OpenCode, etc.) and create your first Bot.");
  const headless = isHeadless() || Boolean(process.env.SSH_CONNECTION);
  if (flags.tunnel) {
    const url = await waitForTunnelUrl();
    if (url) printTunnelLink(url);
  } else if (headless && !flags.tailscale) {
    say("\nNo desktop here? Open it from your computer through an SSH tunnel:");
    say(`  ssh -L ${port}:127.0.0.1:${port} ${sshTargetFrom(process.env, currentUser()) ?? "you@this-server"}`);
    say(`  then open http://127.0.0.1:${port}`);
    say("Or reach it from your phone:");
    say("  threebot tailscale on    private link for your devices (Tailscale)");
    say("  threebot up --tunnel     public HTTPS link + QR code (asks for a password)");
  }
  if (isHeadless()) {
    say("\nSign in to an AI provider from this terminal (sign-in links open on any device):");
    say("  Claude:   claude auth login");
    say("  Codex:    codex login --device-auth   (or: printenv OPENAI_API_KEY | codex login --with-api-key)");
    say("  OpenCode: opencode auth login         (paste an API key)");
  }
  if (!headless && !flags.tunnel) say("Reach it from your phone: Settings → Remote access, or `threebot tailscale on`.");
  if (process.platform === "linux") say("\nSomething off? `threebot doctor` checks memory, disk, the service, T3 Code and remote access.");
}

/**
 * Install (or reinstall) the background service. On Linux: refuse where systemd can't host it, never
 * silently turn a `sudo threebot up` into a root service, and keep it running after logout.
 */
async function installBackgroundService(): Promise<string> {
  if (process.platform === "linux") {
    if (!systemdRunning()) {
      fail("systemd isn't running on this machine (a container or WSL?). Run `threebot up --no-service`, then keep `threebot serve` running under tmux, supervisord, s6 or your container's start command.");
    }
    const sudoUser = process.env.SUDO_USER;
    if (process.getuid?.() === 0 && sudoUser && sudoUser !== "root") {
      if (!requestedScope()) fail(`You ran this with sudo. Run it as ${sudoUser} without sudo for a user service, or pass --system to run Threebot as root.`);
      // `sudo -E` (or a sudoers that keeps HOME) would make a root service own another account's files.
      let rootHome = "";
      try { rootHome = userInfo().homedir; } catch { /* no passwd entry */ }
      if (rootHome && path.resolve(homedir()) !== path.resolve(rootHome)) {
        fail(`HOME is ${homedir()}, not root's ${rootHome}: a root service would take over another account's files. Use \`sudo -i\` (or log in as root) and run it again.`);
      }
    }
  }
  const s = spec("install");
  const file = await installService(s);
  if (process.platform === "linux") await keepRunningAfterLogout();
  return file;
}

/**
 * Without linger, systemd stops a user's services (threebot.service and T3 Code's t3.service) when
 * their last SSH session closes. Turn it on when polkit allows; otherwise say loudly how to.
 */
async function keepRunningAfterLogout() {
  const user = currentUser();
  if (!user) return;
  const result = await ensureLinger(user);
  if (result.state === "enabled") say(`Turned on systemd linger for ${user}, so Threebot and T3 Code keep running after you log out.`);
  if (result.state === "denied") {
    say("");
    say("!!! WARNING: systemd will stop Threebot and T3 Code when you log out of this server.");
    say(`!!! Couldn't turn on linger for ${user}${result.error ? ` (${result.error})` : ""}. Run this once:`);
    say(`!!!   ${result.command}`);
    say("");
  }
}

async function serve() {
  process.env.THREEBOT_HOME ??= home;
  await import("./gateway.mts");
}

/** The default profile's T3 token, the way the gateway finds it, so `profile add` never sends it elsewhere. */
function primaryToken() {
  const file = settings().T3_TOKEN_FILE || tokenFile;
  return settings().T3_TOKEN || (existsSync(file) ? readFileSync(file, "utf8").trim() : undefined);
}

function notifyGatewayProfileReload(): boolean {
  if (process.platform === "win32") return false;
  const pidPath = path.join(home, "gateway.pid");
  if (!existsSync(pidPath)) return false;
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) return false;
  // A gateway that crashed leaves its PID behind, and the system may have reused it: SIGHUP ends most
  // programs, so only signal a process that is running Threebot's gateway.
  try {
    const command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (!/server[\\/](?:gateway|cli)\.m[jt]s\b/.test(command)) return false;
  } catch { return false; }
  try {
    process.kill(pid, "SIGHUP");
    return true;
  } catch {
    return false;
  }
}

async function profilesCommand(args: string[], flags: Flags) {
  const [action, id] = args;
  const port = portOf();
  if (action === "list") {
    const { entries } = profileDirectory(readProfiles(home, port), port, "personal", home);
    if (flags.json) return say(JSON.stringify(entries, null, 2));
    for (const p of entries) say(`${p.name} (${p.id}): ${p.url}${p.archived ? " · archived" : ""}`);
    return;
  }
  if (action === "status") {
    const t3Url = settings().T3_URL || "http://127.0.0.1:3773";
    const connections = await profileConnections({
      home,
      primaryPort: port,
      current: "personal",
      t3Url,
      token: primaryToken() ?? "",
    });
    // profileConnections answers for the gateway it runs in; from here, ask whether Personal's is up.
    if (connections.personal) connections.personal.gateway = (await health(port))?.ok ? "available" : "unavailable";
    if (flags.json) return say(JSON.stringify(connections, null, 2));
    for (const [profileId, conn] of Object.entries(connections)) {
      const gw = conn.gateway ?? "unknown";
      say(`${profileId}: T3=${conn.status} (${conn.url}), gateway=${gw}${conn.gatewayError ? ` (${conn.gatewayError})` : ""}`);
    }
    return;
  }
  if (action === "archive") {
    if (!id) fail("Usage: threebot profile archive <id>");
    await editProfile(home, port, id, { archived: true });
    const reloaded = notifyGatewayProfileReload();
    say(`Archived profile ${id}.${reloaded ? " Reloaded running gateway." : " Restart Threebot if it's running to apply."}`);
    return;
  }
  if (action === "restore") {
    if (!id) fail("Usage: threebot profile restore <id>");
    await editProfile(home, port, id, { archived: false });
    const reloaded = notifyGatewayProfileReload();
    say(`Restored profile ${id}.${reloaded ? " Reloaded running gateway." : " Restart Threebot if it's running to apply."}`);
    return;
  }
  if (action === "remove") {
    if (!id) fail("Usage: threebot profile remove <id>");
    // A running gateway may still be stopping this profile's, and only it can wait for that: the app's
    // Manage profiles does, so permanent deletes go there while Threebot runs.
    if ((await health(port))?.ok) fail("Threebot is running: delete the profile from Manage profiles, or stop Threebot first");
    await removeProfile(home, port, id);
    say(`Removed profile ${id}.`);
    return;
  }
  if (action === "renew-token") {
    if (!id || typeof flags["t3-token-file"] !== "string") {
      fail("Usage: threebot profile renew-token <id> --t3-token-file <file>");
    }
    const token = (await fs.readFile(flags["t3-token-file"], "utf8")).trim();
    await renewProfileToken(home, port, id, token, primaryToken());
    const reloaded = notifyGatewayProfileReload();
    say(`Renewed T3 token for ${id}.${reloaded ? " Reloaded running gateway." : " Restart Threebot if it's running to apply."}`);
    return;
  }
  if (action === "add" && flags.managed === true) {
    if (!id || typeof flags.name !== "string") {
      fail("Usage: threebot profile add <id> --name <name> --managed");
    }
    const managed = await addLocalProfile({
      home, primaryPort: port, primaryT3Url: settings().T3_URL || "http://127.0.0.1:3773",
      primaryT3SecretsDir: defaultT3SecretsDir(), primaryToken: primaryToken(),
      id, name: flags.name, color: flags.color, avatar: flags.avatar,
      managedT3: true,
    });
    const reloadedManaged = notifyGatewayProfileReload();
    say(`Added ${managed.name} with managed local T3 Code.${reloadedManaged ? " Reloaded running gateway." : " Turn on Settings → Labs → User profiles, or restart Threebot if it's already on, to open it from the profile switcher."}`);
    return;
  }
  if (action !== "add" || !id || typeof flags.name !== "string" || typeof flags.port !== "string"
      || typeof flags["t3-url"] !== "string" || typeof flags["t3-token-file"] !== "string") {
    fail("Usage: threebot profile <list|add|archive|restore|remove|renew-token|status> ...");
  }
  const token = (await fs.readFile(flags["t3-token-file"], "utf8")).trim();
  const profile = await addProfile({
    home, primaryPort: port, primaryT3Url: settings().T3_URL || "http://127.0.0.1:3773",
    primaryT3SecretsDir: defaultT3SecretsDir(), primaryToken: primaryToken(),
    id, name: flags.name, port: Number(flags.port), t3Url: flags["t3-url"], token,
    t3SecretsDir: typeof flags["t3-secrets-dir"] === "string" ? flags["t3-secrets-dir"] : undefined,
  });
  const reloaded = notifyGatewayProfileReload();
  say(`Added ${profile.name}.${reloaded ? " Reloaded running gateway." : " Turn on Settings → Labs → User profiles, or restart Threebot if it's already on, to open it from the profile switcher."}`);
}

async function status(flags: Flags) {
  const h = await health();
  const saved = await accessStore().read();
  const out = {
    version: currentVersion(), home, installed: installedRuntime(),
    service: { supported: serviceSupported(), installed: serviceSupported() && serviceInstalled(spec()) },
    gateway: h ? { running: true, version: h.version, url: `http://127.0.0.1:${portOf()}` } : { running: false },
    t3: { url: settings().T3_URL || "http://127.0.0.1:3773" },
    access: { password: Boolean(saved.password) || Boolean(envPassword()), tailscale: Boolean(saved.tailscale?.enabled), tunnel: Boolean(saved.tunnel?.enabled) },
  };
  if (flags.json) return say(JSON.stringify(out, null, 2));
  say(`Threebot ${out.version}${out.installed ? "" : " (source checkout)"}`);
  say(`Data:      ${home}`);
  say(`Service:   ${!out.service.supported ? "not supported here" : out.service.installed ? "installed" : "not installed"}`);
  say(`Gateway:   ${h ? `running ${h.version} at ${out.gateway.url}` : "not running"}`);
  say(`T3 Code:   ${out.t3.url}`);
  say(`Password:  ${out.access.password ? "set" : "none"}`);
  say(`Tailscale: ${out.access.tailscale ? `on${saved.tailscale!.httpsPort ? ` (HTTPS port ${saved.tailscale!.httpsPort})` : ""}` : "off"}`);
  const tunnelUrl = await fs.readFile(path.join(appDirOf(), "tunnel-url"), "utf8").catch(() => "");
  const tunnelState = tunnelUrl.trim() ? ` ${tunnelUrl.trim()}` : saved.tunnel?.error ? " (not running)" : "";
  say(`Cloudflare: ${out.access.tunnel ? `on${tunnelState}` : "off"}`);
}

async function update(flags: Flags, rest: string[]) {
  const from = currentVersion();
  const fromChannel = channelFor(from);
  // An update (not --check) writes its failures to logs/update.log, the same whoever started it.
  const stop: (message: string) => never = (message) => { if (!flags.check) updateLogger(home, { print: null })(`Update failed: ${message}`); fail(message); };
  let explicitChannel: ReleaseChannel | null = null;
  if ("channel" in flags) {
    try { explicitChannel = parseReleaseChannel(flags.channel); }
    catch (error) { stop(error instanceof Error ? error.message : String(error)); }
  } else if (flags.nightly || flags.preview) {
    explicitChannel = "nightly";
  }
  const channel: ReleaseChannel = explicitChannel ?? (rest[0] ? channelFor(rest[0]) : fromChannel);
  const switchingChannel = explicitChannel !== null && explicitChannel !== fromChannel;
  const release = await findRelease({ version: rest[0], channel }).catch((error) => stop(error instanceof Error ? error.message : String(error)));
  if (!release) stop(rest[0] ? `There is no release ${rest[0]}.` : `There are no ${channel} releases yet.`);
  const cmp = compareVersions(release.version, from);
  const newer = cmp > 0;
  const available = newer || (switchingChannel && release.version !== from);
  if (flags.check) {
    return say(available
      ? `Threebot ${release.version} is available on the ${channel} channel (you have ${from}). ${release.url}`
      : `Threebot ${from} is up to date (${channel} channel).`);
  }
  if (!installedRuntime()) fail("This copy runs from a source checkout. Update it with `git pull && npm run setup`, or install a release with the installer.");
  if (!available && !rest[0]) return say(`Threebot ${from} is up to date.`);
  if (cmp < 0 && !flags["allow-downgrade"] && !switchingChannel) fail(`${release.version} is older than ${from}. Pass --allow-downgrade to go back anyway.`);

  // From here on every step is also written there; keep that log from growing without bound first.
  await rotateLogIfNeeded(updateLogFile(home)).catch(() => {});
  const log = updateLogger(home);
  log(`Updating Threebot ${from} → ${release.version}`);
  try {
    const dir = await installRelease(release, { home, log });
    const managed = serviceSupported() && serviceInstalled(spec());
    if (managed && !(await confirm(`Restart Threebot to switch from ${from} to ${release.version}? Running Bot turns keep going in T3 Code.`, flags.yes))) {
      stop("Not restarted. Run `threebot update --yes` to switch.");
    }
    if (!managed) {
      await activate(dir, home);
      log(`Switched to ${release.version}`);
      log(`Installed ${release.version}. Restart Threebot (\`threebot serve\`) to use it.`);
      return;
    }
    // Swap `current` (a junction on Windows), restart, and put the old version back if the new one never answers.
    const result = await switchVersion(dir, {
      home,
      version: release.version,
      log,
      restart: () => restartService(spec()),
      healthy: async (version) => Boolean(await waitForHealth(version ? { version, timeoutMs: 90000 } : { timeoutMs: 60000 })),
    });
    if (result.ok) {
      log(`Threebot ${release.version} is running.${result.removed.length ? ` Removed ${result.removed.join(", ")}.` : ""}`);
      return;
    }
    stop(`${release.version} didn't start, so Threebot went back to ${path.basename(result.back)}${result.backHealthy ? "" : ", which isn't answering either"}. Logs: ${path.join(home, "logs", "gateway.log")}`);
  } catch (error) {
    if (error instanceof CliError) throw error;
    stop(error instanceof Error ? error.message : String(error));
  }
}

async function rollbackCommand() {
  const back = await rollback(home);
  if (serviceSupported() && serviceInstalled(spec())) await restartService(spec());
  say(`Switched back to ${path.basename(back)}.`);
}

async function serviceCommand([action = "status"]: string[]) {
  if (!["install", "uninstall", "restart", "status"].includes(action)) fail(`Unknown service action: ${action}`);
  if (action === "install") return say(`Installed ${await installBackgroundService()}`);
  const s = spec();
  if (action === "uninstall") { await uninstallService(s); return say("Removed the background service. Your Bots and settings are kept."); }
  if (action === "restart") { await restartService(s); return say("Restarted."); }
  if (!serviceInstalled(s)) return say("Not installed. Run `threebot up`.");
  const active = await serviceActiveState(s);
  const kind = process.platform === "linux" ? (s.scope === "system" ? "system unit" : "user unit") : "";
  say(`Installed (${s.cli})`);
  say(`Unit:   ${[kind, serviceFile(s)].filter(Boolean).join(" ")}${active ? `, ${active}` : ""}`);
}

async function restartIfManaged() {
  if (serviceSupported() && serviceInstalled(spec())) { await restartService(spec()); await waitForHealth({ timeoutMs: 45000 }); return true; }
  say("Restart Threebot for this to take effect.");
  return false;
}

async function tailscaleCommand([action = "status"]: string[], { restart = true }: { restart?: boolean } = {}) {
  const store = accessStore();
  const ts = createTailscale();
  const state = await ts.status();
  const saved = (await store.read()).tailscale;
  if (action === "status") {
    if (!state.installed) return say("Tailscale isn't installed. Get it at https://tailscale.com/download");
    say(`Tailscale: ${state.state}${state.dnsName ? ` as ${state.dnsName}` : ""}`);
    return say(saved?.enabled && state.dnsName ? `Threebot: ${tailnetUrl(state.dnsName, saved.httpsPort)}` : "Threebot: not served. Run `threebot tailscale on`.");
  }
  if (action === "off") {
    // Only remove the route if it still points at Threebot's listener.
    if (saved?.httpsPort && serveOwner(await ts.serveConfig(), saved.httpsPort) === `http://127.0.0.1:${saved.port}`) await ts.unserve(saved.httpsPort).catch(() => {});
    await store.update({ tailscale: { ...saved, enabled: false } });
    say("Tailscale link off.");
    if (restart) await restartIfManaged();
    return;
  }
  if (action !== "on") fail(`Unknown tailscale action: ${action}`);
  if (!state.installed) fail("Install Tailscale first: https://tailscale.com/download");
  if (!state.running) fail(state.authUrl ? `Sign in to Tailscale: ${state.authUrl}` : "Start Tailscale and sign in (`tailscale up`), then try again.");
  if (!state.https) fail("Turn on HTTPS certificates for your tailnet at https://login.tailscale.com/admin/dns, then try again.");
  const port = saved?.port || portOf() + 1;
  const localUrl = `http://127.0.0.1:${port}`;
  const pick = pickServePort(await ts.serveConfig(), localUrl);
  if (!pick) fail("Every HTTPS port Threebot tries is already used by Tailscale Serve.");
  if (!pick.ours) await ts.serve(pick.port, localUrl);
  await store.update({ tailscale: { enabled: true, port, httpsPort: pick.port, users: [state.login!.toLowerCase()] } });
  say(`Threebot on your tailnet: ${tailnetUrl(state.dnsName!, pick.port)} (only ${state.login})`);
  if (restart) await restartIfManaged();
}

const tunnelUrlFile = () => path.join(appDirOf(), "tunnel-url");
/** What the gateway last said on disk, past this process's cached copy of access.json. */
const accessOnDisk = async () =>
  fs.readFile(path.join(appDirOf(), "access.json"), "utf8").then((text) => JSON.parse(text) as AccessState).catch(() => null);

/** A password (a quick tunnel is public), cloudflared, and the tunnel switched on for the next gateway start. */
async function prepareTunnel() {
  const saved = await accessStore().read();
  if (!saved.password && !envPassword()) {
    if (!process.stdin.isTTY) fail("A Cloudflare link is public, so it needs a password first. Set one with `threebot password` (it reads from stdin too), then run this again.");
    say("A Cloudflare link is public: set the password the app will ask for.");
    await setPassword();
  }
  if (!findCloudflared(home)) { say("Downloading cloudflared"); await installCloudflared(home); }
  await accessStore().update({ tunnel: { enabled: true } });
  // Drop any leftover link before the gateway (re)starts, so a later poll can't print the previous process's URL.
  await fs.rm(tunnelUrlFile(), { force: true });
}

/** Wait for the gateway to publish the quick tunnel's URL; null (with a hint) if it takes too long. */
async function waitForTunnelUrl(seconds = 45): Promise<string | null> {
  for (let i = 0; i < seconds; i++) {
    const url = (await fs.readFile(tunnelUrlFile(), "utf8").catch(() => "")).trim();
    if (url) return url;
    const failure = (await accessOnDisk())?.tunnel?.error;
    if (failure) fail(`The Cloudflare link didn't start: ${failure}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  say("The tunnel is starting; `threebot tunnel status` shows the link.");
  return null;
}

/** The link, and in a terminal a QR code to open it on a phone straight from an SSH session. */
function printTunnelLink(url: string) {
  say(`\nCloudflare link: ${url}`);
  if (process.stdout.isTTY) {
    try {
      say("Scan it with your phone's camera:\n");
      say(terminalQr(url, { color: !process.env.NO_COLOR }));
      say("");
    } catch { /* a URL too long for a terminal QR code: the link above is enough */ }
  }
  say("Sign in with your password. The link changes when Threebot restarts: `threebot tunnel status` shows the current one.");
}

async function tunnelCommand([action = "status"]: string[]) {
  const store = accessStore();
  const saved = await store.read();
  const onDisk = accessOnDisk;
  if (action === "status") {
    if (!saved.tunnel?.enabled) return say("Cloudflare link: off");
    const url = await fs.readFile(path.join(appDirOf(), "tunnel-url"), "utf8").catch(() => "");
    if (url.trim()) return say(`Cloudflare link: ${url.trim()}`);
    // A failed start is reported as one: the old link is gone, and it is not coming back on its own.
    const failure = saved.tunnel.error ?? (await onDisk())?.tunnel?.error;
    return say(failure ? `Cloudflare link: not running — ${failure}` : "Cloudflare link: starting…");
  }
  if (action === "off") {
    await store.update({ tunnel: { enabled: false } });
    await fs.rm(path.join(appDirOf(), "tunnel-url"), { force: true });
    say("Cloudflare link off.");
    return void (await restartIfManaged());
  }
  if (action !== "on") fail(`Unknown tunnel action: ${action}`);
  if (!saved.password && !envPassword()) fail("A Cloudflare link is public. Set a password first with `threebot password`.");
  await prepareTunnel();
  if (!(await restartIfManaged())) return;
  const url = await waitForTunnelUrl();
  if (url) printTunnelLink(url);
}

/** Ask for a new password (terminal or stdin), store its hash and sign every device out. */
async function setPassword() {
  const first = await ask("New password: ", { secret: true });
  if (first.length < MIN_PASSWORD) fail(`Use at least ${MIN_PASSWORD} characters.`);
  if (process.stdin.isTTY && (await ask("Again: ", { secret: true })) !== first) fail("The passwords don't match.");
  await accessStore().update({ password: await hashPassword(first) });
  // A new session secret signs out every device that signed in before.
  await fs.mkdir(appDirOf(), { recursive: true });
  await fs.writeFile(path.join(appDirOf(), "session-secret"), randomBytes(32).toString("hex"), { mode: 0o600 });
  say("Password set. Every device signs in again with it.");
}

async function passwordCommand() {
  await setPassword();
  await restartIfManaged();
}

async function doctorCommand() {
  const report = await runDoctor({
    home,
    port: portOf(),
    t3Url: settings().T3_URL || "http://127.0.0.1:3773",
    host: settings().HOST || "127.0.0.1",
    spec: spec(),
    appDir: appDirOf(),
    bridgePath: path.join(here, BRIDGE_FILE),
    botPasswordSet: Boolean(envPassword()),
    cfAccess: Boolean(process.env.CF_ACCESS_TEAM_DOMAIN && process.env.CF_ACCESS_AUD),
    user: currentUser(),
  });
  say(flags.json ? JSON.stringify(report, null, 2) : formatDoctor(report, { color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR }));
  if (!report.ok) process.exitCode = 1;
}

async function bridgeCommand(args: string[]) {
  const action = args[0] ?? "status";
  if (!["install", "uninstall", "status"].includes(action)) fail(`Unknown bridge action: ${action}`);
  const bridgePath = path.join(here, BRIDGE_FILE);
  if (action !== "status" && !existsSync(bridgePath)) fail(`The bridge is missing: ${bridgePath}`);
  const options = { bridgePath };
  const result = action === "install" ? await installAntigravityBridge(options)
    : action === "uninstall" ? await uninstallAntigravityBridge(options)
      : { changed: false, status: await antigravityBridgeStatus(options), backup: null };
  if (flags.json) return say(JSON.stringify({ action, ...result }, null, 2));
  const { status } = result;
  say(`Antigravity config: ${status.configPath}`);
  say(`Bridge: ${status.bridgePath}`);
  for (const line of antigravityBridgeStatusLines(status)) say(line);
  if (status.otherServers.length) say(`Other MCP servers kept: ${status.otherServers.join(", ")}`);
  if (result.backup) say(`Backup: ${result.backup}`);
  if (action === "install" && result.changed) say("Restart Antigravity or start a new T3 thread to load it.");
}

// Every command reads THREEBOT_HOME/.env, without overriding the real environment.
for (const [k, v] of Object.entries(readEnvFile())) if (process.env[k] === undefined) process.env[k] = v;
const { flags, rest } = parseArgs(process.argv.slice(2));
const [command, ...args] = rest;
try {
  if (flags.version || command === "version") say(currentVersion());
  else if (!command || flags.help || command === "help") say(HELP);
  else if (command === "up") await up(flags);
  else if (command === "serve") await serve();
  else if (command === "profile") await profilesCommand(args, flags);
  else if (command === "status") await status(flags);
  else if (command === "update") await update(flags, args);
  else if (command === "rollback") await rollbackCommand();
  else if (command === "service") await serviceCommand(args);
  else if (command === "tailscale") await tailscaleCommand(args);
  else if (command === "tunnel") await tunnelCommand(args);
  else if (command === "bridge") await bridgeCommand(args);
  else if (command === "password") await passwordCommand();
  else if (command === "doctor") await doctorCommand();
  else fail(`Unknown command: ${command}. Run \`threebot help\`.`);
} catch (error) {
  const code = error instanceof CliError ? error.code : 1;
  process.stderr.write(`threebot: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = code;
}
