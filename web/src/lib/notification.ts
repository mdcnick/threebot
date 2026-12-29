/**
 * The page's notifications. `web/src/sw.ts` builds the same options for a push but cannot import
 * this file: the worker is emitted as a classic script with no imports. Keep the two in sync; the
 * page test and the worker test assert the same fields.
 */
import { appRouteUrl } from "../../../shared/deep-link.mts";

export type NotificationPayload = {
  title?: unknown;
  body?: unknown;
  tag?: unknown;
  url?: unknown;
  icon?: unknown;
  badge?: unknown;
  timestamp?: unknown;
  renotify?: unknown;
};

/** The DOM lib in this toolchain predates `timestamp` and `renotify`; the browsers support them. */
export type NotificationViewOptions = NotificationOptions & { timestamp?: number; renotify?: boolean };

export type NotificationContent = { title: string; options: NotificationViewOptions };

/** Defaults and guards for a notification the page shows (the worker has its own copy). */
export function notificationContent(payload: NotificationPayload): NotificationContent {
  const tag = typeof payload.tag === "string" && payload.tag ? payload.tag : "threebot";
  const options: NotificationViewOptions = {
    body: typeof payload.body === "string" ? payload.body : "Finished",
    tag,
    icon: typeof payload.icon === "string" && payload.icon ? payload.icon : "/icon-192.png",
    data: { url: typeof payload.url === "string" ? payload.url : "./" },
  };
  if (typeof payload.badge === "string" && payload.badge) options.badge = payload.badge;
  if (typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp)) options.timestamp = payload.timestamp;
  if (payload.renotify === true) options.renotify = true;
  return { title: typeof payload.title === "string" && payload.title ? payload.title : "Threebot", options };
}

/** One notification per conversation for something that needs the user; one per Bot for a completion. */
export function waitingTag(slug: string, threadId: string): string {
  return `waiting:${slug}:${threadId}`;
}

/** The thread a "waiting" tag names, or null for any other tag. A slug has no colon; an id may. */
export function waitingThread(tag: string): string | null {
  const match = /^waiting:[^:]+:(.+)$/su.exec(tag);
  return match ? match[1] : null;
}

/**
 * The tag and link of a Bot's notice. A wait opens its conversation (on another machine too) on the
 * request card that asks; a completion opens the Bot's chat. The gateway's pushes use the same links.
 */
export function notificationTarget(slug: string, kind: "finished" | "waiting", threadId: string, request?: string | null): { tag: string; url: string } {
  if (kind !== "waiting") return { tag: slug, url: appRouteUrl({ bot: slug }) };
  return { tag: waitingTag(slug, threadId), url: appRouteUrl({ bot: slug, ...threadRoute(threadId), request }) };
}

/**
 * A thread key as a link names it. One on another machine is keyed `environment:<machine>:<thread>`
 * (threadKey in lib/t3.ts, kept out of this dependency-free module); the link names the two apart.
 */
export function threadRoute(threadId: string): { thread: string; environment?: string } {
  const remote = /^environment:([^:]+):(.+)$/s.exec(threadId);
  return remote ? { thread: decodeURIComponent(remote[2]), environment: decodeURIComponent(remote[1]) } : { thread: threadId };
}

/** Android's status-bar badge: the Bot's white silhouette, or Threebot's own for a photo (never Chrome's letter). */
export function botBadge(bot: { slug: string; avatarImage?: string | null }): string {
  return typeof bot.avatarImage === "string" && bot.avatarImage ? "/api/push/badge.png" : `/api/bots/${encodeURIComponent(bot.slug)}/badge.png`;
}

/** The PWA icon badge counts only items that need the user (amber), never routine or unread noise. */
export function appBadgeCount(dots: Iterable<{ state?: unknown } | null | undefined>): number {
  let count = 0;
  for (const dot of dots) if (dot?.state === "needs_you") count += 1;
  return count;
}

/** setAppBadge is not in this toolchain's DOM lib; current browsers implement it. */
export type AppBadgeNavigator = Navigator & {
  setAppBadge?: (contents?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

/** Show the count on the installed app's icon, or clear it when nothing needs the user. */
export function syncAppBadge(count: number, target: AppBadgeNavigator | undefined = typeof navigator === "undefined" ? undefined : navigator as AppBadgeNavigator): void {
  if (!target) return;
  const work = count > 0 ? target.setAppBadge?.(Math.trunc(count)) : target.clearAppBadge?.();
  work?.catch(() => { /* An unsupported or refused badge is not worth interrupting the page for. */ });
}
