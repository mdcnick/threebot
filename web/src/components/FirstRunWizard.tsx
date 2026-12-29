// The first-run wizard: guided setup from nothing to a Bot you're chatting with (rules in lib/firstRun).
// Step 1 shows only while T3 Code doesn't answer, and installs and starts it in one click; step 2 only
// while no AI account is ready. With both ready the wizard opens straight on the Bot.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Download,
  Info,
  MessageCircle,
  ShieldCheck,
  Sparkles,
  Star,
  Zap,
} from "lucide-react";
import { Avatar, type AvatarState } from "./Avatar";
import { ProviderAccountList } from "./AddProviderButton";
import { Pill, Spinner } from "./ui";
import { completeT3Setup, createBot as createStoreBot, saveSettings, useApp } from "../store";
import { api, type SetupStatus } from "../lib/api";
import { STAR_URL, dismissedHere, rememberDismissedHere } from "../lib/starReminder";
import { colorHex } from "../../../shared/avatar-color.mts";
import { t3http } from "../lib/t3";
import {
  AUTONOMY_LEVELS,
  DEFAULT_AUTONOMY,
  STARTER_TEMPLATES,
  T3_INSTALL_URL,
  T3_SETUP_STEPS,
  accentTint,
  autonomyInstructions,
  firstStep,
  nextStep,
  previousStep,
  rememberFirstRunDone,
  stepPosition,
  templateById,
  visibleSteps,
  type AutonomyLevel,
  type StarterTemplate,
  type WizardStep,
} from "../lib/firstRun";
import { useT, type MessageKey, type TranslateFn } from "../i18n";

export type WizardBot = { slug: string; name: string };
export type WizardBotInput = { name: string; label: string; instructions: string; shape: string; color: string };

const CHECK_T3_TIMEOUT_MS = 4_000;
const defaultCheckT3 = async (): Promise<boolean> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_T3_TIMEOUT_MS);
  try {
    await t3http("/.well-known/t3/environment", { signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};
const defaultCreateBot = async (input: WizardBotInput): Promise<WizardBot> => {
  const bot = await createStoreBot(input);
  return { slug: bot.slug, name: bot.name };
};

/** The gateway's one-click T3 Code setup (GET /api/setup, POST /api/setup/t3). */
export type WizardSetup = {
  status: () => Promise<SetupStatus>;
  start: () => Promise<SetupStatus>;
  /** T3 Code answers now: reconnect the app to it. */
  connected?: () => void;
};
const defaultSetup: WizardSetup = { status: () => api.setupStatus(), start: () => api.setupT3(), connected: () => completeT3Setup() };
/** How often to ask how the one-click setup is going while it runs. */
const SETUP_POLL_MS = 1_000;
const setupStepIndex = (step: string | null | undefined) => T3_SETUP_STEPS.findIndex((item) => item.id === step);

const RAIL_LABEL_KEYS: Record<WizardStep, MessageKey> = {
  "connect-t3": "setup.wizard.rail.connectT3",
  account: "setup.wizard.rail.account",
  bot: "setup.welcome.meetFirstBot",
  celebrate: "setup.wizard.rail.celebrate",
};

const STEP_TITLE_KEYS: Record<WizardStep, MessageKey> = {
  "connect-t3": "setup.wizard.stepTitle.connectT3",
  account: "setup.wizard.rail.account",
  bot: "nav.createFirstBot",
  celebrate: "setup.wizard.stepTitle.celebrate",
};

const T3_STEP_LABEL_KEYS: Record<string, MessageKey> = {
  checking: "setup.wizard.t3Step.checking",
  installing: "setup.wizard.t3Step.installing",
  starting: "setup.wizard.t3Step.starting",
  token: "setup.wizard.t3Step.token",
  ready: "rooms.members.statusReady",
};

const AUTONOMY_KEYS: Record<AutonomyLevel, { title: MessageKey; short: MessageKey; detail: MessageKey; summary: MessageKey }> = {
  ask: {
    title: "setup.wizard.autonomy.askTitle",
    short: "setup.wizard.autonomy.askShort",
    detail: "setup.wizard.autonomy.askDetail",
    summary: "setup.wizard.autonomy.askTitle",
  },
  routine: {
    title: "setup.wizard.autonomy.routineTitle",
    short: "bots.routines.singular",
    detail: "setup.wizard.autonomy.routineDetail",
    summary: "setup.wizard.autonomy.routineShort",
  },
  full: {
    title: "setup.wizard.autonomy.fullTitle",
    short: "setup.wizard.autonomy.fullShort",
    detail: "setup.wizard.autonomy.fullDetail",
    summary: "setup.wizard.autonomy.fullTitle",
  },
};

const SHAPE_LABEL_KEYS: Record<string, MessageKey> = {
  ball: "setup.wizard.shape.ball",
  squircle: "setup.wizard.shape.squircle",
  hex: "setup.wizard.shape.hex",
  gem: "setup.wizard.shape.gem",
  cloud: "setup.wizard.shape.cloud",
  star: "setup.wizard.shape.star",
  drop: "setup.wizard.shape.drop",
};

const COLOR_LABEL_KEYS: Record<string, MessageKey> = {
  violet: "setup.wizard.color.violet",
  teal: "setup.wizard.color.teal",
  green: "setup.wizard.color.green",
  blue: "setup.wizard.color.blue",
  purple: "setup.wizard.color.purple",
  pink: "setup.wizard.color.pink",
  red: "setup.wizard.color.red",
  orange: "setup.wizard.color.orange",
  amber: "setup.wizard.color.amber",
  brown: "setup.wizard.color.brown",
  gray: "setup.wizard.color.gray",
};

const TEMPLATE_IDS = new Set(["blank", "reviewer", "triage", "researcher", "ops", "coordinator"]);

function localizedTemplate(option: StarterTemplate, t: TranslateFn) {
  if (!TEMPLATE_IDS.has(option.id)) {
    return { name: option.name, label: option.label, prompts: option.prompts };
  }
  return {
    name: t(`setup.wizard.template.${option.id}.name` as MessageKey),
    label: t(`setup.wizard.template.${option.id}.label` as MessageKey),
    prompts: [
      t(`setup.wizard.template.${option.id}.prompt1` as MessageKey),
      t(`setup.wizard.template.${option.id}.prompt2` as MessageKey),
      t(`setup.wizard.template.${option.id}.prompt3` as MessageKey),
    ] as [string, string, string],
  };
}

function localizedT3SetupAction(status: { t3Installed: boolean; t3Reachable: boolean }, t: TranslateFn): string {
  if (status.t3Reachable) return t("setup.wizard.stepTitle.connectT3");
  return status.t3Installed ? t("setup.wizard.t3Action.startAndConnect") : t("setup.wizard.t3Action.installAndConnect");
}

const AUTONOMY_ICON: Record<AutonomyLevel, typeof ShieldCheck> = {
  ask: ShieldCheck,
  routine: Sparkles,
  full: Zap,
};

const WIZARD_SHAPES = ["t3", "ball", "squircle", "hex", "gem", "cloud", "star", "drop"] as const;
const WIZARD_COLORS = ["violet", "teal", "green", "blue", "purple", "pink", "red", "orange", "amber", "brown", "gray"] as const;

const CREW_MEMBERS: ReadonlyArray<{ shape: string; color: string; size: number }> = [
  { shape: "hex", color: "orange", size: 40 },
  { shape: "squircle", color: "blue", size: 42 },
  { shape: "ball", color: "green", size: 48 },
  { shape: "drop", color: "pink", size: 42 },
  { shape: "cloud", color: "purple", size: 40 },
];

const normalizeWizardShape = (shape: string) => (shape === "sphere" ? "ball" : shape);

export function FirstRunWizard({
  onFinish,
  onOpenChat,
  onImport,
  onAutonomy,
  checkT3 = defaultCheckT3,
  createBot = defaultCreateBot,
  setup = defaultSetup,
}: {
  /** The wizard is done: with the Bot it made, or null when the user chose "Not now". */
  onFinish: (bot: WizardBot | null) => void;
  /** A starter prompt was picked: open the Bot's chat with it in the composer. */
  onOpenChat?: (bot: WizardBot, prompt: string) => void;
  /** "Import from existing agents" (ImportWorkspaceDialog). Hidden when not given. */
  onImport?: () => void;
  /** The chosen autonomy level, for the host to keep as a setting too. */
  onAutonomy?: (level: AutonomyLevel) => void;
  checkT3?: () => Promise<boolean>;
  createBot?: (input: WizardBotInput) => Promise<WizardBot>;
  setup?: WizardSetup;
}) {
  const t = useT();
  const [t3Ready, setT3Ready] = useState<boolean | null>(null);
  const [connectShown, setConnectShown] = useState(false);
  const [step, setStep] = useState<WizardStep | null>(null);
  const [checking, setChecking] = useState(false);
  const [connected, setConnected] = useState<string[]>([]);
  const [autonomy, setAutonomy] = useState<AutonomyLevel>(DEFAULT_AUTONOMY);
  const [templateId, setTemplateId] = useState(STARTER_TEMPLATES[0].id);
  const [shape, setShape] = useState(normalizeWizardShape(STARTER_TEMPLATES[0].shape));
  const [color, setColor] = useState(STARTER_TEMPLATES[0].color);
  const [name, setName] = useState(STARTER_TEMPLATES[0].name);
  const [named, setNamed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bot, setBot] = useState<WizardBot | null>(null);
  // Skipped the account step: an AI account was ready when the wizard got to it.
  const [accountReady, setAccountReady] = useState(false);
  const [showAccounts, setShowAccounts] = useState(false);
  // The one-click T3 Code setup: what the gateway says, and whether this run started it.
  const [t3Setup, setT3Setup] = useState<SetupStatus | null>(null);
  const [setupStarted, setSetupStarted] = useState(false);
  const [setupRequesting, setSetupRequesting] = useState(false);
  const setupApi = useRef(setup);
  setupApi.current = setup;
  const readyCountRef = useRef(0);
  // The last step also offers a GitHub star. Usage stats are asked later, once a Bot has answered
  // (SidebarReminders), so nobody is asked before trying Threebot.
  const [starred, setStarred] = useState(false);
  const starDismissed = useApp((s) => s.settings?.starReminderDismissed === true) || dismissedHere();

  // Asked once on open: a host passing a new function each render mustn't restart the wizard.
  const initialCheck = useRef(checkT3);
  useEffect(() => {
    let live = true;
    void initialCheck.current().catch(() => false).then((ready) => {
      if (!live) return;
      const accounts = ready && readyCountRef.current > 0;
      setT3Ready(ready);
      setConnectShown(!ready);
      setAccountReady(accounts);
      setStep(firstStep({ t3Ready: ready, accountReady: accounts }));
    });
    return () => { live = false; };
  }, []);

  const storeProviders = useApp((s) => s.providers);
  const readyProviders = useMemo(
    () => storeProviders.filter((p) => p.enabled && p.status === "ready"),
    [storeProviders],
  );
  const connectedIds = useMemo(() => {
    const ids = new Set<string>(connected);
    for (const p of readyProviders) {
      if (p.driver) ids.add(p.driver);
      if (p.instanceId) ids.add(p.instanceId);
    }
    return ids;
  }, [connected, readyProviders]);
  const readyCount = useMemo(() => {
    const unique = new Set<string>(connected);
    for (const p of readyProviders) unique.add(p.instanceId || p.driver);
    return unique.size;
  }, [connected, readyProviders]);
  const hasConnectedAccount = readyCount > 0;
  readyCountRef.current = readyCount;
  // T3 can answer before its providers arrive. Until the user touches the account step, a ready
  // account showing up later still skips it.
  const accountUntouched = useRef(true);

  const template = templateById(templateId);
  const templateCopy = useMemo(() => localizedTemplate(template, t), [template, t]);
  // Step 1 stays in this run's numbering once it was shown, even after T3 answers.
  const ready = t3Ready === true && !connectShown;
  const skips = useMemo(() => ({ t3Ready: ready, accountReady }), [ready, accountReady]);
  const steps = useMemo(() => visibleSteps(skips), [skips]);
  const currentIndex = step ? steps.indexOf(step) : -1;
  const advance = () => { setError(null); if (step) setStep(nextStep(step, skips)); };
  const back = step ? previousStep(step, skips) : null;
  const finish = (made: WizardBot | null) => {
    rememberFirstRunDone();
    onFinish(made);
  };
  const star = () => {
    setStarred(true);
    rememberDismissedHere();
    void saveSettings({ starReminderDismissed: true }).catch(() => { /* This browser remembers it anyway. */ });
  };

  // Always offer an Escape hatch while checking or stepping through setup (unless a creation request is in flight).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || busy || document.querySelector("[data-bot-modal]")) return;
      event.preventDefault();
      finish(step === "celebrate" ? bot : null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, step, bot]);

  /** T3 Code answers: on to the account step, or past it when an AI account is already ready. */
  const t3Connected = () => {
    const accounts = readyCountRef.current > 0;
    setError(null);
    setT3Ready(true);
    setAccountReady(accounts);
    setStep(nextStep("connect-t3", { t3Ready: false, accountReady: accounts }));
  };
  const recheck = async () => {
    setChecking(true);
    const answer = await checkT3().catch(() => false);
    setChecking(false);
    if (answer) t3Connected();
    else setError(t("setup.wizard.error.t3NotAnswering"));
  };

  const arrivedReady = readyProviders.length > 0;
  useEffect(() => {
    if (step !== "account" || !accountUntouched.current || !arrivedReady) return;
    setAccountReady(true);
    setStep(nextStep("account", { t3Ready: ready, accountReady: true }));
  }, [step, arrivedReady]);

  // Step 1 asks the gateway whether it can install and start T3 Code itself (only on this machine).
  useEffect(() => {
    if (step !== "connect-t3" || t3Setup) return;
    let live = true;
    void setupApi.current.status().then((status) => { if (live && status?.task) setT3Setup(status); }).catch(() => {});
    return () => { live = false; };
  }, [step, t3Setup]);
  const setupRunning = t3Setup?.task.state === "running";
  useEffect(() => {
    if (!setupRunning) return;
    const timer = window.setInterval(() => {
      void setupApi.current.status().then((status) => { if (status?.task) setT3Setup(status); }).catch(() => {});
    }, SETUP_POLL_MS);
    return () => window.clearInterval(timer);
  }, [setupRunning]);
  // Setup finished: once T3 Code answers, move on by itself.
  const setupDone = setupStarted && t3Setup?.task.state === "done" && !t3Setup.task.warning;
  useEffect(() => {
    if (!setupDone || step !== "connect-t3") return;
    let live = true;
    setupApi.current.connected?.();
    void checkT3().catch(() => false).then((answer) => {
      if (!live) return;
      if (answer) t3Connected();
      else setError(t("setup.wizard.error.t3StartingSlow"));
    });
    return () => { live = false; };
  }, [setupDone, step]);
  const startT3Setup = async () => {
    setSetupRequesting(true);
    setSetupStarted(true);
    setError(null);
    try {
      const status = await setupApi.current.start();
      if (status?.task) setT3Setup(status);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("setup.wizard.error.t3SetupFailed"));
    } finally {
      setSetupRequesting(false);
    }
  };

  const pickTemplate = (option: (typeof STARTER_TEMPLATES)[number]) => {
    setTemplateId(option.id);
    setShape(normalizeWizardShape(option.shape));
    setColor(option.color);
    if (!named) setName(localizedTemplate(option, t).name);
  };

  const create = async () => {
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    onAutonomy?.(autonomy);
    try {
      const made = await createBot({
        name: name.trim(),
        label: templateCopy.label,
        shape,
        color,
        instructions: `${template.instructions}\n\n${autonomyInstructions(autonomy)}`,
      });
      setBot(made);
      setStep("celebrate");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t("bots.create.error"));
    } finally {
      setBusy(false);
    }
  };

  const tinted = step === "bot" || step === "celebrate";
  const accentHex = colorHex(color);
  const style: CSSProperties = {
    background: tinted ? accentTint(color) : "var(--bg-app)",
    transition: "background 400ms ease",
  };
  const position = step ? stepPosition(step, skips) : null;

  const speech = useMemo((): { title: string; subtitle: string; state: AvatarState } => {
    if (!step) return { title: t("setup.wizard.checkingT3"), subtitle: t("setup.wizard.speech.checkingSubtitle"), state: "searching" };
    if (step === "connect-t3") {
      return t3Setup?.localAllowed && !t3Setup.remoteOnly
        ? { title: t("setup.wizard.speech.connectT3Title"), subtitle: t("setup.wizard.speech.connectT3OneClick"), state: "curious" }
        : { title: t("setup.wizard.speech.connectT3Title"), subtitle: t("setup.wizard.speech.connectT3Manual"), state: "curious" };
    }
    if (step === "account") {
      return hasConnectedAccount
        ? { title: t("setup.wizard.speech.accountReadyTitle"), subtitle: t("setup.wizard.speech.accountReadySubtitle"), state: "happy" }
        : { title: t("setup.wizard.speech.accountTitle"), subtitle: t("setup.wizard.speech.accountSubtitle"), state: "happy" };
    }
    if (step === "bot") return { title: t("setup.wizard.speech.botTitle"), subtitle: t("setup.wizard.speech.botSubtitle"), state: "excited" };
    return { title: t("setup.wizard.speech.celebrateTitle"), subtitle: t("setup.wizard.speech.celebrateSubtitle", { name: bot?.name ?? t("setup.wizard.yourBot") }), state: "celebrate" };
  }, [step, hasConnectedAccount, bot?.name, t3Setup, t]);

  const railSubtitle = (item: WizardStep): { text: string; ok?: boolean } | null => {
    if (item === "connect-t3" && t3Ready) return { text: t("common.connected"), ok: true };
    if (item === "account" && readyCount > 0) return { text: t("setup.wizard.connectedCount", { count: readyCount }), ok: true };
    if (item === "bot" && bot) return { text: t("setup.wizard.botIsReady", { name: bot.name }), ok: true };
    return null;
  };

  let body: ReactNode;
  let footer: ReactNode = null;

  if (!step) {
    body = (
      <div className="flex items-center gap-3 rounded-2xl border border-line bg-card/70 px-4 py-5" role="status">
        <Spinner />
        <div>
          <p className="text-[14px] font-medium text-fg">{t("setup.wizard.checkingT3")}</p>
          <p className="text-[12.5px] text-muted">{t("setup.wizard.checkingLocalServer")}</p>
        </div>
      </div>
    );
  } else if (step === "connect-t3") {
    const oneClick = Boolean(t3Setup?.localAllowed && !t3Setup.remoteOnly);
    const task = t3Setup?.task;
    const showProgress = setupStarted && task && (task.state === "running" || task.state === "done");
    const current = setupStepIndex(task?.step);
    const working = setupRequesting || setupRunning;
    const manual = (
      <div className="flex flex-wrap items-center gap-2">
        <a
          href={T3_INSTALL_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={clsx(
            "inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[13px] font-medium transition-opacity hover:opacity-90",
            oneClick ? "border border-line bg-elevated text-fg" : "bg-pill text-pill-fg",
          )}
        >
          <Download size={14} aria-hidden="true" />
          {t("setup.wizard.getT3Code")}
        </a>
        <Pill variant="soft" className="h-9 px-4" disabled={checking || working} onClick={() => void recheck()}>
          {checking ? t("common.checking") : t("common.checkAgain")}
        </Pill>
      </div>
    );
    body = (
      <>
        <p className="text-[14.5px] leading-relaxed text-muted">
          {oneClick
            ? t("setup.wizard.t3IntroOneClick")
            : t("setup.wizard.t3IntroManual")}
        </p>
        <div className="rounded-2xl border border-line bg-card/70 p-4">
          <div className="flex flex-wrap items-center gap-3.5">
            <div className="grid size-10 shrink-0 place-items-center rounded-xl border border-line bg-elevated">
              <Avatar shape="t3" color="violet" size={26} still />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-medium text-fg">
                {oneClick && t3Setup?.t3Installed ? t("setup.wizard.t3InstalledNotRunning") : t("setup.wizard.t3NotAnsweringYet")}
              </p>
              <p className="mt-0.5 text-[12.5px] text-muted">
                {oneClick ? t("setup.wizard.t3OneClickSub") : t("setup.wizard.t3ManualSub")}
              </p>
            </div>
            {oneClick ? (
              <Pill className="h-9 gap-1.5 px-5" data-setup-t3 disabled={working} onClick={() => void startT3Setup()}>
                {working ? <><Spinner />{t("common.settingUp")}</> : <>{localizedT3SetupAction(t3Setup!, t)}<ArrowRight size={14} aria-hidden="true" /></>}
              </Pill>
            ) : manual}
          </div>
          {showProgress && (
            <ol className="mt-4 space-y-1.5 border-t border-line pt-3.5" aria-label={t("setup.wizard.t3ProgressAria")} data-setup-progress>
              {T3_SETUP_STEPS.map((item, idx) => {
                const done = task.state === "done" || idx < current;
                const active = !done && idx === current;
                const labelKey = T3_STEP_LABEL_KEYS[item.id];
                return (
                  <li key={item.id} data-setup-step={item.id} data-state={done ? "done" : active ? "active" : "waiting"} className="flex items-center gap-2.5 text-[13px]">
                    <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">
                      {done ? <Check size={13} strokeWidth={2.5} className="text-success" /> : active ? <Spinner /> : <span className="size-1.5 rounded-full bg-line-strong" />}
                    </span>
                    <span className={done || active ? "text-fg" : "text-muted"}>{labelKey ? t(labelKey) : item.label}</span>
                  </li>
                );
              })}
              {task.message && task.state === "running" && <li className="ps-6.5 text-[12px] text-muted" role="status">{task.message}</li>}
            </ol>
          )}
          {setupStarted && task?.state === "error" && task.error && (
            <p className="mt-3 text-[12.5px] text-danger" role="alert">{task.error}</p>
          )}
          {setupStarted && task?.state === "done" && task.warning && (
            <p className="mt-3 text-[12.5px] text-muted" role="status">{task.warning}</p>
          )}
        </div>
        {oneClick && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[12.5px] text-muted">{t("setup.wizard.t3ManualPrefer")}</p>
            {manual}
          </div>
        )}
      </>
    );
  } else if (step === "account") {
    const touched = () => { accountUntouched.current = false; };
    body = (
      <div className="contents" onPointerDownCapture={touched} onKeyDownCapture={touched}>
        <p className="text-[14.5px] leading-relaxed text-muted">
          {readyCount > 0
            ? t("setup.wizard.accountReadyCount", { count: readyCount })
            : t("setup.wizard.accountIntro")}
        </p>
        <ProviderAccountList
          variant="grouped"
          connectedIds={connectedIds}
          onConnected={(provider) => { touched(); setConnected((list) => (list.includes(provider) ? list : [...list, provider])); }}
        />
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <p className="flex items-center gap-1.5 text-[12.5px] text-muted">
            <Info size={13} className="shrink-0 opacity-75" aria-hidden="true" />
            <span>{t("setup.wizard.accountHint")}</span>
          </p>
          {onImport && (
            <button
              type="button"
              className="text-[13px] text-muted underline underline-offset-2 transition-colors hover:text-fg"
              onClick={onImport}
            >
              {t("setup.wizard.importAgents")}
            </button>
          )}
        </div>
      </div>
    );
    footer = (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          {back ? (
            <Pill variant="soft" className="h-9 gap-1.5 px-4" onClick={() => { setError(null); setStep(back); }}>
              <ArrowLeft size={14} aria-hidden="true" />{t("common.back")}
            </Pill>
          ) : <span />}
        </div>
        <div className="flex items-center gap-3">
          {hasConnectedAccount && (
            <span className="text-[12.5px] font-medium text-success">
              {t("setup.wizard.connectedCount", { count: readyCount })}
            </span>
          )}
          <Pill className="h-9 gap-1.5 px-5" onClick={advance}>
            {hasConnectedAccount ? (
              <>{t("common.continue")}<ArrowRight size={14} aria-hidden="true" /></>
            ) : (
              t("setup.actions.skipForNow")
            )}
          </Pill>
        </div>
      </div>
    );
  } else if (step === "bot") {
    const previewTint = `color-mix(in srgb, ${accentHex} 14%, var(--bg-elevated))`;
    const badgeTint = `color-mix(in srgb, ${accentHex} 18%, transparent)`;
    body = (
      <>
        <p className="text-[14.5px] leading-relaxed text-muted">
          {t("setup.wizard.botIntro")}
        </p>
        {accountReady && (
          <div className="rounded-2xl border border-line bg-card/70 px-4 py-2.5" data-accounts-ready>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
              <Check size={14} className="shrink-0 text-success" aria-hidden="true" />
              <span className="font-medium text-fg">{t("setup.wizard.aiAccountsReady", { count: readyCount })}</span>
              <span className="text-muted" aria-hidden="true">·</span>
              <button
                type="button"
                aria-expanded={showAccounts}
                className="text-muted underline underline-offset-2 transition-colors hover:text-fg"
                onClick={() => setShowAccounts((open) => !open)}
              >
                {showAccounts ? t("common.done") : t("setup.wizard.addAnother")}
              </button>
            </div>
            {showAccounts && (
              <div className="mt-3">
                <ProviderAccountList
                  variant="grouped"
                  connectedIds={connectedIds}
                  onConnected={(provider) => setConnected((list) => (list.includes(provider) ? list : [...list, provider]))}
                />
              </div>
            )}
          </div>
        )}
        <div className="rounded-2xl border border-line bg-card/70 p-4 sm:p-5">
          <div className="grid grid-cols-1 gap-5 md:grid-cols-[204px_1fr]">
            {/* Live Bot portrait preview */}
            <div
              className="flex flex-col items-center justify-center rounded-2xl border border-line px-4 py-6 text-center transition-colors"
              style={{ background: previewTint }}
            >
              <Avatar shape={shape} color={color} size={104} state={busy ? "spawning" : "happy"} />
              <p className="mt-4 max-w-full truncate text-[17px] font-semibold text-fg">
                {name.trim() || templateCopy.name}
              </p>
              <span
                className="mt-1.5 inline-block max-w-full truncate rounded-full border border-line px-3 py-0.5 text-[11.5px] font-medium text-fg/90"
                style={{ background: badgeTint }}
              >
                {templateCopy.label}
              </span>
            </div>

            {/* Interactive customizer */}
            <div className="min-w-0 space-y-4">
              <div>
                <label htmlFor="wizard-bot-name" className="block text-[12px] font-medium text-muted">
                  {t("bots.edit.nameLabel")}
                </label>
                <input
                  id="wizard-bot-name"
                  aria-label={t("bots.create.namePlaceholder")}
                  value={name}
                  maxLength={60}
                  onChange={(event) => { setName(event.target.value); setNamed(true); }}
                  onKeyDown={(event) => { if (event.key === "Enter") void create(); }}
                  className="mt-1.5 h-10 w-full rounded-xl border border-line-strong bg-elevated px-3.5 text-[14.5px] font-medium text-fg outline-none transition-colors focus:border-accent"
                />
                <p className="mt-1 text-[11.5px] text-muted">{t("setup.wizard.botNameHint")}</p>
              </div>

              <div>
                <p className="text-[12px] font-medium text-muted">{t("bots.avatar.shape")}</p>
                <div className="mt-1.5 flex flex-wrap gap-2" role="radiogroup" aria-label={t("bots.avatar.shape")}>
                  {WIZARD_SHAPES.map((option) => {
                    const selected = shape === option;
                    const shapeKey = SHAPE_LABEL_KEYS[option];
                    return (
                      <button
                        key={option}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={option === "t3" ? t("setup.wizard.shapeThreebotAria") : t("setup.wizard.shapeAria", { shape: shapeKey ? t(shapeKey) : option })}
                        onClick={() => setShape(option)}
                        className={clsx(
                          "grid size-10 place-items-center rounded-xl border transition-all",
                          selected
                            ? "border-accent bg-active ring-1 ring-accent/40"
                            : "border-line bg-elevated/70 hover:border-line-strong hover:bg-hover",
                        )}
                      >
                        <Avatar shape={option} color={color} size={26} still />
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <p className="flex items-center gap-1.5 text-[12px] font-medium text-muted">
                  <span>{t("bots.avatar.color")}</span>
                  {shape === "t3" && <span className="font-normal text-muted/75">{t("setup.wizard.roomTint")}</span>}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-2" role="radiogroup" aria-label={t("bots.avatar.color")}>
                  {WIZARD_COLORS.map((swatch) => {
                    const selected = color === swatch;
                    const colorKey = COLOR_LABEL_KEYS[swatch];
                    return (
                      <button
                        key={swatch}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={t("setup.wizard.colorAria", { color: colorKey ? t(colorKey) : swatch })}
                        onClick={() => setColor(swatch)}
                        className={clsx(
                          "size-6 rounded-full transition-transform",
                          selected ? "scale-110 ring-2 ring-fg ring-offset-2 ring-offset-[var(--bg-elevated)]" : "opacity-85 hover:scale-105 hover:opacity-100",
                        )}
                        style={{ background: colorHex(swatch) }}
                      />
                    );
                  })}
                </div>
              </div>

              <div>
                <p className="text-[12px] font-medium text-muted">{t("setup.wizard.helpsWith")}</p>
                <div role="radiogroup" aria-label={t("setup.wizard.starterTemplateAria")} className="mt-1.5 flex flex-wrap gap-2">
                  {STARTER_TEMPLATES.map((option) => {
                    const selected = templateId === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-template={option.id}
                        onClick={() => pickTemplate(option)}
                        className={clsx(
                          "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12.5px] font-medium transition-colors",
                          selected
                            ? "border-accent bg-active text-fg"
                            : "border-line bg-elevated/70 text-muted hover:border-line-strong hover:text-fg",
                        )}
                      >
                        <span className="inline-block size-2 shrink-0 rounded-full" style={{ background: colorHex(option.color) }} aria-hidden="true" />
                        <span>{localizedTemplate(option, t).name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <p className="text-[12px] font-medium text-muted">{t("setup.wizard.autonomyLabel")}</p>
                <div role="radiogroup" aria-label={t("setup.wizard.autonomyAria")} className="mt-1.5 inline-flex max-w-full rounded-full border border-line bg-elevated/70 p-0.5">
                  {AUTONOMY_LEVELS.map((level) => {
                    const Icon = AUTONOMY_ICON[level.id];
                    const selected = autonomy === level.id;
                    const title = t(AUTONOMY_KEYS[level.id].title);
                    return (
                      <button
                        key={level.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={title}
                        title={title}
                        data-autonomy={level.id}
                        onClick={() => setAutonomy(level.id)}
                        className={clsx(
                          "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium whitespace-nowrap transition-colors",
                          selected ? "bg-pill text-pill-fg shadow-xs" : "text-muted hover:text-fg",
                        )}
                      >
                        <Icon size={13} aria-hidden="true" />
                        {t(AUTONOMY_KEYS[level.id].short)}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1.5 text-[11.5px] leading-snug text-muted" data-autonomy-detail>
                  {t("setup.wizard.autonomyDetailSuffix", { detail: t(AUTONOMY_KEYS[autonomy].detail) })}
                </p>
              </div>
            </div>
          </div>
        </div>
      </>
    );
    footer = (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {back && (
            <Pill variant="soft" className="h-9 gap-1.5 px-4" onClick={() => { setError(null); setStep(back); }}>
              <ArrowLeft size={14} aria-hidden="true" />{t("common.back")}
            </Pill>
          )}
          <Pill variant="ghost" onClick={() => finish(null)}>{t("cards.handoff.notNow")}</Pill>
        </div>
        <Pill className="h-9 gap-1.5 px-5" aria-label={t("bots.primary.createBot")} disabled={busy || !name.trim()} onClick={() => void create()}>
          {busy ? t("setup.wizard.creating") : (
            <>{t("setup.wizard.createNamedBot", { name: name.trim() || t("nav.commandPalette.kindBot") })}<ArrowRight size={14} aria-hidden="true" /></>
          )}
        </Pill>
      </div>
    );
  } else if (bot) {
    body = (
      <>
        <p className="text-[14.5px] leading-relaxed text-muted" data-greeting>
          {t("setup.wizard.greeting", { name: bot.name.trim() || t("setup.wizard.yourBot") })}
        </p>

        {/* Summary checklist */}
        <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-card/70 text-[13px]">
          <div className="flex items-center gap-3 px-4 py-2.5">
            <Check size={14} className="shrink-0 text-success" aria-hidden="true" />
            <span className="font-medium text-fg">T3 Code</span>
            <span className="text-muted">{t("setup.wizard.connectedOnComputer")}</span>
          </div>
          <div className="flex items-center gap-3 px-4 py-2.5">
            <Check size={14} className={clsx("shrink-0", hasConnectedAccount ? "text-success" : "text-muted")} aria-hidden="true" />
            <span className="font-medium text-fg">{t("setup.wizard.aiAccounts")}</span>
            <span className="text-muted">
              {hasConnectedAccount
                ? t("setup.wizard.accountsReady", { count: readyCount })
                : t("setup.wizard.accountsSkipped")}
            </span>
          </div>
          <div className="flex items-center gap-3 px-4 py-2.5">
            <Check size={14} className="shrink-0 text-success" aria-hidden="true" />
            <span className="font-medium text-fg">{bot.name}</span>
            <span className="text-muted">{templateCopy.label} · {t(AUTONOMY_KEYS[autonomy].summary)}</span>
          </div>
        </div>

        {/* Starter prompts */}
        <div className="space-y-2" aria-label={t("setup.wizard.starterPromptsAria")} role="group">
          <p className="text-[12px] font-medium text-muted">{t("setup.wizard.starterPromptsTitle")}</p>
          {templateCopy.prompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              data-starter-prompt
              className="group flex w-full items-center justify-between gap-3 rounded-2xl border border-line bg-card/70 px-4 py-3 text-start text-[13.5px] text-fg transition-colors hover:border-line-strong hover:bg-hover"
              onClick={() => { onOpenChat?.(bot, prompt); finish(bot); }}
            >
              <span>{prompt}</span>
              <ArrowRight size={14} className="shrink-0 text-muted transition-transform group-hover:translate-x-0.5 group-hover:text-fg" aria-hidden="true" />
            </button>
          ))}
        </div>

        {(!starDismissed || starred) && (
          <div data-wizard-star className="flex items-center gap-3 rounded-2xl border border-line bg-card/50 px-4 py-3 text-[13px]">
            <Star size={14} className="shrink-0 text-muted" aria-hidden="true" />
            <p className="min-w-0 flex-1 text-muted">{t("setup.wizard.starAsk")}</p>
            {starred
              ? <span role="status" className="shrink-0 text-[12.5px] font-medium text-success">{t("setup.wizard.starThanks")}</span>
              : <a href={STAR_URL} target="_blank" rel="noopener noreferrer" onClick={star} className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-pill-soft px-2.5 text-[12.5px] font-medium text-fg hover:bg-active">
                <Star size={13} aria-hidden="true" />{t("setup.wizard.starOnGithub")}
              </a>}
          </div>
        )}
      </>
    );
    footer = (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-[12px] text-muted">{t("setup.wizard.celebrateNote")}</span>
        <Pill className="h-9 gap-1.5 px-5" onClick={() => finish(bot)}>
          {t("setup.wizard.sayHiTo", { name: bot.name })}
          <MessageCircle size={14} aria-hidden="true" />
        </Pill>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("setup.wizard.dialogAria")}
      data-step={step ?? "checking"}
      data-accent={tinted ? accentHex : undefined}
      className="absolute inset-0 z-50 flex flex-col overflow-hidden bg-app text-fg lg:flex-row"
      style={style}
    >
      {/* Persistent setup rail on desktop */}
      <aside className="hidden w-[280px] shrink-0 flex-col border-r border-line bg-sidebar/85 px-6 py-7 lg:flex xl:w-[304px]">
        <div className="flex items-center gap-2.5">
          <Avatar shape="t3" color="violet" size={28} state="happy" />
          <span className="text-[15px] font-semibold tracking-tight text-fg">Threebot</span>
        </div>

        <div className="mt-7">
          <h2 className="text-[22px] font-semibold tracking-tight text-fg">{t("setup.title")}</h2>
          <p className="mt-1 text-[13px] text-muted">{t("setup.wizard.railSubtitle")}</p>
        </div>

        <ol className="mt-7 space-y-1.5" aria-label={t("setup.wizard.stepsAria")}>
          {steps.map((item, idx) => {
            const active = item === step;
            const completed = currentIndex > idx || (item === "celebrate" && Boolean(bot));
            const sub = railSubtitle(item);
            return (
              <li
                key={item}
                className={clsx(
                  "flex items-start gap-3 rounded-2xl px-3 py-2.5 transition-colors",
                  active && "bg-active",
                )}
              >
                <span
                  className={clsx(
                    "mt-0.5 grid size-6 shrink-0 place-items-center rounded-full text-[12px] font-semibold transition-colors",
                    completed && !active
                      ? "bg-[color-mix(in_srgb,var(--success,#3fa45b)_18%,transparent)] text-success"
                      : active
                        ? "bg-pill text-pill-fg"
                        : "border border-line-strong text-muted",
                  )}
                  aria-hidden="true"
                >
                  {completed && !active ? <Check size={13} strokeWidth={2.5} /> : idx + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <p className={clsx("text-[13.5px] leading-snug", active ? "font-medium text-fg" : completed ? "font-medium text-fg/90" : "text-muted")}>
                    {t(RAIL_LABEL_KEYS[item])}
                  </p>
                  {sub && (
                    <p className={clsx("mt-0.5 truncate text-[11.5px]", sub.ok ? "text-success" : "text-muted")}>
                      {sub.text}
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>

        <div className="mt-auto pt-6">
          <button
            type="button"
            onClick={() => finish(step === "celebrate" ? bot : null)}
            className="text-start transition-opacity hover:opacity-80"
          >
            <span className="block text-[13px] font-medium text-fg">{t("setup.wizard.skipTitle")}</span>
            <span className="mt-0.5 block text-[12px] text-muted">{t("setup.wizard.skipSubtitle")}</span>
          </button>
        </div>
      </aside>

      {/* Main setup stage */}
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[780px] flex-col justify-center px-4 py-6 sm:px-8 sm:py-10">
          <div className="flex flex-col overflow-hidden rounded-3xl border border-line bg-elevated/95 shadow-[var(--shadow-pop)]">
            {/* Animated crew & guide speech hero */}
            <div
              className="relative flex flex-wrap items-end justify-between gap-4 border-b border-line px-6 pt-6 pb-5 sm:px-8"
              style={{
                background: tinted
                  ? `radial-gradient(circle at 80% 35%, color-mix(in srgb, ${accentHex} 16%, transparent), transparent 65%)`
                  : "radial-gradient(circle at 80% 35%, color-mix(in srgb, var(--fg) 5%, transparent), transparent 65%)",
              }}
            >
              <div className="flex items-end gap-3.5">
                <Avatar shape="t3" color="violet" size={62} state={speech.state} />
                <div className="mb-1 max-w-[260px] rounded-2xl border border-line bg-card px-3.5 py-2 shadow-xs">
                  <p className="text-[12.5px] font-semibold text-fg">{speech.title}</p>
                  <p className="mt-0.5 text-[12px] leading-snug text-muted">{speech.subtitle}</p>
                </div>
              </div>

              <div className="hidden items-end gap-1.5 sm:flex" aria-hidden="true">
                {CREW_MEMBERS.map((member, index) => {
                  const replaceCenter = step === "celebrate" && bot && index === 2;
                  return (
                    <div key={`${member.shape}-${member.color}`} className="relative flex flex-col items-center">
                      {replaceCenter && (
                        <span className="mb-1.5 max-w-[120px] truncate rounded-full bg-[color-mix(in_srgb,var(--success,#3fa45b)_22%,var(--bg-elevated))] px-2 py-0.5 text-[10px] font-semibold tracking-wider text-success uppercase">
                          {t("setup.wizard.newCrewBadge", { name: bot.name })}
                        </span>
                      )}
                      <Avatar
                        shape={replaceCenter ? shape : member.shape}
                        color={replaceCenter ? color : member.color}
                        size={replaceCenter ? 56 : member.size}
                        state={replaceCenter ? "celebrate" : "idle"}
                      />
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Step content */}
            <div className="flex flex-col gap-4 px-6 py-6 sm:px-8 sm:py-7">
              <div className="flex items-center gap-2.5">
                {position && (
                  <p className="font-mono text-[11px] font-medium tracking-[0.14em] text-muted uppercase" data-position>
                    {t("cards.question.stepProgress", { current: position.index, total: position.total })}
                  </p>
                )}
                {position && (
                  <div className="flex items-center gap-1 lg:hidden" aria-hidden="true">
                    {Array.from({ length: position.total }, (_, idx) => (
                      <span
                        key={idx}
                        className={clsx(
                          "h-1.5 rounded-full transition-all",
                          idx + 1 === position.index ? "w-5 bg-pill" : idx + 1 < position.index ? "w-1.5 bg-fg/40" : "w-1.5 bg-line-strong",
                        )}
                      />
                    ))}
                  </div>
                )}
                {step !== "bot" && step !== "celebrate" && (
                  <button
                    type="button"
                    onClick={() => finish(null)}
                    className="ms-auto text-[12.5px] font-medium text-muted transition-colors hover:text-fg"
                  >
                    {t("cards.handoff.notNow")}
                  </button>
                )}
              </div>

              <h1 className="text-[26px] leading-tight font-semibold tracking-tight text-fg">
                {step ? t(STEP_TITLE_KEYS[step]) : t("setup.wizard.stepTitle.welcome")}
              </h1>

              {body}

              {error && (
                <p className="text-[13px] text-danger" role="alert">
                  {error}
                </p>
              )}
            </div>

            {/* Pinned bottom action bar */}
            {footer && (
              <div className="border-t border-line bg-card/40 px-6 py-4 sm:px-8">
                {footer}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
