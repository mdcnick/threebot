import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { ChevronDown, Trash2 } from "lucide-react";
import { Avatar } from "./Avatar";
import { Modal, Pill, Spinner, Switch } from "./ui";
import { createRoom, openDialog, removeRoom, saveRoom, saveSettings, showRoom, toast, useApp } from "../store";
import { DEFAULT_ROOM_SETTINGS, fetchRoom, type RoomSettings, type RoomView } from "../lib/rooms";
import { ModelPicker } from "./ModelPicker";
import { availableSections } from "../lib/sections";
import { useT } from "../i18n";

/** Create or edit a room. Errors from the API stay in the dialog until the next attempt. */
export function RoomDialog({ roomId }: { roomId?: string }) {
  const t = useT();
  const close = () => openDialog(null);
  const [room, setRoom] = useState<RoomView | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!roomId) return;
    let alive = true;
    fetchRoom(roomId)
      .then((loaded) => { if (alive) setRoom(loaded); })
      .catch((cause) => { if (alive) setError(cause instanceof Error ? cause.message : t("rooms.dialog.loadError")); });
    return () => { alive = false; };
  }, [roomId, t]);

  if (roomId && !room) {
    return (
      <Modal onClose={close} title={t("rooms.dialog.fallbackTitle")} className="w-[520px] max-w-full">
        <div className="grid min-h-32 place-items-center p-5">
          {error ? <p role="alert" className="text-[13px] text-danger">{error}</p> : <Spinner size={18} />}
        </div>
      </Modal>
    );
  }

  return <RoomForm initial={room} onClose={close} />;
}

function RoomForm({ initial, onClose }: { initial: RoomView | null; onClose: () => void }) {
  const t = useT();
  const bots = useApp((s) => s.bots);
  const providers = useApp((s) => s.providers);
  const editing = !!initial;
  // Opening a soft keyboard over a full-screen sheet hides the form the user just opened.
  const touch = useMemo(() => window.matchMedia("(pointer: coarse)").matches, []);

  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [guidance, setGuidance] = useState(initial?.guidance ?? "");
  const [pinned, setPinned] = useState(initial?.pinned ?? false);
  const [sectionChoice, setSectionChoice] = useState(initial?.section ?? "");
  const [newSection, setNewSection] = useState("");
  const appSettings = useApp((s) => s.settings);
  const rooms = useApp((s) => s.rooms);
  // A member whose Bot was deleted (or can't join) leaves the room when it is saved.
  const [members, setMembers] = useState<string[]>(initial?.members.map((member) => member.slug).filter((slug) => bots[slug] && !bots[slug].adopted) ?? []);
  const [settings, setSettings] = useState<RoomSettings>({ ...DEFAULT_ROOM_SETTINGS, ...(initial?.settings ?? {}), lead: initial?.settings?.lead ?? initial?.members[0]?.slug ?? "" });
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [error, setError] = useState("");

  const update = (patch: Partial<RoomSettings>) => setSettings((current) => ({ ...current, ...patch }));
  const candidates = useMemo(() => Object.values(bots).filter((bot) => !bot.adopted).sort((a, b) => a.name.localeCompare(b.name)), [bots]);

  const toggleMember = (slug: string) => {
    if (members.includes(slug)) {
      const next = members.filter((member) => member !== slug);
      setMembers(next);
      if (settings.lead === slug) update({ lead: next[0] ?? "" });
      return;
    }
    if (members.length >= 8) return;
    setMembers([...members, slug]);
    if (!settings.lead) update({ lead: slug });
  };

  const save = async () => {
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) { setError(t("rooms.dialog.nameRequired")); return; }
    if (members.length < 2 || members.length > 8) { setError(t("rooms.dialog.memberCountError")); return; }
    if (guidance.length > 2000) { setError(t("rooms.dialog.guidanceTooLong")); return; }
    const clean: RoomSettings = {
      ...settings,
      lead: members.includes(settings.lead) ? settings.lead : members[0]!,
      maxWaves: clamp(settings.maxWaves, 1, 5),
      maxReplies: clamp(settings.maxReplies, 1, 20),
      memberTimeoutMin: clamp(settings.memberTimeoutMin, 1, 60),
      turnDeadlineMin: clamp(settings.turnDeadlineMin, 1, 120),
    };
    const section = (sectionChoice === "__new" ? newSection.trim() : sectionChoice).trim();
    setBusy(true);
    setError("");
    try {
      const body = { name: trimmed, description: description.trim(), guidance: guidance.trim(), members, settings: clean, pinned, section: section || null };
      if (!initial) {
        const created = await createRoom(body);
        // A section typed here is new for the whole app: register it before the dialog goes away.
        if (section && !sectionOptions.includes(section)) await saveSettings({ sections: [...sectionOptions, section] }).catch(() => toast(t("rooms.dialog.createdSectionError")));
        toast(t("nav.roomCreated"));
        // One update: close the dialog and open the room. Two updates popped back into the dialog.
        showRoom(created.id);
      } else {
        await saveRoom(initial.id, body);
        if (section && !sectionOptions.includes(section)) await saveSettings({ sections: [...sectionOptions, section] }).catch(() => toast(t("rooms.dialog.savedSectionError")));
        toast(t("nav.roomSaved"));
        onClose();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("rooms.dialog.saveError"));
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!initial || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await removeRoom(initial.id);
      const failed = result.threads.failed.length;
      toast(failed > 0 ? t("gateway.room.deletedPartialThreads", { count: failed }) : result.threads.deleted > 0 ? t("gateway.room.deletedWithThreads", { count: result.threads.deleted }) : t("nav.roomDeleted"));
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("rooms.deleteError"));
      setBusy(false);
    }
  };

  // The name the "when you mention nobody" summary uses; it follows the members you tick.
  const leadName = candidates.find((candidate) => candidate.slug === settings.lead)?.name ?? t("rooms.theLead");
  // Sections come from the app settings plus any section already used by Bots or Rooms.
  const sectionOptions = useMemo(() => {
    const names = availableSections(appSettings?.sections, bots, rooms);
    if (initial?.section && !names.includes(initial.section)) names.push(initial.section);
    return names;
  }, [appSettings?.sections, bots, rooms, initial?.section]);
  // Pinning a model needs a starting point: the first provider T3 reports, or inherit when none is ready.
  const firstModel = (): RoomSettings["model"] => {
    const provider = providers[0];
    const model = provider?.models[0];
    return provider && model ? { instanceId: provider.instanceId, model: model.slug } : "inherit";
  };

  return (
    <Modal onClose={() => { if (!busy) onClose(); }} title={editing ? t("rooms.dialog.editTitle", { name: initial.name }) : t("nav.newRoom")} className="w-[620px] max-w-full">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 pb-6 scroll-thin">
        <Field label={t("bots.edit.nameLabel")} hint={t("rooms.dialog.nameHint")}>
          <input autoFocus={!editing && !touch} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} aria-label={t("rooms.dialog.nameAria")} className="h-10 w-full rounded-xl border border-line bg-elevated px-3 text-[14px] outline-none focus:border-line-strong" />
        </Field>

        <Field label={t("rooms.dialog.botsLabel")} hint={t("rooms.dialog.botsHint")}>
          <div role="group" aria-label={t("rooms.dialog.botsAria")} className="grid max-h-[200px] gap-1 overflow-y-auto rounded-xl border border-line p-1 scroll-thin">
            {candidates.map((bot) => {
              const checked = members.includes(bot.slug);
              return (
                <label key={bot.slug} className={clsx("flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13px]", checked ? "bg-active" : "hover:bg-hover")}>
                  <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={24} />
                  <span className="min-w-0 flex-1 truncate">{bot.name}{bot.label && <span className="ml-1 text-[12px] text-muted">{bot.label}</span>}</span>
                  <input type="checkbox" checked={checked} disabled={busy || (!checked && members.length >= 8)} onChange={() => toggleMember(bot.slug)} className="size-4 shrink-0 accent-[var(--fg)]" />
                </label>
              );
            })}
            {candidates.length === 0 && <p className="px-2 py-2 text-[13px] text-muted">{t("rooms.dialog.noBotsHint")}</p>}
          </div>
          <span className={clsx("text-right text-[11px]", members.length >= 2 && members.length <= 8 ? "text-faint" : "text-danger")}>{t("rooms.dialog.memberCount", { count: members.length })}</span>
        </Field>

        <div>
          <span className="text-[13px] font-medium">{t("rooms.dialog.modeLabel")}</span>
          <div role="radiogroup" aria-label={t("rooms.dialog.modeAria")} className="mt-1.5 grid gap-2 sm:grid-cols-2">
            <ModeCard
              selected={settings.mode === "panel"}
              disabled={busy}
              title={t("nav.roomModePanel")}
              tagline={t("rooms.dialog.panelTagline")}
              body={t("rooms.dialog.panelBody")}
              onSelect={() => update({ mode: "panel" })}
            />
            <ModeCard
              selected={settings.mode === "roundtable"}
              disabled={busy}
              title={t("nav.roomModeRoundtable")}
              tagline={t("rooms.dialog.roundtableTagline")}
              body={t("rooms.dialog.roundtableBody")}
              onSelect={() => update({ mode: "roundtable" })}
            />
          </div>
          <p className="mt-1.5 text-[12px] text-muted">
            {settings.mode === "panel"
              ? t("rooms.dialog.panelHint")
              : t("rooms.dialog.roundtableLimitsHint", { waves: settings.maxWaves, replies: settings.maxReplies })}
          </p>
          {settings.mode === "roundtable" && settings.defaultResponder === "lead" && (
            <p className="mt-1 text-[12px] text-faint">{t("rooms.dialog.roundtableLeadTip", { name: leadName })}</p>
          )}
        </div>

        <div>
          <span className="text-[13px] font-medium">{t("rooms.dialog.defaultResponderLabel")}</span>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {([
              ["lead", t("rooms.dialog.responderLead")],
              ["everyone", t("rooms.everyone")],
              ["mentions", t("rooms.dialog.responderNobody")],
            ] as [RoomSettings["defaultResponder"], string][]).map(([value, title]) => (
              <Choice key={value} selected={settings.defaultResponder === value} disabled={busy} onSelect={() => update({ defaultResponder: value })}>{title}</Choice>
            ))}
          </div>
          <p className="mt-1.5 text-[12px] text-muted">
            {settings.defaultResponder === "lead"
              ? t("rooms.dialog.responderLeadDesc", { name: leadName })
              : settings.defaultResponder === "everyone"
                ? t("rooms.dialog.responderEveryoneDesc")
                : t("rooms.dialog.responderNobodyDesc")}{" "}
            <span className="text-faint">{t("rooms.dialog.mentionSyntaxHint")}</span>
          </p>
        </div>

        {settings.defaultResponder === "lead" && (
          <Field label={t("rooms.dialog.leadLabel")} hint={t("rooms.dialog.leadHint")}>
            <Select label={t("rooms.dialog.leadLabel")} value={settings.lead} disabled={busy || members.length === 0} onChange={(value) => update({ lead: value })} options={members.map((slug) => [slug, candidates.find((candidate) => candidate.slug === slug)?.name ?? slug] as [string, string])} placeholder={t("rooms.dialog.leadPlaceholder")} />
          </Field>
        )}

        <Field label={t("rooms.dialog.guidanceLabel")} hint={t("rooms.dialog.guidanceHint")}>
          <textarea value={guidance} disabled={busy} maxLength={2000} rows={3} onChange={(e) => setGuidance(e.target.value)} aria-label={t("rooms.dialog.guidanceAria")} className="scroll-thin w-full resize-y rounded-xl border border-line bg-elevated px-3 py-2 text-[14px] outline-none focus:border-line-strong" />
          <span className="text-right text-[11px] text-faint">{guidance.length}/2000</span>
        </Field>

        <button type="button" onClick={() => setAdvanced((value) => !value)} aria-expanded={advanced} className="flex w-full items-center justify-between rounded-xl border border-line bg-elevated px-3 py-2 text-[13px] hover:bg-hover">
          <span>{t("settings.appearance.advanced")}</span>
          <ChevronDown size={16} className={clsx("transition-transform", advanced && "rotate-180")} />
        </button>

        {advanced && (
          <div className="space-y-4 rounded-xl border border-line p-3">
            <Field label={t("rooms.dialog.descriptionLabel")} hint={t("rooms.dialog.descriptionHint")}>
              <input value={description} disabled={busy} onChange={(e) => setDescription(e.target.value)} aria-label={t("rooms.dialog.descriptionAria")} className="h-9 w-full rounded-xl border border-line bg-elevated px-2 text-[13px] outline-none focus:border-line-strong" />
            </Field>

            <Field label={t("bots.details.modelTitle")} hint={t("rooms.dialog.modelHint")}>
              <div className="flex items-center justify-between gap-2 rounded-xl border border-line px-2 py-1.5">
                <span className="text-[12.5px] text-muted">{t("rooms.dialog.inheritModel")}</span>
                <Switch checked={settings.model === "inherit"} disabled={busy} onChange={(on) => update({ model: on ? "inherit" : firstModel() })} label={t("rooms.dialog.inheritModel")} />
              </div>
              {settings.model !== "inherit" && (
                <div className="rounded-xl bg-card p-1.5">
                  <ModelPicker value={settings.model} onChange={(selection) => update({ model: selection })} />
                </div>
              )}
            </Field>

            {settings.mode === "roundtable" && (
              <Toggle label={t("rooms.dialog.crossMentionsLabel")} hint={t("rooms.dialog.crossMentionsHint")} checked={settings.allowCrossMentions} disabled={busy} onChange={(value) => update({ allowCrossMentions: value })} />
            )}

            <div className="grid grid-cols-2 gap-3">
              {settings.mode === "roundtable" && (
                <Field label={t("rooms.dialog.roundsLabel")} hint={t("rooms.dialog.roundsHint")}>
                  <NumberInput label={t("rooms.dialog.roundsLabel")} value={settings.maxWaves} min={1} max={5} disabled={busy} onChange={(value) => update({ maxWaves: value })} />
                </Field>
              )}
              <Field label={t("rooms.dialog.replyLimitLabel")} hint={t("rooms.dialog.replyLimitHint")}>
                <NumberInput label={t("rooms.dialog.replyLimitLabel")} value={settings.maxReplies} min={1} max={20} disabled={busy} onChange={(value) => update({ maxReplies: value })} />
              </Field>
              <Field label={t("rooms.dialog.memberTimeoutLabel")} hint={t("rooms.dialog.memberTimeoutHint")}>
                <NumberInput label={t("rooms.dialog.memberTimeoutLabel")} value={settings.memberTimeoutMin} min={1} max={60} disabled={busy} onChange={(value) => update({ memberTimeoutMin: value })} />
              </Field>
              <Field label={t("rooms.dialog.turnDeadlineLabel")} hint={t("rooms.dialog.turnDeadlineHint")}>
                <NumberInput label={t("rooms.dialog.turnDeadlineLabel")} value={settings.turnDeadlineMin} min={1} max={120} disabled={busy} onChange={(value) => update({ turnDeadlineMin: value })} />
              </Field>
            </div>
            <p className="text-[12px] text-muted">
              {settings.mode === "roundtable"
                ? t("rooms.dialog.limitsSummaryRoundtable", { replies: settings.maxReplies, waves: settings.maxWaves, minutes: settings.memberTimeoutMin })
                : t("rooms.dialog.limitsSummaryPanel", { replies: settings.maxReplies, minutes: settings.memberTimeoutMin })}
            </p>

            <Toggle label={t("bots.details.notificationsTitle")} hint={t("rooms.dialog.notificationsHint")} checked={settings.notifications} disabled={busy} onChange={(value) => update({ notifications: value })} />

            <div className="grid grid-cols-2 gap-3">
              <Field label={t("bots.create.section")} hint={t("rooms.dialog.sectionHint")}>
                <div className="space-y-1.5">
                  <Select
                    label={t("bots.create.section")}
                    value={sectionChoice}
                    disabled={busy}
                    onChange={(value) => { setSectionChoice(value); if (value !== "__new") setNewSection(""); }}
                    options={[["", t("nav.noSection")], ...sectionOptions.map((name) => [name, name] as [string, string]), ["__new", t("nav.newSection")]]}
                  />
                  {sectionChoice === "__new" && (
                    <input
                      value={newSection}
                      disabled={busy}
                      onChange={(event) => setNewSection(event.target.value)}
                      aria-label={t("rooms.dialog.newSectionAria")}
                      placeholder={t("nav.sectionNamePrompt")}
                      className="h-9 w-full rounded-xl border border-line bg-elevated px-2 text-[13px] text-fg outline-none focus:border-line-strong"
                    />
                  )}
                </div>
              </Field>
              <Toggle label={t("rooms.dialog.pinnedLabel")} hint={t("rooms.dialog.pinnedHint")} checked={pinned} disabled={busy} onChange={setPinned} />
            </div>
          </div>
        )}

        {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}

        {editing && (
          <div className="space-y-2 border-t border-line pt-3">
            <div className="flex flex-wrap gap-2">
              <Pill variant="ghost" className="text-danger" disabled={busy} onClick={() => setConfirmDelete(true)}><Trash2 size={13} /> {t("nav.deleteRoom")}</Pill>
            </div>
            <p className="text-[12px] text-muted">{t("rooms.dialog.startOverNote")}</p>
            <p className="text-[12px] text-muted">{t("rooms.dialog.deleteNote")}</p>
            {confirmDelete && (
              <div className="flex flex-wrap items-center gap-2 rounded-xl bg-card p-2">
                <span className="mr-auto text-[12.5px]">{t("rooms.dialog.deleteConfirm")}</span>
                <Pill variant="ghost" disabled={busy} onClick={() => setConfirmDelete(false)}>{t("common.cancel")}</Pill>
                <Pill variant="danger" disabled={busy} onClick={() => void remove()}>{busy && <Spinner />} {t("common.delete")}</Pill>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex shrink-0 justify-end gap-2 border-t border-line p-3">
        <Pill variant="soft" disabled={busy} onClick={onClose}>{t("common.cancel")}</Pill>
        <Pill disabled={busy || !name.trim()} onClick={() => void save()}>{busy && <Spinner />} {editing ? t("common.save") : t("rooms.dialog.createAction")}</Pill>
      </div>
    </Modal>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[13px] font-medium">{label}</div>
      {hint && <p className="text-[12px] text-muted">{hint}</p>}
      {children}
    </div>
  );
}

function Select({ value, options, onChange, disabled, placeholder, label }: { value: string; options: [string, string][]; onChange: (value: string) => void; disabled?: boolean; placeholder?: string; label?: string }) {
  return (
    <select value={value} disabled={disabled} aria-label={label} onChange={(event) => onChange(event.target.value)} className="h-9 w-full rounded-xl border border-line bg-elevated px-2 text-[13px] text-fg outline-none focus:border-line-strong">
      {placeholder && !value && <option value="" className="bg-elevated text-fg">{placeholder}</option>}
      {options.map(([id, label]) => <option key={id} value={id} className="bg-elevated text-fg">{label}</option>)}
    </select>
  );
}

/** One of the two modes. A card, because a `<select>` hid what the difference actually is. */
function ModeCard({ selected, disabled, title, tagline, body, onSelect }: { selected: boolean; disabled?: boolean; title: string; tagline: string; body: string; onSelect: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      onClick={onSelect}
      className={clsx(
        "rounded-xl border p-2.5 text-left transition-colors",
        selected ? "border-accent bg-active" : "border-line hover:bg-hover",
        disabled && "opacity-50",
      )}
    >
      <span className="flex items-center gap-2">
        <span className={clsx("grid size-4 shrink-0 place-items-center rounded-full border", selected ? "border-accent" : "border-line-strong")}>
          {selected && <span className="size-2 rounded-full bg-accent" />}
        </span>
        <span className="text-[13px] font-medium">{title}</span>
      </span>
      <span className="mt-0.5 block text-[11px] text-muted">{tagline}</span>
      <span className="mt-1 block text-[12px] leading-[17px] text-muted">{body}</span>
    </button>
  );
}

/** A small one-of-N pill, used for "when you mention nobody". */
function Choice({ selected, disabled, onSelect, children }: { selected: boolean; disabled?: boolean; onSelect: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onSelect}
      className={clsx(
        "rounded-full border px-3 py-1.5 text-[12.5px] transition-colors",
        selected ? "border-accent bg-active text-fg" : "border-line text-muted hover:bg-hover",
        disabled && "opacity-50",
      )}
    >
      {children}
    </button>
  );
}

/**
 * A small integer field that survives being emptied. `type="number"` on a phone refuses to clear the
 * last digit, so the field keeps a draft string while focused, selects the value on focus (one tap to
 * replace it) and clamps on blur; typing only commits a value already inside the range.
 */
function NumberInput({ value, min, max, onChange, disabled, label }: { value: number; min: number; max: number; onChange: (value: number) => void; disabled?: boolean; label?: string }) {
  const [draft, setDraft] = useState(String(value));
  const [editing, setEditing] = useState(false);
  useEffect(() => { if (!editing) setDraft(String(value)); }, [value, editing]);
  return (
    <input
      type="text"
      inputMode="numeric"
      autoComplete="off"
      aria-label={label}
      disabled={disabled}
      value={editing ? draft : String(value)}
      onFocus={(event) => {
        setEditing(true);
        setDraft(String(value));
        const element = event.currentTarget;
        // One tap should replace the number, not put the caret after it.
        requestAnimationFrame(() => element.select());
      }}
      onChange={(event) => {
        const digits = event.currentTarget.value.replace(/[^0-9]/g, "").slice(0, 3);
        setDraft(digits);
        const next = Number(digits);
        if (digits !== "" && next >= min && next <= max) onChange(next);
      }}
      onBlur={() => {
        setEditing(false);
        const next = draft.trim() === "" ? min : clamp(Number(draft), min, max);
        setDraft(String(next));
        onChange(next);
      }}
      onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
      className="h-9 w-full rounded-xl border border-line bg-elevated px-2 text-[13px] text-fg outline-none focus:border-line-strong disabled:opacity-50"
    />
  );
}

function Toggle({ label, hint, checked, onChange, disabled }: { label: string; hint: string; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean }) {
  return (
    <div className={clsx("flex items-start gap-3 rounded-xl px-1 py-1.5", disabled && "opacity-50")}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium">{label}</div>
        <p className="text-[12px] text-muted">{hint}</p>
      </div>
      <Switch checked={checked} disabled={disabled} onChange={onChange} label={label} />
    </div>
  );
}

function clamp(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}
