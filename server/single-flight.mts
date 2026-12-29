/**
 * Callers that overlap share one run of `work` instead of each starting their own; once it settles
 * the next caller starts afresh (so a failed run is retried).
 *
 * For a store's lazy first read: two callers that each read the file before either has saved would
 * otherwise both assign the state they read, and the slower read (taken before the faster caller
 * changed and saved the state) silently overwrites that change in memory.
 */
export function singleFlight<T>(work: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | null = null;
  return () => (running ??= work().finally(() => { running = null; }));
}
