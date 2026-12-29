/** Per version, one list of samples per process, in the order the rounds ran. */
export type Samples = { unit: string; versions: Record<string, number[][]> };
export type Row = { name: string; unit: string; count: number; base?: Summary; now: Summary; wins?: number; rounds: number };
export type Summary = { median: number; p95: number };

/** Nearest rank: always a value that was measured. */
export function percentile(values: readonly number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? NaN;
}
const summary = (runs: number[][]): Summary => ({ median: percentile(runs.flat(), 0.5), p95: percentile(runs.flat(), 0.95) });

/** `wins`: rounds in which this checkout's median beat the baseline's, so one odd round can't pass for a gain. */
export function compare(all: ReadonlyMap<string, Samples>): Row[] {
  return [...all].map(([name, { unit, versions }]) => {
    const { base, this: now = [] } = versions;
    return {
      name, unit, count: now.flat().length, now: summary(now), rounds: now.length,
      ...(base ? { base: summary(base), wins: now.filter((run, i) => percentile(run, 0.5) < percentile(base[i] ?? [], 0.5)).length } : {}),
    };
  });
}

const shown = (value: number) => (value >= 100 ? value.toFixed(0) : value >= 1 ? value.toFixed(2) : value.toFixed(3));
const change = (from: number, to: number) => (from ? `${to <= from ? "−" : "+"}${Math.abs((1 - to / from) * 100).toFixed(1)}%` : "n/a");

export function table(rows: readonly Row[], compared: boolean): string {
  const head = compared ? ["Case", "Unit", "Median before", "Median after", "Change", "p95 before", "p95 after", "Change", "Rounds won"] : ["Case", "Unit", "Median", "p95"];
  const body = rows.map(({ name, unit, base, now, wins, rounds }) => (base
    ? [name, unit, shown(base.median), shown(now.median), change(base.median, now.median), shown(base.p95), shown(now.p95), change(base.p95, now.p95), `${wins}/${rounds}`]
    : [name, unit, shown(now.median), shown(now.p95)]));
  return [head, head.map(() => "---"), ...body].map((cells) => `| ${cells.join(" | ")} |`).join("\n");
}
