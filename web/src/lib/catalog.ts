// Client helper for Threebot's Curated Catalog (/api/catalog*) with seamless offline fallback
// to the bundled snapshot in shared/catalog-fallback.json.
import {
  buildCatalogPrUrl,
  exportBotAsTemplate,
  getBundledCatalogFallback,
  safeParseCatalogIndex,
  type CatalogConnector,
  type CatalogHttpAuth,
  type CatalogHttpConnector,
  type CatalogResponse,
  type CatalogTemplate,
  type ExportBotTemplateInput,
} from "../../../shared/catalog.mts";
import type { McpServerInput, McpValueInput } from "./mcp";

export {
  buildCatalogPrUrl,
  CATALOG_REPO,
  CATALOG_SITE_SUBMIT_TEMPLATE_URL,
  CATALOG_TEMPLATE_SCHEMA_VERSION,
  composeTemplateInstructions,
  connectorIconUrl,
  CONNECTOR_CATEGORIES,
  exportBotAsTemplate,
  getBundledCatalogFallback,
  isSafeCatalogHttpsUrl,
  isSafeStdioArg,
  isSafeStdioCommand,
  parseCatalogConnector,
  parseCatalogIndex,
  parseCatalogTemplate,
  safeParseCatalogIndex,
  TEMPLATE_CATEGORIES,
  templateAvatarToBotShape,
  templateToBotCreatePayload,
  type BotCreateFromTemplatePayload,
  type CatalogAuthor,
  type CatalogClientRegistration,
  type CatalogHttpAuth,
  type CatalogAvatarPreset,
  type CatalogConnector,
  type CatalogConnectorCategory,
  type CatalogHttpConnector,
  type CatalogIndex,
  type CatalogResponse,
  type CatalogRoutineBlueprint,
  type CatalogSource,
  type CatalogStdioConnector,
  type CatalogTemplate,
  type CatalogTemplateCategory,
  type CatalogTemplateInstructions,
  type CatalogTrustTier,
  type CatalogVariableDecl,
  type ExportBotTemplateInput,
} from "../../../shared/catalog.mts";

export type CatalogTemplateExport = {
  filename: string;
  catalogPath: string;
  template: CatalogTemplate;
  json: string;
  prUrl: string;
  redacted: boolean;
};

export function offlineCatalogResponse(reason?: string): CatalogResponse {
  return {
    index: getBundledCatalogFallback(),
    source: "fallback",
    etag: null,
    fetchedAt: null,
    stale: true,
    ...(reason ? { fallbackReason: reason } : {}),
  };
}

/** Fetches the catalog from the Threebot gateway, falling back cleanly to the bundled offline snapshot. */
export async function fetchCatalog(options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<CatalogResponse> {
  const query = options.refresh ? "?refresh=1" : "";
  try {
    const response = await fetch(`/api/catalog${query}`, {
      signal: options.signal,
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      return offlineCatalogResponse(`Gateway returned HTTP ${response.status}; using offline catalog.`);
    }
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== "object" || !("index" in raw)) {
      return offlineCatalogResponse("Unexpected catalog response; using offline catalog.");
    }
    const body = raw as Partial<CatalogResponse>;
    const parsed = safeParseCatalogIndex(body.index);
    if (parsed.ok === false) {
      return offlineCatalogResponse(`Invalid catalog index (${parsed.error}); using offline catalog.`);
    }
    return {
      index: parsed.value,
      source: body.source === "remote" || body.source === "cache" || body.source === "fallback" ? body.source : "remote",
      etag: typeof body.etag === "string" ? body.etag : null,
      fetchedAt: typeof body.fetchedAt === "string" ? body.fetchedAt : null,
      stale: Boolean(body.stale),
      ...(typeof body.fallbackReason === "string" ? { fallbackReason: body.fallbackReason } : {}),
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return offlineCatalogResponse("Offline mode: showing bundled catalog snapshot.");
  }
}

/** Exports a Bot as a validated `threebot-template-v2` (.threebot.json) payload + pre-filled GitHub PR URL. */
export async function exportCatalogTemplate(input: ExportBotTemplateInput): Promise<CatalogTemplateExport> {
  try {
    const response = await fetch("/api/catalog/export-template", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(input),
    });
    if (response.ok) {
      const data = (await response.json()) as Partial<CatalogTemplateExport>;
      if (data && data.template && typeof data.json === "string" && typeof data.prUrl === "string" && typeof data.filename === "string") {
        return {
          filename: data.filename,
          catalogPath: typeof data.catalogPath === "string" ? data.catalogPath : `templates/${data.template.id}.json`,
          template: data.template,
          json: data.json,
          prUrl: data.prUrl,
          redacted: Boolean(data.redacted),
        };
      }
    }
  } catch {
    // Offline or gateway route not mounted yet: export locally with the same validator & PR builder.
  }
  const { template, redacted } = exportBotAsTemplate(input);
  return {
    filename: `${template.id}.threebot.json`,
    catalogPath: `templates/${template.id}.json`,
    template,
    json: `${JSON.stringify(template, null, 2)}\n`,
    prUrl: buildCatalogPrUrl(template),
    redacted,
  };
}

/** Converts a catalog connector (+ explicitly reviewed stdio args/env, or a manual OAuth client) into a T3 McpServerInput payload. */
export function connectorToMcpInput(
  connector: CatalogConnector,
  reviewed?: {
    args?: string[];
    env?: Record<string, McpValueInput>;
    headers?: Record<string, McpValueInput>;
    oauth?: { clientId: string; clientSecret?: string };
  },
): McpServerInput {
  if (connector.transport === "http") {
    const oauth = manualOAuthInput(connector, reviewed?.oauth);
    return {
      enabled: true,
      url: connector.url,
      ...(reviewed?.headers && Object.keys(reviewed.headers).length > 0 ? { headers: reviewed.headers } : {}),
      ...(oauth ? { oauth } : {}),
    };
  }
  return {
    enabled: true,
    command: connector.command,
    args: reviewed?.args ? [...reviewed.args] : [...connector.args],
    env: reviewed?.env ? { ...reviewed.env } : {},
  };
}

/** An OAuth client that only the user can register: the server is unusable without one, so it is never saved as-is. */
export function needsManualOAuthSetup(
  connector: CatalogConnector,
): connector is CatalogHttpConnector & { auth: CatalogHttpAuth & { clientRegistration: "manual" } } {
  return connector.transport === "http" && connector.auth.clientRegistration === "manual";
}

/** The `oauth` credentials for a manual connector, refusing a payload that would save a server nobody can sign in to. */
function manualOAuthInput(
  connector: CatalogHttpConnector,
  entered: { clientId: string; clientSecret?: string } | undefined,
): { clientId: string; clientSecret?: McpValueInput } | undefined {
  if (!needsManualOAuthSetup(connector)) return undefined;
  // Without the vendor's page there is no way for the user to create an app, so the server would be unusable.
  if (!connector.auth.setupUrl) throw new Error(`${connector.name} has no OAuth setup page in the catalog yet, so it can't be connected.`);
  const clientId = entered?.clientId.trim() ?? "";
  if (!clientId) throw new Error(`${connector.name} needs an OAuth client ID from ${connector.vendor}.`);
  const secret = entered?.clientSecret?.trim() ?? "";
  if (connector.auth.clientSecretRequired && !secret) {
    throw new Error(`${connector.name} needs the OAuth client secret from ${connector.vendor}.`);
  }
  return { clientId, ...(secret ? { clientSecret: { secret } as const } : {}) };
}
