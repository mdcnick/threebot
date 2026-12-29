// Transient failures of a local service (T3 Code restarting, a dropped socket, an upstream timeout) and a
// log throttle, so a 5–15 s restart leaves a line or two in gateway.log instead of one per retry.

const TRANSIENT_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
const TRANSIENT_TEXT = /socket not open|socket closed|socket failed to open|ws error|fetch failed|did not open in time|did not answer|timed out|operation was aborted|HTTP 50[234]\b|\b50[234]\b.*(?:unavailable|gateway)|ECONNREFUSED|ECONNRESET/i;

/**
 * True for an error that says the service was briefly unreachable rather than that it refused the request:
 * a refused connection, a closed socket, a 502/503/504, a timeout. Walks `cause` (fetch wraps the socket error).
 */
export function isTransientT3Error(error: unknown): boolean {
  // T3 answered (an RPC Exit carries its encoded Cause): whatever the text says, that's a reply, not an outage.
  // Except an Exit that is only an interruption: what a shutting-down T3 sends its pending requests.
  const answer = (error as { cause?: unknown } | null)?.cause;
  if (isInterruptOnly(answer)) return true;
  if (Array.isArray(answer) || (answer && typeof answer === "object" && "_tag" in answer)) return false;
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; current && depth < 4 && !seen.has(current); depth += 1) {
    seen.add(current);
    if (typeof current !== "object") return TRANSIENT_TEXT.test(String(current));
    const { name, code, message, cause } = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    if (name === "T3TimeoutError" || name === "TimeoutError" || name === "AbortError") return true;
    if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
    if (typeof message === "string" && TRANSIENT_TEXT.test(message)) return true;
    current = cause;
  }
  return false;
}

/** An encoded Effect Cause made only of interruptions (no failure, no defect): T3 stopped, it didn't answer. */
export function isInterruptOnly(cause: unknown): boolean {
  const reasons = Array.isArray(cause) ? cause : cause && typeof cause === "object" && Array.isArray((cause as { failures?: unknown }).failures) ? (cause as { failures: unknown[] }).failures : cause ? [cause] : [];
  return reasons.length > 0 && reasons.every((reason) => !!reason && typeof reason === "object" && (reason as { _tag?: unknown })._tag === "Interrupt");
}

/**
 * True only when the request certainly never reached T3: the client refused to send on a closed socket,
 * or the connection itself was refused. A dropped socket or a timeout after sending is not this: T3 may
 * have taken the command.
 */
export function neverSentToT3(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null)?.message ?? "");
  if (/^socket not open$/.test(message)) return true;
  const code = (error as { code?: unknown; cause?: { code?: unknown } } | null)?.code ?? (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === "ECONNREFUSED";
}

export type ThrottledLog = {
  /** Logs `line` the first time `key` fails, then at most once per window, counting what it held back. */
  warn(key: string, line: string): void;
  /** `key` works again: logs `line` only if a failure was logged for it, and resets its window. */
  recover(key: string, line?: string): void;
  /** Whether `key` is currently failing. */
  failing(key: string): boolean;
};

export function createThrottledLog(log: (line: string) => void, { windowMs = 60_000, now = () => Date.now(), maxKeys = 200 }: { windowMs?: number; now?: () => number; maxKeys?: number } = {}): ThrottledLog {
  const state = new Map<string, { at: number; held: number }>();
  return {
    warn(key, line) {
      const entry = state.get(key);
      const at = now();
      if (entry && at - entry.at < windowMs) { entry.held += 1; return; }
      const held = entry?.held ?? 0;
      state.delete(key);
      state.set(key, { at, held: 0 });
      // A bounded map: a stream of distinct keys must not grow it forever.
      while (state.size > maxKeys) state.delete(state.keys().next().value!);
      log(held ? `${line} (${held} more since the last report)` : line);
    },
    recover(key, line) {
      if (!state.delete(key)) return;
      if (line) log(line);
    },
    failing: (key) => state.has(key),
  };
}

/** The permission T3 said the token lacks (`requiredPermission`), when an error is T3's EnvironmentAuthorizationError. */
export function t3AuthorizationError(error: unknown): { permission: string | null } | null {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): { permission: string | null } | null => {
    if (!value || depth > 6 || seen.has(value)) return null;
    if (typeof value === "string") {
      if (!value.includes("EnvironmentAuthorizationError")) return null;
      try { return visit(JSON.parse(value), depth + 1) ?? { permission: null }; } catch { return { permission: /requiredPermission":"([a-z:-]+)"/.exec(value)?.[1] ?? null }; }
    }
    if (typeof value !== "object") return null;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) { const found = visit(item, depth + 1); if (found) return found; }
      return null;
    }
    const record = value as { _tag?: unknown; name?: unknown; requiredPermission?: unknown; error?: unknown; cause?: unknown; message?: unknown };
    if (record._tag === "EnvironmentAuthorizationError" || record.name === "EnvironmentAuthorizationError") {
      return { permission: typeof record.requiredPermission === "string" ? record.requiredPermission : null };
    }
    return visit(record.error, depth + 1) ?? visit(record.cause, depth + 1) ?? visit(record.message, depth + 1);
  };
  return visit(error, 0);
}

/** Match T3 wire cause classes by name or tag, never by message text. */
export const t3CauseHas = (error: unknown, names: string[]) => {
  const seen = new Set<unknown>();
  const has = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    const { name, _tag } = value as { name?: unknown; _tag?: unknown };
    return names.includes(name as string) || names.includes(_tag as string) || Object.values(value).some(has);
  };
  return has((error as { cause?: unknown })?.cause);
};

/** Require two confirmed absences at least a minute apart before abandoning a reserved thread. */
export const THREAD_GONE_AFTER_MS = 60_000;
