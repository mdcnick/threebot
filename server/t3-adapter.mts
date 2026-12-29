// Typed boundary over T3Client: isolates T3 Code protocol details and capability detection.
import type { T3Client } from "./t3rpc.mts";
import { isProjectEnrichmentSnapshot } from "./t3-observations.mts";
import { withTimeout } from "./timeout.mts";

/** Read a snapshot from a long-lived RPC, releasing the subscription on every exit. */
export async function firstStreamValue<T>(client: Pick<T3Client, "stream">, tag: string, input: object,
  pick: (frame: any) => T | undefined, timeoutMs = 15_000): Promise<T> {
  let handle: ReturnType<T3Client["stream"]> | undefined;
  try {
    return await withTimeout(new Promise<T>((resolve, reject) => {
      handle = client.stream(tag, input, frame => {
        try {
          const value = pick(frame);
          if (value !== undefined) resolve(value);
        } catch (error) { reject(error); }
      });
      void handle.done.then(() => reject(new Error(`T3 ended ${tag} before its snapshot`)), reject);
    }), timeoutMs, `Timed out waiting for ${tag}`);
  } finally {
    try { handle?.cancel(); } catch { /* socket already closed */ }
  }
}

export type T3Capabilities = {
  freshContext: boolean;
  peerLinks: boolean;
  linkClientPairing: boolean;
  linkPairingForLink: boolean;
  linkThreadStream: boolean;
  threadImport: boolean;
  autoSettle: boolean;
  backwardThreadRead: boolean;
};

export type T3Descriptor = {
  environmentId?: string;
  label?: string;
  version?: string;
  serverVersion?: string;
  alwaysOn?: boolean;
  platform?: { os?: string; arch?: string; machine?: string };
  capabilities?: {
    freshContext?: boolean;
    peerLinks?: boolean;
    linkClientPairing?: boolean;
    linkPairingForLink?: boolean;
    linkThreadStream?: boolean;
    threadImport?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type T3PairClientResult =
  | { type: "credential"; environmentId: string; label: string; urls: string[]; credential: string; expiresAt: string }
  | { type: "unsupported"; environmentId: string; label: string; urls: string[]; reason: "link_access" | "version" | "refused" | "unreachable" };

export type T3HandoffOption = {
  environmentId: string;
  label: string;
  reachable?: boolean;
  projects?: Array<{ id: string; title: string; workspaceRoot?: string; matching?: boolean }>;
  [key: string]: unknown;
};

export type T3HandoffState = {
  state: string;
  targetEnvironmentId?: string;
  targetProjectId?: string;
  targetThreadId?: string;
  error?: string | null;
  [key: string]: unknown;
};

export type T3ThreadSummary = {
  id: string;
  projectId?: string | null;
  title?: string | null;
  modelSelection?: unknown;
  archivedAt?: string | null;
  autoSettleDisabledAt?: string | null;
  updatedAt?: string | null;
  [key: string]: unknown;
};

export type T3ThreadProjection = {
  thread?: T3ThreadSummary | null;
  messages?: Array<{ id: string; scheduledTaskId?: string | null; [key: string]: unknown }> | null;
  runs?: Array<{ id: string; threadId: string; userMessageId: string; requestedAt: string; startedAt?: string | null; status: unknown }> | null;
  attempts?: Array<{ id?: string; runId?: string }> | null;
  providerTurns?: unknown[] | null;
  turnItems?: unknown[] | null;
  [key: string]: unknown;
};

export type T3ShellSnapshot = {
  threads?: T3ThreadSummary[];
  projects?: Array<{ id: string; title?: string; workspaceRoot?: string; archivedAt?: string | null; defaultModelSelection?: unknown; [key: string]: unknown }>;
};

export type T3StreamHandle = {
  done: Promise<unknown>;
  cancel: () => void;
};

export function createT3Adapter({
  connect,
  descriptor,
}: {
  connect: () => Promise<T3Client>;
  descriptor: () => Promise<T3Descriptor | null>;
}) {
  let cachedCaps: { at: number; value: T3Capabilities } | null = null;

  async function capabilities(maxAgeMs = 30_000): Promise<T3Capabilities> {
    if (cachedCaps && Date.now() - cachedCaps.at < maxAgeMs) return cachedCaps.value;
    const desc = await descriptor().catch(() => null);
    const caps = desc?.capabilities ?? {};
    const value: T3Capabilities = {
      freshContext: caps.freshContext === true,
      peerLinks: caps.peerLinks === true,
      linkClientPairing: caps.linkClientPairing === true,
      linkPairingForLink: caps.linkPairingForLink === true,
      linkThreadStream: caps.linkThreadStream === true,
      threadImport: caps.threadImport === true,
      autoSettle: true,
      backwardThreadRead: true,
    };
    cachedCaps = { at: Date.now(), value };
    return value;
  }

  async function call<T = unknown>(tag: string, payload: object = {}, timeoutMs = 15_000): Promise<T> {
    const client = await withTimeout(connect(), 10_000, "T3 timed out");
    return await withTimeout(client.call(tag, payload, timeoutMs) as Promise<T>, timeoutMs, "T3 timed out");
  }

  async function dispatch(command: object, timeoutMs = 15_000): Promise<unknown> {
    const client = await withTimeout(connect(), 10_000, "T3 timed out");
    return await withTimeout(client.dispatch(command, timeoutMs), timeoutMs, "T3 timed out");
  }

  async function getThreadProjection(threadId: string): Promise<T3ThreadProjection | null> {
    return call<T3ThreadProjection | null>("orchestration.getThreadProjection", { threadId });
  }

  async function getShellSnapshot(archived = false, timeoutMs = 15_000): Promise<T3ShellSnapshot> {
    if (archived) return (await call<T3ShellSnapshot>("orchestration.getArchivedShellSnapshot", {}, timeoutMs)) ?? {};
    // The active shell is a stream on both stable and nightly T3. The archived shell is a separate RPC.
    const client = await withTimeout(connect(), Math.min(10_000, timeoutMs), "T3 timed out");
    return firstStreamValue(client, "orchestration.subscribeShell", { omitIdleSubagents: true },
      frame => frame.kind === "snapshot" && !isProjectEnrichmentSnapshot(frame) && Array.isArray(frame.snapshot?.threads) && Array.isArray(frame.snapshot.projects)
        ? frame.snapshot : undefined, timeoutMs);
  }

  async function getUsageSummary(params: { sinceDay: string; untilDay: string; timeZone: string; provisional?: boolean }): Promise<{ buckets?: unknown } | null> {
    return call<{ buckets?: unknown } | null>("server.getUsageSummary", params);
  }

  async function listPeerLinks<T = unknown>(): Promise<T[] | null> {
    const caps = await capabilities();
    if (!caps.peerLinks) return null;
    const result = await call<{ links?: T[] }>("peerLinks.list", {}, 45_000);
    return Array.isArray(result?.links) ? result.links : null;
  }

  /** Ask this T3 to mint a short-lived one-time pairing credential for a full-access peer link. */
  async function pairClient(environmentId: string): Promise<T3PairClientResult> {
    return call<T3PairClientResult>("peerLinks.pairClient", { environmentId }, 20_000);
  }

  /** Ask this T3 for a pairing code from a linked peer so another machine can link to it. */
  async function pairLink(environmentId: string, access: string): Promise<T3PairClientResult> {
    return call<T3PairClientResult>("peerLinks.pairLink", { environmentId, access }, 20_000);
  }

  async function subscribeLinkedThread(
    input: { environmentId: string; threadId: string; acceptCompactTurnItems?: boolean; acceptDedupedBodies?: boolean },
    onItem: (item: unknown) => void,
  ): Promise<T3StreamHandle> {
    return stream("peerLinks.subscribeThread", input, onItem);
  }

  async function threadHandoffOptions(threadId: string): Promise<{ options: T3HandoffOption[] }> {
    return call<{ options: T3HandoffOption[] }>("threadHandoff.options", { threadId }, 20_000);
  }

  async function threadHandoffStart(input: { threadId: string; environmentId: string; projectId?: string; turnItemId?: string }): Promise<T3HandoffState> {
    return call<T3HandoffState>("threadHandoff.start", input, 60_000);
  }

  async function threadHandoffCancel(input: { threadId: string; turnItemId?: string }): Promise<unknown> {
    return call("threadHandoff.cancel", input, 15_000);
  }

  async function threadHandoffAdopt(threadId: string): Promise<unknown> {
    return call("threadHandoff.adopt", { threadId }, 15_000);
  }

  async function mcpGatewayServers(): Promise<unknown> {
    return call("mcpGateway.servers", {}, 15_000);
  }

  async function mcpGatewaySignInStart(name: string): Promise<unknown> {
    return call("mcpGateway.signIn.start", { name }, 15_000);
  }

  async function mcpGatewaySignInComplete(name: string, callbackUrl: string): Promise<unknown> {
    return call("mcpGateway.signIn.complete", { name, callbackUrl }, 15_000);
  }

  async function mcpGatewaySignOut(name: string): Promise<unknown> {
    return call("mcpGateway.signOut", { name }, 15_000);
  }

  async function stream(tag: string, payload: object, onItem: (item: unknown) => void): Promise<T3StreamHandle> {
    const client = await connect();
    return client.stream(tag, payload, onItem);
  }

  return {
    capabilities,
    call,
    dispatch,
    getThreadProjection,
    getShellSnapshot,
    getUsageSummary,
    listPeerLinks,
    pairClient,
    pairLink,
    subscribeLinkedThread,
    threadHandoffOptions,
    threadHandoffStart,
    threadHandoffCancel,
    threadHandoffAdopt,
    mcpGatewayServers,
    mcpGatewaySignInStart,
    mcpGatewaySignInComplete,
    mcpGatewaySignOut,
    stream,
  };
}

export type T3Adapter = ReturnType<typeof createT3Adapter>;
