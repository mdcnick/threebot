// What the workspace says when T3 Code stops answering after setup, kept apart from the banner so it's easy
// to test. The gateway's /api/setup tells a stopped T3 Code from a missing one and from one that no longer
// accepts Threebot's token; each gets the one fix that applies, which the same one-click setup performs.
import type { SetupStatus, T3Health } from "./api";

export type T3Problem = {
  health: Exclude<T3Health, "ready" | "needs-setup" | "remote-only">;
  title: string;
  detail: string;
  /** The one-click fix's label; null when this browser can't run it (not on the Threebot machine). */
  action: string | null;
};

/** How long the T3 connection may be down before the app asks the gateway why: a reconnect usually takes less. */
export const T3_HEALTH_GRACE_MS = 4_000;
/** How often the app asks again while a problem shows, so the banner leaves once T3 Code is back. */
export const T3_HEALTH_POLL_MS = 8_000;

const COPY: Record<T3Problem["health"], { title: string; detail: string; action: string }> = {
  "not-running": {
    title: "T3 Code isn't running",
    detail: "Your Bots and routines are paused until it's back.",
    action: "Start T3 Code",
  },
  "not-installed": {
    title: "T3 Code isn't installed on this machine",
    detail: "Threebot runs your Bots on T3 Code. Reinstall it to bring them back.",
    action: "Install & connect T3 Code",
  },
  "token-rejected": {
    title: "T3 Code no longer recognizes Threebot",
    detail: "It was probably reinstalled or reset. Reconnect to give Threebot a new sign-in.",
    action: "Reconnect",
  },
};

/** The problem to show for a setup status, or null when there's nothing to fix here. */
export function t3Problem(status: Pick<SetupStatus, "t3Health" | "localAllowed"> | null | undefined): T3Problem | null {
  const health = status?.t3Health;
  if (!health || health === "ready" || health === "needs-setup" || health === "remote-only") return null;
  const copy = COPY[health];
  return { health, title: copy.title, detail: copy.detail, action: status.localAllowed ? copy.action : null };
}

/**
 * Whether to ask the gateway about T3 Code now: only after setup, while the T3 connection is down and the
 * browser itself is online (a phone in a tunnel is the existing offline state, not a T3 problem).
 */
export function shouldCheckT3Health({ needsT3Setup, connection, browserOnline }: {
  needsT3Setup: boolean; connection: "connecting" | "open" | "closed"; browserOnline: boolean;
}): boolean {
  return !needsT3Setup && connection !== "open" && browserOnline;
}
