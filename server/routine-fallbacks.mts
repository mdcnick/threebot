// Per-routine fallback model chains, kept by the gateway because T3 Code doesn't store them yet.
//
// T3 stays the scheduler. This file only remembers, per task id, the models to try in order when a
// run fails on capacity (out of usage, rate limited, provider down); server/model-failover.mts does
// the retry. When T3 Code advertises `capabilities.routineFallbackModels`, the app saves the chain in
// T3 instead and the failover reads it from the task, so this store simply stops being written.
//
// A record is deleted when the app deletes its routine, or when T3's own task subscription stops
// listing a task it listed a moment ago on the same connection (a real deletion, not a partial view).
import { promises as fs } from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizeFallbackModels, type RoutineModelRef } from "../shared/routine-advanced.mts";
import { singleFlight } from "./single-flight.mts";

export type RoutineFallbackRecord = { fallbackModels: RoutineModelRef[]; updatedAt: string };
type State = { version: 1; tasks: Record<string, RoutineFallbackRecord> };

const TASK_ID = /^[\w:%.-]{1,600}$/;
// Names an object already has ("__proto__", "toString") are never routine ids.
const validTaskId = (value: string) => TASK_ID.test(value) && !(value in Object.prototype);
const own = (tasks: Record<string, RoutineFallbackRecord>, id: string) => Object.hasOwn(tasks, id) ? tasks[id] : undefined;

function checkedTaskId(value: unknown): string {
  if (typeof value !== "string" || !validTaskId(value)) throw Object.assign(new Error("invalid routine id"), { status: 400 });
  return value;
}

/** Routine chains on disk. Writes are serialized and atomic, like the other small stores. */
export function createRoutineFallbacks({ file, log = (line: string) => console.error(line), now = () => new Date() }: { file: string; log?: (line: string) => void; now?: () => Date }) {
  let state: State | null = null;
  let writes: Promise<void> = Promise.resolve();

  const load = singleFlight(readState);
  async function readState(): Promise<State> {
    if (state) return state;
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8")) as Partial<State>;
      if (parsed?.version !== 1 || !parsed.tasks || typeof parsed.tasks !== "object" || Array.isArray(parsed.tasks)) throw new Error("Invalid routine fallbacks file");
      const tasks: Record<string, RoutineFallbackRecord> = Object.create(null);
      for (const [id, record] of Object.entries(parsed.tasks)) {
        if (!validTaskId(id) || !record || typeof record !== "object") continue;
        const { value } = normalizeFallbackModels((record as RoutineFallbackRecord).fallbackModels);
        if (value.length) tasks[id] = { fallbackModels: value, updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : now().toISOString() };
      }
      state = { version: 1, tasks };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        state = { version: 1, tasks: Object.create(null) };
        return state;
      }
      // Never replace a file we could not read with an empty one: every chain would be lost on the next save.
      log(`routine fallbacks: couldn't read its store (${(error as Error).message})`);
      throw Object.assign(new Error("Routine fallback models are unavailable"), { status: 500 });
    }
    return state;
  }

  function save(): Promise<void> {
    const snapshot = `${JSON.stringify(state, null, 2)}\n`;
    writes = writes.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(`${file}.tmp`, snapshot, { mode: 0o600 });
      await fs.rename(`${file}.tmp`, file);
    });
    return writes;
  }

  /** Saves, or puts the change back and answers 500 without the file's path when the disk refuses it. */
  async function commit(undo: () => void) {
    try { await save(); } catch (error) {
      undo();
      log(`routine fallbacks: couldn't save (${(error as Error).message})`);
      throw Object.assign(new Error("Couldn't save the routine's fallback models"), { status: 500 });
    }
  }

  return {
    async get(taskId: string): Promise<RoutineModelRef[]> {
      return [...(own((await load()).tasks, taskId)?.fallbackModels ?? [])];
    },
    async all(): Promise<Record<string, RoutineFallbackRecord>> {
      return { ...(await load()).tasks };
    },
    /** Replaces one routine's chain. An empty chain removes the record. Returns the stored chain. */
    async set(taskId: string, raw: unknown): Promise<RoutineModelRef[]> {
      const id = checkedTaskId(taskId);
      // The provider-family limit needs each instance's driver, which the editor knows and the gateway
      // doesn't; two accounts of one provider would count twice here. The editor checks it.
      const { value, errors } = normalizeFallbackModels(raw);
      const blocking = errors.filter((error) => !error.startsWith("Fallback models can come from up to"));
      if (blocking.length) throw Object.assign(new Error(blocking[0]), { status: 400 });
      const current = await load();
      const before = own(current.tasks, id);
      if (value.length) current.tasks[id] = { fallbackModels: value, updatedAt: now().toISOString() };
      else delete current.tasks[id];
      await commit(() => { if (before) current.tasks[id] = before; else delete current.tasks[id]; });
      return value;
    },
    async remove(taskId: string): Promise<boolean> {
      const id = checkedTaskId(taskId);
      const current = await load();
      const before = own(current.tasks, id);
      if (!before) return false;
      delete current.tasks[id];
      await commit(() => { current.tasks[id] = before; });
      return true;
    },
    /** Drops the records of tasks T3 just stopped listing. Returns the ids removed. */
    async prune(deleted: Iterable<string>): Promise<string[]> {
      const current = await load();
      const removed = [...deleted].filter((id) => own(current.tasks, id));
      if (!removed.length) return [];
      for (const id of removed) delete current.tasks[id];
      await save();
      return removed;
    },
  };
}

export type RoutineFallbacks = ReturnType<typeof createRoutineFallbacks>;

/**
 * Follows T3's task subscription and reports a task as deleted only when one authoritative snapshot
 * listed it and the next one, on the same subscription, does not. The first snapshot of a connection
 * only seeds what is known, so a restart or a reconnect never deletes anything.
 */
export function createTaskDeletionTracker() {
  let known: Set<string> | null = null;
  return {
    observe(tasks: unknown): string[] {
      if (!Array.isArray(tasks)) return [];
      const next = new Set(tasks.flatMap((task) => task && typeof task === "object" && typeof (task as { id?: unknown }).id === "string" ? [(task as { id: string }).id] : []));
      const gone = known ? [...known].filter((id) => !next.has(id)) : [];
      known = next;
      return gone;
    },
    reset() { known = null; },
  };
}

type BodyReader = (req: IncomingMessage, limit?: number) => Promise<unknown>;

/**
 * `GET /api/routine-fallbacks`, and `GET|PUT|DELETE /api/routine-fallbacks/<task id>`; behind the
 * gateway's session. A PUT body is `{fallbackModels: [{instanceId, model}]}`, checked with the same
 * rules the routine editor uses.
 */
export function createRoutineFallbackRoutes({ store, readBody, onChange }: { store: RoutineFallbacks; readBody: BodyReader; onChange?: (taskId: string) => void }) {
  const reply = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, headers);
    res.end(JSON.stringify(body));
  };
  return {
    async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      const prefix = "/api/routine-fallbacks";
      if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return false;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      try {
        if (url.pathname === prefix) {
          if (req.method !== "GET") { reply(res, 405, { error: "Use GET" }, { allow: "GET" }); return true; }
          reply(res, 200, { tasks: await store.all() });
          return true;
        }
        const taskId = checkedTaskId(decodeURIComponent(url.pathname.slice(prefix.length + 1)));
        if (req.method === "GET") { reply(res, 200, { taskId, fallbackModels: await store.get(taskId) }); return true; }
        if (req.method === "DELETE") {
          const removed = await store.remove(taskId);
          if (removed) onChange?.(taskId);
          reply(res, 200, { taskId, removed });
          return true;
        }
        if (req.method !== "PUT") { reply(res, 405, { error: "Use GET, PUT or DELETE" }, { allow: "GET, PUT, DELETE" }); return true; }
        if (!String(req.headers["content-type"] ?? "").toLowerCase().includes("application/json")) { reply(res, 415, { error: "Expected application/json" }); return true; }
        const body = await readBody(req, 16_384);
        if (!body || typeof body !== "object" || Array.isArray(body)) { reply(res, 400, { error: "Expected a JSON object" }); return true; }
        const fallbackModels = await store.set(taskId, (body as { fallbackModels?: unknown }).fallbackModels ?? []);
        onChange?.(taskId);
        reply(res, 200, { taskId, fallbackModels });
        return true;
      } catch (error) {
        reply(res, (error as { status?: number }).status ?? 400, { error: (error as Error).message || "Invalid routine fallback models" });
        return true;
      }
    },
  };
}
