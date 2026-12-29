// Unified Curated Catalog types, strict runtime validators, URL/stdio security guards,
// and portable threebot-template-v2 export / GitHub PR helpers. Shared by server and web.
import { isAvatarColor, isNamedColor, normalizeHex } from "./avatar-color.mts";
import { avatarMaterial, type AvatarMaterialName } from "./avatar-material.mts";
import avatarConfig from "./avatar-config.json" with { type: "json" };
import { redactSecrets } from "./secret-text.mts";
import fallbackCatalogRaw from "./catalog-fallback.json" with { type: "json" };

export const CATALOG_REPO = "swk-tools/threebot-catalog" as const;
/** threebot.dev's public catalog, opened on its Submit form in template mode with the paste box ready. */
export const CATALOG_SITE_SUBMIT_TEMPLATE_URL = "https://threebot.dev/catalog/?submit=template#submit" as const;
export const CATALOG_DEFAULT_URL = "https://raw.githubusercontent.com/swk-tools/threebot-catalog/main/v1/index.json" as const;
/** Where a connector's repo-relative `icon` (`v1/icons/<id>.svg`) is served from when it has no `iconUrl`. */
export const CATALOG_RAW_BASE = "https://raw.githubusercontent.com/swk-tools/threebot-catalog/main/" as const;
const CONNECTOR_ICON_PATH_RE = /^v1\/icons\/[a-z0-9][a-z0-9_-]{0,47}\.svg$/;
export const CATALOG_INDEX_SCHEMA_VERSION = "threebot-catalog-v1" as const;
export const CATALOG_CONNECTOR_SCHEMA_VERSION = "threebot-connector-v1" as const;
export const CATALOG_TEMPLATE_SCHEMA_VERSION = "threebot-template-v2" as const;
export const CATALOG_INSTRUCTIONS_MAX = 12_000;

export const CONNECTOR_TRUST_TIERS = ["official-http-oauth", "community-stdio"] as const;
export type CatalogTrustTier = (typeof CONNECTOR_TRUST_TIERS)[number];

export const CONNECTOR_CATEGORIES = [
  "Development",
  "Knowledge",
  "Finance",
  "Design",
  "Infrastructure",
  "Data",
  "Local & Files",
  "Browser & Automation",
  "Communication",
] as const;
export type CatalogConnectorCategory = (typeof CONNECTOR_CATEGORIES)[number];

export const TEMPLATE_CATEGORIES = [
  "Engineering",
  "Ops",
  "Research",
  "Inbox/Comms",
  "Personal",
  "Finance",
  "Content",
] as const;
export type CatalogTemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

export const OBJECT_AVATAR_PRESETS = [
  "barbell", "book", "brain", "bull", "bunny", "camera", "cat", "chat", "cloud",
  "controller", "ghost", "lightbulb", "magnifier", "mug", "paint-brush", "palette",
  "rocket", "shield", "sprout", "star", "watering-can", "witch-hat",
] as const;

const OBJECT_PRESET_SET = new Set<string>(OBJECT_AVATAR_PRESETS);
const BALL_SHAPE_SET = new Set<string>([...avatarConfig.shapes, ...avatarConfig.pickerShapes]);
const CONNECTOR_CATEGORY_SET = new Set<string>(CONNECTOR_CATEGORIES);
const TEMPLATE_CATEGORY_SET = new Set<string>(TEMPLATE_CATEGORIES);

const RESERVED_SERVER_NAMES = new Set(["t3-code", "t3-code-direct"]);
const CONNECTOR_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const TEMPLATE_ID_RE = /^[a-z][a-z0-9-]{1,62}$/;
const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const HANDLE_RE = /^@?[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const PRESET_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

const SAFE_COMMAND_RE = /^[A-Za-z0-9._-]+$/;
const SHELL_META_RE = /[;&|`$<>\\\r\n\0]/;
const SHELL_INTERPRETERS = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish",
  "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe",
]);
const ALLOWED_STDIO_COMMANDS = new Set(["npx", "uvx", "node", "python", "python3", "deno", "bunx", "docker"]);

export type CatalogVariableDecl = {
  name: string;
  description: string;
  required: boolean;
  secret: boolean;
  placeholder?: string;
};

/** How an HTTP connector gets its OAuth client: Threebot's own dynamic registration, or one the user creates. */
export type CatalogClientRegistration = "dynamic" | "manual";

export type CatalogHttpAuth = {
  type: "oauth" | "bearer" | "none";
  note?: string;
  /** Omitted means `"dynamic"`: Threebot registers itself with the vendor. */
  clientRegistration?: CatalogClientRegistration;
  /** `manual` only: the vendor also needs a client secret next to the client ID. */
  clientSecretRequired?: boolean;
  /** `manual` only: the vendor's page for creating an OAuth app. */
  setupUrl?: string;
};

type CatalogConnectorBase = {
  schemaVersion: typeof CATALOG_CONNECTOR_SCHEMA_VERSION;
  id: string;
  name: string;
  description: string;
  category: CatalogConnectorCategory;
  vendor: string;
  homepage: string;
  docsUrl: string;
  tags: string[];
  /** Repo-relative brand icon in swk-tools/threebot-catalog, e.g. `v1/icons/github.svg`. */
  icon?: string;
  /** Absolute HTTPS URL of the brand icon. */
  iconUrl?: string;
};

export type CatalogHttpConnector = CatalogConnectorBase & {
  trustTier: "official-http-oauth";
  transport: "http";
  requiresReview: false;
  url: string;
  auth: CatalogHttpAuth;
  headers?: CatalogVariableDecl[];
};

export type CatalogStdioConnector = CatalogConnectorBase & {
  trustTier: "community-stdio";
  transport: "stdio";
  requiresReview: true;
  command: string;
  args: string[];
  env: CatalogVariableDecl[];
  securityNotes: string;
};

export type CatalogConnector = CatalogHttpConnector | CatalogStdioConnector;

export type CatalogAvatarPreset = {
  kind: "object" | "ball" | "petdex";
  preset: string;
  color: string;
  material?: AvatarMaterialName;
};

export type CatalogTemplateInstructions = {
  does: string;
  doesNot: string;
  style: string;
};

export type CatalogRoutineBlueprint = {
  title: string;
  schedule: string;
  prompt: string;
  gateScript?: string;
  gateTimeoutSeconds?: number;
};

export type CatalogAuthor = {
  name: string;
  handle?: string;
  url?: string;
};

export type CatalogTemplate = {
  schemaVersion: typeof CATALOG_TEMPLATE_SCHEMA_VERSION;
  id: string;
  name: string;
  tagline: string;
  category: CatalogTemplateCategory;
  avatar: CatalogAvatarPreset;
  instructions: CatalogTemplateInstructions;
  starterPrompts: [string, string, string];
  routines?: CatalogRoutineBlueprint[];
  recommendedConnectors: string[];
  recommendedSkills: string[];
  author: CatalogAuthor;
  tags?: string[];
};

export type CatalogIndex = {
  schemaVersion: typeof CATALOG_INDEX_SCHEMA_VERSION;
  catalogRepo: string;
  counts: {
    connectors: number;
    officialConnectors: number;
    communityConnectors: number;
    templates: number;
  };
  categories: {
    connectors: CatalogConnectorCategory[];
    templates: CatalogTemplateCategory[];
  };
  connectors: CatalogConnector[];
  templates: CatalogTemplate[];
};

export type CatalogSource = "remote" | "cache" | "fallback";

export type CatalogResponse = {
  index: CatalogIndex;
  source: CatalogSource;
  etag: string | null;
  fetchedAt: string | null;
  stale: boolean;
  fallbackReason?: string;
};

export type ExportBotTemplateInput = {
  id?: string;
  name: string;
  tagline?: string;
  label?: string;
  category?: CatalogTemplateCategory;
  shape?: string;
  color?: string;
  material?: AvatarMaterialName;
  petdexPreset?: string;
  does?: string;
  doesNot?: string;
  style?: string;
  instructions?: string;
  starterPrompts?: string[];
  routines?: CatalogRoutineBlueprint[];
  recommendedConnectors?: string[];
  recommendedSkills?: string[];
  author?: { name?: string; handle?: string; url?: string };
  tags?: string[];
};

export type BotCreateFromTemplatePayload = {
  name: string;
  label: string;
  instructions: string;
  shape: string;
  color: string;
  material?: AvatarMaterialName;
  section?: string | null;
  environmentId?: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Checks if a hostname is localhost, loopback, private RFC1918/ULA, link-local, or cloud metadata. */
export function isPrivateOrMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata" ||
    host === "metadata.google.internal"
  ) {
    return true;
  }

  // IPv4 literal check (WHATWG URL normalizes decimal/hex/octal IPv4 forms to dotted quad)
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const octets = ipv4.slice(1).map((n) => Number(n));
    if (octets.some((n) => n < 0 || n > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local / cloud metadata (169.254.169.254)
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  // IPv6 literal check
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    if (host.startsWith("::ffff:")) {
      const mapped = host.slice(7);
      if (isPrivateOrMetadataHost(mapped)) return true;
      const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
      if (hexPair) {
        const hi = Number.parseInt(hexPair[1], 16);
        const lo = Number.parseInt(hexPair[2], 16);
        const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        if (isPrivateOrMetadataHost(dotted)) return true;
      }
    }
    if (/^(?:fc|fd|fe[89ab])[0-9a-f]{0,2}:/i.test(host)) return true;
    return false;
  }

  // Reject single-label hostnames (e.g. intranet, metadata, db)
  if (!host.includes(".")) return true;
  return false;
}

/** Strict HTTPS-only validator for catalog URLs: rejects javascript:, file:, http:, credentials, loopback, private & metadata hosts. */
export function isSafeCatalogHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048 || /[\s\x00-\x1f]/.test(value)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (isPrivateOrMetadataHost(parsed.hostname)) return false;
  return true;
}

export function assertSafeCatalogHttpsUrl(value: unknown, field: string): string {
  if (!isSafeCatalogHttpsUrl(value)) {
    throw new Error(`${field} must be a valid public HTTPS URL (no http:, javascript:, file:, credentials, or private/metadata hosts).`);
  }
  return value;
}

export function isSafeStdioCommand(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 64 &&
    SAFE_COMMAND_RE.test(value) &&
    !SHELL_INTERPRETERS.has(value.toLowerCase()) &&
    ALLOWED_STDIO_COMMANDS.has(value)
  );
}

export function isSafeStdioArg(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256 && !SHELL_META_RE.test(value);
}

function parseVariableDeclList(raw: unknown, field: string): CatalogVariableDecl[] {
  if (!Array.isArray(raw) || raw.length > 24) throw new Error(`${field} must be an array of at most 24 variable declarations.`);
  const seen = new Set<string>();
  return raw.map((item, idx) => {
    if (!isRecord(item)) throw new Error(`${field}[${idx}] must be an object.`);
    if (typeof item.name !== "string" || !VAR_NAME_RE.test(item.name)) {
      throw new Error(`${field}[${idx}].name is invalid.`);
    }
    if (seen.has(item.name)) throw new Error(`${field} has duplicate variable "${item.name}".`);
    seen.add(item.name);
    if (typeof item.description !== "string" || item.description.trim().length < 4 || item.description.length > 240) {
      throw new Error(`${field}.${item.name}.description is invalid.`);
    }
    if (typeof item.required !== "boolean" || typeof item.secret !== "boolean") {
      throw new Error(`${field}.${item.name} requires boolean required and secret flags.`);
    }
    if (item.placeholder !== undefined && (typeof item.placeholder !== "string" || item.placeholder.length > 160)) {
      throw new Error(`${field}.${item.name}.placeholder is invalid.`);
    }
    return {
      name: item.name,
      description: item.description.trim(),
      required: item.required,
      secret: item.secret,
      ...(typeof item.placeholder === "string" ? { placeholder: item.placeholder } : {}),
    };
  });
}

function parseTags(raw: unknown, field: string, minItems: number): string[] {
  if (!Array.isArray(raw) || raw.length < minItems || raw.length > 10) {
    throw new Error(`${field} must contain between ${minItems} and 10 tags.`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of raw) {
    if (typeof tag !== "string" || !TAG_RE.test(tag)) throw new Error(`${field} contains invalid tag "${String(tag)}".`);
    if (seen.has(tag)) throw new Error(`${field} contains duplicate tag "${tag}".`);
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

/**
 * The `auth` block of an HTTP connector. The optional client-registration fields are hints for the install
 * modal, so a malformed one is dropped (the connector stays listed as dynamic registration) instead of
 * rejecting the whole catalog, the same way a bad icon is.
 */
function parseCatalogHttpAuth(raw: Record<string, unknown>, ctx: string): CatalogHttpAuth {
  if (raw.type !== "oauth" && raw.type !== "bearer" && raw.type !== "none") {
    throw new Error(`${ctx}: invalid auth configuration.`);
  }
  if (raw.note !== undefined && (typeof raw.note !== "string" || raw.note.length > 240)) {
    throw new Error(`${ctx}: invalid auth.note.`);
  }
  const auth: CatalogHttpAuth = {
    type: raw.type,
    ...(typeof raw.note === "string" && raw.note.trim() ? { note: raw.note.trim() } : {}),
  };
  if (raw.type !== "oauth" || raw.clientRegistration !== "manual") return auth;
  auth.clientRegistration = "manual";
  if (raw.clientSecretRequired === true) auth.clientSecretRequired = true;
  if (isSafeCatalogHttpsUrl(raw.setupUrl)) auth.setupUrl = raw.setupUrl;
  return auth;
}

export function parseCatalogConnector(raw: unknown): CatalogConnector {
  if (!isRecord(raw)) throw new Error("Connector must be a JSON object.");
  if (raw.schemaVersion !== CATALOG_CONNECTOR_SCHEMA_VERSION) {
    throw new Error(`Connector schemaVersion must be "${CATALOG_CONNECTOR_SCHEMA_VERSION}".`);
  }
  if (typeof raw.id !== "string" || !CONNECTOR_ID_RE.test(raw.id) || RESERVED_SERVER_NAMES.has(raw.id)) {
    throw new Error(`Invalid connector id "${String(raw.id)}".`);
  }
  const ctx = `connector:${raw.id}`;
  if (typeof raw.name !== "string" || raw.name.trim().length < 1 || raw.name.length > 80) {
    throw new Error(`${ctx}: invalid name.`);
  }
  if (typeof raw.description !== "string" || raw.description.trim().length < 10 || raw.description.length > 300) {
    throw new Error(`${ctx}: invalid description.`);
  }
  if (typeof raw.category !== "string" || !CONNECTOR_CATEGORY_SET.has(raw.category)) {
    throw new Error(`${ctx}: invalid category "${String(raw.category)}".`);
  }
  if (typeof raw.vendor !== "string" || raw.vendor.trim().length < 1 || raw.vendor.length > 80) {
    throw new Error(`${ctx}: invalid vendor.`);
  }
  const homepage = assertSafeCatalogHttpsUrl(raw.homepage, `${ctx}.homepage`);
  const docsUrl = assertSafeCatalogHttpsUrl(raw.docsUrl, `${ctx}.docsUrl`);
  const tags = parseTags(raw.tags, `${ctx}.tags`, 1);
  // Icons are display-only: a malformed or unsafe one is dropped (the card falls back to its glyph) rather than
  // rejecting the connector, so one bad icon can never take the whole remote catalog offline.
  const icon = typeof raw.icon === "string" && CONNECTOR_ICON_PATH_RE.test(raw.icon) ? raw.icon : undefined;
  const iconUrl = isSafeCatalogHttpsUrl(raw.iconUrl) ? raw.iconUrl : undefined;

  const base: CatalogConnectorBase = {
    schemaVersion: CATALOG_CONNECTOR_SCHEMA_VERSION,
    id: raw.id,
    name: raw.name.trim(),
    description: raw.description.trim(),
    category: raw.category as CatalogConnectorCategory,
    vendor: raw.vendor.trim(),
    homepage,
    docsUrl,
    tags,
    ...(icon ? { icon } : {}),
    ...(iconUrl ? { iconUrl } : {}),
  };

  if (raw.trustTier === "official-http-oauth") {
    if (raw.transport !== "http") throw new Error(`${ctx}: official-http-oauth must use transport "http".`);
    if (raw.requiresReview !== false) throw new Error(`${ctx}: official-http-oauth must set requiresReview: false.`);
    if (raw.command !== undefined || raw.args !== undefined || raw.env !== undefined) {
      throw new Error(`${ctx}: HTTP connector must not include stdio fields.`);
    }
    const url = assertSafeCatalogHttpsUrl(raw.url, `${ctx}.url`);
    if (!isRecord(raw.auth)) throw new Error(`${ctx}: invalid auth configuration.`);
    const auth = parseCatalogHttpAuth(raw.auth, ctx);
    const headers = raw.headers !== undefined ? parseVariableDeclList(raw.headers, `${ctx}.headers`) : undefined;
    return {
      ...base,
      trustTier: "official-http-oauth",
      transport: "http",
      requiresReview: false,
      url,
      auth,
      ...(headers ? { headers } : {}),
    };
  }

  if (raw.trustTier === "community-stdio") {
    if (raw.transport !== "stdio") throw new Error(`${ctx}: community-stdio must use transport "stdio".`);
    if (raw.requiresReview !== true) throw new Error(`${ctx}: community-stdio must set requiresReview: true.`);
    if (raw.url !== undefined || raw.headers !== undefined || raw.auth !== undefined) {
      throw new Error(`${ctx}: stdio connector must not include HTTP fields.`);
    }
    if (!isSafeStdioCommand(raw.command)) {
      throw new Error(`${ctx}: unsafe or disallowed stdio command "${String(raw.command)}".`);
    }
    if (!Array.isArray(raw.args) || raw.args.length > 32 || !raw.args.every(isSafeStdioArg)) {
      throw new Error(`${ctx}: args must be safe strings without shell metacharacters.`);
    }
    const env = parseVariableDeclList(raw.env, `${ctx}.env`);
    if (typeof raw.securityNotes !== "string" || raw.securityNotes.trim().length < 10 || raw.securityNotes.length > 500) {
      throw new Error(`${ctx}: securityNotes must be 10..500 characters.`);
    }
    return {
      ...base,
      trustTier: "community-stdio",
      transport: "stdio",
      requiresReview: true,
      command: raw.command,
      args: [...raw.args],
      env,
      securityNotes: raw.securityNotes.trim(),
    };
  }

  throw new Error(`${ctx}: invalid trustTier "${String(raw.trustTier)}".`);
}

export function composeTemplateInstructions(instructions: CatalogTemplateInstructions): string {
  const sections: [string, string][] = [
    ["What this Bot does", instructions.does.trim()],
    ["What this Bot doesn't do", instructions.doesNot.trim()],
    ["How this Bot talks", instructions.style.trim()],
  ];
  const written = sections.filter(([, body]) => body !== "");
  return written.length === 0 ? "" : `${written.map(([title, body]) => `## ${title}\n${body}`).join("\n\n")}\n`;
}

export function parseCatalogTemplate(raw: unknown): CatalogTemplate {
  if (!isRecord(raw)) throw new Error("Template must be a JSON object.");
  if (raw.schemaVersion !== CATALOG_TEMPLATE_SCHEMA_VERSION) {
    throw new Error(`Template schemaVersion must be "${CATALOG_TEMPLATE_SCHEMA_VERSION}".`);
  }
  if (typeof raw.id !== "string" || !TEMPLATE_ID_RE.test(raw.id)) {
    throw new Error(`Invalid template id "${String(raw.id)}".`);
  }
  const ctx = `template:${raw.id}`;
  if (typeof raw.name !== "string" || raw.name.trim().length < 2 || raw.name.length > 80) {
    throw new Error(`${ctx}: invalid name.`);
  }
  if (typeof raw.tagline !== "string" || raw.tagline.trim().length < 6 || raw.tagline.length > 140) {
    throw new Error(`${ctx}: invalid tagline.`);
  }
  if (typeof raw.category !== "string" || !TEMPLATE_CATEGORY_SET.has(raw.category)) {
    throw new Error(`${ctx}: invalid category "${String(raw.category)}".`);
  }

  // Avatar
  if (!isRecord(raw.avatar)) throw new Error(`${ctx}: avatar must be an object.`);
  const kind = raw.avatar.kind;
  const preset = raw.avatar.preset;
  if (kind === "object") {
    if (typeof preset !== "string" || !OBJECT_PRESET_SET.has(preset)) {
      throw new Error(`${ctx}: unknown object avatar preset "${String(preset)}".`);
    }
  } else if (kind === "ball") {
    if (typeof preset !== "string" || !BALL_SHAPE_SET.has(preset)) {
      throw new Error(`${ctx}: unknown ball avatar shape "${String(preset)}".`);
    }
  } else if (kind === "petdex") {
    if (typeof preset !== "string" || !PRESET_SLUG_RE.test(preset)) {
      throw new Error(`${ctx}: invalid petdex preset "${String(preset)}".`);
    }
  } else {
    throw new Error(`${ctx}: invalid avatar.kind "${String(kind)}".`);
  }
  if (!isAvatarColor(raw.avatar.color)) {
    throw new Error(`${ctx}: invalid avatar.color "${String(raw.avatar.color)}".`);
  }
  const color = isNamedColor(raw.avatar.color) ? raw.avatar.color : (normalizeHex(raw.avatar.color) ?? "teal");
  const material = raw.avatar.material !== undefined ? avatarMaterial(raw.avatar.material) : undefined;
  if (raw.avatar.material !== undefined && raw.avatar.material !== material) {
    throw new Error(`${ctx}: invalid avatar.material "${String(raw.avatar.material)}".`);
  }

  // Instructions
  if (!isRecord(raw.instructions)) throw new Error(`${ctx}: instructions must be an object.`);
  const does = typeof raw.instructions.does === "string" ? raw.instructions.does.trim() : "";
  const doesNot = typeof raw.instructions.doesNot === "string" ? raw.instructions.doesNot.trim() : "";
  const style = typeof raw.instructions.style === "string" ? raw.instructions.style.trim() : "";
  if (does.length < 10 || doesNot.length < 10 || style.length < 4) {
    throw new Error(`${ctx}: instructions.does, doesNot, and style are required.`);
  }
  const instructions: CatalogTemplateInstructions = { does, doesNot, style };
  if (composeTemplateInstructions(instructions).length > CATALOG_INSTRUCTIONS_MAX) {
    throw new Error(`${ctx}: composed instructions exceed ${CATALOG_INSTRUCTIONS_MAX} characters.`);
  }

  // Starter prompts (exact 3)
  if (!Array.isArray(raw.starterPrompts) || raw.starterPrompts.length !== 3) {
    throw new Error(`${ctx}: starterPrompts must contain exactly 3 prompts.`);
  }
  const prompts = raw.starterPrompts.map((p, idx) => {
    if (typeof p !== "string" || p.trim().length < 8 || p.length > 280) {
      throw new Error(`${ctx}: starterPrompts[${idx}] must be 8..280 characters.`);
    }
    return p.trim();
  }) as [string, string, string];

  // Optional routines
  let routines: CatalogRoutineBlueprint[] | undefined;
  if (raw.routines !== undefined) {
    if (!Array.isArray(raw.routines) || raw.routines.length > 6) {
      throw new Error(`${ctx}: routines must contain at most 6 entries.`);
    }
    routines = raw.routines.map((entry, idx) => {
      if (!isRecord(entry)) throw new Error(`${ctx}: routines[${idx}] must be an object.`);
      const title = typeof entry.title === "string" ? entry.title.trim() : "";
      const schedule = typeof entry.schedule === "string" ? entry.schedule.trim() : "";
      const prompt = typeof entry.prompt === "string" ? entry.prompt.trim() : "";
      if (title.length < 3 || title.length > 80) throw new Error(`${ctx}: routines[${idx}].title is invalid.`);
      if (schedule.length < 3 || schedule.length > 100) throw new Error(`${ctx}: routines[${idx}].schedule is invalid.`);
      if (prompt.length < 10 || prompt.length > 2000) throw new Error(`${ctx}: routines[${idx}].prompt is invalid.`);
      let gateScript: string | undefined;
      if (entry.gateScript !== undefined) {
        if (typeof entry.gateScript !== "string" || entry.gateScript.trim().length < 3 || entry.gateScript.length > 600 || entry.gateScript.includes("\0")) {
          throw new Error(`${ctx}: routines[${idx}].gateScript is invalid.`);
        }
        gateScript = entry.gateScript.trim();
      }
      let gateTimeoutSeconds: number | undefined;
      if (entry.gateTimeoutSeconds !== undefined) {
        if (typeof entry.gateTimeoutSeconds !== "number" || !Number.isInteger(entry.gateTimeoutSeconds) || entry.gateTimeoutSeconds < 1 || entry.gateTimeoutSeconds > 60) {
          throw new Error(`${ctx}: routines[${idx}].gateTimeoutSeconds must be an integer 1..60.`);
        }
        gateTimeoutSeconds = entry.gateTimeoutSeconds;
      }
      return {
        title,
        schedule,
        prompt,
        ...(gateScript !== undefined ? { gateScript } : {}),
        ...(gateTimeoutSeconds !== undefined ? { gateTimeoutSeconds } : {}),
      };
    });
  }

  // Recommended connectors & skills
  if (!Array.isArray(raw.recommendedConnectors) || raw.recommendedConnectors.length > 12) {
    throw new Error(`${ctx}: recommendedConnectors must be an array of at most 12 IDs.`);
  }
  const connectorSet = new Set<string>();
  const recommendedConnectors: string[] = [];
  for (const id of raw.recommendedConnectors) {
    if (typeof id !== "string" || !CONNECTOR_ID_RE.test(id) || RESERVED_SERVER_NAMES.has(id)) {
      throw new Error(`${ctx}: invalid recommendedConnector "${String(id)}".`);
    }
    if (connectorSet.has(id)) throw new Error(`${ctx}: duplicate recommendedConnector "${id}".`);
    connectorSet.add(id);
    recommendedConnectors.push(id);
  }

  if (!Array.isArray(raw.recommendedSkills) || raw.recommendedSkills.length > 12) {
    throw new Error(`${ctx}: recommendedSkills must be an array of at most 12 slugs.`);
  }
  const skillSet = new Set<string>();
  const recommendedSkills: string[] = [];
  for (const slug of raw.recommendedSkills) {
    if (typeof slug !== "string" || !SKILL_SLUG_RE.test(slug)) {
      throw new Error(`${ctx}: invalid recommendedSkill "${String(slug)}".`);
    }
    if (skillSet.has(slug)) throw new Error(`${ctx}: duplicate recommendedSkill "${slug}".`);
    skillSet.add(slug);
    recommendedSkills.push(slug);
  }

  // Author
  if (!isRecord(raw.author) || typeof raw.author.name !== "string" || raw.author.name.trim().length < 1 || raw.author.name.length > 80) {
    throw new Error(`${ctx}: author.name is required.`);
  }
  let handle: string | undefined;
  if (raw.author.handle !== undefined) {
    if (typeof raw.author.handle !== "string" || !HANDLE_RE.test(raw.author.handle)) {
      throw new Error(`${ctx}: invalid author.handle.`);
    }
    handle = raw.author.handle;
  }
  const url = raw.author.url !== undefined ? assertSafeCatalogHttpsUrl(raw.author.url, `${ctx}.author.url`) : undefined;
  const tags = raw.tags !== undefined ? parseTags(raw.tags, `${ctx}.tags`, 0) : undefined;

  return {
    schemaVersion: CATALOG_TEMPLATE_SCHEMA_VERSION,
    id: raw.id,
    name: raw.name.trim(),
    tagline: raw.tagline.trim(),
    category: raw.category as CatalogTemplateCategory,
    avatar: {
      kind,
      preset,
      color,
      ...(material ? { material } : {}),
    },
    instructions,
    starterPrompts: prompts,
    ...(routines && routines.length > 0 ? { routines } : {}),
    recommendedConnectors,
    recommendedSkills,
    author: {
      name: raw.author.name.trim(),
      ...(handle ? { handle } : {}),
      ...(url ? { url } : {}),
    },
    ...(tags && tags.length > 0 ? { tags } : {}),
  };
}

export function parseCatalogIndex(raw: unknown): CatalogIndex {
  if (!isRecord(raw)) throw new Error("Catalog index must be a JSON object.");
  if (raw.schemaVersion !== CATALOG_INDEX_SCHEMA_VERSION) {
    throw new Error(`Catalog index schemaVersion must be "${CATALOG_INDEX_SCHEMA_VERSION}".`);
  }
  if (typeof raw.catalogRepo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw.catalogRepo)) {
    throw new Error("Catalog index catalogRepo must be an owner/repo slug.");
  }
  if (!Array.isArray(raw.connectors)) throw new Error("Catalog index connectors must be an array.");
  if (!Array.isArray(raw.templates)) throw new Error("Catalog index templates must be an array.");

  const connectorIds = new Set<string>();
  const connectors = raw.connectors.map((entry) => {
    const connector = parseCatalogConnector(entry);
    if (connectorIds.has(connector.id)) throw new Error(`Duplicate connector id "${connector.id}".`);
    connectorIds.add(connector.id);
    return connector;
  });

  const templateIds = new Set<string>();
  const templates = raw.templates.map((entry) => {
    const template = parseCatalogTemplate(entry);
    if (templateIds.has(template.id)) throw new Error(`Duplicate template id "${template.id}".`);
    templateIds.add(template.id);
    return template;
  });

  const officialConnectors = connectors.filter((c) => c.trustTier === "official-http-oauth").length;
  const communityConnectors = connectors.filter((c) => c.trustTier === "community-stdio").length;
  const connectorCategories = CONNECTOR_CATEGORIES.filter((cat) => connectors.some((c) => c.category === cat));

  return {
    schemaVersion: CATALOG_INDEX_SCHEMA_VERSION,
    catalogRepo: raw.catalogRepo,
    counts: {
      connectors: connectors.length,
      officialConnectors,
      communityConnectors,
      templates: templates.length,
    },
    categories: {
      connectors: connectorCategories,
      templates: [...TEMPLATE_CATEGORIES],
    },
    connectors,
    templates,
  };
}

/** The HTTPS URL to show a connector's brand icon from: its `iconUrl`, else its repo `icon` on the catalog's raw host. */
export function connectorIconUrl(connector: Pick<CatalogConnector, "icon" | "iconUrl">): string | undefined {
  if (connector.iconUrl && isSafeCatalogHttpsUrl(connector.iconUrl)) return connector.iconUrl;
  if (connector.icon && CONNECTOR_ICON_PATH_RE.test(connector.icon)) return CATALOG_RAW_BASE + connector.icon;
  return undefined;
}

export function safeParseCatalogIndex(raw: unknown): { ok: true; value: CatalogIndex } | { ok: false; error: string } {
  try {
    return { ok: true, value: parseCatalogIndex(raw) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Converts a catalog template's avatar preset into Threebot's native Avatar props (safe offline). */
export function templateAvatarToBotShape(avatar: CatalogAvatarPreset): {
  shape: string;
  color: string;
  material?: AvatarMaterialName;
} {
  const color = isAvatarColor(avatar.color) ? avatar.color : "teal";
  const material = avatar.material ? avatarMaterial(avatar.material) : undefined;
  if (avatar.kind === "object" && OBJECT_PRESET_SET.has(avatar.preset)) {
    return { shape: `object:${avatar.preset}`, color, ...(material ? { material } : {}) };
  }
  if (avatar.kind === "ball" && BALL_SHAPE_SET.has(avatar.preset)) {
    return { shape: avatar.preset, color, ...(material ? { material } : {}) };
  }
  // Petdex presets gracefully fall back to the colored ball silhouette offline so no unexpected network calls happen.
  return { shape: "ball", color, ...(material ? { material } : {}) };
}

/** Builds a Bot creation payload ready for Threebot's createBot() API from a v2 template. */
export function templateToBotCreatePayload(
  template: CatalogTemplate,
  overrides: { name?: string; section?: string | null; environmentId?: string | null } = {},
): BotCreateFromTemplatePayload {
  const appearance = templateAvatarToBotShape(template.avatar);
  const name = (overrides.name ?? template.name).trim() || template.name;
  return {
    name,
    label: template.tagline,
    instructions: composeTemplateInstructions(template.instructions),
    shape: appearance.shape,
    color: appearance.color,
    ...(appearance.material ? { material: appearance.material } : {}),
    ...(overrides.section !== undefined ? { section: overrides.section } : {}),
    ...(overrides.environmentId !== undefined ? { environmentId: overrides.environmentId } : {}),
  };
}

/** Slugifies a display name into a valid template id (`^[a-z][a-z0-9-]{1,62}$`). */
export function slugifyTemplateId(value: string): string {
  const cleaned = value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 62);
  if (/^[a-z][a-z0-9-]{1,62}$/.test(cleaned)) return cleaned;
  if (/^[0-9]/.test(cleaned)) return `bot-${cleaned}`.slice(0, 62);
  return "custom-bot";
}

/** High-confidence client/shared secret redaction so exported .threebot.json templates never leak tokens. */
export function redactTemplateText(text: string): { text: string; redacted: boolean } {
  const secretToken = /-----BEGIN (?:[A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END (?:[A-Z ]*PRIVATE KEY)-----|\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g;
  let redacted = false;
  // Shorter tokens count here than in chat text; everything else is the shared rules.
  const shared = redactSecrets(text.replace(secretToken, () => { redacted = true; return "[REDACTED]"; }));
  return { text: shared.text, redacted: redacted || shared.redacted };
}

/** Extracts does/doesNot/style from a Bot's composed markdown AGENTS.md if structured fields weren't passed separately. */
export function parseComposedInstructions(markdown: string): Partial<CatalogTemplateInstructions> {
  const grab = (heading: RegExp) => {
    const match = heading.exec(markdown);
    if (!match) return "";
    const after = markdown.slice(match.index + match[0].length);
    const next = /\n##\s+/.exec(after);
    return (next ? after.slice(0, next.index) : after).trim();
  };
  return {
    does: grab(/^##\s+What this Bot does\s*\n/im),
    doesNot: grab(/^##\s+What this Bot doesn['’]t do\s*\n/im),
    style: grab(/^##\s+How this Bot talks\s*\n/im),
  };
}

/** Converts a Bot into a strictly validated, secret-redacted `threebot-template-v2` object (.threebot.json). */
export function exportBotAsTemplate(input: ExportBotTemplateInput): { template: CatalogTemplate; redacted: boolean } {
  let redacted = false;
  const clean = (value: string) => {
    const result = redactTemplateText(value);
    if (result.redacted) redacted = true;
    return result.text.trim();
  };

  const name = clean(input.name || "Custom Bot").slice(0, 80) || "Custom Bot";
  const id = input.id && TEMPLATE_ID_RE.test(input.id) ? input.id : slugifyTemplateId(name);
  const rawTagline = clean(input.tagline || input.label || `Specialized ${name} assistant for Threebot`);
  const tagline = (rawTagline.length >= 6 ? rawTagline : `${rawTagline} assistant`).slice(0, 140);
  const category: CatalogTemplateCategory = input.category && TEMPLATE_CATEGORY_SET.has(input.category)
    ? input.category
    : "Engineering";

  const parsedMd = input.instructions ? parseComposedInstructions(input.instructions) : {};
  const rawDoes = clean(input.does || parsedMd.does || input.instructions || `Assist with ${name} workflows accurately and concisely.`);
  const rawDoesNot = clean(input.doesNot || parsedMd.doesNot || "Do not make destructive, irreversible, or external changes without explicit user approval.");
  const rawStyle = clean(input.style || parsedMd.style || "Direct, clear, and concise.");

  const does = rawDoes.length >= 10 ? rawDoes.slice(0, 6000) : `${rawDoes} Always verify facts before answering.`.slice(0, 6000);
  const doesNot = rawDoesNot.length >= 10 ? rawDoesNot.slice(0, 4000) : `${rawDoesNot} Never act without explicit approval.`.slice(0, 4000);
  const style = rawStyle.length >= 4 ? rawStyle.slice(0, 1000) : "Clear, concise, helpful.";

  // Derive avatar preset from Bot shape/color/material
  let avatar: CatalogAvatarPreset;
  const color = isAvatarColor(input.color) ? input.color : "teal";
  const material = input.material ? avatarMaterial(input.material) : undefined;
  if (input.petdexPreset && PRESET_SLUG_RE.test(input.petdexPreset)) {
    avatar = { kind: "petdex", preset: input.petdexPreset, color, ...(material ? { material } : {}) };
  } else if (typeof input.shape === "string" && input.shape.startsWith("object:") && OBJECT_PRESET_SET.has(input.shape.slice(7))) {
    avatar = { kind: "object", preset: input.shape.slice(7), color, ...(material ? { material } : {}) };
  } else if (typeof input.shape === "string" && BALL_SHAPE_SET.has(input.shape)) {
    avatar = { kind: "ball", preset: input.shape, color, ...(material ? { material } : {}) };
  } else {
    avatar = { kind: "ball", preset: "ball", color, ...(material ? { material } : {}) };
  }

  const defaults: [string, string, string] = [
    `Walk me through your current status and highest-priority next steps for ${name}.`,
    `Review the latest changes or open items and highlight anything blocking progress.`,
    `Draft a concise, actionable summary I can review before taking action.`,
  ];
  const suppliedPrompts = (input.starterPrompts ?? []).map(clean).filter((p) => p.length >= 8).slice(0, 3);
  const starterPrompts: [string, string, string] = [
    (suppliedPrompts[0] ?? defaults[0]).slice(0, 280),
    (suppliedPrompts[1] ?? defaults[1]).slice(0, 280),
    (suppliedPrompts[2] ?? defaults[2]).slice(0, 280),
  ];

  const routines = input.routines?.map((routine) => ({
    title: clean(routine.title).slice(0, 80),
    schedule: clean(routine.schedule).slice(0, 100),
    prompt: clean(routine.prompt).slice(0, 2000),
    ...(routine.gateScript ? { gateScript: clean(routine.gateScript).slice(0, 600) } : {}),
    ...(routine.gateTimeoutSeconds !== undefined ? { gateTimeoutSeconds: routine.gateTimeoutSeconds } : {}),
  }));

  const recommendedConnectors = [...new Set((input.recommendedConnectors ?? []).filter((c) => CONNECTOR_ID_RE.test(c) && !RESERVED_SERVER_NAMES.has(c)))].slice(0, 12);
  const recommendedSkills = [...new Set((input.recommendedSkills ?? []).filter((s) => SKILL_SLUG_RE.test(s)))].slice(0, 12);

  const authorName = clean(input.author?.name || "Threebot Community").slice(0, 80) || "Threebot Community";
  const authorHandle = input.author?.handle && HANDLE_RE.test(input.author.handle.trim()) ? input.author.handle.trim() : undefined;
  const authorUrl = input.author?.url && isSafeCatalogHttpsUrl(input.author.url.trim()) ? input.author.url.trim() : undefined;

  const tags = input.tags
    ? [...new Set(input.tags.map((t) => t.toLowerCase().trim()).filter((t) => TAG_RE.test(t)))].slice(0, 10)
    : undefined;

  const candidate: CatalogTemplate = {
    schemaVersion: CATALOG_TEMPLATE_SCHEMA_VERSION,
    id,
    name,
    tagline,
    category,
    avatar,
    instructions: { does, doesNot, style },
    starterPrompts,
    ...(routines && routines.length > 0 ? { routines } : {}),
    recommendedConnectors,
    recommendedSkills,
    author: {
      name: authorName,
      ...(authorHandle ? { handle: authorHandle } : {}),
      ...(authorUrl ? { url: authorUrl } : {}),
    },
    ...(tags && tags.length > 0 ? { tags } : {}),
  };

  return { template: parseCatalogTemplate(candidate), redacted };
}

/**
 * Builds a pre-filled GitHub new-file / PR URL to contribute a template directly to `swk-tools/threebot-catalog`.
 */
export function buildCatalogPrUrl(
  template: CatalogTemplate,
  options: { repo?: string; branch?: string } = {},
): string {
  const validated = parseCatalogTemplate(template);
  const repo = options.repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repo) ? options.repo : CATALOG_REPO;
  const branch = options.branch && /^[A-Za-z0-9._/-]{1,64}$/.test(options.branch) ? options.branch : "main";
  const filename = `templates/${validated.id}.json`;
  const json = `${JSON.stringify(validated, null, 2)}\n`;
  const message = `feat(templates): add ${validated.name} (${validated.id})`;
  const description = `Contributed via Threebot Share as Template.\n\n- Category: ${validated.category}\n- Schema: ${validated.schemaVersion}\n- Connectors: ${validated.recommendedConnectors.join(", ") || "none"}`;
  const params = new URLSearchParams({
    filename,
    value: json,
    message,
    description,
  });
  return `https://github.com/${repo}/new/${branch}?${params.toString()}`;
}

let cachedFallback: CatalogIndex | null = null;

/** Returns the validated bundled offline catalog snapshot (zero network dependency). */
export function getBundledCatalogFallback(): CatalogIndex {
  if (!cachedFallback) cachedFallback = parseCatalogIndex(fallbackCatalogRaw);
  return cachedFallback;
}
