// What the release tarball and the Windows bundle ship from a checkout (scripts/release-files.mts),
// against synthetic checkouts in temp folders: the offline guides, no tests or local secrets, and on
// Windows a production-only, locked server/node_modules installed into the staged app, offline.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalDocFiles, isReleaseExcluded, productionTreeProblems } from "./release-files.mts";

const root = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";
const work = mkdtempSync(path.join(tmpdir(), "threebot-release-files-test-"));
after(() => rmSync(work, { recursive: true, force: true }));

const write = (file: string, text = "") => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const npm = (args: string[], cwd: string) => {
  const result = spawnSync(process.execPath, [npmCli, ...args, "--no-audit", "--no-fund"], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `npm ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
};
// A symlink needs Developer Mode or elevation on Windows: without it, the symlink case is skipped.
const trySymlink = (target: string, link: string) => { try { symlinkSync(target, link, "file"); return true; } catch { return false; } };

/** A checkout with the files both packers read, plus everything that must stay out of a release. */
function syntheticCheckout(name: string): string {
  const repo = path.join(work, name);
  for (const file of ["LICENSE", "NOTICE", "README.md", "PRIVACY.md", ".env.example", "install.sh", "install.ps1"]) write(path.join(repo, file), file);
  write(path.join(repo, "package.json"), JSON.stringify({ name: "threebot", version: "0.0.1", private: true }, null, 2));
  write(path.join(repo, "web", "dist", "index.html"), "<!doctype html>");
  write(path.join(repo, "web", "public", "icon-512.png"), "png");
  write(path.join(repo, "assets", "logo.svg"), "<svg/>");
  write(path.join(repo, "server", "package.json"), JSON.stringify({ name: "bot-gateway", private: true, version: "0.0.1" }, null, 2));
  write(path.join(repo, "server", "cli.mjs"), "");
  write(path.join(repo, "server", "gateway.mjs"), "");
  write(path.join(repo, "server", "gateway.mts"), "");
  write(path.join(repo, "server", "routes", "docs.mts"), "");
  write(path.join(repo, "shared", "catalog.mts"), "");
  write(path.join(repo, "shared", "i18n", "glossary.md"), "");
  // Never shipped: tests, local secrets, an npm config, installed dependencies.
  for (const file of ["server/gateway.test.mts", "server/routes/docs.test.mts", "server/helper.test.mjs", "shared/catalog.test.mts", "server/.env", "server/.env.local", "server/.t3-token", "server/.npmrc", "server/node_modules/stale/index.js"]) write(path.join(repo, file), "secret");
  write(path.join(repo, "docs", "self-hosting.md"), "# Self-hosting\n");
  write(path.join(repo, "docs", "SANDBOX.md"), "# Sandbox\n");
  write(path.join(repo, "docs", "notes.txt"), "not a guide");
  write(path.join(repo, "docs", "designs", "draft.md"), "# Draft\n");
  mkdirSync(path.join(repo, "docs", "folder.md"));
  trySymlink(path.join(repo, "docs", "self-hosting.md"), path.join(repo, "docs", "linked.md"));
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  for (const file of ["release-files.mts", "pack-release.mts"]) copyFileSync(path.join(root, "scripts", file), path.join(repo, "scripts", file));
  // The staging script builds the shipped-issues manifest with these.
  for (const file of ["shipped-issues.mts", "release.mts"]) copyFileSync(path.join(root, "server", file), path.join(repo, "server", file));
  return repo;
}

/** Every file under `dir`, as forward-slash paths relative to it. */
function listFiles(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]);
}

test("isReleaseExcluded keeps tests, secrets and installed dependencies out", () => {
  for (const excluded of ["server/node_modules", "server\\node_modules\\ws\\index.js", "server/x.test.mts", "server/routes/x.test.mjs", "shared/x.test.ts", "server/.env", "server/prod.env", "server/.env.local", "server/.t3-token", "server/.npmrc"]) {
    assert.equal(isReleaseExcluded(excluded), true, excluded);
  }
  for (const kept of ["server", "server/gateway.mts", "server/.env.example", "server/package-lock.json", "server/environment-pool.mts", "server/bot-token.mts", "shared/i18n/glossary.md", "server/t3-artwork/background.svg"]) {
    assert.equal(isReleaseExcluded(kept), false, kept);
  }
});

test("canonicalDocFiles lists the regular docs/*.md files only", () => {
  const repo = syntheticCheckout("docs");
  assert.deepEqual(canonicalDocFiles(path.join(repo, "docs")), ["SANDBOX.md", "self-hosting.md"]);
  assert.deepEqual(canonicalDocFiles(path.join(repo, "missing")), []);
  // The real checkout: every guide the docs registry serves.
  const docs = canonicalDocFiles(path.join(root, "docs"));
  assert.ok(docs.length >= 16, `${docs.length} guides`);
  assert.ok(docs.includes("troubleshooting.md"));
});

test("productionTreeProblems accepts a production install and names what is wrong otherwise", () => {
  const server = path.join(work, "tree", "server");
  write(path.join(server, "package-lock.json"), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { name: "server" },
      "node_modules/prod": {},
      "node_modules/@scope/prod": {},
      "node_modules/prod/node_modules/nested": {},
      "node_modules/dev": { dev: true },
      "node_modules/sharp-win32": { optional: true },
      "node_modules/sharp-linux": { optional: true },
      "node_modules/both": { devOptional: true },
    },
  }));
  for (const pkg of ["prod", "@scope/prod", "prod/node_modules/nested", "sharp-win32"]) write(path.join(server, "node_modules", pkg, "package.json"), "{}");
  write(path.join(server, "node_modules", ".package-lock.json"), "{}");
  write(path.join(server, "node_modules", ".bin", "x"), "");
  assert.deepEqual(productionTreeProblems(server), []);

  write(path.join(server, "node_modules", "dev", "package.json"), "{}");
  write(path.join(server, "node_modules", "copied-from-checkout", "package.json"), "{}");
  rmSync(path.join(server, "node_modules", "@scope", "prod"), { recursive: true });
  assert.deepEqual(productionTreeProblems(server).sort(), [
    "development-only node_modules/dev is installed",
    "node_modules/copied-from-checkout is not in the lockfile",
    "production node_modules/@scope/prod is missing",
  ]);
  rmSync(path.join(server, "package-lock.json"));
  assert.match(productionTreeProblems(server)[0], /package-lock\.json is missing/);
});

test("pack-release ships the canonical guides and no tests or secrets", () => {
  const repo = syntheticCheckout("pack");
  const out = path.join(work, "pack-out");
  // On Windows, the system bsdtar: a Git Bash GNU tar earlier on PATH reads C: as a remote host.
  const env = windows ? { ...process.env, PATH: `${path.join(process.env.SystemRoot!, "System32")};${process.env.PATH}` } : process.env;
  const pack = spawnSync(process.execPath, [path.join(repo, "scripts", "pack-release.mts"), "--out", out, "--version", "1.2.3-nightly.4"], { encoding: "utf8", env });
  assert.equal(pack.status, 0, pack.stderr);
  const tar = windows ? path.join(process.env.SystemRoot!, "System32", "tar.exe") : "tar";
  const list = spawnSync(tar, ["-tzf", path.join(out, "threebot-1.2.3-nightly.4.tar.gz")], { encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  const entries = list.stdout.split(/\r?\n/).filter((line) => line && !line.endsWith("/")).map((line) => line.replace(/^threebot-1\.2\.3-nightly\.4\//, ""));
  assert.deepEqual(entries.filter((entry) => entry.startsWith("docs/")).sort(), ["docs/SANDBOX.md", "docs/self-hosting.md"]);
  for (const kept of ["server/gateway.mts", "server/routes/docs.mts", "server/shipped-issues.json", "shared/i18n/glossary.md", "web/dist/index.html", "install.ps1", ".env.example"]) assert.ok(entries.includes(kept), kept);
  const leaked = entries.filter((entry) => /node_modules|\.test\.|\.t3-token|\.npmrc|(^|\/)\.env(\.local)?$/.test(entry));
  assert.deepEqual(leaked, []);
  assert.equal(readFileSync(path.join(out, "SHA256SUMS"), "utf8").split("  ")[0], sha(path.join(out, "threebot-1.2.3-nightly.4.tar.gz")));
});

test("build-bundle.ps1 stages the guides and installs production dependencies into the staged server", { skip: !windows && "Windows only", timeout: 240_000 }, () => {
  assert.ok(existsSync(npmCli), `npm beside ${process.execPath}`);
  const repo = syntheticCheckout("bundle");
  mkdirSync(path.join(repo, "windows", "launcher"), { recursive: true });
  copyFileSync(path.join(root, "windows", "build-bundle.ps1"), path.join(repo, "windows", "build-bundle.ps1"));
  // A stand-in launcher build: no Go needed, and the real launcher files are left alone.
  write(path.join(repo, "windows", "launcher", "build.ps1"), 'param([string]$Out, [string]$IconPng, [string]$Version)\nSet-Content -Path $Out -Value $Version\n');
  write(path.join(repo, "windows", "launcher", "threebot.ico"), "ico");
  write(path.join(repo, "windows", "README.txt"), "readme");

  // Local package tarballs inside server/ so npm resolves them offline, from the checkout and from
  // the staged copy alike.
  const packages = path.join(work, "bundle-packages");
  mkdirSync(path.join(repo, "server", "vendor"), { recursive: true });
  for (const pkg of ["prodpkg", "devpkg"]) {
    write(path.join(packages, pkg, "package.json"), JSON.stringify({ name: pkg, version: "1.0.0" }));
    write(path.join(packages, pkg, "index.js"), `module.exports = "${pkg}";`);
    npm(["pack", path.join(packages, pkg), "--pack-destination", path.join(repo, "server", "vendor")], packages);
  }
  rmSync(path.join(repo, "server", "node_modules"), { recursive: true });
  write(path.join(repo, "server", "package.json"), JSON.stringify({
    name: "bot-gateway", private: true, type: "module", version: "0.0.1",
    dependencies: { prodpkg: "file:vendor/prodpkg-1.0.0.tgz" },
    devDependencies: { devpkg: "file:vendor/devpkg-1.0.0.tgz" },
  }, null, 2));
  // The checkout as a developer has it: dev dependencies installed.
  npm(["install", "--offline"], path.join(repo, "server"));
  assert.ok(existsSync(path.join(repo, "server", "node_modules", "devpkg")));
  write(path.join(repo, "server", "node_modules", "stale", "index.js"), "");
  const lockBefore = sha(path.join(repo, "server", "package-lock.json"));
  const checkoutModulesBefore = listFiles(path.join(repo, "server", "node_modules")).sort();

  const out = path.join(work, "bundle-out");
  const build = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(repo, "windows", "build-bundle.ps1"), "-OutDir", out, "-NodeExe", process.execPath, "-Version", "1.2.3-nightly.4", "-SkipZip"], { encoding: "utf8" });
  assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);

  const app = path.join(out, "Threebot-1.2.3-nightly.4-win64", "app");
  assert.deepEqual(readdirSync(path.join(app, "docs")).sort(), ["SANDBOX.md", "self-hosting.md"]);
  const files = listFiles(app);
  assert.deepEqual(files.filter((file) => /\.test\.|\.t3-token|\.npmrc|(^|\/)\.env(\.local)?$/.test(file)), []);
  assert.ok(files.includes("server/gateway.mts") && files.includes("shared/i18n/glossary.md") && files.includes("web/dist/index.html") && files.includes("assets/logo.svg"));
  assert.ok(files.includes(".env.example"));
  // Production dependencies from the lockfile, nothing from the checkout's node_modules.
  assert.ok(existsSync(path.join(app, "server", "node_modules", "prodpkg", "index.js")));
  assert.ok(!existsSync(path.join(app, "server", "node_modules", "devpkg")));
  assert.ok(!existsSync(path.join(app, "server", "node_modules", "stale")));
  assert.deepEqual(productionTreeProblems(path.join(app, "server")), []);
  // The version stamp, after the install.
  assert.equal(JSON.parse(readFileSync(path.join(app, "server", "package.json"), "utf8")).version, "1.2.3-nightly.4");
  assert.equal(JSON.parse(readFileSync(path.join(app, "package.json"), "utf8")).version, "1.2.3-nightly.4");
  assert.equal(readFileSync(path.join(app, "VERSION"), "utf8"), "1.2.3-nightly.4");
  // The offline shipped-issues manifest ships beside the server, stamped with the bundle's version.
  assert.equal(JSON.parse(readFileSync(path.join(app, "server", "shipped-issues.json"), "utf8")).version, "1.2.3-nightly.4");
  assert.equal(readFileSync(path.join(out, "Threebot-1.2.3-nightly.4-win64", "Threebot.exe"), "utf8").trim(), "1.2.3-nightly.4");
  assert.ok(existsSync(path.join(out, "Threebot-1.2.3-nightly.4-win64", "runtime", "node.exe")));
  // The checkout is untouched.
  assert.equal(sha(path.join(repo, "server", "package-lock.json")), lockBefore);
  assert.deepEqual(listFiles(path.join(repo, "server", "node_modules")).sort(), checkoutModulesBefore);
});

test("prepare_apple.sh stages every mobile/ios/project.yml input without copying Local.xcconfig", { skip: windows && "POSIX only" }, () => {
  const scriptPath = path.join(root, "script", "prepare_apple.sh");
  const syntax = spawnSync("bash", ["-n", scriptPath], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);

  const script = readFileSync(scriptPath, "utf8");
  const spec = readFileSync(path.join(root, "mobile", "ios", "project.yml"), "utf8");
  // Covers `- path:`, `path:`, configFiles (`Debug:`/`Release:`), Info.plist, and entitlements.
  const referenced = [...spec.matchAll(/^[ \t]*(?:-[ \t]*path|path|Debug|Release|INFOPLIST_FILE|CODE_SIGN_ENTITLEMENTS):[ \t]*["']?([^"'\s#]+)["']?/gm)]
    .map((m) => m[1])
    .filter((entry) => !entry.startsWith("$"));
  assert.ok(referenced.length >= 6, `expected project.yml paths, got ${referenced.length}`);

  const lines = script.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith('mkdir -p "$mac/Resources"'));
  const end = lines.findIndex((line, index) => index > start && line.startsWith('for file in "$mac/project.yml"'));
  assert.ok(start >= 0 && end > start, "could not locate Apple staging lines in script/prepare_apple.sh");
  const stagingSnippet = lines.slice(start, end).join("\n");

  const repo = path.join(work, "prepare-apple-repo");
  const iosSrc = path.join(repo, "mobile", "ios");
  for (const rel of ["project.yml", "Threebot", "ThreebotNotificationService", "Config/Threebot.xcconfig", "Config/Local.xcconfig.example", "ThreebotCore/Package.swift", "ThreebotCore/Sources", "ThreebotCore/Tests"]) {
    const src = path.join(root, "mobile", "ios", rel);
    const dst = path.join(iosSrc, rel);
    mkdirSync(path.dirname(dst), { recursive: true });
    const cp = spawnSync("cp", ["-R", src, dst], { encoding: "utf8" });
    assert.equal(cp.status, 0, cp.stderr);
  }
  const macSrc = path.join(repo, "macos");
  for (const rel of ["Distribution", "Sources/ThreebotMac", "Sources/ThreebotMacCore"]) {
    const src = path.join(root, "macos", rel);
    const dst = path.join(macSrc, rel);
    mkdirSync(path.dirname(dst), { recursive: true });
    const cp = spawnSync("cp", ["-R", src, dst], { encoding: "utf8" });
    assert.equal(cp.status, 0, cp.stderr);
  }
  write(path.join(iosSrc, "Config", "Local.xcconfig"), "THREEBOT_BUNDLE_ID = com.private.test\nTHREEBOT_DEVELOPMENT_TEAM = SECRET1234\n");

  const stage = path.join(work, "prepare-apple-stage");
  mkdirSync(stage, { recursive: true });
  const run = spawnSync("bash", ["-euo", "pipefail", "-c", `mac="$1/macOS"\nios="$1/iOS"\n${stagingSnippet}`, "_", stage], { cwd: repo, encoding: "utf8" });
  assert.equal(run.status, 0, `Apple staging failed:\n${run.stdout}\n${run.stderr}`);

  const stagedIos = path.join(stage, "iOS");
  assert.ok(existsSync(path.join(stagedIos, "project.yml")), "project.yml must be staged");
  assert.ok(existsSync(path.join(stagedIos, "Config", "Local.xcconfig.example")), "Config/Local.xcconfig.example must be staged");
  assert.ok(!existsSync(path.join(stagedIos, "Config", "Local.xcconfig")), "git-ignored Local.xcconfig must never be staged");
  assert.ok(existsSync(path.join(stagedIos, "ThreebotCore", "Package.swift")), "ThreebotCore/Package.swift must be staged");
  for (const rel of referenced) {
    assert.ok(existsSync(path.join(stagedIos, rel)), `staged iOS folder is missing ${rel} referenced by mobile/ios/project.yml`);
  }
  const stagedMac = path.join(stage, "macOS");
  assert.ok(existsSync(path.join(stagedMac, "Sources", "NotificationParity.swift")), "ThreebotMacCore NotificationParity.swift must be staged into macOS/Sources");
  assert.ok(existsSync(path.join(stagedMac, "Sources", "NotificationTracker.swift")), "ThreebotMacCore NotificationTracker.swift must be staged into macOS/Sources");
  assert.ok(existsSync(path.join(stagedMac, "Sources", "DesktopShell.swift")), "ThreebotMacCore DesktopShell.swift must be staged into macOS/Sources");
});
