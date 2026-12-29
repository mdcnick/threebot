import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Pencil, RefreshCw, Sparkles, TriangleAlert } from "lucide-react";
import { Pill, Spinner } from "./ui";
import { RichMarkdown } from "./RichMarkdown";
import { selectThread, setDetailsOpen, toast, useApp } from "../store";
import { appendPrompt } from "../lib/chatDrafts";
import { memoryApi, type MemoryFile, type MemoryFiles, type TidyFrequency } from "../lib/memory";
import { measureMemorySnapshot, type MemoryProximity, type MemoryScope, type MemorySnapshotStats, type MemoryTruncation } from "../../../shared/memory-snapshot.mts";
import { findTidyTask, tidyScheduleText, tidyScheduleTime, tidyState } from "../lib/memoryTidy";
import { saveRoutineModel, setRoutineModel } from "../lib/routines";
import { modelSelectionsEqual } from "../lib/botModel";
import { threadKey } from "../lib/t3";
import { useScopedModelLabelData } from "../lib/useModelPickerData";
import { ModelPicker, modelDisplayName, savedModelNote } from "./ModelPicker";
import { useT } from "../i18n";
import { ExternalMemoryCard } from "./MemoryExternal";
import { InstructionsSizeWarning } from "./InstructionsSizeWarning";
import type { Bot, ModelSelection } from "../lib/types";

// While no one is editing, the tab picks up the Bot's own edits on this beat.
const REFRESH_MS = 5_000;

/** Details › Memory: the Bot's memory file and the shared one, as Markdown that both of you edit. */
export function MemoryTab({ bot }: { bot: Bot }) {
  const t = useT();
  const [files, setFiles] = useState<MemoryFiles | null>(null);
  const [error, setError] = useState("");
  const [notes, setNotes] = useState<string[]>([]);
  const [notesError, setNotesError] = useState("");
  const [editing, setEditing] = useState<MemoryScope | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  // A reply for a Bot that is no longer shown must not land under the one that is.
  const shownSlug = useRef(bot.slug);
  shownSlug.current = bot.slug;

  const load = useCallback(async (quiet = false) => {
    const slug = bot.slug;
    try {
      const next = await memoryApi.get(slug);
      if (shownSlug.current !== slug) return;
      setFiles(next);
      setError("");
    } catch (cause) {
      if (!quiet && shownSlug.current === slug) setError(cause instanceof Error ? cause.message : "Couldn't load memory");
    }
    try {
      const next = await memoryApi.notes(slug);
      if (shownSlug.current === slug) { setNotes(next); setNotesError(""); }
    } catch (cause) {
      if (!quiet && shownSlug.current === slug) setNotesError(cause instanceof Error ? cause.message : "Couldn't load topic notes");
    }
  }, [bot.slug]);

  useEffect(() => {
    setFiles(null);
    setNotes([]);
    setNotesError("");
    setEditing(null);
    setError("");
    void load();
    const timer = setInterval(() => { if (!editingRef.current && document.visibilityState === "visible") void load(true); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const tidy = () => {
    if (!bot.mainThreadId) { toast("This Bot has no main conversation yet."); return; }
    appendPrompt(bot, files?.tidyPrompt || "Tidy your memory file: merge duplicates, group related lines under headings, and remove anything stale or contradictory. Tell me what you changed.");
    selectThread(bot, bot.mainThreadId);
    setDetailsOpen(false);
  };

  const tasks = useApp((s) => s.tasks);
  const threads = useApp((s) => s.threads);
  const routine = useMemo(() => findTidyTask(bot, tasks), [bot, tasks]);
  const frequency = tidyState(routine);
  const [tidyBusy, setTidyBusy] = useState<TidyFrequency | null>(null);
  const [modelBusy, setModelBusy] = useState(false);
  const owner = routine?.environmentId === "local" ? undefined : routine?.environmentId;
  const tidyThread = routine?.threadId ? threadKey({ threadId: routine.threadId, environmentId: owner }) : null;
  // What the loaded conversation runs on; until then the row falls back to the stored model.
  const tidyRunning = tidyThread ? threads[tidyThread]?.modelSelection : undefined;
  const tidyModel = tidyRunning ?? routine?.modelSelection ?? null;
  // The routine's machine names its models: a linked machine's accounts aren't this one's.
  const tidyModelData = useScopedModelLabelData({ environmentId: owner, watch: true });
  const { providers: tidyProviders } = tidyModelData;
  const tidySavedNote = savedModelNote(routine?.modelSelection, tidyRunning, tidyModelData, t);
  const changeTidyModel = async (selection: ModelSelection) => {
    // Both save the whole task; one at a time, so neither restores what the other just changed.
    if (!routine || modelBusy || tidyBusy) return;
    setModelBusy(true);
    try {
      await (modelSelectionsEqual(selection, tidyRunning) ? saveRoutineModel(routine, selection) : setRoutineModel(routine, bot, selection));
      toast(`Tidy runs on ${modelDisplayName(selection, tidyProviders)}.`);
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : "Couldn't change the tidy model");
    } finally { setModelBusy(false); }
  };
  const changeTidy = async (next: TidyFrequency) => {
    if (tidyBusy || modelBusy) return;
    setTidyBusy(next);
    try {
      const result = await memoryApi.tidy(bot.slug, next);
      const time = tidyScheduleTime(result.task?.schedule);
      toast(
        next === "off"
          ? "Automatic tidy off"
          : next === "weekly"
            ? (time ? `Tidying every Monday at ${time}` : "Tidying every Monday")
            : (time ? `Tidying every night at ${time}` : "Tidying every night"),
      );
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : "Couldn't change the tidy schedule");
    } finally { setTidyBusy(null); }
  };

  if (!files && !error) return <div className="grid h-32 place-items-center text-muted"><Spinner /></div>;
  if (!files) return <div role="alert" className="rounded-xl border border-line p-3 text-[13px] text-danger">Couldn't load memory: {error} <button className="ml-2 inline-flex min-h-11 items-center px-2 underline focus-visible:outline-2" onClick={() => void load()}>Retry</button></div>;

  return (
    <div className="memory-pane">
      <div className="mb-1 flex items-center gap-2">
        <h2 className="pane-title text-[18px] font-medium">Memory</h2>
        <Pill variant="soft" onClick={() => void load()} className="ml-auto h-8" aria-label="Refresh memory" title="Refresh"><RefreshCw size={13} /></Pill>
      </div>
      <p className="mb-4 text-[12.5px] leading-relaxed text-muted">What {bot.name} remembers between sessions. It edits these files as it learns, and so can you. New sessions automatically load the beginning of these files, up to a limit.</p>
      {error && <div role="alert" className="mb-3 rounded-xl border border-line p-3 text-[13px] text-danger">Couldn't refresh memory: {error}</div>}
      {files.instructionsSize && <InstructionsSizeWarning botName={bot.name} {...files.instructionsSize} fix={`Tidy ${bot.name}’s memory below, or shorten its instructions in the Instructions tab.`} />}

      <MemoryFileCard
        key={`${bot.slug}:bot`}
        title={bot.name}
        file={files.bot}
        empty={`Nothing yet. ${bot.name} adds things here as it learns them, or write them yourself.`}
        editing={editing === "bot"}
        locked={editing === "shared"}
        scope="bot"
        onEdit={(on) => setEditing(on ? "bot" : null)}
        onSave={(text, expectedRevision) => memoryApi.save({ slug: bot.slug, scope: "bot", text, expectedRevision })}
        onSaved={() => void load(true)}
        botName={bot.name}
      />

      {(notes.length > 0 || notesError) && <section aria-label="Topic notes" className="mb-5">
        <h3 className="mb-1.5 px-1 text-[12.5px] text-muted">Topic notes</h3>
        {notesError && <div role="alert" className="text-[12.5px] text-danger">Couldn't load topic notes: {notesError} <button className="inline-flex min-h-11 items-center px-2 underline focus-visible:outline-2" onClick={() => void load()}>Retry</button></div>}
        {notes.length > 0 && <div className="divide-y divide-line rounded-xl border border-line bg-card px-3.5">
          {notes.map((name) => <TopicNote key={`${bot.slug}:${name}`} slug={bot.slug} name={name} />)}
        </div>}
      </section>}
      <MemoryFileCard
        key={`${bot.slug}:shared`}
        title="Shared by all Bots"
        file={files.shared}
        empty="Nothing shared yet. Facts every Bot should know go here: your name, time zone, key people."
        editing={editing === "shared"}
        locked={editing === "bot"}
        scope="shared"
        onEdit={(on) => setEditing(on ? "shared" : null)}
        onSave={(text, expectedRevision) => memoryApi.save({ slug: bot.slug, scope: "shared", text, expectedRevision })}
        onSaved={() => void load(true)}
        botName={bot.name}
      />

      <ExternalMemoryCard bot={{ slug: bot.slug, name: bot.name }} />

      <div className="memory-tidy mt-1 rounded-xl border border-line bg-card p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-[13px]">Tidy now</div>
            <div className="text-[12px] text-muted">Ask {bot.name} to clean up the files above.</div>
          </div>
          <Pill variant="soft" onClick={tidy}><Sparkles size={13} aria-hidden="true" /> Ask {bot.name} to tidy</Pill>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px]">Tidy automatically</div>
            <div className="text-[12px] text-muted">{tidyScheduleText(frequency, routine)}{frequency !== "off" && frequency !== "custom" && " · in its own conversation"}</div>
          </div>
          <div role="radiogroup" aria-label="Tidy frequency" className="flex items-center gap-1.5">
            {(["off", "weekly", "nightly"] as const).map((value) => (
              <Pill key={value} role="radio" aria-checked={frequency === value} variant={frequency === value ? "primary" : "soft"} disabled={Boolean(tidyBusy) || !bot.mainThreadId} onClick={() => void changeTidy(value)} title={!bot.mainThreadId ? "This Bot has no main conversation yet" : undefined}>
                {value === "off" ? "Off" : value === "weekly" ? "Weekly" : "Nightly"}
              </Pill>
            ))}
          </div>
        </div>
        {routine && <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-line pt-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px]">Tidy model</div>
            <p id="tidy-model-note" className="text-[12px] text-muted">Runs in its own conversation on this model.</p>
          </div>
          <ModelPicker environmentId={owner} value={tidyModel} onChange={(selection) => void changeTidyModel(selection)} onRepick={tidyRunning && tidySavedNote ? () => void changeTidyModel(tidyRunning) : undefined} triggerClassName="min-h-11" describedBy={`tidy-model-note${tidySavedNote && " tidy-saved-model"}`} title="Tidy model" />
          {tidySavedNote && <p id="tidy-saved-model" className="basis-full break-words text-[12px] text-muted">{tidySavedNote}</p>}
        </div>}
        {routine?.threadId && <button type="button" aria-label={`View tidy runs for ${bot.name}`} className="mt-2 text-[12px] text-fg underline underline-offset-2" onClick={() => { selectThread(bot, routine.threadId!); setDetailsOpen(false); }}>View runs</button>}
      </div>
    </div>
  );
}

function TopicNote({ slug, name }: { slug: string; name: string }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const details = useRef<HTMLDetailsElement>(null);
  const load = async () => {
    setLoading(true); setError("");
    try {
      const next = await memoryApi.note(slug, name);
      // A reply that lands after the note was closed is dropped, so reopening fetches it fresh.
      if (details.current?.open) setText(next);
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn't load note"); }
    finally { setLoading(false); }
  };
  return <details ref={details} className="py-2 text-[13px]" onToggle={(event) => { if (!event.currentTarget.open) setText(null); else if (text === null && !loading && !error) void load(); }}>
    <summary className="flex min-h-11 cursor-pointer items-center break-words focus-visible:outline-2 focus-visible:outline-offset-2">{name}</summary>
    {loading && <p role="status" className="mt-2 text-muted">Loading…</p>}
    {error && <p role="alert" className="mt-2 text-danger">Couldn't load note: {error} <button className="inline-flex min-h-11 items-center px-2 underline focus-visible:outline-2" onClick={() => void load()}>Retry</button></p>}
    {text !== null && <div className="md mt-2 break-words text-[13.5px] leading-[21px]"><RichMarkdown>{text}</RichMarkdown></div>}
  </details>;
}

function MemoryFileCard({ title, file, empty, editing, locked, scope, onEdit, onSave, onSaved, botName }: {
  title: string;
  file: MemoryFile;
  empty: string;
  editing: boolean;
  /** The other file is open in the editor; one draft at a time, so neither is lost. */
  locked: boolean;
  scope: MemoryScope;
  onEdit: (on: boolean) => void;
  onSave: (text: string, expectedRevision: string) => ReturnType<typeof memoryApi.save>;
  onSaved: () => void;
  botName: string;
}) {
  const [draft, setDraft] = useState("");
  const [base, setBase] = useState(file.revision);
  const [conflict, setConflict] = useState<{ revision: string; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const meterId = useId();
  const noticeId = useId();
  // The server measures the saved file; a draft is measured here, with the same code a new session uses.
  const stats = useMemo(
    () => editing ? measureMemorySnapshot(draft, scope) : (file.snapshot ?? measureMemorySnapshot(file.text, scope)),
    [editing, draft, file.text, file.snapshot, scope],
  );
  const state = snapshotStateOf(stats);
  const [announcement, setAnnouncement] = useState("");
  const announced = useRef<SnapshotState>(state);
  useEffect(() => {
    // Only a change of state is announced: the numbers move on every keystroke and would flood it.
    if (!editing) { announced.current = state; setAnnouncement(""); return; }
    if (announced.current === state) return;
    announced.current = state;
    setAnnouncement(SNAPSHOT_ANNOUNCEMENTS[state]);
  }, [editing, state]);
  // The textarea's height follows its lines, but stops counting at the cap: a long draft is not split
  // on every keystroke.
  const rows = useMemo(() => {
    let breaks = 0;
    for (let index = 0; index < draft.length && breaks < 23; index++) if (draft.charCodeAt(index) === 10) breaks += 1;
    return Math.min(24, Math.max(8, breaks + 2));
  }, [draft]);

  const start = () => { setDraft(file.text); setBase(file.revision); setConflict(null); onEdit(true); };
  const cancel = () => { setConflict(null); onEdit(false); };
  const save = async (revision = base) => {
    if (saving) return;
    setSaving(true);
    try {
      const result = await onSave(draft, revision);
      if (result.ok) { setConflict(null); onEdit(false); onSaved(); toast("Memory saved"); return; }
      setConflict({ revision: result.revision, text: result.text });
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : "Couldn't save memory");
    } finally {
      setSaving(false);
    }
  };
  const useTheirs = () => { if (!conflict) return; setDraft(conflict.text); setBase(conflict.revision); setConflict(null); };

  return <section className="mb-5" aria-label={title}>
    <div className="mb-1.5 flex items-center gap-2 px-1">
      <span className="min-w-0 flex-1 truncate text-[12.5px] text-muted">{title} · <span className="font-mono text-[11.5px]">{file.path}</span></span>
      {!editing && <Pill variant="soft" className="h-7 px-2.5 text-[12px]" disabled={locked} title={locked ? "Save or cancel the other file first" : undefined} onClick={start}><Pencil size={12} /> Edit</Pill>}
    </div>
    {editing ? <div className="rounded-xl border border-line bg-card p-2">
      {stats.truncated && <div id={noticeId} className="mx-1 mb-2 rounded-xl border border-line bg-elevated px-3 py-2.5 text-[12.5px] leading-relaxed text-fg">
        <p className="font-medium"><TriangleAlert size={13} className="mr-1.5 inline-block align-[-2px] text-attention" aria-hidden="true" />Draft exceeds the session limit</p>
        <p className="mt-1">Some of this draft won't load automatically in new sessions if saved. The saved file hasn't changed. {truncationCause(stats.truncatedBy)}</p>
      </div>}
      <textarea
        aria-label={`Edit ${title} memory`}
        aria-describedby={stats.truncated || stats.nearLimit !== "none" ? `${meterId} ${noticeId}` : meterId}
        className="memory-editor block w-full resize-y rounded-lg bg-transparent p-2 font-mono text-[12.5px] leading-[20px] outline-none"
        value={draft}
        readOnly={saving}
        rows={rows}
        autoFocus
        spellCheck
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && (event.key === "s" || event.key === "Enter")) { event.preventDefault(); void save(); }
        }}
      />
      {conflict && <div role="alert" className="mx-1 mt-2 rounded-lg border border-line bg-elevated p-2.5 text-[12.5px]">
        {botName} changed this file while you were editing.
        <div className="mt-2 flex flex-wrap gap-2">
          <Pill variant="soft" className="h-7 text-[12px]" disabled={saving} onClick={() => void save(conflict.revision)}>Save mine over it</Pill>
          <Pill variant="soft" className="h-7 text-[12px]" disabled={saving} onClick={useTheirs}>Load theirs</Pill>
        </div>
      </div>}
      <p id={meterId} className="mt-2 px-1 text-[12px] leading-relaxed text-muted">{meterText(stats, true)}</p>
      {!stats.truncated && stats.nearLimit !== "none" && <p id={noticeId} className="px-1 text-[12px] leading-relaxed text-attention">
        <TriangleAlert size={12} className="mr-1 inline-block align-[-2px]" aria-hidden="true" />{proximityText(stats.nearLimit, true)}
      </p>}
      <span role="status" aria-live="polite" className="sr-only">{announcement}</span>
      <div className="mt-2 flex items-center gap-2 px-1">
        <span className="mr-auto text-[11.5px] text-muted">Markdown · ⌘S to save</span>
        <Pill variant="soft" className="h-7 text-[12px]" disabled={saving} onClick={cancel}>Cancel</Pill>
        <Pill className="h-7 text-[12px]" disabled={saving || draft === file.text && !conflict} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Pill>
      </div>
    </div> : <>
      <p className="mb-2 px-1 text-[12px] leading-relaxed text-muted">{meterText(stats, false)}</p>
      {!stats.truncated && stats.nearLimit !== "none" && <p className="mb-2 px-1 text-[12px] leading-relaxed text-attention">
        <TriangleAlert size={12} className="mr-1 inline-block align-[-2px]" aria-hidden="true" />{proximityText(stats.nearLimit, false)}
      </p>}
      {stats.truncated && <div className="mb-2 rounded-xl border border-line bg-elevated px-3 py-2.5 text-[12.5px] leading-relaxed text-fg">
        <p className="font-medium"><TriangleAlert size={13} className="mr-1.5 inline-block align-[-2px] text-attention" aria-hidden="true" />Memory exceeds the session limit</p>
        <p className="mt-1">{scope === "shared"
          ? `Some shared memory won't load automatically in new sessions for any Bot. The full file is still saved. ${truncationCause(stats.truncatedBy)} Edit it to make it shorter.`
          : `Some of this memory won't load automatically in new sessions. The full file is still saved. ${truncationCause(stats.truncatedBy)} Edit it to make it shorter, or use Ask ${botName} to tidy below.`}</p>
      </div>}
      {file.text.trim()
        ? <div className="memory-view md rounded-xl border border-line bg-card px-3.5 py-3 text-[13.5px] leading-[21px] break-words"><RichMarkdown>{file.text}</RichMarkdown></div>
        : <button type="button" onClick={start} disabled={locked} className="w-full rounded-xl border border-dashed border-line px-3 py-2.5 text-left text-[12.5px] text-muted hover:bg-hover disabled:cursor-default disabled:hover:bg-transparent">{empty}</button>}
    </>}
  </section>;
}

/** Numbers in the meter are en-US, whatever locale the machine reports. */
const numbers = new Intl.NumberFormat("en-US");

const SNAPSHOT_ANNOUNCEMENTS = {
  ok: "Draft fits within the automatic loading limit.",
  near: "Draft is approaching the automatic loading limit.",
  truncated: "Draft exceeds the automatic loading limit, so only part of it loads in new sessions.",
} as const;

type SnapshotState = keyof typeof SNAPSHOT_ANNOUNCEMENTS;

function snapshotStateOf(stats: MemorySnapshotStats): SnapshotState {
  return stats.truncated ? "truncated" : stats.nearLimit === "none" ? "ok" : "near";
}

function meterText(stats: MemorySnapshotStats, draft: boolean): string {
  return `${draft ? "Draft · " : ""}Auto-loaded in new sessions · ${numbers.format(stats.lines)} / ${numbers.format(stats.maxLines)} lines · ${numbers.format(stats.chars)} / ${numbers.format(stats.maxChars)} characters`;
}

function proximityText(proximity: MemoryProximity, draft: boolean): string {
  const whose = draft ? "this draft" : "this memory";
  if (proximity === "both") return `Approaching the automatic loading limits for lines and characters. Consider tidying ${whose}.`;
  if (proximity === "lines") return `Approaching the automatic loading limit for lines. Consider tidying ${whose}.`;
  return `Approaching the automatic loading limit for characters. Consider tidying ${whose}.`;
}

function truncationCause(truncatedBy: MemoryTruncation): string {
  if (truncatedBy === "lines") return "The line limit is reached.";
  if (truncatedBy === "chars") return "The character limit is reached.";
  if (truncatedBy === "both") return "Both limits are reached.";
  return "The next line doesn't fit within the character limit.";
}
