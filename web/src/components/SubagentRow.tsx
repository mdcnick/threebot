import { memo } from "react";
import { ChevronRight } from "lucide-react";
import clsx from "clsx";
import { MachineBadge } from "./MachineBadge";
import { threadKey } from "../lib/t3";
import { ActivityAvatar } from "./ActivityAvatar";
import { botReferenceKey, selectThread, topicsOf, useApp } from "../store";
import { effectiveSubagentRecord, effectiveSubagentStatus, sameTaskBot, subagentDisplayStatus, subagentStatusKey, subagentTarget, threadIdentity, threadLink, variantShape, type ThreadTarget } from "../lib/threadFamily";
import type { Bot, TurnItem } from "../lib/types";
import { useWorkCommand } from "../lib/runtimeApi";
import { WorkFeedback } from "./QueuedWork";
import { shellWithCard } from "../lib/t3Cards";
import { useT } from "../i18n";

// A subagent's row in the chat and in the thread family list. Its own module: the chat shows it, while the
// family list (ThreadFamily) only loads with the Bot's details.

// Claude's placeholder when a subagent's report went to the parent as a message. Not a result.
const HANDBACK_NOTE = /^This agent's report was delivered to you as a message\b/;

export const SubagentRow = memo(function SubagentRow({ bot, parentThreadId, item }: { bot: Bot; parentThreadId: string; item: TurnItem }) {
  const update = useApp((s) => s.threadData[parentThreadId]?.subagents?.[item.subagentId]);
  const t = useT();
  const agent = effectiveSubagentRecord(item, update);
  const target = subagentTarget(agent);
  const childTitle = useApp(s => target?.kind === "local" ? s.threads[target.threadId]?.title : undefined);
  const status = useApp(s => effectiveSubagentStatus(agent, target?.kind === "local" ? shellWithCard(s, target.threadId) : undefined));
  const threads = useApp.getState().threads;
  const topicKeys = topicsOf(bot).keys;
  const archived = useApp(s => s.bots[bot.slug]?.mainThreadId !== bot.mainThreadId);
  const action = useWorkCommand(`${agent.id}:${agent.status}:${agent.updatedAt}`);
  const parent = threadIdentity(bot, parentThreadId, threads, topicKeys);
  const identity = target?.kind === "local" && threads[target.threadId]
    ? threadIdentity(bot, target.threadId, threads, topicKeys)
    : { shape: variantShape(parent.shape, target ? target.kind === "remote" ? `${target.environmentId}:${target.threadId}` : target.threadId : item.subagentId || item.id), color: parent.color };
  const subagentId = typeof item.subagentId === "string" ? item.subagentId : update?.id;
  const stopTarget = typeof agent.runId === "string" && subagentId ? { runId: agent.runId, subagentId } : null;
  const cancellable = !archived && ["pending", "running", "waiting"].includes(status) && stopTarget !== null;
  const result = typeof agent.result === "string" && agent.result && !HANDBACK_NOTE.test(agent.result) ? agent.result : undefined;
  const description = typeof agent.progress === "string" && ["pending", "running", "waiting"].includes(status) ? agent.progress : result;
  const displayTitle = agent.title || childTitle || t("threadFamily.subagent");
  // Only a thread's own identity carries the Bot's look; a variant row just gets its shape and colour.
  const look = "avatarImage" in identity ? { avatarImage: identity.avatarImage, avatarPetdex: identity.avatarPetdex, avatarAnimation: identity.avatarAnimation } : {};
  return <div><ThreadRow bot={bot} target={target} shape={identity.shape} color={identity.color} {...look} title={displayTitle} status={status} parked={agent.parked === true} description={description} />
    {cancellable && stopTarget && <div className="px-3 pb-1.5 text-[12px] text-muted"><button type="button" aria-label={t("threadFamily.stopTaskAria", { title: displayTitle })} disabled={action.disabled} onClick={() => void action.send({ type: "subagent.stop", threadId: parentThreadId, ...stopTarget })} className="-mx-2 min-h-9 rounded-md px-2 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50 max-sm:min-h-11 pointer-coarse:min-h-11">{t("threadFamily.stopTask")}</button></div>}
    {!target && result && <details className="px-3 pb-1.5 text-[12px] text-muted"><summary className="-mx-1 flex min-h-11 cursor-pointer items-center rounded-md px-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">{t("threadFamily.taskResult")}</summary><p className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{result}</p></details>}
    <div className="px-3 pb-1"><WorkFeedback action={action} /></div>
  </div>;
}, (previous, next) => previous.item === next.item && previous.parentThreadId === next.parentThreadId && sameTaskBot(previous.bot, next.bot));

export function ThreadRow({ bot, target, shape, color, avatarImage, avatarPetdex, avatarAnimation, title, status, parked = false, current = false, description }: {
  bot: Bot; target: ThreadTarget | null; shape: string; color: string; avatarImage?: string | null; avatarPetdex?: string | null; avatarAnimation?: string | null; title: string; status: string; parked?: boolean; current?: boolean; description?: string;
}) {
  const t = useT();
  const displayStatus = subagentDisplayStatus(status, parked);
  const working = ["pending", "preparing", "starting", "running", "queued"].includes(status);
  const machine = useApp((s) => target?.kind === "remote" ? s.machines?.find((candidate) => candidate.environmentId === target.environmentId) : undefined);
  // The library default label stays untranslated in its contract; localize it at render.
  const machineLabel = target?.kind === "remote" ? (target.label === "Another machine" ? t("threadFamily.anotherMachine") : target.label) : "";
  const content = <>
    <ActivityAvatar threadId={target?.kind === "local" ? target.threadId : null} status={status} shape={shape} color={color} picture={avatarImage} petdex={avatarPetdex} animation={avatarAnimation} size={24} />
    <span className="min-w-0 flex-1">
      <span className="block truncate text-[14px] leading-5" title={title}>{title}</span>
      {description && <span className="block truncate text-[12px] leading-4 text-muted" title={description}>{description}</span>}
    </span>
    {target?.kind === "remote" && <MachineBadge environmentId={target.environmentId} fallback={machineLabel} />}
    <span className={clsx("inline-flex shrink-0 items-center gap-1.5 text-[12px]", status === "completed" ? "text-success" : status === "failed" ? "text-danger" : status === "waiting" ? "text-attention" : "text-muted")}><span aria-hidden="true" className={clsx("size-1.5 shrink-0 rounded-full bg-current", working && "animate-pulse")} />{t(subagentStatusKey(displayStatus))}</span>
    {target && <ChevronRight size={14} className="shrink-0 text-muted" />}
  </>;
  const className = clsx("flex min-h-11 w-full min-w-0 items-center gap-2.5 rounded-[12px] px-2.5 py-1.5 text-left", current ? "bg-active" : target ? "hover:bg-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent" : "");
  // Threads on machines the gateway reaches (Settings → Machines) open inside the app; others hand off to T3.
  const inApp = target?.kind === "local" || (!!machine && machine.route !== "none");
  const key = target ? target.kind === "remote" ? threadKey({ environmentId: target.environmentId, threadId: target.threadId }) : target.threadId : null;
  const href = target?.kind === "local" ? `?bot=${encodeURIComponent(botReferenceKey(bot))}&thread=${encodeURIComponent(target.threadId)}`
    : target && inApp ? `?bot=${encodeURIComponent(botReferenceKey(bot))}&environment=${encodeURIComponent(target.environmentId)}&thread=${encodeURIComponent(target.threadId)}` : target ? threadLink(target) : undefined;
  return target ? <a className={className} href={href} target={inApp ? undefined : "_blank"} rel={inApp ? undefined : "noreferrer"} aria-current={current ? "page" : undefined} onClick={(e) => {
    if (inApp && key && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); selectThread(bot, key); }
  }} title={target.kind === "remote" ? t("threadFamily.openRemoteThread", { title, machine: machineLabel }) : t("threadFamily.openThread", { title })} data-thread-id={target.threadId} data-subagent-status={displayStatus} data-avatar-shape={shape} data-avatar-color={color}>{content}</a>
    : <div className={className} data-subagent-status={displayStatus} data-avatar-shape={shape} data-avatar-color={color}>{content}</div>;
}

