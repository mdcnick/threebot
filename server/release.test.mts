import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import {
  activate,
  channelFor,
  compareVersions,
  createUpdateChecker,
  detectInstallKind,
  downloadAndLaunchWindowsInstaller,
  expectedSum,
  findRelease,
  installRelease,
  installedRuntime,
  isNightlyVersion,
  isWindowsInstallerInstall,
  normalizeReleaseChannel,
  parseNightlyVersion,
  parseReleaseChannel,
  prune,
  pruneWindowsInstallerDownloads,
  readLink,
  readWindowsUpdateRecord,
  rollback,
  run,
  runtimePaths,
  startUpdateChecks,
  startUpdater,
  updaterLauncher,
  switchVersion,
  tarCommand,
  WINDOWS_UPDATE_RECORD,
  windowsRolledBack,
  updateLogFile,
  validateWindowsReleaseUrl,
  WINDOWS_INSTALLER_FLAGS,
  WINDOWS_SUMS_ASSET,
  windowsInstallerAssetName,
  type FetchBytes,
  type FetchJson,
  type ReleaseChannel,
} from "./release.mts";
import { createUpdateRoutes } from "./routes/updates.mts";

// A Buffer stands in for the ArrayBuffer a real response gives: download() copies either with Buffer.from.
const json = (value: unknown) => ({ ok: true, status: 200, json: async () => value, arrayBuffer: async () => Buffer.from(JSON.stringify(value)) as unknown as ArrayBuffer });
const release = (tag: string, extra: Record<string, unknown> = {}) => ({ tag_name: tag, draft: false, prerelease: false, body: `notes ${tag}`, html_url: `https://example.test/${tag}`, assets: [
  { name: `threebot-${tag.slice(1)}.tar.gz`, browser_download_url: `https://dl.test/${tag}/threebot-${tag.slice(1)}.tar.gz` },
  { name: "SHA256SUMS", browser_download_url: `https://dl.test/${tag}/SHA256SUMS` },
], ...extra });

test("versions compare by number, and a preview comes before its release", () => {
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  assert.ok(compareVersions("v1.2.3", "1.2.3") === 0);
  assert.ok(compareVersions("1.0.0-preview.2", "1.0.0") < 0);
  assert.ok(compareVersions("1.0.0-preview.10", "1.0.0-preview.9") > 0);
  assert.throws(() => compareVersions("latest", "1.0.0"));
});

test("the newest stable release is picked, previews only on the preview channel", async () => {
  const list = [release("v0.2.0-preview.1", { prerelease: true }), release("v0.1.10"), release("v0.1.9"), release("v0.3.0", { draft: true })];
  const fetchImpl = async () => json(list);
  assert.equal((await findRelease({ fetchImpl, env: {} }))!.version, "0.1.10");
  assert.equal((await findRelease({ fetchImpl, env: {}, channel: "preview" }))!.version, "0.2.0-preview.1");
  const exact = await findRelease({ fetchImpl, env: {}, version: "v0.1.9" });
  assert.equal(exact!.archive, "https://dl.test/v0.1.9/threebot-0.1.9.tar.gz");
  assert.equal(await findRelease({ fetchImpl, env: {}, version: "9.9.9" }), null);
  const mirrored = await findRelease({ fetchImpl, env: { THREEBOT_RELEASE_BASE_URL: "http://mirror.test/" } });
  assert.equal(mirrored!.sums, "http://mirror.test/v0.1.10/SHA256SUMS");
});

test("SHA256SUMS lines are read in both text and binary form", () => {
  const sums = "aa".repeat(32) + "  threebot-1.0.0.tar.gz\n" + "bb".repeat(32) + " *other.tar.gz\n";
  assert.equal(expectedSum(sums, "threebot-1.0.0.tar.gz"), "aa".repeat(32));
  assert.equal(expectedSum(sums, "other.tar.gz"), "bb".repeat(32));
  assert.equal(expectedSum(sums, "missing.tar.gz"), null);
});

function fakeArchive(version: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-pack-"));
  const root = path.join(dir, `threebot-${version}`);
  mkdirSync(path.join(root, "server"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "threebot", version }));
  writeFileSync(path.join(root, "server", "package.json"), JSON.stringify({ name: "bot-gateway", version }));
  const file = path.join(dir, "a.tar.gz");
  // The same tar and relative names installRelease uses, so this works under Git Bash's GNU tar too.
  const packed = spawnSync(tarCommand(), ["-czf", "a.tar.gz", `threebot-${version}`], { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  assert.equal(packed.status, 0, String(packed.stderr ?? packed.error));
  return readFileSync(file);
}
const serveFiles = (files: Record<string, Buffer>): FetchBytes => async (url) => {
  const body = files[url];
  return body ? { ok: true, status: 200, arrayBuffer: async () => body as unknown as ArrayBuffer } : { ok: false, status: 404 };
};

test("a release installs only when its checksum matches, then activates, rolls back and prunes", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "tb-home-"));
  const make = (version: string, tamper = false) => {
    const archive = fakeArchive(version);
    const sum = createHash("sha256").update(archive).digest("hex");
    return { release: { version, archive: `https://dl.test/${version}.tgz`, sums: `https://dl.test/${version}.sums` }, files: { [`https://dl.test/${version}.tgz`]: tamper ? Buffer.concat([archive, Buffer.from("x")]) : archive, [`https://dl.test/${version}.sums`]: Buffer.from(`${sum}  threebot-${version}.tar.gz\n`) } };
  };
  // A no-op stand-in for npm: installRelease runs `npm ci`, which we don't need here.
  const npm = path.join(tmpdir(), `noop-npm-${process.pid}${process.platform === "win32" ? ".cmd" : ""}`);
  writeFileSync(npm, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") chmodSync(npm, 0o755);

  const bad = make("1.0.1", true);
  await assert.rejects(installRelease(bad.release, { home, fetchImpl: serveFiles(bad.files), npm }), /Checksum mismatch/);
  assert.equal(existsSync(path.join(runtimePaths(home).versions, "1.0.1")), false, "nothing is left behind");

  const paths = runtimePaths(home);
  const dirs: Record<string, string> = {};
  for (const version of ["1.0.0", "1.0.2", "1.0.3"]) {
    const ok = make(version);
    dirs[version] = await installRelease(ok.release, { home, fetchImpl: serveFiles(ok.files), npm });
    assert.ok(existsSync(path.join(dirs[version], ".install-complete")));
  }
  await activate(dirs["1.0.0"], home);
  await activate(dirs["1.0.2"], home);
  await activate(dirs["1.0.3"], home);
  assert.equal(await readLink(paths.current), dirs["1.0.3"]);
  assert.equal(await readLink(paths.previous), dirs["1.0.2"]);
  assert.deepEqual(await prune(home), ["1.0.0"]);
  assert.equal(await rollback(home), dirs["1.0.2"]);
  assert.equal(await readLink(paths.current), dirs["1.0.2"]);
  await assert.rejects(rollback(home), /no earlier version/);
});

test("an installed copy is recognised through linked folders such as /tmp on macOS", () => {
  const real = realpathSync(mkdtempSync(path.join(tmpdir(), "tb-real-")));
  mkdirSync(path.join(real, "runtime", "versions", "1.0.0"), { recursive: true });
  const linked = path.join(mkdtempSync(path.join(tmpdir(), "tb-link-")), "home");
  symlinkSync(real, linked, process.platform === "win32" ? "junction" : undefined);
  assert.equal(installedRuntime(path.join(real, "runtime", "versions", "1.0.0"), linked), true);
  assert.equal(installedRuntime(path.join(real, "elsewhere"), linked), false);
});

test("the update check caches its answer and reports a failure instead of throwing", async () => {
  let calls = 0;
  const check = createUpdateChecker({ env: {}, version: "0.1.0", fetchImpl: async () => { calls++; return json([release("v0.2.0")]); } });
  assert.equal((await check()).updateAvailable, true);
  await check();
  assert.equal(calls, 1);
  await check({ force: true });
  assert.equal(calls, 2);
  const broken = createUpdateChecker({ env: {}, fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.match((await broken()).error!, /503/);
});

test("the stored answer serves every tab until a check is due, and failures back off keeping the last answer", async () => {
  let t = 0, calls = 0, fail = false;
  const minute = 60 * 1000;
  const check = createUpdateChecker({ env: {}, version: "0.1.0", now: () => t, fetchImpl: async () => { calls++; return fail ? { ok: false, status: 403 } : json([release("v0.1.2")]); } });
  await Promise.all([check(), check(), check()]);
  assert.equal(calls, 1);
  for (t = 0; t < 60 * minute; t += minute) await check();
  assert.equal(calls, 4); // one call each 15 minutes over the hour
  t = 60 * minute; fail = true;
  const failed = await check();
  assert.deepEqual([failed.updateAvailable, failed.latest?.version, failed.checkedAt], [true, "0.1.2", new Date(t).toISOString()]);
  assert.match(failed.error!, /403/);
  t += 14 * minute; await check(); assert.equal(calls, 5); // waits the full period after the first failure
  t += minute; await check(); assert.equal(calls, 6);
  t += 29 * minute; await check(); assert.equal(calls, 6); // then twice as long
  t += minute; fail = false; assert.equal((await check()).error, null);
  assert.equal(calls, 7);
});

test("background checks look straight away, then on every tick until stopped", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let looks = 0;
  const stop = startUpdateChecks(async () => { looks++; }, { everyMs: 1000 });
  assert.equal(looks, 1);
  t.mock.timers.tick(3000);
  assert.equal(looks, 4);
  stop();
  t.mock.timers.tick(3000);
  assert.equal(looks, 4);
});

test("a preview install is offered newer previews, a stable install only stable releases", async () => {
  const list = async () => json([release("v0.2.0-preview.2", { prerelease: true }), release("v0.1.9")]);
  const preview = await createUpdateChecker({ env: {}, version: "0.2.0-preview.1", fetchImpl: list })();
  assert.deepEqual([preview.updateAvailable, preview.latest?.version], [true, "0.2.0-preview.2"]);
  const stable = await createUpdateChecker({ env: {}, version: "0.1.9", fetchImpl: list })();
  assert.deepEqual([stable.updateAvailable, stable.latest?.version], [false, "0.1.9"]);
});

test("the update check also carries the running release's notes, whole, for what changed after an update", async () => {
  const long = "x".repeat(20_000);
  const list = async () => json([release("v0.1.7", { body: `notes v0.1.7 ${long}` }), release("v0.1.6", { assets: [] })]);
  const status = await createUpdateChecker({ env: {}, version: "0.1.6", fetchImpl: list })();
  assert.equal(status.latest?.version, "0.1.7");
  assert.equal(status.latest?.notes.length, `notes v0.1.7 ${long}`.length, "a full changelog isn't cut at 4,000 characters");
  // The running release needs no download assets to show its notes.
  assert.deepEqual(status.current, { version: "0.1.6", url: "https://example.test/v0.1.6", notes: "notes v0.1.6", publishedAt: null });
  const dev = await createUpdateChecker({ env: {}, version: "0.1.8", fetchImpl: list })();
  assert.equal(dev.current, null);
});

test("createUpdateChecker passes ETag and reuses cache on HTTP 304 Not Modified", async () => {
  let calls = 0;
  let receivedHeaders: Record<string, string> | undefined;
  const mockFetch: FetchJson = async (_url, init) => {
    calls++;
    receivedHeaders = (init?.headers as Record<string, string>) || {};
    if (calls === 1) {
      return {
        ok: true,
        status: 200,
        headers: { etag: '"v1-etag"' },
        json: async () => [release("v0.2.0")],
      };
    }
    if (receivedHeaders["if-none-match"] === '"v1-etag"') {
      return {
        ok: false,
        status: 304,
        headers: { etag: '"v1-etag"' },
      } as any;
    }
    return {
      ok: true,
      status: 200,
      headers: { etag: '"v2-etag"' },
      json: async () => [release("v0.3.0")],
    };
  };

  let t = 0;
  const check = createUpdateChecker({ env: {}, version: "0.1.0", fetchImpl: mockFetch, now: () => t });
  const first = await check();
  assert.equal(first.updateAvailable, true);
  assert.equal(first.latest?.version, "0.2.0");
  assert.equal(calls, 1);
  assert.equal(receivedHeaders!["if-none-match"], undefined);

  t = 16 * 60 * 1000; // the next scheduled check
  const second = await check();
  assert.equal(second.updateAvailable, true);
  assert.equal(second.latest?.version, "0.2.0");
  assert.equal(second.error, null);
  assert.equal(calls, 2);
  assert.equal(receivedHeaders!["if-none-match"], '"v1-etag"');

  // "Check now" bypasses the cache: no If-None-Match, so GitHub sends the whole, newer list.
  const forced = await check({ force: true });
  assert.equal(calls, 3);
  assert.equal(receivedHeaders!["if-none-match"], undefined);
  assert.equal(forced.latest?.version, "0.3.0");
});

test("createUpdateChecker reports rate limit reset time on HTTP 403 with x-ratelimit-reset", async () => {
  const resetEpoch = Math.floor(Date.now() / 1000) + 3600;
  const mockFetch: FetchJson = async () => ({
    ok: false,
    status: 403,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetEpoch) },
  });
  const check = createUpdateChecker({ env: {}, fetchImpl: mockFetch });
  const status = await check();
  assert.match(status.error!, /rate limit exceeded/i);
  assert.match(status.error!, /resets at/i);

  // A 403 with requests left is some other refusal, not the rate limit.
  const forbidden = await createUpdateChecker({ env: {}, fetchImpl: async () => ({ ok: false, status: 403, headers: { "x-ratelimit-remaining": "42" } }) })();
  assert.equal(forbidden.error, "Couldn't list releases (HTTP 403)");
});

test("createUpdateChecker applies jitter within the jitterRatio bounds", async () => {
  let t = 0;
  const minute = 60 * 1000;
  let minCalls = 0;
  const minCheck = createUpdateChecker({
    env: {}, version: "0.1.0", now: () => t,
    ttlMs: 15 * minute, jitterRatio: 0.15, random: () => 0,
    fetchImpl: async () => { minCalls++; return json([release("v0.1.2")]); },
  });
  await minCheck();
  t = 764 * 1000;
  await minCheck();
  assert.equal(minCalls, 1);
  t = 766 * 1000;
  await minCheck();
  assert.equal(minCalls, 2);

  let maxCalls = 0;
  t = 0;
  const maxCheck = createUpdateChecker({
    env: {}, version: "0.1.0", now: () => t,
    ttlMs: 15 * minute, jitterRatio: 0.15, random: () => 1,
    fetchImpl: async () => { maxCalls++; return json([release("v0.1.2")]); },
  });
  await maxCheck();
  t = 1034 * 1000;
  await maxCheck();
  assert.equal(maxCalls, 1);
  t = 1036 * 1000;
  await maxCheck();
  assert.equal(maxCalls, 2);
});

test("a forced check waits out a background conditional check instead of taking its 304", async () => {
  const sent: (string | undefined)[] = [];
  let release304: () => void = () => {};
  const mockFetch: FetchJson = async (_url, init) => {
    const conditional = (init?.headers as Record<string, string>)["if-none-match"];
    sent.push(conditional);
    if (sent.length === 1) return { ok: true, status: 200, headers: { etag: '"v1"' }, json: async () => [release("v0.2.0")] };
    if (conditional) {
      await new Promise<void>((resolve) => { release304 = resolve; });
      return { ok: false, status: 304, headers: {} };
    }
    return { ok: true, status: 200, headers: { etag: '"v2"' }, json: async () => [release("v0.3.0")] };
  };
  let t = 0;
  const check = createUpdateChecker({ env: {}, version: "0.1.0", fetchImpl: mockFetch, now: () => t });
  await check();
  t = 16 * 60 * 1000;
  const background = check();
  const forced = check({ force: true });
  const forcedToo = check({ force: true });
  await new Promise((resolve) => setImmediate(resolve));
  release304();
  assert.equal((await background).latest?.version, "0.2.0");
  assert.equal((await forced).latest?.version, "0.3.0");
  assert.equal(await forcedToo, await forced);
  assert.deepEqual(sent, [undefined, '"v1"', undefined]);
});

test("release channel normalization maps legacy preview to nightly and validates explicit inputs", () => {
  assert.equal(normalizeReleaseChannel("stable"), "stable");
  assert.equal(normalizeReleaseChannel("nightly"), "nightly");
  assert.equal(normalizeReleaseChannel("preview"), "nightly");
  assert.equal(normalizeReleaseChannel("  PREVIEW "), "nightly");
  assert.equal(normalizeReleaseChannel(undefined), "stable");
  assert.equal(normalizeReleaseChannel("unknown", "nightly"), "nightly");

  assert.equal(parseReleaseChannel("stable"), "stable");
  assert.equal(parseReleaseChannel("nightly"), "nightly");
  assert.equal(parseReleaseChannel("preview"), "nightly");
  assert.throws(() => parseReleaseChannel("canary"), /Unknown release channel/);
  assert.throws(() => parseReleaseChannel(undefined), /Unknown release channel/);

  assert.equal(channelFor("0.1.40"), "stable");
  assert.equal(channelFor("0.1.41-nightly.20261210.42"), "nightly");
  assert.equal(channelFor("0.2.0-preview.1"), "nightly");
  assert.equal(isNightlyVersion("v0.1.41-nightly.20261210.42"), true);
  assert.equal(isNightlyVersion("0.2.0-preview.1"), false);
  assert.equal(isNightlyVersion("0.1.40"), false);
  assert.deepEqual(parseNightlyVersion("v0.2.0-nightly.20261210.7"), {
    baseVersion: "0.2.0",
    date: "20261210",
    runNumber: 7,
  });
});

test("nightly semver comparison handles dates, numeric run numbers, and stable precedence", () => {
  assert.ok(compareVersions("0.2.0-nightly.20261210.10", "0.2.0-nightly.20261210.2") > 0);
  assert.ok(compareVersions("0.2.0-nightly.20261211.1", "0.2.0-nightly.20261210.99") > 0);
  assert.ok(compareVersions("0.2.0-nightly.20261210.1", "0.2.0") < 0);
  assert.ok(compareVersions("0.2.0-nightly.20261210.1", "0.1.40") > 0);
  assert.ok(compareVersions("0.1.41-nightly.20261210.1", "0.1.40") > 0);
  assert.ok(compareVersions("0.2.0", "0.1.41-nightly.20261210.99") > 0);
  assert.equal(compareVersions("v0.2.0-nightly.20261210.5", "0.2.0-nightly.20261210.5"), 0);
  assert.throws(() => compareVersions("0.2.0-", "0.2.0"));
  assert.throws(() => compareVersions("0.2.0-nightly..1", "0.2.0"));
});

test("findRelease discovers nightly releases, honors channel boundaries, and skips incomplete uploads", async () => {
  const list = [
    // Incomplete nightly (missing SHA256SUMS) must be skipped instead of breaking discovery.
    release("v0.1.41-nightly.20261210.12", { prerelease: true, assets: [{ name: "threebot-0.1.41-nightly.20261210.12.tar.gz", browser_download_url: "https://dl.test/incomplete.tar.gz" }] }),
    release("v0.1.41-nightly.20261210.10", { prerelease: true }),
    release("v0.1.41-nightly.20261210.2", { prerelease: true }),
    // Even if a nightly tag accidentally omits prerelease=true on GitHub, stable must never select it.
    release("v0.1.41-nightly.20261209.99", { prerelease: false }),
    release("v0.1.40"),
    release("v0.1.39"),
  ];
  const fetchImpl = async () => json(list);

  const stable = await findRelease({ fetchImpl, env: {}, channel: "stable" });
  assert.equal(stable!.version, "0.1.40");
  assert.equal(stable!.channel, "stable");
  assert.equal(stable!.prerelease, false);

  const nightly = await findRelease({ fetchImpl, env: {}, channel: "nightly" });
  assert.equal(nightly!.version, "0.1.41-nightly.20261210.10");
  assert.equal(nightly!.channel, "nightly");
  assert.equal(nightly!.prerelease, true);

  const legacyPreview = await findRelease({ fetchImpl, env: {}, channel: "preview" });
  assert.equal(legacyPreview!.version, "0.1.41-nightly.20261210.10");
  assert.equal(legacyPreview!.channel, "nightly");

  // Once stable 0.2.0 ships, nightly follows it until 0.2.1-nightly.* arrives.
  const withStable020 = async () => json([
    release("v0.2.0"),
    release("v0.2.0-nightly.20261210.10", { prerelease: true }),
  ]);
  assert.equal((await findRelease({ fetchImpl: withStable020, env: {}, channel: "nightly" }))!.version, "0.2.0");
});

test("createUpdateChecker tracks nightly channel, supports legacy preview, and switches back to stable", async () => {
  const list = async () => json([
    release("v0.1.41-nightly.20261210.10", { prerelease: true }),
    release("v0.1.41-nightly.20261210.2", { prerelease: true }),
    release("v0.1.40"),
  ]);

  const onNightly = await createUpdateChecker({ env: {}, version: "0.1.41-nightly.20261210.2", fetchImpl: list })();
  assert.equal(onNightly.channel, "nightly");
  assert.equal(onNightly.updateAvailable, true);
  assert.equal(onNightly.latest?.version, "0.1.41-nightly.20261210.10");

  // Dynamic channel switch from stable -> nightly -> stable invalidates cache cleanly.
  let activeChannel: ReleaseChannel = "stable";
  const checker = createUpdateChecker({ env: {}, version: "0.1.40", channel: () => activeChannel, fetchImpl: list });
  const initial = await checker();
  assert.equal(initial.channel, "stable");
  assert.equal(initial.updateAvailable, false);
  assert.equal(initial.latest?.version, "0.1.40");

  activeChannel = "nightly";
  const switchedToNightly = await checker();
  assert.equal(switchedToNightly.channel, "nightly");
  assert.equal(switchedToNightly.updateAvailable, true);
  assert.equal(switchedToNightly.latest?.version, "0.1.41-nightly.20261210.10");

  // Switching a nightly install back to stable marks the latest stable release as available.
  const backToStable = await createUpdateChecker({ env: {}, version: "0.1.41-nightly.20261210.10", channel: "stable", fetchImpl: list })();
  assert.equal(backToStable.channel, "stable");
  assert.equal(backToStable.updateAvailable, true);
  assert.equal(backToStable.latest?.version, "0.1.40");
});

test("nightly releases verify SHA-256 checksums and preserve rollback to the previous stable version", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "tb-nightly-"));
  const make = (version: string, tamper = false) => {
    const archive = fakeArchive(version);
    const sum = createHash("sha256").update(archive).digest("hex");
    return {
      release: { version, archive: `https://dl.test/${version}.tgz`, sums: `https://dl.test/${version}.sums` },
      files: {
        [`https://dl.test/${version}.tgz`]: tamper ? Buffer.concat([archive, Buffer.from("!")]) : archive,
        [`https://dl.test/${version}.sums`]: Buffer.from(`${sum}  threebot-${version}.tar.gz\n`),
      },
    };
  };
  const npm = path.join(tmpdir(), `noop-npm-nightly-${process.pid}${process.platform === "win32" ? ".cmd" : ""}`);
  writeFileSync(npm, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") chmodSync(npm, 0o755);

  const stablePkg = make("0.1.40");
  const stableDir = await installRelease(stablePkg.release, { home, fetchImpl: serveFiles(stablePkg.files), npm });
  await activate(stableDir, home);

  const tamperedNightly = make("0.1.41-nightly.20261210.7", true);
  await assert.rejects(
    installRelease(tamperedNightly.release, { home, fetchImpl: serveFiles(tamperedNightly.files), npm }),
    /Checksum mismatch/,
  );
  assert.equal(existsSync(path.join(runtimePaths(home).versions, "0.1.41-nightly.20261210.7")), false);

  const goodNightly = make("0.1.41-nightly.20261210.7");
  const nightlyDir = await installRelease(goodNightly.release, { home, fetchImpl: serveFiles(goodNightly.files), npm });
  await activate(nightlyDir, home);
  assert.equal(await readLink(runtimePaths(home).current), nightlyDir);
  assert.equal(await readLink(runtimePaths(home).previous), stableDir);

  // Simulated startup failure rolls back to stable 0.1.40.
  assert.equal(await rollback(home), stableDir);
  assert.equal(await readLink(runtimePaths(home).current), stableDir);
});

test("detectInstallKind distinguishes Windows installer builds, managed runtimes, and git source checkouts", () => {
  const base = mkdtempSync(path.join(tmpdir(), "tb-kind-"));
  try {
    const home = path.join(base, "home");

    // 1. Managed runtime install: THREEBOT_HOME/runtime/versions/<v>
    const runtimeVersionDir = path.join(home, "runtime", "versions", "0.1.43");
    mkdirSync(runtimeVersionDir, { recursive: true });
    assert.equal(detectInstallKind({ root: runtimeVersionDir, home, env: {}, platform: "win32" }), "runtime");
    assert.equal(isWindowsInstallerInstall({ root: runtimeVersionDir, home, env: {}, platform: "win32" }), false);

    // 2. Windows installer layout: <installDir>/Threebot.exe + <installDir>/app/VERSION
    const winInstall = path.join(base, "Programs", "Threebot");
    const winApp = path.join(winInstall, "app");
    mkdirSync(winApp, { recursive: true });
    writeFileSync(path.join(winInstall, "Threebot.exe"), "stub-exe");
    writeFileSync(path.join(winApp, "VERSION"), "0.1.43");

    assert.equal(isWindowsInstallerInstall({ root: winApp, home, env: {}, platform: "win32" }), true);
    assert.equal(detectInstallKind({ root: winApp, home, env: {}, platform: "win32" }), "windows-installer");
    // Same directory on Linux/macOS is never treated as a Windows installer.
    assert.equal(isWindowsInstallerInstall({ root: winApp, home, env: {}, platform: "linux" }), false);
    assert.equal(detectInstallKind({ root: winApp, home, env: {}, platform: "darwin" }), "source");
    // Explicit opt-out via THREEBOT_WINDOWS_LAUNCHER=0.
    assert.equal(isWindowsInstallerInstall({ root: winApp, home, env: { THREEBOT_WINDOWS_LAUNCHER: "0" }, platform: "win32" }), false);

    // 3. Explicit launcher env var on Windows without .git
    const customApp = path.join(base, "custom-win");
    mkdirSync(customApp, { recursive: true });
    assert.equal(detectInstallKind({ root: customApp, home, env: { THREEBOT_WINDOWS_LAUNCHER: "1" }, platform: "win32" }), "windows-installer");
    assert.equal(detectInstallKind({ root: customApp, home, env: {}, platform: "win32" }), "source");

    // 4. Git source checkout (directory .git or worktree file .git) is NEVER a Windows installer.
    const gitClone = path.join(base, "clone", "app");
    mkdirSync(path.join(gitClone, ".git"), { recursive: true });
    writeFileSync(path.join(base, "clone", "Threebot.exe"), "stub-exe");
    writeFileSync(path.join(gitClone, "VERSION"), "0.1.43");
    assert.equal(detectInstallKind({ root: gitClone, home, env: { THREEBOT_WINDOWS_LAUNCHER: "1" }, platform: "win32" }), "source");

    const gitWorktree = path.join(base, "worktree");
    mkdirSync(gitWorktree, { recursive: true });
    writeFileSync(path.join(gitWorktree, ".git"), "gitdir: ../.git/worktrees/wt\n");
    assert.equal(detectInstallKind({ root: gitWorktree, home, env: { THREEBOT_WINDOWS_LAUNCHER: "1" }, platform: "win32" }), "source");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("validateWindowsReleaseUrl allows only trusted HTTPS GitHub release URLs and rejects all others", () => {
  const version = "0.1.44";
  const exe = windowsInstallerAssetName(version);
  assert.equal(
    validateWindowsReleaseUrl(`https://github.com/swk-tools/threebot/releases/download/v${version}/${exe}`, { version, filename: exe }).hostname,
    "github.com",
  );
  assert.equal(
    validateWindowsReleaseUrl("https://objects.githubusercontent.com/github-production-release-asset/12345", { allowRedirectTarget: true }).hostname,
    "objects.githubusercontent.com",
  );
  assert.equal(
    validateWindowsReleaseUrl("https://release-assets.githubusercontent.com/github-production-release-asset/12345", { allowRedirectTarget: true }).hostname,
    "release-assets.githubusercontent.com",
  );

  // Reject HTTP, untrusted hosts, direct CDN initial URLs, wrong repo, credentials, non-443 ports, and traversal.
  for (const bad of [
    `http://github.com/swk-tools/threebot/releases/download/v${version}/${exe}`,
    "https://objects.githubusercontent.com/github-production-release-asset/12345",
    "https://release-assets.githubusercontent.com/github-production-release-asset/12345",
    `https://evil.example.com/swk-tools/threebot/releases/download/v${version}/${exe}`,
    `https://github.com.evil.example/swk-tools/threebot/releases/download/v${version}/${exe}`,
    `https://github.com/attacker/threebot/releases/download/v${version}/${exe}`,
    `https://github.com/swk-tools/threebot/releases/download/v${version}/other.exe`,
    `https://user:pass@github.com/swk-tools/threebot/releases/download/v${version}/${exe}`,
    `https://github.com:8443/swk-tools/threebot/releases/download/v${version}/${exe}`,
    `https://github.com/swk-tools/threebot/releases/download/v${version}/../${exe}`,
    `https://github.com/swk-tools/threebot/releases/download/v${version}/%2e%2e/${exe}`,
    "file:///C:/Windows/System32/calc.exe",
    "not a url",
  ]) {
    assert.throws(() => validateWindowsReleaseUrl(bad, { version, filename: exe }), `should reject ${bad}`);
  }
});

test("downloadAndLaunchWindowsInstaller verifies SHA256SUMS-windows across HTTPS redirects and launches with Inno Setup flags", async () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), "tb-win-ok-"));
  try {
    const version = "0.1.44";
    const exeName = windowsInstallerAssetName(version);
    const exeBytes = Buffer.from("MZ-fake-signed-inno-installer-payload-0.1.44");
    const sha256 = createHash("sha256").update(exeBytes).digest("hex");
    const sumsBytes = Buffer.from(
      `${"00".repeat(32)}  Threebot-${version}-win64.zip\n${sha256}  ${exeName}\n`,
      "utf8",
    );
    const exeInitial = `https://github.com/swk-tools/threebot/releases/download/v${version}/${exeName}`;
    const exeRedirect = "https://release-assets.githubusercontent.com/github-production-release-asset/999/installer";
    const sumsInitial = `https://github.com/swk-tools/threebot/releases/download/v${version}/${WINDOWS_SUMS_ASSET}`;
    const sumsRedirect = "https://objects.githubusercontent.com/github-production-release-asset/999/sums";

    const fetched: string[] = [];
    const fetchImpl: FetchBytes = async (url, init) => {
      assert.equal(init?.redirect, "manual", "must handle redirects manually for strict HTTPS host validation");
      fetched.push(url);
      if (url === exeInitial) return { ok: false, status: 302, headers: { location: exeRedirect } };
      if (url === sumsInitial) return { ok: false, status: 302, headers: { location: sumsRedirect } };
      if (url === exeRedirect) return { ok: true, status: 200, url: exeRedirect, arrayBuffer: async () => exeBytes as unknown as ArrayBuffer };
      if (url === sumsRedirect) return { ok: true, status: 200, url: sumsRedirect, arrayBuffer: async () => sumsBytes as unknown as ArrayBuffer };
      return { ok: false, status: 404 };
    };

    const spawned: { command: string; args: readonly string[]; options: SpawnOptions; unrefCalled: boolean }[] = [];
    const spawnImpl = (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
      const record = { command, args, options, unrefCalled: false };
      spawned.push(record);
      return { unref() { record.unrefCalled = true; } } as unknown as ChildProcess;
    };

    const logs: string[] = [];
    const result = await downloadAndLaunchWindowsInstaller(
      { version, windowsInstaller: exeInitial, windowsSums: sumsInitial },
      { fetchImpl, spawnImpl, tmpRoot, log: (line) => logs.push(line) },
    );

    assert.equal(result.version, version);
    assert.equal(result.sha256, sha256);
    assert.equal(path.basename(result.installerPath), exeName);
    assert.equal(existsSync(result.installerPath), true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].command, result.installerPath);
    assert.deepEqual(spawned[0].args, [...WINDOWS_INSTALLER_FLAGS]);
    assert.equal(spawned[0].options.detached, true);
    assert.equal(spawned[0].options.stdio, "ignore");
    assert.equal(spawned[0].unrefCalled, true);
    assert.ok(fetched.includes(exeRedirect));
    assert.ok(fetched.includes(sumsRedirect));
    assert.ok(logs.some((l) => l.includes("Checksum OK")));
    assert.ok(logs.some((l) => l.includes("Launching verified Windows installer")));
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("downloadAndLaunchWindowsInstaller fails closed and deletes temp dir on mismatch, missing entry, bad URL, or non-HTTPS redirect", async () => {
  const version = "0.1.44";
  const exeName = windowsInstallerAssetName(version);
  const exeUrl = `https://github.com/swk-tools/threebot/releases/download/v${version}/${exeName}`;
  const sumsUrl = `https://github.com/swk-tools/threebot/releases/download/v${version}/${WINDOWS_SUMS_ASSET}`;
  const exeBytes = Buffer.from("installer-bytes");
  const goodHash = createHash("sha256").update(exeBytes).digest("hex");

  let spawnCalls = 0;
  const neverSpawn = (): ChildProcess => {
    spawnCalls++;
    throw new Error("spawn must never be called on failure");
  };

  // 1. Checksum mismatch
  {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "tb-win-mismatch-"));
    try {
      const fetchImpl: FetchBytes = async (url) => {
        if (url === exeUrl) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from("tampered-bytes") as unknown as ArrayBuffer };
        if (url === sumsUrl) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(`${goodHash}  ${exeName}\n`) as unknown as ArrayBuffer };
        return { ok: false, status: 404 };
      };
      await assert.rejects(
        downloadAndLaunchWindowsInstaller({ version, windowsInstaller: exeUrl, windowsSums: sumsUrl }, { fetchImpl, spawnImpl: neverSpawn, tmpRoot }),
        /Checksum mismatch/,
      );
      assert.deepEqual(readdirSync(tmpRoot), [], "temp dir must be deleted on checksum mismatch");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // 2. Missing entry in SHA256SUMS-windows
  {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "tb-win-missing-entry-"));
    try {
      const fetchImpl: FetchBytes = async (url) => {
        if (url === exeUrl) return { ok: true, status: 200, arrayBuffer: async () => exeBytes as unknown as ArrayBuffer };
        if (url === sumsUrl) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(`${goodHash}  Threebot-${version}-win64.zip\n`) as unknown as ArrayBuffer };
        return { ok: false, status: 404 };
      };
      await assert.rejects(
        downloadAndLaunchWindowsInstaller({ version, windowsInstaller: exeUrl, windowsSums: sumsUrl }, { fetchImpl, spawnImpl: neverSpawn, tmpRoot }),
        /SHA256SUMS-windows has no entry/,
      );
      assert.deepEqual(readdirSync(tmpRoot), [], "temp dir must be deleted on missing checksum entry");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // 3. Non-HTTPS redirect (downgrade attack)
  {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "tb-win-http-redir-"));
    try {
      const fetchImpl: FetchBytes = async (url) => {
        if (url === exeUrl) return { ok: false, status: 302, headers: { location: `http://objects.githubusercontent.com/downgrade/${exeName}` } };
        if (url === sumsUrl) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(`${goodHash}  ${exeName}\n`) as unknown as ArrayBuffer };
        return { ok: false, status: 404 };
      };
      await assert.rejects(
        downloadAndLaunchWindowsInstaller({ version, windowsInstaller: exeUrl, windowsSums: sumsUrl }, { fetchImpl, spawnImpl: neverSpawn, tmpRoot }),
        /non-HTTPS/i,
      );
      assert.deepEqual(readdirSync(tmpRoot), [], "temp dir must be deleted on non-HTTPS redirect");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // 4. Redirect to untrusted third-party host
  {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "tb-win-evil-redir-"));
    try {
      const fetchImpl: FetchBytes = async (url) => {
        if (url === exeUrl) return { ok: false, status: 302, headers: { location: "https://attacker.example/evil.exe" } };
        if (url === sumsUrl) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(`${goodHash}  ${exeName}\n`) as unknown as ArrayBuffer };
        return { ok: false, status: 404 };
      };
      await assert.rejects(
        downloadAndLaunchWindowsInstaller({ version, windowsInstaller: exeUrl, windowsSums: sumsUrl }, { fetchImpl, spawnImpl: neverSpawn, tmpRoot }),
        /untrusted Windows release host/i,
      );
      assert.deepEqual(readdirSync(tmpRoot), [], "temp dir must be deleted on untrusted redirect");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // 5. Missing assets or bad initial URL fails before creating temp dir
  {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "tb-win-bad-url-"));
    try {
      await assert.rejects(
        downloadAndLaunchWindowsInstaller({ version, windowsInstaller: null, windowsSums: sumsUrl }, { spawnImpl: neverSpawn, tmpRoot }),
        /missing verified Windows installer assets/i,
      );
      await assert.rejects(
        downloadAndLaunchWindowsInstaller({ version, windowsInstaller: `https://evil.test/${exeName}`, windowsSums: sumsUrl }, { spawnImpl: neverSpawn, tmpRoot }),
        /untrusted Windows release host/i,
      );
      assert.deepEqual(readdirSync(tmpRoot), []);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  assert.equal(spawnCalls, 0);
});

test("update routes expose installKind, run verified Windows installer updates, log to update.log, and reject source self-updates", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-routes-win-"));
  try {
    const appDir = path.join(dir, "app");
    const dataRoot = path.join(dir, "data");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(dataRoot, { recursive: true });

    const targetVersion = "0.1.44";
    const exeName = windowsInstallerAssetName(targetVersion);
    const exeUrl = `https://github.com/swk-tools/threebot/releases/download/v${targetVersion}/${exeName}`;
    const sumsUrl = `https://github.com/swk-tools/threebot/releases/download/v${targetVersion}/${WINDOWS_SUMS_ASSET}`;
    const exeBytes = Buffer.from("MZ-verified-win-setup-0.1.44");
    const sha256 = createHash("sha256").update(exeBytes).digest("hex");

    const fetchReleases: FetchJson = async () => json([
      release(`v${targetVersion}`, {
        assets: [
          { name: `threebot-${targetVersion}.tar.gz`, browser_download_url: `https://github.com/swk-tools/threebot/releases/download/v${targetVersion}/threebot-${targetVersion}.tar.gz` },
          { name: "SHA256SUMS", browser_download_url: `https://github.com/swk-tools/threebot/releases/download/v${targetVersion}/SHA256SUMS` },
          { name: exeName, browser_download_url: exeUrl },
          { name: WINDOWS_SUMS_ASSET, browser_download_url: sumsUrl },
        ],
      }),
    ]);
    const fetchBytes: FetchBytes = async (url) => {
      if (url === exeUrl) return { ok: true, status: 200, arrayBuffer: async () => exeBytes as unknown as ArrayBuffer };
      if (url === sumsUrl) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(`${sha256}  ${exeName}\n`) as unknown as ArrayBuffer };
      return { ok: false, status: 404 };
    };

    const launches: { command: string; args: readonly string[] }[] = [];
    const responses: { status: number; body: any }[] = [];
    const send = (_res: any, status: number, body: any) => { responses.push({ status, body }); };
    const noopReq = (method: string, reqPath: string, body?: unknown) => ({
      req: { method, url: reqPath, headers: { "content-type": "application/json" } } as any,
      res: {} as any,
      url: new URL(reqPath, "http://127.0.0.1:3780"),
      body,
    });

    let channel: ReleaseChannel = "stable";
    const winRoutes = createUpdateRoutes({
      appDir,
      dataRoot,
      version: "0.1.43",
      selfUpdating: false,
      secondaryProfile: false,
      installKind: "windows-installer",
      getUpdateChannel: () => channel,
      setUpdateChannel: async (c) => { channel = parseReleaseChannel(c); return channel; },
      busyThreads: async () => [],
      send,
      readBody: async () => ({ auto: true }),
      requireJson: () => {},
      fetchReleases,
      fetchBytes,
      spawnInstaller: (command, args) => {
        launches.push({ command, args });
        return { unref() {} } as unknown as ChildProcess;
      },
    });

    // GET /api/system reports windows-installer capabilities and trusted installer link.
    const sysReq = noopReq("GET", "/api/system");
    await winRoutes.handle(sysReq.req, sysReq.res, sysReq.url);
    assert.equal(responses[0].status, 200);
    assert.equal(responses[0].body.installKind, "windows-installer");
    assert.equal(responses[0].body.canUpdate, true);
    assert.equal(responses[0].body.canAutoUpdate, false);
    assert.equal(responses[0].body.auto, false);
    assert.equal(responses[0].body.latest.windowsInstallerUrl, exeUrl);

    // Enabling auto-update is rejected on Windows installer builds.
    const autoReq = noopReq("PUT", "/api/system/auto-update");
    await winRoutes.handle(autoReq.req, autoReq.res, autoReq.url);
    assert.equal(responses[1].status, 409);

    // Concurrent POST /api/system/update requests coalesce onto a single download & installer launch.
    const updReq1 = noopReq("POST", "/api/system/update");
    const updReq2 = noopReq("POST", "/api/system/update");
    await Promise.all([
      winRoutes.handle(updReq1.req, updReq1.res, updReq1.url),
      winRoutes.handle(updReq2.req, updReq2.res, updReq2.url),
    ]);
    const expectedPayload = {
      started: true,
      version: targetVersion,
      method: "windows-installer",
      message: `Launching Threebot v${targetVersion} installer… Threebot will restart shortly.`,
    };
    assert.equal(responses[2].status, 202);
    assert.deepEqual(responses[2].body, expectedPayload);
    assert.equal(responses[3].status, 202);
    assert.deepEqual(responses[3].body, expectedPayload);
    assert.equal(launches.length, 1, "concurrent clicks must never launch the installer twice");
    assert.equal(path.basename(launches[0].command), exeName);
    assert.deepEqual(launches[0].args, [...WINDOWS_INSTALLER_FLAGS]);
    const logContent = readFileSync(updateLogFile(dataRoot), "utf8");
    assert.match(logContent, /Windows installer update: 0\.1\.43 → 0\.1\.44/);
    assert.match(logContent, /Checksum OK/);
    assert.match(logContent, /Launching verified Windows installer/);

    // Source checkout exposes canUpdate: false and refuses POST /api/system/update.
    const srcResponses: { status: number; body: any }[] = [];
    const srcRoutes = createUpdateRoutes({
      appDir,
      dataRoot,
      version: "0.1.43",
      selfUpdating: false,
      secondaryProfile: false,
      installKind: "source",
      getUpdateChannel: () => "stable",
      setUpdateChannel: async () => "stable",
      busyThreads: async () => [],
      send: (_res: any, status: number, body: any) => { srcResponses.push({ status, body }); },
      readBody: async () => ({}),
      requireJson: () => {},
      fetchReleases,
    });
    const srcSys = noopReq("GET", "/api/system");
    await srcRoutes.handle(srcSys.req, srcSys.res, srcSys.url);
    assert.equal(srcResponses[0].status, 200);
    assert.equal(srcResponses[0].body.installKind, "source");
    assert.equal(srcResponses[0].body.canUpdate, false);
    assert.equal(srcResponses[0].body.canAutoUpdate, false);
    await assert.rejects(srcRoutes.startSelfUpdate(), (err: any) => err?.status === 409);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tarCommand uses Windows' own bsdtar so Git Bash's GNU tar never reads C:\\ as a remote host", () => {
  assert.equal(tarCommand({ platform: "linux", env: {} }), "tar");
  assert.equal(tarCommand({ platform: "darwin", env: {} }), "tar");
  const seen: string[] = [];
  const bsdtar = tarCommand({ platform: "win32", env: { SystemRoot: "D:\\Windows" }, exists: (file) => { seen.push(file); return true; } });
  assert.equal(bsdtar, "D:\\Windows\\System32\\tar.exe");
  assert.deepEqual(seen, ["D:\\Windows\\System32\\tar.exe"]);
  // No System32 tar (a stripped image): fall back to PATH; installRelease passes relative names, so GNU tar copes.
  assert.equal(tarCommand({ platform: "win32", env: { SystemRoot: "C:\\Windows" }, exists: () => false }), "tar");
  // A relative SystemRoot is never trusted as an absolute tool path.
  assert.equal(tarCommand({ platform: "win32", env: { SystemRoot: "Windows" }, exists: () => true }), "tar");
  if (process.platform === "win32") assert.match(tarCommand(), /System32[\\/]tar\.exe$/i);
});

/** A fake installed version folder with a file inside, to prove a link swap never deletes through the link. */
function versionDir(home: string, version: string) {
  const dir = path.join(runtimePaths(home).versions, version);
  mkdirSync(path.join(dir, "server"), { recursive: true });
  writeFileSync(path.join(dir, "server", "cli.mjs"), `// ${version}`);
  writeFileSync(path.join(dir, ".install-complete"), "ok\n");
  return dir;
}

test("swapping current and previous replaces only the links (junctions on Windows), never what they point at", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "tb-swap-"));
  try {
    const paths = runtimePaths(home);
    const v1 = versionDir(home, "1.0.0"), v2 = versionDir(home, "1.0.1");
    assert.equal(await activate(v1, home), null);
    assert.equal(await activate(v2, home), v1);
    for (const link of [paths.current, paths.previous]) {
      assert.ok(lstatSync(link).isSymbolicLink(), `${path.basename(link)} is a link (a junction on Windows)`);
    }
    // Reads through the link reach the version folder.
    assert.equal(readFileSync(path.join(paths.current, "server", "cli.mjs"), "utf8"), "// 1.0.1");
    assert.equal(await rollback(home), v1);
    assert.equal(await readLink(paths.current), v1);
    assert.equal(existsSync(paths.previous), false);
    // Both version folders and their files survived every swap and the removal of `previous`.
    assert.equal(readFileSync(path.join(v1, "server", "cli.mjs"), "utf8"), "// 1.0.0");
    assert.equal(readFileSync(path.join(v2, "server", "cli.mjs"), "utf8"), "// 1.0.1");
    // No temporary or set-aside links are left beside them.
    assert.deepEqual(readdirSync(paths.runtime).sort(), ["current", "versions"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a real folder where current should be is refused rather than deleted", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "tb-swap-real-"));
  try {
    const paths = runtimePaths(home);
    const v1 = versionDir(home, "1.0.0");
    mkdirSync(paths.current, { recursive: true });
    writeFileSync(path.join(paths.current, "keep.txt"), "user data");
    await assert.rejects(activate(v1, home), /real folder/);
    assert.equal(readFileSync(path.join(paths.current, "keep.txt"), "utf8"), "user data");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("switchVersion keeps a version that answers and rolls a silent one back, end to end on real links", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "tb-switch-"));
  try {
    const paths = runtimePaths(home);
    const v1 = versionDir(home, "1.0.0"), v2 = versionDir(home, "1.0.1");
    versionDir(home, "0.9.0"); // an old version prune should remove
    await activate(v1, home);
    const log: string[] = [];
    const restarts: (string | null)[] = [];
    // The "service" runs whatever current points at; the health check sees that version.
    const running = async () => path.basename((await readLink(paths.current))!);
    const restart = async () => { restarts.push(await running()); };

    // 1.0.1 answers: kept, and versions other than current and previous are pruned.
    const ok = await switchVersion(v2, { home, version: "1.0.1", restart, log: (l) => log.push(l), healthy: async (want) => (await running()) === (want ?? (await running())) });
    assert.deepEqual(ok, { ok: true, removed: ["0.9.0"] });
    assert.equal(await readLink(paths.current), v2);
    assert.deepEqual(restarts, ["1.0.1"]);

    // 1.0.2 never answers: current goes back to 1.0.1, which is restarted and answers.
    const v3 = versionDir(home, "1.0.2");
    const asked: (string | null)[] = [];
    const bad = await switchVersion(v3, {
      home,
      version: "1.0.2",
      restart,
      log: (l) => log.push(l),
      healthy: async (want) => { asked.push(want); return want === null && (await running()) === "1.0.1"; },
    });
    assert.deepEqual(bad, { ok: false, back: v2, backHealthy: true });
    assert.equal(await readLink(paths.current), v2);
    assert.equal(existsSync(paths.previous), false);
    assert.deepEqual(restarts, ["1.0.1", "1.0.2", "1.0.1"]);
    assert.deepEqual(asked, ["1.0.2", null]);
    assert.ok(log.some((l) => /1\.0\.2 didn't answer; rolling back/.test(l)));
    // The failed version stays installed (the notice says "rolled back"), and nothing under the links was lost.
    assert.ok(existsSync(path.join(v3, ".install-complete")));
    assert.ok(existsSync(path.join(v2, "server", "cli.mjs")));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("switchVersion rolls back when the restart itself fails or throws, and never throws with the new version selected", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "tb-switch-"));
  try {
    const paths = runtimePaths(home);
    const v1 = versionDir(home, "1.0.0"), v2 = versionDir(home, "2.0.0");
    await activate(v1, home);
    const running = async () => path.basename((await readLink(paths.current))!);
    const restarts: string[] = [];
    const asked: (string | null)[] = [];
    const log: string[] = [];
    // 2.0.0's restart throws (say its log can't be opened, or node is gone); 1.0.0 restarts and answers.
    const restart = async () => {
      restarts.push(await running());
      if ((await running()) === "2.0.0") throw new Error("EPERM: operation not permitted, open 'gateway.log'");
    };
    const healthy = async (want: string | null) => { asked.push(want); return want === null && (await running()) === "1.0.0"; };
    assert.deepEqual(await switchVersion(v2, { home, version: "2.0.0", restart, healthy, log: (l) => log.push(l) }), { ok: false, back: v1, backHealthy: true });
    assert.equal(await readLink(paths.current), v1);
    assert.deepEqual(restarts, ["2.0.0", "1.0.0"]);
    assert.deepEqual(asked, [null]);
    assert.ok(log.some((l) => /Couldn't restart on 2\.0\.0 \(EPERM.*\); rolling back/.test(l)));

    // Both restarts fail: still rolled back, reported as not answering, without asking the health check.
    asked.length = 0;
    const down = async () => { throw new Error("Threebot's runner script is missing"); };
    assert.deepEqual(await switchVersion(v2, { home, version: "2.0.0", restart: down, healthy, log: (l) => log.push(l) }), { ok: false, back: v1, backHealthy: false });
    assert.equal(await readLink(paths.current), v1);
    assert.deepEqual(asked, []);
    assert.ok(log.some((l) => /Couldn't restart on 1\.0\.0 \(Threebot's runner script is missing\)/.test(l)));

    // A restart that throws before it returns a promise counts the same, on the way forward and back.
    let calls = 0;
    const throwsAtOnce = (): Promise<void> => { calls += 1; if (calls === 1) throw new Error("spawn EINVAL"); return Promise.resolve(); };
    assert.deepEqual(await switchVersion(v2, { home, version: "2.0.0", restart: throwsAtOnce, healthy, log: (l) => log.push(l) }), { ok: false, back: v1, backHealthy: true });
    assert.equal(await readLink(paths.current), v1);
    assert.equal(calls, 2);
    const alwaysThrows = (): Promise<void> => { throw new Error("spawn EINVAL"); };
    assert.deepEqual(await switchVersion(v2, { home, version: "2.0.0", restart: alwaysThrows, healthy, log: (l) => log.push(l) }), { ok: false, back: v1, backHealthy: false });
    assert.equal(await readLink(paths.current), v1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("prune keeps the linked versions even when the link was made through a differently spelled home", async () => {
  const realHome = realpathSync(mkdtempSync(path.join(tmpdir(), "tb-prune-")));
  const linkedHome = path.join(mkdtempSync(path.join(tmpdir(), "tb-prune-link-")), "home");
  try {
    symlinkSync(realHome, linkedHome, process.platform === "win32" ? "junction" : undefined);
    const v1 = versionDir(realHome, "1.0.0");
    versionDir(realHome, "1.0.1");
    // `current` is made through the linked spelling (as a short 8.3 THREEBOT_HOME would be on Windows).
    await activate(path.join(runtimePaths(linkedHome).versions, "1.0.0"), linkedHome);
    assert.deepEqual(await prune(realHome), ["1.0.1"]);
    assert.ok(existsSync(path.join(v1, "server", "cli.mjs")));
  } finally {
    rmSync(linkedHome, { force: true, recursive: false });
    rmSync(realHome, { recursive: true, force: true });
  }
});

test("the launcher's update record is read strictly, and only a rollback of that version counts", () => {
  const home = mkdtempSync(path.join(tmpdir(), "tb-winrec-"));
  try {
    assert.equal(readWindowsUpdateRecord(home), null);
    const write = (value: unknown) => writeFileSync(path.join(home, WINDOWS_UPDATE_RECORD), typeof value === "string" ? value : JSON.stringify(value));
    write({ kind: "rolledBack", from: "0.1.55", to: "0.1.56-nightly.20261214.3", at: "2026-12-14T10:00:00Z", healthy: true, reason: "it didn't answer within 1m30s" });
    assert.deepEqual(readWindowsUpdateRecord(home), { kind: "rolledBack", from: "0.1.55", to: "0.1.56-nightly.20261214.3", at: "2026-12-14T10:00:00Z", healthy: true, reason: "it didn't answer within 1m30s" });
    assert.equal(windowsRolledBack(home)("0.1.56-nightly.20261214.3"), true);
    assert.equal(windowsRolledBack(home)("0.1.57"), false);
    write({ kind: "updated", from: "0.1.55", to: "0.1.56", at: "", healthy: true });
    assert.equal(windowsRolledBack(home)("0.1.56"), false);
    for (const bad of ["not json", "null", { kind: "rolledBack", from: "../../x", to: "0.1.56" }, { kind: "deleteEverything", from: "0.1.55", to: "0.1.56" }]) {
      write(bad);
      assert.equal(readWindowsUpdateRecord(home), null, `rejects ${JSON.stringify(bad)}`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("old installer downloads are pruned, fresh ones, links and look-alikes are left alone", async () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), "tb-winprune-"));
  const outside = mkdtempSync(path.join(tmpdir(), "tb-winprune-outside-"));
  try {
    const now = Date.now();
    const make = (name: string, ageMs: number) => {
      const dir = path.join(tmpRoot, name);
      mkdirSync(dir);
      writeFileSync(path.join(dir, "Threebot-Setup-0.1.56.exe"), "MZ");
      const at = new Date(now - ageMs);
      utimesSync(dir, at, at);
      return dir;
    };
    make("threebot-win-update-aaaaaa", 2 * 60 * 60 * 1000);
    make("threebot-win-update-bbbbbb", 60 * 1000);
    make("threebot-win-update-too-long-name", 2 * 60 * 60 * 1000);
    make("unrelated", 2 * 60 * 60 * 1000);
    writeFileSync(path.join(outside, "precious.txt"), "keep");
    const link = path.join(tmpRoot, "threebot-win-update-cccccc");
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const old = new Date(now - 2 * 60 * 60 * 1000);
    try { utimesSync(link, old, old); } catch {}

    const removed = await pruneWindowsInstallerDownloads({ tmpRoot, now: () => now });
    assert.deepEqual(removed, ["threebot-win-update-aaaaaa"]);
    assert.deepEqual(readdirSync(tmpRoot).sort(), ["threebot-win-update-bbbbbb", "threebot-win-update-cccccc", "threebot-win-update-too-long-name", "unrelated"]);
    assert.equal(readFileSync(path.join(outside, "precious.txt"), "utf8"), "keep");
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a Windows installer update remembers itself, so the next start reports updated or rolled back", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-routes-winrb-"));
  try {
    const appDir = path.join(dir, "app"), dataRoot = path.join(dir, "data"), tmpRoot = path.join(dir, "tmp");
    for (const d of [appDir, dataRoot, tmpRoot]) mkdirSync(d, { recursive: true });
    const from = "0.1.55", to = "0.1.56-nightly.20261214.3";
    const base = `https://github.com/swk-tools/threebot/releases/download/v${to}`;
    const exeName = windowsInstallerAssetName(to);
    const exeBytes = Buffer.from("MZ-setup");
    const sha256 = createHash("sha256").update(exeBytes).digest("hex");
    const fetchReleases: FetchJson = async () => json([release(`v${to}`, {
      prerelease: true,
      assets: [
        { name: `threebot-${to}.tar.gz`, browser_download_url: `${base}/threebot-${to}.tar.gz` },
        { name: "SHA256SUMS", browser_download_url: `${base}/SHA256SUMS` },
        { name: exeName, browser_download_url: `${base}/${exeName}` },
        { name: WINDOWS_SUMS_ASSET, browser_download_url: `${base}/${WINDOWS_SUMS_ASSET}` },
      ],
    })]);
    const fetchBytes: FetchBytes = async (url) => {
      if (url === `${base}/${exeName}`) return { ok: true, status: 200, arrayBuffer: async () => exeBytes as unknown as ArrayBuffer };
      if (url === `${base}/${WINDOWS_SUMS_ASSET}`) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(`${sha256}  ${exeName}\n`) as unknown as ArrayBuffer };
      return { ok: false, status: 404 };
    };
    const routes = (version: string, spawnInstaller = (() => ({ unref() {} }) as unknown as ChildProcess)) => createUpdateRoutes({
      appDir, dataRoot, version, selfUpdating: false, secondaryProfile: false, installKind: "windows-installer",
      getUpdateChannel: () => "nightly", setUpdateChannel: async () => "nightly", busyThreads: async () => [],
      send: () => {}, readBody: async () => ({}), requireJson: () => {}, fetchReleases, fetchBytes, spawnInstaller, tmpRoot,
    });
    const state = () => JSON.parse(readFileSync(path.join(appDir, "auto-update.json"), "utf8"));

    // A launch that fails clears what it remembered: there is no restart to report on.
    const failing = routes(from, () => { throw new Error("spawn EACCES"); });
    await assert.rejects(failing.startSelfUpdate(), (err: any) => err?.status === 502);
    assert.equal(state().pending, null);

    // The update starts: it is remembered across the restart the installer causes.
    assert.equal((await routes(from).startSelfUpdate()).started, true);
    assert.equal(state().pending.to, to);
    assert.equal(state().pending.from, from);

    // Threebot.exe's trial failed and put 0.1.55 back: that gateway's start-up says so.
    const record = (kind: string) => writeFileSync(path.join(dataRoot, WINDOWS_UPDATE_RECORD), JSON.stringify({ kind, from, to, at: new Date(Date.now() + 1000).toISOString(), healthy: true }));
    record("rolledBack");
    const rolledBack = routes(from);
    await rolledBack.boot();
    const notice = (await rolledBack.autoUpdate.status()).notice;
    assert.equal(notice?.kind, "rolledBack");
    assert.equal(notice?.version, to);
    assert.equal(state().pending, null);
    // Dismissed, it stays dismissed on the next start: the record was already acted on.
    await rolledBack.autoUpdate.dismiss(notice!.at);
    const again = routes(from);
    await again.boot();
    assert.equal((await again.autoUpdate.status()).notice, null);

    // The new version's gateway got as far as "Updated to" and then failed; Threebot.exe rolled it back.
    assert.equal((await routes(from).startSelfUpdate()).started, true);
    const halfway = routes(to);
    await halfway.boot();
    assert.equal((await halfway.autoUpdate.status()).notice?.kind, "updated");
    record("rolledBack");
    const back = routes(from);
    await back.boot();
    assert.equal((await back.autoUpdate.status()).notice?.kind, "rolledBack", "the launcher's later rollback wins");

    // Next time the trial passes: the new gateway reports "Updated to", and the launcher's record agrees.
    assert.equal((await routes(from).startSelfUpdate()).started, true);
    record("updated");
    const updated = routes(to);
    await updated.boot();
    assert.equal((await updated.autoUpdate.status()).notice?.kind, "updated");

    // An installer that never took over: the pending update doesn't wait for some later restart.
    const stuck = routes(from);
    assert.equal((await stuck.startSelfUpdate()).started, true);
    await stuck.autoUpdate.failed(to, new Error("the installer didn't restart Threebot"));
    assert.equal(state().pending, null);
    assert.equal((await stuck.autoUpdate.status()).notice?.kind, "failed");

    // Threebot.exe saw the new version fail and couldn't put the old one back: a start of the old
    // version still says the update failed; a late start of the new one keeps "Updated to".
    writeFileSync(path.join(appDir, "auto-update.json"), JSON.stringify({ ...state(), notice: null, skip: [] }));
    record("failed");
    const failedRecord = routes(from);
    await failedRecord.boot();
    assert.equal((await failedRecord.autoUpdate.status()).notice?.kind, "failed");
    assert.ok(state().skip.includes(to));
    assert.equal((await routes(from).startSelfUpdate()).started, true);
    const late = routes(to);
    await late.boot();
    record("failed");
    const lateAgain = routes(to);
    await lateAgain.boot();
    assert.equal((await lateAgain.autoUpdate.status()).notice?.kind, "updated");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run() defaults windowsHide to true and allows explicit override", async () => {
  const seen: SpawnOptions[] = [];
  const fakeSpawn = ((_command: string, _args: readonly string[], options: SpawnOptions) => {
    seen.push(options);
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stdout.emit("data", "ok\n");
      child.emit("close", 0);
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof import("node:child_process").spawn;

  assert.equal(await run("tailscale", ["status", "--json"], { timeout: 5000 }, fakeSpawn), "ok\n");
  assert.equal(seen[0]?.windowsHide, true);
  assert.deepEqual(seen[0]?.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(seen[0]?.timeout, 5000);

  assert.equal(await run("tailscale", ["status"], { windowsHide: false }, fakeSpawn), "ok\n");
  assert.equal(seen[1]?.windowsHide, false);

  assert.equal(await run("tailscale", ["status"], { windowsHide: undefined }, fakeSpawn), "ok\n");
  assert.equal(seen[2]?.windowsHide, true);
});

test("startUpdater() spawns detached background updates with windowsHide: true", () => {
  const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = [];
  let unrefCount = 0;
  const fakeSpawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
    calls.push({ command, args, options });
    return { unref() { unrefCount++; } } as unknown as ChildProcess;
  }) as unknown as typeof import("node:child_process").spawn;

  startUpdater("0.1.56", { platform: "win32", cli: "C:\\Threebot\\cli.mjs", env: { THREEBOT_HOME: "C:\\Users\\me\\.threebot" }, spawnImpl: fakeSpawn });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.command, process.execPath);
  assert.deepEqual(calls[0]?.args, ["C:\\Threebot\\cli.mjs", "update", "--yes", "0.1.56"]);
  assert.equal(calls[0]?.options.detached, true);
  assert.equal(calls[0]?.options.stdio, "ignore");
  assert.equal(calls[0]?.options.windowsHide, true);
  assert.equal(unrefCount, 1);
});

test("startUpdater() on Linux asks root's system manager, and a user's own manager otherwise", () => {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const fakeSpawn = ((command: string, args: readonly string[]) => {
    calls.push({ command, args });
    return { unref() {} } as unknown as ChildProcess;
  }) as unknown as typeof import("node:child_process").spawn;
  const env = { PATH: "/usr/bin", HOME: "/root", THREEBOT_HOME: "/root/.threebot", XDG_RUNTIME_DIR: "/run/user/0", SECRET: "not passed on" };
  const tail = [process.execPath, "/opt/threebot/cli.mjs", "update", "--yes", "0.1.57"];

  // Root, as a system unit on a VPS runs it: no user manager or session bus to rely on.
  startUpdater("0.1.57", { platform: "linux", uid: 0, cli: "/opt/threebot/cli.mjs", env, spawnImpl: fakeSpawn });
  assert.equal(calls[0]?.command, "systemd-run");
  assert.deepEqual(calls[0]?.args, ["--collect", "--quiet", "--setenv=PATH=/usr/bin", "--setenv=HOME=/root", "--setenv=THREEBOT_HOME=/root/.threebot", "--setenv=XDG_RUNTIME_DIR=/run/user/0", ...tail]);

  // An ordinary account with a user unit: its own user manager, which sets its own runtime dir.
  const user = { PATH: "/usr/bin", HOME: "/home/me", THREEBOT_HOME: "/home/me/.threebot", XDG_RUNTIME_DIR: "/run/user/1000" };
  startUpdater("0.1.57", { platform: "linux", uid: 1000, cli: "/opt/threebot/cli.mjs", env: user, spawnImpl: fakeSpawn });
  assert.equal(calls[1]?.command, "systemd-run");
  assert.deepEqual(calls[1]?.args, ["--user", "--collect", "--quiet", "--setenv=PATH=/usr/bin", "--setenv=HOME=/home/me", "--setenv=THREEBOT_HOME=/home/me/.threebot", ...tail]);

  assert.deepEqual(updaterLauncher({ uid: 0, env: {} }), ["systemd-run", "--collect", "--quiet"]);
  assert.deepEqual(updaterLauncher({ uid: 501, env: {} }), ["systemd-run", "--user", "--collect", "--quiet"]);
  // Elsewhere there is no systemd-run: the updater starts directly, whoever runs it.
  startUpdater("0.1.57", { platform: "darwin", uid: 0, cli: "/opt/threebot/cli.mjs", env, spawnImpl: fakeSpawn });
  assert.equal(calls[2]?.command, process.execPath);
});
