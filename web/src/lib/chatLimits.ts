import { describeQuotaWindow, type ParsedProviderLimit } from "../../../shared/usage.mts";

/** A reading older than this shows its age without being tapped. */
export const OLD_READING_MS = 15 * 60_000;

// A shared driver or a similar display name does not identify an account.
export function chatLimits(providers: readonly ParsedProviderLimit[], instanceId: string, now: number) {
  const provider = providers.find((p) => p.id === instanceId);
  if (!provider || provider.unavailable) return null;
  const windows = provider.windows.flatMap((window) => {
    const description = describeQuotaWindow(window, now);
    return description && !description.stale ? [{ id: window.id, label: window.label, description }] : [];
  });
  if (!windows.length) return null;
  const checked = provider.checkedAt ? Date.parse(provider.checkedAt) : Number.NaN;
  const checkedAt = Number.isFinite(checked) ? checked : null;
  return { name: provider.name, windows, checkedAt, old: checkedAt !== null && now - checkedAt > OLD_READING_MS };
}
