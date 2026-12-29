import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, Bot as BotIcon, Globe, Library, RefreshCw, Search } from "lucide-react";
import { copyText } from "../lib/t3";
import { watchProviderData } from "../lib/providerData";
import { useFormat, useT, type TranslateFn } from "../i18n";
import {
  deleteSharedSkill, folderCompatibility, folderHarnessDrivers, hasWorkspaceSnapshot, parseSkills,
  promoteToShared, readBotSkills, readSharedLibrary, refreshWorkspaceSkills, replaceSkillSymlink,
  requestSkillsSync, resolveProviderDriver, setBotSkillDisabled, setInheritedSkill, shareBotSkill, skillHarness, skillScopeGroup, toggleSharedSkill,
  INHERITED_SKILL_STATES,
  type BotSkill, type BotSkills, type CanonicalSkill, type EffectiveSkill, type EffectiveSkillOrigin, type EffectiveSkills, type InheritedSkillReadOnly, type InheritedSkillState, type ProviderSkill, type SharedBotSkill,
  type SharedLibrary, type SharedLibrarySkill, type SkillHarness,
  type SkillTargetState,
} from "../lib/skillsApi";
import { botMainThreadKey, botProject, toast, useApp } from "../store";
import { Pill, Spinner, Switch } from "./ui";
import { ProviderInstanceIcon, PROVIDER_ICON_BY_DRIVER } from "./ProviderInstanceIcon";
import type { Bot } from "../lib/types";

type ProviderLike = { instanceId: string; displayName?: string; driver?: unknown; driverKind?: unknown };

/** One line per folder that is not up to date, in the words the folder itself explains. */
function targetNote(target: SkillTargetState, t: TranslateFn): string {
  switch (target.status) {
    case "unmanaged": return t("bots.skills.unmanagedNote", { destination: target.destination });
    case "modified": return t("bots.skills.modifiedNote", { destination: target.destination });
    case "git-tracked": return t("bots.skills.gitTrackedNote", { destination: target.destination });
    case "symlink": return t("bots.skills.symlinkNote", { destination: target.destination });
    case "pending": return t("bots.skills.pendingNote", { destination: target.destination });
    default: return "";
  }
}

function sourceNote(skill: BotSkill, harness: SkillHarness, t: TranslateFn) {
  const compatibility = folderCompatibility(harness, skill.folder);
  if (compatibility === "mismatch") return t("bots.skills.sourceMismatch", { folder: skill.folder, name: harness.name });
  if (compatibility === "unknown") return t("bots.skills.sourceUnknown", { folder: skill.folder });
  return t("bots.skills.sourceNotReported", { folder: skill.folder });
}

function shareNote(skill: BotSkill, harness: SkillHarness, t: TranslateFn) {
  if (folderCompatibility(harness, skill.folder) === "mismatch") return t("bots.skills.shareMismatch", { folder: skill.folder, name: harness.name });
  return t("bots.skills.shareNotShared", { folder: skill.folder });
}

const skillKey = (skill: BotSkill) => `${skill.folder}/${skill.name}`;

/** The harnesses as the folders name them, so a row reads "Claude, Codex" rather than an internal id. */
const EFFECTIVE_HARNESS_NAMES = { claude: "Claude", codex: "Codex", pi: "Pi", antigravity: "Antigravity" } as const;
type SkillHarnessName = keyof typeof EFFECTIVE_HARNESS_NAMES;

/** Where a skill came from, in the words the section uses for its rows. */
const ORIGIN_LABEL_KEYS: Record<EffectiveSkillOrigin, Parameters<TranslateFn>[0]> = {
  bot: "bots.skills.originBot",
  shared: "bots.skills.originShared",
  project: "bots.skills.originProject",
  user: "bots.skills.originUser",
  plugin: "bots.skills.originPlugin",
  harness: "bots.skills.originHarness",
};

/** The words for each project setting of an inherited skill. */
const INHERITED_STATE_KEYS: Record<InheritedSkillState, Parameters<TranslateFn>[0]> = {
  inherit: "bots.skills.inheritInherit",
  enable: "bots.skills.inheritEnable",
  disable: "bots.skills.inheritDisable",
};

/** Why a row's project setting is read only; a Managed copy has its own switch, so it needs no note. */
const READ_ONLY_KEYS: Partial<Record<InheritedSkillReadOnly, Parameters<TranslateFn>[0]>> = {
  "managed-copy": "bots.skills.readOnlyManagedCopy",
  plugin: "bots.skills.readOnlyPlugin",
  "other-harness": "bots.skills.readOnlyOtherHarness",
  "name-mismatch": "bots.skills.readOnlyNameMismatch",
  "name-unsupported": "bots.skills.readOnlyNameUnsupported",
};

/** Why none of this Bot's inherited skills can take a project setting. A remote Bot's page says so already. */
type InheritedBlock = Exclude<NonNullable<EffectiveSkills["inherited"]>, { available: true }>["reason"];
const INHERITED_BLOCK_KEYS: Partial<Record<InheritedBlock, Parameters<TranslateFn>[0]>> = {
  "t3-unsupported": "bots.skills.inheritedBlockedT3Unsupported",
  "t3-unreachable": "bots.skills.inheritedBlockedT3Unreachable",
  "no-project": "bots.skills.inheritedBlockedNoProject",
  adopted: "bots.skills.inheritedBlockedAdopted",
  "shared-project": "bots.skills.inheritedBlockedSharedProject",
  portable: "bots.skills.inheritedBlockedPortable",
};

/** Decorative harness/provider icons, always paired with visible text beside them. */
function HarnessIcons({ drivers }: { drivers: { driver: string; name: string }[] }) {
  const known = drivers.filter((entry) => PROVIDER_ICON_BY_DRIVER[entry.driver]);
  if (known.length === 0) return null;
  return <span className="skill-icons" aria-hidden="true">{known.map((entry) => <ProviderInstanceIcon key={entry.driver} driver={entry.driver} displayName={entry.name} className="size-4" iconClassName="size-4" />)}</span>;
}

function ProviderIconFor({ instanceId, providers }: { instanceId: string; providers: readonly ProviderLike[] }) {
  const driver = resolveProviderDriver(instanceId, providers);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (!driver || !PROVIDER_ICON_BY_DRIVER[driver]) return null;
  return <span className="skill-icons" aria-hidden="true"><ProviderInstanceIcon driver={driver} displayName={provider?.displayName ?? driver} className="size-4" iconClassName="size-4" /></span>;
}

/** Icons for every harness folder in which this skill's copy is confirmed synced. */
function SyncedHarnessIcons({ targets }: { targets: SkillTargetState[] }) {
  const drivers = targets.filter((target) => target.status === "synced").flatMap((target) => folderHarnessDrivers(target.root));
  const unique = drivers.filter((entry, index) => drivers.findIndex((other) => other.driver === entry.driver) === index);
  return <HarnessIcons drivers={unique} />;
}

function ReportedRows({ skills, providers, globe }: { skills: ProviderSkill[]; providers: readonly ProviderLike[]; globe?: boolean }) {
  const t = useT();
  return <ul className="skills-list">{skills.map((skill) => <li className="skill-row" key={skill.key}>
    <div>
      <strong>{skill.title}</strong>
      <small className="skill-meta">
        {globe && <span className="skill-origin-icon" aria-hidden="true"><Globe size={14} /></span>}
        <ProviderIconFor instanceId={skill.instanceId} providers={providers} />
        <span>{globe ? `${t("bots.skills.globalLabel")} · ${skill.provider} · ${skill.scope}` : `${skill.provider} · ${skill.scope}`}</span>
      </small>
      {skill.description && <p>{skill.description}</p>}
    </div>
    <Pill variant="soft" className="max-sm:min-h-11 shrink-0"
      aria-label={skill.enabled && skill.invocable ? t("bots.skills.copyCommandFor", { title: skill.title }) : undefined}
      disabled={!skill.enabled || !skill.invocable}
      onClick={() => void copyText(`/${skill.name}`).then(() => toast(t("bots.skills.commandCopied"))).catch(() => toast(t("bots.skills.commandCopyError")))}>{!skill.enabled ? t("bots.skills.disabled") : !skill.invocable ? t("bots.skills.agentOnly") : t("bots.skills.copyCommand")}</Pill>
  </li>)}</ul>;
}

function Section({ title, note, children }: { title: ReactNode; note?: string; children: ReactNode }) {
  return <section className="skills-section">
    <h3 className="skills-section-heading">{title}</h3>
    {note && <p className="skills-note">{note}</p>}
    {children}
  </section>;
}

export type SkillsViewProps =
  | { mode: "bot"; bot: Bot; onBack?: () => void; headingRef?: RefObject<HTMLHeadingElement | null> }
  | { mode: "overview"; initialQuery?: string };

type Part1Filter = "all" | "bot" | "global" | "unknown";
type Confirm =
  | { kind: "copy"; skill: BotSkill }
  | { kind: "replace"; slug: string; root: string; destination: string; title: string }
  | { kind: "removeShared"; skill: SharedLibrarySkill };

type Part1Row =
  | { kind: "canonical"; key: string; category: "bot"; skill: CanonicalSkill; parts: string[] }
  | { kind: "shared"; key: string; category: "bot"; skill: SharedBotSkill; parts: string[] }
  | { kind: "loose"; key: string; category: "bot"; skill: BotSkill; parts: string[] }
  | { kind: "effective"; key: string; category: "bot" | "global"; skill: EffectiveSkill; parts: string[] }
  | { kind: "provider"; key: string; category: "bot" | "global" | "unknown"; skill: ProviderSkill; parts: string[] };

/** Match metadata to the disk copy it describes. Provider reports have no reliable path and keep their commands. */
function addSkillOrigins(rows: Part1Row[], skills: EffectiveSkill[], t: TranslateFn) {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const origins = new Map<string, EffectiveSkill>();
  for (const skill of skills) {
    const managed = skill.enforcement === "enforced";
    const key = managed ? `${skill.origin === "shared" ? "shared" : "canonical"}:${skill.slug}` : `loose:${skill.source}/${skill.slug}`;
    const row = byKey.get(key);
    const parts = [skill.slug, skill.title, skill.description, skill.source, t(ORIGIN_LABEL_KEYS[skill.origin]), ...skill.harnesses];
    if (row) {
      origins.set(row.key, skill);
      row.parts.push(...parts);
    } else {
      const global = skill.origin === "user" || skill.origin === "plugin" || skill.origin === "harness";
      const base = `effective:${skill.origin}:${skill.slug}${skill.disabled ? ":off" : ""}`;
      const key = byKey.has(base) ? `${base}:${skill.source}` : base;
      const entry: Part1Row = { kind: "effective", key, skill, category: global ? "global" : "bot", parts };
      byKey.set(key, entry);
      rows.push(entry);
    }
  }
  return origins;
}

/**
 * The skills a provider reports, plus what a Bot's own workspace holds on disk. Each source reads,
 * fails and retries on its own, and nothing is fetched until this view is mounted: opening a Bot's
 * Details costs nothing until its Skills page is opened.
 *
 * `Refresh skills` only reads. Copying a canonical skill into the harness folders, or one harness
 * skill into the canonical folder, are two explicit actions with inline confirmations.
 */
export function SkillsView(props: SkillsViewProps) {
  const t = useT();
  const { locale } = useFormat();
  /** "Claude and Codex", "Pi and Antigravity", in the page's language. */
  const harnessList = (harnesses: readonly SkillHarnessName[]) => new Intl.ListFormat(locale, { type: "conjunction" }).format(harnesses.map((harness) => EFFECTIVE_HARNESS_NAMES[harness]));
  const bot = props.mode === "bot" ? props.bot : null;
  const providers = useApp((s) => s.providers) as ProviderLike[];
  const mainThreadKey = bot ? botMainThreadKey(bot) : null;
  const envKey = bot ? (bot.activeEnvironmentId ?? bot.environmentId ?? "") : "";
  const threadModel = useApp((s) => (mainThreadKey ? s.threads[mainThreadKey]?.modelSelection : undefined) ?? (bot?.mainThreadId ? s.threads[bot.mainThreadId]?.modelSelection : undefined));
  const projectModel = useApp((s) => (bot ? botProject(bot, s)?.defaultModelSelection : undefined));
  const [query, setQuery] = useState(props.mode === "overview" ? props.initialQuery ?? "" : "");
  const [filter, setFilter] = useState<Part1Filter>("all");
  const [skills, setSkills] = useState<ProviderSkill[] | null>(null);
  const [snapshot, setSnapshot] = useState(false);
  const [local, setLocal] = useState<BotSkills | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [providerError, setProviderError] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");
  const [providerAttempt, setProviderAttempt] = useState(0);
  const [workspaceAttempt, setWorkspaceAttempt] = useState(0);
  const [announcement, setAnnouncement] = useState("");
  const [hint, setHint] = useState("");
  const [syncing, setSyncing] = useState<{ key: string } | null>(null);
  const [sharing, setSharing] = useState<{ key: string } | null>(null);
  const [promoting, setPromoting] = useState<{ key: string } | null>(null);
  const [toggling, setToggling] = useState<{ key: string } | null>(null);
  const [policy, setPolicy] = useState<{ key: string } | null>(null);
  const [inheriting, setInheriting] = useState<{ key: string } | null>(null);
  const [replacing, setReplacing] = useState<{ key: string } | null>(null);
  const [deletingShared, setDeletingShared] = useState<string | null>(null);
  const [rowFailure, setRowFailure] = useState<{ key: string; message: string } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [library, setLibrary] = useState<SharedLibrary | null>(null);
  const [libraryError, setLibraryError] = useState("");
  const [libraryAttempt, setLibraryAttempt] = useState(0);
  const [managingSlug, setManagingSlug] = useState<string | null>(null);
  const botRevision = useRef(0);
  const refreshOp = useRef(0);
  const syncOp = useRef(0);
  const shareOp = useRef(0);
  const promoteOp = useRef(0);
  const toggleOp = useRef(0);
  const policyOp = useRef(0);
  const inheritOp = useRef(0);
  const replaceOp = useRef(0);
  const viewRef = useRef<HTMLDivElement | null>(null);
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const confirmTriggerRef = useRef<HTMLElement | null>(null);
  const restoreConfirmFocusRef = useRef(false);
  const pendingFocusRef = useRef<{ keys: string[]; index: number } | null>(null);
  const effectiveModel = bot ? threadModel ?? projectModel ?? bot.model ?? null : null;
  const harness = skillHarness(effectiveModel, providers);
  const botKey = bot ? [bot.slug, bot.workspaceRoot ?? "", envKey, mainThreadKey ?? "", effectiveModel?.instanceId ?? "", effectiveModel?.model ?? ""].join("\u0000") : "";

  useEffect(() => {
    setSkills(null);
    setSnapshot(false);
    setProviderError("");
    setRefreshing(false);
    setHint("");
    setAnnouncement("");
    setSyncing(null);
    setSharing(null);
    setPromoting(null);
    setToggling(null);
    setPolicy(null);
    setInheriting(null);
    setReplacing(null);
    setDeletingShared(null);
    setRowFailure(null);
    setConfirm(null);
    setFilter("all");
    setManagingSlug(null);
    pendingFocusRef.current = null;
    const cwd = bot?.workspaceRoot ?? null;
    const instanceId = effectiveModel?.instanceId ?? null;
    const stop = watchProviderData((value) => {
      try {
        setSkills(parseSkills(value, cwd));
        setSnapshot(hasWorkspaceSnapshot(value, cwd, instanceId));
        setProviderError("");
      } catch { setProviderError(t("bots.skills.providerError")); }
    }, () => setProviderError(t("bots.skills.providerError")), mainThreadKey);
    return stop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botKey, providerAttempt]);

  useEffect(() => () => {
    botRevision.current++;
    refreshOp.current++;
    syncOp.current++;
    shareOp.current++;
    promoteOp.current++;
    toggleOp.current++;
    policyOp.current++;
    inheritOp.current++;
    replaceOp.current++;
  }, [botKey]);

  useEffect(() => {
    setLocal(null);
    setWorkspaceError("");
    const slug = bot?.slug;
    if (!slug) return;
    const controller = new AbortController();
    void readBotSkills(slug, controller.signal).then((result) => {
      if (!controller.signal.aborted) setLocal(result);
    }, () => {
      if (!controller.signal.aborted) setWorkspaceError(t("bots.skills.workspaceError"));
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botKey, workspaceAttempt]);

  // Settings › Skills loads the shared library; 404 hides the section, errors show an inline Retry.
  useEffect(() => {
    if (props.mode !== "overview") return;
    setLibraryError("");
    const controller = new AbortController();
    void readSharedLibrary(controller.signal).then((result) => {
      if (!controller.signal.aborted) { setLibrary(result); setLibraryError(""); }
    }).catch((error) => {
      if (!controller.signal.aborted) {
        setLibrary(null);
        setLibraryError(error instanceof Error && error.message ? error.message : t("bots.skills.sharedFailed"));
      }
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.mode, libraryAttempt]);

  const reported = skills ?? [];
  const currentInstance = effectiveModel?.instanceId ?? null;
  const visible = bot ? (currentInstance ? reported.filter((skill) => skill.instanceId === currentInstance) : []) : reported;
  const found = local?.available ? local.skills : [];
  const canonical = local?.available ? local.canonical : [];
  const sharedAll = local?.available ? local.shared : [];
  const manifestError = local?.available === true && local.manifestError;
  const canonicalSlugs = new Set(canonical.map((skill) => skill.slug));
  // Only a synced copy suppresses the workspace-disk row: a blocked copy must stay visible where it sits.
  const coveredTargets = new Set([
    ...canonical.flatMap((skill) => skill.targets.filter((target) => target.status === "synced").map((target) => `${target.root}/${skill.slug}`)),
    ...sharedAll.filter((skill) => skill.enabled && skill.availability === "available" && !skill.overriddenByBot)
      .flatMap((skill) => skill.targets.filter((target) => target.status === "synced").map((target) => `${target.root}/${skill.slug}`)),
  ]);
  const shareable = (skill: BotSkill) => !canonicalSlugs.has(skill.name);
  const other = found.filter((skill) => !coveredTargets.has(skillKey(skill)));

  const scopes = visible.map((skill) => skillScopeGroup(skill.scope));
  const classified = Boolean(bot) && snapshot && scopes.every((group) => group !== "unknown");
  const forWorkspace = classified ? visible.filter((_, index) => scopes[index] === "workspace") : [];
  const providerWide = classified ? visible.filter((_, index) => scopes[index] === "global") : [];
  const unsplit = classified ? [] : visible;

  const needle = query.trim().toLowerCase();
  const matches = (...parts: (string | null | undefined)[]) => !needle || parts.some((part) => (part ?? "").toLowerCase().includes(needle));

  const part1Rows: Part1Row[] = [
    ...canonical.map((skill): Part1Row => ({ kind: "canonical", key: `canonical:${skill.slug}`, category: "bot", skill, parts: [skill.slug, skill.title, skill.description] })),
    ...sharedAll.filter((skill) => skill.enabled && !skill.overriddenByBot).map((skill): Part1Row => ({ kind: "shared", key: `shared:${skill.slug}`, category: "bot", skill, parts: [skill.slug, skill.title, skill.description] })),
    ...other.map((skill): Part1Row => ({ kind: "loose", key: `loose:${skillKey(skill)}`, category: "bot", skill, parts: [skill.name, skill.title, skill.description, skill.folder] })),
    ...forWorkspace.map((skill): Part1Row => ({ kind: "provider", key: `provider:${skill.key}`, category: "bot", skill, parts: [skill.name, skill.title, skill.description, skill.provider, skill.scope] })),
    ...providerWide.map((skill): Part1Row => ({ kind: "provider", key: `provider:${skill.key}`, category: "global", skill, parts: [skill.name, skill.title, skill.description, skill.provider, skill.scope] })),
    ...unsplit.filter(() => props.mode === "bot").map((skill): Part1Row => ({ kind: "provider", key: `provider:${skill.key}`, category: "unknown", skill, parts: [skill.name, skill.title, skill.description, skill.provider, skill.scope] })),
  ];
  const effective = local?.available ? local.effective : undefined;
  const origins = addSkillOrigins(part1Rows, effective?.skills ?? [], t);
  const presentCategories = [...new Set(part1Rows.map((row) => row.category))];
  const showFilters = props.mode === "bot" && presentCategories.length >= 2;
  const activeFilter: Part1Filter = showFilters && (filter === "all" || presentCategories.includes(filter)) ? filter : "all";
  const shownPart1 = part1Rows.filter((row) => matches(...row.parts) && (activeFilter === "all" || row.category === activeFilter));

  const availableShared = sharedAll.filter((skill) => !skill.enabled && skill.availability === "available" && !skill.overriddenByBot);
  const shownAvailableShared = availableShared.filter((skill) => matches(skill.slug, skill.title, skill.description, ...skill.usedBy.map((entry) => entry.name)));
  const showPart2 = props.mode === "bot" && Boolean(local?.available) && availableShared.length > 0;

  const shownLibrary = (library?.skills ?? []).filter((skill) => matches(skill.slug, skill.title, skill.description, ...skill.usedBy.map((entry) => entry.name)));
  const shownUnsplit = unsplit.filter((skill) => matches(skill.name, skill.title, skill.description, skill.provider, skill.scope));
  const total = props.mode === "overview" ? shownUnsplit.length + shownLibrary.length : shownPart1.length + shownAvailableShared.length;
  const pending = (!skills && !providerError) || (Boolean(bot?.slug) && !local && !workspaceError);
  const status = refreshing ? t("bots.skills.refreshing") : pending ? t("bots.skills.loading") : t("bots.skills.countShown", { count: total });
  const notice = announcement || status;
  const anyBusy = Boolean(syncing || sharing || promoting || toggling || policy || inheriting || replacing || deletingShared);

  const focusFallback = () => {
    const trigger = confirmTriggerRef.current;
    if (trigger?.isConnected) { trigger.focus({ preventScroll: true }); return; }
    const search = viewRef.current?.querySelector<HTMLInputElement>(".skills-search input");
    const heading = (props.mode === "bot" ? props.headingRef?.current : null) ?? viewRef.current?.querySelector<HTMLElement>(".skills-title");
    (search ?? heading)?.focus({ preventScroll: true });
  };

  const closeConfirm = (restoreFocus = true) => {
    restoreConfirmFocusRef.current = restoreFocus;
    setConfirm(null);
  };

  useEffect(() => {
    // Focus the page heading once the lazily loaded view mounts in bot Details mode.
    if (props.mode === "bot") props.headingRef?.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (confirm) {
      confirmRef.current?.focus({ preventScroll: true });
    } else if (restoreConfirmFocusRef.current) {
      restoreConfirmFocusRef.current = false;
      focusFallback();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirm]);

  useEffect(() => {
    if (!confirm) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeConfirm();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirm]);

  // After a row leaves Part 1 (a shared skill turned off) or the shared library (a skill removed),
  // land on the next row, else the previous, else the search box, else the heading — always scoped to this view.
  useEffect(() => {
    const pendingFocus = pendingFocusRef.current;
    if (!pendingFocus || (!local && !library)) return;
    pendingFocusRef.current = null;
    const rows = [...(viewRef.current?.querySelectorAll<HTMLElement>("[data-skill-row]") ?? [])];
    if (rows.some((row) => row.dataset.skillRow === pendingFocus.keys[pendingFocus.index])) return;
    const wanted = pendingFocus.keys[pendingFocus.index + 1] ?? pendingFocus.keys[pendingFocus.index - 1];
    const target = wanted ? rows.find((row) => row.dataset.skillRow === wanted) : undefined;
    if (target) {
      (target.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled])") ?? target).focus({ preventScroll: true });
      return;
    }
    focusFallback();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [local, library]);

  const captureRowFocus = (key: string) => {
    const keys = [...(viewRef.current?.querySelectorAll<HTMLElement>("[data-skill-row]") ?? [])].map((row) => row.dataset.skillRow ?? "");
    const index = keys.indexOf(key);
    if (index >= 0) pendingFocusRef.current = { keys, index };
  };

  const refresh = async () => {
    if (!bot || refreshing) return;
    setWorkspaceAttempt((count) => count + 1);
    if (!effectiveModel) {
      setHint(t("bots.skills.noModelNotice"));
      return;
    }
    const startedAt = botRevision.current;
    const op = ++refreshOp.current;
    const current = () => startedAt === botRevision.current && op === refreshOp.current;
    setHint("");
    setAnnouncement("");
    setRefreshing(true);
    try {
      const result = await refreshWorkspaceSkills(effectiveModel.instanceId, bot.workspaceRoot, mainThreadKey);
      if (current()) {
        setSkills(parseSkills(result, bot.workspaceRoot));
        setSnapshot(hasWorkspaceSnapshot(result, bot.workspaceRoot, effectiveModel.instanceId));
        setProviderError("");
      }
    } catch {
      if (current()) setProviderError(t("bots.skills.providerError"));
    } finally {
      if (current()) setRefreshing(false);
    }
  };

  const refreshProvider = async (current: () => boolean) => {
    if (!bot || !effectiveModel) return;
    try {
      const result = await refreshWorkspaceSkills(effectiveModel.instanceId, bot.workspaceRoot, mainThreadKey);
      if (!current()) return;
      setSkills(parseSkills(result, bot.workspaceRoot));
      setSnapshot(hasWorkspaceSnapshot(result, bot.workspaceRoot, effectiveModel.instanceId));
      setProviderError("");
    } catch {
      if (current()) setProviderError(t("bots.skills.providerError"));
    }
  };

  const retrySync = async (slug: string, title: string, failureKey: string) => {
    if (!bot || syncing || sharing || promoting || toggling || replacing) return;
    const startedAt = botRevision.current;
    const op = ++syncOp.current;
    const current = () => startedAt === botRevision.current && op === syncOp.current;
    setRowFailure(null);
    setAnnouncement("");
    setSyncing({ key: failureKey });
    try {
      const result = await requestSkillsSync(bot.slug);
      if (!current()) return;
      setLocal(result);
      const bySlug = (targets: SkillTargetState[] | undefined) => targets ?? [];
      const targets = [...bySlug(result.canonical.find((entry) => entry.slug === slug)?.targets), ...bySlug(result.shared.find((entry) => entry.slug === slug)?.targets)];
      setHint("");
      setAnnouncement(targets.length > 0 && targets.every((target) => target.status === "synced")
        ? t("bots.skills.syncedBoth", { title })
        : t("bots.skills.syncedPartial", { title }));
    } catch (error) {
      if (!current()) return;
      setRowFailure({ key: failureKey, message: error instanceof Error && error.message ? error.message : t("bots.skills.syncFailed") });
    } finally {
      if (current()) setSyncing(null);
    }
  };

  const share = async (skill: BotSkill) => {
    if (!bot || sharing || syncing || promoting || toggling || replacing) return;
    const key = skillKey(skill);
    const startedAt = botRevision.current;
    const op = ++shareOp.current;
    const current = () => startedAt === botRevision.current && op === shareOp.current;
    setRowFailure(null);
    setAnnouncement("");
    setSharing({ key });
    try {
      const result = await shareBotSkill(bot.slug, { sourceFolder: skill.folder, slug: skill.name });
      if (!current()) return;
      setLocal(result);
      const targets = result.adopted?.targets ?? [];
      const settled = targets.length > 0 && targets.every((target) => target.status === "synced");
      setHint("");
      setAnnouncement(settled ? t("bots.skills.copiedBoth", { title: skill.title }) : t("bots.skills.copiedPartial", { title: skill.title }));
      if (effectiveModel) await refreshProvider(current);
      else setHint(t("bots.skills.noModelShare"));
    } catch (error) {
      if (!current()) return;
      setRowFailure({ key, message: error instanceof Error && error.message ? error.message : t("bots.skills.shareFailed") });
    } finally {
      if (current()) setSharing(null);
    }
  };

  const promote = async (skill: CanonicalSkill) => {
    if (!bot || promoting || anyBusy) return;
    const startedAt = botRevision.current;
    const op = ++promoteOp.current;
    const current = () => startedAt === botRevision.current && op === promoteOp.current;
    setRowFailure(null);
    setAnnouncement("");
    setPromoting({ key: skill.slug });
    try {
      const result = await promoteToShared(bot.slug, skill.slug);
      if (!current()) return;
      setLocal(result);
      setAnnouncement(t("bots.skills.addedToLibrary", { title: skill.title }));
    } catch (error) {
      if (!current()) return;
      setRowFailure({ key: `promote:${skill.slug}`, message: error instanceof Error && error.message ? error.message : t("bots.skills.promoteFailed") });
    } finally {
      if (current()) setPromoting(null);
    }
  };

  /** Stop one Bot loading one of its own skills: Threebot owns the copies, so they leave its folders. */
  const setDisabled = async (entry: EffectiveSkill, disabled: boolean) => {
    if (!bot || policy || anyBusy) return;
    const startedAt = botRevision.current;
    const op = ++policyOp.current;
    const current = () => startedAt === botRevision.current && op === policyOp.current;
    setRowFailure(null);
    setAnnouncement("");
    setPolicy({ key: entry.slug });
    try {
      const result = await setBotSkillDisabled(bot.slug, entry.slug, disabled);
      if (!current()) return;
      setLocal(result);
      setAnnouncement(disabled ? t("bots.skills.skillTurnedOff", { title: entry.title }) : t("bots.skills.skillTurnedOn", { title: entry.title }));
      // What the projection actually did, so a copy left alone is never mistaken for one that went away.
      const summary = result.summary;
      const notes = [
        summary && summary.deleted > 0 ? t("bots.skills.removeSummary", { deleted: summary.deleted }) : "",
        summary && summary.conflicts > 0 ? t("bots.skills.removeConflicts", { count: summary.conflicts }) : "",
        result.incomplete ? t("bots.skills.incompleteNote") : "",
      ].filter(Boolean);
      setHint(notes.join(" "));
    } catch (error) {
      if (!current()) return;
      setRowFailure({ key: `policy:${entry.slug}`, message: error instanceof Error && error.message ? error.message : t("bots.skills.policyFailed") });
    } finally {
      if (current()) setPolicy(null);
    }
  };

  /**
   * Inherit, Enable or Disable one inherited skill for this Bot only. The setting lives in the Bot's own T3
   * project and covers every copy with that name; the gateway checks again that it is this Bot's alone.
   */
  const setInherited = async (entry: EffectiveSkill, state: InheritedSkillState) => {
    if (!bot || !(entry.t3?.editable || (entry.t3?.clearable && state === "inherit")) || inheriting || anyBusy || entry.t3.state === state) return;
    const startedAt = botRevision.current;
    const op = ++inheritOp.current;
    const current = () => startedAt === botRevision.current && op === inheritOp.current;
    const key = `inherited:${entry.t3.name.toLowerCase()}`;
    setRowFailure(null);
    setAnnouncement("");
    setInheriting({ key });
    try {
      const result = await setInheritedSkill(bot.slug, entry.t3.name, state);
      if (!current()) return;
      setLocal(result);
      setAnnouncement(t("bots.skills.inheritedSaved", { title: entry.title }));
    } catch (error) {
      if (!current()) return;
      setRowFailure({ key, message: error instanceof Error && error.message ? error.message : t("bots.skills.inheritedFailed") });
    } finally {
      if (current()) setInheriting(null);
    }
  };

  const toggleShared = async (targetBotSlug: string, skillSlug: string, title: string, enabled: boolean, captureKey?: string) => {
    if (toggling || anyBusy) return;
    if (captureKey && !enabled) captureRowFocus(captureKey);
    const startedAt = botRevision.current;
    const op = ++toggleOp.current;
    const current = () => startedAt === botRevision.current && op === toggleOp.current;
    const failureKey = `toggle:${targetBotSlug}:${skillSlug}`;
    setRowFailure(null);
    setAnnouncement("");
    setToggling({ key: `${targetBotSlug}:${skillSlug}` });
    try {
      const result = await toggleSharedSkill(targetBotSlug, skillSlug, enabled);
      if (!current()) return;
      if (bot && targetBotSlug === bot.slug) setLocal(result);
      setAnnouncement(enabled ? t("bots.skills.sharedAdded", { title }) : t("bots.skills.sharedRemoved", { title }));
      if (!bot || targetBotSlug !== bot.slug) {
        const fresh = await readSharedLibrary().catch(() => null);
        if (current() && fresh) setLibrary(fresh);
      }
    } catch (error) {
      if (!current()) return;
      pendingFocusRef.current = null;
      setRowFailure({ key: failureKey, message: error instanceof Error && error.message ? error.message : t("bots.skills.sharedFailed") });
    } finally {
      if (current()) setToggling(null);
    }
  };

  const replaceLink = async (request: Extract<Confirm, { kind: "replace" }>) => {
    if (!bot || replacing || anyBusy) return;
    const startedAt = botRevision.current;
    const op = ++replaceOp.current;
    const current = () => startedAt === botRevision.current && op === replaceOp.current;
    const key = `${request.root}/${request.slug}`;
    setRowFailure(null);
    setAnnouncement("");
    setReplacing({ key });
    try {
      const result = await replaceSkillSymlink(bot.slug, { root: request.root, slug: request.slug });
      if (!current()) return;
      setLocal(result);
      setHint("");
      setAnnouncement(t("bots.skills.linkReplaced", { title: request.title, path: request.destination }));
      if (effectiveModel) await refreshProvider(current);
      else setHint(t("bots.skills.noModelShare"));
    } catch (error) {
      if (!current()) return;
      setRowFailure({ key: `replace:${key}`, message: error instanceof Error && error.message ? error.message : t("bots.skills.replaceFailed") });
    } finally {
      if (current()) setReplacing(null);
    }
  };

  const removeShared = async (skill: SharedLibrarySkill) => {
    if (deletingShared || anyBusy) return;
    captureRowFocus(`library:${skill.slug}`);
    const op = ++toggleOp.current;
    const current = () => op === toggleOp.current;
    setRowFailure(null);
    setAnnouncement("");
    setDeletingShared(skill.slug);
    try {
      const result = await deleteSharedSkill(skill.slug);
      if (!current()) return;
      setLibrary(result.library);
      if (managingSlug === skill.slug) setManagingSlug(null);
      setConfirm(null);
      setAnnouncement(t("bots.skills.sharedRemovedFromLibrary", { title: skill.title }));
    } catch (error) {
      if (!current()) return;
      pendingFocusRef.current = null;
      setRowFailure({ key: `library:${skill.slug}`, message: error instanceof Error && error.message ? error.message : t("bots.skills.deleteFailed") });
    } finally {
      if (current()) setDeletingShared(null);
    }
  };

  const executeConfirm = () => {
    if (!confirm) return;
    if (confirm.kind === "copy") {
      const skill = confirm.skill;
      setConfirm(null);
      void share(skill);
    } else if (confirm.kind === "replace") {
      const request = confirm;
      setConfirm(null);
      void replaceLink(request);
    } else {
      void removeShared(confirm.skill);
    }
  };

  const openConfirm = (next: Confirm, event: { currentTarget: HTMLElement }) => {
    confirmTriggerRef.current = event.currentTarget;
    setConfirm(next);
  };

  const renderConfirm = (matches: boolean, text: string, busy: boolean) => {
    if (!matches) return null;
    return <div className="skill-inline-confirm" data-skills-confirm="" tabIndex={-1} ref={confirmRef} role="group" aria-label={t("bots.skills.confirmLabel")}>
      <p>{text}</p>
      <div className="skill-confirm-actions">
        <Pill variant="soft" className="max-sm:min-h-11" disabled={busy} onClick={executeConfirm}>{busy ? <Spinner /> : null}{confirm?.kind === "copy" ? t("bots.skills.copySkill") : confirm?.kind === "replace" ? t("bots.skills.replaceSymlink") : t("bots.skills.removeSkill")}</Pill>
        <Pill variant="ghost" className="max-sm:min-h-11" disabled={busy} onClick={() => closeConfirm()}>{t("common.cancel")}</Pill>
      </div>
    </div>;
  };

  const targetNotes = (targets: SkillTargetState[]) => {
    const behind = targets.filter((target) => target.status !== "synced");
    const settled = targets.length > 0 && behind.length === 0;
    return { behind, settled, pending: behind.some((target) => target.status === "pending") };
  };

  /**
   * One line per folder that is behind, with its own replace action when that exact folder link is
   * replaceable. The button's visible text names the folder, so two blocked folders never read the
   * same and its accessible name starts with that same text (WCAG 2.5.3).
   */
  const targetLine = (slug: string, title: string, target: SkillTargetState) => {
    const label = t("bots.skills.replaceFolderLink", { folder: target.root });
    const busy = replacing?.key === `${target.root}/${slug}`;
    return <span key={target.root} className="skills-destination skill-target-line">
      <span className="skill-target-text">{targetNote(target, t)}</span>
      {!manifestError && target.replaceableSymlink === true && <Pill variant="soft" className="shrink-0" aria-label={`${label} (${target.destination})`} disabled={busy || anyBusy} onClick={(event) => openConfirm({ kind: "replace", slug, root: target.root, destination: target.destination, title }, event)}>
        {busy ? <Spinner /> : null}{label}
      </Pill>}
    </span>;
  };

  const notesBlock = (slug: string, title: string, manifestPaused: string | null, settled: boolean, behind: SkillTargetState[]) => {
    if (manifestPaused) return manifestPaused;
    if (settled) return t("bots.skills.bothFolders");
    const needs = behind.some((target) => target.status !== "pending");
    return <>{needs && <span className="skills-destination">{t("bots.skills.needsAttention")}</span>}{behind.map((target) => targetLine(slug, title, target))}</>;
  };

  const replaceFailuresFor = (slug: string, targets: SkillTargetState[]) => targets.map((target) => {
    const key = `replace:${target.root}/${slug}`;
    return rowFailure?.key === key ? <small key={key} role="alert" className="skills-row-error">{rowFailure.message}</small> : null;
  });

  const rowFailureFor = (key: string) => rowFailure?.key === key ? <small role="alert" className="skills-row-error">{rowFailure.message}</small> : null;

  const originNote = (skill: EffectiveSkill) => <>
    <span>{t(ORIGIN_LABEL_KEYS[skill.origin])}</span>
    {skill.origin !== "shared" && <span className="skills-destination">{skill.source}</span>}
    <span>{skill.harnesses.map((harness) => EFFECTIVE_HARNESS_NAMES[harness]).join(", ")}</span>
    {!skill.t3?.editable && <span>{t(skill.enforcement === "enforced" ? "bots.skills.loadEnforced" : "bots.skills.loadSuggested")}</span>}
    {skill.disabled && <span>{t("bots.skills.disabled")}</span>}
  </>;
  /** What the Bot's T3 project setting does to an inherited row, and why it can't be changed when it can't. */
  const inheritedNote = (skill: EffectiveSkill) => {
    const control = skill.t3;
    // Managed controls affect copies on disk. A T3-level rule can still suppress those copies.
    if (!control || (skill.enforcement === "enforced" && !control.clearable && !control.environmentOff)) return null;
    const readOnly = control.readOnly ? READ_ONLY_KEYS[control.readOnly] : undefined;
    return <small className="skills-source skill-meta">
      {control.off && <span>{t("bots.skills.inheritedOff")}</span>}
      {control.state === "enable" && control.editable && <span>{t("bots.skills.inheritedOn")}</span>}
      {control.state === "inherit" && control.environmentOff && <span>{t("bots.skills.inheritedEnvironmentOff")}</span>}
      {control.partial && <span>{t("bots.skills.inheritedScope", { reaches: harnessList(control.partial.reaches), untouched: harnessList(control.partial.untouched) })}</span>}
      {control.editable && control.copies > 1 && <span>{t("bots.skills.inheritedCopies", { count: control.copies, name: control.name })}</span>}
      {readOnly && <span>{t(readOnly, { name: control.name })}</span>}
      {control.clearable && <span>{t("bots.skills.inheritedStale", { name: control.name })}</span>}
    </small>;
  };
  /** Inherit / Enable / Disable where the gateway verified T3 enforces it for this Bot alone; only Inherit where it clears a stale setting. */
  const inheritedSwitch = (skill: EffectiveSkill) => {
    const control = skill.t3;
    if (!control?.editable && !control?.clearable) return null;
    const busy = inheriting?.key === `inherited:${control.name.toLowerCase()}`;
    const label = t("bots.skills.inheritedFor", { title: skill.title });
    if (!control.editable) return <Pill variant="soft" className="min-h-11" disabled={anyBusy}
      aria-label={`${t("bots.skills.inheritInherit")} · ${label}`} onClick={() => void setInherited(skill, "inherit")}>
      {busy && <Spinner />}{t("bots.skills.inheritInherit")}
    </Pill>;
    return <select value={control.state} aria-label={label} aria-busy={busy || undefined} disabled={anyBusy}
      onChange={event => void setInherited(skill, event.currentTarget.value as InheritedSkillState)}
      className="ml-auto min-h-11 max-w-full rounded-xl border border-line bg-elevated px-2 text-[14px] text-fg">
      {INHERITED_SKILL_STATES.map(state => <option key={state} value={state}>{t(INHERITED_STATE_KEYS[state])}</option>)}
    </select>;
  };
  const inheritedFailure = (skill: EffectiveSkill) => skill.t3 ? rowFailureFor(`inherited:${skill.t3.name.toLowerCase()}`) : null;

  const policySwitch = (skill: EffectiveSkill) => skill.enforcement === "enforced" && <span className="skill-switch">
    <Switch checked={!skill.disabled} label={t("bots.skills.loadInBot", { title: skill.title })} busy={policy?.key === skill.slug} disabled={anyBusy} onChange={(next) => void setDisabled(skill, !next)} />
  </span>;

  const renderPart1Row = (row: Part1Row) => {
    const origin = origins.get(row.key);
    if (row.kind === "effective") {
      const { skill } = row;
      return <li className="skill-row" key={row.key} data-skill-row={row.key}>
        <div>
          <strong>{skill.title}</strong>
          {skill.description && <p>{skill.description}</p>}
          <small className="skills-source skill-meta">{originNote(skill)}</small>
          {inheritedNote(skill)}
          {skill.enforcement === "enforced" && rowFailureFor(`policy:${skill.slug}`)}
          {inheritedFailure(skill)}
        </div>
        {policySwitch(skill)}
        {inheritedSwitch(skill)}
      </li>;
    }
    if (row.kind === "canonical") {
      const skill = row.skill;
      const { behind, settled, pending } = targetNotes(skill.targets);
      const busy = syncing?.key === `sync:${skill.slug}`;
      const sharedEntry = sharedAll.find((entry) => entry.slug === skill.slug);
      const inLibrary = Boolean(sharedEntry && (sharedEntry.availability === "available" || sharedEntry.availability === "unreadable"));
      const promotingBusy = promoting?.key === skill.slug;
      const replaceBusy = skill.targets.some((target) => target.replaceableSymlink && replacing?.key === `${target.root}/${skill.slug}`);
      return <li className="skill-row" key={row.key} data-skill-row={row.key}>
        <div>
          <strong>{skill.title}</strong>
          {skill.description && <p>{skill.description}</p>}
          <small className="skills-source skill-meta">
            <span className="skill-origin-icon" aria-hidden="true"><BotIcon size={14} /></span>
            <SyncedHarnessIcons targets={skill.targets} />
            {origin ? originNote(origin) : <span>{t("bots.skills.thisBot")}</span>}
            {!origin?.disabled && <span className="skills-targets">{notesBlock(skill.slug, skill.title, manifestError ? t("bots.skills.manifestPaused") : null, settled, behind)}</span>}
            {sharedEntry?.overriddenByBot && <span className="skills-destination">{t("bots.skills.botOverridesShared")}</span>}
          </small>
          {origin && inheritedNote(origin)}
          {rowFailureFor(`sync:${skill.slug}`)}
          {rowFailureFor(`policy:${skill.slug}`)}
          {rowFailureFor(`promote:${skill.slug}`)}
          {origin && inheritedFailure(origin)}
          {replaceFailuresFor(skill.slug, skill.targets)}
          {renderConfirm(confirm?.kind === "replace" && confirm.slug === skill.slug && skill.targets.some((target) => target.destination === confirm.destination), t("bots.skills.replaceSymlinkConfirm", { path: confirm?.kind === "replace" ? confirm.destination : "" }), replaceBusy)}
        </div>
        <div className="skill-actions max-sm:ml-0 max-sm:w-full">
          {inLibrary
            ? <span className="skill-meta">{t("bots.skills.alreadyInShared")}</span>
            : local?.available && <Pill variant="soft" className="max-sm:min-h-11" aria-label={t("bots.skills.addToSharedFor", { title: skill.title })} disabled={promotingBusy || anyBusy} onClick={() => void promote(skill)}>{promotingBusy ? <Spinner /> : null}{t("bots.skills.addToShared")}</Pill>}
          {pending && !origin?.disabled && !manifestError && <Pill variant="soft" className="max-sm:min-h-11" aria-label={t("bots.skills.retrySyncFor", { title: skill.title })} disabled={busy || anyBusy} onClick={() => void retrySync(skill.slug, skill.title, `sync:${skill.slug}`)}>{busy ? <Spinner /> : null}{t("bots.skills.retrySync")}</Pill>}
          {origin && policySwitch(origin)}
          {origin && inheritedSwitch(origin)}
        </div>
      </li>;
    }
    if (row.kind === "shared") {
      const skill = row.skill;
      const { behind, settled, pending } = targetNotes(skill.targets);
      const busy = syncing?.key === `sync-shared:${skill.slug}`;
      const togglingBusy = toggling?.key === `${bot?.slug}:${skill.slug}`;
      const replaceBusy = replacing?.key.endsWith(`/${skill.slug}`) ?? false;
      const note = skill.availability === "missing" ? t("bots.skills.sharedMissingNote") : skill.availability === "unreadable" ? t("bots.skills.sharedUnreadableNote") : null;
      return <li className="skill-row" key={row.key} data-skill-row={row.key}>
        <div>
          <strong>{skill.title}</strong>
          {skill.description && <p>{skill.description}</p>}
          <small className="skills-source skill-meta">
            <span className="skill-origin-icon" aria-hidden="true"><Library size={14} /></span>
            {skill.availability === "available" && <SyncedHarnessIcons targets={skill.targets} />}
            {origin ? originNote(origin) : <span>{t("bots.skills.sharedLibraryLabel")}</span>}
            {!origin?.disabled && <span className="skills-targets">{note ?? notesBlock(skill.slug, skill.title, manifestError ? t("bots.skills.manifestPaused") : null, settled, behind)}</span>}
          </small>
          {origin && inheritedNote(origin)}
          {rowFailureFor(`sync-shared:${skill.slug}`)}
          {rowFailureFor(`policy:${skill.slug}`)}
          {rowFailureFor(`toggle:${bot?.slug}:${skill.slug}`)}
          {origin && inheritedFailure(origin)}
          {replaceFailuresFor(skill.slug, skill.targets)}
          {renderConfirm(confirm?.kind === "replace" && confirm.slug === skill.slug && skill.targets.some((target) => target.destination === confirm.destination), t("bots.skills.replaceSymlinkConfirm", { path: confirm?.kind === "replace" ? confirm.destination : "" }), replaceBusy)}
        </div>
        <div className="skill-actions max-sm:ml-0 max-sm:w-full">
          {origin ? <>
            <Pill variant="ghost" aria-label={t("bots.skills.removeFromBot", { title: skill.title })} disabled={anyBusy} onClick={() => void toggleShared(bot?.slug ?? "", skill.slug, skill.title, false, row.key)}>{t("common.remove")}</Pill>
            {policySwitch(origin)}
            {inheritedSwitch(origin)}
          </> : <span className="skill-switch"><Switch checked={skill.enabled} label={bot ? t("bots.skills.useSkillInBot", { title: skill.title, bot: bot.name }) : skill.title} busy={togglingBusy} disabled={togglingBusy || anyBusy} onChange={(next) => void toggleShared(bot?.slug ?? "", skill.slug, skill.title, next, row.key)} /></span>}
          {pending && !origin?.disabled && skill.availability === "available" && !manifestError && <Pill variant="soft" className="max-sm:min-h-11" aria-label={t("bots.skills.retrySyncFor", { title: skill.title })} disabled={busy || anyBusy} onClick={() => void retrySync(skill.slug, skill.title, `sync-shared:${skill.slug}`)}>{busy ? <Spinner /> : null}{t("bots.skills.retrySync")}</Pill>}
        </div>
      </li>;
    }
    if (row.kind === "loose") {
      const skill = row.skill;
      const key = skillKey(skill);
      const canShare = Boolean(local?.available && !manifestError && shareable(skill));
      const busy = sharing?.key === key;
      const isConfirming = confirm?.kind === "copy" && skillKey(confirm.skill) === key;
      return <li className="skill-row" key={row.key} data-skill-row={row.key}>
        <div>
          <strong>{skill.title}</strong>
          {skill.description && <p>{skill.description}</p>}
          <HarnessIcons drivers={folderHarnessDrivers(skill.folder)} />
          {origin && <small className="skills-source skill-meta">{originNote(origin)}</small>}
          {origin && inheritedNote(origin)}
          <small className="skills-source">{canShare ? shareNote(skill, harness, t) : sourceNote(skill, harness, t)}</small>
          {rowFailureFor(key)}
          {origin && inheritedFailure(origin)}
          {renderConfirm(isConfirming, t("bots.skills.copySkillConfirm", { folder: skill.folder, slug: skill.name }), busy)}
        </div>
        {(canShare || origin?.t3?.editable || origin?.t3?.clearable) && <div className="skill-actions max-sm:ml-0 max-sm:w-full">
          {canShare && <Pill variant="soft" className="max-sm:min-h-11 max-sm:w-full" aria-label={t("bots.skills.makeAvailableFor", { title: skill.title, folder: skill.folder })} disabled={busy || anyBusy || isConfirming} onClick={(event) => openConfirm({ kind: "copy", skill }, event)}>
            {busy ? t("bots.skills.sharingLabel", { title: skill.title }) : t("bots.skills.makeAvailable")}
          </Pill>}
          {origin && inheritedSwitch(origin)}
        </div>}
      </li>;
    }
    const skill = row.skill;
    const global = row.category === "global";
    return <li className="skill-row" key={row.key} data-skill-row={row.key}>
      <div>
        <strong>{skill.title}</strong>
        <small className="skill-meta">
          {global && <span className="skill-origin-icon" aria-hidden="true"><Globe size={14} /></span>}
          <ProviderIconFor instanceId={skill.instanceId} providers={providers} />
          <span>{global ? `${t("bots.skills.globalLabel")} · ${skill.provider} · ${skill.scope}` : `${skill.provider} · ${skill.scope}`}</span>
        </small>
        {skill.description && <p>{skill.description}</p>}
      </div>
      <Pill variant="soft" className="max-sm:min-h-11 shrink-0"
        aria-label={skill.enabled && skill.invocable ? t("bots.skills.copyCommandFor", { title: skill.title }) : undefined}
        disabled={!skill.enabled || !skill.invocable}
        onClick={() => void copyText(`/${skill.name}`).then(() => toast(t("bots.skills.commandCopied"))).catch(() => toast(t("bots.skills.commandCopyError")))}>{!skill.enabled ? t("bots.skills.disabled") : !skill.invocable ? t("bots.skills.agentOnly") : t("bots.skills.copyCommand")}</Pill>
    </li>;
  };

  const renderAvailableSharedRow = (skill: SharedBotSkill) => {
    const busy = toggling?.key === `${bot?.slug}:${skill.slug}`;
    const names = skill.usedBy.map((entry) => entry.name);
    const visibleUsedBy = names.length === 0
      ? t("bots.skills.usageCount", { count: 0 })
      : names.length > 2
        ? t("bots.skills.usedBy", { names: `${names.slice(0, 2).join(", ")} ${t("bots.skills.usedByMore", { count: names.length - 2 })}` })
        : t("bots.skills.usedBy", { names: names.join(", ") });
    return <li className="skill-row" key={`available:${skill.slug}`} data-skill-row={`available:${skill.slug}`}>
      <div>
        <strong>{skill.title}</strong>
        {skill.description && <p>{skill.description}</p>}
        <small className="skills-source skill-meta">
          <span className="skill-origin-icon" aria-hidden="true"><Library size={14} /></span>
          {names.length > 0
            ? <span><span aria-hidden="true">{visibleUsedBy}</span><span className="sr-only">{t("bots.skills.usedBy", { names: names.join(", ") })}</span></span>
            : <span>{visibleUsedBy}</span>}
        </small>
        {rowFailureFor(`toggle:${bot?.slug}:${skill.slug}`)}
      </div>
      {local?.available && bot && <div className="skill-actions max-sm:ml-0 max-sm:w-full">
        <Pill variant="primary" className="max-sm:min-h-11 max-sm:w-full" aria-label={t("bots.skills.addToBotFor", { title: skill.title })} disabled={busy || anyBusy} onClick={() => void toggleShared(bot.slug, skill.slug, skill.title, true)}>
          {busy ? <Spinner /> : null}{t("bots.skills.addToBot")}
        </Pill>
      </div>}
      {local?.available !== true && <small className="skills-source">{t("bots.skills.manageOnHost")}</small>}
    </li>;
  };

  const renderLibrarySection = () => {
    if (!library) return null;
    return <Section title={<><span className="skill-origin-icon" aria-hidden="true"><Library size={15} /></span>{t("bots.skills.sharedLibraryLabel")}</>} note={t("bots.skills.sharedLibrarySubtitle")}>
      {library.skills.length === 0 ? <p className="skills-note">{t("bots.skills.sharedNone")}</p> : shownLibrary.length === 0 ? <p className="skills-note">{t("bots.skills.noSharedMatch")}</p> : <ul className="skills-list">{shownLibrary.map((skill) => {
        const managing = managingSlug === skill.slug;
        const confirming = confirm?.kind === "removeShared" && confirm.skill.slug === skill.slug;
        const deleting = deletingShared === skill.slug;
        return <li className="skill-row" key={skill.slug} data-skill-row={`library:${skill.slug}`}>
          <div>
            <strong>{skill.title}</strong>
            {skill.description && <p>{skill.description}</p>}
            <small className="skills-source skill-meta">
              <span className="skill-origin-icon" aria-hidden="true"><Library size={14} /></span>
              <span>{t("bots.skills.usageCount", { count: skill.usageCount })}</span>
            </small>
            {rowFailureFor(`library:${skill.slug}`)}
            {managing && <ul className="skills-list">{library.bots.map((entry) => {
              const busy = toggling?.key === `${entry.slug}:${skill.slug}`;
              return <li className="skill-row" key={entry.slug}>
                <div>
                  <strong>{entry.name}</strong>
                  {rowFailureFor(`toggle:${entry.slug}:${skill.slug}`)}
                </div>
                <span className="skill-switch"><Switch checked={entry.sharedSkills.includes(skill.slug)} label={t("bots.skills.useSkillInBot", { title: skill.title, bot: entry.name })} busy={busy} disabled={busy || anyBusy || deleting} onChange={(next) => void toggleShared(entry.slug, skill.slug, skill.title, next)} /></span>
              </li>;
            })}</ul>}
            {renderConfirm(confirming, t("bots.skills.removeSharedConfirm", { title: skill.title }), deleting)}
          </div>
          <div className="skill-actions max-sm:ml-0 max-sm:w-full">
            <Pill variant="soft" className="max-sm:min-h-11" aria-expanded={managing} onClick={() => setManagingSlug(managing ? null : skill.slug)}>{t("bots.skills.manageBots")}</Pill>
            <Pill variant="ghost" className="max-sm:min-h-11" aria-label={t("bots.skills.removeFromLibraryFor", { title: skill.title })} disabled={deleting || anyBusy} onClick={(event) => openConfirm({ kind: "removeShared", skill }, event)}>{deleting ? <Spinner /> : null}{t("bots.skills.removeFromLibrary")}</Pill>
          </div>
        </li>;
      })}</ul>}
    </Section>;
  };

  const empty = !pending && total === 0;

  return <div className="skills-view" ref={viewRef}>
    {props.mode === "bot" ? <>
      {props.onBack && <button type="button" aria-label={t("bots.skills.backToDetails")} className="skills-back min-h-11 items-center gap-1.5 rounded-full pr-3 pl-1.5 text-[13.5px] text-muted hover:text-fg" onClick={props.onBack}><ArrowLeft size={16} /> {t("common.back")}</button>}
      <h2 ref={props.headingRef} tabIndex={-1} className="skills-title">{t("bots.skills.title")}</h2>
      <p className="skills-subtitle">{t(effective ? "bots.skills.effectiveNote" : "bots.skills.subtitleBot")}</p>
      <p className="skills-note">{t(effective?.inherited?.available ? "bots.skills.inheritedNote" : effective ? "bots.skills.effectiveEnforcedNote" : "bots.skills.isolationNote")}</p>
      {effective?.inherited && !effective.inherited.available && INHERITED_BLOCK_KEYS[effective.inherited.reason] &&
        <p className="skills-note">{t(INHERITED_BLOCK_KEYS[effective.inherited.reason]!)}</p>}
    </> : <p className="skills-subtitle">{t("bots.skills.subtitleOverview")}</p>}
    <div className="skills-controls">
      <label className="skills-search"><Search size={17} /><input aria-label={t("bots.skills.searchLabel")} placeholder={t("bots.skills.searchLabel")} autoComplete="off" className="max-sm:min-h-11" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      {props.mode === "bot" && <Pill variant="soft" className="skills-refresh shrink-0" aria-label={t("bots.skills.refresh")} disabled={refreshing} onClick={() => void refresh()}>{refreshing ? <Spinner /> : <RefreshCw size={16} aria-hidden="true" />}<span className="skills-refresh-label">{t("bots.skills.refresh")}</span></Pill>}
    </div>
    <p role="status" aria-live="polite" className="sr-only">{notice}</p>
    {hint && <p className="skills-note">{hint}</p>}
    {workspaceError && <p role="alert" className="skills-alert">{workspaceError} <Pill variant="soft" className="max-sm:min-h-11" onClick={() => setWorkspaceAttempt((count) => count + 1)}>{t("common.retry")}</Pill></p>}
    {providerError && <p role="alert" className="skills-alert">{providerError} <Pill variant="soft" className="max-sm:min-h-11" onClick={() => setProviderAttempt((count) => count + 1)}>{t("common.retry")}</Pill></p>}
    {props.mode === "overview" && libraryError && <p role="alert" className="skills-alert">{libraryError} <Pill variant="soft" className="max-sm:min-h-11" onClick={() => setLibraryAttempt((count) => count + 1)}>{t("common.retry")}</Pill></p>}
    {bot && local?.available === false && local.reason === "remote" && <p className="skills-note">{t("bots.skills.remoteNote")}</p>}
    {bot && local?.available && (local.incomplete || local.sharedIncomplete || effective?.incomplete) && <p className="skills-note">{t("bots.skills.incompleteNote")}</p>}
    {bot && manifestError && <p role="alert" className="skills-alert">{t("bots.skills.manifestNote")}</p>}
    {bot && !currentInstance && <p className="skills-note">{t("bots.skills.noProviderNote")}</p>}
    {props.mode === "overview" ? <>
      {renderLibrarySection()}
      <OverviewSections skills={shownUnsplit} providers={providers} />
    </> : <>
      {showFilters && <div className="skills-filters" role="group" aria-label={t("bots.skills.filterLabel")}>
        {([["all", t("bots.skills.filterAll")], ["bot", t("bots.skills.filterThisBot")], ["global", t("bots.skills.filterGlobal")], ["unknown", t("bots.skills.filterUnknown")]] as [Part1Filter, string][])
          .filter(([value]) => value === "all" || presentCategories.includes(value as "bot" | "global" | "unknown"))
          .map(([value, label]) => <button key={value} type="button" aria-pressed={activeFilter === value} onClick={() => setFilter(value)}>{label}</button>)}
      </div>}
      {shownPart1.length > 0 && <Section title={t("bots.skills.part1Title")}><ul className="skills-list">{shownPart1.map(renderPart1Row)}</ul></Section>}
      {showPart2 && <Section title={<><span className="skill-origin-icon" aria-hidden="true"><Library size={15} /></span>{t("bots.skills.availableFromShared")}</>} note={t("bots.skills.availableFromSharedSubtitle")}>
        {shownAvailableShared.length > 0
          ? <ul className="skills-list">{shownAvailableShared.map(renderAvailableSharedRow)}</ul>
          : <p className="skills-note">{t("bots.skills.noSharedMatch")}</p>}
      </Section>}
    </>}
    {pending && total === 0 && <Spinner />}
    {empty && <p className="py-6 text-muted">{needle
      ? t("bots.skills.noMatch")
      : props.mode === "overview" ? t("bots.skills.noProviderSkills") : t("bots.skills.noSkillsFound")}</p>}
  </div>;
}

/** Settings → Skills: every provider's own list, and no claim about any Bot's folder. */
function OverviewSections({ skills, providers }: { skills: ProviderSkill[]; providers: readonly ProviderLike[] }) {
  const groups: { id: string; name: string; skills: ProviderSkill[] }[] = [];
  for (const skill of skills) {
    const group = groups.find((entry) => entry.id === skill.instanceId);
    if (group) group.skills.push(skill);
    else groups.push({ id: skill.instanceId, name: providers.find((provider) => provider.instanceId === skill.instanceId)?.displayName ?? skill.provider, skills: [skill] });
  }
  return <>{groups.map((group) => {
    const driver = resolveProviderDriver(group.id, providers);
    return <Section key={group.id} title={<>{driver && PROVIDER_ICON_BY_DRIVER[driver] ? <span className="skill-icons" aria-hidden="true"><ProviderInstanceIcon driver={driver} displayName={group.name} className="size-4" iconClassName="size-4" /></span> : null}{group.name}</>}><ReportedRows skills={group.skills} providers={providers} /></Section>;
  })}</>;
}
