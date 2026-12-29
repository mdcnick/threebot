import assert from "node:assert/strict";
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureLinger, gatewayNodeArgs, launchdPlist, lingerState, quoteUnit, resolveServiceScope, parseWindowsRunner, restartService, serviceActiveState, serviceFile, serviceSpec, stableNode, startWindowsGateway, stopWindowsGateway, systemdUnit, uninstallService, windowsPidPath, windowsRunnerPath, windowsEnv, windowsRunnerScript, type ServiceSpec } from "./service.mts";

const spec = serviceSpec({ node: "/usr/bin/node", cli: "/home/me/.threebot/runtime/current/server/cli.mjs", home: "/home/me/.threebot", pathEnv: "/opt/bin:/usr/bin", nodeArgs: [] });

test("the launchd agent runs `serve` from the current link and keeps the user's PATH", () => {
  const plist = launchdPlist(spec);
  assert.match(plist, /<string>tools\.threebot\.gateway<\/string>/);
  assert.match(plist, /<string>\/usr\/bin\/node<\/string>\s*<string>\/home\/me\/\.threebot\/runtime\/current\/server\/cli\.mjs<\/string>\s*<string>serve<\/string>/);
  assert.match(plist, new RegExp(`<key>PATH</key><string>/usr/bin${path.delimiter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/opt/bin`));
  assert.match(plist, /<key>THREEBOT_SERVICE<\/key><string>1<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
});

test("values are escaped in the plist and quoted in the systemd unit", () => {
  const odd = serviceSpec({ node: "/usr/bin/node", cli: "/Users/A & B/cli.mjs", home: "/Users/A & B/.threebot", pathEnv: "", nodeArgs: [] });
  assert.match(launchdPlist(odd), /A &amp; B/);
  const unit = systemdUnit(odd);
  assert.match(unit, /^ExecStart=\/usr\/bin\/node "\/Users\/A & B\/cli\.mjs" serve$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test("the service uses the PATH entry for node, not the versioned folder it points into", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-node-"));
  const cellar = path.join(dir, "Cellar", "node", "26.0.0", "bin");
  mkdirSync(cellar, { recursive: true });
  writeFileSync(path.join(cellar, "node"), "#!/bin/sh\n");
  chmodSync(path.join(cellar, "node"), 0o755);
  if (process.platform === "win32") {
    // Directory junctions exercise realpath resolution without requiring Developer Mode.
    symlinkSync(cellar, path.join(dir, "bin"), "junction");
  } else {
    mkdirSync(path.join(dir, "bin"));
    symlinkSync(path.join(cellar, "node"), path.join(dir, "bin", "node"));
  }
  assert.equal(stableNode(path.join(cellar, "node"), `/nowhere${path.delimiter}${path.join(dir, "bin")}`), path.join(dir, "bin", "node"));
  assert.equal(stableNode(path.join(cellar, "node"), "/nowhere"), path.join(cellar, "node"));
});


test("Windows restart stops only the gateway, preserving its updater child", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "tb-stop-"));
  const service = serviceSpec({ node: process.execPath, cli: path.join(home, "cli.mjs"), home });
  writeFileSync(path.join(home, "gateway.pid"), "12345");
  const calls: { command: string; args: string[] }[] = [];
  await stopWindowsGateway(service, async (command, args) => { calls.push({ command, args }); return ""; });
  assert.deepEqual(calls, [{ command: "taskkill", args: ["/PID", "12345", "/F"] }]);
});

const windowsOnly = { skip: process.platform !== "win32" };
const releaseModule = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "release.mts")).href;
const readPid = (file: string) => { try { return Number(readFileSync(file, "utf8").trim()) || null; } catch { return null; } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitFor<T>(what: string, read: () => T | null | false, timeoutMs = 10000): Promise<T> {
  for (const deadline = Date.now() + timeoutMs; ; await new Promise((r) => setTimeout(r, 100))) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
  }
}
const installedFlag = "--max-old-space-size=256";
const installedPathDir = "C:\\tb-installed-path";
// A quoted PATH entry, as Windows PATHs often have; cmd.exe keeps the quotes.
const quotedPathEntry = "\"C:\\Program Files\\TB Example Tools\"";

test("the Windows runner is read back as the launch it installs, and anything else is left to cmd.exe", () => {
  const installed = serviceSpec({ node: "C:\\Program Files\\nodejs\\node.exe", cli: "C:\\Users\\A & B\\.threebot\\runtime\\current\\server\\cli.mjs", home: "C:\\Users\\A & B\\.threebot", pathEnv: "C:\\bin", nodeArgs: [installedFlag] });
  assert.deepEqual(parseWindowsRunner(windowsRunnerScript(installed)), {
    node: installed.node, args: [installedFlag, installed.cli, "serve"], env: installed.env, log: installed.log,
  });
  // Each line expands as cmd.exe expands a batch file: a PATH often holds an unexpanded %VAR% entry.
  const runner = windowsRunnerScript(serviceSpec({ node: "C:\\node.exe", cli: "C:\\cli.mjs", home: "C:\\h", pathEnv: "", nodeArgs: [] }))
    .replace("setlocal\r\n", "setlocal\r\nset \"PATH=%TB_DIR%\\bin;%tb_unset%;C:\\100%%\"\r\nset \"TB_NEXT=%path%\"\r\n");
  const expanded = parseWindowsRunner(runner, { TB_DIR: "C:\\x" })!;
  assert.equal(expanded.env.TB_NEXT, "C:\\x\\bin;;C:\\100%");
  for (const odd of ["%~dp0", "%1", "%PATH:a=b%", "100%"]) {
    assert.equal(parseWindowsRunner(windowsRunnerScript(installed).replace("setlocal\r\n", `setlocal\r\nset "FOO=${odd}"\r\n`)), null, odd);
  }
  // cmd.exe's own %CD% (and the like) is never guessed at, unless a variable of that name is set.
  const cd = windowsRunnerScript(installed).replace("setlocal\r\n", "setlocal\r\nset \"FOO=%CD%\\x\"\r\n");
  assert.equal(parseWindowsRunner(cd, {}), null);
  assert.equal(parseWindowsRunner(cd, { cd: "C:\\set" })!.env.FOO, "C:\\set\\x");
  // `set "CD="` deletes CD in cmd.exe, restoring dynamic %CD% expansion; %__CD__% and %__APPDIR__% are always dynamic.
  const cdDeleted = windowsRunnerScript(installed).replace("setlocal\r\n", "setlocal\r\nset \"CD=\"\r\nset \"FOO=%CD%\\x\"\r\n");
  assert.equal(parseWindowsRunner(cdDeleted, { CD: "C:\\set" }), null);
  const unsetFoo = parseWindowsRunner(windowsRunnerScript(installed).replace("setlocal\r\n", "setlocal\r\nset \"FOO=\"\r\n"), { FOO: "1" })!;
  assert.equal("FOO" in windowsEnv({ FOO: "1", KEEP: "2" }, unsetFoo.env), false);
  for (const alwaysDynamic of ["__CD__", "__APPDIR__"]) {
    const dyn = windowsRunnerScript(installed).replace("setlocal\r\n", `setlocal\r\nset "FOO=%${alwaysDynamic}%"\r\n`);
    assert.equal(parseWindowsRunner(dyn, { [alwaysDynamic]: "C:\\set" }), null, alwaysDynamic);
  }
  // Unquoted node arguments with cmd.exe shell metacharacters (such as ^ escapes) are left to cmd.exe.
  const escapedArg = serviceSpec({ node: "C:\\node.exe", cli: "C:\\cli.mjs", home: "C:\\h", pathEnv: "C:\\bin", nodeArgs: ["--no-^warnings"] });
  assert.equal(parseWindowsRunner(windowsRunnerScript(escapedArg), {}), null);
  // set "NAME=VALUE" runs to the last quote: quoted PATH entries keep their quotes, as cmd.exe keeps them.
  const quoted = serviceSpec({ node: "C:\\node.exe", cli: "C:\\cli.mjs", home: "C:\\h", pathEnv: `C:\\a;${quotedPathEntry};"C:\\Program Files (x86)\\Y";C:\\b`, nodeArgs: [] });
  assert.equal(parseWindowsRunner(windowsRunnerScript(quoted), {})!.env.PATH, quoted.env.PATH);
  // ...but & | < > ^ that a quote inside leaves unquoted would split or change the line in cmd.exe.
  for (const entry of ['"C:\\A & B"', '"C:\\x^y"', '"C:\\a>b"']) {
    const odd = serviceSpec({ node: "C:\\node.exe", cli: "C:\\cli.mjs", home: "C:\\h", pathEnv: `C:\\a;${entry};C:\\b`, nodeArgs: [] });
    assert.equal(parseWindowsRunner(windowsRunnerScript(odd), {}), null, entry);
  }
  // A runner that sets Path (any case) replaces PATH, as it does for cmd.exe; later sets replace earlier ones.
  const mixed = parseWindowsRunner(windowsRunnerScript(installed).replace("set \"PATH=", "set \"Path="), {})!;
  assert.deepEqual(windowsEnv({ PATH: "C:\\invoker", Other: "1" }, mixed.env), { Other: "1", ...mixed.env });
  assert.deepEqual(Object.keys(windowsEnv({ Path: "C:\\invoker" }, { PATH: "C:\\x" })), ["PATH"]);
  assert.equal(parseWindowsRunner(windowsRunnerScript(installed).replace(" serve >>", " serve --verbose >>")), null);
  assert.equal(parseWindowsRunner("@echo off\r\nnode cli.mjs serve\r\n"), null);
});

/**
 * A stand-in for `threebot serve` on Windows, installed the way `threebot up` installs it (with a heap
 * flag and its own PATH). It records how it was started, says whether its output is a console, starts a
 * background updater through startUpdater (as Settings > Updates does) and records its pid where
 * stopWindowsGateway looks. Every process it leaves behind, and its folder, go when the test ends.
 */
function fakeWindowsGateway(t: TestContext) {
  const home = mkdtempSync(path.join(tmpdir(), "tb-wingw-"));
  const cli = path.join(home, "gateway.mjs");
  const updater = path.join(home, "updater.mjs");
  writeFileSync(updater, "setTimeout(() => {}, 60000);\n");
  writeFileSync(cli, [
    `import { writeFileSync } from "node:fs";`,
    `import { startUpdater } from ${JSON.stringify(releaseModule)};`,
    `const home = process.env.THREEBOT_HOME;`,
    `writeFileSync(home + "/seen-" + process.pid + ".json", JSON.stringify({ execArgv: process.execArgv, cli: process.argv[1], path: process.env.PATH, foo: process.env.TB_TEST_FOO }));`,
    `console.log("gateway " + process.pid + " stdout is a console: " + Boolean(process.stdout.isTTY));`,
    `console.error("gateway " + process.pid + " wrote to stderr");`,
    `const updater = startUpdater("0.0.0", { cli: ${JSON.stringify(updater)}, platform: "win32" });`,
    `writeFileSync(home + "/updater-" + process.pid + ".pid", String(updater.pid));`,
    `writeFileSync(home + "/gateway.pid", String(process.pid));`,
    `setTimeout(() => {}, 60000);`,
    "",
  ].join("\n"));
  const service = serviceSpec({ node: process.execPath, cli, home, pathEnv: `${installedPathDir};${quotedPathEntry};%THREEBOT_HOME%\\expanded;C:\\Windows\\System32`, nodeArgs: [installedFlag] });
  // What `threebot up` leaves behind: the logs folder, and the script the Startup shortcut runs at logon.
  mkdirSync(path.dirname(service.log), { recursive: true });
  writeFileSync(windowsRunnerPath(service), windowsRunnerScript(service));
  const pids = new Set<number>();
  t.after(async () => {
    for (const name of readdirSync(home)) if (name.endsWith(".pid")) pids.add(readPid(path.join(home, name)) ?? 0);
    for (const pid of pids) if (pid > 0) try { process.kill(pid); } catch { /* already gone */ }
    if (existsSync(service.log)) chmodSync(service.log, 0o666);
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
  });
  // Read back, not left to cmd.exe: these tests run the gateway the direct way.
  assert.ok(parseWindowsRunner(windowsRunnerScript(service), windowsEnv(process.env, service.env)));
  const start = async (by: ServiceSpec = service, how: "start" | "restart" = "start") => {
    if (how === "restart") await restartService(by, { platform: "win32" }); else await startWindowsGateway(by);
    const pid = await waitFor("gateway.pid", () => readPid(windowsPidPath(service)));
    pids.add(pid);
    return pid;
  };
  const log = () => (existsSync(service.log) ? readFileSync(service.log, "utf8") : "");
  const seen = (pid: number) => JSON.parse(readFileSync(path.join(home, `seen-${pid}.json`), "utf8"));
  return { service, start, log, seen, pids };
}

test("the Windows gateway's stdout and stderr go to gateway.log, not a hidden console", windowsOnly, async (t) => {
  const { start, log } = fakeWindowsGateway(t);
  const gateway = await start();
  const text = await waitFor("the gateway's output in gateway.log", () => log().includes(`gateway ${gateway} wrote to stderr`) && log());
  assert.match(text, new RegExp(`gateway ${gateway} stdout is a console: false`));
});

test("a Windows restart works while the updater the stopped gateway started is still running", windowsOnly, async (t) => {
  const { service, start, log, pids } = fakeWindowsGateway(t);
  const first = await start();
  const updater = await waitFor("the updater", () => readPid(path.join(service.home, `updater-${first}.pid`)));
  pids.add(updater);
  await stopWindowsGateway(service);
  await waitFor("the first gateway to exit", () => !alive(first));
  assert.ok(alive(updater), "the updater outlives the gateway it was started from");
  // Nothing the updater inherited from the old gateway keeps the log locked.
  closeSync(openSync(service.log, "a"));
  const second = await start();
  assert.notEqual(second, first);
  const text = await waitFor("the new gateway's output", () => log().includes(`gateway ${second} wrote to stderr`) && log());
  assert.match(text, new RegExp(`gateway ${first} wrote to stderr[\\s\\S]*gateway ${second} stdout is a console: false`));
});

test("a Windows restart runs the installed gateway, whichever CLI asks for it", windowsOnly, async (t) => {
  const { service, start, seen } = fakeWindowsGateway(t);
  const first = await start();
  // Another CLI (a source checkout, a shell without the heap flag) asks for the restart.
  const invoker = serviceSpec({ node: path.join(service.home, "missing", "node.exe"), cli: path.join(service.home, "other-cli.mjs"), home: service.home, pathEnv: "C:\\tb-invoker-path", nodeArgs: [] });
  const second = await start(invoker, "restart");
  assert.notEqual(second, first);
  const got = seen(second);
  assert.deepEqual(got.execArgv, [installedFlag]);
  assert.equal(got.cli, service.cli);
  const entries = got.path.split(";");
  assert.ok(entries.includes(installedPathDir));
  assert.ok(entries.includes(quotedPathEntry), "a quoted entry keeps its quotes, as cmd.exe passes it");
  assert.ok(entries.includes(path.join(service.home, "expanded")), "%THREEBOT_HOME%\\expanded is expanded, as cmd.exe does");
  assert.ok(!got.path.includes("tb-invoker-path"));

  // A runner that sets Path, not PATH, still replaces the invoking CLI's PATH.
  const runner = windowsRunnerPath(service);
  writeFileSync(runner, readFileSync(runner, "utf8").replace("set \"PATH=", "set \"Path="));
  const third = await start(invoker, "restart");
  assert.ok(seen(third).path.split(";").includes(installedPathDir));
  assert.ok(!seen(third).path.includes("tb-invoker-path"));
});

test("a relative log path in the Windows runner is relative to the home folder, as it was for cmd.exe", windowsOnly, async (t) => {
  const { service, start } = fakeWindowsGateway(t);
  const runner = windowsRunnerPath(service);
  const name = `relative-${process.pid}.log`;
  writeFileSync(runner, readFileSync(runner, "utf8").replace(`>> "${service.log}"`, `>> "logs\\${name}"`));
  assert.notEqual(path.resolve(service.home), process.cwd());
  const gateway = await start();
  const file = path.join(service.home, "logs", name);
  await waitFor("the gateway's output in the relative log", () => existsSync(file) && readFileSync(file, "utf8").includes(`gateway ${gateway} wrote to stderr`));
  assert.equal(existsSync(path.resolve("logs", name)), false);
});

test("a Windows restart or start without an installed runner fails before stopping anything", windowsOnly, async (t) => {
  const { service, start } = fakeWindowsGateway(t);
  const gateway = await start();
  rmSync(windowsRunnerPath(service));
  await assert.rejects(restartService(service, { platform: "win32" }), /runner script is missing/);
  await assert.rejects(startWindowsGateway(service), /runner script is missing/);
  assert.ok(alive(gateway), "the running gateway was left alone");
  assert.equal(readPid(windowsPidPath(service)), gateway);
});

test("a hand-edited Windows runner still runs as it is, through cmd.exe", windowsOnly, async (t) => {
  const { service, start, seen } = fakeWindowsGateway(t);
  const runner = windowsRunnerPath(service);
  writeFileSync(runner, readFileSync(runner, "utf8").replace("setlocal\r\n", "setlocal\r\nset \"TB_TEST_FOO=%~dp0\"\r\n"));
  assert.equal(seen(await start()).foo, service.home + "\\");
});

test("a Windows start reports a gateway that can't be started instead of claiming it started", windowsOnly, async (t) => {
  const { service } = fakeWindowsGateway(t);
  const broken = serviceSpec({ node: path.join(service.home, "missing", "node.exe"), cli: service.cli, home: service.home, pathEnv: installedPathDir, nodeArgs: [] });
  writeFileSync(windowsRunnerPath(service), windowsRunnerScript(broken));
  await assert.rejects(startWindowsGateway(service), /Couldn't start the Threebot gateway: spawn .*ENOENT/);
});

test("a read-only gateway.log never keeps the Windows gateway from starting", windowsOnly, async (t) => {
  const { service, start } = fakeWindowsGateway(t);
  writeFileSync(service.log, "before\n");
  chmodSync(service.log, 0o444);
  assert.throws(() => closeSync(openSync(service.log, "a")), { code: "EPERM" });
  assert.ok(alive(await start()));
  assert.equal(readFileSync(service.log, "utf8"), "before\n");
});

test("a Windows start waits for a gateway.log another process holds, and starts anyway if it stays held", windowsOnly, async (t) => {
  const { service, start, log } = fakeWindowsGateway(t);
  // libuv's UV_FS_O_EXLOCK (fs.constants leaves it out on Windows): the log opened shared with no one.
  const exclusive = constants.O_RDWR | constants.O_CREAT | 0x10000000;
  const held = openSync(service.log, exclusive);
  assert.throws(() => closeSync(openSync(service.log, "a")), { code: "EBUSY" });
  setTimeout(() => closeSync(held), 500);
  const gateway = await start();
  await waitFor("the gateway's output", () => log().includes(`gateway ${gateway} wrote to stderr`));

  await stopWindowsGateway(service);
  await waitFor("the gateway to exit", () => !alive(gateway));
  const forever = openSync(service.log, exclusive);
  try {
    assert.ok(alive(await start()));
  } finally {
    closeSync(forever);
  }
});

type Call = { command: string; args: string[] };
const recorder = (answers: Record<string, string | Error> = {}) => {
  const calls: Call[] = [];
  const exec = async (command: string, args: string[]) => {
    calls.push({ command, args });
    const answer = answers[[command, ...args].join(" ")];
    if (answer instanceof Error) throw answer;
    return answer ?? "";
  };
  return { calls, exec, lines: () => calls.map((c) => [c.command, ...c.args].join(" ")) };
};

test("the systemd unit survives an unattended server: no start limit, a clean stop, every directive valid in --user", () => {
  const unit = systemdUnit(spec);
  assert.match(unit, /^\[Unit\][\s\S]*^StartLimitIntervalSec=0$[\s\S]*^\[Service\]/m);
  assert.match(unit, /^KillMode=control-group$/m);
  assert.match(unit, /^TimeoutStopSec=20$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
  // Root-only directives never appear in a unit an unprivileged user manager loads.
  assert.doesNotMatch(unit, /OOMScoreAdjust=-|^User=|Wants=network-online/m);
  assert.ok(unit.split("\n").includes(`StandardOutput=append:${spec.log}`));
});

test("a root system unit runs as that account, waits for the network and starts with the machine", () => {
  const system = serviceSpec({ node: "/usr/bin/node", cli: "/root/.threebot/runtime/current/server/cli.mjs", home: "/root/.threebot", scope: "system", user: "root", uid: 0, nodeArgs: [] });
  const unit = systemdUnit(system);
  assert.match(unit, /^User=root$/m);
  assert.match(unit, /^Wants=network-online\.target$/m);
  assert.match(unit, /^WantedBy=multi-user\.target$/m);
  assert.match(unit, /^Environment=XDG_RUNTIME_DIR=\/run\/user\/0$/m);
  assert.match(unit, /^Environment=THREEBOT_SERVICE_SCOPE=system$/m);
  assert.match(unit, /^StartLimitIntervalSec=0$/m);
  assert.equal(serviceFile(system, "linux"), "/etc/systemd/system/threebot.service");
});

test("unit values can't inject directives, and specifiers and $ are escaped", () => {
  assert.throws(() => quoteUnit("/tmp/x\nExecStartPre=/bin/sh -c evil"), /line break/);
  assert.throws(() => systemdUnit(serviceSpec({ node: "/usr/bin/node", cli: "/a\nb/cli.mjs", home: "/h", nodeArgs: [] })), /line break/);
  assert.equal(quoteUnit("/home/100%/x"), "/home/100%%/x");
  const unit = systemdUnit(serviceSpec({ node: "/usr/bin/node", cli: "/opt/$HOME/cli.mjs", home: "/h", nodeArgs: [] }));
  assert.match(unit, /^ExecStart=\/usr\/bin\/node \/opt\/\$\$HOME\/cli\.mjs serve$/m);
  assert.throws(() => systemdUnit(serviceSpec({ node: "/usr/bin/node", cli: "/c.mjs", home: "/h\n[Service]", nodeArgs: [] })), /line break|working directory|log path/);
  // WorkingDirectory= is never quoted: systemd wouldn't unquote it.
  assert.match(systemdUnit(serviceSpec({ node: "/usr/bin/node", cli: "/c.mjs", home: "/srv/o'neil 1/.threebot", nodeArgs: [] })), /^WorkingDirectory=\/srv\/o'neil 1\/\.threebot$/m);
  assert.throws(() => systemdUnit(serviceSpec({ node: "/usr/bin/node", cli: "/c.mjs", home: "/h", scope: "system", user: "root\nExecStartPre=/x", uid: 0, nodeArgs: [] })), /system service/);
});

test("low-memory Linux hosts cap the gateway's heap on its command line, not in NODE_OPTIONS", () => {
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 2 * 1024 ** 3, env: {} }), ["--max-old-space-size=384"]);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 4 * 1024 ** 3, env: {} }), ["--max-old-space-size=512"]);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 8 * 1024 ** 3, env: {} }), []);
  assert.deepEqual(gatewayNodeArgs({ platform: "darwin", totalMem: 2 * 1024 ** 3, env: {} }), []);
  // The service never sees the installing shell's NODE_OPTIONS, so its cap is carried onto the command line.
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 2 * 1024 ** 3, env: { NODE_OPTIONS: "--max-old-space-size=900" } }), ["--max-old-space-size=900"]);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 16 * 1024 ** 3, env: { NODE_OPTIONS: "--enable-source-maps" } }), []);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 16 * 1024 ** 3, env: { THREEBOT_MAX_OLD_SPACE_MB: "1024" } }), ["--max-old-space-size=1024"]);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 2 * 1024 ** 3, env: { THREEBOT_MAX_OLD_SPACE_MB: "0" } }), []);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 2 * 1024 ** 3, env: { THREEBOT_MAX_OLD_SPACE_MB: "1; rm -rf /" } }), []);
  const lean = serviceSpec({ node: "/usr/bin/node", cli: "/c/cli.mjs", home: "/h", nodeArgs: ["--max-old-space-size=384"] });
  assert.match(systemdUnit(lean), /^ExecStart=\/usr\/bin\/node --max-old-space-size=384 \/c\/cli\.mjs serve$/m);
  assert.doesNotMatch(systemdUnit(lean), /NODE_OPTIONS/);
  assert.match(launchdPlist(lean), /<string>\/usr\/bin\/node<\/string>\s*<string>--max-old-space-size=384<\/string>\s*<string>\/c\/cli\.mjs<\/string>/);
});

test("root gets a system unit, everyone else a user unit, and an existing unit decides for management", () => {
  assert.equal(resolveServiceScope({ platform: "linux", uid: 1000, purpose: "install" }), "user");
  assert.equal(resolveServiceScope({ platform: "linux", uid: 0, purpose: "install" }), "system");
  assert.equal(resolveServiceScope({ platform: "linux", uid: 0, purpose: "install", requested: "user" }), "user");
  assert.equal(resolveServiceScope({ platform: "linux", uid: 1000, requested: "system" }), "system");
  assert.equal(resolveServiceScope({ platform: "darwin", uid: 0, requested: "system" }), "user");
  // A root install from before system units keeps being managed where it is.
  assert.equal(resolveServiceScope({ platform: "linux", uid: 0, systemUnitExists: false, userUnitExists: true }), "user");
  assert.equal(resolveServiceScope({ platform: "linux", uid: 0, systemUnitExists: true, userUnitExists: true }), "system");
  assert.equal(resolveServiceScope({ platform: "linux", uid: 0, systemUnitExists: false, userUnitExists: false }), "system");
});

test("restart, status and uninstall talk to the unit's own systemd manager", async () => {
  const system = serviceSpec({ node: "/usr/bin/node", cli: "/c.mjs", home: "/h", scope: "system", user: "root", uid: 0, nodeArgs: [] });
  const sys = recorder({ "systemctl is-active threebot.service": "active\n" });
  await restartService(system, { platform: "linux", exec: sys.exec });
  assert.equal(await serviceActiveState(system, { platform: "linux", exec: sys.exec }), "active");
  assert.deepEqual(sys.lines(), ["systemctl restart threebot.service", "systemctl is-active threebot.service"]);

  const usr = recorder({ "systemctl --user is-active threebot.service": new Error("inactive") });
  await restartService(spec, { platform: "linux", exec: usr.exec });
  assert.equal(await serviceActiveState(spec, { platform: "linux", exec: usr.exec }), "inactive");
  assert.deepEqual(usr.lines(), ["systemctl --user restart threebot.service", "systemctl --user is-active threebot.service"]);

  const gone = recorder();
  await uninstallService({ ...system, unit: "threebot-test-never-installed.service" }, { platform: "linux", exec: gone.exec });
  assert.deepEqual(gone.lines(), ["systemctl disable --now threebot-test-never-installed.service", "systemctl daemon-reload"]);
});

test("linger is read and enabled best-effort, and a polkit refusal is reported with the sudo command", async () => {
  const already = recorder({ "loginctl show-user me -p Linger --value": "yes\n" });
  assert.deepEqual(await ensureLinger("me", already.exec), { state: "already", user: "me", command: "sudo loginctl enable-linger me" });

  let lingering = false;
  const enable = async (command: string, args: string[]) => {
    const line = [command, ...args].join(" ");
    if (line === "loginctl enable-linger me") { lingering = true; return ""; }
    if (line === "loginctl show-user me -p Linger --value") return lingering ? "yes" : "no";
    throw new Error(`unexpected ${line}`);
  };
  assert.equal((await ensureLinger("me", enable)).state, "enabled");

  const denied = recorder({ "loginctl show-user me -p Linger --value": "no", "loginctl enable-linger me": new Error("Could not enable linger: Access denied\nmore") });
  assert.deepEqual(await ensureLinger("me", denied.exec), { state: "denied", user: "me", command: "sudo loginctl enable-linger me", error: "Could not enable linger: Access denied" });

  // No loginctl at all (a container): nothing to do, nothing thrown.
  const missing = recorder({ "loginctl show-user me -p Linger --value": Object.assign(new Error("spawn loginctl ENOENT"), { code: "ENOENT" }) });
  assert.equal((await ensureLinger("me", missing.exec)).state, "unavailable");
  // An account with no session yet reads as "no".
  assert.equal(await lingerState("me", recorder({ "loginctl show-user me -p Linger --value": new Error("Failed to get user: User ID 1000 is not logged in or lingering") }).exec), "no");
  // A name loginctl would never see is not passed on.
  const odd = recorder();
  assert.equal(await lingerState("-p evil", odd.exec), "unknown");
  assert.deepEqual(odd.calls, []);
});
