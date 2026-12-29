// Rooms: a named conversation between the user and several Bots.
// The record holds what T3 does not keep for a group: membership, settings and a bounded index of
// the user's messages. Bot replies are never stored here; they live in each member's T3 thread.
import { promises as fs } from "node:fs";
import path from "node:path";
import { flushStoreSnapshot } from "./store-snapshot.mts";
import type { ThreebotDb } from "./db.mts";
import { randomBytes } from "node:crypto";
import { singleFlight } from "./single-flight.mts";

export const MIN_MEMBERS = 2;
export const MAX_MEMBERS = 8;
/** The turn index is bounded. Running and queued turns stay until they settle. */
export const MAX_TURNS = 200;
export const MAX_NAME = 60;
export const MAX_DESCRIPTION = 200;
export const MAX_GUIDANCE = 2_000;
/** A room message is relayed to every addressed member; cap what one paste can cost. */
export const MAX_MESSAGE = 20_000;
/** Every addressed member gets its own copy of a file in T3, so a room allows fewer and smaller. */
export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const MAX_ATTACHMENTS_BYTES = 25 * 1024 * 1024;

export const ROOM_MODES = ["panel", "roundtable"] as const;
export const RESPONDERS = ["lead", "everyone", "mentions"] as const;
export const MENTION_POLICIES = ["anywhere", "leading"] as const;

export type RoomMode = (typeof ROOM_MODES)[number];
export type DefaultResponder = (typeof RESPONDERS)[number];
export type MentionPolicy = (typeof MENTION_POLICIES)[number];

export type RoomSettings = {
  mode: RoomMode;
  defaultResponder: DefaultResponder;
  /** Member slug that answers when nobody is mentioned and the responder is `lead`. */
  lead: string;
  /** `inherit` keeps each Bot's own model, or a T3 model selection applied to every member. */
  model: unknown;
  mentionPolicy: MentionPolicy;
  allowCrossMentions: boolean;
  maxWaves: number;
  maxReplies: number;
  memberTimeoutMin: number;
  turnDeadlineMin: number;
  notifications: boolean;
};

export const DEFAULT_SETTINGS: Omit<RoomSettings, "lead"> = {
  mode: "panel",
  defaultResponder: "lead",
  model: "inherit",
  mentionPolicy: "anywhere",
  allowCrossMentions: true,
  maxWaves: 3,
  maxReplies: 10,
  memberTimeoutMin: 10,
  turnDeadlineMin: 20,
  notifications: true,
};

export type RoomMemberStatus = "pending" | "ready" | "unavailable";
export type RoomMember = {
  slug: string;
  /** The Bot's display name when the member was added; the roster wins while it exists. */
  name?: string;
  /** Reserved before launch so a lost reply can be retried, even after a restart. */
  pendingLaunch?: { goneSince?: number; projectId: string; threadId: string; commandId: string; title: string; runtimeMode: string; modelSelection: unknown };
  /** A competing success can still confirm this command after a refusal released its reservation. */
  refusedLaunchId?: string;
  /** Null until its room thread is launched. */
  threadId: string | null;
  status: RoomMemberStatus;
  /** Resolved from the room settings (or the Bot's own) when the thread was created. */
  model: unknown;
  runtimeMode: string;
  /** When the room last showed a reply from this member; the prompt shows lines after it. */
  lastTurnAt: string | null;
  /** Start over: the next dispatch to this member opens a new provider session, then the flag clears. */
  fresh?: boolean;
  addedAt: string;
};

/** A member that left the room. Its thread is kept so the room's history stays readable. */
export type FormerMember = RoomMember & { removedAt: string };

/** What the room keeps of a file the user sent: T3 holds the bytes, one copy per member thread. */
export type RoomAttachment = { type: "image" | "file"; id: string; name: string; mimeType: string; sizeBytes: number };

export type RoomTurnStatus = "queued" | "running" | "done" | "stopped" | "interrupted" | "failed";
export type RoomRun = {
  slug: string;
  runId: string | null;
  /** The wake-up run that produced the published answer. */
  replyRunId?: string;
  /** The exact assistant item published, even if a device has only seen earlier rows. */
  replyItemId?: string;
  delegationTimedOut?: boolean;
  /** The member passed `memberTimeoutMin`; its reply may still arrive, but it opens no wave. */
  late?: boolean;
  /** How this member's part of the turn ended; absent while the turn runs. */
  status?: "replied" | "passed" | "no-reply" | "failed" | "timeout" | "stopped";
  /** A short reason for `failed`, shown as a room line. */
  error?: string;
  /** When the outcome was recorded. */
  at?: string;
};
export type RoomTurn = {
  id: string;
  at: string;
  text: string;
  mentions: string[];
  replyTo: string | null;
  status: RoomTurnStatus;
  runs: RoomRun[];
  /** The files sent with this message; `id` is the pending upload until a member claims its copy. */
  attachments?: RoomAttachment[];
};

export type Room = {
  id: string;
  name: string;
  description: string;
  guidance: string;
  section: string | null;
  pinned: boolean;
  createdAt: string;
  settings: RoomSettings;
  members: RoomMember[];
  /** Members that were removed; their threads are read-only history, never addressed. */
  formerMembers: FormerMember[];
  turns: RoomTurn[];
};

/** What a route needs to validate a member list: the slug and the name the user will type. */
export type BotIdentity = { slug: string; name: string };

export class RoomsError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "RoomsError";
    this.status = status;
  }
}

type RoomsFile = { version: 1; rooms: Room[] };

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const int = (value: unknown, min: number, max: number): number => {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new RoomsError(`must be a whole number between ${min} and ${max}`);
  }
  return parsed;
};

/** Room name: required, trimmed, one line. */
export function normalizeName(value: unknown): string {
  const name = text(value).replace(/\s+/g, " ");
  if (!name) throw new RoomsError("a room needs a name");
  if (name.length > MAX_NAME) throw new RoomsError(`the name is longer than ${MAX_NAME} characters`);
  return name;
}

export function normalizeText(value: unknown, max: number, field: string): string {
  const body = typeof value === "string" ? value.trim() : "";
  if (body.length > max) throw new RoomsError(`${field} is longer than ${max} characters`);
  return body;
}

/**
 * Merges a settings patch over the current settings (or the defaults) and validates the result.
 * `lead` must be one of the member slugs given here.
 */
export function normalizeSettings(patch: unknown, members: string[], current?: RoomSettings): RoomSettings {
  const base: RoomSettings = current ?? { ...DEFAULT_SETTINGS, lead: members[0] ?? "" };
  const input = (patch && typeof patch === "object" ? patch : {}) as Record<string, unknown>;
  const pick = <T,>(key: keyof RoomSettings, allowed: readonly T[], fallback: T): T => {
    const value = input[key];
    if (value === undefined) return current ? (current[key] as T) ?? fallback : fallback;
    if (!allowed.includes(value as T)) throw new RoomsError(`settings.${String(key)} must be one of ${allowed.join(", ")}`);
    return value as T;
  };
  const settings: RoomSettings = {
    mode: pick("mode", ROOM_MODES, base.mode),
    defaultResponder: pick("defaultResponder", RESPONDERS, base.defaultResponder),
    lead: current && input.lead === undefined ? current.lead : String(input.lead ?? base.lead),
    model: input.model === undefined ? base.model : input.model,
    mentionPolicy: pick("mentionPolicy", MENTION_POLICIES, base.mentionPolicy),
    allowCrossMentions: input.allowCrossMentions === undefined ? base.allowCrossMentions : input.allowCrossMentions === true,
    maxWaves: input.maxWaves === undefined ? base.maxWaves : int(input.maxWaves, 1, 5),
    maxReplies: input.maxReplies === undefined ? base.maxReplies : int(input.maxReplies, 1, 20),
    memberTimeoutMin: input.memberTimeoutMin === undefined ? base.memberTimeoutMin : int(input.memberTimeoutMin, 1, 60),
    turnDeadlineMin: input.turnDeadlineMin === undefined ? base.turnDeadlineMin : int(input.turnDeadlineMin, 1, 120),
    notifications: input.notifications === undefined ? base.notifications : input.notifications === true,
  };
  // Removing the lead is a normal edit: the first remaining member takes over instead of
  // failing the whole patch with a rule the caller cannot see.
  if (members.length > 0 && !members.includes(settings.lead)) settings.lead = members[0];
  if (members.length === 0) settings.lead = "";
  return settings;
}

/**
 * Members are Bots, 2 to 8 of them, and their names must be unique inside the room: an `@Name` in
 * the room has to resolve to exactly one member.
 */
export function validateMembers(slugs: unknown, bots: BotIdentity[]): BotIdentity[] {
  if (!Array.isArray(slugs)) throw new RoomsError("members must be a list of Bot slugs");
  const unique = [...new Set(slugs.map((slug) => text(slug)).filter(Boolean))];
  if (unique.length < MIN_MEMBERS) throw new RoomsError(`a room needs at least ${MIN_MEMBERS} members`);
  if (unique.length > MAX_MEMBERS) throw new RoomsError(`a room holds at most ${MAX_MEMBERS} members`);
  const bySlug = new Map(bots.map((bot) => [bot.slug, bot]));
  const resolved: BotIdentity[] = [];
  for (const slug of unique) {
    const bot = bySlug.get(slug);
    if (!bot) throw new RoomsError(`unknown Bot: ${slug}`);
    resolved.push(bot);
  }
  const seen = new Map<string, string>();
  for (const bot of resolved) {
    const key = bot.name.trim().toLowerCase();
    const other = seen.get(key);
    if (other) throw new RoomsError(`two members are called ${bot.name}; a room needs unique names`);
    seen.set(key, bot.slug);
  }
  return resolved;
}

/**
 * Files on a room message. The shapes and limits are T3's own (attachment ids, 255-char names,
 * 100-char mime types, 10 MB per image); the room is stricter about the count and the total because
 * every addressed member claims its own copy.
 */
export function validateAttachments(value: unknown): RoomAttachment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new RoomsError("attachments must be a list");
  if (value.length > MAX_ATTACHMENTS) throw new RoomsError(`a message holds at most ${MAX_ATTACHMENTS} files`);
  const attachments = value.map((item): RoomAttachment => {
    if (!item || typeof item !== "object") throw new RoomsError("an attachment is malformed");
    const { type, id, name, mimeType, sizeBytes } = item as Record<string, unknown>;
    if (type !== "image" && type !== "file") throw new RoomsError("an attachment is neither an image nor a file");
    if (typeof id !== "string" || !id.trim() || id.length > 256) throw new RoomsError("an attachment needs an id");
    if (typeof name !== "string" || !name.trim() || name.length > 255) throw new RoomsError("an attachment needs a name");
    if (typeof mimeType !== "string" || !mimeType.trim() || mimeType.length > 100) throw new RoomsError("an attachment needs a mime type");
    if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_ATTACHMENT_BYTES) {
      throw new RoomsError("an attachment has a size the room cannot relay");
    }
    if (type === "image" && !/^image\//i.test(mimeType)) throw new RoomsError("an image attachment needs an image mime type");
    return { type, id: id.trim(), name: name.trim(), mimeType: mimeType.trim(), sizeBytes };
  });
  if (attachments.reduce((total, attachment) => total + attachment.sizeBytes, 0) > MAX_ATTACHMENTS_BYTES) {
    throw new RoomsError("the files are larger than a room message allows");
  }
  return attachments;
}

/** A member starts `pending`; the launcher fills in its thread and model. */
export function pendingMember(slug: string, name: string, at: string): RoomMember {
  return { slug, name, threadId: null, status: "pending", model: null, runtimeMode: "inherit", lastTurnAt: null, addedAt: at };
}

export type CreateRoomInput = {
  name: unknown;
  description?: unknown;
  guidance?: unknown;
  section?: unknown;
  pinned?: unknown;
  members: BotIdentity[];
  settings?: unknown;
};

/**
 * The rooms file: one writer, serialized, atomic (temp file + rename) and mode 0600.
 * Reads are cached in memory; every write replaces the cache.
 */
export function createRooms({ file, now = () => new Date().toISOString(), newId = () => randomBytes(4).toString("hex"), onChange, db }: {
  file: string;
  now?: () => string;
  newId?: () => string;
  onChange?: () => void;
  db?: ThreebotDb;
}) {
  let cache: RoomsFile | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  function normalized(rooms: Room[]): RoomsFile {
    return {
      version: 1,
      rooms: rooms.map((room) => ({
        ...room,
        members: Array.isArray(room.members) ? room.members : [],
        formerMembers: Array.isArray(room.formerMembers) ? room.formerMembers : [],
        turns: Array.isArray(room.turns) ? room.turns : [],
      })),
    };
  }

  function fromDatabase(db: ThreebotDb): RoomsFile {
    const rows = db.raw.prepare("SELECT data FROM rooms").all() as Array<{ data: string }>;
    const rooms = rows.map((row) => JSON.parse(row.data) as Room).filter((room) => !!room && typeof room.id === "string");
    return normalized(rooms);
  }

  const load = singleFlight(readState);
  async function readState(): Promise<RoomsFile> {
    if (cache) return cache;
    if (db) {
      cache = fromDatabase(db);
      return cache;
    }
    try {
      const raw = JSON.parse(await fs.readFile(file, "utf8")) as Partial<RoomsFile>;
      const rooms = Array.isArray(raw.rooms) ? raw.rooms.filter((room): room is Room => !!room && typeof room.id === "string") : [];
      cache = normalized(rooms);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      cache = { version: 1, rooms: [] };
    }
    return cache;
  }

  async function save(next: RoomsFile, incomingTime?: number): Promise<void> {
    if (db) {
      db.transaction(() => {
        db.recordSnapshotTime("rooms", incomingTime);
        db.raw.prepare("DELETE FROM rooms").run();
        const insert = db.raw.prepare("INSERT INTO rooms (id, name, pinned, data) VALUES (?, ?, ?, ?)");
        for (const room of next.rooms) {
          insert.run(room.id, room.name, room.pinned ? 1 : 0, JSON.stringify(room));
        }
      });
      cache = next;
      if (incomingTime === undefined) onChange?.();
      return;
    }
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, file);
    cache = next;
    onChange?.();
  }

  /** Every mutation runs after the previous one finished, so two writes cannot interleave. */
  function serialize<T>(work: (state: RoomsFile) => Promise<T> | T): Promise<T> {
    const run = queue.then(async () => {
      const state = await load();
      return work(state);
    });
    queue = run.catch(() => {});
    return run;
  }

  // Keep the committed cache visible to readers until save succeeds. Only the edited
  // room needs a deep copy, even when other rooms have long turn histories.
  function editRoom<T>(id: string, work: (next: RoomsFile) => Promise<T>): Promise<T> {
    return serialize((state) => work({
      ...state,
      rooms: state.rooms.map((room) => room.id === id ? clone(room) : room),
    }));
  }

  async function flushSnapshot() {
    if (!db) return;
    const committed = fromDatabase(db);
    await flushStoreSnapshot(db, "rooms", file, committed, !committed.rooms.length);
  }

  const clone = (room: Room): Room => JSON.parse(JSON.stringify(room)) as Room;

  return {
    file,
    flushSnapshot: () => serialize(flushSnapshot),
    reload(writeIncoming?: () => Promise<boolean>) {
      return serialize(async () => {
        if (writeIncoming) {
          await flushSnapshot();
          if (!await writeIncoming()) return false;
        }
        const raw = JSON.parse(await fs.readFile(file, "utf8"));
        if (!Array.isArray(raw?.rooms)) throw new Error("Invalid rooms snapshot");
        const next = normalized(raw.rooms);
        if (db) await save(next, Math.round((await fs.stat(file)).mtimeMs));
        else cache = next;
        return true;
      });
    },
    async list(): Promise<Room[]> {
      const state = await load();
      return state.rooms.map(clone);
    },
    async get(id: string): Promise<Room | null> {
      const state = await load();
      const room = state.rooms.find((candidate) => candidate.id === id);
      return room ? clone(room) : null;
    },
    async find(predicate: (room: Room) => boolean): Promise<Room | null> {
      const state = await load();
      const room = state.rooms.find(predicate);
      return room ? clone(room) : null;
    },
    async create(input: CreateRoomInput): Promise<Room> {
      return serialize((state) => {
        const members = input.members.map((bot) => pendingMember(bot.slug, bot.name, now()));
        const settings = normalizeSettings(input.settings, members.map((member) => member.slug));
        const room: Room = {
          id: newId(),
          name: normalizeName(input.name),
          description: normalizeText(input.description, MAX_DESCRIPTION, "the description"),
          guidance: normalizeText(input.guidance, MAX_GUIDANCE, "the guidance"),
          section: typeof input.section === "string" && input.section.trim() ? input.section.trim().slice(0, 60) : null,
          pinned: input.pinned === true,
          createdAt: now(),
          settings,
          members,
          formerMembers: [],
          turns: [],
        };
        if (state.rooms.some((candidate) => candidate.name.toLowerCase() === room.name.toLowerCase())) {
          throw new RoomsError("a room with that name already exists", 409);
        }
        return save({ ...state, rooms: [...state.rooms, room] }).then(() => clone(room));
      });
    },
    /** Applies a partial update; `members` replaces the member list (threads are kept). */
    async update(id: string, patch: Record<string, unknown>): Promise<Room> {
      return serialize(async (state) => {
        const current = state.rooms.find((candidate) => candidate.id === id);
        if (!current) throw new RoomsError("no such room", 404);
        // Work on a copy: a patch that fails validation halfway must leave the cached room as it was.
        const room = clone(current);
        if (patch.name !== undefined) {
          const name = normalizeName(patch.name);
          if (state.rooms.some((candidate) => candidate.id !== id && candidate.name.toLowerCase() === name.toLowerCase())) {
            throw new RoomsError("a room with that name already exists", 409);
          }
          room.name = name;
        }
        if (patch.description !== undefined) room.description = normalizeText(patch.description, MAX_DESCRIPTION, "the description");
        if (patch.guidance !== undefined) room.guidance = normalizeText(patch.guidance, MAX_GUIDANCE, "the guidance");
        if (patch.section !== undefined) room.section = typeof patch.section === "string" && patch.section.trim() ? patch.section.trim().slice(0, 60) : null;
        if (patch.pinned !== undefined) room.pinned = patch.pinned === true;
        if (Array.isArray(patch.members)) {
          // The route passes validated `{slug, name}` pairs; a direct store caller may pass slugs.
          const identities: BotIdentity[] = [];
          const seen = new Set<string>();
          for (const item of patch.members) {
            const candidate = item && typeof item === "object" ? item as { slug?: unknown; name?: unknown } : null;
            const slug = text(candidate ? candidate.slug : item);
            if (!slug || seen.has(slug)) continue;
            seen.add(slug);
            identities.push({ slug, name: text(candidate?.name) || slug });
          }
          const currentBySlug = new Map(room.members.map((member) => [member.slug, member]));
          const formerBySlug = new Map(room.formerMembers.map((member) => [member.slug, member]));
          const next: RoomMember[] = [];
          for (const bot of identities) {
            const current = currentBySlug.get(bot.slug);
            if (current) {
              next.push({ ...current, name: bot.name });
              continue;
            }
            const former = formerBySlug.get(bot.slug);
            if (former) {
              // Re-adding a removed member keeps its thread and history instead of launching a second one.
              const { removedAt: _removedAt, ...member } = former;
              next.push({ ...member, name: bot.name, status: member.threadId ? "ready" : "pending" });
              continue;
            }
            next.push(pendingMember(bot.slug, bot.name, now()));
          }
          const kept = new Set(identities.map((bot) => bot.slug));
          const removed = room.members
            .filter((member) => !kept.has(member.slug))
            .map((member) => ({ ...member, name: member.name ?? member.slug, removedAt: now() }));
          room.formerMembers = [...room.formerMembers.filter((member) => !kept.has(member.slug)), ...removed];
          room.members = next;
        }
        room.settings = normalizeSettings(patch.settings, room.members.map((member) => member.slug), room.settings);
        await save({ ...state, rooms: state.rooms.map((candidate) => (candidate.id === id ? room : candidate)) });
        return clone(room);
      });
    },
    async remove(id: string): Promise<void> {
      return serialize(async (state) => {
        const index = state.rooms.findIndex((room) => room.id === id);
        if (index < 0) throw new RoomsError("no such room", 404);
        await save({ ...state, rooms: state.rooms.toSpliced(index, 1) });
      });
    },
    /** Stores one member's resolved launch (thread id, mode, model) and status. */
    async setMember(id: string, slug: string, patch: Partial<RoomMember> | ((current: Readonly<RoomMember>) => Partial<RoomMember> | null)): Promise<Room> {
      return editRoom(id, async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        if (!room) throw new RoomsError("no such room", 404);
        const member = room.members.find((candidate) => candidate.slug === slug);
        if (!member) throw new RoomsError("no such member", 404);
        // Decide against the committed member inside the write queue. Two launchers can
        // observe the same pending member before either one reserves its command.
        const changes = typeof patch === "function" ? patch(member) : patch;
        if (!changes) return room;
        Object.assign(member, changes);
        await save(state);
        return clone(room);
      });
    },
    /** Make room for a new message by pruning only finished turns. */
    async appendTurn(id: string, turn: RoomTurn): Promise<Room> {
      return editRoom(id, async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        if (!room) throw new RoomsError("no such room", 404);
        // The engine looks up queued turns by ID when it dispatches them.
        while (room.turns.length >= MAX_TURNS) {
          const oldest = room.turns.findIndex((item) => item.status !== "running" && item.status !== "queued");
          if (oldest < 0) throw new RoomsError("The room queue is full. Try again after a message finishes.", 409);
          room.turns.splice(oldest, 1);
        }
        // Stored as a copy: the caller keeps its own snapshot of the turn it just started.
        room.turns.push(JSON.parse(JSON.stringify(turn)) as RoomTurn);
        await save(state);
        return clone(room);
      });
    },
    /** A fresh start: the room keeps its settings and members but forgets every message it showed. */
    async clearTurns(id: string): Promise<Room> {
      return editRoom(id, async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        if (!room) throw new RoomsError("no such room", 404);
        room.turns = [];
        // Every member starts from zero: the next prompt carries the whole (new) index.
        for (const member of room.members) member.lastTurnAt = null;
        await save(state);
        return clone(room);
      });
    },
    /** Record the dispatch run as it starts, then persist its outcome as soon as it settles. */
    async setTurnRun(id: string, turnId: string, part: RoomRun): Promise<void> {
      return editRoom(id, async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        const turn = room?.turns.find((candidate) => candidate.id === turnId);
        if (!turn) return;
        // Roundtables can dispatch the same member more than once.
        const entry = turn.runs.find((candidate) => candidate.slug === part.slug && candidate.runId === part.runId);
        if (entry) Object.assign(entry, part);
        else turn.runs.push({ ...part });
        await save(state);
      });
    },
    async patchTurn(id: string, turnId: string, patch: Partial<RoomTurn>): Promise<Room | null> {
      return editRoom(id, async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        if (!room) return null;
        const turn = room.turns.find((candidate) => candidate.id === turnId);
        if (!turn) return null;
        Object.assign(turn, patch);
        await save(state);
        return clone(room);
      });
    },
    /** Queued messages that never started when the room was stopped. */
    async stopQueued(id: string): Promise<Room | null> {
      return editRoom(id, async (state) => {
        const room = state.rooms.find((candidate) => candidate.id === id);
        if (!room) return null;
        let changed = false;
        for (const turn of room.turns) {
          if (turn.status !== "queued") continue;
          turn.status = "stopped";
          changed = true;
        }
        if (changed) await save(state);
        return changed ? clone(room) : null;
      });
    },
    /** A turn that was running or queued when the gateway stopped is finished for good: it does not resume. */
    async interruptRunning(): Promise<string[]> {
      return serialize(async (state) => {
        const interrupted: string[] = [];
        const rooms = state.rooms.map((room) => {
          const turns = room.turns.map((turn) => {
            if (turn.status !== "running" && turn.status !== "queued") return turn;
            interrupted.push(`${room.id}/${turn.id}`);
            return { ...turn, status: "interrupted" as const };
          });
          return { ...room, turns };
        });
        if (interrupted.length > 0) await save({ ...state, rooms });
        return interrupted;
      });
    },
  };
}

export type RoomsStore = ReturnType<typeof createRooms>;
