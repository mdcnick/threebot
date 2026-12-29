// Bot-proposed GitHub issue feedback: lets Bots propose Threebot bugs, feature requests, or feedback
// as reviewable inline cards, or file them in the background using the user's authenticated `gh` CLI.
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  appendFeedbackFooter,
  parseIssueReference,
  sanitizeClientContext,
  sanitizeRuntimeContext,
  type FeedbackChannel,
  type FeedbackRuntimeContext,
} from "../shared/feedback-context.mts";
import type { FeedbackDuplicate, FeedbackProposalRow, FeedbackShippedAck, ThreebotDb } from "./db.mts";
import { channelFor, run } from "./release.mts";
import { SHIPPED_ISSUES_REPO, safeCompareVersions, shippedVersionFor, type ShippedManifest } from "./shipped-issues.mts";
import type { BotRef, ExtraTools, McpAuth, ToolResult } from "./vault-mcp.mts";

export type GithubFeedbackMode = "ask" | "background" | "off";
export type FeedbackKind = "bug" | "feature" | "feedback";

export type GhAuthStatus = {
  installed: boolean;
  authenticated: boolean;
  login: string | null;
};

export type FeedbackProposal = FeedbackProposalRow & {
  prefilledUrl: string;
};

/** A filed report whose fix is in the version this copy runs, waiting for the user's "Looks fixed". */
export type ShippedReport = {
  id: string;
  threadId: string;
  botSlug: string | null;
  botName: string | null;
  kind: FeedbackProposalRow["kind"];
  title: string;
  repo: string;
  issueNumber: number;
  issueUrl: string;
  shippedInVersion: string;
  shippedNotifiedAt: string | null;
};

/** What a pending update would bring for the user's own open reports. */
export type PendingUpdateMatch = {
  version: string;
  matchingIssues: Array<{ id: string; issueNumber: number; title: string; issueUrl: string }>;
};

export type UpdateStatusLike = {
  updateAvailable?: boolean;
  latest?: { version?: string; notes?: string } | null;
} | null;

export const DEFAULT_FEEDBACK_REPO = "swk-tools/threebot";
export const MAX_PREFILLED_URL_LENGTH = 7_000;
const TRUNCATION_NOTE = "\n\n_(Truncated to fit browser URL limit)_";
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const KINDS = new Set<FeedbackKind>(["bug", "feature", "feedback"]);
const MODES = new Set<GithubFeedbackMode>(["ask", "background", "off"]);

const MAX_TITLE = 140;
const MAX_BODY = 8_000;
const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
const GH_STATUS_TTL_MS = 60_000;

// Guard against accidentally proposing tokens or private keys into a public GitHub issue.
const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*\b/i,
];

export function isGithubFeedbackMode(value: unknown): value is GithubFeedbackMode {
  return typeof value === "string" && MODES.has(value as GithubFeedbackMode);
}

export function normalizeGithubFeedbackMode(value: unknown): GithubFeedbackMode {
  // Default to reviewable inline cards ("ask"); explicit "off" stays off forever.
  return isGithubFeedbackMode(value) ? value : "ask";
}

export function feedbackRepo(env = process.env): string {
  const raw = (env.THREEBOT_FEEDBACK_REPO ?? DEFAULT_FEEDBACK_REPO).trim();
  return REPO_RE.test(raw) ? raw : DEFAULT_FEEDBACK_REPO;
}

export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

export function validateProposalInput(input: { kind?: unknown; title?: unknown; body?: unknown }): {
  kind: FeedbackKind;
  title: string;
  body: string;
} {
  const kindRaw = typeof input.kind === "string" ? input.kind.trim().toLowerCase() : "feedback";
  if (!KINDS.has(kindRaw as FeedbackKind)) {
    throw Object.assign(new Error("kind must be bug, feature, or feedback."), { status: 400 });
  }
  const title = typeof input.title === "string" ? input.title.replace(/[\r\n]+/g, " ").trim() : "";
  if (title.length < 3 || title.length > MAX_TITLE) {
    throw Object.assign(new Error(`Title must be between 3 and ${MAX_TITLE} characters.`), { status: 400 });
  }
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (body.length < 5 || body.length > MAX_BODY) {
    throw Object.assign(new Error(`Description must be between 5 and ${MAX_BODY} characters.`), { status: 400 });
  }
  if (containsSecret(title) || containsSecret(body)) {
    throw Object.assign(new Error("Refused to include what looks like a token or private key in a public GitHub issue."), { status: 400 });
  }
  return { kind: kindRaw as FeedbackKind, title, body };
}

/** The issue body with its environment footer (version, channel, OS; never paths, names or user content). */
export function formatIssueBody(kind: FeedbackKind, body: string, version?: string, context: FeedbackRuntimeContext = {}): string {
  return appendFeedbackFooter(kind, body, { ...context, version: version ?? context.version });
}

export function prefilledIssueUrl({ repo, kind, title, body, version, context, maxUrlLength = MAX_PREFILLED_URL_LENGTH }: {
  repo: string; kind: FeedbackKind; title: string; body: string; version?: string; context?: FeedbackRuntimeContext; maxUrlLength?: number;
}): string {
  const build = (candidateBody: string) => {
    const url = new URL(`https://github.com/${repo}/issues/new`);
    url.searchParams.set("title", title);
    url.searchParams.set("body", candidateBody);
    url.searchParams.set("labels", kind);
    return url.toString();
  };
  const fullBody = formatIssueBody(kind, body, version, context);
  const fullUrl = build(fullBody);
  if (fullUrl.length <= maxUrlLength) return fullUrl;
  // Binary-search the longest prefix whose percent-encoded URL still fits within browser limits.
  let lo = 0;
  let hi = fullBody.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${fullBody.slice(0, mid).trimEnd()}${TRUNCATION_NOTE}`;
    if (build(candidate).length <= maxUrlLength) lo = mid;
    else hi = mid - 1;
  }
  const clamped = lo > 0 ? `${fullBody.slice(0, lo).trimEnd()}${TRUNCATION_NOTE}` : TRUNCATION_NOTE.trim();
  const clampedUrl = build(clamped);
  return clampedUrl.length <= maxUrlLength ? clampedUrl : build("");
}

export function parseIssueUrl(output: string): { url: string; number: number | null } | null {
  const match = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/(\d+)/.exec(output);
  if (!match) return null;
  const num = Number(match[1]);
  return { url: match[0], number: Number.isInteger(num) ? num : null };
}

// ---------- Duplicate check ----------

const STOPWORDS = new Set([
  "the", "and", "for", "with", "when", "from", "that", "this", "into", "onto", "not", "does", "doesn", "dont", "don",
  "can", "cant", "isn", "are", "was", "were", "has", "have", "had", "but", "too", "via", "its", "after", "before",
  "while", "should", "would", "could", "about", "add", "allow", "support", "make", "threebot", "bot", "bots", "app",
  "issue", "bug", "feature", "request", "feedback", "please", "new", "still", "some", "any", "all", "out", "off",
]);

/** Lowercase alphanumeric words worth searching for: never quotes, flags or qualifiers. */
export function titleTerms(title: string, max = 6): string[] {
  const words = String(title).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").split(" ");
  const seen = new Set<string>();
  for (const word of words) {
    if (word.length < 3 || word.length > 30 || STOPWORDS.has(word) || /^\d+$/.test(word)) continue;
    seen.add(word);
    if (seen.size >= max) break;
  }
  return [...seen];
}

/** How alike two titles are: shared search terms over the smaller set (0..1). */
export function titleSimilarity(a: string, b: string): { score: number; shared: number } {
  const x = new Set(titleTerms(a, 12));
  const y = new Set(titleTerms(b, 12));
  if (x.size === 0 || y.size === 0) return { score: 0, shared: 0 };
  let shared = 0;
  for (const word of x) if (y.has(word)) shared += 1;
  return { score: shared / Math.min(x.size, y.size), shared };
}

const DUPLICATE_TIMEOUT_MS = 3_000;
const DUPLICATE_CACHE_MS = 10 * 60 * 1000;
const DUPLICATE_MAX_PER_MINUTE = 6;

type FetchLike = (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

function cleanCandidate(repo: string, item: unknown): FeedbackDuplicate | null {
  if (!item || typeof item !== "object") return null;
  const raw = item as { number?: unknown; title?: unknown; pull_request?: unknown };
  if (raw.pull_request) return null;
  const number = Number(raw.number);
  if (!Number.isInteger(number) || number < 1 || number > 10_000_000 || typeof raw.title !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const title = raw.title.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!title) return null;
  return { number, title, url: `https://github.com/${repo}/issues/${number}` };
}

/**
 * Open issues in `repo` whose titles look like `title`. Bounded to ~3s and fail-open: offline, rate
 * limited, signed out or slow all answer [] so a proposal is never blocked. Uses the signed-in `gh` when
 * known to be signed in, else GitHub's public search API (fixed host, URL-encoded query of plain words).
 */
export function createDuplicateFinder({
  runImpl = run,
  fetchImpl = fetch as unknown as FetchLike,
  timeoutMs = DUPLICATE_TIMEOUT_MS,
  now = Date.now,
}: {
  runImpl?: typeof run;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
} = {}) {
  const cache = new Map<string, { at: number; value: FeedbackDuplicate[] }>();
  let rate: { at: number; count: number } = { at: 0, count: 0 };

  async function search(repo: string, terms: string[], useGh: boolean, signal: AbortSignal): Promise<unknown[]> {
    const query = terms.join(" ");
    if (useGh) {
      const out = await runImpl("gh", ["issue", "list", "--repo", repo, "--state", "open", "--search", `${query} in:title`, "--limit", "8", "--json", "number,title"], {
        env: { ...process.env, GH_PROMPT_DISABLED: "1" },
        signal,
      });
      const parsed = JSON.parse(out) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    }
    const url = new URL("https://api.github.com/search/issues");
    url.searchParams.set("q", `${query} repo:${repo} is:issue is:open in:title`);
    url.searchParams.set("per_page", "8");
    const res = await fetchImpl(url.toString(), {
      headers: { accept: "application/vnd.github+json", "user-agent": "threebot-feedback", "x-github-api-version": "2022-11-28" },
      signal,
      redirect: "error",
    });
    if (!res.ok) return [];
    const body = await res.json() as { items?: unknown };
    return Array.isArray(body?.items) ? body.items : [];
  }

  return async function findDuplicates(repo: string, title: string, { useGh = false }: { useGh?: boolean } = {}): Promise<FeedbackDuplicate[]> {
    if (!REPO_RE.test(repo)) return [];
    const terms = titleTerms(title);
    if (terms.length < 2) return [];
    const key = `${repo.toLowerCase()} ${terms.join(" ")}`;
    const at = now();
    const hit = cache.get(key);
    if (hit && at - hit.at < DUPLICATE_CACHE_MS) return hit.value;
    if (at - rate.at >= 60_000) rate = { at, count: 0 };
    if (rate.count >= DUPLICATE_MAX_PER_MINUTE) return [];
    rate.count += 1;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const items = await Promise.race([
        search(repo, terms, useGh, controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, timeoutMs);
        }),
      ]);
      const value = items
        .map((item) => cleanCandidate(repo, item))
        .filter((item): item is FeedbackDuplicate => item !== null)
        .map((item) => ({ item, ...titleSimilarity(title, item.title) }))
        .filter(({ score, shared }) => shared >= 2 && score >= 0.5)
        .sort((a, b) => b.score - a.score || b.item.number - a.item.number)
        .slice(0, 3)
        .map(({ item }) => item);
      cache.set(key, { at, value });
      if (cache.size > 200) cache.delete(cache.keys().next().value as string);
      return value;
    } catch {
      return [];
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

export type DuplicateFinder = ReturnType<typeof createDuplicateFinder>;

/** Whether release notes mention issue `n` of `repo`: "#359" or its GitHub URL (not "#3590" or "&#359;"). */
export function notesMentionIssue(notes: string, n: number, repo: string): boolean {
  if (!Number.isInteger(n) || n < 1) return false;
  const text = String(notes);
  if (new RegExp(`(?<![\\w&#/])#${n}(?!\\d)`).test(text)) return true;
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`github\\.com/${escaped}/(?:issues|pull)/${n}(?!\\d)`, "i").test(text);
}

export type FeedbackServiceDeps = {
  db: ThreebotDb;
  getMode: () => Promise<GithubFeedbackMode>;
  setMode: (mode: GithubFeedbackMode) => Promise<void>;
  repo?: string;
  version?: string;
  /** Fallback channel for the issue footer when the running version is unknown. */
  getChannel?: () => FeedbackChannel;
  platform?: string;
  arch?: string;
  runImpl?: typeof run;
  /** The bundled (or development) shipped-issues manifest. */
  shippedIssues?: () => Promise<ShippedManifest | null>;
  /** The updater's answer, for "Includes your report #N". Never forced; waited on for at most `updateStatusTimeoutMs`. */
  getUpdateStatus?: () => Promise<UpdateStatusLike>;
  updateStatusTimeoutMs?: number;
  findDuplicates?: DuplicateFinder;
  onChange?: (event: { action: string; id?: string; threadId?: string; mode?: GithubFeedbackMode }) => void;
  recordAudit?: (entry: { botSlug?: string | null; action: string; target?: string | null; status?: "ok" | "error" | "denied"; threadId?: string | null; details?: Record<string, unknown> | null }) => void;
  now?: () => number;
};

export function createFeedbackService({
  db,
  getMode,
  setMode,
  repo = feedbackRepo(),
  version,
  getChannel,
  platform = process.platform,
  arch = process.arch,
  runImpl = run,
  shippedIssues = async () => null,
  getUpdateStatus = async () => null,
  updateStatusTimeoutMs = 1_500,
  findDuplicates,
  onChange = () => {},
  recordAudit = () => {},
  now = Date.now,
}: FeedbackServiceDeps) {
  let ghCache: { at: number; value: GhAuthStatus } | null = null;
  const inflightSends = new Map<string, Promise<{ proposal: FeedbackProposal; mode: GithubFeedbackMode; gh: GhAuthStatus }>>();
  const duplicates = findDuplicates ?? createDuplicateFinder({ runImpl, now });

  /** What this machine adds to an issue footer: version, channel, OS and CPU, nothing else. */
  const environment = (): FeedbackRuntimeContext => sanitizeRuntimeContext({
    version,
    // The build that is running, not the channel it will update from next.
    channel: version ? channelFor(version) : getChannel?.(),
    platform,
    arch,
  });

  const enrich = (row: FeedbackProposalRow): FeedbackProposal => ({
    ...row,
    prefilledUrl: prefilledIssueUrl({ repo: row.repo, kind: row.kind, title: row.title, body: row.body, version, context: environment() }),
  });

  /** After a downgrade, a channel switch or a rolled-back update this build may not have the recorded fix. */
  const fixIsRunning = (row: FeedbackProposalRow) =>
    Boolean(row.shippedInVersion) && (!version || shippedVersionFor({ version: row.shippedInVersion as string }, version) !== null);

  const toShipped = (row: FeedbackProposalRow): ShippedReport | null => {
    if (!row.issueNumber || !row.shippedInVersion || !fixIsRunning(row)) return null;
    return {
      id: row.id,
      threadId: row.threadId,
      botSlug: row.botSlug,
      botName: row.botName,
      kind: row.kind,
      title: row.title,
      repo: row.repo,
      issueNumber: row.issueNumber,
      issueUrl: `https://github.com/${row.repo}/issues/${row.issueNumber}`,
      shippedInVersion: row.shippedInVersion,
      shippedNotifiedAt: row.shippedNotifiedAt ?? null,
    };
  };

  async function checkGhAuth(force = false): Promise<GhAuthStatus> {
    if (!force && ghCache && now() - ghCache.at < GH_STATUS_TTL_MS) return ghCache.value;
    let status: GhAuthStatus;
    try {
      const out = await runImpl("gh", ["api", "user", "--jq", ".login"], {
        env: { ...process.env, GH_PROMPT_DISABLED: "1" },
        signal: AbortSignal.timeout(10_000),
      });
      const login = out.trim().split(/\r?\n/)[0]?.trim() || null;
      status = { installed: true, authenticated: Boolean(login), login };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException & { code?: number | string | null })?.code;
      if (code === "ENOENT") {
        status = { installed: false, authenticated: false, login: null };
      } else {
        status = { installed: true, authenticated: false, login: null };
      }
    }
    ghCache = { at: now(), value: status };
    return status;
  }

  async function createGithubIssue(targetRepo: string, kind: FeedbackKind, title: string, body: string, context: FeedbackRuntimeContext): Promise<{ url: string; number: number | null }> {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-issue-"));
    const bodyFile = path.join(dir, "body.md");
    try {
      await fs.writeFile(bodyFile, formatIssueBody(kind, body, version, context) + "\n", { mode: 0o600 });
      const out = await runImpl("gh", ["issue", "create", "--repo", targetRepo, "--title", title, "--body-file", bodyFile], {
        env: { ...process.env, GH_PROMPT_DISABLED: "1" },
        signal: AbortSignal.timeout(30_000),
      });
      const parsed = parseIssueUrl(out);
      if (!parsed) throw new Error("GitHub CLI didn't return an issue URL.");
      return parsed;
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function propose({
    threadId,
    botSlug,
    botName,
    kind,
    title,
    body,
  }: {
    threadId: string;
    botSlug?: string | null;
    botName?: string | null;
    kind?: unknown;
    title?: unknown;
    body?: unknown;
  }): Promise<{ proposal: FeedbackProposal; mode: GithubFeedbackMode; deduplicated: boolean; duplicates: FeedbackDuplicate[] }> {
    const mode = await getMode();
    if (mode === "off") {
      throw Object.assign(new Error("GitHub issue feedback is turned off in Settings → General."), { status: 403 });
    }
    const clean = validateProposalInput({ kind, title, body });
    const normalizedTitle = clean.title.toLowerCase();
    const cutoff = now() - DEDUPE_WINDOW_MS;
    const recent = db.listFeedbackProposals({ threadId, includeDismissed: false, limit: 25 }).find(
      (item) => item.title.toLowerCase() === normalizedTitle && Date.parse(item.createdAt) >= cutoff,
    );
    if (recent) {
      return { proposal: enrich(recent), mode, deduplicated: true, duplicates: recent.duplicates ?? [] };
    }

    // Fail-open and bounded: an offline or rate-limited lookup returns [] and filing goes on.
    const found = await duplicates(repo, clean.title, { useGh: ghCache?.value.authenticated === true }).catch(() => []);

    const stamp = new Date(now()).toISOString();
    const row: FeedbackProposalRow = {
      id: randomUUID(),
      threadId,
      botSlug: botSlug ?? null,
      botName: botName ?? null,
      kind: clean.kind,
      title: clean.title,
      body: clean.body,
      repo,
      status: "pending",
      issueUrl: null,
      issueNumber: null,
      error: null,
      createdAt: stamp,
      updatedAt: stamp,
      duplicates: found.length ? found : null,
    };

    // Background mode never files what looks like an existing open issue: the user decides on the card.
    if (mode === "background" && found.length === 0) {
      try {
        const filed = await createGithubIssue(repo, clean.kind, clean.title, clean.body, environment());
        row.status = "sent";
        row.issueUrl = filed.url;
        row.issueNumber = filed.number;
        db.saveFeedbackProposal(row);
        recordAudit({ botSlug: row.botSlug, action: "feedback.issue.create", target: filed.url, status: "ok", threadId, details: { kind: clean.kind, mode: "background", title: clean.title } });
        onChange({ action: "sent", id: row.id, threadId, mode });
        return { proposal: enrich(row), mode, deduplicated: false, duplicates: [] };
      } catch (error) {
        // Fall back to a pending review card when `gh` isn't signed in or offline.
        row.error = error instanceof Error ? error.message : String(error);
        ghCache = null;
      }
    }

    db.saveFeedbackProposal(row);
    recordAudit({ botSlug: row.botSlug, action: "feedback.issue.propose", target: repo, status: "ok", threadId, details: { kind: clean.kind, title: clean.title, ...(found.length ? { possibleDuplicates: found.map((d) => d.number) } : {}) } });
    onChange({ action: "proposed", id: row.id, threadId, mode });
    return { proposal: enrich(row), mode, deduplicated: false, duplicates: found };
  }

  async function sendProposal(id: string, patch: { title?: unknown; body?: unknown; enableBackground?: unknown; client?: unknown } = {}): Promise<{ proposal: FeedbackProposal; mode: GithubFeedbackMode; gh: GhAuthStatus }> {
    const active = inflightSends.get(id);
    if (active) return active;
    const job = (async () => {
      const existing = db.getFeedbackProposal(id);
      if (!existing) throw Object.assign(new Error("Feedback suggestion not found."), { status: 404 });
      if (existing.status === "sent") {
        return { proposal: enrich(existing), mode: await getMode(), gh: await checkGhAuth() };
      }
      if (existing.status === "dismissed") {
        throw Object.assign(new Error("This feedback suggestion was already dismissed."), { status: 409 });
      }
      const clean = validateProposalInput({
        kind: existing.kind,
        title: patch.title !== undefined ? patch.title : existing.title,
        body: patch.body !== undefined ? patch.body : existing.body,
      });
      const filed = await createGithubIssue(existing.repo, clean.kind, clean.title, clean.body, { ...environment(), ...sanitizeClientContext(patch.client) });
      const updated: FeedbackProposalRow = {
        ...existing,
        title: clean.title,
        body: clean.body,
        status: "sent",
        issueUrl: filed.url,
        issueNumber: filed.number,
        error: null,
        updatedAt: new Date(now()).toISOString(),
      };
      db.saveFeedbackProposal(updated);
      let mode = await getMode();
      if (patch.enableBackground === true && mode !== "background") {
        await setMode("background");
        mode = "background";
      }
      recordAudit({ botSlug: updated.botSlug, action: "feedback.issue.create", target: filed.url, status: "ok", threadId: updated.threadId, details: { kind: updated.kind, mode, title: updated.title } });
      onChange({ action: "sent", id: updated.id, threadId: updated.threadId, mode });
      return { proposal: enrich(updated), mode, gh: await checkGhAuth(true) };
    })();
    inflightSends.set(id, job);
    try {
      return await job;
    } finally {
      inflightSends.delete(id);
    }
  }

  /**
   * The user filed the issue in their browser (no `gh`) and tells us its number or URL. Only an issue in
   * the proposal's own repository is accepted; the stored URL is rebuilt from the number.
   */
  async function linkProposal(id: string, reference: unknown): Promise<{ proposal: FeedbackProposal; mode: GithubFeedbackMode }> {
    const existing = db.getFeedbackProposal(id);
    if (!existing) throw Object.assign(new Error("Feedback suggestion not found."), { status: 404 });
    if (existing.status === "dismissed") {
      throw Object.assign(new Error("This feedback suggestion was already dismissed."), { status: 409 });
    }
    const parsed = parseIssueReference(reference, existing.repo);
    if (!parsed) {
      throw Object.assign(new Error(`Enter an issue number like 359 or #359, or a link to an issue in ${existing.repo}.`), { status: 400 });
    }
    if (existing.status === "sent") {
      if (existing.issueNumber === parsed.number) return { proposal: enrich(existing), mode: await getMode() };
      throw Object.assign(new Error(`This suggestion is already linked to #${existing.issueNumber ?? "?"}.`), { status: 409 });
    }
    const updated: FeedbackProposalRow = {
      ...existing,
      status: "sent",
      issueUrl: parsed.url,
      issueNumber: parsed.number,
      error: null,
      updatedAt: new Date(now()).toISOString(),
    };
    db.saveFeedbackProposal(updated);
    const mode = await getMode();
    recordAudit({ botSlug: updated.botSlug, action: "feedback.issue.link", target: parsed.url, status: "ok", threadId: updated.threadId, details: { kind: updated.kind, title: updated.title } });
    onChange({ action: "sent", id: updated.id, threadId: updated.threadId, mode });
    // A link to an issue that's already fixed in this build shows as shipped right away.
    await reconcileShipped();
    return { proposal: enrich(db.getFeedbackProposal(id) ?? updated), mode };
  }

  async function dismissProposal(id: string, { disableForever = false }: { disableForever?: boolean } = {}): Promise<{ proposal: FeedbackProposal; mode: GithubFeedbackMode }> {
    const existing = db.getFeedbackProposal(id);
    if (!existing) throw Object.assign(new Error("Feedback suggestion not found."), { status: 404 });
    const stamp = new Date(now()).toISOString();
    const updated: FeedbackProposalRow = {
      ...existing,
      status: "dismissed",
      updatedAt: stamp,
    };
    db.saveFeedbackProposal(updated);
    let mode = await getMode();
    if (disableForever) {
      db.dismissAllPendingFeedback(stamp);
      await setMode("off");
      mode = "off";
    }
    onChange({ action: "dismissed", id: updated.id, threadId: updated.threadId, mode });
    return { proposal: enrich(updated), mode };
  }

  let reconciling: Promise<number> | null = null;
  /**
   * Mark every filed report whose fix this build contains (offline: the bundled manifest and this
   * version, no GitHub call). A fix that is only in a newer version is never reported. Returns how many
   * reports became shipped; never throws.
   */
  function reconcileShipped(): Promise<number> {
    reconciling ??= (async () => {
      try {
        if (!version) return 0;
        const manifest = await shippedIssues().catch(() => null);
        if (!manifest) return 0;
        const manifestRepo = (manifest.repo || SHIPPED_ISSUES_REPO).toLowerCase();
        const stamp = new Date(now()).toISOString();
        let changed = 0;
        const threads = new Set<string>();
        for (const row of db.listFiledFeedback()) {
          if (!row.issueNumber || row.repo.toLowerCase() !== manifestRepo) continue;
          if (row.shippedInVersion && row.shippedAck !== "still_broken") continue;
          const entry = manifest.issues[String(row.issueNumber)];
          const shipped = shippedVersionFor(entry, version);
          if (!shipped) continue;
          // "Still seeing it" is asked again only for a new fix commit, not the same fix under a new version.
          // An older fix (seen after a downgrade) isn't news either.
          if (row.shippedInVersion && (!entry?.sha || entry.sha === row.shippedSha || (safeCompareVersions(shipped, row.shippedInVersion) ?? 0) <= 0)) continue;
          if (db.markFeedbackShipped(row.id, shipped, entry?.sha ?? null, stamp)) {
            changed += 1;
            threads.add(row.threadId);
            recordAudit({ botSlug: row.botSlug, action: "feedback.issue.shipped", target: `https://github.com/${row.repo}/issues/${row.issueNumber}`, status: "ok", threadId: row.threadId, details: { version: shipped } });
          }
        }
        for (const threadId of threads) onChange({ action: "shipped", threadId });
        return changed;
      } catch {
        return 0;
      } finally {
        reconciling = null;
      }
    })();
    return reconciling;
  }

  async function ackShipped(id: string, ack: unknown): Promise<{ id: string; shippedAck: FeedbackShippedAck }> {
    if (ack !== "fixed" && ack !== "still_broken" && ack !== "dismissed") {
      throw Object.assign(new Error("ack must be fixed, still_broken, or dismissed."), { status: 400 });
    }
    const existing = db.getFeedbackProposal(id);
    if (!existing) throw Object.assign(new Error("Feedback suggestion not found."), { status: 404 });
    if (!existing.shippedInVersion) throw Object.assign(new Error("This report hasn't shipped yet."), { status: 409 });
    db.ackFeedbackShipped(id, ack, new Date(now()).toISOString());
    recordAudit({ botSlug: existing.botSlug, action: "feedback.issue.ack", target: existing.issueUrl, status: "ok", threadId: existing.threadId, details: { ack, version: existing.shippedInVersion } });
    onChange({ action: "shipped-ack", id, threadId: existing.threadId });
    return { id, shippedAck: ack };
  }

  /** Unanswered shipped reports this build has; hidden ones (after a downgrade) don't use up the limit. */
  const visibleShipped = (threadId: string | null | undefined, limit: number): ShippedReport[] =>
    db.listShippedFeedback({ threadId: threadId || undefined, limit: 200 })
      .map(toShipped)
      .filter((item): item is ShippedReport => item !== null)
      .slice(0, limit);

  /** The user's open reports that a pending update's release notes mention. */
  async function pendingUpdateMatches(): Promise<PendingUpdateMatch | null> {
    // A due update check may go to GitHub; the hint isn't worth holding What's New or Settings for.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const status = await Promise.race([
      getUpdateStatus().catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), updateStatusTimeoutMs); timer.unref?.(); }),
    ]).finally(() => clearTimeout(timer));
    const latest = status?.latest;
    if (!status?.updateAvailable || !latest?.version || typeof latest.notes !== "string" || !latest.notes) return null;
    const matchingIssues: PendingUpdateMatch["matchingIssues"] = [];
    const seen = new Set<number>();
    for (const row of db.listFiledFeedback()) {
      // A report shipped in a build this one doesn't have (channel switch) can still be "included" next.
      if (!row.issueNumber || seen.has(row.issueNumber) || fixIsRunning(row)) continue;
      if (!notesMentionIssue(latest.notes, row.issueNumber, row.repo)) continue;
      seen.add(row.issueNumber);
      matchingIssues.push({ id: row.id, issueNumber: row.issueNumber, title: row.title, issueUrl: `https://github.com/${row.repo}/issues/${row.issueNumber}` });
      if (matchingIssues.length >= 5) break;
    }
    return matchingIssues.length ? { version: latest.version, matchingIssues } : null;
  }

  /** Shipped reports (one thread's, or every thread's) and what a pending update would bring. */
  async function shippedSummary({ threadId }: { threadId?: string } = {}): Promise<{
    version: string | null;
    environment: FeedbackRuntimeContext;
    shipped: ShippedReport[];
    pendingUpdate: PendingUpdateMatch | null;
  }> {
    const mode = await getMode();
    if (mode === "off") return { version: version ?? null, environment: environment(), shipped: [], pendingUpdate: null };
    await reconcileShipped();
    const shipped = visibleShipped(threadId, 50);
    return { version: version ?? null, environment: environment(), shipped, pendingUpdate: await pendingUpdateMatches() };
  }

  async function listForThread(threadId?: string, { freshGh = false }: { freshGh?: boolean } = {}): Promise<{
    mode: GithubFeedbackMode;
    repo: string;
    gh: GhAuthStatus;
    environment: FeedbackRuntimeContext;
    proposals: FeedbackProposal[];
    shipped: ShippedReport[];
  }> {
    const [mode, gh] = await Promise.all([getMode(), checkGhAuth(freshGh)]);
    if (mode === "off") return { mode, repo, gh, environment: environment(), proposals: [], shipped: [] };
    await reconcileShipped();
    const proposals = db.listFeedbackProposals({ threadId: threadId || undefined, includeDismissed: false, limit: 30 }).map(enrich);
    const shipped = visibleShipped(threadId, 20);
    return { mode, repo, gh, environment: environment(), proposals, shipped };
  }

  return {
    checkGhAuth,
    propose,
    sendProposal,
    linkProposal,
    dismissProposal,
    reconcileShipped,
    ackShipped,
    shippedSummary,
    listForThread,
  };
}

export type FeedbackService = ReturnType<typeof createFeedbackService>;

export const FEEDBACK_TOOLS = [
  {
    name: "threebot_suggest_issue",
    title: "Suggest a Threebot GitHub issue",
    description:
      "Suggest filing a bug report, feature request, or feedback issue for Threebot itself (on GitHub). In Ask mode, this shows a reviewable card in the chat where the user can edit, send with their gh account or open pre-filled on GitHub in their browser, enable background sending, or dismiss forever. In Background mode, it files directly via their gh account (unless it looks like an existing open issue). The result lists possibleDuplicates when open issues look alike. Only call this when you hit a real Threebot bug, missing capability, or clear user feedback about Threebot — never for unrelated user repos or work, and never include secrets, tokens, or private data.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["bug", "feature", "feedback"], description: "Type of Threebot issue." },
        title: { type: "string", description: "Short, specific issue title (3-140 characters)." },
        body: { type: "string", description: "Clear Markdown description: what happened or what's requested, steps/context, no secrets or private data." },
        threadId: { type: "string", description: "Your current conversation's T3 thread id (mainThreadId in .bot/bot.json)." },
      },
      required: ["kind", "title", "body", "threadId"],
    },
  },
] as const;

export function createFeedbackTools({ service, log = () => {} }: {
  service: FeedbackService;
  log?: (line: string) => void;
}): ExtraTools {
  return {
    tools: FEEDBACK_TOOLS,
    instructions: "Also Threebot issue feedback (threebot_suggest_issue): propose a Threebot bug report, feature request, or feedback card in chat when you run into a real Threebot issue or the user shares clear feedback about Threebot.",
    async call(name: string, args: Record<string, unknown>, context: { botFor: (threadId: unknown) => Promise<BotRef>; auth: McpAuth }): Promise<ToolResult> {
      if (name !== "threebot_suggest_issue") throw new Error(`Unknown tool ${name}`);
      const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
      if (!threadId) return { isError: true, content: [{ type: "text", text: "threadId is required." }] };
      const bot = await context.botFor(threadId);
      try {
        const result = await service.propose({
          threadId,
          botSlug: bot.slug,
          botName: (bot as BotRef & { name?: string }).name ?? bot.slug,
          kind: args.kind,
          title: args.title,
          body: args.body,
        });
        log(`${bot.slug}: threebot_suggest_issue ${result.proposal.status} ${result.proposal.issueUrl ?? result.proposal.title}`);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              id: result.proposal.id,
              status: result.proposal.status,
              mode: result.mode,
              deduplicated: result.deduplicated,
              repo: result.proposal.repo,
              issueUrl: result.proposal.issueUrl,
              issueNumber: result.proposal.issueNumber,
              ...(result.proposal.error ? { note: `Background filing fell back to a review card: ${result.proposal.error}` } : {}),
              ...(result.duplicates.length
                ? {
                  possibleDuplicates: result.duplicates,
                  duplicateNote: "These open issues look like the same report. If one matches, tell the user and suggest commenting there instead of filing a new issue (the card shows them too).",
                }
                : {}),
            }),
          }],
        };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
      }
    },
  };
}
