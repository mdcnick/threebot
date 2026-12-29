// The Memory tab as the app sees it: a Bot's `memory/MEMORY.md` and the shared memory file,
// whole, as plain text. Saves carry the revision they started from, so they never silently
// replace an edit the Bot made in the meantime.

import type { MemoryScope, MemorySnapshotStats } from "../../../shared/memory-snapshot.mts";
import type { InstructionPart } from "./instructions";

export type { MemoryScope };

/** `snapshot` is what a new session loads of this file; an older gateway doesn't send it. */
export type MemoryFile = { path: string; text: string; revision: string; snapshot?: MemorySnapshotStats };

/** The instructions file new sessions read, which holds a copy of memory; an older gateway doesn't send it. */
export type InstructionsSize = { file: string; bytes: number; warnAt: number; cutAt?: number; clipped?: InstructionPart[] };

export type MemoryFiles = { bot: MemoryFile; shared: MemoryFile; tidyPrompt: string; instructionsSize?: InstructionsSize };

export type TidyFrequency = "off" | "weekly" | "nightly";
export type TidyResult = { frequency: TidyFrequency; task: { id: string; enabled: boolean; threadId: string | null; schedule: unknown } | null };

export type MemorySaveResult =
  | { ok: true; revision: string }
  | { ok: false; code: "conflict"; message: string; revision: string; text: string };

async function request<T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(path, { ...init, headers: init.body ? { "content-type": "application/json" } : undefined, cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  // A conflict is an answer the tab handles, not a failure.
  if (!res.ok && res.status !== 409) throw Object.assign(new Error(body?.message ?? body?.error ?? `HTTP ${res.status}`), { body });
  return { status: res.status, body: body as T };
}

export const memoryApi = {
  get: async (slug: string) => (await request<MemoryFiles>(`/api/memory?slug=${encodeURIComponent(slug)}`)).body,
  notes: async (slug: string) => (await request<{ notes: string[] }>(`/api/bots/${encodeURIComponent(slug)}/memory/notes`)).body.notes,
  note: async (slug: string, name: string) => (await request<{ name: string; text: string }>(`/api/bots/${encodeURIComponent(slug)}/memory/notes/${encodeURIComponent(name)}`)).body.text,
  save: async (input: { slug: string; scope: MemoryScope; text: string; expectedRevision: string }) =>
    (await request<MemorySaveResult>("/api/memory", { method: "PUT", body: JSON.stringify(input) })).body,
  tidy: async (slug: string, frequency: TidyFrequency) => {
    const result = await request<TidyResult & { error?: string }>("/api/memory/tidy", { method: "POST", body: JSON.stringify({ slug, frequency }) });
    if (result.status !== 200) throw new Error(result.body?.error ?? "Couldn't change the tidy schedule");
    return result.body;
  },
};

/** External memory retain, as the Memory tab sees it: the provider settings, this Bot's switch, and the exact call. */
export type ExternalMemorySettings = import("../../../shared/external-memory.mts").ExternalMemorySettings;
export type ExternalMemoryPreview = {
  transport: "http-webhook" | "mcp";
  method: "POST";
  url: string;
  headers: Record<string, string>;
  tool?: string;
  arguments?: Record<string, string>;
  body?: unknown;
  note: string;
};
export type ExternalMemoryBotState = {
  slug: string; name: string; enabled: boolean; autoRetain: boolean; namespace: string;
  /** False once the machine-wide destination changed since this Bot's owner confirmed it (paused). */
  approved: boolean;
};
export type ExternalMemoryState = {
  settings: ExternalMemorySettings;
  /** The endpoint keeps each Bot apart in its own path, so no namespace argument is needed. */
  carriesNamespace?: boolean;
  credentials: { id: string; title: string }[];
  bot: ExternalMemoryBotState | null;
  enabledBots: { slug: string; namespace: string }[];
};
export type RetainTool = { name: string; description: string; arguments: { name: string; type: string; required: boolean }[] };

async function externalMemoryRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: init.body ? { "content-type": "application/json" } : undefined, cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body?.error ?? body?.message ?? `HTTP ${res.status}`), { status: res.status });
  return body as T;
}

export const externalMemoryApi = {
  get: (slug: string) => externalMemoryRequest<ExternalMemoryState>(`/api/memory/external?slug=${encodeURIComponent(slug)}`),
  save: (settings: ExternalMemorySettings) =>
    externalMemoryRequest<{ settings: ExternalMemorySettings }>("/api/memory/external", { method: "PUT", body: JSON.stringify({ settings }) }).then((body) => body.settings),
  /** The call itself, plus the identifier a confirmation must quote back. */
  preview: (slug: string) => externalMemoryRequest<{ preview: ExternalMemoryPreview; confirmation: string }>("/api/memory/external/preview", { method: "POST", body: JSON.stringify({ slug }) }),
  /** Discovery reads the endpoint named in the saved settings: a token never goes to a URL from the page. */
  tools: () => externalMemoryRequest<{ tools: RetainTool[]; suggestion: { tool: string; textArgument: string } | null }>("/api/memory/external/tools"),
  setBot: (slug: string, input: { enabled: boolean; namespace?: string; autoRetain?: boolean; confirm?: boolean; confirmation?: string }) =>
    externalMemoryRequest<{ bot: ExternalMemoryBotState }>(`/api/bots/${encodeURIComponent(slug)}/external-memory`, { method: "PUT", body: JSON.stringify(input) }).then((body) => body.bot),
};
