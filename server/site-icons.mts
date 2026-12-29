// Fetches a website's own icon so the Vault and Connect apps can show real logos.
// The gateway asks the site itself, so no icon service learns which sites you have logins for.
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import sharp from "sharp";
import { isPublicAddress } from "./ip-address.mts";
export { isPublicAddress } from "./ip-address.mts";

const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_PAGE = 512 * 1024, MAX_ICON = 1024 * 1024, MAX_ICO = 48 * 1024, MAX_HOPS = 3, TIMEOUT = 8000;
const FOUND_FOR = 30 * 864e5, MISSING_FOR = 864e5, UNSURE_FOR = 5 * 60_000;
const RASTER = /^image\/(png|jpeg|webp|gif|avif)\b/, ICO = /^image\/(x-icon|vnd\.microsoft\.icon)\b/, SVG = /^image\/svg\+xml\b/;

export const normalizeDomain = (value: unknown) => {
  const domain = String(value ?? "").trim().toLowerCase().replace(/\.$/, "");
  return DOMAIN.test(domain) ? domain : null;
};

async function readLimited(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel().catch(() => {}); break; }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Candidates from a page's <link> tags, best first. */
export function iconLinks(html: string, base: string | URL) {
  const found: { url: URL; score: number }[] = [];
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = /\brel\s*=\s*["']?([^"'>]+)/i.exec(tag)?.[1]?.toLowerCase() ?? "";
    const href = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1];
    if (!href || !/\bicon\b|apple-touch-icon/.test(rel)) continue;
    const sizes = /\bsizes\s*=\s*["']?(\d+)/i.exec(tag)?.[1];
    const score = /\.svg(\?|$)/i.test(href) ? 512 : sizes ? Number(sizes) : rel.includes("apple-touch-icon") ? 180 : 32;
    try { found.push({ url: new URL(href.replaceAll("&amp;", "&"), base), score }); } catch { /* a broken link is not a logo */ }
  }
  return found.sort((a, b) => b.score - a.score).map((item) => item.url);
}

export interface SiteIcon { type: string; bytes: Buffer }
type Fetcher = (url: URL, init: RequestInit) => Promise<Response>;
type Resolver = (hostname: string, options: { all: true }) => Promise<{ address: string; family?: number }[]>;

/** An .ico file starts with its reserved word and type 1 (icon); anything else named .ico is not one. */
const isIco = (bytes: Buffer) => bytes.length >= 6 && bytes.readUInt16LE(0) === 0 && bytes.readUInt16LE(2) === 1 && bytes.readUInt16LE(4) > 0;

/**
 * A GET that connects only to the public address it checked. The name is resolved once, inside the
 * connection, and every answer must be public: a name that changes its answer between a check and the
 * connection (DNS rebinding) can't steer the request into the local network. No cookies, no credentials.
 */
export function pinnedFetch(resolve: Resolver = lookup): Fetcher {
  return (url, init) => new Promise((done, fail) => {
    // An address in the URL is connected to without any lookup, so only names are fetched.
    if (net.isIP(url.hostname.replace(/^\[|\]$/g, ""))) return fail(new Error(`${url.hostname} is not a public address name`));
    const request = https.request(url, {
      method: "GET", headers: init.headers as Record<string, string>, signal: init.signal ?? undefined, agent: false,
      lookup: (hostname, options, callback) => {
        resolve(hostname, { all: true }).then((addresses) => {
          if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) throw new Error(`${hostname} is not a public address`);
          const all = addresses.map(({ address }) => ({ address, family: address.includes(":") ? 6 : 4 }));
          if ((options as { all?: boolean }).all) (callback as unknown as (error: null, addresses: typeof all) => void)(null, all);
          else callback(null, all[0].address, all[0].family);
        }).catch((error: Error) => callback(Object.assign(error, { code: "ENOTFOUND" }), "", 4));
      },
    }, (response) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      const status = response.statusCode ?? 502;
      const empty = status === 204 || status === 205 || status === 304;
      if (empty) response.resume();
      // A status a Response can't hold (a server answering 999) is a failed request, not a crash.
      try { done(new Response(empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, headers })); } catch (error) { response.destroy(); fail(error); }
    });
    request.on("error", fail);
    request.end();
  });
}

/** Found and missing answers kept in memory too, so a busy page never waits on the disk. */
const MEMORY_LIMIT = 500;

export function createSiteIcons({ dir, fetcher, resolve = lookup, now = Date.now }: { dir: string; fetcher?: Fetcher; resolve?: Resolver; now?: () => number }) {
  const request = fetcher ?? pinnedFetch(resolve);
  const running = new Map<string, Promise<SiteIcon | null>>();
  const memory = new Map<string, { until: number; icon: SiteIcon | null }>();
  const remember = (domain: string, until: number, icon: SiteIcon | null) => {
    memory.delete(domain);
    memory.set(domain, { until, icon });
    if (memory.size > MEMORY_LIMIT) memory.delete(memory.keys().next().value!);
  };

  async function fetchPublic(start: string | URL, limit: number) {
    let url = new URL(start);
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || !normalizeDomain(url.hostname)) return null;
      const addresses = await resolve(url.hostname, { all: true }).catch(() => []);
      if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) return null;
      const response = await request(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT), headers: { accept: "text/html,image/*;q=0.9,*/*;q=0.5", "user-agent": "Threebot (site icon)" } });
      // A response not read for its icon is cancelled, so its connection doesn't stay open.
      const discard = () => response.body?.cancel().catch(() => {});
      if (response.status >= 300 && response.status < 400) {
        await discard();
        const next = response.headers.get("location");
        if (!next) return null;
        url = new URL(next, url);
        continue;
      }
      if (!response.ok) { await discard(); return null; }
      return { url, type: (response.headers.get("content-type") ?? "").toLowerCase(), bytes: await readLimited(response, limit) };
    }
    return null;
  }

  async function toIcon({ url, type, bytes }: { url: URL; type: string; bytes: Buffer }): Promise<SiteIcon | null> {
    if (!bytes.length) return null;
    const untypedIco = url.pathname.endsWith(".ico") && (!type || type.startsWith("application/octet-stream"));
    if (!ICO.test(type) && !untypedIco && !RASTER.test(type) && !SVG.test(type)) return null;
    // Only an .ico's own bytes are passed on as they are; whatever else a server calls an image (a PNG served
    // as .ico, say) is decoded and re-encoded, so nothing else from the site reaches the browser, SVG scripts included.
    // One too big for a page to show (a data URL is kept under 64 KB) gives way to the site's next icon.
    if (isIco(bytes)) return bytes.length <= MAX_ICO ? { type: "image/x-icon", bytes } : null;
    const png = await sharp(bytes, { limitInputPixels: 16e6 }).resize(96, 96, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer().catch(() => null);
    return png && { type: "image/png", bytes: png };
  }

  async function findSite(domain: string): Promise<{ icon?: SiteIcon; unsure?: boolean }> {
    // A slow or unreachable site isn't a site without a logo, so only an answer gets remembered.
    let unsure = false;
    const attempt = <T,>(run: () => Promise<T>) => run().catch(() => { unsure = true; return null; });
    const page = await attempt(() => fetchPublic(`https://${domain}/`, MAX_PAGE));
    const links = page && /html/.test(page.type) ? iconLinks(page.bytes.toString("utf8"), page.url) : [];
    const base = page?.url ?? `https://${domain}/`;
    const fallbacks = ["/favicon.ico", "/favicon.svg", "/favicon.png"].map((file) => new URL(file, base));
    const tried = new Set<string>();
    for (const url of [...links.slice(0, 4), ...fallbacks]) {
      if (tried.has(url.href)) continue;
      tried.add(url.href);
      const icon = await attempt(() => fetchPublic(url, MAX_ICON).then((result) => result && toIcon(result)));
      if (icon) return { icon };
    }
    return { unsure };
  }

  const expiry = (at: number, icon: SiteIcon | null) => at + (icon ? FOUND_FOR : MISSING_FOR);

  /** One icon by `key` (a domain, or `image:` and an address): from memory, the disk, or `find`, and remembered. */
  async function load(domain: string, find: () => Promise<{ icon?: SiteIcon; unsure?: boolean }>): Promise<SiteIcon | null> {
    const key = createHash("sha256").update(domain).digest("hex").slice(0, 32);
    const file = path.join(dir, `${key}.json`);
    const cached = await stat(file).then(async (info) => ({ info, entry: JSON.parse(await readFile(file, "utf8")) })).catch(() => null);
    if (cached) {
      const icon: SiteIcon | null = cached.entry.type ? { type: cached.entry.type, bytes: Buffer.from(cached.entry.data, "base64") } : null;
      if (now() < expiry(cached.info.mtimeMs, icon)) { remember(domain, expiry(cached.info.mtimeMs, icon), icon); return icon; }
    }
    const { icon = null, unsure } = await find();
    // A site that didn't answer is asked again, but not on every page load: only after a few minutes.
    remember(domain, icon || !unsure ? expiry(now(), icon) : now() + UNSURE_FOR, icon);
    if (icon || !unsure) {
      await mkdir(dir, { recursive: true });
      await writeFile(file, JSON.stringify(icon ? { type: icon.type, data: icon.bytes.toString("base64") } : {}));
    }
    return icon;
  }

  const once = (key: string, find: () => Promise<{ icon?: SiteIcon; unsure?: boolean }>) => {
    const known = memory.get(key);
    if (known && now() < known.until) return Promise.resolve(known.icon);
    if (!running.has(key)) running.set(key, load(key, find).finally(() => running.delete(key)));
    return running.get(key)!;
  };

  return {
    /** A site's own icon, by its domain. */
    get(value: unknown): Promise<SiteIcon | null> {
      const domain = normalizeDomain(value);
      return domain ? once(domain, () => findSite(domain)) : Promise.resolve(null);
    },
    /** The image at a known public HTTPS address, as a product's own icon. */
    image(address: string): Promise<SiteIcon | null> {
      let url: URL;
      try { url = new URL(address); } catch { return Promise.resolve(null); }
      if (url.protocol !== "https:" || !normalizeDomain(url.hostname)) return Promise.resolve(null);
      return once(`image:${url.href}`, async () => {
        try { const icon = await fetchPublic(url, MAX_ICON).then((result) => result && toIcon(result)); return icon ? { icon } : {}; }
        catch { return { unsure: true }; }
      });
    },
  };
}
