import { useEffect, useState } from "react";
import { useFormat, useT } from "../i18n";
import { chatLimits } from "../lib/chatLimits";
import { providerRecords, watchProviderData } from "../lib/providerData";
import { percentLeftText } from "../lib/usageLabels";
import { parseProviderUsageLimits, type ParsedProviderLimit } from "../../../shared/usage.mts";

/** What's left on the account a chat uses. `scope` says whose it is where no chat is open. */
export function ChatLimits({ instanceId, scope }: { instanceId: string; scope?: string }) {
  const t = useT();
  const { formatRelativeTime } = useFormat();
  const [providers, setProviders] = useState<ParsedProviderLimit[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [open, setOpen] = useState(false);
  useEffect(() => watchProviderData((value) => {
    try {
      setProviders(parseProviderUsageLimits({ providers: providerRecords(value) }));
      setNow(Date.now());
    } catch {
      // An incomplete snapshot is not evidence that the limits disappeared.
    }
  }, () => { /* Keep the last reading while the shared stream reconnects. Its age shows once it is old. */ }), []);
  // Resets pass and readings age even when no new provider status arrives.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const limits = chatLimits(providers, instanceId, now);
  if (!limits) return null;
  const updated = limits.checkedAt !== null && (open || limits.old) ? t("settings.usage.updatedAt", { time: formatRelativeTime(limits.checkedAt, { now }) }) : null;
  // Each dot stays with the part before it, so a wrapped line never starts with one.
  return (
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} data-chat-limits=""
      className="flex w-full min-w-0 flex-wrap items-baseline gap-x-1 px-2 pb-2 text-left text-[12px] text-muted tabular-nums">
      <span className="min-w-0 break-words">{scope ? `${scope} · ${limits.name}` : limits.name} ·</span>
      {limits.windows.map(({ id, label, description }, index) => (
        <span className="whitespace-nowrap" key={id}>
          {label} <strong className={description.level === "ok" ? "text-fg" : "text-danger"}>{percentLeftText(description, t)}</strong>{(updated || index < limits.windows.length - 1) && " ·"}
        </span>
      ))}
      {updated && <span className="whitespace-nowrap">{updated}</span>}
    </button>
  );
}
