import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';

export type ExecutorBackend = 'cloud' | 'self-hosted';
/** Where a profile's token comes from; a file path is only read when the profile is used. */
export type ExecutorCredentialSource = { source: 'file'; path: string } | { source: 'environment'; value: string };
interface ExecutorProfileBase {
  organization: string;
  apiUrl: string;
  publicUrl: string;
  mcpUrl: string;
  credential: ExecutorCredentialSource | null;
}
export interface SelfHostedExecutorProfile extends ExecutorProfileBase { kind: 'self-hosted' }
// skippedApps is always set by executorConfiguration(); the HTTP and MCP clients never read it.
export interface CloudExecutorProfile extends ExecutorProfileBase { kind: 'cloud'; skippedApps?: string[] }
export type ExecutorProfile = SelfHostedExecutorProfile | CloudExecutorProfile;
export interface ExecutorConfiguration {
  active: ExecutorBackend;
  profile: ExecutorProfile | null;
  profiles: { cloud: CloudExecutorProfile | null; 'self-hosted': SelfHostedExecutorProfile | null };
}
type Environment = Record<string, string | undefined>;

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

function address(value: string, label: string, { cloud = false, query = false }: { cloud?: boolean; query?: boolean } = {}): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`Invalid ${label}`); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || (!query && url.search) ||
      (cloud && url.protocol !== 'https:')) throw new Error(`Invalid ${label}`);
  return url.href.replace(/\/$/, '');
}

function credential(env: Environment, tokenName: string, fileName: string): ExecutorCredentialSource | null {
  const value = text(env[tokenName]), file = text(env[fileName]);
  if (value && file) throw new Error(`Set only one of ${tokenName} and ${fileName}`);
  return file ? { source: 'file', path: file } : value ? { source: 'environment', value } : null;
}

/** Keep both profiles. Selecting Cloud never turns a failed call into a backup call. */
export function executorConfiguration(env: Environment = process.env): ExecutorConfiguration {
  const active = text(env.EXECUTOR_BACKEND) || 'self-hosted';
  if (!['cloud', 'self-hosted'].includes(active)) throw new Error('Invalid EXECUTOR_BACKEND');
  const legacyUrl = text(env.EXECUTOR_URL);
  const legacyOrg = text(env.EXECUTOR_ORG);
  const selfHosted: SelfHostedExecutorProfile | null = legacyUrl ? {
    kind: 'self-hosted',
    organization: legacyOrg || 'executor',
    apiUrl: address(legacyUrl, 'self-hosted Executor API URL'),
    publicUrl: address(text(env.EXECUTOR_PUBLIC_URL) || legacyUrl, 'self-hosted Executor public URL'),
    mcpUrl: address(text(env.EXECUTOR_MCP_URL) || `${legacyUrl.replace(/\/$/, '')}${legacyOrg ? `/org/${encodeURIComponent(legacyOrg)}` : ''}/mcp`, 'self-hosted Executor MCP URL', { query: true }),
    credential: credential(env, 'EXECUTOR_TOKEN', 'EXECUTOR_TOKEN_FILE'),
  } : null;
  const organization = text(env.EXECUTOR_CLOUD_ORG);
  if (organization.length > 256 || /[\u0000-\u001f]/.test(organization)) throw new Error('Invalid EXECUTOR_CLOUD_ORG');
  if (active === 'cloud' && !organization) throw new Error('EXECUTOR_CLOUD_ORG is required for Cloud');
  const cloud: CloudExecutorProfile | null = organization ? {
    kind: 'cloud', organization,
    apiUrl: address(text(env.EXECUTOR_CLOUD_API_URL) || 'https://app.executor.sh', 'Executor Cloud API URL', { cloud: true }),
    publicUrl: address(text(env.EXECUTOR_CLOUD_PUBLIC_URL) || 'https://app.executor.sh', 'Executor Cloud public URL', { cloud: true }),
    mcpUrl: address(text(env.EXECUTOR_CLOUD_MCP_URL) || `https://mcp.executor.sh/org/${encodeURIComponent(organization)}/mcp`, 'Executor Cloud MCP URL', { cloud: true, query: true }),
    credential: credential(env, 'EXECUTOR_CLOUD_TOKEN', 'EXECUTOR_CLOUD_TOKEN_FILE'),
    skippedApps: text(env.EXECUTOR_SKIPPED_APPS).split(',').map((name) => name.trim()).filter(Boolean),
  } : null;
  if (cloud) {
    const endpoint = new URL(cloud.mcpUrl);
    const route = endpoint.pathname.match(/^\/org\/([^/]+)\/mcp$/);
    if (route && decodeURIComponent(route[1]) !== organization) throw new Error('Executor Cloud MCP organization does not match EXECUTOR_CLOUD_ORG');
    if (!route && endpoint.pathname !== '/mcp') throw new Error('Invalid Executor Cloud MCP route');
  }
  // The check above leaves only the two backend names.
  return { active: active as ExecutorBackend, profile: active === 'cloud' ? cloud : selfHosted, profiles: { cloud, 'self-hosted': selfHosted } };
}

/** How Executor answers its own approval prompts on one MCP connection. */
export type ExecutorElicitationMode = 'model' | 'automatic';

export function executorMcpDefinition(profile: ExecutorProfile | null | undefined, { elicitationMode }: { elicitationMode?: ExecutorElicitationMode } = {}) {
  const value = executorCredential(profile);
  if (!profile || !value) return null;
  let url = profile.mcpUrl;
  if (elicitationMode) {
    const parsed = new URL(url);
    parsed.searchParams.set('elicitation_mode', elicitationMode);
    url = parsed.href.replace(/\/$/, '');
  }
  return { type: 'http', url, headers: {
    Authorization: `Bearer ${value}`,
    ...(profile.kind === 'cloud' ? { 'X-Executor-Organization': profile.organization } : {}),
  } };
}

/** Materialize only the selected credential, keeping an unusable backup harmless. */
export function executorCredential(profile: ExecutorProfile | null | undefined): string {
  if (!profile?.credential) return '';
  if (profile.credential.source === 'environment') return profile.credential.value;
  let descriptor: number | undefined;
  try {
    // Windows has no O_NOFOLLOW, so the link is looked for first.
    if (lstatSync(profile.credential.path).isSymbolicLink()) throw new Error();
    descriptor = openSync(profile.credential.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077)) || stat.size > 16_384) throw new Error();
    const value = readFileSync(descriptor, 'utf8').trim();
    if (!value) throw new Error();
    return value;
  } catch {
    throw Object.assign(new Error('Executor credential is unavailable or its file is not private'), { code: 'ExecutorCredentialUnavailable', status: 503 });
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
}

/** The app receives availability and public identity, never token values or paths. */
export function publicExecutorConfiguration(configuration: ExecutorConfiguration) {
  const profile = configuration.profile;
  const backup = configuration.active === 'cloud' ? configuration.profiles['self-hosted'] : configuration.profiles.cloud;
  return {
    backend: configuration.active,
    configured: Boolean(profile),
    url: profile?.publicUrl ?? null,
    organization: profile?.organization ?? null,
    hasToken: Boolean(profile?.credential),
    backupAvailable: Boolean(backup?.credential),
  };
}
