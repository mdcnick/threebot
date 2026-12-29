import type { CloudTranscription, CloudTranscriptionPatch } from "./cloudSpeech";
import type { AdoptableProject, Bot, GithubFeedbackMode, Machine, ModelSelection, PeerDiagnostic, Settings, ThreadMeta, ThreadPreview } from "./types";
import type { FeedbackClientContext, FeedbackRuntimeContext } from "../../../shared/feedback-context.mts";
import { isPeerDiagnostic } from "../../../shared/peer-diagnostics.mts";

type Session = { authenticated: boolean; passwordRequired: boolean; accessLogin: boolean };
type ClusterPrimaryAddress = { primaryUrl?: string | null; primaryUrlAccess?: "private" | "public" | "unverified" | null };

async function session(): Promise<Session> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch("/api/session", { signal: controller.signal, redirect: "manual", cache: "no-store" });
    // Cloudflare Access answers an ended session with a redirect to its login host.
    if (response.type === "opaqueredirect") return { authenticated: false, passwordRequired: false, accessLogin: true };
    if (!response.ok || response.redirected || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new Error("Couldn't verify your session.");
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || !("authenticated" in value) || typeof value.authenticated !== "boolean"
      || !("passwordRequired" in value) || typeof value.passwordRequired !== "boolean"
      || !("accessLogin" in value) || typeof value.accessLogin !== "boolean") throw new Error("Couldn't verify your session.");
    return { authenticated: value.authenticated, passwordRequired: value.passwordRequired, accessLogin: value.accessLogin };
  } finally {
    clearTimeout(timer);
  }
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: init.body ? { "content-type": "application/json", ...(init.headers ?? {}) } : init.headers,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error ?? `HTTP ${res.status}`), {
    status: res.status,
    ...(typeof body.code === "string" ? { code: body.code } : {}),
    ...(typeof body.targetEnvironmentId === "string" ? { targetEnvironmentId: body.targetEnvironmentId } : {}),
    ...(typeof body.targetLabel === "string" ? { targetLabel: body.targetLabel } : {}),
    ...(typeof body.requestedModel === "string" ? { requestedModel: body.requestedModel } : {}),
    ...(isPeerDiagnostic(body.diagnostic) ? { diagnostic: body.diagnostic } : {}),
  });
  return body as T;
}

export type FailoverModelErrorCode = "MODEL_SELECTION_REQUIRED" | "MODEL_UNAVAILABLE_ON_TARGET" | "NO_READY_MODEL_ON_TARGET" | "TARGET_READ_FAILED";

export type FailoverModelError = Error & {
  status?: number;
  code: FailoverModelErrorCode;
  targetEnvironmentId?: string;
  targetLabel?: string;
  requestedModel?: string;
};

/** True when failover returned a structured model error from the target machine. */
export function isFailoverModelError(error: unknown): error is FailoverModelError {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === "MODEL_SELECTION_REQUIRED" || code === "MODEL_UNAVAILABLE_ON_TARGET" || code === "NO_READY_MODEL_ON_TARGET" || code === "TARGET_READ_FAILED";
}


/** How this Threebot instance was installed. */
export type InstallKind = "runtime" | "windows-installer" | "source";
/** What the last automatic update did, until the app has shown it once. */
export type UpdateNotice = { kind: "updated" | "rolledBack" | "failed" | "waited"; version: string; from: string; url: string; at: string };
/** A release as the gateway passes it on; `notes` is the raw GitHub body, parsed by lib/releaseNotes. */
export type ReleaseInfo = { version: string; url: string; notes: string; publishedAt: string | null; windowsInstallerUrl?: string };
export type SystemInfo = { version: string; platform?: string; installed: boolean; service: boolean; installKind?: InstallKind; canUpdate?: boolean; canAutoUpdate?: boolean; latest: ReleaseInfo | null; current?: ReleaseInfo | null; updateAvailable: boolean; error: string | null; checkedAt: string | null;
  auto: boolean; waiting: { version: string; since: number } | null; notice: UpdateNotice | null;
  /** The gateway's configured release channel ("stable" or "nightly"; legacy "preview" means nightly). Absent on older gateways. */
  updateChannel?: string;
  /** Same value as `updateChannel`, kept for older clients. */
  channel?: string };
/** The shared failover URL: a Tailscale Service (`svc:threebot`) this machine can host next to its own link. */
export type TailscaleServiceState = { enabled: boolean; name: string; url: string | null; serving: boolean; approved: boolean; tagged: boolean; supported: boolean };
export type TailscaleState = { installed: boolean; running?: boolean; needsLogin?: boolean; state?: string; authUrl: string | null; dnsName?: string | null; https?: boolean; login?: string | null; enabled: boolean; fromEnv: boolean; users: string[]; url?: string; serving?: boolean; error?: string;
  /** Absent on a gateway from before the shared URL. */
  service?: TailscaleServiceState };
export type AccessState = {
  password: { set: boolean; fromEnv: boolean };
  tailscale: TailscaleState;
  tunnel: { enabled: boolean; url: string | null; error: string | null; available: boolean };
  cloudflareAccess: { emails: string[]; url: string | null } | null;
  landingOnly: boolean;
  localOnly?: boolean;
};

/** Settings → Usage stats. `choice` is null until the user has answered the one-time question. */
export type TelemetryStatus = { enabled: boolean; choice: boolean | null; asked: boolean; blockedBy: "DO_NOT_TRACK" | "THREEBOT_TELEMETRY" | null;
  installId: string; lastSentAt: string | null; lastAttemptAt: string | null; lastError: string | null; endpoint: boolean };

/** One message of a thread on another machine, as T3's t3_thread_read returns it. */
export type RemoteItem = { position: number; itemId: string; type: string; createdBy?: string; text?: string | null; textTruncated?: boolean; updatedAt?: string; status?: string };
export type RemoteRead = {
  thread: { threadId: string; title: string; status: string; itemCount: number; activeRunId: string | null; pendingRequestCount?: number; pendingQuestionRequestIds?: string[]; pendingRuntimeRequest?: { id?: string; kind?: string } | null; updatedAt: string } | null;
  items: RemoteItem[]; nextPosition: number | null; hasMore: boolean;
};

export type AuditEntry = {
  id: number;
  at: string;
  botSlug: string | null;
  action: string;
  target: string | null;
  status: "ok" | "error" | "denied";
  runId: string | null;
  threadId: string | null;
  details: Record<string, unknown> | null;
};

export type FeedbackKind = "bug" | "feature" | "feedback";
export type GhAuthStatus = { installed: boolean; authenticated: boolean; login: string | null };
export type FeedbackProposal = {
  id: string;
  threadId: string;
  botSlug: string | null;
  botName: string | null;
  kind: FeedbackKind;
  title: string;
  body: string;
  repo: string;
  status: "pending" | "sent" | "dismissed";
  issueUrl: string | null;
  issueNumber: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  prefilledUrl: string;
  shippedInVersion?: string | null;
  shippedAck?: FeedbackShippedAck | null;
  /** Open issues that looked like the same report when it was proposed. */
  duplicates?: FeedbackDuplicate[] | null;
};
export type FeedbackShippedAck = "fixed" | "still_broken" | "dismissed";
export type FeedbackDuplicate = { number: number; title: string; url: string };
/** Safe runtime context for the issue footer (version, channel, OS); see shared/feedback-context.mts. */
export type FeedbackEnvironment = FeedbackRuntimeContext;
/** A filed report whose fix is in the version this copy runs. */
export type ShippedReport = {
  id: string;
  threadId: string;
  botSlug: string | null;
  botName: string | null;
  kind: FeedbackKind;
  title: string;
  repo: string;
  issueNumber: number;
  issueUrl: string;
  shippedInVersion: string;
  shippedNotifiedAt: string | null;
};
export type ShippedSummary = {
  version: string | null;
  environment: FeedbackEnvironment;
  shipped: ShippedReport[];
  pendingUpdate: { version: string; matchingIssues: Array<{ id: string; issueNumber: number; title: string; issueUrl: string }> } | null;
};
export type FeedbackResponse = {
  mode: GithubFeedbackMode;
  repo: string;
  gh: GhAuthStatus;
  environment?: FeedbackEnvironment;
  proposals: FeedbackProposal[];
  shipped?: ShippedReport[];
};

export type ProfileColor = "slate" | "blue" | "green" | "purple" | "rose" | "amber";
export type ProfileAvatar = "initials" | "person" | "work" | "book" | "code" | "star";
export type UserProfile = {
  id: string;
  name: string;
  url: string;
  port?: number;
  color?: ProfileColor;
  avatar?: ProfileAvatar;
  archived?: boolean;
  t3Url?: string;
  t3SecretsDir?: string;
  managedT3?: boolean;
  managedT3Port?: number;
};
export type ProfileDirectory = { current: string; entries: UserProfile[]; managedT3Available?: boolean };
export type ProfileConnection = {
  url: string; label?: string | null; version?: string | null;
  status: "connected" | "offline" | "different-environment" | "token-required" | "unchecked" | "archived";
  gateway?: "available" | "unavailable" | "archived";
  gatewayError?: string | null;
  retryInMs?: number | null;
  managedT3?: { running: boolean; lastError: string | null };
  /** Enabled providers whose status is not "ready" on this T3 (a sign-in is usually missing). */
  unreadyProviders?: Array<{ id: string; name: string; status: string; message?: string | null }>;
};
export type BotMapEdge = { from: string; to: string; count: number };

export type OpenTaskStatus = "active" | "paused" | "done" | "cancelled";
export type OpenTask = {
  id: string;
  title: string;
  status: OpenTaskStatus;
  lastVerified?: string;
  nextStep?: string;
  createdAt: string;
  updatedAt: string;
};
export type OpenTaskPatch = {
  status?: OpenTaskStatus;
  title?: string;
  lastVerified?: string;
  nextStep?: string;
  reopen?: boolean;
  expectedUpdatedAt?: string;
};

export type EditProfilePatch = {
  name?: string;
  color?: ProfileColor;
  avatar?: ProfileAvatar;
  archived?: boolean;
  t3Token?: string;
  port?: number;
  t3Url?: string;
  t3SecretsDir?: string;
};

export type AddProfileInput =
  | { name: string; color: ProfileColor; avatar: ProfileAvatar; managedT3: true }
  | { name: string; color: ProfileColor; avatar: ProfileAvatar; managedT3?: false; t3Url: string; token: string; t3SecretsDir?: string };

export type SetupTaskState = {
  state: "idle" | "running" | "done" | "error";
  step: "checking" | "installing" | "starting" | "token" | "ready" | null;
  message: string | null;
  error: string | null;
  /** Setup saved the token, but T3 Code isn't running yet. */
  warning?: string | null;
};
/** `ready`, or the one thing keeping Threebot from T3 Code on this machine. */
export type T3Health = "ready" | "needs-setup" | "not-installed" | "not-running" | "token-rejected" | "remote-only";
export type SetupStatus = {
  needsT3: boolean;
  remoteOnly: boolean;
  localAllowed: boolean;
  t3Url: string;
  t3Installed: boolean;
  t3Reachable: boolean;
  t3Version: string | null;
  /** Where the local T3 Code connection stands (older gateways leave it out). */
  t3Health?: T3Health;
  platform: string;
  /** The Threebot machine has no graphical desktop (headless Linux, a VPS, a container). */
  headless?: boolean;
  task: SetupTaskState;
};

export const api = {
  profiles: (signal?: AbortSignal) => req<ProfileDirectory | null>("/api/profiles", { signal, cache: "no-store" }),
  profileConnections: (signal?: AbortSignal) =>
    req<{ connections: Record<string, ProfileConnection> }>("/api/profile-connections", { signal, cache: "no-store" }),
  addProfile: (input: AddProfileInput) =>
    req<ProfileDirectory & { created: string }>("/api/profiles", { method: "POST", body: JSON.stringify(input) }),
  editProfile: (id: string, patch: EditProfilePatch) =>
    req<ProfileDirectory>(`/api/profiles/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteProfile: (id: string) =>
    req<ProfileDirectory>(`/api/profiles/${encodeURIComponent(id)}`, { method: "DELETE" }),
  restartProfile: (id: string) =>
    req<ProfileDirectory>(`/api/profiles/${encodeURIComponent(id)}/restart`, { method: "POST", body: "{}" }),
  botMap: (signal?: AbortSignal) => req<{ edges: BotMapEdge[]; unread: string[] }>("/api/bot-map", { signal }),
  machines: (fresh = false) => req<{ machines: Machine[]; linksSupported: boolean }>(`/api/machines${fresh ? "?fresh=1" : ""}`),
  pairMachine: (environmentId: string, code: string, url?: string) => req<{ environmentId: string; baseUrl: string }>(`/api/machines/${encodeURIComponent(environmentId)}/pair`, { method: "POST", body: JSON.stringify({ code, ...(url ? { url } : {}) }) }),
  unpairMachine: (environmentId: string) => req<unknown>(`/api/machines/${encodeURIComponent(environmentId)}/pair`, { method: "DELETE" }),
  remoteThread: (environmentId: string, threadId: string, after: number | null) => req<{ machine: Machine; read: RemoteRead }>(`/api/machines/${encodeURIComponent(environmentId)}/threads/${encodeURIComponent(threadId)}${after === null ? "" : `?after=${after}`}`),
  sendRemote: (environmentId: string, threadId: string, text: string) => req<{ delivery?: string }>(`/api/machines/${encodeURIComponent(environmentId)}/threads/${encodeURIComponent(threadId)}/messages`, { method: "POST", body: JSON.stringify({ text }) }),
  telemetry: () => req<TelemetryStatus>("/api/telemetry"),
  setTelemetry: (enabled: boolean) => req<TelemetryStatus>("/api/telemetry", { method: "PUT", body: JSON.stringify({ enabled }) }),
  telemetryPreview: () => req<Record<string, unknown>>("/api/telemetry/preview"),
  resetTelemetryId: () => req<TelemetryStatus>("/api/telemetry/reset-id", { method: "POST", body: "{}" }),
  session,
  system: (check = false) => req<SystemInfo>(`/api/system${check ? "?check=1" : ""}`),
  setAutoUpdate: (auto: boolean) => req<Pick<SystemInfo, "auto" | "waiting" | "notice">>("/api/system/auto-update", { method: "PUT", body: JSON.stringify({ auto }) }),
  dismissUpdateNotice: (at: string) => req<unknown>(`/api/system/update-notice?at=${encodeURIComponent(at)}`, { method: "DELETE" }),
  startUpdate: () => req<{ started: boolean; version: string; method?: "runtime" | "windows-installer"; message?: string }>("/api/system/update", { method: "POST", body: "{}" }),
  health: () => req<{ ok: boolean; version: string }>("/api/health"),
  access: () => req<AccessState>("/api/access"),
  setPassword: (password: string | null) => req<AccessState>("/api/access/password", { method: "PUT", body: JSON.stringify({ password }) }),
  tailscale: (on: boolean) => req<AccessState>("/api/access/tailscale", { method: "POST", body: JSON.stringify({ on }) }),
  tailscaleService: (on: boolean) => req<AccessState>("/api/access/tailscale/service", on ? { method: "POST", body: "{}" } : { method: "DELETE" }),
  tunnel: (on: boolean) => req<AccessState>("/api/access/tunnel", { method: "POST", body: JSON.stringify({ on }) }),
  login: (password: string) => req("/api/login", { method: "POST", body: JSON.stringify({ password }) }),
  logout: () => req("/api/logout"),
  config: (signal?: AbortSignal) => req<{ botsRoot: string; accessLogout?: boolean; executorUrl?: string | null; executorConfigured?: boolean; needsT3Setup?: boolean }>("/api/config", { signal }),
  setupStatus: (signal?: AbortSignal) => req<SetupStatus>("/api/setup", { signal, cache: "no-store" }),
  setupT3: () => req<SetupStatus>("/api/setup/t3", { method: "POST", body: "{}" }),
  feedback: (threadId?: string, fresh = false, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (threadId) params.set("thread", threadId);
    if (fresh) params.set("fresh", "1");
    const qs = params.toString();
    return req<FeedbackResponse>(`/api/feedback${qs ? `?${qs}` : ""}`, { signal, cache: "no-store" });
  },
  feedbackShipped: (threadId?: string, signal?: AbortSignal) =>
    req<ShippedSummary>(`/api/feedback/shipped${threadId ? `?thread=${encodeURIComponent(threadId)}` : ""}`, { signal, cache: "no-store" }),
  linkFeedback: (id: string, issue: string) =>
    req<{ proposal: FeedbackProposal; mode: GithubFeedbackMode }>(`/api/feedback/${encodeURIComponent(id)}/link`, { method: "POST", body: JSON.stringify({ issue }) }),
  ackFeedback: (id: string, ack: FeedbackShippedAck) =>
    req<{ id: string; shippedAck: FeedbackShippedAck }>(`/api/feedback/${encodeURIComponent(id)}/ack`, { method: "POST", body: JSON.stringify({ ack }) }),
  sendFeedback: (id: string, input: { title?: string; body?: string; enableBackground?: boolean; client?: FeedbackClientContext } = {}) =>
    req<{ proposal: FeedbackProposal; mode: GithubFeedbackMode; gh: GhAuthStatus }>(`/api/feedback/${encodeURIComponent(id)}/send`, { method: "POST", body: JSON.stringify(input) }),
  dismissFeedback: (id: string, input: { disableForever?: boolean } = {}) =>
    req<{ proposal: FeedbackProposal; mode: GithubFeedbackMode }>(`/api/feedback/${encodeURIComponent(id)}/dismiss`, { method: "POST", body: JSON.stringify(input) }),
  settings: (signal?: AbortSignal) => req<Settings>("/api/settings", { signal }),
  saveSettings: (patch: Partial<Settings>) => req<Settings>("/api/settings", { method: "PUT", body: JSON.stringify(patch) }),
  cloudTranscription: () => req<CloudTranscription>("/api/voice/cloud", { cache: "no-store" }),
  saveCloudTranscription: (patch: CloudTranscriptionPatch) => req<CloudTranscription>("/api/voice/cloud", { method: "PUT", body: JSON.stringify(patch) }),
  bots: (signal?: AbortSignal) => req<{ bots: Bot[] }>("/api/bots", { signal }).then((r) => r.bots),
  botIdentities: (signal?: AbortSignal) => req<{ bots: Bot[] }>("/api/bot-identities", { signal }).then((r) => r.bots),
  openTasks: (slug: string, signal?: AbortSignal) =>
    req<{ tasks: OpenTask[]; available?: boolean; reason?: string }>(`/api/bots/${encodeURIComponent(slug)}/open-tasks`, { signal, cache: "no-store" }),
  updateOpenTask: (slug: string, id: string, patch: OpenTaskPatch) =>
    req<{ task: OpenTask; tasks: OpenTask[] }>(`/api/bots/${encodeURIComponent(slug)}/open-tasks/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  createBot: (input: Partial<Bot> & { label?: string; instructions?: string }) => req<Bot>("/api/bots", { method: "POST", body: JSON.stringify(input) }),
  saveBot: (slug: string, patch: Partial<Bot>) => req<Bot>(`/api/bots/${slug}`, { method: "PUT", body: JSON.stringify(patch) }),
  setMainBot: (slug: string) => req<{ bots: Bot[] }>("/api/main-bot", { method: "PUT", body: JSON.stringify({ slug }) }),
  deleteBot: (slug: string) => req<{ ok: true; bots: Bot[] }>(`/api/bots/${slug}`, { method: "DELETE" }),
  adoptableProjects: () => req<{ projects: AdoptableProject[] }>("/api/adoptable-projects").then((r) => r.projects),
  adoptProject: (input: Partial<Bot> & { projectId: string; threadId: string | null }) => req<Bot>("/api/bots/adopt", { method: "POST", body: JSON.stringify(input) }),
  releaseBot: (slug: string) => req<{ bots: Bot[]; archive: string | null }>(`/api/bots/${slug}/release`, { method: "POST", body: "{}" }),
  threadPreviews: (stamps: Record<string, string>) => req<{ previews: Record<string, ThreadPreview> }>("/api/thread-previews", { method: "POST", body: JSON.stringify({ stamps }) }).then((r) => r.previews),
  threadMeta: (threadId: string) => req<ThreadMeta>(`/api/thread-meta?thread=${encodeURIComponent(threadId)}`),
  toggleReaction: (threadId: string, itemId: string, emoji: string) => req<ThreadMeta>("/api/thread-meta/reactions", { method: "POST", body: JSON.stringify({ threadId, itemId, emoji }) }),
  addVoiceCall: (threadId: string, seconds: number) => req<ThreadMeta>("/api/thread-meta/voice-calls", { method: "POST", body: JSON.stringify({ threadId, seconds }) }),
  audit: (bot?: string, limit = 50, beforeId?: number) => {
    const params = new URLSearchParams();
    if (bot) params.set("bot", bot);
    params.set("limit", String(limit));
    if (typeof beforeId === "number") params.set("beforeId", String(beforeId));
    return req<{ entries: AuditEntry[] }>(`/api/audit?${params.toString()}`).then((r) => r.entries);
  },
  revokeMcpToken: (slug: string) => req<{ ok: boolean; revoked: number }>(`/api/bots/${encodeURIComponent(slug)}/mcp-token/revoke`, { method: "POST", body: "{}" }),
  autoPairMachine: (environmentId: string) => req<{ environmentId: string; baseUrl: string }>(`/api/machines/${encodeURIComponent(environmentId)}/auto-pair`, { method: "POST", body: "{}" }),
  autoPairAllMachines: () => req<{ paired: Array<{ environmentId: string; baseUrl: string }> }>("/api/machines/auto-pair", { method: "POST", body: "{}" }),
  handoffOptions: (threadId: string, environmentId?: string) => {
    const params = new URLSearchParams({ threadId });
    if (environmentId) params.set("environmentId", environmentId);
    return req<{ supported: boolean; options: Array<{ environmentId: string; label: string; reachable?: boolean; projects?: Array<{ id: string; title: string; workspaceRoot?: string; matching?: boolean }> }> }>(`/api/handoff/options?${params.toString()}`, { cache: "no-store" });
  },
  handoffStart: (input: { sourceEnvironmentId?: string; threadId: string; targetEnvironmentId: string; projectId?: string; turnItemId?: string; botSlug?: string }) =>
    req<{ handoff: { state: string; targetEnvironmentId?: string; targetProjectId?: string; targetThreadId?: string; error?: string | null }; bot?: Bot }>("/api/handoff/start", { method: "POST", body: JSON.stringify(input) }),
  handoffCancel: (input: { environmentId?: string; threadId: string; turnItemId?: string }) =>
    req("/api/handoff/cancel", { method: "POST", body: JSON.stringify(input) }),
  handoffAdopt: (input: { environmentId?: string; threadId: string }) =>
    req("/api/handoff/adopt", { method: "POST", body: JSON.stringify(input) }),
  failoverBot: (slug: string, input: { targetEnvironmentId?: string; userMessage?: string; modelSelection?: ModelSelection } = {}) =>
    req<{ bot: Bot; threadId: string; projectId: string; target: { environmentId: string; label: string } }>(`/api/bots/${encodeURIComponent(slug)}/failover`, { method: "POST", body: JSON.stringify(input) }),
  snapshotBot: (slug: string) =>
    req<{ ok: boolean; bytes?: number; reason?: string }>(`/api/bots/${encodeURIComponent(slug)}/snapshot`, { method: "POST", body: "{}" }),
  clusterStatus: () => req<ClusterPrimaryAddress & { enabled: boolean; clusterId?: string; peers: Array<{ id: string; label: string; url: string; lastSyncedAt: string | null; lastError: string | null; lastDiagnostic?: PeerDiagnostic | null }>; activeJoinCode?: { expiresAt: string } | null }>("/api/cluster/status", { cache: "no-store" }),
  clusterCreateJoinCode: () => req<ClusterPrimaryAddress & { code: string; expiresAt: string; clusterId: string }>("/api/cluster/join-code", { method: "POST", body: "{}" }),
  clusterJoin: (peerUrl: string, code: string) => req<{ clusterId: string; peer: { id: string; label: string; url: string }; synced: { pulled: number; pushed: number; error?: string; diagnostic?: PeerDiagnostic } }>("/api/cluster/join", { method: "POST", body: JSON.stringify({ peerUrl, code }) }),
  clusterSync: () => req<{ results: Array<{ peer: string; pulled: number; pushed: number; error?: string; diagnostic?: PeerDiagnostic }> }>("/api/cluster/sync", { method: "POST", body: "{}" }),
  clusterRemovePeer: (peer: string) => req<{ peers: Array<{ id: string; label: string; url: string }> }>("/api/cluster/peers", { method: "DELETE", body: JSON.stringify({ peer }) }),
};

/** The JSON request helper `api` uses, shared with modules that own their own routes. */
export { req as apiRequest };

/** Behind Cloudflare Access, signing out means ending the Access session too. Ask before the local session goes. */
export async function signOutTarget() {
  try { return (await api.config()).accessLogout ? "/cdn-cgi/access/logout" : "/"; } catch { return "/"; }
}
