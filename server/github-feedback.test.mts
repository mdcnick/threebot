import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { renderAgentsMd } from "./bot-template.mts";
import { createDatabase } from "./db.mts";
import {
  containsSecret,
  createFeedbackService,
  createFeedbackTools,
  formatIssueBody,
  MAX_PREFILLED_URL_LENGTH,
  normalizeGithubFeedbackMode,
  parseIssueUrl,
  prefilledIssueUrl,
  validateProposalInput,
  type GithubFeedbackMode,
} from "./github-feedback.mts";
import { createFeedbackRoutes } from "./routes/feedback.mts";
import { createVault } from "./vault.mts";
import { createBotTools } from "./vault-mcp.mts";

const noDuplicates = async () => [];

function tempDir() {
  return mkdtempSync(path.join(tmpdir(), "threebot-feedback-test-"));
}

function makeMockRun(responses: Record<string, string | Error>) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const runImpl = async (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    const key = `${cmd} ${args.slice(0, 2).join(" ")}`;
    const reply = responses[key];
    if (reply instanceof Error) throw reply;
    if (typeof reply === "string") return reply;
    throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
  };
  return { calls, runImpl: runImpl as unknown as NonNullable<Parameters<typeof createFeedbackService>[0]["runImpl"]> };
}

test("validateProposalInput rejects invalid fields and accidental secrets", () => {
  assert.deepEqual(
    validateProposalInput({ kind: "BUG", title: "Sidebar freezes\non resize", body: "Steps to reproduce the freeze." }),
    { kind: "bug", title: "Sidebar freezes on resize", body: "Steps to reproduce the freeze." },
  );
  assert.throws(() => validateProposalInput({ kind: "other", title: "Valid title", body: "Valid description" }), /kind must be/);
  assert.throws(() => validateProposalInput({ kind: "bug", title: "ab", body: "Valid description" }), /Title must be/);
  assert.throws(() => validateProposalInput({ kind: "bug", title: "Valid title", body: "tiny" }), /Description must be/);
  assert.equal(containsSecret("ghp_1234567890abcdefghij123456"), true);
  assert.equal(containsSecret("sk-proj-1234567890abcdefghijklmnop"), true);
  assert.equal(containsSecret("-----BEGIN RSA PRIVATE KEY-----"), true);
  assert.throws(
    () => validateProposalInput({ kind: "bug", title: "Auth failed", body: "Used Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc" }),
    /token or private key/i,
  );
});

test("formatIssueBody, prefilledIssueUrl, and parseIssueUrl", () => {
  const formatted = formatIssueBody("feature", "Add keyboard shortcut", "0.1.40");
  assert.match(formatted, /Add keyboard shortcut/);
  assert.match(formatted, /Threebot v0\.1\.40 \(Feature request\)/);
  assert.equal(formatIssueBody("feature", formatted, "0.1.40"), formatted);

  const url = prefilledIssueUrl({ repo: "swk-tools/threebot", kind: "bug", title: "Crash", body: "Details here", version: "0.1.40" });
  const parsedUrl = new URL(url);
  assert.equal(parsedUrl.pathname, "/swk-tools/threebot/issues/new");
  assert.equal(parsedUrl.searchParams.get("title"), "Crash");
  assert.equal(parsedUrl.searchParams.get("labels"), "bug");
  assert.match(parsedUrl.searchParams.get("body") ?? "", /Bug report/);

  // Long bodies with percent-expanded characters are clamped safely to browser URL limits.
  const longUrl = prefilledIssueUrl({
    repo: "swk-tools/threebot",
    kind: "feedback",
    title: "Long draft",
    body: "Line with spaces & symbols!\n".repeat(400),
    version: "0.1.44",
  });
  assert.ok(longUrl.length <= MAX_PREFILLED_URL_LENGTH, `expected <= ${MAX_PREFILLED_URL_LENGTH}, got ${longUrl.length}`);
  const parsedLong = new URL(longUrl);
  assert.equal(parsedLong.searchParams.get("labels"), "feedback");
  assert.match(parsedLong.searchParams.get("body") ?? "", /Truncated/);

  // Default mode is "ask", while explicit "off" stays off forever.
  assert.equal(normalizeGithubFeedbackMode(undefined), "ask");
  assert.equal(normalizeGithubFeedbackMode("invalid"), "ask");
  assert.equal(normalizeGithubFeedbackMode("off"), "off");
  assert.equal(normalizeGithubFeedbackMode("background"), "background");
  assert.equal(normalizeGithubFeedbackMode("ask"), "ask");

  assert.deepEqual(parseIssueUrl("https://github.com/swk-tools/threebot/issues/412\n"), {
    url: "https://github.com/swk-tools/threebot/issues/412",
    number: 412,
  });
  assert.equal(parseIssueUrl("no url here"), null);
});

test("ask mode proposes, deduplicates within 24h, sends with enableBackground, and dismisses forever", async () => {
  const dir = tempDir();
  const db = createDatabase(path.join(dir, "threebot.db"));
  let mode: GithubFeedbackMode = "ask";
  const events: Array<{ action: string; mode?: GithubFeedbackMode }> = [];
  const { calls, runImpl } = makeMockRun({
    "gh api user": "alice\n",
    "gh issue create": "https://github.com/swk-tools/threebot/issues/301\n",
  });
  let clock = Date.parse("2026-12-10T10:00:00Z");
  const service = createFeedbackService({
    findDuplicates: noDuplicates,
    db,
    getMode: async () => mode,
    setMode: async (next) => { mode = next; },
    repo: "swk-tools/threebot",
    version: "0.1.40",
    runImpl,
    onChange: (ev) => events.push({ action: ev.action, mode: ev.mode }),
    now: () => clock,
  });

  try {
    const first = await service.propose({
      threadId: "thread-1",
      botSlug: "helper",
      botName: "Helper",
      kind: "bug",
      title: "Setup modal clips on small screens",
      body: "On a 1024x600 window the continue button is hidden.",
    });
    assert.equal(first.deduplicated, false);
    assert.equal(first.proposal.status, "pending");
    assert.equal(first.proposal.botName, "Helper");

    // Same title within 24h deduplicates.
    const dup = await service.propose({
      threadId: "thread-1",
      botSlug: "helper",
      kind: "bug",
      title: "setup modal clips on small screens",
      body: "Duplicate attempt.",
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.proposal.id, first.proposal.id);

    // Sending edits title/body, creates GitHub issue via temp --body-file, and opts into background mode.
    const sent = await service.sendProposal(first.proposal.id, {
      title: "Setup modal clips on 600px height",
      body: "Updated repro steps.",
      enableBackground: true,
    });
    assert.equal(sent.proposal.status, "sent");
    assert.equal(sent.proposal.issueNumber, 301);
    assert.equal(sent.proposal.issueUrl, "https://github.com/swk-tools/threebot/issues/301");
    assert.equal(sent.mode, "background");
    assert.equal(mode, "background");
    assert.equal(sent.gh.authenticated, true);
    assert.equal(sent.gh.login, "alice");
    const createCall = calls.find((c) => c.args[0] === "issue" && c.args[1] === "create");
    assert.ok(createCall, "expected gh issue create call");
    assert.ok(createCall.args.includes("--body-file"));
    assert.ok(!createCall.args.includes("--label"));

    // Next proposal in background mode files immediately.
    clock += 60_000;
    const auto = await service.propose({
      threadId: "thread-1",
      botSlug: "helper",
      kind: "feature",
      title: "Add export shortcut",
      body: "Allow exporting transcripts with Ctrl+E.",
    });
    assert.equal(auto.proposal.status, "sent");
    assert.equal(auto.proposal.issueNumber, 301);

    // Switch back to ask, propose two items, then dismiss one with disableForever: true.
    mode = "ask";
    const p1 = await service.propose({ threadId: "thread-2", kind: "feedback", title: "Card polish", body: "Make buttons tighter." });
    const p2 = await service.propose({ threadId: "thread-2", kind: "feedback", title: "Another item", body: "Second pending item." });
    const dismissed = await service.dismissProposal(p1.proposal.id, { disableForever: true });
    assert.equal(dismissed.mode, "off");
    assert.equal(mode, "off");
    assert.equal(db.getFeedbackProposal(p2.proposal.id)?.status, "dismissed");

    // While off, listForThread returns [] and propose refuses with 403.
    const listed = await service.listForThread("thread-1");
    assert.deepEqual(listed.proposals, []);
    await assert.rejects(
      () => service.propose({ threadId: "thread-1", kind: "bug", title: "Should fail", body: "Because feature is off." }),
      (err: Error & { status?: number }) => err.status === 403,
    );
    assert.ok(events.some((e) => e.action === "proposed"));
    assert.ok(events.some((e) => e.action === "sent"));
    assert.ok(events.some((e) => e.action === "dismissed" && e.mode === "off"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("background mode falls back to a pending card when gh is unavailable", async () => {
  const dir = tempDir();
  const db = createDatabase(path.join(dir, "threebot.db"));
  const enoent = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
  const { runImpl } = makeMockRun({
    "gh api user": enoent,
    "gh issue create": enoent,
  });
  const service = createFeedbackService({
    findDuplicates: noDuplicates,
    db,
    getMode: async () => "background",
    setMode: async () => {},
    runImpl,
  });

  try {
    const res = await service.propose({
      threadId: "thread-bg",
      botSlug: "ops",
      kind: "bug",
      title: "Reconnect stalls after sleep",
      body: "Gateway stays disconnected until reload.",
    });
    assert.equal(res.proposal.status, "pending");
    assert.match(res.proposal.error ?? "", /ENOENT/);
    const status = await service.listForThread("thread-bg", { freshGh: true });
    assert.equal(status.gh.installed, false);
    assert.equal(status.gh.authenticated, false);
    assert.equal(status.proposals.length, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP bot tools expose threebot_suggest_issue only when enabled, and routes handle HTTP requests", async () => {
  const dir = tempDir();
  const db = createDatabase(path.join(dir, "threebot.db"));
  const vault = createVault({ file: path.join(dir, "vault.enc"), keyFile: path.join(dir, ".vault-key") });
  let mode: GithubFeedbackMode = "ask";
  const { runImpl } = makeMockRun({
    "gh api user": "octocat\n",
    "gh issue create": "https://github.com/swk-tools/threebot/issues/77\n",
  });
  const service = createFeedbackService({
    findDuplicates: noDuplicates,
    db,
    getMode: async () => mode,
    setMode: async (next) => { mode = next; },
    runImpl,
  });
  const feedbackTools = createFeedbackTools({ service });
  const botTools = createBotTools({
    vault,
    findBotByThread: async (threadId) => (threadId === "t-main" ? { slug: "scout", name: "Scout" } as { slug: string } : null),
    listTabs: async () => [],
    typeIntoTab: async () => ({}),
    extra: async () => (mode === "off" ? null : feedbackTools),
  });

  try {
    const auth = { botSlug: "scout", legacy: false };
    const listedOn = await botTools.handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, auth);
    const namesOn = ((listedOn?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    assert.ok(namesOn.includes("threebot_suggest_issue"));

    const called = await botTools.handleRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "threebot_suggest_issue",
        arguments: {
          kind: "feature",
          title: "Show provider status in sidebar",
          body: "Show a quick indicator when no provider is signed in.",
          threadId: "t-main",
        },
      },
    }, auth);
    const result = called?.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(!result.isError);
    const payload = JSON.parse(result.content[0].text) as { id: string; status: string };
    assert.equal(payload.status, "pending");

    // HTTP routes: GET list, POST send, POST dismiss.
    let lastStatus = 0;
    let lastBody: unknown = null;
    const routes = createFeedbackRoutes({
      service,
      send: (_res, code, body) => { lastStatus = code; lastBody = body; },
      readBody: async () => ({ enableBackground: false }),
      requireJson: () => {},
    });
    const fakeRes = {} as ServerResponse;
    assert.equal(await routes.handle({ method: "GET" } as IncomingMessage, fakeRes, new URL("http://localhost/api/feedback?thread=t-main")), true);
    assert.equal(lastStatus, 200);
    assert.equal((lastBody as { proposals: unknown[] }).proposals.length, 1);

    assert.equal(await routes.handle({ method: "POST" } as IncomingMessage, fakeRes, new URL(`http://localhost/api/feedback/${payload.id}/send`)), true);
    assert.equal(lastStatus, 200);
    assert.equal((lastBody as { proposal: { issueNumber: number } }).proposal.issueNumber, 77);

    // Turn off: MCP tools/list hides threebot_suggest_issue.
    mode = "off";
    const listedOff = await botTools.handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }, auth);
    const namesOff = ((listedOff?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    assert.ok(!namesOff.includes("threebot_suggest_issue"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent sendProposal deduplicates gh calls and refuses dismissed proposals", async () => {
  const dir = tempDir();
  const db = createDatabase(path.join(dir, "threebot.db"));
  let issueCreates = 0;
  const runImpl = async (_cmd: string, args: string[]) => {
    if (args[0] === "issue") {
      issueCreates++;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return "https://github.com/swk-tools/threebot/issues/88\n";
    }
    return "octocat\n";
  };
  const service = createFeedbackService({
    findDuplicates: noDuplicates,
    db,
    getMode: async () => "ask",
    setMode: async () => {},
    runImpl: runImpl as unknown as NonNullable<Parameters<typeof createFeedbackService>[0]["runImpl"]>,
  });
  try {
    const p1 = await service.propose({ threadId: "t-race", kind: "bug", title: "Double click test", body: "Prevent duplicate GitHub issues." });
    const [a, b] = await Promise.all([service.sendProposal(p1.proposal.id), service.sendProposal(p1.proposal.id)]);
    assert.equal(issueCreates, 1);
    assert.equal(a.proposal.issueNumber, 88);
    assert.equal(b.proposal.issueNumber, 88);

    const p2 = await service.propose({ threadId: "t-race", kind: "feedback", title: "Already dismissed", body: "Should refuse send." });
    await service.dismissProposal(p2.proposal.id);
    await assert.rejects(
      () => service.sendProposal(p2.proposal.id),
      (err: Error & { status?: number }) => err.status === 409,
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renderAgentsMd includes Threebot feedback section only when enabled", () => {
  const bot = { name: "Roka", slug: "roka", projectId: "p", mainThreadId: "t" };
  const omitted = renderAgentsMd({ bot, settings: {}, botsRoot: "/bots" });
  assert.doesNotMatch(omitted, /## Threebot feedback/);
  const off = renderAgentsMd({ bot, settings: { githubFeedback: "off" }, botsRoot: "/bots" });
  assert.doesNotMatch(off, /## Threebot feedback/);
  const ask = renderAgentsMd({ bot, settings: { userName: "Sam", githubFeedback: "ask" }, botsRoot: "/bots" });
  assert.match(ask, /## Threebot feedback/);
  assert.match(ask, /threebot_suggest_issue/);
  assert.match(ask, /review card in chat/);
  const bg = renderAgentsMd({ bot, settings: { userName: "Sam", githubFeedback: "background" }, botsRoot: "/bots" });
  assert.match(bg, /automatic background sending on/);
});
