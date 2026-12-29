import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { ArrowRightLeft, ChevronDown, ChevronRight, Clock, Folder, Sparkles } from "lucide-react";
import { api, isFailoverModelError, type FailoverModelError } from "../../lib/api";
import { ModelPicker, modelWithDetail, optionDetail } from "../ModelPicker";
import { CodingWorkRows } from "../MachinesPane";
import { BotExportDialog } from "../BotArchive";
import { BotMcpSection } from "../McpServers";
import { threadClient, threadTarget } from "../../lib/t3";
import { botScopedKey } from "../../lib/botThreads";
import { useLegacyValidatorRevision } from "../Avatar";
import { ThreadFamily } from "../ThreadFamily";
import { SideChatList } from "../SideChatPanels";
import { TopicList } from "../Topics";
import { LinkedPRList } from "../TaskChanges";
import { useRuntimeWork } from "../../lib/runtimeApi";
import { DevServersRow, runningServers, useDevServers } from "../DevServers";
import { AuditTimeline } from "../AuditTimeline";
import { BotHandoffsActivity } from "../RoutineHandoffs";
import { AvatarEditorDialog } from "../AvatarEditor";
import { ShareTemplateModal } from "../TemplateStore";
import { Pill, Switch } from "../ui";
import { botMainThreadKey, botModelKey, dismissBotModelSync, openDialog, refreshBots, retryBotModelWrite, setBotDefaultModel, setBotMainThreadModel, setBotModel, switchThread, toast, topicsOf, updateBot, useApp } from "../../store";
import { sharedObjects } from "../../lib/objectAvatars";
import { useAvatarDrawing } from "../useAvatarDrawing";
import type { Bot, ModelSelection, Provider, ScheduledTask } from "../../lib/types";
import { botModelRelation, modelSelectionsEqual, sameModelIdentity, type BotModelWriteResult } from "../../lib/botModel";
import { useScopedModelLabelData } from "../../lib/useModelPickerData";
import { formatTokens, readBotUsage, totalIn } from "../../lib/usageApi";
import { pushDeviceStatus, type PushDeviceStatus } from "../../lib/push";
import { chatModelFrom } from "../../lib/routines";
import { DetailsRoutinesTab, DetailsSection } from "./DetailsRoutinesTab";
import { useT } from "../../i18n";

export function DetailsOverviewTab({
  bot,
  threadId,
  archived,
  tasks,
  showRoutines,
  desktopSkillsRef,
  mobileSkillsRef,
  onOpenSkills,
  onOpenRoutines,
  onOpenRoutine,
  onCreateRoutine,
}: {
  bot: Bot;
  threadId: string | null;
  archived: boolean;
  tasks: ScheduledTask[];
  showRoutines: boolean;
  desktopSkillsRef: React.Ref<HTMLButtonElement>;
  mobileSkillsRef: React.Ref<HTMLButtonElement>;
  onOpenSkills: (from: "desktop" | "mobile") => void;
  onOpenRoutines: () => void;
  onOpenRoutine: (id: string) => void;
  onCreateRoutine: () => void;
}) {
  const t = useT();
  const topic = useApp((s) => !!threadId && topicsOf(bot, s).keys.has(threadId));
  return (
    <>
      {!showRoutines && <TopicList bot={bot} threadId={threadId} />}
      {!showRoutines && (
        <div className="profile-actions mb-6 hidden overflow-hidden rounded-[20px] bg-card px-4">
          <ProfileAction icon={<Clock size={20} />} label={t("bots.routines.title")} detail={t("bots.routines.enabledCount", { count: tasks.filter((t) => t.enabled).length })} onClick={onOpenRoutines} />
          <ProfileAction icon={<Sparkles size={20} />} label={t("bots.skills.title")} onClick={() => onOpenSkills("mobile")} triggerRef={mobileSkillsRef} />
        </div>
      )}
      {!showRoutines && !archived && <ModelSection bot={bot} threadId={threadId} />}
      {/* A real row, not a counter: nothing is read until the page opens. */}
      {!showRoutines && !archived && (
        <div className="details-skills">
          <DetailsSection title={t("bots.skills.title")}>
            <button type="button" ref={desktopSkillsRef} onClick={() => onOpenSkills("desktop")}
              className="details-link flex min-h-11 w-full items-center justify-between gap-3 rounded-2xl bg-card px-3.5 text-left text-[13px] hover:bg-hover">
              {t("bots.skills.viewSkills")}
              <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-muted" />
            </button>
          </DetailsSection>
        </div>
      )}
      {!showRoutines && !archived && threadId === bot.mainThreadId && <BotMcpSection bot={bot} />}
      {!showRoutines && !archived && (threadId === bot.mainThreadId || threadId === botMainThreadKey(bot)) && <BotMachineSection bot={bot} />}
      {!showRoutines && !archived && threadId === bot.mainThreadId && <CodingWorkSection bot={bot} />}
      {!showRoutines && !archived && <BotUsageLine bot={bot} />}
      {!showRoutines && threadId && <DetailsPullRequests threadId={threadId} />}
      {!showRoutines && threadId && <ThreadFamily bot={bot} threadId={threadId} />}
      {!showRoutines && threadId && <SideChatList bot={bot} parentThreadId={threadId} archived={archived} />}
      {threadId && !topic && threadId !== bot.mainThreadId && bot.mainThreadId && (
        <Pill variant="soft" className="mb-4" onClick={() => bot.mainThreadId && switchThread(bot, bot.mainThreadId)}>
          {t("bots.details.backToBot", { name: bot.name })}
        </Pill>
      )}
      {!archived && (
        <div className={showRoutines ? "" : "profile-routines"}>
          <DetailsBody bot={bot} tasks={tasks} onOpenRoutine={onOpenRoutine} onCreate={onCreateRoutine} routinesOnly={showRoutines} />
        </div>
      )}
    </>
  );
}

function fullModelLabel(selection: ModelSelection | null | undefined, providers: Provider[], empty: string): string {
  return selection ? modelWithDetail(selection, providers, true) : empty;
}

/** Which model answers here. Lives with the Bot's other settings rather than in the writing row. */
export function ModelSection({ bot, threadId }: { bot: Bot; threadId: string | null }) {
  const t = useT();
  const main = botMainThreadKey(bot);
  const isMainView = !threadId || threadId === bot.mainThreadId || threadId === main;
  const key = isMainView ? main : threadId;
  const shell = useApp((s) => (key ? s.threads[key] : undefined));
  const project = useApp((s) => (bot.projectId ? s.projects[botScopedKey(bot, bot.projectId)] : undefined));
  const topic = useApp((s) => !!key && topicsOf(bot, s).keys.has(key));
  const sync = useApp((s) => s.botModelSync[botModelKey(bot)]);
  const environmentId = bot.activeEnvironmentId ?? bot.environmentId;
  const { providers } = useScopedModelLabelData({ threadId: key, environmentId });
  const [separate, setSeparate] = useState(false);
  const useOneRef = useRef<HTMLButtonElement>(null);
  const focusUseOneRef = useRef(false);
  const mainTriggerRef = useRef<HTMLButtonElement>(null);
  const singleTriggerRef = useRef<HTMLButtonElement>(null);
  const focusMainTriggerRef = useRef(false);
  const focusSingleTriggerRef = useRef(false);
  const busy = sync?.busy === true;
  const partial = sync?.partial ?? null;
  const relation = isMainView ? botModelRelation({ mainThreadId: bot.mainThreadId, mainThread: shell, project }) : null;
  const mainSelection = isMainView ? (shell?.modelSelection ?? null) : null;
  // The main chat already moved to the requested model; an old warning would claim it is still behind.
  const convergedPartial = Boolean(isMainView && partial && shell !== undefined && mainSelection !== null && modelSelectionsEqual(mainSelection, partial.requested));
  const activePartial = convergedPartial ? null : partial;
  const showRows = separate || relation === "divergent" || !!activePartial;
  useEffect(() => { setSeparate(false); }, [bot.slug]);
  useEffect(() => {
    if (isMainView && (relation === "divergent" || activePartial)) setSeparate(true);
  }, [isMainView, relation, activePartial]);
  useEffect(() => {
    if (convergedPartial) dismissBotModelSync(bot.slug);
  }, [convergedPartial, bot.slug]);
  useLayoutEffect(() => {
    if (!isMainView || activePartial || relation !== "aligned" || !separate || !focusUseOneRef.current) return;
    focusUseOneRef.current = false;
    useOneRef.current?.focus();
  }, [isMainView, activePartial, relation, separate]);
  useLayoutEffect(() => {
    if (!isMainView || !showRows || !focusMainTriggerRef.current) return;
    focusMainTriggerRef.current = false;
    mainTriggerRef.current?.focus();
  }, [isMainView, showRows]);
  useLayoutEffect(() => {
    if (!isMainView || showRows || relation !== "aligned" || activePartial || !focusSingleTriggerRef.current) return;
    focusSingleTriggerRef.current = false;
    singleTriggerRef.current?.focus();
  }, [isMainView, showRows, relation, activePartial]);
  const notSet = t("bots.details.modelNotSet");
  const triggerClass = "min-h-11 w-full min-w-0 rounded-xl bg-elevated px-3 py-1.5 hover:bg-hover disabled:opacity-50";

  const report = async (write: Promise<BotModelWriteResult>, quietPartial = true) => {
    try {
      const result = await write;
      if (result.status === "failed" || result.status === "uncertain" || (result.status === "partial" && !quietPartial)) {
        toast(result.error || t("bots.details.changeModelError"));
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : t("bots.details.changeModelError"));
    }
  };

  if (!isMainView) {
    const scope = topic ? t("bots.details.thisTopic") : t("bots.details.thisThread");
    const ownSelection = shell?.modelSelection ?? null;
    const fallbackSelection = !ownSelection && project?.defaultModelSelection ? project.defaultModelSelection : null;
    const value = ownSelection ?? project?.defaultModelSelection ?? null;
    const changeThread = (selection: ModelSelection) => {
      if (!key) return;
      void threadClient(key).dispatch({ type: "thread.model-selection.set", threadId: threadTarget(key).threadId, modelSelection: selection })
        .catch((error: unknown) => toast(error instanceof Error ? error.message : t("bots.details.changeModelError")));
    };
    return <div className="details-model"><DetailsSection title={t("bots.details.modelTitle")}>
      <div className="min-w-0 rounded-2xl bg-card px-3.5 py-3">
        <div className="text-[13px] font-medium">{scope}</div>
        <p className="text-[12px] text-muted">{t("bots.details.thisThreadHelp")}</p>
        {fallbackSelection && <p className="text-[12px] text-muted">{t("bots.details.thisThreadUsingDefault")}</p>}
        <ModelPicker threadId={key} environmentId={environmentId} value={value} onChange={changeThread}
          ariaLabel={`${scope}: ${fullModelLabel(value, providers, t("modelPicker.chooseModel"))}`}
          title={scope} triggerClassName={`mt-2 ${triggerClass}`} />
      </div>
    </DetailsSection></div>;
  }

  const defaultSelection = project?.defaultModelSelection ?? null;
  const changeAll = (selection: ModelSelection) => void report(setBotModel(bot.slug, selection));
  const changeDefault = (selection: ModelSelection) => { setSeparate(true); void report(setBotDefaultModel(bot.slug, selection)); };
  const changeMain = (selection: ModelSelection) => { setSeparate(true); void report(setBotMainThreadModel(bot.slug, selection)); };
  const useMainForNew = async (selection: ModelSelection) => {
    setSeparate(true);
    focusUseOneRef.current = true;
    try {
      const result = await setBotDefaultModel(bot.slug, selection);
      if (result.status !== "saved") {
        focusUseOneRef.current = false;
        if (result.status === "failed" || result.status === "uncertain") toast(result.error || t("bots.details.changeModelError"));
      }
    } catch (error) {
      focusUseOneRef.current = false;
      toast(error instanceof Error ? error.message : t("bots.details.changeModelError"));
    }
  };
  const retryMain = async () => {
    try {
      const result = await retryBotModelWrite(bot.slug);
      if (result && result.status !== "saved" && result.status !== "partial") toast(result.error || t("bots.details.changeModelError"));
    } catch (error) {
      toast(error instanceof Error ? error.message : t("bots.details.changeModelError"));
    }
  };

  if (relation === "project-only") {
    return <div className="details-model"><DetailsSection title={t("bots.details.modelTitle")}>
      <div className="min-w-0 rounded-2xl bg-card px-3.5 py-3">
        <ModelPicker threadId={main} environmentId={environmentId} value={defaultSelection} fallback={notSet} onChange={changeAll} disabled={busy}
          ariaLabel={`${t("bots.details.newThreads")}: ${fullModelLabel(defaultSelection, providers, notSet)}`}
          title={t("bots.details.newThreads")} triggerClassName={triggerClass} />
        <p className="mt-2 text-[12px] text-muted">{t("bots.details.modelNewThreadsHelp")}</p>
      </div>
    </DetailsSection></div>;
  }

  if (relation === "loading" && !separate && !activePartial) {
    const value = chatModelFrom(bot, shell, project);
    return <div className="details-model"><DetailsSection title={t("bots.details.modelTitle")}>
      <div className="min-w-0 rounded-2xl bg-card px-3.5 py-3">
        <ModelPicker threadId={main} environmentId={environmentId} value={value} onChange={changeAll} disabled={busy}
          ariaLabel={`${t("bots.details.modelTitle")}: ${fullModelLabel(value, providers, t("modelPicker.chooseModel"))}`}
          title={t("modelPicker.modelAndEffortAria")} triggerClassName={triggerClass} />
      </div>
    </DetailsSection></div>;
  }

  if (!showRows) {
    const value = defaultSelection ?? mainSelection;
    return <div className="details-model"><DetailsSection title={t("bots.details.modelTitle")}>
      <div className="min-w-0 rounded-2xl bg-card px-3.5 py-3">
        <ModelPicker threadId={main} environmentId={environmentId} value={value} onChange={changeAll} disabled={busy} triggerRef={singleTriggerRef}
          ariaLabel={`${t("bots.details.modelTitle")}: ${fullModelLabel(value, providers, notSet)}`}
          title={t("modelPicker.modelAndEffortAria")} triggerClassName={triggerClass} />
        <p className="mt-2 text-[12px] text-muted">{t("bots.details.modelSharedHelp")}</p>
        <button type="button" disabled={busy} onClick={() => { focusMainTriggerRef.current = true; setSeparate(true); }} className="-mx-2 mt-0.5 min-h-11 rounded-xl px-2 text-[12.5px] text-muted hover:text-fg disabled:opacity-50">{t("bots.details.setSeparately")}</button>
      </div>
    </DetailsSection></div>;
  }

  const onlyOptionsDiffer = relation === "divergent" && sameModelIdentity(mainSelection, defaultSelection) && !modelSelectionsEqual(mainSelection, defaultSelection);
  const partialOnlyOptions = Boolean(activePartial && sameModelIdentity(activePartial.savedProject, mainSelection) && !modelSelectionsEqual(activePartial.savedProject, mainSelection));
  const savedText = activePartial ? modelWithDetail(activePartial.savedProject, providers, partialOnlyOptions) : "";
  const currentText = activePartial ? (mainSelection ? modelWithDetail(mainSelection, providers, partialOnlyOptions) : notSet) : "";
  const partialText = !activePartial ? "" : activePartial.uncertain
    ? t("bots.details.modelPartialUncertainText", { saved: savedText })
    : mainSelection === null
      ? t("bots.details.modelPartialNoCurrentText", { saved: savedText })
      : t("bots.details.modelPartialText", { saved: savedText, current: currentText });
  const retrying = Boolean(activePartial && sync?.busy && sync.retrying === true);
  const mainDetail = onlyOptionsDiffer ? optionDetail(mainSelection!, providers) : "";
  const defaultDetail = onlyOptionsDiffer && defaultSelection ? optionDetail(defaultSelection, providers) : "";
  return <div className="details-model"><DetailsSection title={t("bots.details.modelTitle")}>
    <div className="min-w-0 rounded-2xl bg-card px-3.5 py-3">
      <div className="min-w-0 space-y-3">
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-[13px] font-medium">{t("bots.details.mainThread")}</span>
            {mainDetail && <span className="text-[12px] text-muted">{mainDetail}</span>}
          </div>
          <ModelPicker threadId={main} environmentId={environmentId} value={mainSelection} onChange={changeMain} disabled={busy} triggerRef={mainTriggerRef}
            ariaLabel={`${t("bots.details.mainThread")}: ${fullModelLabel(mainSelection, providers, notSet)}`}
            title={t("bots.details.mainThread")} triggerClassName={`mt-1.5 ${triggerClass}`} />
        </div>
        <div className="min-w-0">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-[13px] font-medium">{t("bots.details.newThreads")}</span>
            {defaultDetail && <span className="text-[12px] text-muted">{defaultDetail}</span>}
          </div>
          <p className="mt-0.5 text-[12px] text-muted">{t("bots.details.newThreadsHelp")}</p>
          <ModelPicker threadId={main} environmentId={environmentId} value={defaultSelection} fallback={notSet} onChange={changeDefault} disabled={busy}
            ariaLabel={`${t("bots.details.newThreads")}: ${fullModelLabel(defaultSelection, providers, notSet)}`}
            title={t("bots.details.newThreads")} triggerClassName={`mt-1.5 ${triggerClass}`} />
        </div>
      </div>
      {activePartial && (
        <div role={retrying ? "status" : "alert"} aria-live={retrying ? "polite" : undefined} className="mt-3 min-w-0 rounded-xl border border-line bg-elevated px-3 py-2.5">
          <p className="text-[13px] font-medium">{t("bots.details.modelPartialTitle")}</p>
          <p className="mt-1 break-words text-[12.5px] text-muted">{partialText}</p>
          {activePartial.error && <p className="mt-1 break-words text-[12px] text-muted">{activePartial.error}</p>}
          <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
            <button type="button" disabled={busy} onClick={() => void retryMain()} className="min-h-11 rounded-full bg-pill px-3.5 text-[12.5px] font-medium text-pill-fg disabled:opacity-50">{retrying ? t("bots.details.retryingMainThread") : t("bots.details.retryMainThread")}</button>
            <button type="button" disabled={busy} onClick={() => dismissBotModelSync(bot.slug)} className="min-h-11 rounded-full px-3 text-[12.5px] text-muted hover:text-fg disabled:opacity-50">{t("bots.details.dismissModelNotice")}</button>
          </div>
        </div>
      )}
      {!activePartial && relation === "divergent" && (
        <div className="mt-3 min-w-0">
          <p className="break-words text-[12.5px] text-muted">{t("bots.details.modelDivergentNote")}</p>
          {mainSelection && (
            <button type="button" disabled={busy} onClick={() => void useMainForNew(mainSelection)} className="-mx-2 mt-0.5 min-h-11 max-w-full rounded-xl px-2 text-left text-[12.5px] font-medium break-words text-fg hover:bg-hover disabled:opacity-50">{t("bots.details.useMainThreadForNew")}</button>
          )}
        </div>
      )}
      {!activePartial && separate && relation === "aligned" && (
        <div className="mt-3 min-w-0">
          <button ref={useOneRef} type="button" disabled={busy} onClick={() => { focusSingleTriggerRef.current = true; setSeparate(false); }} className="-mx-2 min-h-11 rounded-xl px-2 text-[12.5px] text-muted hover:text-fg disabled:opacity-50">{t("bots.details.useOneModelForBoth")}</button>
        </div>
      )}
    </div>
  </DetailsSection></div>;
}

/** Which machine hosts this Bot right now, plus native T3 ThreadHandoff ("Move to machine…"). */
export function BotMachineSection({ bot }: { bot: Bot }) {
  const t = useT();
  const machines = useApp((s) => s.machines);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [modelChoice, setModelChoice] = useState<{ environmentId: string; label: string; chosen: ModelSelection | null; error: string | null } | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const activeId = bot.activeEnvironmentId ?? bot.environmentId ?? "local";
  const current = machines?.find((m) => m.environmentId === activeId || (activeId === "local" && m.local));
  const others = machines
    ? machines.filter((m) => m.status === "online" && m.environmentId !== current?.environmentId && (m.route === "local" || m.route === "direct" || m.route === "linked"))
    : [];
  const othersKey = others.map((m) => m.environmentId).join("|");
  const mainKey = botMainThreadKey(bot);
  const shell = useApp((s) => (mainKey ? s.threads?.[mainKey] : undefined));
  const project = useApp((s) => (bot.projectId ? s.projects?.[botScopedKey(bot, bot.projectId)] : undefined));
  const currentModel = chatModelFrom(bot, shell, project);
  useEffect(() => { setModelChoice(null); setModelError(null); }, [bot.slug, activeId, target, othersKey]);
  if (!machines || machines.length < 2) return null;
  const offline = Boolean(current && current.status !== "online");
  const modelErrorText = (error: FailoverModelError) => {
    const machine = error.targetLabel ?? error.targetEnvironmentId ?? "";
    if (error.code === "NO_READY_MODEL_ON_TARGET") return t("chat.failover.noReadyModel", { machine });
    if (error.code === "TARGET_READ_FAILED") return t("chat.failover.targetReadFailed", { machine });
    if (error.code === "MODEL_UNAVAILABLE_ON_TARGET") {
      return error.requestedModel
        ? t("chat.failover.modelUnavailable", { model: error.requestedModel, machine })
        : t("chat.failover.modelUnavailableGeneric", { machine });
    }
    return t("chat.failover.modelRequired", { machine, bot: bot.name });
  };

  const moveBot = async () => {
    const dest = target || others[0]?.environmentId;
    if (!dest || !bot.mainThreadId) return;
    setBusy(true);
    try {
      const sourceEnv = current?.local ? undefined : current?.environmentId;
      await api.handoffStart({ sourceEnvironmentId: sourceEnv, threadId: bot.mainThreadId, targetEnvironmentId: dest, botSlug: bot.slug });
      toast(t("bots.details.movedTo", { bot: bot.name, machine: others.find((m) => m.environmentId === dest)?.label ?? dest }));
      await refreshBots();
    } catch (error) {
      toast(error instanceof Error ? error.message : t("bots.details.moveError"));
    } finally {
      setBusy(false);
    }
  };

  const failover = async (modelSelection?: ModelSelection) => {
    const dest = modelChoice?.environmentId ?? (target || others.find((m) => m.route === "local" || m.route === "direct")?.environmentId);
    setBusy(true);
    try {
      const res = await api.failoverBot(bot.slug, {
        ...(dest ? { targetEnvironmentId: dest } : {}),
        ...(modelSelection ? { modelSelection } : {}),
      });
      setModelChoice(null);
      setModelError(null);
      toast(t("chat.failover.activeOn", { bot: bot.name, target: res.target.label }));
      await refreshBots();
    } catch (error) {
      if (isFailoverModelError(error)) {
        const environmentId = error.targetEnvironmentId ?? dest ?? "";
        const label = error.targetLabel ?? others.find((m) => m.environmentId === environmentId)?.label ?? environmentId;
        if (error.code === "NO_READY_MODEL_ON_TARGET" || error.code === "TARGET_READ_FAILED") {
          setModelChoice(null);
          setModelError(modelErrorText(error));
        } else {
          setModelError(null);
          setModelChoice({
            environmentId,
            label,
            chosen: error.code === "MODEL_UNAVAILABLE_ON_TARGET" ? null : (modelSelection ?? null),
            error: error.code === "MODEL_UNAVAILABLE_ON_TARGET" ? modelErrorText(error) : null,
          });
        }
      } else {
        toast(error instanceof Error ? error.message : t("bots.details.failoverError"));
      }
    } finally {
      setBusy(false);
    }
  };

  return <div className="details-machine"><DetailsSection title={t("bots.details.activeMachineTitle")}>
    <div className="rounded-2xl bg-card px-3.5 py-3">
      <div className="flex items-center justify-between gap-2 text-[13.5px]">
        <span className="min-w-0 font-medium wrap-anywhere">{current?.label ?? t("bots.create.thisMachine")}</span>
        <span className="shrink-0 text-[12px] text-muted">{offline ? t("common.offline") : t("common.online")}</span>
      </div>
      {!bot.adopted && others.length > 0 && (
        <div className="details-machine-controls mt-2.5 flex flex-wrap gap-2">
          <div className="relative min-w-0 flex-[1_1_108px]">
            <select aria-label={t("bots.details.destinationMachineAria")} disabled={busy}
              value={target || others[0].environmentId} onChange={(e) => setTarget(e.target.value)}
              className="w-full cursor-pointer appearance-none truncate bg-elevated ps-3 pe-8 text-fg">
              {others.map((m) => <option key={m.environmentId} value={m.environmentId}>{m.label}</option>)}
            </select>
            <ChevronDown size={16} aria-hidden="true" className="pointer-events-none absolute end-2.5 top-1/2 -translate-y-1/2" />
          </div>
          {offline ? (
            <Pill variant="soft" disabled={busy} onClick={() => void failover(currentModel ?? undefined)}>
              {busy ? t("bots.details.continuing") : t("bots.details.continueHere")}
            </Pill>
          ) : (
            <Pill variant="soft" disabled={busy || !bot.mainThreadId} onClick={() => void moveBot()} title="Move this Bot's conversation and workspace via T3 Thread Handoff">
              <ArrowRightLeft size={15} aria-hidden="true" /> {busy ? t("bots.details.moving") : t("common.move")}
            </Pill>
          )}
        </div>
      )}
      {modelError && <p role="alert" className="mt-2 text-[12.5px] text-danger">{modelError}</p>}
      {modelChoice && (
        <div role="status" className="mt-3 flex min-w-0 flex-col gap-2 border-t border-line pt-3">
          <p className="text-[12.5px] text-muted">{t("chat.failover.chooseModelOnTarget", { machine: modelChoice.label, bot: bot.name })}</p>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <ModelPicker
              environmentId={modelChoice.environmentId}
              value={modelChoice.chosen}
              onChange={(selection) => setModelChoice((previous) => previous ? { ...previous, chosen: selection, error: null } : previous)}
              title={t("modelPicker.title")}
              triggerClassName="min-h-11 min-w-0 max-w-full rounded-2xl bg-card px-3 py-1.5 hover:bg-[var(--bg-hover)]"
            />
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy || !modelChoice.chosen} onClick={() => void failover(modelChoice.chosen ?? undefined)} className="min-h-11 rounded-full bg-pill px-3.5 text-[12.5px] font-medium text-pill-fg disabled:opacity-50">
                {busy ? t("bots.details.continuing") : t("common.continue")}
              </button>
              <button type="button" disabled={busy} onClick={() => { setModelChoice(null); setModelError(null); }} className="min-h-11 rounded-full bg-elevated px-3.5 text-[12.5px] font-medium disabled:opacity-50">
                {t("common.cancel")}
              </button>
            </div>
          </div>
          {modelChoice.error && <p role="alert" className="text-[12.5px] text-danger">{modelChoice.error}</p>}
        </div>
      )}
    </div>
  </DetailsSection></div>;
}

/** This Bot's own "Where coding work runs", over the default in Settings → Machines. Shown once other machines exist. */
function CodingWorkSection({ bot }: { bot: Bot }) {
  const t = useT();
  const machines = useApp((s) => s.machines);
  const global = useApp((s) => s.settings?.codingWork ?? null);
  if (!machines || machines.length < 2) return null;
  const inherit = t("bots.details.codingWorkInherit", { machine: global?.preferred?.label ?? t("bots.create.thisMachine") });
  return <div className="details-coding-work"><DetailsSection title={t("bots.details.codingWorkTitle")}><div className="overflow-hidden rounded-2xl bg-card">
    <CodingWorkRows value={bot.codingWork ?? null} machines={machines} inherit={inherit}
      onChange={(codingWork) => void updateBot(bot.slug, { codingWork })} />
  </div></DetailsSection></div>;
}

function DetailsPullRequests({ threadId }: { threadId: string }) {
  const t = useT();
  const state = useRuntimeWork(threadId);
  if (!state.pullRequests.length) return null;
  return (
    <div className="details-prs">
      <DetailsSection title={t("bots.details.pullRequestsTitle")}>
        <LinkedPRList key={threadId} state={state} />
      </DetailsSection>
    </div>
  );
}

/** This Bot's token use this week; the line opens Settings → Usage. */
function BotUsageLine({ bot }: { bot: Bot }) {
  const t = useT();
  const [total, setTotal] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    readBotUsage(7).then((data) => {
      if (live) setTotal(data.rows.filter((row) => row.bot === bot.slug).reduce((sum, row) => sum + totalIn(row) + row.output, 0));
    }).catch(() => {});
    return () => { live = false; };
  }, [bot.slug]);
  if (total === null) return null;
  return <div className="details-usage"><DetailsSection title={t("nav.usage")}>
    <button onClick={() => { useApp.setState({ settingsPane: "usage" }); openDialog("settings"); }} className="details-link flex min-h-11 w-full items-center justify-between gap-3 rounded-2xl bg-card px-3.5 text-left text-[13px] hover:bg-hover">
      {t("bots.details.usageTokensWeek", { tokens: formatTokens(total) })}
      <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-muted" />
    </button>
  </DetailsSection></div>;
}

export function AvatarDialog({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const bots = useApp((s) => s.bots);
  const legacyRevision = useLegacyValidatorRevision();
  const shared = useMemo(() => sharedObjects(Object.values(bots)), [bots, legacyRevision]);
  const draw = useAvatarDrawing(bot);
  return <AvatarEditorDialog initial={{ shape: bot.shape, color: bot.color, material: bot.material, avatarImage: bot.avatarImage, avatarPetdex: bot.avatarPetdex, avatarAnimation: bot.avatarAnimation, avatarDefinition: bot.avatarDefinition }} onSave={draft => updateBot(bot.slug, draft)} onClose={onClose} shared={shared} draw={draw} />;
}

function ProfileAction({ icon, label, detail, onClick, triggerRef }: { icon: React.ReactNode; label: string; detail?: string; onClick: () => void; triggerRef?: React.Ref<HTMLButtonElement> }) {
  return <button ref={triggerRef} className="flex w-full items-center gap-3 border-b border-line py-4 text-left last:border-0" onClick={onClick}><span className="text-muted">{icon}</span><span className="flex-1 text-[17px]">{label}</span><span className="text-[15px] text-muted">{detail}</span><ChevronRight size={18} className="text-muted" /></button>;
}

function DetailsBody({ bot, tasks, onOpenRoutine, onCreate, routinesOnly }: { bot: Bot; tasks: ScheduledTask[]; onOpenRoutine: (id: string) => void; onCreate: () => void; routinesOnly: boolean }) {
  const t = useT();
  // Nothing running (or no discovery here) means no section at all: Details stays for what exists.
  const hasDevServers = runningServers(useDevServers(bot)).length > 0;
  const [exporting, setExporting] = useState(false);
  const [sharingTemplate, setSharingTemplate] = useState(false);
  return (
    <>
      <DetailsRoutinesTab bot={bot} tasks={tasks} onOpenRoutine={onOpenRoutine} onCreate={onCreate} routinesOnly={routinesOnly} />
      {!routinesOnly && <>
        {hasDevServers && <DetailsSection title={t("bots.details.devServersTitle")}><DevServersRow bot={bot} /></DetailsSection>}
        <div className="notifications-setting"><DetailsSection title={t("bots.details.notificationsTitle")}>
          <div className="overflow-hidden rounded-2xl bg-card">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <div className="notifications-label hidden min-w-0 flex-1 text-[17px]">{t("bots.details.notificationsTitle")}</div>
              <div className="notifications-inline min-w-0 flex-1 text-[13px] text-muted">{t("bots.details.notificationsDesc")}</div>
              <Switch checked={bot.notifications !== false} onChange={(v) => updateBot(bot.slug, { notifications: v })} label={t("bots.details.notificationsTitle")} />
            </div>
            <DevicePushRow />
          </div>
          <p className="notifications-below hidden">Get notified when this Bot finishes or is waiting for you</p>
        </DetailsSection></div>
        <DetailsSection title={t("bots.details.folderTitle")}>
          <div className="flex items-center gap-2 rounded-2xl bg-card px-3.5 py-3 font-mono text-[11.5px] text-muted">
            <Folder size={13} className="shrink-0" />
            <span className="truncate" title={bot.workspaceRoot}>{bot.workspaceRoot}</span>
          </div>
        </DetailsSection>
        <DetailsSection title={t("bots.details.shareTitle")}>
          <div className="overflow-hidden rounded-2xl bg-card">
            <button type="button" onClick={() => setExporting(true)} className="min-h-11 w-full px-3.5 text-left text-[13px] hover:bg-hover">{t("bots.archive.exportButton")}</button>
            <button type="button" onClick={() => setSharingTemplate(true)} className="min-h-11 w-full border-t border-line px-3.5 text-left text-[13px] hover:bg-hover">Share as Template</button>
          </div>
        </DetailsSection>
        {exporting && <BotExportDialog bot={bot} onClose={() => setExporting(false)} />}
        {sharingTemplate && <ShareTemplateModal sourceBot={bot} onClose={() => setSharingTemplate(false)} />}
        <BotHandoffsActivity bot={bot} />
        <AuditTimeline bot={bot} />
      </>}
    </>
  );
}

function DevicePushRow() {
  const t = useT();
  const [status, setStatus] = useState<PushDeviceStatus | null>(null);
  useEffect(() => {
    void pushDeviceStatus().then(setStatus);
  }, []);
  const stateLabel = !status ? null : !status.supported || !status.secure ? t("common.unavailable") : status.subscribed ? t("common.on") : t("common.off");
  return (
    <button
      type="button"
      onClick={() => {
        useApp.setState({ settingsPane: "notifications" });
        openDialog("settings");
      }}
      className="flex min-h-11 w-full items-center justify-between border-t border-line px-3.5 py-2.5 text-left text-[12.5px] text-muted transition-colors hover:bg-hover hover:text-fg"
    >
      <span>{t("bots.details.pushOnDevice")}</span>
      <span className="flex items-center gap-1.5 font-medium">
        {stateLabel && <span className={clsx("rounded-full px-2 py-0.5 text-[11px]", status?.subscribed ? "bg-active text-fg" : "text-muted")}>{stateLabel}</span>}
        <ChevronRight size={14} className="text-muted" />
      </span>
    </button>
  );
}
