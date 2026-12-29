// My Browser (Labs) as the app reads and changes it (server/routes/browser-bridge.mts).
import { useCallback, useEffect, useRef, useState } from "react";
import { watchBrowserBridge } from "../store/events";

/** Whether an allowed Bot really has the tools in T3 Code (server/bot-workspace.mts). */
export type BrowserToolsState = "pending" | "ready" | "unsupported" | "conflict" | "remote" | "failed";

export type MyBrowserDevice = { id: string; label: string; createdAt: string; lastSeenAt: string | null; online: boolean; allowedBots: string[] };

export type MyBrowserView = {
  devices: MyBrowserDevice[];
  blockedHosts: string[];
  pairing: { expiresAt: string } | null;
  tools: Record<string, BrowserToolsState>;
};

export type PairingCode = { code: string; expiresAt: string };

const BASE = "/api/browser-bridge";
const device = (id: string) => `${BASE}/devices/${encodeURIComponent(id)}`;

async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method, cache: "no-store",
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const answer = await response.json().catch(() => null) as (T & { error?: unknown }) | null;
  if (!response.ok || !answer) {
    throw Object.assign(new Error(typeof answer?.error === "string" ? answer.error : `HTTP ${response.status}`), { status: response.status });
  }
  return answer;
}

export const myBrowserApi = {
  read: () => request<MyBrowserView>(BASE),
  pairingCode: () => request<PairingCode>(`${BASE}/pairing-code`, "POST", {}),
  remove: (id: string) => request<{ ok: true }>(device(id), "DELETE"),
  allow: (id: string, slug: string, allowed: boolean) => request<MyBrowserView>(`${device(id)}/bots/${encodeURIComponent(slug)}`, "PUT", { allowed }),
  block: (hosts: string[]) => request<MyBrowserView>(`${BASE}/blocked-hosts`, "PUT", { hosts }),
};

/**
 * The paired browsers, read on mount and whenever the gateway says something changed. Reads and changes
 * run one after another, so an older answer never lands on top of a newer one. `missing`: this gateway
 * has no My Browser (older, or Labs is off), which is not an error.
 */
export function useMyBrowser() {
  const [data, setData] = useState<MyBrowserView | null>(null);
  const [failed, setFailed] = useState(false);
  const [missing, setMissing] = useState(false);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const inTurn = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const done = queue.current.then(work);
    queue.current = done.catch(() => {});
    return done;
  }, []);
  const reload = useCallback(() => inTurn(async () => {
    try {
      setData(await myBrowserApi.read());
      setFailed(false);
      setMissing(false);
      return true;
    } catch (error) {
      if ((error as { status?: number }).status === 404) setMissing(true);
      else setFailed(true);
      return false;
    }
  }), [inTurn]);
  useEffect(() => {
    const stop = watchBrowserBridge(() => void reload());
    void reload();
    return stop;
  }, [reload]);
  const remove = useCallback((id: string) => inTurn(() => myBrowserApi.remove(id)).then(reload), [inTurn, reload]);
  const allow = useCallback((id: string, slug: string, allowed: boolean) => inTurn(async () => setData(await myBrowserApi.allow(id, slug, allowed))), [inTurn]);
  const block = useCallback((hosts: string[]) => inTurn(async () => setData(await myBrowserApi.block(hosts))), [inTurn]);
  return { data, failed, missing, reload, remove, allow, block };
}
