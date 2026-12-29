// Grok-Bots–style Bot Templates Store (`threebot-template-v2`):
// Categorized template browser, live avatar/accent preview cards, rich detail sheet
// (instructions, 3 starter prompts, routine blueprints with zero-token gate scripts,
// 1-click connector & skill install hooks), and "Share as Template" exporter + GitHub PR link.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import clsx from "clsx";
import {
  Check,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Plug,
  RefreshCw,
  Search,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
  WifiOff,
  Wrench,
  Zap,
} from "lucide-react";
import { Avatar } from "./Avatar";
import { StdioSecurityReviewModal } from "./StdioSecurityReviewModal";
import { ManualOAuthSetupModal } from "./ManualOAuthSetupModal";
import { Modal, Pill, Spinner } from "./ui";
import { botColor } from "../lib/character";
import { mcpApi, type McpServerInput } from "../lib/mcp";
import {
  CATALOG_REPO,
  CATALOG_SITE_SUBMIT_TEMPLATE_URL,
  connectorToMcpInput,
  exportCatalogTemplate,
  fetchCatalog,
  needsManualOAuthSetup,
  offlineCatalogResponse,
  TEMPLATE_CATEGORIES,
  templateAvatarToBotShape,
  templateToBotCreatePayload,
  type BotCreateFromTemplatePayload,
  type CatalogConnector,
  type CatalogHttpConnector,
  type CatalogResponse,
  type CatalogStdioConnector,
  type CatalogTemplate,
  type CatalogTemplateCategory,
  type CatalogTemplateExport,
} from "../lib/catalog";
import type { Bot } from "../lib/types";
import { createBot, defaultModel, toast, useApp } from "../store";
import { useT } from "../i18n";

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;
const EMPTY_NAMES: readonly string[] = [];

export type TemplateStoreProps = {
  /** Preloaded catalog snapshot (optional; skips initial fetch when provided). */
  initialCatalog?: CatalogResponse;
  /** Optional existing Bot pre-selected when opening "Share as Template". */
  sourceBot?: Bot | null;
  /** Optional instructions markdown for `sourceBot`. */
  sourceBotInstructions?: string;
  /** Installed MCP server names for 1-click connector status badges. */
  installedServerNames?: readonly string[];
  /** Installed skill slugs for 1-click skill status badges. */
  installedSkillSlugs?: readonly string[];
  /** Custom Bot creation handler (defaults to Threebot's `createBot()`). */
  onCreateBot?: (payload: BotCreateFromTemplatePayload, template: CatalogTemplate) => Promise<void> | void;
  /** Custom 1-click connector install hook (always called AFTER stdio security review when required). */
  onInstallConnector?: (connector: CatalogConnector, input: McpServerInput) => Promise<void> | void;
  /** Custom 1-click skill install hook. */
  onInstallSkill?: (skillSlug: string, template: CatalogTemplate) => Promise<void> | void;
  /** Optional callback for importing a local `.threebot.json` template bundle directly into New Bot. */
  onImportJson?: (file: File) => Promise<void> | void;
  /** Optional callback after a Bot is created. */
  onClose?: () => void;
};

export function TemplateStore({
  initialCatalog,
  sourceBot = null,
  sourceBotInstructions = "",
  installedServerNames = EMPTY_NAMES,
  installedSkillSlugs = EMPTY_NAMES,
  onCreateBot,
  onInstallConnector,
  onInstallSkill,
  onImportJson,
  onClose,
}: TemplateStoreProps) {
  const t = useT();
  const [catalog, setCatalog] = useState<CatalogResponse>(() => initialCatalog ?? offlineCatalogResponse());
  const [loading, setLoading] = useState(!initialCatalog);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<"All" | CatalogTemplateCategory>("All");
  const [selected, setSelected] = useState<CatalogTemplate | null>(null);
  const [sharing, setSharing] = useState(false);
  const [addedConnectors, setAddedConnectors] = useState<Set<string>>(() => new Set());
  const [addedSkills, setAddedSkills] = useState<Set<string>>(() => new Set());
  const [reviewingStdio, setReviewingStdio] = useState<CatalogStdioConnector | null>(null);
  const [settingUpOAuth, setSettingUpOAuth] = useState<CatalogHttpConnector | null>(null);
  const [busyConnectorId, setBusyConnectorId] = useState<string | null>(null);

  const installedConnectors = useMemo(
    () => new Set([...installedServerNames, ...addedConnectors]),
    [installedServerNames, addedConnectors],
  );

  const installedSkills = useMemo(
    () => new Set([...installedSkillSlugs, ...addedSkills]),
    [installedSkillSlugs, addedSkills],
  );

  const load = useCallback(async (refresh = false, signal?: AbortSignal) => {
    if (refresh) setRefreshing(true);
    else setLoading(true);
    try {
      const next = await fetchCatalog({ refresh, signal });
      setCatalog(next);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        setCatalog(offlineCatalogResponse());
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (initialCatalog) return;
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => controller.abort();
  }, [initialCatalog, load]);

  const connectorById = useMemo(
    () => new Map(catalog.index.connectors.map((c) => [c.id, c])),
    [catalog.index.connectors],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.index.templates.filter((tpl) => {
      if (category !== "All" && tpl.category !== category) return false;
      if (!q) return true;
      return [
        tpl.id,
        tpl.name,
        tpl.tagline,
        tpl.category,
        tpl.author.name,
        ...(tpl.tags ?? []),
        ...tpl.recommendedConnectors,
        ...tpl.recommendedSkills,
      ].some((text) => text.toLowerCase().includes(q));
    });
  }, [catalog.index.templates, category, search]);

  const installConnector = useCallback(
    async (connector: CatalogConnector, input: McpServerInput) => {
      setBusyConnectorId(connector.id);
      try {
        if (onInstallConnector) {
          await onInstallConnector(connector, input);
        } else {
          await mcpApi.save(connector.id, input);
        }
        setAddedConnectors((prev) => new Set([...prev, connector.id]));
        toast(`Added ${connector.name} connector`);
      } catch (error) {
        toast(errorText(error, `Couldn't add ${connector.name}`));
        throw error;
      } finally {
        setBusyConnectorId(null);
      }
    },
    [onInstallConnector],
  );

  const requestConnectorInstall = (connector: CatalogConnector) => {
    if (connector.transport === "stdio" || connector.requiresReview) {
      setReviewingStdio(connector as CatalogStdioConnector);
      return;
    }
    if (needsManualOAuthSetup(connector)) {
      setSettingUpOAuth(connector);
      return;
    }
    void installConnector(connector, connectorToMcpInput(connector)).catch(() => {});
  };

  const installSkill = async (skillSlug: string, template: CatalogTemplate) => {
    try {
      await onInstallSkill?.(skillSlug, template);
      setAddedSkills((prev) => new Set([...prev, skillSlug]));
      toast(`Queued skill "${skillSlug}"`);
    } catch (error) {
      toast(errorText(error, `Couldn't install skill ${skillSlug}`));
    }
  };

  const handleCreateFromTemplate = async (template: CatalogTemplate, customName?: string) => {
    const payload = templateToBotCreatePayload(template, customName ? { name: customName } : {});
    if (onCreateBot) {
      await onCreateBot(payload, template);
    } else {
      await createBot({
        ...payload,
        model: defaultModel(),
      });
    }
    toast(`Created ${payload.name}`);
    setSelected(null);
    onClose?.();
  };

  return (
    <section className="template-store flex flex-col gap-4" aria-label="Bot Templates Store">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-[16px] font-semibold text-fg">Bot Templates</h2>
          <p className="mt-0.5 text-[13px] text-muted">
            Ready-made Bots with scoped instructions, starter prompts, and zero-token routine blueprints.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(catalog.source === "fallback" || catalog.stale) && (
            <span
              data-catalog-offline="true"
              className="inline-flex items-center gap-1.5 rounded-full bg-pill-soft px-2.5 py-1 text-[11.5px] text-muted"
              title={catalog.fallbackReason ?? "Using bundled offline snapshot"}
            >
              <WifiOff size={12} aria-hidden="true" /> Offline snapshot
            </span>
          )}
          {onImportJson && (
            <label className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full bg-pill-soft px-3.5 text-[13px] font-medium text-fg transition-colors hover:bg-hover">
              <Upload size={13} aria-hidden="true" />
              {t("bots.create.importJsonTemplate")}
              <input
                type="file"
                aria-label={t("bots.create.importJsonTemplate")}
                accept=".json,.threebot.json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void onImportJson(file);
                }}
              />
            </label>
          )}
          <Pill variant="soft" disabled={refreshing} onClick={() => void load(true)} aria-label="Refresh templates">
            <RefreshCw size={13} className={refreshing ? "animate-spin" : undefined} aria-hidden="true" />
            {refreshing ? "Refreshing…" : "Refresh"}
          </Pill>
          <Pill variant="primary" onClick={() => setSharing(true)}>
            <Share2 size={13} aria-hidden="true" /> Share as Template
          </Pill>
        </div>
      </div>

      <label className="relative block">
        <Search
          size={14}
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted"
        />
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="Search Bot templates"
          placeholder="Search PR Reviewer, Incident Responder, Treasury Watch, Inbox Triage…"
          className="h-9 w-full rounded-xl border border-line bg-card pr-3 pl-9 text-[13px] text-fg outline-none placeholder:text-faint focus:border-line-strong"
        />
      </label>

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Template categories">
        {(["All", ...TEMPLATE_CATEGORIES] as const).map((cat) => (
          <button
            key={cat}
            type="button"
            aria-pressed={category === cat}
            onClick={() => setCategory(cat)}
            className={clsx(
              "rounded-full border px-3 py-1 text-[12px] transition-colors",
              category === cat
                ? "border-line-strong bg-pill text-pill-fg font-medium"
                : "border-line bg-card text-muted hover:bg-hover hover:text-fg",
            )}
          >
            {cat}
          </button>
        ))}
      </div>

      {loading ? (
        <div role="status" className="grid h-40 place-items-center">
          <Spinner size={18} />
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-2xl border border-line bg-card px-5 py-8 text-center text-[13px] text-muted">
          No Bot templates match your search.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((template) => {
            const appearance = templateAvatarToBotShape(template.avatar);
            const accent = botColor(appearance.color);
            const hasGate = Boolean(template.routines?.some((r) => r.gateScript));
            return (
              <button
                key={template.id}
                type="button"
                data-template-id={template.id}
                data-template-category={template.category}
                onClick={() => setSelected(template)}
                className="group relative flex flex-col gap-3 overflow-hidden rounded-2xl border border-line bg-card p-4 text-left transition-all hover:border-line-strong hover:bg-hover"
              >
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 top-0 h-1 opacity-80"
                  style={{ background: accent }}
                />
                <div className="flex items-center gap-3 pt-0.5">
                  <div
                    className="grid size-14 shrink-0 place-items-center rounded-2xl border border-line bg-elevated"
                    style={{ boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${accent} 24%, transparent)` }}
                  >
                    <Avatar
                      shape={appearance.shape}
                      color={appearance.color}
                      material={appearance.material}
                      size={44}
                      state="idle"
                      still
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-full bg-pill-soft px-2 py-px text-[10.5px] font-medium text-muted">
                        {template.category}
                      </span>
                      {template.avatar.kind === "petdex" && (
                        <span className="rounded-full bg-pill-soft px-2 py-px text-[10.5px] text-muted">
                          Petdex: {template.avatar.preset}
                        </span>
                      )}
                    </div>
                    <h3 className="mt-1 truncate text-[14.5px] font-semibold text-fg">{template.name}</h3>
                  </div>
                </div>

                <p className="line-clamp-2 text-[12.5px] leading-5 text-muted">{template.tagline}</p>

                <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1 text-[11.5px] text-muted">
                  <span className="inline-flex items-center gap-1 rounded-full bg-elevated/80 px-2 py-0.5">
                    <Plug size={11} aria-hidden="true" /> {template.recommendedConnectors.length} connectors
                  </span>
                  {template.routines && template.routines.length > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-elevated/80 px-2 py-0.5">
                      {hasGate ? (
                        <Zap size={11} className="text-success" aria-hidden="true" />
                      ) : (
                        <Clock size={11} aria-hidden="true" />
                      )}
                      {template.routines.length} {template.routines.length === 1 ? "routine" : "routines"}
                    </span>
                  )}
                  <span className="ml-auto truncate text-[11px] text-faint">by {template.author.name}</span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {selected && (
        <TemplateDetailModal
          template={selected}
          connectorById={connectorById}
          installedConnectors={installedConnectors}
          installedSkills={installedSkills}
          busyConnectorId={busyConnectorId}
          onClose={() => setSelected(null)}
          onCreate={(customName) => handleCreateFromTemplate(selected, customName)}
          onInstallConnector={requestConnectorInstall}
          onInstallSkill={(slug) => void installSkill(slug, selected)}
        />
      )}

      {reviewingStdio && (
        <StdioSecurityReviewModal
          connector={reviewingStdio}
          busy={busyConnectorId === reviewingStdio.id}
          onClose={() => {
            if (busyConnectorId !== reviewingStdio.id) setReviewingStdio(null);
          }}
          onConfirm={async (input) => {
            await installConnector(reviewingStdio, input);
            setReviewingStdio(null);
          }}
        />
      )}

      {settingUpOAuth && (
        <ManualOAuthSetupModal
          connector={settingUpOAuth}
          busy={busyConnectorId === settingUpOAuth.id}
          onClose={() => {
            if (busyConnectorId !== settingUpOAuth.id) setSettingUpOAuth(null);
          }}
          onConfirm={async (input) => {
            await installConnector(settingUpOAuth, input);
            setSettingUpOAuth(null);
          }}
        />
      )}

      {sharing && (
        <ShareTemplateModal
          sourceBot={sourceBot}
          sourceBotInstructions={sourceBotInstructions}
          onClose={() => setSharing(false)}
        />
      )}
    </section>
  );
}

function TemplateDetailModal({
  template,
  connectorById,
  installedConnectors,
  installedSkills,
  busyConnectorId,
  onClose,
  onCreate,
  onInstallConnector,
  onInstallSkill,
}: {
  template: CatalogTemplate;
  connectorById: Map<string, CatalogConnector>;
  installedConnectors: Set<string>;
  installedSkills: Set<string>;
  busyConnectorId: string | null;
  onClose: () => void;
  onCreate: (customName?: string) => Promise<void>;
  onInstallConnector: (connector: CatalogConnector) => void;
  onInstallSkill: (skillSlug: string) => void;
}) {
  const appearance = templateAvatarToBotShape(template.avatar);
  const accent = botColor(appearance.color);
  const [botName, setBotName] = useState(template.name);
  const [creating, setCreating] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState<number | null>(null);
  const [error, setError] = useState("");

  const copyPrompt = async (prompt: string, index: number) => {
    try {
      await navigator.clipboard?.writeText(prompt);
    } catch {
      // Clipboard unavailable in headless environments
    }
    setCopiedPrompt(index);
    setTimeout(() => setCopiedPrompt((prev) => (prev === index ? null : prev)), 1500);
  };

  const create = async () => {
    if (creating || !botName.trim()) return;
    setCreating(true);
    setError("");
    try {
      await onCreate(botName.trim());
    } catch (err) {
      setError(errorText(err, "Couldn't create Bot from template"));
      setCreating(false);
    }
  };

  return (
    <Modal
      onClose={() => {
        if (!creating) onClose();
      }}
      title={template.name}
      className="template-detail-modal w-[min(640px,95vw)]"
    >
      <div className="dialog-body flex flex-col gap-5 p-4 sm:p-5">
        <div
          className="flex flex-col items-start gap-4 rounded-2xl border border-line bg-card p-4 sm:flex-row sm:items-center"
          style={{ borderTopColor: accent, borderTopWidth: 3 }}
        >
          <div className="grid size-20 shrink-0 place-items-center rounded-2xl border border-line bg-elevated">
            <Avatar
              shape={appearance.shape}
              color={appearance.color}
              material={appearance.material}
              size={64}
              state="idle"
            />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-full bg-pill-soft px-2.5 py-0.5 text-[11px] font-medium text-fg">
                {template.category}
              </span>
              <span className="text-[11.5px] text-muted">
                by{" "}
                {template.author.url ? (
                  <a
                    href={template.author.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline hover:text-fg"
                  >
                    {template.author.name}
                  </a>
                ) : (
                  template.author.name
                )}
              </span>
            </div>
            <p className="mt-1.5 text-[13.5px] text-fg">{template.tagline}</p>
            <label className="mt-2.5 block">
              <span className="sr-only">Custom Bot name</span>
              <input
                aria-label="Bot name"
                value={botName}
                disabled={creating}
                onChange={(e) => setBotName(e.target.value)}
                className="h-8 w-full max-w-xs rounded-lg border border-line bg-elevated px-2.5 text-[13px] text-fg outline-none focus:border-line-strong"
              />
            </label>
          </div>
        </div>

        {/* Structured Instructions */}
        <div className="flex flex-col gap-2.5">
          <h3 className="text-[13px] font-semibold text-fg">Instructions</h3>
          <div className="grid grid-cols-1 gap-2.5 rounded-2xl border border-line bg-card p-3.5 text-[12.5px] leading-5">
            <div>
              <div className="font-semibold text-fg">What it does</div>
              <p className="mt-0.5 text-muted">{template.instructions.does}</p>
            </div>
            <div className="border-t border-line pt-2.5">
              <div className="font-semibold text-fg">What it does not do</div>
              <p className="mt-0.5 text-muted">{template.instructions.doesNot}</p>
            </div>
            <div className="border-t border-line pt-2.5">
              <div className="font-semibold text-fg">Style</div>
              <p className="mt-0.5 text-muted">{template.instructions.style}</p>
            </div>
          </div>
        </div>

        {/* 3 Starter Prompts */}
        <div className="flex flex-col gap-2">
          <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-fg">
            <Sparkles size={14} aria-hidden="true" /> Starter Prompts
          </h3>
          <div className="flex flex-col gap-1.5">
            {template.starterPrompts.map((prompt, index) => (
              <button
                key={index}
                type="button"
                onClick={() => void copyPrompt(prompt, index)}
                className="flex items-center gap-2.5 rounded-xl border border-line bg-card px-3 py-2 text-left text-[12.5px] text-fg transition-colors hover:bg-hover"
              >
                <span className="min-w-0 flex-1">{prompt}</span>
                <span className="shrink-0 text-[11px] text-muted">
                  {copiedPrompt === index ? <Check size={13} className="text-success" /> : <Copy size={13} />}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* Routine Blueprints + Zero-Token Gate Script preview */}
        {template.routines && template.routines.length > 0 && (
          <div className="flex flex-col gap-2">
            <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-fg">
              <Clock size={14} aria-hidden="true" /> Routine Blueprints
            </h3>
            <div className="flex flex-col gap-2.5">
              {template.routines.map((routine, idx) => (
                <div
                  key={idx}
                  data-routine-blueprint={routine.title}
                  className="flex flex-col gap-2 rounded-2xl border border-line bg-card p-3.5"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-semibold text-fg">{routine.title}</span>
                    <span className="rounded-full bg-pill-soft px-2 py-0.5 text-[11px] text-muted">
                      {routine.schedule}
                    </span>
                    {routine.gateScript && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-pill-soft px-2 py-0.5 text-[11px] font-medium text-success">
                        <Zap size={11} aria-hidden="true" /> Zero-token gate
                      </span>
                    )}
                  </div>
                  <p className="text-[12.5px] leading-5 text-muted">{routine.prompt}</p>
                  {routine.gateScript && (
                    <div className="rounded-xl border border-line bg-elevated p-2.5">
                      <div className="mb-1 text-[10.5px] font-medium uppercase tracking-wide text-muted">
                        Zero-token preflight gate script
                      </div>
                      <pre className="overflow-x-auto font-mono text-[11.5px] text-fg">{routine.gateScript}</pre>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Recommended Connectors (1-click install respecting stdio review gate) */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-2">
            <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-fg">
              <Plug size={14} aria-hidden="true" /> Recommended Connectors
            </h3>
            {template.recommendedConnectors.length === 0 ? (
              <p className="text-[12.5px] text-muted">None required.</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {template.recommendedConnectors.map((cid) => {
                  const connector = connectorById.get(cid);
                  const isInstalled = installedConnectors.has(cid);
                  const isStdio = connector?.transport === "stdio";
                  return (
                    <div
                      key={cid}
                      className="flex items-center gap-2 rounded-xl border border-line bg-card px-3 py-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-medium text-fg">
                          {connector?.name ?? cid}
                        </div>
                        {connector && (
                          <div className="flex items-center gap-1 text-[11px] text-muted">
                            {isStdio ? (
                              <>
                                <ShieldAlert size={10} className="text-attention" aria-hidden="true" /> Community stdio
                              </>
                            ) : (
                              <>
                                <ShieldCheck size={10} className="text-success" aria-hidden="true" /> Official OAuth
                              </>
                            )}
                          </div>
                        )}
                      </div>
                      {isInstalled ? (
                        <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-success">
                          <Check size={12} aria-hidden="true" /> Added
                        </span>
                      ) : connector ? (
                        <Pill
                          variant="soft"
                          className="h-7 px-2.5 text-[11.5px]"
                          disabled={busyConnectorId === cid}
                          onClick={() => onInstallConnector(connector)}
                          aria-label={`Install connector ${connector.name}`}
                        >
                          {isStdio ? "Review" : "Install"}
                        </Pill>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-fg">
              <Wrench size={14} aria-hidden="true" /> Recommended Skills
            </h3>
            {template.recommendedSkills.length === 0 ? (
              <p className="text-[12.5px] text-muted">None required.</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {template.recommendedSkills.map((slug) => {
                  const isInstalled = installedSkills.has(slug);
                  return (
                    <div
                      key={slug}
                      className="flex items-center gap-2 rounded-xl border border-line bg-card px-3 py-2"
                    >
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg">{slug}</span>
                      {isInstalled ? (
                        <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-success">
                          <Check size={12} aria-hidden="true" /> Installed
                        </span>
                      ) : (
                        <Pill
                          variant="soft"
                          className="h-7 px-2.5 text-[11.5px]"
                          onClick={() => onInstallSkill(slug)}
                          aria-label={`Install skill ${slug}`}
                        >
                          Install
                        </Pill>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {error && (
          <p role="alert" className="text-[12.5px] text-danger">
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
          <Pill variant="soft" disabled={creating} onClick={onClose}>
            Close
          </Pill>
          <Pill disabled={creating || !botName.trim()} onClick={() => void create()}>
            {creating && <Spinner size={12} />}
            Create Bot
          </Pill>
        </div>
      </div>
    </Modal>
  );
}

/** Browse Templates as a dialog: the one shell both the app menu and New Bot open. `onCreated` runs after a Bot is made. */
export function TemplateStoreDialog({ onClose, onCreated, onImportJson }: { onClose: () => void; onCreated: () => void; onImportJson?: TemplateStoreProps["onImportJson"] }) {
  return (
    <Modal onClose={onClose} title="Browse Templates" className="template-store-modal h-[min(760px,90dvh)] w-[min(920px,95vw)]">
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
        <TemplateStore onImportJson={onImportJson} onClose={onCreated} />
      </div>
    </Modal>
  );
}

/**
 * "Share as Template" dialog: exports a Bot to a redacted `threebot-template-v2` `.threebot.json`
 * file and generates a pre-filled GitHub PR / new-file link to `swk-tools/threebot-catalog`.
 */
export function ShareTemplateModal({
  sourceBot = null,
  sourceBotInstructions = "",
  onClose,
}: {
  sourceBot?: Bot | null;
  sourceBotInstructions?: string;
  onClose: () => void;
}) {
  const bots = useApp((s) => s.bots);
  const botList = useMemo(() => Object.values(bots), [bots]);
  const [selectedSlug, setSelectedSlug] = useState(sourceBot?.slug ?? botList[0]?.slug ?? "");
  const activeBot = selectedSlug ? (bots[selectedSlug] ?? sourceBot) : sourceBot;

  const [name, setName] = useState(activeBot?.name ?? "");
  const [tagline, setTagline] = useState(activeBot?.label ?? "");
  const [category, setCategory] = useState<CatalogTemplateCategory>("Engineering");
  const [does, setDoes] = useState("");
  const [doesNot, setDoesNot] = useState("");
  const [style, setStyle] = useState("");
  const [prompt1, setPrompt1] = useState("");
  const [prompt2, setPrompt2] = useState("");
  const [prompt3, setPrompt3] = useState("");
  const [connectors, setConnectors] = useState("github");
  const [skills, setSkills] = useState("");
  const [authorName, setAuthorName] = useState("");
  const [authorHandle, setAuthorHandle] = useState("");
  const [exporting, setExporting] = useState(false);
  const [result, setResult] = useState<CatalogTemplateExport | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  const selectBot = (slug: string) => {
    setSelectedSlug(slug);
    const bot = bots[slug];
    if (bot) {
      setName(bot.name);
      setTagline(bot.label);
    }
    setResult(null);
  };

  const generate = async () => {
    if (!name.trim()) {
      setError("Enter a Bot name before exporting.");
      return;
    }
    setExporting(true);
    setError("");
    try {
      const exported = await exportCatalogTemplate({
        name: name.trim(),
        tagline: tagline.trim() || undefined,
        category,
        shape: activeBot?.shape ?? "ball",
        color: activeBot?.color ?? "teal",
        material: activeBot?.material,
        does: does.trim() || undefined,
        doesNot: doesNot.trim() || undefined,
        style: style.trim() || undefined,
        instructions: !does.trim() && sourceBotInstructions ? sourceBotInstructions : undefined,
        starterPrompts: [prompt1, prompt2, prompt3].map((p) => p.trim()).filter(Boolean),
        recommendedConnectors: connectors
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
        recommendedSkills: skills
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
        author: {
          name: authorName.trim() || "Threebot Community",
          ...(authorHandle.trim() ? { handle: authorHandle.trim() } : {}),
        },
      });
      setResult(exported);
      setManualCopy(false);
    } catch (err) {
      setError(errorText(err, "Couldn't generate template export"));
    } finally {
      setExporting(false);
    }
  };

  const downloadJson = () => {
    if (!result) return;
    const blob = new Blob([result.json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = result.filename;
    link.click();
    URL.revokeObjectURL(url);
  };

  // True only when the JSON really reached the clipboard (no API, or a refused write, is a failure).
  const copyJson = async (): Promise<boolean> => {
    if (!result) return false;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(result.json);
        ok = true;
      }
    } catch {
      // Clipboard unavailable (headless, insecure origin, or permission refused)
    }
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
    return ok;
  };
  const exportPre = useRef<HTMLPreElement>(null);
  const [manualCopy, setManualCopy] = useState(false);

  // Copies the scrubbed JSON first (while this window still has focus), then opens threebot.dev's Submit form,
  // which is waiting with a paste box: two clicks from a Bot to a public catalog submission.
  const submitToSite = async (event: MouseEvent<HTMLAnchorElement>) => {
    if (!result) return;
    event.preventDefault();
    // If the clipboard refused, select the JSON for a manual copy; the next click opens the form without retrying.
    if (!manualCopy && !(await copyJson())) {
      setManualCopy(true);
      const pre = exportPre.current;
      if (pre) window.getSelection()?.selectAllChildren(pre);
      setError("Couldn't copy automatically. The JSON above is selected: copy it (Ctrl+C or ⌘C), then click Submit to threebot.dev/catalog again.");
      return;
    }
    setError("");
    const opened = window.open(CATALOG_SITE_SUBMIT_TEMPLATE_URL, "_blank");
    if (opened) opened.opener = null;
    else setError("JSON copied. Your browser blocked the new tab: open threebot.dev/catalog/#submit and paste it there.");
  };

  return (
    <Modal onClose={onClose} title="Share as Template" className="share-template-modal w-[min(600px,95vw)]">
      <div className="dialog-body flex flex-col gap-3.5 p-4 sm:p-5">
        <p className="text-[12.5px] leading-5 text-muted">
          Export a portable <code className="font-mono">.threebot.json</code> (v2) template with secrets automatically
          scrubbed, then submit it on <span className="text-fg">threebot.dev/catalog</span> or open a pre-filled pull
          request to <code className="font-mono">{CATALOG_REPO}</code>.
        </p>

        {botList.length > 0 && (
          <label className="flex flex-col gap-1 text-[12.5px] text-muted">
            Start from existing Bot
            <select
              aria-label="Source Bot"
              value={selectedSlug}
              onChange={(e) => selectBot(e.target.value)}
              className="h-9 rounded-xl border border-line bg-card px-3 text-[13px] text-fg outline-none focus:border-line-strong"
            >
              <option value="">Custom template</option>
              {botList.map((bot) => (
                <option key={bot.slug} value={bot.slug}>
                  {bot.name}
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-[12.5px] text-muted">
            Template Name
            <input
              aria-label="Template name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Release Notes Herald"
              className="h-9 rounded-xl border border-line bg-transparent px-3 text-[13px] text-fg outline-none focus:border-line-strong"
            />
          </label>
          <label className="flex flex-col gap-1 text-[12.5px] text-muted">
            Category
            <select
              aria-label="Template category"
              value={category}
              onChange={(e) => setCategory(e.target.value as CatalogTemplateCategory)}
              className="h-9 rounded-xl border border-line bg-card px-3 text-[13px] text-fg outline-none focus:border-line-strong"
            >
              {TEMPLATE_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label className="flex flex-col gap-1 text-[12.5px] text-muted">
          Tagline
          <input
            aria-label="Template tagline"
            value={tagline}
            onChange={(e) => setTagline(e.target.value)}
            placeholder="Crisp one-line summary of what this Bot excels at"
            className="h-9 rounded-xl border border-line bg-transparent px-3 text-[13px] text-fg outline-none focus:border-line-strong"
          />
        </label>

        <div className="grid grid-cols-1 gap-2.5">
          <label className="flex flex-col gap-1 text-[12.5px] text-muted">
            What it does
            <textarea
              aria-label="Template instructions does"
              rows={2}
              value={does}
              onChange={(e) => setDoes(e.target.value)}
              placeholder="Describe the Bot's core workflow and evidence standards…"
              className="rounded-xl border border-line bg-transparent px-3 py-2 text-[12.5px] text-fg outline-none focus:border-line-strong"
            />
          </label>
          <label className="flex flex-col gap-1 text-[12.5px] text-muted">
            What it does not do
            <textarea
              aria-label="Template instructions doesNot"
              rows={2}
              value={doesNot}
              onChange={(e) => setDoesNot(e.target.value)}
              placeholder="Never push, merge, or send external messages without approval."
              className="rounded-xl border border-line bg-transparent px-3 py-2 text-[12.5px] text-fg outline-none focus:border-line-strong"
            />
          </label>
          <label className="flex flex-col gap-1 text-[12.5px] text-muted">
            Style
            <input
              aria-label="Template instructions style"
              value={style}
              onChange={(e) => setStyle(e.target.value)}
              placeholder="Concise, structured, citation-backed."
              className="h-9 rounded-xl border border-line bg-transparent px-3 text-[13px] text-fg outline-none focus:border-line-strong"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 gap-2">
          <div className="text-[12.5px] text-muted">Starter prompts (optional — 3 defaults supplied if blank)</div>
          <input
            aria-label="Starter prompt 1"
            value={prompt1}
            onChange={(e) => setPrompt1(e.target.value)}
            placeholder="Starter prompt 1"
            className="h-8 rounded-lg border border-line bg-transparent px-2.5 text-[12.5px] text-fg outline-none focus:border-line-strong"
          />
          <input
            aria-label="Starter prompt 2"
            value={prompt2}
            onChange={(e) => setPrompt2(e.target.value)}
            placeholder="Starter prompt 2"
            className="h-8 rounded-lg border border-line bg-transparent px-2.5 text-[12.5px] text-fg outline-none focus:border-line-strong"
          />
          <input
            aria-label="Starter prompt 3"
            value={prompt3}
            onChange={(e) => setPrompt3(e.target.value)}
            placeholder="Starter prompt 3"
            className="h-8 rounded-lg border border-line bg-transparent px-2.5 text-[12.5px] text-fg outline-none focus:border-line-strong"
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-[12.5px] text-muted">
            Recommended connectors (comma-separated IDs)
            <input
              aria-label="Recommended connectors"
              value={connectors}
              onChange={(e) => setConnectors(e.target.value)}
              placeholder="github, linear, notion"
              className="h-9 rounded-xl border border-line bg-transparent px-3 font-mono text-[12.5px] text-fg outline-none focus:border-line-strong"
            />
          </label>
          <label className="flex flex-col gap-1 text-[12.5px] text-muted">
            Recommended skills (comma-separated slugs)
            <input
              aria-label="Recommended skills"
              value={skills}
              onChange={(e) => setSkills(e.target.value)}
              placeholder="code-review, security-audit"
              className="h-9 rounded-xl border border-line bg-transparent px-3 font-mono text-[12.5px] text-fg outline-none focus:border-line-strong"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-[12.5px] text-muted">
            Author name
            <input
              aria-label="Author name"
              value={authorName}
              onChange={(e) => setAuthorName(e.target.value)}
              placeholder="Your name"
              className="h-9 rounded-xl border border-line bg-transparent px-3 text-[13px] text-fg outline-none focus:border-line-strong"
            />
          </label>
          <label className="flex flex-col gap-1 text-[12.5px] text-muted">
            GitHub handle (optional)
            <input
              aria-label="Author handle"
              value={authorHandle}
              onChange={(e) => setAuthorHandle(e.target.value)}
              placeholder="@handle"
              className="h-9 rounded-xl border border-line bg-transparent px-3 text-[13px] text-fg outline-none focus:border-line-strong"
            />
          </label>
        </div>

        {error && (
          <p role="alert" className="text-[12.5px] text-danger">
            {error}
          </p>
        )}

        <div className="flex items-center gap-2">
          <Pill disabled={exporting || !name.trim()} onClick={() => void generate()}>
            {exporting && <Spinner size={12} />}
            Generate .threebot.json
          </Pill>
        </div>

        {result && (
          <div
            data-export-ready="true"
            className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-[12px] font-semibold text-fg">{result.filename}</span>
              {result.redacted && (
                <span className="rounded-full bg-pill-soft px-2 py-0.5 text-[11px] text-attention">
                  Secrets automatically redacted
                </span>
              )}
            </div>
            <pre
              ref={exportPre}
              data-export-json
              className="max-h-48 overflow-auto rounded-xl border border-line bg-elevated p-2.5 font-mono text-[11.5px] text-fg"
            >
              {result.json}
            </pre>
            <div className="flex flex-wrap items-center gap-2">
              <Pill variant="soft" onClick={downloadJson}>
                <Download size={13} aria-hidden="true" /> Download {result.filename}
              </Pill>
              <Pill variant="soft" onClick={() => void copyJson()}>
                {copied ? <Check size={13} className="text-success" /> : <Copy size={13} />}
                {copied ? "Copied" : "Copy JSON"}
              </Pill>
              <a
                href={CATALOG_SITE_SUBMIT_TEMPLATE_URL}
                target="_blank"
                rel="noopener noreferrer"
                data-catalog-site-submit
                title="Copies the JSON, then opens the catalog's Submit form to paste it"
                onClick={(event) => void submitToSite(event)}
                className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-full bg-pill-soft px-3.5 text-[12.5px] font-medium text-fg transition-colors hover:bg-hover"
              >
                Submit to threebot.dev/catalog <ExternalLink size={12} aria-hidden="true" />
              </a>
              <a
                href={result.prUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-catalog-pr-link
                className="inline-flex h-8 items-center gap-1.5 rounded-full bg-pill px-3.5 text-[12.5px] font-medium text-pill-fg hover:opacity-90"
              >
                Open GitHub PR <ExternalLink size={12} aria-hidden="true" />
              </a>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
