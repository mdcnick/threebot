import { useEffect, useMemo, useState } from "react";
import { lowestRemaining, parseProviderUsageLimits, type LowestRemainingMatch, type ParsedProviderLimit } from "../../../shared/usage.mts";
import { providerRecords, watchProviderData } from "../lib/providerData";

/** The lowest remaining quota across providers, re-evaluated as resets pass so stale transitions live. */
export function useUsageLowestRemaining(): LowestRemainingMatch | null {
  const [providers, setProviders] = useState<ParsedProviderLimit[]>([]);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => watchProviderData(
    (value) => {
      try {
        setProviders(parseProviderUsageLimits({ providers: providerRecords(value) }));
        setNowTick(Date.now());
      } catch {
        setProviders([]);
      }
    },
    () => setProviders([]),
  ), []);

  const hasResetTimer = useMemo(
    () => providers.some((p) => !p.unavailable && p.windows.some((w) => w.resetsAt !== null)),
    [providers],
  );

  useEffect(() => {
    if (!hasResetTimer) return;
    const timer = setInterval(() => setNowTick(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [hasResetTimer]);

  return useMemo(() => lowestRemaining(providers, nowTick), [providers, nowTick]);
}
