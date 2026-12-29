import { useEffect, useState } from "react";
import { api, type RemoteRead } from "../lib/api";
import { isUserFacingPendingRuntimeRequest } from "../lib/runtimeRequests";
import { t3, T3RpcError, threadTarget, type StreamHandle } from "../lib/t3";
import type { RuntimeRequest } from "../lib/types";
import { useApp } from "../store";

type LinkedThreadShellLike = {
  pendingQuestionRequestIds?: unknown;
  pendingRuntimeRequest?: { id?: unknown; kind?: unknown; status?: unknown; responseCapability?: { type?: unknown } | null } | null;
};

type LinkedThreadEvent =
  | { kind: "snapshot"; projection: { runtimeRequests?: RuntimeRequest[]; thread?: LinkedThreadShellLike | null } }
  | { kind: "thread.updated"; thread?: LinkedThreadShellLike | null }
  | { kind: "event"; event: { type: string; payload: RuntimeRequest | LinkedThreadShellLike } };

const ACTIVE_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const LINKED_POLL_MS = 15_000;

function extractQuestionIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const id of value) {
    if (typeof id === "string" && id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Count user-facing pending requests from a linked thread's polling snapshot. */
export function linkedThreadPendingCount(thread: RemoteRead["thread"]): number {
  if (!thread) return 0;
  const questionIds = Array.isArray(thread.pendingQuestionRequestIds)
    ? new Set(extractQuestionIds(thread.pendingQuestionRequestIds))
    : null;
  const req = thread.pendingRuntimeRequest;
  const userFacingPrimary = isUserFacingPendingRuntimeRequest(req);
  if (questionIds && questionIds.size > 0) {
    if (userFacingPrimary && typeof req?.id === "string" && req.id && !questionIds.has(req.id)) {
      return questionIds.size + 1;
    }
    return !ACTIVE_STATUSES.has(thread.status)
      ? Math.max(questionIds.size, thread.pendingRequestCount ?? 0)
      : questionIds.size;
  }
  if (thread.pendingRuntimeRequest !== undefined) {
    if (!userFacingPrimary) return 0;
    return !ACTIVE_STATUSES.has(thread.status) ? Math.max(1, thread.pendingRequestCount ?? 1) : 1;
  }
  if (questionIds) {
    // Explicit empty pendingQuestionRequestIds: while running, pendingRequestCount may reflect an automatic tool call.
    return thread.status === "waiting" || !ACTIVE_STATUSES.has(thread.status) ? (thread.pendingRequestCount ?? 0) : 0;
  }
  return thread.pendingRequestCount ?? 0;
}

function peerFailure(error: unknown) {
  if (!(error instanceof T3RpcError) || !Array.isArray(error.cause)) return;
  for (const failure of error.cause) {
    const cause: unknown = failure;
    if (typeof cause !== "object" || cause === null || !("error" in cause)) continue;
    const detail = cause.error;
    if (typeof detail === "object" && detail !== null && "_tag" in detail && detail._tag === "PeerLinkThreadReadError" &&
        "reason" in detail && typeof detail.reason === "string") return detail.reason;
  }
}

export function useLinkedWorkRequests(targetIds: string, connected: boolean, retainedIds = targetIds) {
  const [pending, setPending] = useState<Record<string, number>>({});
  const supported = useApp((s) => s.runtimeFeatures.linkThreadStream);
  // Keep watching linked conversations that already have pending requests even after their agent finishes its turn.
  const retained = new Set(retainedIds ? retainedIds.split("\n") : []);
  const watchedIds = [...new Set([
    ...(targetIds ? targetIds.split("\n") : []),
    ...Object.entries(pending).flatMap(([id, count]) => (count > 0 && retained.has(id) ? [id] : [])),
  ])].sort().join("\n");

  useEffect(() => {
    const ids = watchedIds ? watchedIds.split("\n") : [];
    const targets = new Set(ids);
    setPending((previous) => {
      const kept = Object.entries(previous).filter(([id]) => targets.has(id));
      return kept.length === Object.keys(previous).length ? previous : Object.fromEntries(kept);
    });
    if (!connected || supported === undefined) return;
    const releases = ids.map((id) => {
      const { environmentId, threadId } = threadTarget(id);
      if (!environmentId) return () => {};
      let live = true;
      let stream: StreamHandle | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let delay = 1_000;
      const update = (count: number) => {
        if (live) setPending((previous) => previous[id] === count ? previous : { ...previous, [id]: count });
      };
      // Older T3 versions can read a link without exposing its thread stream; refresh periodically while mounted.
      const pollOnce = () => {
        if (!live) return;
        void api.remoteThread(environmentId, threadId, null)
          .then(({ read }) => update(linkedThreadPendingCount(read.thread)))
          .catch(() => {})
          .finally(() => {
            if (live) timer = setTimeout(pollOnce, LINKED_POLL_MS);
          });
      };
      const subscribe = () => {
        let requests = new Set<string>();
        let questionIds = new Set<string>();
        let primaryId: string | null = null;
        const emitCount = () => {
          const all = new Set<string>([...requests, ...questionIds]);
          if (primaryId) all.add(primaryId);
          update(all.size);
        };
        const applyThreadMeta = (thread: LinkedThreadShellLike | null | undefined) => {
          if (!thread || typeof thread !== "object") return;
          if ("pendingQuestionRequestIds" in thread) {
            questionIds = new Set(extractQuestionIds(thread.pendingQuestionRequestIds));
          }
          if ("pendingRuntimeRequest" in thread) {
            const req = thread.pendingRuntimeRequest;
            primaryId = isUserFacingPendingRuntimeRequest(req) && typeof req?.id === "string" && req.id ? req.id : null;
          }
        };
        stream = t3.stream("peerLinks.subscribeThread", { environmentId, threadId }, (event: LinkedThreadEvent) => {
          if (event.kind === "snapshot") {
            delay = 1_000;
            requests = new Set((event.projection.runtimeRequests ?? []).filter(isUserFacingPendingRuntimeRequest).map((request) => request.id));
            questionIds = new Set();
            primaryId = null;
            applyThreadMeta(event.projection.thread);
            emitCount();
          } else if (event.kind === "thread.updated") {
            applyThreadMeta(event.thread);
            emitCount();
          } else if (event.kind === "event" && event.event.type === "runtime-request.updated") {
            const request = event.event.payload as RuntimeRequest;
            if (isUserFacingPendingRuntimeRequest(request)) {
              requests.add(request.id);
            } else if (typeof request?.id === "string") {
              requests.delete(request.id);
              questionIds.delete(request.id);
              if (primaryId === request.id) primaryId = null;
            }
            emitCount();
          } else if (event.kind === "event" && event.event.type === "thread.updated") {
            applyThreadMeta(event.event.payload as LinkedThreadShellLike);
            emitCount();
          }
        });
        const ended = (error?: unknown) => {
          if (!live) return;
          const reason = peerFailure(error);
          if (reason === "incompatible") return pollOnce();
          if (reason && reason !== "unreachable") return update(0);
          timer = setTimeout(subscribe, delay);
          delay = Math.min(delay * 2, 30_000);
        };
        void stream.done.then(() => ended(), ended);
      };
      if (supported) subscribe();
      else pollOnce();
      return () => { live = false; clearTimeout(timer); stream?.cancel(); };
    });
    return () => { for (const release of releases) release(); };
  }, [watchedIds, connected, supported]);
  return pending;
}
