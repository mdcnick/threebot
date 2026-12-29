import { useEffect, useState } from "react";
import { useApp } from "../store";
import { api } from "../lib/api";
import { hasCompletedReply } from "../lib/starReminder";
import { rememberStatsAskedHere, statsAskedHere } from "../lib/statsReminder";
import { useStarValueReached } from "../lib/valueSignals";
import { quickstartDismissed, quickstartVisible } from "../lib/quickstart";
import { optionalView } from "./optionalView";
import { QuickstartCard } from "./QuickstartCard";
import { StarReminder } from "./StarReminder";

// Loaded only for installs that have never answered the one-time usage stats prompt.
const StatsReminder = optionalView(() => import("./UsageStats").then((module) => module.StatsReminder));

/**
 * The quiet cards at the foot of the Bot list, one at a time. On a new install the Day-1 quickstart checklist
 * shows while it has steps left. Once a Bot has finished its first real reply (or a routine of the user's own
 * brought real value), the one-time usage stats question takes the slot if it was never answered, pausing the
 * checklist; answering it (Share, ×, or in its Details dialog) closes it for good and the checklist comes back.
 * The GitHub star waits for the checklist to be done or dismissed and for the stats question to be settled.
 * Once the stats card was answered, the star doesn't show this session, so the two never follow each other.
 */
export function SidebarReminders({ large = false, suppressed = false }: { large?: boolean; suppressed?: boolean }) {
  const [dismissed, setDismissed] = useState(quickstartDismissed);
  const quickstart = useApp((s) => quickstartVisible({ bots: s.bots, tasks: s.tasks, tasksLoaded: s.tasksLoaded, dismissed }));
  // A routine can bring the star card's turn before any reply: settle the stats question first then too.
  const replied = useApp((s) => hasCompletedReply(s.bots, s.threads, s.previews));
  const valued = useStarValueReached();
  const used = replied || valued;
  // Kept here, not in a card, so an answer outlives a wizard or dialog that hides the cards for a while.
  const [stats, setStats] = useState<"unknown" | "due" | "answered" | "not-due">(() => statsAskedHere() ? "not-due" : "unknown");
  useEffect(() => {
    if (!used || suppressed || stats !== "unknown") return;
    // Another window may have answered it since this mounted.
    if (statsAskedHere()) { setStats("not-due"); return; }
    let live = true;
    api.telemetry().then((status) => {
      if (!live) return;
      if (status.asked) rememberStatsAskedHere();
      setStats(!status.asked && !status.blockedBy ? "due" : "not-due");
    }).catch(() => { if (live) setStats("not-due"); /* Ask another time. */ });
    return () => { live = false; };
  }, [used, suppressed, stats]);
  const statsDue = stats === "due";
  // The checklist stays mounted even while the stats card has the slot: its routine dialog must outlive both.
  return <>
    <QuickstartCard large={large} suppressed={suppressed || statsDue} dismissed={dismissed} onDismiss={() => setDismissed(true)} />
    {!suppressed && <ValueReminder
      large={large}
      stats={stats}
      used={used}
      quickstart={quickstart}
      onStatsDone={() => setStats("answered")}
      onStatsFail={() => setStats("not-due")}
    />}
  </>;
}

function ValueReminder({ large, stats, used, quickstart, onStatsDone, onStatsFail }: {
  large: boolean; stats: "unknown" | "due" | "answered" | "not-due"; used: boolean; quickstart: boolean; onStatsDone: () => void; onStatsFail: () => void;
}) {
  // If the card can't load (offline, not cached), give the slot back to the checklist; it asks another session.
  if (stats === "due") return <StatsReminder large={large} onDone={onStatsDone} onFail={onStatsFail} />;
  // The checklist has the slot; after an answer, nothing else this session.
  if (quickstart || stats === "answered") return null;
  // Still asking the gateway: show nothing rather than a star card the stats card would replace.
  if (stats === "unknown" && used) return null;
  return <StarReminder large={large} />;
}
