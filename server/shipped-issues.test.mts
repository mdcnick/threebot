// The offline shipped-issues manifest (server/shipped-issues.mts): which GitHub issues a build fixes and
// the first release that had each fix, from git history alone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildShippedIssues,
  createShippedIssuesSource,
  parseClosingRefs,
  parseMergedBranchIssue,
  parseShippedManifest,
  prFromSubject,
  readShippedManifest,
  safeCompareVersions,
  shippedVersionFor,
  SHIPPED_ISSUES_FILE,
} from "./shipped-issues.mts";

const work = mkdtempSync(path.join(tmpdir(), "threebot-shipped-issues-test-"));
test.after(() => rmSync(work, { recursive: true, force: true }));


/** The code under test unref()s its timeout timers; keep the event loop alive while a test waits on one. */
async function withLiveLoop<T>(promise: Promise<T>): Promise<T> {
  const keep = setInterval(() => {}, 1_000);
  try {
    return await promise;
  } finally {
    clearInterval(keep);
  }
}

test("parseClosingRefs only counts GitHub's closing keywords on this repository's issues", () => {
  assert.deepEqual(parseClosingRefs("Fixes #352."), [352]);
  assert.deepEqual(parseClosingRefs("fix: thing\n\nCloses #264\nresolved #12, fixed: #13"), [264, 12, 13]);
  assert.deepEqual(parseClosingRefs("Resolves https://github.com/swk-tools/threebot/issues/77"), [77]);
  assert.deepEqual(parseClosingRefs("closes swk-tools/threebot#78"), [78]);
  // Bare references, PR numbers in squash titles, other repositories and lookalike words don't count.
  assert.deepEqual(parseClosingRefs("feat: dialog polish (#360)\n\nSee #359 and #12."), []);
  assert.deepEqual(parseClosingRefs("Fixes other/repo#5 and https://github.com/other/repo/issues/6"), []);
  assert.deepEqual(parseClosingRefs("unfixes #3, prefixes #4, hotfix-fixes#5"), []);
  assert.deepEqual(parseClosingRefs("Fixes #0 and fixes #99999999999"), []);
  assert.deepEqual(parseClosingRefs("Fixes #12 then fixes #12 again"), [12]);
  // Negated keywords close nothing.
  assert.deepEqual(parseClosingRefs("Doesn't fix #7 yet; won't fix #9; not fixed #8; never closes #6. Fixes #5"), [5]);
});

test("a merge commit's branch names the issue only with an explicit prefix and an older number", () => {
  assert.deepEqual(parseMergedBranchIssue("Merge pull request #360 from warhammered/fix/359-stale-quick-tunnel-url"), { issue: 359, pr: 360 });
  assert.deepEqual(parseMergedBranchIssue("Merge pull request #362 from warhammered/fix/346-android-back-picker"), { issue: 346, pr: 362 });
  assert.deepEqual(parseMergedBranchIssue("Merge pull request #90 from a/issue-12"), { issue: 12, pr: 90 });
  assert.equal(parseMergedBranchIssue("Merge pull request #363 from cristianbdev/feat/hermes-importer"), null);
  assert.equal(parseMergedBranchIssue("Merge pull request #369 from swk-tools/t3/refresh-site"), null);
  // A year or anything newer than the PR is not an issue reference.
  assert.equal(parseMergedBranchIssue("Merge pull request #360 from a/fix/2026-cleanup"), null);
  assert.equal(parseMergedBranchIssue("Merge pull request #10 from a/fix/400-later"), null);
  // Numbers far below the PR are more likely part of a name ("404 page", "1-click") than an issue.
  assert.equal(parseMergedBranchIssue("Merge pull request #600 from me/fix/404-page"), null);
  assert.equal(parseMergedBranchIssue("Merge pull request #400 from me/fix/1-click-install"), null);
  assert.equal(parseMergedBranchIssue("fix/359-stale"), null);
  assert.equal(prFromSubject("Merge pull request #360 from a/b"), 360);
  assert.equal(prFromSubject("Fix proxy decoding (#279)"), 279);
  assert.equal(prFromSubject("fix: no pr here"), undefined);
});

test("shippedVersionFor fires for this build or older and never for a newer version", () => {
  const entry = (version: string) => ({ version });
  // Stable user on 0.1.55: a fix first released in 0.1.56 (or a 0.1.56 nightly) is not in their build.
  assert.equal(shippedVersionFor(entry("0.1.56"), "0.1.55"), null);
  assert.equal(shippedVersionFor(entry("0.1.56-nightly.20261213.5"), "0.1.55"), null);
  // After upgrading it is.
  assert.equal(shippedVersionFor(entry("0.1.56"), "0.1.56"), "0.1.56");
  assert.equal(shippedVersionFor(entry("0.1.52"), "0.1.56"), "0.1.52");
  // Nightly users: a fix merged on main is in the nightly built after it, and in every later one.
  assert.equal(shippedVersionFor(entry("0.1.56-nightly.20261214.1"), "0.1.56-nightly.20261214.1"), "0.1.56-nightly.20261214.1");
  assert.equal(shippedVersionFor(entry("0.1.56-nightly.20261213.5"), "0.1.56-nightly.20261214.1"), "0.1.56-nightly.20261213.5");
  assert.equal(shippedVersionFor(entry("0.1.56-nightly.20261214.2"), "0.1.56-nightly.20261214.1"), null);
  assert.equal(shippedVersionFor(entry("0.1.56-nightly.20261214.10"), "0.1.56-nightly.20261214.9"), null);
  // A stable release contains its own nightlies; a nightly of the next version contains the last stable.
  assert.equal(shippedVersionFor(entry("0.1.56-nightly.20261213.5"), "0.1.56"), "0.1.56-nightly.20261213.5");
  assert.equal(shippedVersionFor(entry("0.1.55"), "0.1.56-nightly.20261214.1"), "0.1.55");
  // Junk never fires.
  assert.equal(shippedVersionFor(entry("latest"), "0.1.56"), null);
  assert.equal(shippedVersionFor(entry("0.1.50"), "dev"), null);
  assert.equal(shippedVersionFor(undefined, "0.1.56"), null);
  assert.equal(safeCompareVersions("x", "0.1.0"), null);
});

test("manifest parsing drops malformed entries and a corrupt or missing file is null", () => {
  const parsed = parseShippedManifest({
    schema: 1,
    repo: "swk-tools/threebot",
    version: "0.1.56",
    issues: {
      "359": { version: "0.1.56-nightly.20261213.5", pr: 360, title: "fix <b>tunnel</b>\u0000", sha: "0123456789ab" },
      "12": { version: "not-a-version" },
      "abc": { version: "0.1.0" },
      "0": { version: "0.1.0" },
      "13": "0.1.0",
      "14": { version: "0.1.1", pr: -3, title: 42, sha: "not-hex; rm -rf" },
    },
  });
  assert.ok(parsed);
  assert.deepEqual(Object.keys(parsed.issues).sort(), ["14", "359"]);
  assert.deepEqual(parsed.issues["359"], { version: "0.1.56-nightly.20261213.5", pr: 360, title: "fix b tunnel /b", sha: "0123456789ab" });
  assert.deepEqual(parsed.issues["14"], { version: "0.1.1" });
  assert.equal(parseShippedManifest({ schema: 2, issues: {} }), null);
  assert.equal(parseShippedManifest([]), null);
  assert.equal(parseShippedManifest(null), null);
  // A hostile "__proto__" key can't pollute anything.
  const proto = parseShippedManifest(JSON.parse('{"schema":1,"issues":{"__proto__":{"version":"0.1.0"}}}'));
  assert.deepEqual(Object.keys(proto?.issues ?? {}), []);

  const dir = path.join(work, "manifest");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "corrupt.json"), "{not json");
  assert.equal(readShippedManifest(path.join(dir, "corrupt.json")), null);
  assert.equal(readShippedManifest(path.join(dir, "missing.json")), null);
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
}

function commit(cwd: string, message: string) {
  writeFileSync(path.join(cwd, "log.txt"), `${message}\n${Math.random()}\n`);
  git(cwd, "add", "log.txt");
  git(cwd, "commit", "-q", "-m", message);
}

function repoWithReleases(name: string): string {
  const repo = path.join(work, name);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "tag.gpgsign", "false");
  commit(repo, "fix: first crash\n\nFixes #3");
  commit(repo, "Fix proxy decoding (#20)\n\nCloses #12");
  git(repo, "tag", "v0.1.0");
  commit(repo, "fix: tunnel link\n\nResolves #15");
  git(repo, "tag", "v0.1.1-nightly.20261201.1");
  git(repo, "tag", "v0.1.1-nightly.20261202.1");
  commit(repo, "fix: picker\n\nfixes #18, see #19");
  commit(repo, "fix: crash came back\n\nFixes #3 for real");
  return repo;
}

test("buildShippedIssues maps each fix to the first release that had it, else this build", async () => {
  const repo = repoWithReleases("history");
  const manifest = await buildShippedIssues({ cwd: repo, version: "0.1.1-nightly.20261214.1" });
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.version, "0.1.1-nightly.20261214.1");
  const shaOf = (subject: string) => git(repo, "log", "--format=%H", "--grep", subject, "-F").trim().split("\n")[0].slice(0, 12);
  assert.deepEqual(manifest.issues["12"], { version: "0.1.0", pr: 20, title: "Fix proxy decoding (#20)", sha: shaOf("Fix proxy decoding") });
  // The earliest nightly that contained it.
  assert.equal(manifest.issues["15"].version, "0.1.1-nightly.20261201.1");
  // Merged since the last tag: ships in this very build. "see #19" is not a fix.
  assert.equal(manifest.issues["18"].version, "0.1.1-nightly.20261214.1");
  assert.equal(manifest.issues["19"], undefined);
  // Reopened and fixed again: the later fix wins.
  assert.equal(manifest.issues["3"].version, "0.1.1-nightly.20261214.1");
  assert.equal(manifest.issues["3"].sha, shaOf("crash came back"));
  assert.deepEqual(Object.keys(manifest.issues), ["3", "12", "15", "18"]);

  // Once a stable release contains a nightly fix, the stable version is what it shipped in.
  git(repo, "tag", "v0.1.1");
  const stable = await buildShippedIssues({ cwd: repo, version: "0.1.1" });
  assert.equal(stable.issues["15"].version, "0.1.1");
  // Same fix commit under its new (stable) version: a "still broken" answer is not asked again for it.
  assert.equal(stable.issues["15"].sha, manifest.issues["15"].sha);
  assert.equal(stable.issues["18"].version, "0.1.1");
  assert.equal(stable.issues["12"].version, "0.1.0");

  // Packing an older version from a checkout that also has newer tags never claims a newer release.
  const older = await buildShippedIssues({ cwd: repo, version: "0.1.0" });
  for (const entry of Object.values(older.issues)) assert.ok((safeCompareVersions(entry.version, "0.1.0") ?? 1) <= 0, entry.version);

  await assert.rejects(() => buildShippedIssues({ cwd: repo, version: "../../etc" }), /Bad version/);
});

test("buildShippedIssues warns on a shallow clone", async () => {
  const source = repoWithReleases("shallow-source");
  const shallow = path.join(work, "shallow");
  execFileSync("git", ["clone", "-q", "--depth", "1", `file://${source.replace(/\\/g, "/")}`, shallow], { stdio: ["ignore", "pipe", "pipe"] });
  const warnings: string[] = [];
  const manifest = await buildShippedIssues({ cwd: shallow, version: "0.1.2", warn: (line) => warnings.push(line) });
  assert.match(warnings.join("\n"), /shallow/);
  assert.deepEqual(Object.keys(manifest.issues), ["3"]);
});

test("the runtime source prefers the bundled manifest, falls back to git, and never rejects", async () => {
  // Bundled file wins (an installed release).
  const installed = path.join(work, "installed");
  mkdirSync(path.join(installed, "server"), { recursive: true });
  writeFileSync(path.join(installed, "server", SHIPPED_ISSUES_FILE), JSON.stringify({ schema: 1, repo: "swk-tools/threebot", version: "0.1.56", issues: { "359": { version: "0.1.56" } } }));
  let gitCalls = 0;
  const bundled = createShippedIssuesSource({ serverDir: path.join(installed, "server"), version: "0.1.56", git: async () => { gitCalls += 1; return ""; } });
  assert.equal((await bundled())?.issues["359"].version, "0.1.56");
  assert.equal(gitCalls, 0);

  // A corrupt file and no git checkout: empty, not an exception.
  writeFileSync(path.join(installed, "server", SHIPPED_ISSUES_FILE), "{oops");
  const corrupt = createShippedIssuesSource({ serverDir: path.join(installed, "server"), version: "0.1.56" });
  assert.equal(await corrupt(), null);

  // A development checkout builds it from its own history, once.
  const dev = repoWithReleases("dev-checkout");
  mkdirSync(path.join(dev, "server"), { recursive: true });
  const source = createShippedIssuesSource({ serverDir: path.join(dev, "server"), version: "0.1.1-nightly.20261214.1" });
  const [a, b] = await Promise.all([source(), source()]);
  assert.equal(a, b);
  assert.equal(a?.issues["15"].version, "0.1.1-nightly.20261201.1");

  // git failing (or hanging) degrades to null.
  const failing = createShippedIssuesSource({ serverDir: path.join(dev, "server"), version: "0.1.1", git: async () => { throw new Error("git missing"); } });
  assert.equal(await failing(), null);
  const hanging = createShippedIssuesSource({ serverDir: path.join(dev, "server"), version: "0.1.1", timeoutMs: 30, git: () => new Promise(() => {}) });
  assert.equal(await withLiveLoop(hanging()), null);
});
