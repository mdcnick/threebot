import type React from "react";
import clsx from "clsx";
import { ChevronDown } from "lucide-react";
import { useT } from "../i18n";
import { Spinner } from "./ui";

export function SettingsLoading() {
  const t = useT();
  return (
    <div role="status" className="flex min-h-32 items-center justify-center gap-2 text-[13px] text-muted">
      <span aria-hidden="true" className="motion-reduce:hidden"><Spinner /></span>
      {t("common.loading")}
    </div>
  );
}

export function Group({ title, children }: { title?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="settings-group mb-6">
      {title && <h2 className="settings-group-title mb-2 ps-4 font-semibold">{title}</h2>}
      <div className="settings-card overflow-hidden rounded-[18px]">{children}</div>
    </div>
  );
}

export function Row({ title, desc, children }: { title: React.ReactNode; desc?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="settings-row flex items-center gap-4 border-b border-line px-4 py-3.5 last:border-0">
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-medium">{title}</div>
        {desc && <div className="mt-0.5 text-[12.5px] text-muted">{desc}</div>}
      </div>
      {children}
    </div>
  );
}

export function Select<T extends string>({ label, value, onChange, options, className }: { label: string; value: T; onChange: (v: T) => void; options: readonly (readonly [T, string])[]; className?: string }) {
  return (
    <span className={clsx("settings-select-wrap relative inline-flex max-w-full shrink-0", className)}>
      <select
        aria-label={label}
        value={value}
        onChange={(e) => {
          const option = options.find(([v]) => v === e.target.value);
          if (option) onChange(option[0]);
        }}
        className="settings-select"
      >
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
      <ChevronDown size={14} aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted" />
    </span>
  );
}
