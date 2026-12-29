// Threebot's own model selector. It lists T3's providers and models and writes a T3 model selection,
// so a choice here is the same choice in T3 Code. One panel everywhere: an anchored popover on wider
// screens, a bottom sheet on phones, with the current model's effort and options in its footer.
import clsx from "clsx";
import { Check, ChevronDown, ChevronLeft, ChevronRight, RefreshCw, Search, Star, Zap } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { useT, type TranslateFn } from "../i18n";
import { modelSelectionsEqual, sameModelIdentity } from "../lib/botModel";
import {
  ambiguousModelKeys,
  applyModelPreferences,
  buildProviderAccountMeta,
  findAmbiguousModels,
  isAmbiguousModel,
  isProviderReady,
  needsAccountDisambiguation,
  rankModelPickerSearch,
  type ProviderAccountMeta,
} from "../lib/modelPicker";
import {
  buildProviderOptionSelectionsFromDescriptors,
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  getDisplayModelName,
  getSelectedTraits,
  getTriggerDisplayModelName,
  REASONING_SELECT_DESCRIPTOR_IDS,
  replaceDescriptorCurrentValue,
  selectionForModel,
} from "../lib/modelTraits";
import type { ModelSelection, Provider, ProviderModel, ProviderModelPreferences } from "../lib/types";
import { useModelPickerData, useScopedModelLabelData } from "../lib/useModelPickerData";
import { AddProviderButton } from "./AddProviderButton";
import {
  AvailabilityPill,
  formatQuotaWindowText,
  ProviderAccountBanner,
  ProviderSignInModal,
  providerTabAriaLabel,
  quotaTone,
  shouldShowAccountBanner,
} from "./ModelPickerAccount";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { Modal, Pill, Spinner } from "./ui";
import "./ModelPicker.css";

const FAVORITES_KEY = "threebot:favorite-models";
/** Below this width the panel is a bottom sheet; at or above it, a popover anchored to its trigger. */
const POPOVER_QUERY = "(min-width: 640px)";

function readFavoriteKeys(): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

/** The name the picker shows for a selection, disambiguated by account when needed, or its slug when unlisted. */
export function modelDisplayName(value: ModelSelection | null | undefined, providers: Provider[]): string {
  const provider = providers.find((p) => p.instanceId === value?.instanceId);
  const model = provider?.models.find((m) => m.slug === value?.model);
  const base = model ? getTriggerDisplayModelName(model, provider?.driver) : value?.model ?? "";
  if (!base || !provider) return base;
  const meta = buildProviderAccountMeta(providers).get(provider.instanceId);
  if (meta && needsAccountDisambiguation(meta, model, findAmbiguousModels(providers))) return `${base} (${meta.badgeLabel})`;
  return base;
}

/** A selection's effort and options in words, or as stored when its model is not listed. */
export function optionDetail(selection: ModelSelection, providers: Provider[]): string {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const model = provider?.models.find((candidate) => candidate.slug === selection.model);
  if (provider && model) {
    const display = buildTraitsTriggerDisplay({ driver: provider.driver, descriptors: getSelectedTraits(model, selection.options).descriptors });
    if (display.label) return display.label;
  }
  return (selection.options ?? []).map((option) => `${option.id}: ${String(option.value)}`).join(", ");
}

export function modelWithDetail(selection: ModelSelection, providers: Provider[], detail: boolean): string {
  const name = modelDisplayName(selection, providers) || selection.model;
  if (!detail) return name;
  const options = optionDetail(selection, providers);
  return options ? `${name} (${options})` : name;
}

/**
 * Says what a routine has stored when that is not the model its conversation runs on, and how to update it.
 * Pass only a loaded conversation's model as `running`: a fallback would claim a difference that isn't there.
 * Empty when both agree or either is unknown.
 */
export function savedModelNote(saved: ModelSelection | null | undefined, running: ModelSelection | null | undefined, { providers, preferences }: { providers: Provider[]; preferences: ProviderModelPreferences }, t: TranslateFn): string {
  if (!saved || !running || modelSelectionsEqual(saved, running)) return "";
  // An account that is no longer listed has no name; its id still tells it from the one shown.
  const unlisted = saved.model === running.model && !providers.some((p) => p.instanceId === saved.instanceId);
  const text = unlisted ? `${saved.model} (${saved.instanceId})` : modelWithDetail(saved, providers, sameModelIdentity(saved, running));
  const account = providers.find((p) => p.instanceId === running.instanceId);
  // Only a model the picker lists, on a ready account, can be picked again.
  return account && isProviderReady(account) && applyModelPreferences(account.models, preferences[account.instanceId]).some((m) => m.slug === running.model)
    ? t("bots.routines.savedModelUpdate", { saved: text, shown: modelWithDetail(running, providers, false) })
    : t("bots.routines.savedModel", { saved: text });
}

/** Provider icon, model name, account badge when needed, status when not ready, and the active effort/options. */
export function ModelLabel({
  value,
  fallback,
  wrap = false,
  providers: providersOverride,
  threadId,
  environmentId,
}: {
  value: ModelSelection | null;
  fallback?: string;
  wrap?: boolean;
  providers?: readonly Provider[];
  threadId?: string | null;
  environmentId?: string | null;
}) {
  const t = useT();
  const scoped = useScopedModelLabelData({ threadId, environmentId, providersOverride });
  const provider = scoped.providers.find((p) => p.instanceId === value?.instanceId);
  const model = provider?.models.find((m) => m.slug === value?.model);
  const meta = provider ? scoped.accountMeta.get(provider.instanceId) : undefined;
  const showAccountBadge = Boolean(provider && meta && needsAccountDisambiguation(meta, model, scoped.ambiguousModels));
  const availability = meta?.availability ?? "ready";
  const display = provider && model ? buildTraitsTriggerDisplay({ driver: provider.driver, descriptors: getSelectedTraits(model, value?.options).descriptors }) : null;
  // The speed reads as a bolt beside the effort ("High ⚡"), not as another word.
  const speed = display?.speedLabel;
  const traits = (speed ? display.label.split(" · ").map((part) => part === speed ? "" : part.endsWith(` ${speed}`) ? part.slice(0, -speed.length - 1) : part).filter(Boolean).join(" · ") : display?.label) ?? "";

  return <>
    {provider && <ProviderInstanceIcon driver={provider.driver} displayName={provider.displayName} className="size-4 shrink-0 text-muted" iconClassName="size-4" />}
    <span className={wrap ? "min-w-0 break-words" : "name"}>{model ? getTriggerDisplayModelName(model, provider?.driver) : value?.model || (fallback ?? t("modelPicker.chooseModel"))}</span>
    {showAccountBadge && meta && (
      <span className="model-account-tag" data-account-badge={provider!.instanceId} title={meta.tabLabel}>{meta.badgeLabel}</span>
    )}
    {provider && availability !== "ready" && <AvailabilityPill availability={availability} t={t} short data-availability={availability} />}
    {(traits || speed) && <span className={wrap ? "inline-flex shrink-0 items-center gap-1 text-muted" : "traits"}>{traits && <span className="min-w-0 truncate">{traits}</span>}{speed && <Zap size={11} role="img" aria-label={speed} className="shrink-0 fill-current" />}</span>}
  </>;
}

/**
 * A second step inside the same panel: the pick waits for the caller's work to succeed, so the
 * consequence is explained where the pick was made and a failure is retried without losing it.
 */
export type ModelConfirmStep = {
  title: string;
  describe: (selection: ModelSelection) => ReactNode;
  actionLabel: string;
  busyLabel?: string;
  /** Why the action can't run right now (it stays disabled, the pick is kept). */
  unavailable?: string;
  onConfirm: (selection: ModelSelection) => Promise<void>;
};

type Opener = (event?: { currentTarget: EventTarget | null }) => void;

export function ModelPicker({
  value,
  onChange,
  onRepick,
  onClose,
  trigger,
  triggerRef,
  triggerClassName,
  describedBy,
  ariaLabel,
  fallback,
  disabled,
  title,
  note,
  confirmStep,
  threadId,
  environmentId,
  onSignInProvider,
}: {
  value: ModelSelection | null;
  onChange: (selection: ModelSelection) => void;
  /** Runs when the model already shown is picked on a ready account, for a caller whose saved choice differs from it. */
  onRepick?: () => void;
  /** Runs when the panel closes. */
  onClose?: () => void;
  /** Replaces the default trigger. Call `open` (pass the click event to anchor the popover to it). */
  trigger?: (open: Opener) => ReactNode;
  triggerRef?: Ref<HTMLButtonElement>;
  triggerClassName?: string;
  describedBy?: string;
  /** Accessible name for the default trigger, such as which model slot it edits. */
  ariaLabel?: string;
  /** Text shown instead of the default choose prompt when there is no selection. */
  fallback?: string;
  disabled?: boolean;
  title?: string;
  note?: string;
  /** Replaces the list with a confirmation step after a pick; `onChange` is not called. */
  confirmStep?: ModelConfirmStep;
  /** Optional scoped thread key for local/remote machine resolution. */
  threadId?: string | null;
  /** Optional explicit machine environmentId (`"local"` or remote id). */
  environmentId?: string | null;
  /** Optional sign-in adapter hook for accounts needing authentication. */
  onSignInProvider?: (provider: Provider) => void;
}) {
  const t = useT();
  const [anchor, setAnchor] = useState<Element | null | false>(false);
  const open: Opener = (event) => {
    const target = event?.currentTarget;
    setAnchor(target instanceof Element ? target : document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);
  };
  return <>
    {trigger ? trigger(open) : (
      <button ref={triggerRef} type="button" className={clsx("model-trigger", triggerClassName)} aria-label={ariaLabel} aria-haspopup="dialog" aria-expanded={anchor !== false} aria-describedby={describedBy} disabled={disabled} onClick={(event) => { if (!disabled) open(event); }}>
        <ModelLabel value={value} fallback={fallback} threadId={threadId} environmentId={environmentId} />
        <ChevronDown size={15} className="go" aria-hidden="true" />
      </button>
    )}
    {anchor !== false && (
      <ModelPanel
        anchor={anchor}
        value={value}
        onChange={onChange}
        onRepick={onRepick}
        onClose={() => { setAnchor(false); onClose?.(); }}
        title={title ?? t("modelPicker.title")}
        note={note}
        confirmStep={confirmStep}
        threadId={threadId}
        environmentId={environmentId}
        onSignInProvider={onSignInProvider}
      />
    )}
  </>;
}

export type ListedItem = { model: ProviderModel; provider: Provider; meta: ProviderAccountMeta };

const favoriteKey = (instanceId: string, slug: string) => `${instanceId}:${slug}`;
const isPicked = (value: ModelSelection | null, item: ListedItem) =>
  item.provider.instanceId === value?.instanceId && item.model.slug === value?.model;

/** The models a provider tab (or Favorites, or cross-account search) lists, ranked by the search when there is one. */
export function listModelItems(
  providers: Provider[],
  preferences: ProviderModelPreferences,
  activeTab: string,
  query: string,
  favorites: Set<string>,
): ListedItem[] {
  const metaById = buildProviderAccountMeta(providers);
  const listed = (provider: Provider) => applyModelPreferences(provider.models, preferences[provider.instanceId])
    .map((model): ListedItem => ({ model, provider, meta: metaById.get(provider.instanceId)! }));
  if (activeTab !== "favorites" && !query.trim()) {
    const provider = providers.find((p) => p.instanceId === activeTab) ?? providers[0];
    return provider ? listed(provider) : [];
  }
  const isFavorite = (it: ListedItem) => favorites.has(favoriteKey(it.provider.instanceId, it.model.slug));
  const all = providers.flatMap(listed);
  return rankModelPickerSearch(activeTab === "favorites" ? all.filter(isFavorite) : all, query, (it) => ({
    driver: it.provider.driver,
    providerDisplayName: it.provider.displayName,
    name: it.model.name,
    shortName: it.model.shortName,
    subProvider: it.model.subProvider,
    accountLabel: it.meta.tabLabel,
    accountEmail: it.provider.auth?.email,
    instanceId: it.provider.instanceId,
    isFavorite: isFavorite(it),
  }));
}

/** Scoped data, the open tab, search, favorites and in-place sign-in. */
function usePickerState({ value, threadId, environmentId, onSignInProvider }: {
  value: ModelSelection | null;
  threadId?: string | null;
  environmentId?: string | null;
  onSignInProvider?: (provider: Provider) => void;
}) {
  const t = useT();
  const data = useModelPickerData({ threadId, environmentId, selectedInstanceId: value?.instanceId });
  const { providers, allScopedProviders, preferences, accountMeta, quotasByInstanceId, ambiguousModels, isRemote, refresh } = data;
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState(readFavoriteKeys);
  const [signInTarget, setSignInTarget] = useState<Provider | null>(null);

  const listsTab = (id: string | null | undefined) => providers.some((p) => p.instanceId === id);
  const tab = activeTab && (activeTab === "favorites" || listsTab(activeTab))
    ? activeTab
    : value && listsTab(value.instanceId) ? value.instanceId : providers[0]?.instanceId ?? "favorites";
  const searching = query.trim().length > 0;
  const crossAccount = tab === "favorites" || searching;
  const items = useMemo(() => listModelItems(providers, preferences, tab, query, favorites), [providers, preferences, tab, query, favorites]);
  const listAmbiguity = useMemo(
    () => ambiguousModelKeys(items.map((it) => [favoriteKey(it.provider.instanceId, it.model.slug), it.model] as const)),
    [items],
  );

  const activeProvider = tab === "favorites" ? undefined : providers.find((p) => p.instanceId === tab);
  const activeMeta = activeProvider && accountMeta.get(activeProvider.instanceId);
  const activeQuota = activeProvider && quotasByInstanceId.get(activeProvider.instanceId);
  const currentProvider = allScopedProviders.find((p) => p.instanceId === value?.instanceId);
  const currentModel = currentProvider?.models.find((m) => m.slug === value?.model);
  const currentMeta = currentProvider && accountMeta.get(currentProvider.instanceId);
  const signIn = onSignInProvider ?? (isRemote ? undefined : setSignInTarget);

  return {
    ...data,
    t,
    tab,
    selectTab: (next: string) => { setActiveTab(next); setQuery(""); },
    query,
    setQuery,
    searching,
    crossAccount,
    items,
    favorites,
    toggleFavorite: (key: string) => setFavorites((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      try { localStorage.setItem(FAVORITES_KEY, JSON.stringify([...next])); } catch {}
      return next;
    }),
    multiAccount: [...accountMeta.values()].some((meta) => meta.hasSiblingAccounts),
    activeProvider,
    activeMeta,
    activeQuota,
    showBanner: !searching && shouldShowAccountBanner(activeProvider, activeMeta, activeQuota),
    currentProvider,
    currentModel,
    /** The current pick's account badge, when its model needs one to be unambiguous. */
    currentBadge: currentMeta && needsAccountDisambiguation(currentMeta, currentModel, ambiguousModels) ? currentMeta.badgeLabel : null,
    signIn,
    /** Cross-account views name a row's account when it disambiguates the model or says something about it. */
    rowAccount: (item: ListedItem) => {
      const quota = quotasByInstanceId.get(item.provider.instanceId);
      const show = crossAccount && (item.meta.hasSiblingAccounts || isAmbiguousModel(item.model, listAmbiguity)
        || item.meta.availability !== "ready" || Boolean(quota) || (searching && providers.length > 1));
      const canSignIn = crossAccount && item.meta.availability === "sign-in" ? signIn : undefined;
      return { show, quota: show ? quota : undefined, signIn: canSignIn && (() => canSignIn(item.provider)) };
    },
    signInModal: signInTarget && (
      <ProviderSignInModal
        provider={signInTarget}
        accountLabel={accountMeta.get(signInTarget.instanceId)?.tabLabel ?? signInTarget.displayName}
        onClose={() => setSignInTarget(null)}
        onConnected={() => { setSignInTarget(null); void refresh(); }}
        t={t}
      />
    ),
  };
}

type PickerState = ReturnType<typeof usePickerState>;

/**
 * Where the popover sits beside its trigger: below when it fits, otherwise on the roomier side. With
 * too little room on either side (a short window, a phone in landscape) it opens as a dialog instead.
 */
function placement(anchor: Element | null): CSSProperties | undefined {
  if (!anchor?.isConnected || !window.matchMedia?.(POPOVER_QUERY).matches) return undefined;
  const rect = anchor.getBoundingClientRect();
  const margin = 8, gap = 6;
  const width = Math.min(440, window.innerWidth - margin * 2);
  const below = window.innerHeight - rect.bottom - gap - margin;
  const above = rect.top - gap - margin;
  const down = below >= 360 || below >= above;
  const room = down ? below : above;
  if (room < 360) return undefined;
  return {
    "--mp-left": `${Math.round(Math.min(Math.max(margin, rect.left), window.innerWidth - width - margin))}px`,
    "--mp-width": `${Math.round(width)}px`,
    "--mp-max": `${Math.round(room)}px`,
    [down ? "--mp-top" : "--mp-bottom"]: `${Math.round(down ? rect.bottom + gap : window.innerHeight - rect.top + gap)}px`,
  } as CSSProperties;
}

function ModelPanel({
  anchor,
  value,
  onChange,
  onRepick,
  onClose,
  title,
  note,
  confirmStep,
  threadId,
  environmentId,
  onSignInProvider,
}: {
  anchor: Element | null;
  value: ModelSelection | null;
  onChange: (selection: ModelSelection) => void;
  onRepick?: () => void;
  onClose: () => void;
  title: string;
  note?: string;
  confirmStep?: ModelConfirmStep;
  threadId?: string | null;
  environmentId?: string | null;
  onSignInProvider?: (provider: Provider) => void;
}) {
  const s = usePickerState({ value, threadId, environmentId, onSignInProvider });
  const { t } = s;
  const panelId = useId();
  const tabId = (id: string) => `${panelId}-tab-${encodeURIComponent(id)}`;
  const hasTabs = s.providers.length > 0;
  const searchLabel = s.multiAccount ? t("modelPicker.searchAccountsPlaceholder") : t("modelPicker.searchPlaceholder");
  const [place, setPlace] = useState(() => placement(anchor));
  useLayoutEffect(() => {
    const update = () => setPlace(placement(anchor));
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [anchor]);
  // A phone keeps its keyboard down until the search is tapped; a desktop types straight away.
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // Touch tablets are wide too, but focusing there would raise the on-screen keyboard over the popover.
  const [desktop] = useState(() => Boolean(window.matchMedia?.(POPOVER_QUERY).matches && !window.matchMedia("(pointer: coarse)").matches));

  // The step keeps the pick that waits for the caller; leaving it restores the list and its focus.
  const [stepSelection, setStepSelection] = useState<ModelSelection | null>(null);
  const [stepBusy, setStepBusy] = useState(false);
  const [stepError, setStepError] = useState("");
  const stepTitle = useRef<HTMLHeadingElement>(null);
  const returning = useRef(false);
  useEffect(() => { if (stepSelection) stepTitle.current?.focus(); }, [stepSelection]);
  useEffect(() => { if (!stepSelection && returning.current) { returning.current = false; search.current?.focus(); } }, [stepSelection]);

  const pick = ({ provider, model }: ListedItem) => {
    if (provider.instanceId === value?.instanceId && model.slug === value?.model) {
      // Picking what is already set changes nothing, so there is nothing to confirm.
      if (isProviderReady(provider)) onRepick?.();
      if (confirmStep) onClose();
      return;
    }
    if (!isProviderReady(provider)) return;
    const selection = selectionForModel(provider.instanceId, model, model.slug, provider.instanceId === value?.instanceId ? value?.options : undefined);
    if (confirmStep) { setStepError(""); setStepSelection(selection); return; }
    onChange(selection);
  };
  const backToModels = () => { returning.current = true; setStepSelection(null); setStepError(""); };
  const runStep = async () => {
    if (!stepSelection || !confirmStep || stepBusy || confirmStep.unavailable) return;
    setStepBusy(true); setStepError("");
    try { await confirmStep.onConfirm(stepSelection); onClose(); }
    catch (cause) { setStepError(cause instanceof Error ? cause.message : t("modelPicker.applyError")); }
    finally { setStepBusy(false); }
  };

  // Arrows walk the search box and the pickable rows; Enter in the search picks the top match.
  const onListKeys = (event: KeyboardEvent<HTMLElement>) => {
    const rows = [...(list.current?.querySelectorAll<HTMLButtonElement>(".model-row:not(:disabled)") ?? [])];
    const at = rows.indexOf(event.target as HTMLButtonElement);
    const inSearch = event.target === search.current;
    if (inSearch && event.key === "Enter" && s.searching && !event.nativeEvent.isComposing && rows[0]) { event.preventDefault(); rows[0].click(); return; }
    const next = event.key === "ArrowDown" ? (inSearch ? 0 : at < 0 ? -1 : Math.min(rows.length - 1, at + 1))
      : event.key === "ArrowUp" ? (at > 0 ? at - 1 : at === 0 ? -2 : -1)
      : event.key === "Home" && at >= 0 ? 0 : event.key === "End" && at >= 0 ? rows.length - 1 : -1;
    if (next === -1) return;
    event.preventDefault();
    if (next === -2) search.current?.focus();
    else rows[next]?.focus();
  };

  return (
    <Modal
      onClose={() => { if (!stepBusy) onClose(); }}
      title={title}
      initialFocus={desktop && !stepSelection ? search : undefined}
      backdropClassName={clsx("model-picker-backdrop", place && "is-anchored")}
      backdropStyle={place}
      className={clsx("model-picker model-sheet", stepSelection && "is-step")}
    >
      {note && !stepSelection && <p className="mp-note">{note}</p>}
      {stepSelection && confirmStep ? (
        <div className="mp-step">
          <h3 ref={stepTitle} tabIndex={-1} className="text-[14px] font-semibold outline-none">{confirmStep.title}</h3>
          <div className="flex min-w-0 items-center gap-2 rounded-xl bg-card px-2.5 py-2 text-[13px]">
            <ModelLabel value={stepSelection} wrap providers={s.allScopedProviders} threadId={threadId} environmentId={environmentId} />
          </div>
          <p className="text-[13px] leading-relaxed text-muted">{confirmStep.describe(stepSelection)}</p>
          {confirmStep.unavailable && <p className="text-[13px] text-muted">{confirmStep.unavailable}</p>}
          {stepError && <p role="alert" className="break-words rounded-xl bg-card px-2.5 py-2 text-[13px] text-danger">{stepError}</p>}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Pill disabled={stepBusy || !!confirmStep.unavailable} onClick={() => void runStep()}>{stepBusy ? (confirmStep.busyLabel ?? t("common.saving")) : confirmStep.actionLabel}</Pill>
            <Pill variant="soft" disabled={stepBusy} onClick={backToModels}>{t("common.back")}</Pill>
          </div>
        </div>
      ) : <>
        <label className="mp-search">
          <Search size={15} aria-hidden="true" className="shrink-0 text-muted" />
          <input
            ref={search}
            className="model-search"
            type="search"
            enterKeyHint="go"
            autoComplete="off"
            spellCheck={false}
            value={s.query}
            onChange={(e) => s.setQuery(e.target.value)}
            onKeyDown={onListKeys}
            placeholder={searchLabel}
            aria-label={searchLabel}
          />
        </label>
        <ProviderTabStrip s={s} panelId={panelId} tabId={tabId} />
        <div
          id={panelId}
          role={hasTabs && !s.searching ? "tabpanel" : undefined}
          aria-labelledby={hasTabs && !s.searching ? tabId(s.tab) : undefined}
          aria-label={s.searching ? searchLabel : undefined}
          className="mp-tabpanel"
        >
          {s.showBanner && s.activeProvider && s.activeMeta && (
            <ProviderAccountBanner
              key={s.activeProvider.instanceId}
              provider={s.activeProvider}
              meta={s.activeMeta}
              quota={s.activeQuota}
              isRemote={s.isRemote}
              compact
              className="mx-3 mb-1"
              refreshing={s.refreshing}
              onSignIn={s.signIn}
              onRefresh={() => void s.refresh()}
              t={t}
            />
          )}
          <div ref={list} className="model-list" role="radiogroup" aria-label={t("modelPicker.modelsAria")} onKeyDown={onListKeys}>
            {s.items.map((item) => (
              <ModelRow key={favoriteKey(item.provider.instanceId, item.model.slug)} s={s} item={item} selected={isPicked(value, item)} onPick={() => pick(item)} />
            ))}
            <PickerListEmpty s={s} />
            {!s.isRemote && <AddProviderButton onConnected={() => void s.refresh()} className="mp-add w-full justify-start" />}
          </div>
        </div>
        {/* A pick that waits for a confirmation has no live selection to tune yet. */}
        {!confirmStep && <OptionsBar s={s} value={value} onChange={onChange} />}
      </>}
      {s.signInModal}
    </Modal>
  );
}

/** Scrolling pill tabs: Favorites, then each account with its status dot or quota left. Arrows move between them. */
function ProviderTabStrip({ s, panelId, tabId }: { s: PickerState; panelId: string; tabId: (id: string) => string }) {
  const { t, tab, providers, accountMeta, quotasByInstanceId } = s;
  const nav = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState({ left: false, right: false });
  const overflowRef = useRef({ left: false, right: false });
  const hasProviders = providers.length > 0;

  const updateOverflow = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    const prev = overflowRef.current;
    if (prev.left === left && prev.right === right) return;
    overflowRef.current = { left, right };
    setOverflow({ left, right });
  }, []);

  // Keep the open tab in view before paint (scrollIntoView could nudge the sliding sheet; omitting
  // `providers` avoids hijacking the user's manual scroll on background quota/config refreshes).
  useLayoutEffect(() => {
    const el = strip.current;
    const selected = el?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!el || !selected) return;
    const pad = el.scrollWidth > el.clientWidth + 1 ? 40 : 12;
    const max = Math.max(0, el.scrollWidth - el.clientWidth);
    if (selected.offsetLeft - pad < el.scrollLeft) el.scrollLeft = Math.max(0, selected.offsetLeft - pad);
    else if (selected.offsetLeft + selected.offsetWidth + pad > el.scrollLeft + el.clientWidth) {
      el.scrollLeft = Math.min(max, selected.offsetLeft + selected.offsetWidth + pad - el.clientWidth);
    }
  }, [tab, hasProviders]);

  // The strip's overflow edges can change with the tabs, active tab, account labels, quota ticks and scrolling.
  useEffect(() => {
    updateOverflow();
  }, [providers, tab, accountMeta, quotasByInstanceId, updateOverflow]);

  // Horizontal wheel scroll across the whole nav (including arrows) while the strip can move; at edges the panel keeps the wheel.
  useEffect(() => {
    const el = strip.current;
    const navEl = nav.current;
    if (!el || !navEl) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (el.scrollWidth <= el.clientWidth + 1) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientWidth : 1;
      const delta = event.deltaY * unit;
      const max = el.scrollWidth - el.clientWidth;
      const canMove = delta > 0
        ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1
        : delta < 0 && el.scrollLeft > 1;
      if (!canMove) return;
      event.preventDefault();
      el.scrollLeft = Math.max(0, Math.min(max, el.scrollLeft + delta));
      updateOverflow();
    };
    const onScroll = () => updateOverflow();
    const onResize = () => updateOverflow();
    navEl.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("scroll", onScroll, { passive: true });
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
    observer?.observe(el);
    window.addEventListener("resize", onResize);
    return () => {
      navEl.removeEventListener("wheel", onWheel);
      el.removeEventListener("scroll", onScroll);
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [hasProviders, updateOverflow]);

  if (!hasProviders) return null;
  const ids = ["favorites", ...providers.map((p) => p.instanceId)];
  const scrollStrip = (direction: -1 | 1) => {
    const el = strip.current;
    if (!el) return;
    const max = Math.max(0, el.scrollWidth - el.clientWidth);
    const step = Math.max(160, Math.round(el.clientWidth * 0.7));
    let target = Math.max(0, Math.min(max, el.scrollLeft + direction * step));
    if (direction > 0 && target >= max - 24) target = max;
    else if (direction < 0 && target <= 24) target = 0;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const behavior: ScrollBehavior = reduced ? "auto" : "smooth";
    if (typeof el.scrollTo === "function") el.scrollTo({ left: target, behavior });
    else el.scrollLeft = target;
    updateOverflow();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = ids.indexOf(tab);
    let next: string | undefined;
    if (event.key === "ArrowRight") next = ids[(current + 1) % ids.length];
    else if (event.key === "ArrowLeft") next = ids[(current - 1 + ids.length) % ids.length];
    else if (event.key === "Home") next = ids[0];
    else if (event.key === "End") next = ids[ids.length - 1];
    else return;
    event.preventDefault();
    if (!next) return;
    s.selectTab(next);
    [...(strip.current?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? [])].find((el) => el.dataset.tabId === next)?.focus();
  };
  const tabProps = (id: string) => ({
    type: "button" as const,
    id: tabId(id),
    role: "tab",
    "aria-selected": tab === id,
    "aria-controls": panelId,
    tabIndex: tab === id ? 0 : -1,
    "data-tab-id": id,
    className: "model-tab",
    onClick: () => s.selectTab(id),
  });
  const leftLabel = t("modelPicker.scrollProvidersLeft");
  const rightLabel = t("modelPicker.scrollProvidersRight");
  return (
    <div ref={nav} className="model-tab-nav" data-overflow-left={overflow.left ? "true" : undefined} data-overflow-right={overflow.right ? "true" : undefined}>
      {overflow.left && (
        <button type="button" className="model-tab-scroll is-left" tabIndex={-1} aria-label={leftLabel} title={leftLabel} data-tab-scroll="left" onClick={() => scrollStrip(-1)}>
          <ChevronLeft size={15} aria-hidden="true" />
        </button>
      )}
      <div
        ref={strip}
        className="model-tab-strip"
        role="tablist"
        aria-label={t("modelPicker.providersAria")}
        onKeyDown={onKeyDown}
      >
        <button {...tabProps("favorites")}>
          <Star size={13} aria-hidden="true" className={tab === "favorites" ? "fill-current" : ""} />
          <span>{t("modelPicker.favorites")}</span>
        </button>
        {providers.map((p) => {
          const meta = accountMeta.get(p.instanceId)!;
          const quota = quotasByInstanceId.get(p.instanceId);
          const label = providerTabAriaLabel(meta, quota, t);
          return (
            <button key={p.instanceId} {...tabProps(p.instanceId)} data-provider-tab={p.instanceId} data-availability={meta.availability} title={label} aria-label={label}>
              <ProviderInstanceIcon driver={p.driver} displayName={meta.displayName} className="size-3.5" iconClassName="size-3.5" />
              <span className="truncate">{meta.tabLabel}</span>
              {meta.availability !== "ready"
                ? <span className={clsx("model-status-dot", `is-${meta.availability}`)} aria-hidden="true" />
                : quota && !quota.primary.stale && <span className={clsx("model-tab-quota", quotaTone(quota.primary))}>{quota.primary.isSubOnePercent ? "<1%" : `${quota.primary.remainingPercent}%`}</span>}
            </button>
          );
        })}
      </div>
      {overflow.right && (
        <button type="button" className="model-tab-scroll is-right" tabIndex={-1} aria-label={rightLabel} title={rightLabel} data-tab-scroll="right" onClick={() => scrollStrip(1)}>
          <ChevronRight size={15} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/** One listed model: the radio that picks it, its account line in cross-account views, sign-in and a star. */
function ModelRow({ s, item, selected, onPick }: { s: PickerState; item: ListedItem; selected: boolean; onPick: () => void }) {
  const { t } = s;
  const { model, provider, meta } = item;
  const ready = meta.availability === "ready";
  const account = s.rowAccount(item);
  const key = favoriteKey(provider.instanceId, model.slug);
  const favorite = s.favorites.has(key);
  const favoriteLabel = favorite ? t("modelPicker.removeFavorite") : t("modelPicker.addFavorite");
  const name = <span className="mp-row-name">
    <span className="model-name">{getDisplayModelName(model)}</span>
    {model.subProvider && <span className="model-subprovider">{model.subProvider}</span>}
  </span>;
  return (
    <div className={clsx("model-row-item group", selected && "is-selected")}>
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        aria-disabled={!ready || undefined}
        disabled={!ready && !selected}
        data-instance-id={provider.instanceId}
        data-model-slug={model.slug}
        className="model-row"
        onClick={onPick}
      >
        {s.crossAccount && <ProviderInstanceIcon driver={provider.driver} displayName={provider.displayName} className="size-4 shrink-0 text-muted" iconClassName="size-4" />}
        {account.show ? (
          <span className="flex min-w-0 flex-1 flex-col">
            {name}
            <span className="model-row-meta" data-model-account={provider.instanceId}>
              <span className="truncate">{meta.tabLabel}</span>
              {!ready
                ? <AvailabilityPill availability={meta.availability} t={t} />
                : account.quota && <span className={clsx("model-quota-text shrink-0", quotaTone(account.quota.primary))}>· {formatQuotaWindowText(account.quota.primary, t)}</span>}
            </span>
          </span>
        ) : name}
        {selected && <Check size={15} aria-hidden="true" className="mp-check" />}
      </button>
      {account.signIn && (
        <button
          type="button"
          className="mp-signin"
          data-provider-signin={provider.instanceId}
          aria-label={t("modelPicker.signInAria", { account: meta.tabLabel })}
          onClick={account.signIn}
        >
          {t("modelPicker.signInAction")}
        </button>
      )}
      <button
        type="button"
        className={clsx("model-star", favorite && "is-on")}
        onClick={() => s.toggleFavorite(key)}
        aria-label={favoriteLabel}
        aria-pressed={favorite}
        title={favoriteLabel}
      >
        <Star size={14} aria-hidden="true" className={favorite ? "fill-current" : ""} />
      </button>
    </div>
  );
}

/** What the list says instead of models: loading, a load error, no providers, or an empty tab or search. */
function PickerListEmpty({ s }: { s: PickerState }) {
  const { t, providers, isRemote } = s;
  if (s.loading && providers.length === 0) {
    return <div className="mp-empty flex-row" role="status"><Spinner size={14} /><span>{t("modelPicker.loadingRemote")}</span></div>;
  }
  if (s.error && providers.length === 0) {
    return (
      <div className="mp-empty" role="alert">
        <b>{t("modelPicker.remoteError")}</b>
        <span className="break-words">{s.error}</span>
        <Pill variant="soft" disabled={s.refreshing} onClick={() => void s.refresh()}>
          {s.refreshing ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
          {t("common.retry")}
        </Pill>
      </div>
    );
  }
  if (providers.length === 0) {
    return (
      <div className="mp-empty">
        <b>{isRemote ? t("modelPicker.noRemoteProviders") : t("modelPicker.noProvidersTitle")}</b>
        {!isRemote && <span>{t("modelPicker.noProvidersDesc")}</span>}
      </div>
    );
  }
  if (s.items.length > 0) return null;
  if (s.tab === "favorites" && !s.searching) {
    return (
      <div className="mp-empty">
        <Star size={22} aria-hidden="true" className="opacity-40" />
        <b>{t("modelPicker.noFavoritesTitle")}</b>
        <span>{t("modelPicker.noFavoritesDesc")}</span>
      </div>
    );
  }
  if (s.searching) return <p className="mp-empty">{t("modelPicker.noMatches", { query: s.query })}</p>;
  return s.activeMeta?.availability === "ready" ? <p className="mp-empty">{t("modelPicker.noAccountModels")}</p> : null;
}

/**
 * The current model's options, always in reach at the foot of the panel: each choice (effort first)
 * as segmented pills, and each switch (Fast and the like) as a toggle chip beside the model's name.
 */
function OptionsBar({ s, value, onChange }: { s: PickerState; value: ModelSelection | null; onChange: (selection: ModelSelection) => void }) {
  const { t, currentModel, currentProvider, currentBadge } = s;
  const { descriptors, selectDescriptors, booleanDescriptors } = getSelectedTraits(currentModel, value?.options);
  if (!value || !currentModel || (!selectDescriptors.some((d) => d.options.length > 1) && booleanDescriptors.length === 0)) return null;
  const ready = Boolean(currentProvider && isProviderReady(currentProvider));
  const set = (id: string, next: string | boolean) => {
    if (!ready) return;
    onChange({ ...value, options: buildProviderOptionSelectionsFromDescriptors(replaceDescriptorCurrentValue(descriptors, id, next)) });
  };
  const name = getTriggerDisplayModelName(currentModel, currentProvider?.driver);
  const selects = selectDescriptors.filter((d) => d.options.length > 1).sort((a, b) => Number(REASONING_SELECT_DESCRIPTOR_IDS.has(b.id)) - Number(REASONING_SELECT_DESCRIPTOR_IDS.has(a.id)));
  return (
    <div className="mp-options" role="group" aria-label={t("modelPicker.optionsHeading")}>
      <div className="mp-options-head">
        {currentProvider && <ProviderInstanceIcon driver={currentProvider.driver} displayName={currentProvider.displayName} className="size-3.5 shrink-0" iconClassName="size-3.5" />}
        <span className="truncate">{name}</span>
        {currentBadge && <span className="model-account-tag">{currentBadge}</span>}
        {booleanDescriptors.map((descriptor) => (
          <button
            key={descriptor.id}
            type="button"
            role="switch"
            aria-checked={descriptor.currentValue === true}
            disabled={!ready}
            title={descriptor.description ?? (descriptor.id === "fastMode" ? t("modelPicker.fastTooltip") : descriptor.label)}
            className="mp-flag"
            onClick={() => set(descriptor.id, descriptor.currentValue !== true)}
          >
            {descriptor.id === "fastMode" && <Zap size={12} aria-hidden="true" className={descriptor.currentValue === true ? "fill-current" : ""} />}
            {descriptor.label}
          </button>
        ))}
      </div>
      {selects.map((descriptor) => {
        const current = getDescriptorStringValue(descriptor);
        return (
          <div key={descriptor.id} className={clsx("mp-opt", descriptor.options.length > 4 && "is-wide")}>
            <span className="mp-opt-label">{descriptor.label}</span>
            <div className="mp-seg" role="radiogroup" aria-label={t("modelPicker.effortSliderAria", { label: descriptor.label, model: name })}>
              {descriptor.options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={current === option.id}
                  disabled={!ready}
                  title={option.isDefault ? `${option.label} · ${t("common.default")}` : option.label}
                  onClick={() => set(descriptor.id, option.id)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
