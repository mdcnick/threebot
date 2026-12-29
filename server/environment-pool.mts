// Multi-environment T3 RPC pool: abstracts "local" and any directly paired remote T3 Code host
// behind one uniform interface. Each environment gets a lazy, independently reconnecting T3Client
// and a typed T3Adapter, so an unreachable host never blocks calls to other online machines.
import { T3Client } from "./t3rpc.mts";
import { createT3Adapter, firstStreamValue, type T3Adapter, type T3Descriptor, type T3StreamHandle } from "./t3-adapter.mts";
import type { EnvironmentTarget } from "./environment-routes.mts";
import { createInFlightCoalescer, type RpcCallClientLike } from "./t3-observations.mts";
import { withTimeout } from "./timeout.mts";

type ClientFactory = (target: EnvironmentTarget) => T3Client;
type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const LOCAL_KEY = "local";

export function createEnvironmentPool({
  localConnect,
  localDescriptor,
  localId,
  resolveEnvironment,
  createClient = (target) => new T3Client({ baseUrl: target.baseUrl, token: target.token, timeoutMs: 20_000 }),
  fetcher = fetch,
}: {
  /** Existing local T3 client connector (preserves gateway's shared local socket and profile checks). */
  localConnect: () => Promise<T3Client>;
  localDescriptor: () => Promise<T3Descriptor | null>;
  localId: () => Promise<string | null | undefined>;
  resolveEnvironment: (environmentId: string | null | undefined) => Promise<EnvironmentTarget>;
  createClient?: ClientFactory;
  fetcher?: FetchFn;
}) {
  type Slot = {
    target: EnvironmentTarget;
    client: T3Client | null;
    connecting: Promise<T3Client> | null;
    descriptorCache: { at: number; value: T3Descriptor | null } | null;
  };
  const slots = new Map<string, Slot>();
  const adapters = new Map<string, T3Adapter>();
  const coalescer = createInFlightCoalescer();
  /** Counts pairings changed or closed, so a lookup that began before one can't bring the old token back. */
  let changes = 0;

  async function keyOf(environmentId?: string | null): Promise<string> {
    if (!environmentId || environmentId === LOCAL_KEY) return LOCAL_KEY;
    const mine = await localId().catch(() => null);
    return mine && environmentId === mine ? LOCAL_KEY : environmentId;
  }

  async function descriptor(environmentId?: string | null, maxAgeMs = 30_000): Promise<T3Descriptor | null> {
    const key = await keyOf(environmentId);
    if (key === LOCAL_KEY) return localDescriptor();
    const existing = slots.get(key);
    if (existing?.descriptorCache && Date.now() - existing.descriptorCache.at < maxAgeMs) return existing.descriptorCache.value;
    const before = changes;
    const target = await resolveEnvironment(key);
    const res = await fetcher(target.baseUrl + "/.well-known/t3/environment", { redirect: "error", signal: AbortSignal.timeout(8_000) }).catch(() => null);
    const value = res?.ok ? (await res.json().catch(() => null)) as T3Descriptor | null : null;
    if (before !== changes) return value;
    // An existing slot keeps the target its socket was opened with: connect() compares it to notice a new pairing.
    const slot = slots.get(key) ?? { target, client: null, connecting: null, descriptorCache: null };
    slot.descriptorCache = { at: Date.now(), value };
    slots.set(key, slot);
    return value;
  }

  async function connect(environmentId?: string | null): Promise<T3Client> {
    const key = await keyOf(environmentId);
    if (key === LOCAL_KEY) return localConnect();
    let before = changes;
    let target = await resolveEnvironment(key);
    while (before !== changes) {
      before = changes;
      target = await resolveEnvironment(key);
    }
    let slot = slots.get(key);
    // Target URL or token rotated: drop the stale socket so the new session takes over.
    if (slot && (slot.target.baseUrl !== target.baseUrl || slot.target.token !== target.token)) {
      if (slot.client) coalescer.clear(slot.client);
      slot.client?.close();
      slot = undefined;
      slots.delete(key);
    }
    if (!slot) {
      slot = { target, client: null, connecting: null, descriptorCache: null };
      slots.set(key, slot);
    }
    if (slot.client && slot.client.ws?.readyState === WebSocket.OPEN) return slot.client;
    if (!slot.connecting) {
      const current = slot;
      const promise = (async () => {
        const client = createClient(current.target);
        await client.connect();
        // Unpaired or paired again while the socket was opening: nothing would ever close it, and it is signed in with the old token.
        if (slots.get(key) !== current) {
          client.close();
          throw new Error("The machine's connection changed while connecting. Try again.");
        }
        client.ws?.addEventListener("close", () => {
          coalescer.clear(client);
          if (current.client === client) current.client = null;
        });
        current.client = client;
        return client;
      })().finally(() => {
        if (current.connecting === promise) current.connecting = null;
      });
      current.connecting = promise;
      return promise;
    }
    return slot.connecting;
  }

  function adapter(environmentId?: string | null): T3Adapter {
    const cacheKey = environmentId || LOCAL_KEY;
    let entry = adapters.get(cacheKey);
    if (!entry) {
      entry = createT3Adapter({
        connect: () => connect(environmentId),
        descriptor: () => descriptor(environmentId),
      });
      adapters.set(cacheKey, entry);
    }
    return entry;
  }

  async function call<T = unknown>(environmentId: string | null | undefined, tag: string, payload: object = {}, timeoutMs = 15_000): Promise<T> {
    return adapter(environmentId).call<T>(tag, payload, timeoutMs);
  }

  async function dispatch(environmentId: string | null | undefined, command: object): Promise<unknown> {
    return adapter(environmentId).dispatch(command);
  }

  async function stream(environmentId: string | null | undefined, tag: string, payload: object, onItem: (item: unknown) => void): Promise<T3StreamHandle> {
    return adapter(environmentId).stream(tag, payload, onItem);
  }

  /**
   * Coalesced background-observer thread projection read scoped to a specific client instance.
   * No cross-request cache: concurrent callers share the in-flight RPC; sequential callers read fresh.
   */
  function observeThreadProjectionForClient<T = unknown>(
    client: RpcCallClientLike,
    threadId: string,
    timeoutMs = 15_000,
  ): Promise<T> {
    return coalescer.run<T>({
      client,
      key: `projection:${threadId}`,
      timeoutMs,
      load: (ms) => client.call("orchestration.getThreadProjection", { threadId }, ms) as Promise<T>,
    });
  }

  /**
   * Coalesced background-observer thread projection read scoped by environment and live client.
   * Operations that require fresh reads must continue using `call()` or `adapter().getThreadProjection()`.
   */
  async function observeThreadProjection<T = unknown>(
    environmentId: string | null | undefined,
    threadId: string,
    timeoutMs = 15_000,
  ): Promise<T> {
    const client = await withTimeout(connect(environmentId), Math.min(10_000, timeoutMs), "T3 timed out");
    return observeThreadProjectionForClient<T>(client, threadId, timeoutMs);
  }

  /**
   * Consolidated subscribe-first read over an environment's live client.
   * When `key` is provided and `fresh` is not set, concurrent identical reads on the same client share
   * one subscription with zero cross-request caching.
   */
  async function readFirstStream<T>({
    environmentId = LOCAL_KEY,
    tag,
    payload = {},
    pick,
    timeoutMs = 15_000,
    key,
    fresh = false,
  }: {
    environmentId?: string | null;
    tag: string;
    payload?: object;
    pick: (frame: any) => T | undefined;
    timeoutMs?: number;
    key?: string;
    fresh?: boolean;
  }): Promise<T> {
    const client = await withTimeout(connect(environmentId), Math.min(10_000, timeoutMs), "T3 timed out");
    if (fresh || !key) {
      return firstStreamValue(client, tag, payload, pick, timeoutMs);
    }
    return coalescer.run<T>({
      client,
      key: `stream:${key}`,
      timeoutMs,
      timeoutMessage: `Timed out waiting for ${tag}`,
      load: (ms) => firstStreamValue(client, tag, payload, pick, ms),
    });
  }

  async function http<T = unknown>(environmentId: string | null | undefined, route: string, init: RequestInit = {}): Promise<T> {
    const key = await keyOf(environmentId);
    const target = await resolveEnvironment(key === LOCAL_KEY ? null : key);
    const res = await fetcher(target.baseUrl + route, {
      ...init,
      redirect: "error",
      signal: init.signal ?? AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${target.token}`, ...(init.headers ?? {}) },
    });
    const text = await res.text();
    let body: unknown;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} ${route}`), { status: res.status, body });
    return body as T;
  }

  /** Forget a cached socket and descriptor (e.g. after unpairing or re-pairing a machine). */
  function invalidate(environmentId: string) {
    changes++;
    const slot = slots.get(environmentId);
    if (slot?.client) coalescer.clear(slot.client);
    slot?.client?.close();
    slots.delete(environmentId);
    adapters.delete(environmentId);
  }

  function closeAll() {
    changes++;
    for (const slot of slots.values()) {
      if (slot.client) coalescer.clear(slot.client);
      slot.client?.close();
    }
    slots.clear();
    adapters.clear();
  }

  return {
    keyOf,
    descriptor,
    connect,
    adapter,
    call,
    dispatch,
    stream,
    observeThreadProjection,
    observeThreadProjectionForClient,
    readFirstStream,
    http,
    invalidate,
    closeAll,
  };
}

export type EnvironmentPool = ReturnType<typeof createEnvironmentPool>;
