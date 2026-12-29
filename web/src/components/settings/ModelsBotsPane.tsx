import { lazy, Suspense, useContext, useEffect, useId, useRef, useState } from "react";
import { ChevronRight, Download, FolderGit2, Upload } from "lucide-react";
import { fastDrawingModel } from "../../lib/avatarDrawing";
import { useT } from "../../i18n";
import { defaultModel, openDialog, openImportedBot, openSettingsPane, refreshBots, saveFallbackModel, toast, useApp } from "../../store";
import { Avatar } from "../Avatar";
import { BotImportPreview } from "../BotArchive";
import { ModelPicker } from "../ModelPicker";
import { Group, Row } from "../SettingsParts";
import { Pill } from "../ui";
import { TitleWithHelp } from "../HelpTip";
import { SettingsSave } from "./SettingsContext";
import type { ModelSelection, Settings } from "../../lib/types";

const ImportWorkspaceDialog = lazy(() => import("../ImportWorkspaceDialog").then((module) => ({ default: module.ImportWorkspaceDialog })));

/** The Models pane: the default, backup and avatar drawing models. */
export function ModelRows({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const providers = useApp((state) => state.providers);
  const providersLoaded = useApp((state) => state.providersLoaded);
  const providerSummary = !providersLoaded
    ? "Connect Claude, Codex, Antigravity, OpenCode, or local models through T3 Code."
    : providers.length > 0
      ? `${providers.length} ready: ${providers.map((p) => p.displayName).join(", ")}.`
      : "No AI provider is signed in yet. Follow the setup guide to connect one.";
  return <>
    <Row title={t("setup.providers.title")} desc={providerSummary}>
      <Pill variant="soft" onClick={() => openDialog("setup")}>Set up providers</Pill>
    </Row>
    <Row title={t("settings.models.defaultTitle")} desc={t("settings.models.defaultDesc")}>
      <ModelPicker value={s.defaultModel ?? defaultModel()} onChange={(m) => save({ defaultModel: m })} />
    </Row>
    <BackupModelRow />
    <AvatarDrawingModelRow s={s} />
  </>;
}

function BackupModelRow() {
  const t = useT();
  const fallback = useApp((state) => state.fallbackModel);
  const change = (selection: ModelSelection | null) => saveFallbackModel(selection).catch((error) => toast(error instanceof Error ? error.message : "Couldn't save the backup model"));
  return <Row title={<TitleWithHelp topic="backupModel">{t("settings.models.backupTitle")}</TitleWithHelp>} desc={t("settings.models.backupDesc")}>
    <div className="backup-model-actions flex items-center gap-2">
      <ModelPicker value={fallback} onChange={(selection) => void change(selection)} />
      {fallback && <Pill variant="ghost" onClick={() => void change(null)}>{t("settings.models.backupTurnOff")}</Pill>}
    </div>
  </Row>;
}

/** Draws new avatar objects. Automatic is a fast model from what T3 offers; see lib/avatarDrawing. */
function AvatarDrawingModelRow({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const providers = useApp((state) => state.providers);
  const chosen = s.avatarDrawingModel ?? null;
  const automatic = fastDrawingModel(providers);
  const what = t("settings.models.avatarDrawingDesc");
  return <Row title={t("settings.models.avatarDrawingTitle")} desc={chosen ? `${what} Automatic picks a fast model instead.` : automatic ? `${what} Automatic picks a fast model: GPT-6 Luna (Fast), else Claude Haiku.` : `${what} No fast model is available, so each Bot draws with its own model.`}>
    <div className="backup-model-actions flex items-center gap-2">
      <ModelPicker value={chosen ?? automatic} onChange={(selection) => save({ avatarDrawingModel: selection })} />
      {chosen && <Pill variant="ghost" onClick={() => save({ avatarDrawingModel: null })}>{t("common.automatic")}</Pill>}
    </div>
  </Row>;
}

/** Settings → Bots: every Bot and its folder; projects can become Bots here, and Bots made from projects can turn back. */
export function BotsPane() {
  const t = useT();
  const bots = useApp((s) => s.bots);
  const list = Object.values(bots).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const [importing, setImporting] = useState(false);
  const [importingAgents, setImportingAgents] = useState(false);
  // Sibling modals share this pane; bring focus back to the row that opened them unless navigating away.
  const importTrigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const importDescription = useId();
  const importAgentsTrigger = useRef<HTMLButtonElement>(null);
  const returnAgentsFocus = useRef(false);
  const importAgentsDescription = useId();
  useEffect(() => {
    if (importing || !returnFocus.current) return;
    returnFocus.current = false;
    importTrigger.current?.focus({ preventScroll: true });
  }, [importing]);
  useEffect(() => {
    if (importingAgents || !returnAgentsFocus.current) return;
    returnAgentsFocus.current = false;
    importAgentsTrigger.current?.focus({ preventScroll: true });
  }, [importingAgents]);
  return (
    <>
      <Group>
        <button onClick={() => openDialog("adopt-project")} className="settings-adopt flex w-full items-center gap-3 px-5 py-3.5 text-left hover:bg-hover">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-active"><FolderGit2 size={17} /></span>
          <span className="min-w-0 flex-1"><span className="block text-[14.5px]">{t("settings.bots.adoptProjectTitle")}</span><span className="mt-0.5 block text-[13px] text-muted">{t("settings.bots.adoptProjectDesc")}</span></span>
          <ChevronRight size={18} className="shrink-0 text-muted" />
        </button>
        {/* Same ZIP flow as New Bot's Import Bot…, so both entry points share the dialog. */}
        <button
          ref={importTrigger}
          type="button"
          aria-label="Import Bot from ZIP file"
          aria-describedby={importDescription}
          onClick={() => { returnFocus.current = true; setImporting(true); }}
          className="settings-import flex min-h-11 w-full items-center gap-3 border-t border-line px-5 py-3.5 text-left hover:bg-hover"
        >
          <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-xl bg-active"><Upload size={17} /></span>
          <span className="min-w-0 flex-1"><span className="block text-[14.5px]">{t("bots.archive.importButton")}</span><span id={importDescription} className="mt-0.5 block text-[13px] leading-5 text-muted">{t("bots.archive.importDesc")}</span></span>
          <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-muted" />
        </button>
        <button
          ref={importAgentsTrigger}
          type="button"
          aria-describedby={importAgentsDescription}
          onClick={() => { returnAgentsFocus.current = true; setImportingAgents(true); }}
          className="settings-import-agents flex min-h-11 w-full items-center gap-3 border-t border-line px-5 py-3.5 text-left hover:bg-hover"
        >
          <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-xl bg-active"><Download size={17} /></span>
          <span className="min-w-0 flex-1"><span className="block text-[14.5px]">{t("settings.bots.importAgentsTitle")}</span><span id={importAgentsDescription} className="mt-0.5 block text-[13px] leading-5 text-muted">{t("settings.bots.importAgentsDesc")}</span></span>
          <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-muted" />
        </button>
      </Group>
      <Group title={t("settings.bots.yourBots")}>
        {list.length === 0 ? <Row title="No Bots yet" /> : list.map((bot) => (
          <div key={bot.slug} className="settings-bot-row flex items-center gap-3 px-5 py-3">
            <span className="grid size-8 shrink-0 place-items-center overflow-hidden"><Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} animation={bot.avatarAnimation} size={32} /></span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-[14.5px]"><span className="truncate">{bot.name}</span>{bot.adopted && <span className="shrink-0 rounded-full bg-active px-2 py-0.5 text-[11.5px] text-muted">{t("settings.bots.fromProjectBadge")}</span>}</div>
              <div className="mt-0.5 truncate font-mono text-[12px] text-muted" title={bot.workspaceRoot}>{bot.workspaceRoot}</div>
            </div>
            {bot.adopted && <Pill variant="soft" onClick={() => openDialog({ kind: "delete-bot", slug: bot.slug })}>{t("nav.turnBackIntoProject")}</Pill>}
          </div>
        ))}
      </Group>
      {importing && <BotImportPreview onClose={() => setImporting(false)} onComplete={() => setImporting(false)} />}
      {importingAgents && (
        <Suspense fallback={null}>
          <ImportWorkspaceDialog
            initialTab="hermes"
            onClose={() => { setImportingAgents(false); void refreshBots().catch(() => {}); }}
            onOpenBot={async (slug) => {
              const opened = await openImportedBot(slug, refreshBots);
              if (opened) { returnAgentsFocus.current = false; setImportingAgents(false); }
              return opened;
            }}
            onOpenSettings={(pane) => { returnAgentsFocus.current = false; setImportingAgents(false); void refreshBots().catch(() => {}); openSettingsPane(pane); }}
          />
        </Suspense>
      )}
    </>
  );
}
