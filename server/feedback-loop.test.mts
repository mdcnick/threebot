// The closed feedback loop: a filed Threebot issue is reported back when its fix ships in the version the
// user runs (offline, from the bundled manifest), browser-filed issues can be linked, the issue footer
// carries only safe runtime context, and the duplicate check never blocks filing.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  detectClientContext,
  formatFeedbackFooter,
  issueCommentUrl,
  parseIssueReference,
  retestSnippet,
  sanitizeRuntimeContext,
} from "../shared/feedback-context.mts";
import { createDatabase, type FeedbackProposalRow } from "./db.mts";
import {
  createDuplicateFinder,
  createFeedbackService,
  createFeedbackTools,
  notesMentionIssue,
  titleSimilarity,
  titleTerms,
  validateProposalInput,
  type GithubFeedbackMode,
  type UpdateStatusLike,
} from "./github-feedback.mts";
import { createFeedbackRoutes } from "./routes/feedback.mts";
import type { ShippedManifest } from "./shipped-issues.mts";

const work = mkdtempSync(path.join(tmpdir(), "threebot-feedback-loop-test-"));
test.after(() => rmSync(work, { recursive: true, force: true }));
let n = 0;
const freshDb = () => createDatabase(path.join(work, `db-${++n}`, "threebot.db"));
const noDuplicates = async () => [];

function manifest(issues: ShippedManifest["issues"], repo = "swk-tools/threebot"): ShippedManifest {
  return { schema: 1, repo, version: "0.1.56", issues };
}

function filedRow(overrides: Partial<FeedbackProposalRow> = {}): FeedbackProposalRow {
  const stamp = "2026-12-01T10:00:00.000Z";
  return {
    id: `p-${Math.random().toString(36).slice(2, 10)}`,
    threadId: "thread-1",
    botSlug: "scout",
    botName: "Scout",
    kind: "bug",
    title: "Quick Tunnel link goes stale",
    body: "The old link keeps being shown after a failed start.",
    repo: "swk-tools/threebot",
    status: "sent",
    issueUrl: "https://github.com/swk-tools/threebot/issues/359",
    issueNumber: 359,
    error: null,
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides,
  };
}

function service(db: ReturnType<typeof createDatabase>, opts: Partial<Parameters<typeof createFeedbackService>[0]> = {}) {
  let mode: GithubFeedbackMode = "ask";
  return createFeedbackService({
    db,
    getMode: async () => mode,
    setMode: async (next) => { mode = next; },
    repo: "swk-tools/threebot",
    version: "0.1.55",
    platform: "win32",
    arch: "x64",
    getChannel: () => "stable",
    findDuplicates: noDuplicates,
    runImpl: (async () => "octocat\n") as never,
    ...opts,
  });
}


/** The code under test unref()s its timeout timers; keep the event loop alive while a test waits on one. */
async function withLiveLoop<T>(promise: Promise<T>): Promise<T> {
  const keep = setInterval(() => {}, 1_000);
  try {
    return await promise;
  } finally {
    clearInterval(keep);
  }
}

test("an existing feedback_proposals table gains the new columns without losing rows, idempotently", () => {
  const file = path.join(work, "legacy", "threebot.db");
  // A database from a release before this change.
  createDatabase(file).close();
  const raw = new DatabaseSync(file);
  raw.exec("DROP TABLE feedback_proposals");
  raw.exec(`CREATE TABLE feedback_proposals (
    id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, bot_slug TEXT, bot_name TEXT, kind TEXT NOT NULL, title TEXT NOT NULL,
    body TEXT NOT NULL, repo TEXT NOT NULL, status TEXT NOT NULL, issue_url TEXT, issue_number INTEGER, error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  raw.prepare("INSERT INTO feedback_proposals VALUES ('old-1','t','scout','Scout','bug','Old report title','Old body text','swk-tools/threebot','sent','https://github.com/swk-tools/threebot/issues/12',12,NULL,'2026-01-01','2026-01-01')").run();
  raw.close();

  const db = createDatabase(file);
  const row = db.getFeedbackProposal("old-1");
  assert.equal(row?.issueNumber, 12);
  assert.equal(row?.shippedInVersion, null);
  assert.equal(row?.shippedAck, null);
  assert.equal(row?.duplicates, null);
  const columns = (db.raw.prepare("PRAGMA table_info(feedback_proposals)").all() as Array<{ name: string }>).map((c) => c.name);
  for (const name of ["shipped_in_version", "shipped_notified_at", "shipped_ack", "shipped_sha", "duplicates"]) assert.ok(columns.includes(name), name);
  db.close();
  // Opening again is a no-op.
  const again = createDatabase(file);
  assert.equal(again.getFeedbackProposal("old-1")?.title, "Old report title");
  again.close();
});

test("a report is surfaced once its fix is in the running version, never for a newer one, and only once", async () => {
  const db = freshDb();
  const report = filedRow();
  db.saveFeedbackProposal(report);
  const fixedInNightly = manifest({ "359": { version: "0.1.56-nightly.20261213.5", pr: 360 } });
  const events: string[] = [];

  // Stable 0.1.55: the fix is only in a newer (nightly) version.
  const onStable = service(db, { version: "0.1.55", shippedIssues: async () => fixedInNightly });
  assert.equal(await onStable.reconcileShipped(), 0);
  assert.deepEqual((await onStable.listForThread("thread-1")).shipped, []);

  // The same user on the nightly that contains it.
  const onNightly = service(db, { version: "0.1.56-nightly.20261214.1", shippedIssues: async () => fixedInNightly, onChange: (e) => events.push(e.action) });
  const listed = await onNightly.listForThread("thread-1");
  assert.equal(listed.shipped.length, 1);
  assert.deepEqual(
    { n: listed.shipped[0].issueNumber, v: listed.shipped[0].shippedInVersion, url: listed.shipped[0].issueUrl },
    { n: 359, v: "0.1.56-nightly.20261213.5", url: "https://github.com/swk-tools/threebot/issues/359" },
  );
  assert.ok(events.includes("shipped"));
  assert.ok(db.getFeedbackProposal(report.id)?.shippedNotifiedAt);
  // Other threads don't see it inline; the global summary (What's New) does.
  assert.deepEqual((await onNightly.listForThread("thread-2")).shipped, []);
  assert.equal((await onNightly.shippedSummary()).shipped.length, 1);

  // Upgrading to the stable release doesn't notify again.
  const onStableLater = service(db, { version: "0.1.56", shippedIssues: async () => fixedInNightly });
  assert.equal(await onStableLater.reconcileShipped(), 0);

  // "Looks fixed" answers it for good.
  await onStableLater.ackShipped(report.id, "fixed");
  assert.equal(db.getFeedbackProposal(report.id)?.shippedAck, "fixed");
  assert.deepEqual((await onStableLater.listForThread("thread-1")).shipped, []);
  const refixed = manifest({ "359": { version: "0.1.57" } });
  const onNext = service(db, { version: "0.1.57", shippedIssues: async () => refixed });
  assert.equal(await onNext.reconcileShipped(), 0);
  assert.deepEqual((await onNext.shippedSummary()).shipped, []);
  db.close();
});

test("'Still seeing it' is asked again only for a new fix commit, not the same fix under another version", async () => {
  const db = freshDb();
  const report = filedRow({ id: "still-1" });
  db.saveFeedbackProposal(report);
  const first = service(db, { version: "0.1.56-nightly.20261213.5", shippedIssues: async () => manifest({ "359": { version: "0.1.56-nightly.20261213.5", sha: "aaaaaaaaaaaa" } }) });
  assert.equal(await first.reconcileShipped(), 1);
  assert.equal(db.getFeedbackProposal("still-1")?.shippedSha, "aaaaaaaaaaaa");
  await first.ackShipped("still-1", "still_broken");
  assert.equal(await first.reconcileShipped(), 0);
  assert.deepEqual((await first.listForThread("thread-1")).shipped, []);

  // The same commit promoted to Stable (or mapped to a newer Nightly after old tags were pruned) is not news.
  const promoted = service(db, { version: "0.1.56", shippedIssues: async () => manifest({ "359": { version: "0.1.56", sha: "aaaaaaaaaaaa" } }) });
  assert.equal(await promoted.reconcileShipped(), 0);
  // A manifest that can't say which commit fixed it never asks again either.
  const unknownSha = service(db, { version: "0.1.57", shippedIssues: async () => manifest({ "359": { version: "0.1.57" } }) });
  assert.equal(await unknownSha.reconcileShipped(), 0);
  assert.deepEqual((await unknownSha.listForThread("thread-1")).shipped, []);

  // A new fix commit does.
  const second = service(db, { version: "0.1.58", shippedIssues: async () => manifest({ "359": { version: "0.1.58", sha: "bbbbbbbbbbbb" } }) });
  assert.equal(await second.reconcileShipped(), 1);
  const again = (await second.listForThread("thread-1")).shipped;
  assert.equal(again[0]?.shippedInVersion, "0.1.58");
  await second.ackShipped("still-1", "still_broken");
  // Downgrading to a build whose manifest has only the older fix doesn't ask about that one again.
  const downgraded = service(db, { version: "0.1.57", shippedIssues: async () => manifest({ "359": { version: "0.1.56", sha: "aaaaaaaaaaaa" } }) });
  assert.equal(await downgraded.reconcileShipped(), 0);
  assert.equal(db.getFeedbackProposal("still-1")?.shippedAck, "still_broken");
  db.close();
});

test("a shipped card is hidden again when the running build no longer has the fix (downgrade, channel switch)", async () => {
  const db = freshDb();
  db.saveFeedbackProposal(filedRow({ id: "down-1" }));
  const nightly = service(db, { version: "0.1.57-nightly.20261220.3", shippedIssues: async () => manifest({ "359": { version: "0.1.57-nightly.20261220.2" } }) });
  assert.equal((await nightly.listForThread("thread-1")).shipped.length, 1);
  const stable = service(db, { version: "0.1.56", shippedIssues: async () => manifest({ "359": { version: "0.1.57-nightly.20261220.2" } }) });
  assert.deepEqual((await stable.listForThread("thread-1")).shipped, []);
  assert.deepEqual((await stable.shippedSummary()).shipped, []);
  // A pending stable update that mentions it still says "Includes your report #359".
  const pending = service(db, {
    version: "0.1.56",
    shippedIssues: async () => manifest({ "359": { version: "0.1.57-nightly.20261220.2" } }),
    getUpdateStatus: async () => ({ updateAvailable: true, latest: { version: "0.1.57", notes: "- Fixes #359" } }),
  });
  assert.equal((await pending.shippedSummary()).pendingUpdate?.matchingIssues[0]?.issueNumber, 359);
  // Back on a build with the fix, the unanswered card returns.
  const later = service(db, { version: "0.1.57", shippedIssues: async () => manifest({ "359": { version: "0.1.57-nightly.20261220.2" } }) });
  assert.equal((await later.shippedSummary()).shipped.length, 1);
  db.close();
});

test("hidden shipped reports don't use up the chat's card limit", async () => {
  const db = freshDb();
  const at = "2026-12-14T00:00:00.000Z";
  for (let i = 0; i < 25; i += 1) {
    db.saveFeedbackProposal(filedRow({ id: `hidden-${i}`, issueNumber: 500 + i, issueUrl: `https://github.com/swk-tools/threebot/issues/${500 + i}` }));
    db.markFeedbackShipped(`hidden-${i}`, "0.1.60", null, `2026-12-14T01:00:${String(i).padStart(2, "0")}.000Z`);
  }
  db.saveFeedbackProposal(filedRow({ id: "visible" }));
  db.markFeedbackShipped("visible", "0.1.50", null, at);
  const svc = service(db, { version: "0.1.56" });
  assert.deepEqual((await svc.listForThread("thread-1")).shipped.map((item) => item.id), ["visible"]);
  assert.deepEqual((await svc.shippedSummary()).shipped.map((item) => item.id), ["visible"]);
  db.close();
});

test("hidden receipts still get the news; other repositories, unfiled and off mode never do", async () => {
  const db = freshDb();
  db.saveFeedbackProposal(filedRow({ id: "hidden", status: "dismissed" }));
  db.saveFeedbackProposal(filedRow({ id: "fork", repo: "someone/fork", issueNumber: 359, issueUrl: "https://github.com/someone/fork/issues/359" }));
  db.saveFeedbackProposal(filedRow({ id: "pending", status: "pending", issueNumber: null, issueUrl: null }));
  const issues = manifest({ "359": { version: "0.1.50" } });
  let mode: GithubFeedbackMode = "ask";
  const svc = createFeedbackService({ db, getMode: async () => mode, setMode: async () => {}, version: "0.1.55", findDuplicates: noDuplicates, shippedIssues: async () => issues, runImpl: (async () => "x\n") as never });
  assert.equal(await svc.reconcileShipped(), 1);
  assert.deepEqual((await svc.shippedSummary()).shipped.map((s) => s.id), ["hidden"]);
  mode = "off";
  const off = await svc.shippedSummary();
  assert.deepEqual([off.shipped, off.pendingUpdate], [[], null]);
  assert.deepEqual((await svc.listForThread("thread-1")).shipped, []);
  await assert.rejects(() => svc.ackShipped("pending", "fixed"), /hasn't shipped/);
  await assert.rejects(() => svc.ackShipped("hidden", "maybe"), /ack must be/);
  await assert.rejects(() => svc.ackShipped("nope", "fixed"), /not found/);
  db.close();
});

test("a missing or failing manifest is simply no news", async () => {
  const db = freshDb();
  db.saveFeedbackProposal(filedRow());
  const none = service(db, { shippedIssues: async () => null });
  assert.equal(await none.reconcileShipped(), 0);
  const failing = service(db, { shippedIssues: async () => { throw new Error("corrupt"); } });
  assert.equal(await failing.reconcileShipped(), 0);
  assert.deepEqual((await failing.listForThread("thread-1")).shipped, []);
  db.close();
});

test("Settings → Updates learns which pending release mentions the user's open reports", async () => {
  assert.equal(notesMentionIssue("Fixes #359 and more", 359, "swk-tools/threebot"), true);
  assert.equal(notesMentionIssue("* fix tunnel by @a in https://github.com/swk-tools/threebot/pull/359", 359, "swk-tools/threebot"), true);
  assert.equal(notesMentionIssue("see #3590 and &#359; and a/b#359 and x#359", 359, "swk-tools/threebot"), false);
  assert.equal(notesMentionIssue("https://github.com/other/repo/issues/359", 359, "swk-tools/threebot"), false);

  const db = freshDb();
  db.saveFeedbackProposal(filedRow({ id: "a", issueNumber: 359 }));
  db.saveFeedbackProposal(filedRow({ id: "b", issueNumber: 35, issueUrl: "https://github.com/swk-tools/threebot/issues/35" }));
  db.saveFeedbackProposal(filedRow({ id: "c", issueNumber: 12, issueUrl: "https://github.com/swk-tools/threebot/issues/12", shippedInVersion: null }));
  let status: UpdateStatusLike = { updateAvailable: true, latest: { version: "0.1.56", notes: "## Highlights\n- Quick Tunnel no longer serves a stale link (#359).\n- See #3590" } };
  const svc = service(db, { getUpdateStatus: async () => status });
  const summary = await svc.shippedSummary();
  assert.deepEqual(summary.pendingUpdate, { version: "0.1.56", matchingIssues: [{ id: "a", issueNumber: 359, title: "Quick Tunnel link goes stale", issueUrl: "https://github.com/swk-tools/threebot/issues/359" }] });
  status = { updateAvailable: false, latest: { version: "0.1.55", notes: "#359" } };
  assert.equal((await svc.shippedSummary()).pendingUpdate, null);
  const broken = service(db, { getUpdateStatus: async () => { throw new Error("offline"); } });
  assert.equal((await broken.shippedSummary()).pendingUpdate, null);
  // A slow update check never holds the summary.
  const slow = service(db, { getUpdateStatus: () => new Promise<UpdateStatusLike>(() => {}), updateStatusTimeoutMs: 20 });
  const started = Date.now();
  assert.equal((await withLiveLoop(slow.shippedSummary())).pendingUpdate, null);
  assert.ok(Date.now() - started < 1_000);
  db.close();
});

test("parseIssueReference accepts this repository's issues only and rebuilds the URL", () => {
  const repo = "swk-tools/threebot";
  const url = "https://github.com/swk-tools/threebot/issues/359";
  assert.deepEqual(parseIssueReference("359", repo), { number: 359, url });
  assert.deepEqual(parseIssueReference(" #359 ", repo), { number: 359, url });
  assert.deepEqual(parseIssueReference("https://github.com/swk-tools/threebot/issues/359", repo), { number: 359, url });
  assert.deepEqual(parseIssueReference("https://github.com/SWK-Tools/Threebot/issues/359#issuecomment-1", repo), { number: 359, url });
  assert.deepEqual(parseIssueReference("github.com/swk-tools/threebot/issues/359/", repo), { number: 359, url });
  for (const bad of [
    "", "0", "#-1", "abc", "359abc", "#359 #360", "99999999999",
    "https://github.com/other/threebot/issues/359",
    "https://github.com/swk-tools/threebot-catalog/issues/359",
    "https://github.com/swk-tools/threebot/pull/359",
    "https://evil.example/swk-tools/threebot/issues/359",
    "https://github.com.evil.example/swk-tools/threebot/issues/359",
    "javascript:alert(1)//github.com/swk-tools/threebot/issues/359",
    "https://github.com/swk-tools/threebot/issues/359\"><script>",
  ]) assert.equal(parseIssueReference(bad, repo), null, bad);
  assert.equal(parseIssueReference(359 as unknown as string, repo), null);
  assert.equal(parseIssueReference("359", "not a repo"), null);
  assert.equal(issueCommentUrl(repo, 359), "https://github.com/swk-tools/threebot/issues/359#new_comment_field");
  assert.equal(issueCommentUrl("../x", 359), null);
});

test("a browser-filed issue can be linked to its card and then counts as filed", async () => {
  const db = freshDb();
  const events: string[] = [];
  const svc = service(db, { version: "0.1.56", shippedIssues: async () => manifest({ "359": { version: "0.1.56" } }), onChange: (e) => events.push(e.action) });
  const { proposal } = await svc.propose({ threadId: "thread-1", kind: "bug", title: "Quick Tunnel link goes stale", body: "Old link survives a failed start." });
  await assert.rejects(() => svc.linkProposal(proposal.id, "https://github.com/other/repo/issues/359"), (e: { status?: number }) => e.status === 400);
  await assert.rejects(() => svc.linkProposal(proposal.id, "nope"), /issue number/);
  const linked = await svc.linkProposal(proposal.id, "https://github.com/swk-tools/threebot/issues/359?x=<script>");
  assert.equal(linked.proposal.status, "sent");
  assert.equal(linked.proposal.issueNumber, 359);
  assert.equal(linked.proposal.issueUrl, "https://github.com/swk-tools/threebot/issues/359");
  // Already fixed in this build: shipped right away.
  assert.equal(linked.proposal.shippedInVersion, "0.1.56");
  assert.ok(events.includes("sent"));
  // Same number again is fine; a different one is a conflict.
  assert.equal((await svc.linkProposal(proposal.id, "#359")).proposal.issueNumber, 359);
  await assert.rejects(() => svc.linkProposal(proposal.id, "#360"), (e: { status?: number }) => e.status === 409);
  // A dismissed suggestion can't be linked.
  const other = await svc.propose({ threadId: "thread-1", kind: "feature", title: "Pin chats to the top", body: "Pinned chats stay first." });
  await svc.dismissProposal(other.proposal.id);
  await assert.rejects(() => svc.linkProposal(other.proposal.id, "#361"), (e: { status?: number }) => e.status === 409);
  await assert.rejects(() => svc.linkProposal("missing", "#361"), (e: { status?: number }) => e.status === 404);
  db.close();
});

test("the issue footer carries only whitelisted runtime context, and the secret guard still holds", async () => {
  assert.equal(
    formatFeedbackFooter("bug", { version: "0.1.56-nightly.20261214.1", channel: "nightly", platform: "win32", arch: "x64", display: "pwa", formFactor: "mobile" }),
    "_Filed from Threebot v0.1.56-nightly.20261214.1 · Nightly · Windows x64 · installed app · mobile (Bug report)_",
  );
  assert.equal(formatFeedbackFooter("feature"), "_Filed from Threebot (Feature request)_");
  // Paths, hosts, emails and free text are dropped, whatever key they arrive under.
  const hostile = sanitizeRuntimeContext({
    version: "0.1.0 /home/alice", channel: "beta", platform: "C:\\Users\\alice", arch: "x64; rm -rf /", display: "kiosk",
    formFactor: "alice@example.com", hostname: "alice-laptop", email: "alice@example.com", cwd: "/home/alice",
  });
  assert.deepEqual(hostile, {});
  const footer = formatFeedbackFooter("bug", { platform: "linux", arch: "arm64", hostname: "alice-laptop" } as never);
  assert.doesNotMatch(footer, /alice|@|\/home|\\Users/);
  // "Retested on" is the build the user runs now, not the release the fix shipped in.
  assert.match(retestSnippet("0.1.56", { version: "0.1.58", channel: "stable", platform: "darwin", arch: "arm64" }), /^Retested on Threebot v0\.1\.58 · Stable · macOS arm64: still seeing this \(the fix shipped in v0\.1\.56\)\./);
  assert.match(retestSnippet("not a version", {}), /^Retested on Threebot: still seeing this\./);
  assert.deepEqual(detectClientContext({ matchMedia: (q) => ({ matches: q === "(display-mode: standalone)" }), navigator: { userAgent: "Mozilla/5.0 (iPhone)" } }), { display: "pwa", formFactor: "mobile" });
  assert.deepEqual(detectClientContext({ matchMedia: () => ({ matches: false }), navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0)" }, innerWidth: 1440 }), { display: "browser", formFactor: "desktop" });
  assert.deepEqual(detectClientContext(undefined), {});
  assert.throws(() => validateProposalInput({ kind: "bug", title: "Token leak", body: "my token ghp_1234567890abcdefghijABCDEFGHIJ" }), /token or private key/);

  // The body gh files: environment from the gateway plus the (validated) client context.
  const db = freshDb();
  let filedBody = "";
  const runImpl = async (_cmd: string, args: string[]) => {
    if (args[0] === "issue") {
      filedBody = readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
      return "https://github.com/swk-tools/threebot/issues/400\n";
    }
    return "octocat\n";
  };
  const svc = service(db, { version: "0.1.56-nightly.20261214.1", getChannel: () => "nightly", platform: "linux", arch: "arm64", runImpl: runImpl as never });
  const { proposal } = await svc.propose({ threadId: "t", kind: "bug", title: "Composer loses focus", body: "Typing after a tool call drops focus." });
  assert.match(proposal.prefilledUrl, /Nightly/);
  await svc.sendProposal(proposal.id, { client: { display: "browser", formFactor: "desktop", hostname: "alice-laptop" } });
  assert.match(filedBody, /_Filed from Threebot v0\.1\.56-nightly\.20261214\.1 · Nightly · Linux arm64 · browser tab · desktop \(Bug report\)_/);
  assert.doesNotMatch(filedBody, /alice/);
  db.close();
});

test("the duplicate check is bounded, rate limited and fail-open", async () => {
  assert.deepEqual(titleTerms("Bug: the Quick-Tunnel link isn't refreshed after failed start!!"), ["quick", "tunnel", "link", "refreshed", "failed", "start"]);
  assert.deepEqual(titleTerms('"; rm -rf / --repo evil/x'), ["repo", "evil"]);
  assert.ok(titleSimilarity("Quick Tunnel link goes stale", "Stale Quick Tunnel link after restart").score >= 0.5);
  assert.equal(titleSimilarity("Quick Tunnel link goes stale", "Dark mode for settings").shared, 0);

  const title = "Quick Tunnel link goes stale after failed start";
  const hang = createDuplicateFinder({ fetchImpl: () => new Promise(() => {}), timeoutMs: 40 });
  const started = Date.now();
  assert.deepEqual(await hang("swk-tools/threebot", title), []);
  assert.ok(Date.now() - started < 2_000);
  const offline = createDuplicateFinder({ fetchImpl: async () => { throw new Error("ENOTFOUND"); } });
  assert.deepEqual(await offline("swk-tools/threebot", title), []);
  const limited = createDuplicateFinder({ fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ message: "rate limited" }) }) });
  assert.deepEqual(await limited("swk-tools/threebot", title), []);
  const garbage = createDuplicateFinder({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => "<html>" }) });
  assert.deepEqual(await garbage("swk-tools/threebot", title), []);
  assert.deepEqual(await garbage("not a repo", title), []);

  const urls: string[] = [];
  let calls = 0;
  const finder = createDuplicateFinder({
    fetchImpl: async (url) => {
      calls += 1;
      urls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            { number: 364, title: "Stale Quick Tunnel link after a failed start", html_url: "https://evil.example/phish" },
            { number: 365, title: "Dark mode for settings" },
            { number: 366, title: "Quick Tunnel link", pull_request: {} },
            { number: "x", title: "Quick Tunnel link stale" },
          ],
        }),
      };
    },
  });
  const found = await finder("swk-tools/threebot", title);
  assert.deepEqual(found, [{ number: 364, title: "Stale Quick Tunnel link after a failed start", url: "https://github.com/swk-tools/threebot/issues/364" }]);
  const asked = new URL(urls[0]);
  assert.equal(asked.origin, "https://api.github.com");
  assert.equal(asked.pathname, "/search/issues");
  assert.match(asked.searchParams.get("q") ?? "", /^quick tunnel link goes stale failed repo:swk-tools\/threebot is:issue is:open in:title$/);
  // Cached for the same title, and at most a handful of lookups a minute.
  await finder("swk-tools/threebot", title);
  assert.equal(calls, 1);
  for (let i = 0; i < 10; i += 1) await finder("swk-tools/threebot", `Unique words number ${"abcdefghij"[i]}xx${i} widget gadget`);
  assert.ok(calls <= 6, `${calls} lookups`);

  // Signed-in gh: arguments are an array of plain words, never a shell string.
  const ghArgs: string[][] = [];
  const viaGh = createDuplicateFinder({
    runImpl: (async (_cmd: string, args: string[]) => { ghArgs.push(args); return JSON.stringify([{ number: 364, title: "Stale Quick Tunnel link after a failed start" }]); }) as never,
  });
  assert.equal((await viaGh("swk-tools/threebot", title, { useGh: true })).length, 1);
  assert.deepEqual(ghArgs[0].slice(0, 6), ["issue", "list", "--repo", "swk-tools/threebot", "--state", "open"]);
  assert.equal(ghArgs[0][7], "quick tunnel link goes stale failed in:title");
});

test("proposing shows likely duplicates, background mode holds them for review, and a failing check never blocks", async () => {
  const db = freshDb();
  const dup = [{ number: 364, title: "Stale Quick Tunnel link after a failed start", url: "https://github.com/swk-tools/threebot/issues/364" }];
  let mode: GithubFeedbackMode = "background";
  let issueCreates = 0;
  const runImpl = async (_cmd: string, args: string[]) => {
    if (args[0] === "issue") { issueCreates += 1; return "https://github.com/swk-tools/threebot/issues/500\n"; }
    return "octocat\n";
  };
  const svc = createFeedbackService({ db, getMode: async () => mode, setMode: async (m) => { mode = m; }, version: "0.1.55", runImpl: runImpl as never, findDuplicates: async () => dup });
  const held = await svc.propose({ threadId: "t", kind: "bug", title: "Quick Tunnel link goes stale", body: "Old link survives a failed start." });
  assert.equal(held.proposal.status, "pending");
  assert.equal(issueCreates, 0);
  assert.deepEqual(held.duplicates, dup);
  assert.deepEqual(db.getFeedbackProposal(held.proposal.id)?.duplicates, dup);
  assert.deepEqual((await svc.listForThread("t")).proposals[0].duplicates, dup);

  const throwing = createFeedbackService({ db, getMode: async () => "background", setMode: async () => {}, version: "0.1.55", runImpl: runImpl as never, findDuplicates: async () => { throw new Error("boom"); } });
  const filed = await throwing.propose({ threadId: "t", kind: "feature", title: "Keyboard shortcut for search", body: "Cmd+K should open search." });
  assert.equal(filed.proposal.status, "sent");
  assert.equal(issueCreates, 1);

  // The Bot sees the candidates in the tool result.
  const tools = createFeedbackTools({ service: svc });
  const result = await tools.call("threebot_suggest_issue", { kind: "bug", title: "Tunnel link stale again", body: "Same as before, link stays.", threadId: "t2" }, {
    botFor: async () => ({ slug: "scout" }) as never,
    auth: { botSlug: "scout", legacy: false } as never,
  });
  const payload = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text) as { possibleDuplicates?: unknown[]; duplicateNote?: string };
  assert.deepEqual(payload.possibleDuplicates, dup);
  assert.match(payload.duplicateNote ?? "", /commenting there/);
  db.close();
});

test("HTTP routes: shipped summary, link and ack", async () => {
  const db = freshDb();
  db.saveFeedbackProposal(filedRow({ id: "route-1" }));
  const svc = service(db, { version: "0.1.56", shippedIssues: async () => manifest({ "359": { version: "0.1.56" } }) });
  let status = 0;
  let body: unknown = null;
  let nextBody: unknown = {};
  const routes = createFeedbackRoutes({
    service: svc,
    send: (_res, code, payload) => { status = code; body = payload; },
    readBody: async () => nextBody,
    requireJson: () => {},
  });
  const res = {} as ServerResponse;
  assert.equal(await routes.handle({ method: "GET" } as IncomingMessage, res, new URL("http://localhost/api/feedback/shipped")), true);
  assert.equal(status, 200);
  assert.equal((body as { shipped: Array<{ id: string }> }).shipped[0].id, "route-1");
  assert.equal(await routes.handle({ method: "GET" } as IncomingMessage, res, new URL("http://localhost/api/feedback?thread=thread-1")), true);
  assert.equal((body as { shipped: unknown[] }).shipped.length, 1);

  nextBody = { ack: "fixed" };
  assert.equal(await routes.handle({ method: "POST" } as IncomingMessage, res, new URL("http://localhost/api/feedback/route-1/ack")), true);
  assert.deepEqual(body, { id: "route-1", shippedAck: "fixed" });

  const { proposal } = await svc.propose({ threadId: "thread-1", kind: "bug", title: "Sidebar flickers", body: "It flickers on resize." });
  nextBody = { issue: "#401" };
  assert.equal(await routes.handle({ method: "POST" } as IncomingMessage, res, new URL(`http://localhost/api/feedback/${proposal.id}/link`)), true);
  assert.equal((body as unknown as { proposal: { issueNumber: number } }).proposal.issueNumber, 401);
  // Unknown actions and methods fall through.
  assert.equal(await routes.handle({ method: "POST" } as IncomingMessage, res, new URL(`http://localhost/api/feedback/${proposal.id}/delete`)), false);
  assert.equal(await routes.handle({ method: "DELETE" } as IncomingMessage, res, new URL("http://localhost/api/feedback/shipped")), false);
  db.close();
});
