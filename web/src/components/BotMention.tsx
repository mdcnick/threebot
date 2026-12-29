import type { ComponentPropsWithoutRef } from "react";
import { Avatar } from "./Avatar";
import { HandoffState } from "./HandoffState";
import { botMainThreadKey } from "../lib/botThreads";
import { threadTarget } from "../lib/t3";
import { ChevronRight } from "lucide-react";
import { botTextColor } from "../lib/character";
import { botReferenceKey, openExchange, select, useApp } from "../store";
import type { Bot } from "../lib/types";

/** Every mention and relationship chip shares one focus ring, visible on both light and dark themes. */
export const MENTION_FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

export function BotMention({ bot, exchange = false, muted = false }: { bot: Bot; exchange?: boolean; muted?: boolean }) {
  return <button type="button" className={`bot-mention inline-flex max-w-full items-baseline gap-1 whitespace-nowrap rounded-md align-baseline font-medium hover:bg-hover hover:underline ${MENTION_FOCUS}`} style={muted ? undefined : { color: botTextColor(bot.color) }} onClick={() => exchange ? openExchange(botReferenceKey(bot)) : select(botReferenceKey(bot))} aria-label={exchange ? `Open exchange with ${bot.name}` : `Open ${bot.name}'s chat`}>
    <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={14} className="self-center" /><span className="truncate">{bot.name}</span>
  </button>;
}

/**
 * RichMarkdown turns `@Name` into a `bot:<slug>` link. A message that knows the Bots passes this as
 * its `a` component so the link draws as the mention chip (avatar + name) instead of a bare anchor;
 * a room reply used to render `@Max` as plain text for exactly that reason.
 */
export function BotLink({ href, children, node, ...rest }: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const bots = useApp((state) => state.bots);
  const slug = href?.startsWith("bot:") ? href.slice(4) : null;
  const bot = slug ? Object.values(bots).find((candidate) => candidate.slug === slug) : null;
  if (bot) return <BotMention bot={bot} />;
  // A Bot that isn't here (renamed, deleted) is its name; `bot:` is no address to open.
  if (slug !== null) return <>{children}</>;
  return <a {...rest} className="md-link" href={href}>{children}</a>;
}

/**
 * A grouped Bot-to-Bot exchange in the transcript. One peer reads as a single button; several peers
 * keep one mention each, so no Bot is dropped from the summary.
 */
export function BotEvent({ bots, count, last }: { bots: Bot[]; count: number; last?: { threadId: string; id: string; direction: "sent" | "received" } }) {
  const first = bots[0];
  if (!first) return null;
  const messages = `${count} ${count === 1 ? "message" : "messages"}`;
  if (bots.length === 1) {
    const peer = botMainThreadKey(first);
    return <div className="flex justify-center py-2"><button type="button" onClick={() => openExchange(botReferenceKey(first))} aria-label={`Open ${messages} with ${first.name}`} className={`flex min-h-11 items-center gap-2 rounded-full px-3 text-[12.5px] text-muted hover:bg-hover ${MENTION_FOCUS}`}>
      <Avatar shape={first.shape} color={first.color} picture={first.avatarImage} petdex={first.avatarPetdex} animation={first.avatarAnimation} size={20} /><span>{messages} with {first.name}</span>
      {peer && last && <HandoffState compact id={last.id} recipient={last.direction === "sent" ? peer : last.threadId} sender={last.direction === "sent" ? threadTarget(last.threadId).threadId : first.mainThreadId!} />}
      <ChevronRight size={15} aria-hidden="true" />
    </button></div>;
  }
  return <div className="bot-event fade-up flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 px-2 py-2 text-center text-[12.5px] text-muted">
    <span>{messages} with</span>
    {bots.map((bot, index) => <span key={bot.slug} className="inline-flex items-center gap-1.5">
      {index > 0 && <span>{index === bots.length - 1 ? "and" : ","}</span>}
      <BotMention bot={bot} exchange muted />
    </span>)}
  </div>;
}
