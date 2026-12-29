// My Browser (Labs): the Settings routes and the extension's WebSocket.
//   GET    /api/browser-bridge               paired browsers and the pairing code's expiry
//   POST   /api/browser-bridge/pairing-code  a new single-use code
//   DELETE /api/browser-bridge/devices/:id   remove a browser
//   PUT    /api/browser-bridge/devices/:id/bots/:slug  { allowed } let one Bot use one browser, or stop it
//   PUT    /api/browser-bridge/blocked-hosts  { hosts } the whole list of blocked sites
//   WS     /api/browser-bridge/ws            the extension; it signs in with its device token, not a session
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { BROWSER_WS_PATH, MAX_FRAME_BYTES, isExtensionOrigin } from "../../shared/browser-protocol.mts";
import type { BrowserBotRef, BrowserBridge } from "../browser-bridge.mts";
import type { BrowserToolsState } from "../bot-workspace.mts";
import { createRouter, type SendFn } from "./router.mts";

const BASE = "/api/browser-bridge";
const NO_STORE = { "cache-control": "no-store" };

export function createBrowserBridgeRoutes({ bridge, labOn, canLogin, send, requireJson, readBody, botRef, instanceOf, toolsState, syncTools }: {
  bridge: BrowserBridge;
  labOn: () => Promise<boolean>;
  canLogin: (req: IncomingMessage) => boolean;
  send: SendFn;
  requireJson: (req: IncomingMessage) => void;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  botRef: (slug: string) => Promise<BrowserBotRef | null>;
  instanceOf: (slug: string) => string;
  toolsState: (slug: string) => BrowserToolsState | null;
  /** Registers or removes a Bot's My Browser server in T3 Code. */
  syncTools: (slug: string) => Promise<unknown>;
}) {
  // The permission is saved and enforced already; T3 Code can take its time, and `toolsState` says how it went.
  const sync = (slugs: string[]) => {
    for (const slug of slugs) void syncTools(slug).catch((error) => console.error(`my browser: updating ${slug}'s tools failed`, (error as Error).message));
  };
  /** Slugs only, and only of Bots that still are the ones the permission was given to. */
  const view = () => {
    const { devices, ...rest } = bridge.overview();
    const shown = devices.map(({ allowedBots, ...device }) => ({ ...device, allowedBots: allowedBots.filter((bot) => instanceOf(bot.slug) === bot.instance).map((bot) => bot.slug) }));
    const slugs = [...new Set(shown.flatMap((device) => device.allowedBots))];
    return { ...rest, devices: shown, tools: Object.fromEntries(slugs.map((slug) => [slug, toolsState(slug) ?? "pending"])) };
  };
  const router = createRouter();
  router.get(BASE, ({ res }) => send(res, 200, view(), NO_STORE));
  router.post(`${BASE}/pairing-code`, ({ req, res }) => {
    requireJson(req);
    return send(res, 201, bridge.createPairingCode(), NO_STORE);
  });
  router.delete(/^\/api\/browser-bridge\/devices\/([A-Za-z0-9_-]{1,64})$/, async ({ res, match }) => {
    const id = match![1]!;
    let slugs: string[] = [];
    try { slugs = view().devices.find((device) => device.id === id)?.allowedBots ?? []; } catch { /* unreadable: revoking still cuts it off */ }
    // A failed write still cuts the browser off, so its Bots lose the tools either way.
    let revoked: boolean;
    try { revoked = await bridge.revokeDevice(id); } finally { sync(slugs); }
    if (!revoked) return send(res, 404, { error: "not found" }, NO_STORE);
    return send(res, 200, { ok: true }, NO_STORE);
  });
  router.put(/^\/api\/browser-bridge\/devices\/([A-Za-z0-9_-]{1,64})\/bots\/([a-z0-9][a-z0-9-]{0,62})$/, async ({ req, res, match }) => {
    requireJson(req);
    const allowed = (await readBody(req, 1024))?.allowed;
    if (typeof allowed !== "boolean") return send(res, 400, { error: "allowed must be true or false" }, NO_STORE);
    const bot = await botRef(match![2]!);
    if (!bot || !(await bridge.setBotAllowed(match![1]!, bot, allowed))) return send(res, 404, { error: "not found" }, NO_STORE);
    sync([bot.slug]);
    return send(res, 200, view(), NO_STORE);
  });
  router.put(`${BASE}/blocked-hosts`, async ({ req, res }) => {
    requireJson(req);
    const hosts = (await readBody(req, 256 * 1024))?.hosts;
    if (!Array.isArray(hosts) || !hosts.every((host) => typeof host === "string")) return send(res, 400, { error: "hosts must be a list of site names" }, NO_STORE);
    await bridge.setBlockedHosts(hosts);
    return send(res, 200, view(), NO_STORE);
  });

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`)) return false;
    if (!(await labOn())) {
      send(res, 404, { error: "My Browser is a Labs feature that is turned off." }, NO_STORE);
      return true;
    }
    return router.handle(req, res, url);
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on("error", () => {});
    const stop = (status: string) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (!(await labOn())) return stop("404 Not Found");
    // No query string at all, so no token ever lands in a proxy's log.
    if (req.url !== BROWSER_WS_PATH) return stop("400 Bad Request");
    // The Origin only keeps web pages out; the device token is what authenticates.
    const { origin, host = "" } = req.headers;
    if (!isExtensionOrigin(origin) || !canLogin(req)) return stop("403 Forbidden");
    if (bridge.unavailable()) return stop("503 Service Unavailable");
    wss.handleUpgrade(req, socket, head, (ws) => bridge.accept(ws, { origin, host }));
  }

  return { handle, upgrade };
}
