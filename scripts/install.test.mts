// The one-line installers (install.sh, install.ps1) against a local mirror: no network. They fetch Node
// when the system's is missing or too old (checked against SHASUMS256.txt), put `threebot` on PATH, and
// run `threebot up` unless told not to (--no-up, THREEBOT_NO_UP, CI, or no terminal).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";
const VERSION = "9.9.9";
const NODE_VERSION = "24.22.3";
const work = mkdtempSync(path.join(tmpdir(), "threebot-install-test-"));
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const which = (name: string) => {
  const found = windows
    ? spawnSync("where.exe", [name], { encoding: "utf8" }).stdout.split(/\r?\n/)[0]
    : spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
  assert.ok(found, `${name} is on PATH`);
  return found.trim();
};
const tar = (args: string[], cwd: string) => {
  // On Windows, the bsdtar install.ps1 uses (a Git Bash GNU tar reads C: as a remote host).
  const result = spawnSync(windows ? path.join(process.env.SystemRoot!, "System32", "tar.exe") : "tar", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
};

/** Files the mirror serves, by URL path, and every path asked for. */
const files = new Map<string, string>();
const requests: string[] = [];
let server: Server;
let origin = "";

// The release: a server folder with an empty lockfile (npm ci needs no network) and a cli.mjs that
// records how it was run instead of starting anything.
function buildRelease() {
  const stage = path.join(work, "release-src", `threebot-${VERSION}`, "server");
  mkdirSync(stage, { recursive: true });
  writeFileSync(path.join(stage, "package.json"), JSON.stringify({ name: "threebot-server", version: VERSION, private: true }));
  writeFileSync(path.join(stage, "package-lock.json"), JSON.stringify({ name: "threebot-server", version: VERSION, lockfileVersion: 3, requires: true, packages: { "": { name: "threebot-server", version: VERSION } } }));
  writeFileSync(path.join(stage, "cli.mjs"), `import fs from "node:fs";
let stdin = -1;
if (process.platform !== "win32") { try { stdin = fs.readFileSync(0).length; } catch { stdin = -2; } }
fs.appendFileSync(process.env.THREEBOT_HOME + "/up.log", JSON.stringify({ args: process.argv.slice(2), stdin }) + "\\n");
`);
  const archive = path.join(work, `threebot-${VERSION}.tar.gz`);
  tar(["-czf", archive, `threebot-${VERSION}`], path.join(work, "release-src"));
  files.set("/releases/latest", path.join(work, "latest.json"));
  writeFileSync(path.join(work, "latest.json"), JSON.stringify({ tag_name: `v${VERSION}` }));
  files.set(`/dl/v${VERSION}/threebot-${VERSION}.tar.gz`, archive);
  writeFileSync(path.join(work, "SHA256SUMS"), `${sha(archive)}  threebot-${VERSION}.tar.gz\n`);
  files.set(`/dl/v${VERSION}/SHA256SUMS`, path.join(work, "SHA256SUMS"));
}

// Node's official build, as nodejs.org lays it out. Its node and npm hand over to the Node running
// these tests; on Windows node.exe is a real copy, since a .cmd can't stand in for an .exe.
function buildNode() {
  const os = process.platform === "darwin" ? "darwin" : windows ? "win" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const name = `node-v${NODE_VERSION}-${os}-${arch}`;
  const dir = path.join(work, "node-src", name);
  if (windows) {
    mkdirSync(dir, { recursive: true });
    copyFileSync(process.execPath, path.join(dir, "node.exe"));
    writeFileSync(path.join(dir, "npm.cmd"), `@"${path.join(path.dirname(process.execPath), "npm.cmd")}" %*\r\n`);
  } else {
    mkdirSync(path.join(dir, "bin"), { recursive: true });
    writeFileSync(path.join(dir, "bin", "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    writeFileSync(path.join(dir, "bin", "npm"), `#!/bin/sh\nexec "${which("npm")}" "$@"\n`, { mode: 0o755 });
  }
  const archive = path.join(work, windows ? `${name}.zip` : `${name}.tar.gz`);
  // Store-only zip: deflating a 80 MB node.exe would only slow the test down.
  tar(windows ? ["-a", "--options", "zip:compression=store", "-cf", archive, name] : ["-czf", archive, name], path.join(work, "node-src"));
  const archiveName = path.basename(archive);
  files.set(`/node/v${NODE_VERSION}/${archiveName}`, archive);
  const sums = path.join(work, "SHASUMS256.txt");
  writeFileSync(sums, `${"0".repeat(64)}  node-v${NODE_VERSION}-other.tar.gz\n${sha(archive)}  ${archiveName}\n`);
  files.set(`/node/v${NODE_VERSION}/SHASUMS256.txt`, sums);
  // A mirror whose checksum is wrong.
  const badSums = path.join(work, "BAD-SHASUMS256.txt");
  writeFileSync(badSums, `${"f".repeat(64)}  ${archiveName}\n`);
  files.set(`/badnode/v${NODE_VERSION}/${archiveName}`, archive);
  files.set(`/badnode/v${NODE_VERSION}/SHASUMS256.txt`, badSums);
}

// A Node that is too old, first on PATH.
function oldNodeDir() {
  const dir = path.join(work, "old-node");
  mkdirSync(dir, { recursive: true });
  if (windows) writeFileSync(path.join(dir, "node.cmd"), "@echo v20.11.0\r\n");
  else {
    writeFileSync(path.join(dir, "node"), "#!/bin/sh\necho v20.11.0\n", { mode: 0o755 });
    writeFileSync(path.join(dir, "npm"), "#!/bin/sh\necho 10.0.0\n", { mode: 0o755 });
  }
  return dir;
}

before(async () => {
  buildRelease();
  buildNode();
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://mirror");
    requests.push(url.pathname);
    const file = files.get(url.pathname);
    if (!file) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server?.close();
  rmSync(work, { recursive: true, force: true });
});

type Run = { code: number | null; out: string; home: string; bin: string; userHome: string };
let runs = 0;
/** Runs an installer the way the one-liner does (the script on stdin for sh), in a fresh home or again in <again>'s. */
function install({ env = {}, args = [], path: pathDirs = [], again }: { env?: Record<string, string>; args?: string[]; path?: string[]; again?: Run } = {}): Promise<Run> {
  const userHome = again?.userHome ?? path.join(work, `home-${++runs}`);
  const home = path.join(userHome, ".threebot");
  const bin = path.join(userHome, ".local", "bin");
  mkdirSync(userHome, { recursive: true });
  const base: NodeJS.ProcessEnv = {
    HOME: userHome, USERPROFILE: userHome, THREEBOT_HOME: home, THREEBOT_INSTALL_BIN_DIR: bin,
    THREEBOT_RELEASES_URL: `${origin}/releases/latest`, THREEBOT_RELEASE_BASE_URL: `${origin}/dl`,
    THREEBOT_NODE_BASE_URL: `${origin}/node`, THREEBOT_NODE_VERSION: NODE_VERSION,
    SHELL: "/bin/bash", npm_config_cache: path.join(work, "npm-cache"),
  };
  for (const key of ["SystemRoot", "SystemDrive", "TEMP", "TMP", "PATHEXT", "ComSpec", "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "windir"]) {
    if (process.env[key]) base[key] = process.env[key];
  }
  // install.ps1 names its temp folder at random, and installs can start at the same moment.
  if (windows) mkdirSync(base.TEMP = base.TMP = path.join(work, `tmp-${runs}`), { recursive: true });
  const systemPath = windows
    ? [path.join(process.env.SystemRoot!, "System32"), process.env.SystemRoot!, path.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0")]
    : ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  // Each test puts the Node it wants first.
  const finalEnv = { ...base, PATH: [...pathDirs, ...systemPath].join(path.delimiter), ...env };
  const child = windows
    ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "install.ps1"), ...args], { env: finalEnv, stdio: ["ignore", "pipe", "pipe"] })
    : spawn("sh", ["-s", "--", ...args], { env: finalEnv, stdio: ["pipe", "pipe", "pipe"] });
  if (!windows) child.stdin!.end(readFileSync(path.join(root, "install.sh")));
  let out = "";
  child.stdout!.on("data", (chunk) => { out += chunk; });
  child.stderr!.on("data", (chunk) => { out += chunk; });
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, out, home, bin, userHome })));
}
const upLog = (run: Run) => existsSync(path.join(run.home, "up.log")) ? readFileSync(path.join(run.home, "up.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
const launcher = (run: Run) => readFileSync(path.join(run.bin, windows ? "threebot.cmd" : "threebot"), "utf8");
const rcFile = (run: Run) => path.join(run.userHome, process.platform === "darwin" ? ".bash_profile" : ".bashrc");
const nodeRequests = () => requests.filter((p) => p.startsWith("/node/") && !p.endsWith("SHASUMS256.txt"));
const quiet = { CI: "", THREEBOT_NO_PATH: windows ? "1" : "" };

test("an old Node gets a private, checksummed Node; threebot lands on PATH; `up` runs without eating the piped script", { timeout: 240_000 }, async () => {
  requests.length = 0;
  const run = await install({ path: [oldNodeDir()], env: { ...quiet, THREEBOT_UP: "1" } });
  assert.equal(run.code, 0, run.out);
  assert.equal(nodeRequests().length, 1, "Node was downloaded once");
  const privateNode = path.join(run.home, "runtime", "node", `v${NODE_VERSION}`);
  assert.ok(existsSync(path.join(privateNode, windows ? "node.exe" : "bin/node")));
  assert.ok(launcher(run).includes(privateNode), "the threebot command runs the private Node");
  assert.ok(existsSync(path.join(run.home, "runtime", "versions", VERSION, ".install-complete")));
  assert.deepEqual(upLog(run).map((entry) => entry.args), [["up"]], "threebot up ran once");
  if (!windows) {
    assert.equal(upLog(run)[0].stdin, 0, "threebot up read nothing from stdin (the piped script)");
    const rc = readFileSync(rcFile(run), "utf8");
    assert.equal(rc.split(run.bin).length - 1, 1, "one PATH line");
    // Again: the private Node is reused, the PATH line isn't repeated.
    requests.length = 0;
    const again = await install({ again: run, path: [oldNodeDir()], env: quiet, args: ["--no-up"] });
    assert.equal(again.code, 0, again.out);
    assert.equal(nodeRequests().length, 0, "no second Node download");
    assert.equal(readFileSync(rcFile(run), "utf8"), rc, "the startup file is unchanged");
  } else {
    // Again on Windows: the runtime\current junction is replaced without a prompt and without
    // deleting the version folder it points at; a stale `previous` junction is replaced too.
    const versionDir = path.join(run.home, "runtime", "versions", VERSION);
    const stale = path.join(run.home, "runtime", "versions", "0.0.1");
    mkdirSync(path.join(stale, "server"), { recursive: true });
    writeFileSync(path.join(stale, "server", "cli.mjs"), "// stale");
    rmSync(path.join(run.home, "runtime", "current"), { force: true });
    symlinkSync(stale, path.join(run.home, "runtime", "current"), "junction");
    symlinkSync(stale, path.join(run.home, "runtime", "previous"), "junction");
    requests.length = 0;
    const again = await install({ again: run, path: [oldNodeDir()], env: quiet, args: ["-NoUp"] });
    assert.equal(again.code, 0, again.out);
    assert.equal(nodeRequests().length, 0, "no second Node download");
    assert.equal(realpathSync(path.join(run.home, "runtime", "current")), realpathSync(versionDir));
    assert.equal(realpathSync(path.join(run.home, "runtime", "previous")), realpathSync(stale));
    assert.ok(existsSync(path.join(versionDir, ".install-complete")), "the version folder survived");
    assert.equal(readFileSync(path.join(stale, "server", "cli.mjs"), "utf8"), "// stale", "the old version folder survived");
  }
});

test("a wrong Node checksum stops the install before anything is unpacked", { timeout: 120_000 }, async () => {
  const run = await install({ path: [oldNodeDir()], env: { ...quiet, THREEBOT_NODE_BASE_URL: `${origin}/badnode` } });
  assert.notEqual(run.code, 0);
  assert.match(run.out, /checksum mismatch for node-v24\.22\.3-/);
  assert.ok(!existsSync(path.join(run.home, "runtime", "node", `v${NODE_VERSION}`)));
  assert.ok(!existsSync(path.join(run.home, "runtime", "versions", VERSION)));
});

test("a new enough Node is used as is, and CI, --no-up or no terminal skip `up`", { timeout: 240_000 }, async () => {
  const systemNode = path.dirname(process.execPath);
  requests.length = 0;
  // Each install has its own home, so they run side by side (one takes 20 s on a Windows runner).
  const [ci, flag, scripted] = await Promise.all([
    install({ path: [systemNode], env: { ...quiet, CI: "true", THREEBOT_UP: "1" } }),
    install({ path: [systemNode], env: { ...quiet, THREEBOT_UP: "1" }, args: [windows ? "-NoUp" : "--no-up"] }),
    // The tests have no terminal: like a Dockerfile's `RUN curl … | sh`, that installs only.
    install({ path: [systemNode], env: quiet }),
  ]);
  assert.equal(ci.code, 0, ci.out);
  assert.equal(nodeRequests().length, 0, "no Node download");
  assert.ok(!launcher(ci).includes(path.join("runtime", "node")), "the system Node runs threebot");
  assert.deepEqual(upLog(ci), [], "CI skips up");
  assert.match(ci.out, /Next: run `threebot up`/);

  assert.equal(flag.code, 0, flag.out);
  assert.deepEqual(upLog(flag), []);

  assert.equal(scripted.code, 0, scripted.out);
  assert.deepEqual(upLog(scripted), []);
  if (!windows) assert.match(readFileSync(rcFile(scripted), "utf8"), /# Added by the Threebot installer\nexport PATH="[^"]+\/\.local\/bin:\$PATH"/);

  if (!windows) {
    const noPath = await install({ path: [systemNode], env: { ...quiet, THREEBOT_NO_PATH: "1" } });
    assert.equal(noPath.code, 0, noPath.out);
    assert.ok(!existsSync(rcFile(noPath)), "THREEBOT_NO_PATH leaves startup files alone");
    assert.match(noPath.out, /Add .*\.local\/bin to your PATH/);
  }
});
