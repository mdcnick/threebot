// Shared by the gateway and the web app: the environment line appended to a filed Threebot issue, and the
// parser for "I filed it myself, it's #359". Everything here is whitelisted: no paths, hostnames, emails
// or user text can end up in the footer, and only issues in the expected repository are accepted.

export type FeedbackChannel = "stable" | "nightly";
export type FeedbackDisplay = "pwa" | "browser";
export type FeedbackFormFactor = "mobile" | "desktop";

export type FeedbackRuntimeContext = {
  version?: string | null;
  channel?: FeedbackChannel | null;
  platform?: string | null;
  arch?: string | null;
  display?: FeedbackDisplay | null;
  formFactor?: FeedbackFormFactor | null;
};

export type FeedbackClientContext = Pick<FeedbackRuntimeContext, "display" | "formFactor">;

const VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,64})?$/;
const OS_NAMES: Readonly<Record<string, string>> = {
  darwin: "macOS",
  win32: "Windows",
  linux: "Linux",
  freebsd: "FreeBSD",
  openbsd: "OpenBSD",
  android: "Android",
};
const ARCHES = new Set(["x64", "arm64", "ia32", "arm", "ppc64", "s390x", "riscv64", "loong64"]);
export const FEEDBACK_FOOTER_MARK = "_Filed from Threebot";

const KIND_LABEL: Readonly<Record<string, string>> = {
  bug: "Bug report",
  feature: "Feature request",
  feedback: "Feedback",
};

/** Keep only the known, non-identifying values of a context; anything else is dropped. */
export function sanitizeRuntimeContext(input: unknown): FeedbackRuntimeContext {
  if (!input || typeof input !== "object") return {};
  const raw = input as Record<string, unknown>;
  const out: FeedbackRuntimeContext = {};
  if (typeof raw.version === "string" && VERSION_RE.test(raw.version.trim().replace(/^v/, ""))) out.version = raw.version.trim().replace(/^v/, "");
  if (raw.channel === "stable" || raw.channel === "nightly") out.channel = raw.channel;
  if (typeof raw.platform === "string" && Object.hasOwn(OS_NAMES, raw.platform)) out.platform = raw.platform;
  if (typeof raw.arch === "string" && ARCHES.has(raw.arch)) out.arch = raw.arch;
  if (raw.display === "pwa" || raw.display === "browser") out.display = raw.display;
  if (raw.formFactor === "mobile" || raw.formFactor === "desktop") out.formFactor = raw.formFactor;
  return out;
}

export function sanitizeClientContext(input: unknown): FeedbackClientContext {
  const { display, formFactor } = sanitizeRuntimeContext(input);
  return { ...(display ? { display } : {}), ...(formFactor ? { formFactor } : {}) };
}

/** "_Filed from Threebot v0.1.56 · Nightly · Windows x64 · installed app · desktop (Bug report)_" */
export function formatFeedbackFooter(kind: string, context: FeedbackRuntimeContext = {}): string {
  const ctx = sanitizeRuntimeContext(context);
  const parts: string[] = [];
  if (ctx.channel) parts.push(ctx.channel === "nightly" ? "Nightly" : "Stable");
  if (ctx.platform) parts.push([OS_NAMES[ctx.platform], ctx.arch].filter(Boolean).join(" "));
  if (ctx.display) parts.push(ctx.display === "pwa" ? "installed app" : "browser tab");
  if (ctx.formFactor) parts.push(ctx.formFactor);
  const head = `${FEEDBACK_FOOTER_MARK}${ctx.version ? ` v${ctx.version}` : ""}`;
  return `${[head, ...parts].join(" · ")} (${KIND_LABEL[kind] ?? KIND_LABEL.feedback})_`;
}

/** Append the footer once: a body that already carries one (a resend, an edited draft) is left as it is. */
export function appendFeedbackFooter(kind: string, body: string, context: FeedbackRuntimeContext = {}): string {
  const trimmed = String(body).trim();
  return trimmed.includes(FEEDBACK_FOOTER_MARK) ? trimmed : `${trimmed}\n\n---\n${formatFeedbackFooter(kind, context)}`;
}

/** What the browser this page runs in looks like: an installed app or a tab, a phone or a computer. */
export function detectClientContext(win: {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: { standalone?: boolean; userAgent?: string; maxTouchPoints?: number };
  innerWidth?: number;
} | undefined = typeof window === "undefined" ? undefined : window as never): FeedbackClientContext {
  if (!win) return {};
  const media = (query: string) => {
    try { return Boolean(win.matchMedia?.(query).matches); } catch { return false; }
  };
  const standalone = media("(display-mode: standalone)") || media("(display-mode: window-controls-overlay)") || win.navigator?.standalone === true;
  const ua = win.navigator?.userAgent ?? "";
  const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || (media("(pointer: coarse)") && (win.innerWidth ?? 1024) < 820);
  return { display: standalone ? "pwa" : "browser", formFactor: mobile ? "mobile" : "desktop" };
}

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;
const MAX_ISSUE = 10_000_000;

export type IssueReference = { number: number; url: string };

/**
 * Parse "359", "#359" or "https://github.com/<repo>/issues/359" into the canonical issue URL of `repo`.
 * Another repository, a pull request, or anything else is rejected (null). The returned URL is rebuilt
 * from the number, never echoed from the input.
 */
export function parseIssueReference(input: unknown, repo: string): IssueReference | null {
  if (typeof input !== "string" || !REPO_RE.test(repo)) return null;
  const text = input.trim();
  if (!text || text.length > 300) return null;
  let raw: string | undefined;
  const short = /^#?(\d{1,8})$/.exec(text);
  if (short) {
    raw = short[1];
  } else {
    const [owner, name] = repo.split("/");
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const url = new RegExp(`^(?:https?://)?(?:www\\.)?github\\.com/${escape(owner)}/${escape(name)}/issues/(\\d{1,8})/?(?:[?#][^\\s]*)?$`, "i").exec(text);
    if (url) raw = url[1];
  }
  const number = Number(raw);
  if (!raw || !Number.isInteger(number) || number < 1 || number > MAX_ISSUE) return null;
  return { number, url: `https://github.com/${repo}/issues/${number}` };
}

/** Where to leave a follow-up on an existing issue instead of filing a duplicate. */
export function issueCommentUrl(repo: string, number: number): string | null {
  if (!REPO_RE.test(repo) || !Number.isInteger(number) || number < 1 || number > MAX_ISSUE) return null;
  return `https://github.com/${repo}/issues/${number}#new_comment_field`;
}

/** The note a user pastes on the original issue when the shipped fix doesn't fix it for them. */
export function retestSnippet(shippedVersion: string, context: FeedbackRuntimeContext = {}): string {
  // "Retested on" names the build the user runs now; the fix's own release is mentioned separately.
  const env = formatFeedbackFooter("bug", context).replace(/^_Filed from /, "").replace(/ \(Bug report\)_$/, "");
  const shipped = sanitizeRuntimeContext({ version: shippedVersion }).version;
  const fix = shipped ? ` (the fix shipped in v${shipped})` : "";
  return `Retested on ${env}: still seeing this${fix}.\n\nSteps / what I see now:\n- `;
}
