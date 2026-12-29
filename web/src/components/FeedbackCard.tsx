// The core-shell part of a chat's GitHub issue feedback: load this thread's suggestions and shipped
// reports and follow their changes. The cards themselves (FeedbackThread.tsx) load only when there is one.
import { useCallback, useEffect, useState } from "react";
import type { FeedbackRuntimeContext } from "../../../shared/feedback-context.mts";
import { api, type FeedbackProposal, type GhAuthStatus, type ShippedReport } from "../lib/api";
import { threadTarget } from "../lib/t3";
import type { Bot, GithubFeedbackMode } from "../lib/types";
import { useApp } from "../store";
import { subscribeFeedbackEvents } from "../store/events";
import { optionalView } from "./optionalView";

const FeedbackThreadView = optionalView(() => import("./FeedbackThread").then((m) => m.FeedbackThreadView));

function updateStoreFeedbackMode(mode: GithubFeedbackMode) {
  const current = useApp.getState().settings;
  if (current && current.githubFeedback !== mode) {
    useApp.setState({ settings: { ...current, githubFeedback: mode } });
  }
}

export function ThreadFeedbackCards({ threadId, readOnly = false, bot }: {
  threadId: string;
  readOnly?: boolean;
  /** The Bot whose chat this is: "Ask <Bot> to check" drafts into its composer. */
  bot?: Pick<Bot, "slug" | "mainThreadId" | "name">;
}) {
  const mode = useApp((s) => (s.settings ? (s.settings.githubFeedback ?? "ask") : "off"));
  const enabled = mode !== "off";
  const offline = useApp((s) => s.offline);
  const rawThreadId = threadTarget(threadId).threadId;
  const [proposals, setProposals] = useState<FeedbackProposal[]>([]);
  const [shipped, setShipped] = useState<ShippedReport[]>([]);
  const [environment, setEnvironment] = useState<FeedbackRuntimeContext>({});
  const [gh, setGh] = useState<GhAuthStatus>({ installed: false, authenticated: false, login: null });

  const load = useCallback(async (fresh = false) => {
    if (!enabled) {
      setProposals([]);
      setShipped([]);
      return;
    }
    try {
      const data = await api.feedback(rawThreadId, fresh);
      if (!data || !Array.isArray(data.proposals)) return;
      setProposals(data.proposals);
      setShipped(Array.isArray(data.shipped) ? data.shipped : []);
      if (data.environment && typeof data.environment === "object") setEnvironment(data.environment);
      if (data.gh && typeof data.gh.authenticated === "boolean") setGh(data.gh);
      if (data.mode === "ask" || data.mode === "background" || data.mode === "off") updateStoreFeedbackMode(data.mode);
    } catch {
      /* keep last state on transient network failure */
    }
  }, [enabled, rawThreadId]);

  useEffect(() => {
    if (!enabled) {
      setProposals([]);
      setShipped([]);
      return;
    }
    if (offline) return;
    void load(false);
    return subscribeFeedbackEvents((event) => {
      if (event.mode === "off") {
        setProposals([]);
        setShipped([]);
        return;
      }
      if (!event.threadId || event.threadId === rawThreadId) void load(false);
    });
  }, [enabled, load, offline, rawThreadId]);

  if (!enabled || (proposals.length === 0 && shipped.length === 0)) return null;
  return (
    <FeedbackThreadView
      threadId={threadId}
      readOnly={readOnly}
      bot={bot}
      state={{ proposals, shipped, environment, gh, setProposals, setShipped, setGh, setMode: updateStoreFeedbackMode, load }}
    />
  );
}
