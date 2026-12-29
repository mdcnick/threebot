import type { ReactNode } from "react";
import { parseThreadLink } from "../lib/botMessages";
import { EXTERNAL_LINK_REL, isInAppHref, remoteThreadHref, safeExternalHref } from "../lib/messageLinks";

/** What a bare `t3-thread://` link shows instead of its address. */
export function threadLinkLabel(children: ReactNode): ReactNode {
  return typeof children === "string" && children.startsWith("t3-thread:") ? "Open thread" : children;
}

/** A web or mail address opening in a new tab, drawn as a link (`.md-link`) so it never reads as plain text. */
export function ExternalMarkdownLink({ href, children }: { href: string; children?: ReactNode }) {
  return <a className="md-link" href={href} target="_blank" rel={EXTERNAL_LINK_REL}>{children}</a>;
}

/**
 * A Markdown link no caller draws itself: a safe web or mail address opens in a new tab; this app's
 * own routes and anchors stay in the tab; a `t3-thread://` link to another machine opens it in
 * T3 Code. Anything else (a host or workspace path, a `bot:` link with no Bot list, a local thread
 * this view can't open) is its text, never a link into this app or the host.
 */
export function SafeMarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  if (!href) return <>{children}</>;
  const external = safeExternalHref(href);
  if (external) return <ExternalMarkdownLink href={external}>{children}</ExternalMarkdownLink>;
  const thread = parseThreadLink(href);
  if (thread) return thread.environmentId ? <ExternalMarkdownLink href={remoteThreadHref(thread.threadId, thread.environmentId)}>{threadLinkLabel(children)}</ExternalMarkdownLink> : <>{threadLinkLabel(children)}</>;
  if (isInAppHref(href)) return <a className="md-link" href={href}>{children}</a>;
  return <>{children}</>;
}
