import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import clsx from "clsx";

/**
 * A quiet explanation in muted ink. `compact` sits inline at the start of a list or column; the default
 * is centered on its own canvas. Keep actions outside the status so changes announce only the message.
 */
export function EmptyState({ icon: Icon, children, compact, className, role }: {
  icon: LucideIcon;
  children: ReactNode;
  compact?: boolean;
  className?: string;
  role?: "status";
}) {
  return (
    <div role={role} data-empty-state={compact ? "compact" : "centered"} className={clsx("flex min-w-0 items-center text-muted [overflow-wrap:anywhere]", compact
      ? "gap-2 px-2.5 py-2 text-start text-[13px] leading-5"
      : "flex-col gap-3 px-4 text-center text-[14px] leading-5 text-balance", className)}>
      <span aria-hidden="true" className={clsx("grid shrink-0 place-items-center rounded-full bg-pill-soft", compact ? "size-7" : "size-11")}>
        <Icon size={compact ? 16 : 22} strokeWidth={1.75} />
      </span>
      {children}
    </div>
  );
}
