import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Download, FolderGit2, Laptop, Pencil, Server, Sparkles, Upload } from "lucide-react";
import { Avatar, useLegacyValidatorRevision } from "./Avatar";
import { AvatarEditorDialog, AvatarPicker, type AvatarDraft } from "./AvatarEditor";
import { TemplateStoreDialog } from "./TemplateStore";
import { Modal, Pill, Spinner } from "./ui";
import { createBot, defaultModel, deleteBot, ensureBotSection, openDialog, openImportedBot, openSettingsPane, refreshBots, releaseBot, toast, updateBot, useApp } from "../store";
import { DEFAULT_AVATAR } from "../lib/character";
import { sharedObjects } from "../lib/objectAvatars";
import type { Bot, Machine } from "../lib/types";
import { useAvatarDrawing } from "./useAvatarDrawing";
import { composeBotInstructions, BOT_INSTRUCTIONS_MAX } from "../lib/botInstructions";
import { parseBotBundle } from "../lib/botTemplates";
import { BotImportPreview } from "./BotArchive";
import { availableSections } from "../lib/sections";
import { useT } from "../i18n";

const ImportWorkspaceDialog = lazy(() => import("./ImportWorkspaceDialog").then((module) => ({ default: module.ImportWorkspaceDialog })));

export { AvatarPicker } from "./AvatarEditor";

const SECTION_PREFIX = "section:";

/** Other machines that can host a Bot: online and paired directly (a session there, not only T3's link). */
export function botHostMachines(machines: Machine[] | null | undefined): Machine[] {
  return (machines ?? []).filter((machine) => !machine.local && machine.route === "direct" && machine.status === "online");
}

export function NewBotDialog() {
  const t = useT();
  const bots = useApp((s) => s.bots);
  const rooms = useApp((s) => s.rooms);
  const providers = useApp((s) => s.providers);
  const providersLoaded = useApp((s) => s.providersLoaded);
  const needsT3Setup = useApp((s) => s.needsT3Setup);
  const savedSections = useApp((s) => s.settings?.sections);
  const sections = useMemo(() => availableSections(savedSections, bots, rooms), [savedSections, bots, rooms]);
  const machines = useApp((s) => s.machines);
  // This machine is always a host, so one other online direct machine makes two to choose from.
  const hosts = useMemo(() => botHostMachines(machines), [machines]);
  const [hostChoice, setHostChoice] = useState("");
  // A machine that went offline or was unpaired since it was picked falls back to this one.
  const host = hosts.find((machine) => machine.environmentId === hostChoice) ?? null;
  const moreSummary = host ? `On ${host.label} · section, role, instructions, look` : hosts.length ? "Machine, section, role, instructions, look" : "Section, role, instructions, look";
  const first = Object.keys(bots).length === 0;
  const [name, setName] = useState(first ? "Threebot" : "");
  const [sectionChoice, setSectionChoice] = useState("");
  const [sectionName, setSectionName] = useState("");
  const [label, setLabel] = useState("");
  const [does, setDoes] = useState("");
  const [doesNot, setDoesNot] = useState("");
  const [style, setStyle] = useState("");
  const [avatar, setAvatar] = useState<AvatarDraft>(() => ({ ...DEFAULT_AVATAR }));
  const [picker, setPicker] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importingAgents, setImportingAgents] = useState(false);
  const importAgentsTrigger = useRef<HTMLButtonElement>(null);
  const returnAgentsFocus = useRef(false);
  const [browsingTemplates, setBrowsingTemplates] = useState(false);
  // "More options" starts collapsed and only the person opens or closes it.
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const close = () => openDialog(null);
  useEffect(() => {
    if (importingAgents || !returnAgentsFocus.current) return;
    returnAgentsFocus.current = false;
    importAgentsTrigger.current?.focus({ preventScroll: true });
  }, [importingAgents]);
  const instructions = composeBotInstructions({ does, doesNot, style });
  const tooLong = instructions.length > BOT_INSTRUCTIONS_MAX;
  const newSection = sectionChoice === "new";
  const canCreate = name.trim() && (!newSection || sectionName.trim()) && !busy && !tooLong;

  const importBundle = async (file: File | undefined): Promise<boolean> => {
    if (!file) return false;
    try {
      const bundle = parseBotBundle(await file.text());
      setName(bundle.name);
      setLabel(bundle.label);
      setDoes(bundle.does ?? bundle.instructions ?? "");
      setDoesNot(bundle.doesNot ?? "");
      setStyle(bundle.style ?? "");
      setAvatar({ shape: bundle.shape, color: bundle.color, avatarImage: null, avatarAnimation: null, avatarDefinition: null });
      toast(`Imported ${bundle.name}`);
      return true;
    } catch (error) {
      toast(error instanceof Error ? error.message : "Couldn't import Bot file");
      return false;
    }
  };

  const create = async () => {
    if (!canCreate) return;
    setBusy(true);
    try {
      const section = newSection ? await ensureBotSection(sectionName) : sectionChoice.slice(SECTION_PREFIX.length) || null;
      await createBot({
        name: name.trim(), label: label.trim(), section, instructions, ...avatar, model: defaultModel(), primary: first,
        ...(host ? { environmentId: host.environmentId } : {}),
      });
      if (first) await updateBot(Object.values(useApp.getState().bots)[0].slug, { pinned: true });
      close();
    } catch (e) {
      toast(e instanceof Error ? e.message : t("bots.create.error"));
      setBusy(false);
    }
  };

  return (
    <Modal onClose={close} title={t("bots.create.title")} className="new-bot-sheet w-[440px]">
      <div className="dialog-body">
        {(needsT3Setup || (providersLoaded && providers.length === 0)) && (
          <div className="mx-5 mt-3 flex items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[12.5px]">
            <span className="text-fg">
              {needsT3Setup
                ? "Connect T3 Code first so your Bot can start."
                : "No AI provider is ready yet — set one up so this Bot can reply."}
            </span>
            {!needsT3Setup && (
              <Pill variant="soft" className="shrink-0" onClick={() => openDialog("setup")}>
                Set up provider
              </Pill>
            )}
          </div>
        )}
        <div className="mx-5 mt-3 overflow-hidden rounded-2xl border border-line bg-card/40 divide-y divide-line">
          <button type="button" className="flex min-h-11 w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-[13.5px] transition-colors hover:bg-hover" onClick={() => setBrowsingTemplates(true)}>
            <Sparkles size={16} className="shrink-0 text-muted" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">Browse Templates</span>
            <ChevronRight size={15} className="shrink-0 text-muted" aria-hidden="true" />
          </button>
          <button type="button" className="flex min-h-11 w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-[13.5px] transition-colors hover:bg-hover" onClick={() => setImporting(true)}>
            <Upload size={16} className="shrink-0 text-muted" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{t("bots.archive.importButton")}</span>
            <ChevronRight size={15} className="shrink-0 text-muted" aria-hidden="true" />
          </button>
          {!host && (
            <button ref={importAgentsTrigger} type="button" className="flex min-h-11 w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-[13.5px] transition-colors hover:bg-hover" onClick={() => { returnAgentsFocus.current = true; setImportingAgents(true); }}>
              <Download size={16} className="shrink-0 text-muted" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{t("apps.importFromAgents")}</span>
              <ChevronRight size={15} className="shrink-0 text-muted" aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="new-bot-preview flex flex-col items-center px-5 pt-5">
          <button type="button" aria-label={t("bots.avatar.editAria")} onClick={() => setPicker(true)}><Avatar {...avatar} picture={avatar.avatarImage} petdex={avatar.avatarPetdex} animation={avatar.avatarAnimation} definition={avatar.avatarDefinition} size={184} state="idle" /></button>
          <input
            aria-label={t("bots.create.namePlaceholder")}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && create()}
            placeholder={t("bots.create.namePlaceholder")}
            className="new-bot-name mt-4 h-10 w-full rounded-xl border border-line bg-transparent text-center text-[14px] outline-none placeholder:text-faint focus:border-line-strong"
          />
          <input
            aria-label="What is it for?"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && create()}
            placeholder={t("bots.create.rolePlaceholder")}
            className="new-bot-role mt-1 h-8 w-full border-0 bg-transparent text-center text-[13px] text-muted outline-none placeholder:text-faint focus:text-fg"
          />
        </div>
        <div className="new-bot-more mx-5 mt-2">
          <button type="button" aria-expanded={more} aria-controls="new-bot-more-panel" onClick={() => setMore(!more)} className="new-bot-more-toggle flex min-h-11 w-full items-center gap-2 rounded-xl px-3 text-left text-[13.5px] text-muted hover:bg-hover hover:text-fg">
            <ChevronRight size={14} aria-hidden="true" className={more ? "shrink-0 rotate-90 transition-transform" : "shrink-0 transition-transform"} /> <span className="shrink-0 whitespace-nowrap">{t("bots.create.moreOptions")}</span>
            <span className="ml-auto min-w-0 truncate text-[12px] font-normal text-faint">{moreSummary}</span>
          </button>
          {more && <div id="new-bot-more-panel" className="new-bot-more-panel space-y-3 px-1 pt-2 pb-1">
            {hosts.length > 0 && <span className="relative block w-full">
              <select aria-label={t("bots.create.hostMachine")} value={host?.environmentId ?? ""} disabled={busy} onChange={(e) => setHostChoice(e.target.value)} className="new-bot-host h-9 w-full rounded-xl border border-line px-9 text-[14px] outline-none focus:border-line-strong">
                <option value="">{t("bots.create.thisMachine")}</option>
                {hosts.map((machine) => <option key={machine.environmentId} value={machine.environmentId}>{machine.label}</option>)}
              </select>
              {host?.laptop ? <Laptop size={15} aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted" /> : <Server size={15} aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted" />}
              <ChevronDown size={16} aria-hidden="true" className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted" />
            </span>}
            <span className="relative block w-full">
              <select aria-label={t("bots.create.section")} value={sectionChoice} disabled={busy} onChange={(e) => setSectionChoice(e.target.value)} className="new-bot-section h-9 w-full rounded-xl border border-line px-9 text-[14px] outline-none focus:border-line-strong">
                <option value="">{t("nav.unassigned")}</option>
                {sections?.map((section) => <option key={section} value={SECTION_PREFIX + section}>{section}</option>)}
                <option value="new">{t("nav.newSection")}</option>
              </select>
              <ChevronDown size={16} aria-hidden="true" className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted" />
            </span>
            {newSection && <input
              aria-label={t("nav.sectionNamePrompt")}
              placeholder={t("nav.sectionNamePrompt")}
              value={sectionName}
              disabled={busy}
              onChange={(e) => setSectionName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && create()}
              className="h-9 w-full rounded-xl border border-line bg-transparent px-3 text-[13px] outline-none placeholder:text-faint focus:border-line-strong"
            />}
            <div className="new-bot-templates flex w-full flex-wrap items-center gap-1.5" aria-label={t("bots.create.startFromRole")} role="group">
              <label className="cursor-pointer rounded-full border border-line px-2.5 py-1 text-[11.5px] text-muted hover:bg-hover hover:text-fg">
                {t("bots.create.importJsonTemplate")}
                <input type="file" aria-label="Import a JSON template" accept=".json,.threebot.json" className="hidden" onChange={(e) => { void importBundle(e.target.files?.[0]); e.target.value = ""; }} />
              </label>
            </div>
            <label className="block text-[12.5px] text-muted">{t("bots.create.whatShouldItDo")}
              <textarea value={does} maxLength={BOT_INSTRUCTIONS_MAX} onChange={(e) => setDoes(e.target.value)} rows={2} placeholder={t("bots.create.whatShouldItDoPlaceholder")} className="mt-1 w-full rounded-xl border border-line bg-transparent px-3 py-2 text-[13px] outline-none placeholder:text-faint focus:border-line-strong" />
            </label>
            <label className="block text-[12.5px] text-muted">{t("bots.create.whatShouldItNotDo")}
              <textarea value={doesNot} maxLength={BOT_INSTRUCTIONS_MAX} onChange={(e) => setDoesNot(e.target.value)} rows={2} placeholder={t("bots.create.whatShouldItNotDoPlaceholder")} className="mt-1 w-full rounded-xl border border-line bg-transparent px-3 py-2 text-[13px] outline-none placeholder:text-faint focus:border-line-strong" />
            </label>
            <label className="block text-[12.5px] text-muted">{t("bots.create.howShouldItTalk")}
              <input value={style} maxLength={BOT_INSTRUCTIONS_MAX} onChange={(e) => setStyle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} placeholder="Spanish, direct, technical." className="mt-1 h-9 w-full rounded-xl border border-line bg-transparent px-3 text-[13px] outline-none placeholder:text-faint focus:border-line-strong" />
            </label>
            {instructions.length > BOT_INSTRUCTIONS_MAX * 0.9 && <p className={tooLong ? "text-right text-[11.5px] text-danger" : "text-right text-[11.5px] text-muted"}>{instructions.length.toLocaleString()} / {BOT_INSTRUCTIONS_MAX.toLocaleString()}</p>}
            <AvatarPicker shape={avatar.shape} color={avatar.color} disabled={busy} onChange={(shape, color) => setAvatar({ ...avatar, shape, color, avatarImage: null, avatarPetdex: null, avatarAnimation: null, avatarDefinition: shape === avatar.shape ? avatar.avatarDefinition : null })} />
          </div>}
          {tooLong && <p role="alert" className="mt-2 text-[12px] text-danger">{t("bots.create.instructionsTooLong", { max: BOT_INSTRUCTIONS_MAX.toLocaleString() })}</p>}
          {!more && newSection && !sectionName.trim() && <p role="alert" className="mt-2 text-[12px] text-danger">{t("bots.create.nameNewSectionError")}</p>}
        </div>
      </div>
      <div className="dialog-footer flex items-center gap-2 border-t border-line px-3 py-3">
        <Pill onClick={create} disabled={!canCreate}>
          {busy && <Spinner />} {t("common.create")}
        </Pill>
        <button type="button" disabled={busy} onClick={() => openDialog("adopt-project")} className="new-bot-from-project ml-auto flex h-9 items-center gap-1.5 rounded-full px-3 text-[12.5px] text-muted hover:bg-hover hover:text-fg">
          <FolderGit2 size={14} aria-hidden="true" /> {t("bots.create.fromProject")}
        </button>
      </div>
      {browsingTemplates && (
        <TemplateStoreDialog
          onClose={() => setBrowsingTemplates(false)}
          onImportJson={async (file) => { if (await importBundle(file)) { setBrowsingTemplates(false); setMore(true); } }}
          onCreated={() => { setBrowsingTemplates(false); close(); }} />
      )}
      {importing && <BotImportPreview onClose={() => setImporting(false)} onComplete={close} />}
      {importingAgents && (
        <Suspense fallback={null}>
          <ImportWorkspaceDialog
            initialTab="hermes"
            onClose={(didImport) => {
              void refreshBots().catch(() => {});
              // A finished import already has its new Bots on screen: no reason to leave this form open behind it.
              if (didImport) { returnAgentsFocus.current = false; setImportingAgents(false); close(); return; }
              setImportingAgents(false);
            }}
            onOpenBot={async (slug) => {
              const opened = await openImportedBot(slug, refreshBots);
              if (opened) { returnAgentsFocus.current = false; setImportingAgents(false); }
              return opened;
            }}
            onOpenSettings={(pane) => { returnAgentsFocus.current = false; setImportingAgents(false); void refreshBots().catch(() => {}); openSettingsPane(pane); }}
          />
        </Suspense>
      )}
      {picker && <AvatarEditorDialog initial={avatar} onSave={async draft => { setAvatar(draft); }} onClose={() => setPicker(false)} />}
    </Modal>
  );
}

export function RenameBotDialog({ slug }: { slug: string }) {
  const t = useT();
  const bot = useApp((s) => s.bots[slug]);
  const [name, setName] = useState(bot?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [avatar, setAvatar] = useState<AvatarDraft>({ shape: bot?.shape ?? DEFAULT_AVATAR.shape, color: bot?.color ?? DEFAULT_AVATAR.color, material: bot?.material, avatarImage: bot?.avatarImage, avatarPetdex: bot?.avatarPetdex, avatarAnimation: bot?.avatarAnimation, avatarDefinition: bot?.avatarDefinition });
  const [picker, setPicker] = useState(false);
  const close = () => openDialog(null);
  if (!bot) return null;
  const save = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await updateBot(slug, { name: name.trim(), ...avatar });
      close();
    } catch (error) {
      toast(error instanceof Error ? error.message : t("bots.edit.error"));
      setBusy(false);
    }
  };
  return (
    <Modal onClose={close} onBack={close} title={t("bots.edit.title")} className="edit-bot-sheet w-[380px]" headerActions={<Pill onClick={save} disabled={busy || !name.trim()}>{t("common.done")}</Pill>}>
      <div className="edit-bot-body dialog-body p-4">
        <button type="button" className="edit-bot-avatar relative mx-auto mb-5 block" aria-label={t("bots.avatar.editAria")} onClick={() => setPicker(true)}><Avatar {...avatar} picture={avatar.avatarImage} petdex={avatar.avatarPetdex} animation={avatar.avatarAnimation} definition={avatar.avatarDefinition} size={88} /><span className="absolute -right-2 -bottom-2 grid size-10 place-items-center rounded-full border border-line bg-elevated"><Pencil size={20} /></span></button>
        <label className="edit-bot-label block text-muted" htmlFor="edit-bot-name">{t("bots.edit.nameLabel")}</label>
        <input id="edit-bot-name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} autoComplete="off" className="edit-bot-name h-10 w-full rounded-xl border border-line bg-transparent px-3 text-[14px] outline-none focus:border-line-strong" />
        <p className="edit-bot-label text-muted">{t("bots.edit.appearance")}</p>
        <button type="button" className="edit-bot-appearance flex w-full items-center justify-between rounded-2xl bg-card p-4 text-left" onClick={() => setPicker(true)}>{t("bots.edit.avatar")}<ChevronRight size={20} className="text-muted" /></button>
      </div>
      {picker && <BotAvatarEditor bot={bot} initial={avatar} onSave={async draft => { setAvatar(draft); }} onClose={() => setPicker(false)} />}
      <div className="edit-bot-footer flex justify-end gap-2 p-3"><Pill variant="soft" onClick={close}>{t("common.cancel")}</Pill></div>
    </Modal>
  );
}

/** An existing Bot's avatar editor, as in its details: with the objects other Bots drew and "Draw a new object". */
function BotAvatarEditor({ bot, initial, onSave, onClose }: { bot: Bot; initial: AvatarDraft; onSave: (draft: AvatarDraft) => Promise<void>; onClose: () => void }) {
  const bots = useApp((s) => s.bots);
  const legacyRevision = useLegacyValidatorRevision();
  const shared = useMemo(() => sharedObjects(Object.values(bots)), [bots, legacyRevision]);
  const draw = useAvatarDrawing(bot);
  return <AvatarEditorDialog initial={initial} onSave={onSave} onClose={onClose} shared={shared} draw={draw} />;
}

export function DeleteBotDialog({ slug }: { slug: string }) {
  const t = useT();
  const bot = useApp((s) => s.bots[slug]);
  const [busy, setBusy] = useState(false);
  const close = () => openDialog(null);
  if (!bot) return null;
  if (bot.adopted) return <ReleaseBotDialog slug={slug} />;
  return (
    <Modal onClose={close} className="w-[400px]">
      <div className="p-5">
        <div className="text-[15px] font-semibold">{t("bots.delete.title", { name: bot.name })}</div>
        <p className="mt-2 text-[13.5px] text-muted">{t("bots.delete.warning")}</p>
      </div>
      <div className="flex justify-end gap-2 border-t border-line p-3">
        <Pill variant="soft" onClick={close}>{t("common.cancel")}</Pill>
        <Pill
          variant="danger"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await deleteBot(slug);
              close();
            } catch (error) {
              toast(error instanceof Error ? error.message : t("bots.delete.error"));
              setBusy(false);
            }
          }}
        >
          {busy && <Spinner />} {t("common.delete")}
        </Pill>
      </div>
    </Modal>
  );
}

/** A Bot made from a project goes back to being that project: nothing of the project is deleted. */
export function ReleaseBotDialog({ slug }: { slug: string }) {
  const t = useT();
  const bot = useApp((s) => s.bots[slug]);
  const [busy, setBusy] = useState(false);
  const close = () => openDialog(null);
  if (!bot) return null;
  return (
    <Modal onClose={close} className="release-bot-sheet w-[420px]">
      <div className="p-5">
        <div className="text-[15px] font-semibold">{t("bots.release.title", { name: bot.name })}</div>
        <p className="mt-2 text-[13.5px] text-muted">{t("bots.release.warning")}</p>
        <p className="mt-2 truncate font-mono text-[12px] text-muted" title={bot.workspaceRoot}>{bot.workspaceRoot}</p>
      </div>
      <div className="flex justify-end gap-2 border-t border-line p-3">
        <Pill variant="soft" onClick={close}>{t("common.cancel")}</Pill>
        <Pill
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await releaseBot(slug);
              toast(t("bots.release.success", { name: bot.name }));
              close();
            } catch (error) {
              toast(error instanceof Error ? error.message : t("bots.release.error"));
              setBusy(false);
            }
          }}
        >
          {busy && <Spinner />} {t("bots.release.confirm")}
        </Pill>
      </div>
    </Modal>
  );
}
