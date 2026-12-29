// The bundled Mac gateway has an optional, separate HTTPS listener. The parent controls
// it over stdin. Never expose the normal (possibly passwordless) loopback listener.
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import { createServer } from "node:https";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";

export const privateIPv4 = (ip: string) => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
export function acceptsPeer(req: Pick<IncomingMessage, "socket" | "headers">, host: string): boolean {
  const { headers, socket } = req;
  return privateIPv4(socket.remoteAddress ?? "") && headers.host?.toLowerCase() === host
    && (!headers.origin || headers.origin === `https://${host}`) && headers["sec-fetch-site"] !== "cross-site";
}

/** Hands a WebSocket upgrade that `allow` accepts to the gateway's own server. */
export function forwardUpgrades(listener: Pick<Server, "on">, allow: (req: IncomingMessage) => Promise<boolean>, server: Pick<Server, "emit">) {
  listener.on("upgrade", async (req, socket, head) => {
    // Node takes its own error listener off an upgraded socket: a phone that resets it during the check would stop the gateway.
    socket.on("error", () => socket.destroy());
    const allowed = await allow(req).catch(() => false);
    if (allowed && !socket.destroyed) server.emit("upgrade", req, socket, head);
    else socket.destroy();
  });
}

function identity(home: string, name: string) {
  const dir = join(home, "mac-wifi");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyFile = join(dir, "host.key"), certFile = join(dir, "host.pem");
  if (!existsSync(keyFile) || !existsSync(certFile) ||
      Date.parse(new X509Certificate(readFileSync(certFile)).validTo) <= Date.now()) {
    // This certificate is only trusted after scanning its SHA-256 digest on the Mac.
    const config = join(dir, "openssl.cnf");
    writeFileSync(config, `[req]\nprompt=no\ndistinguished_name=subject\nx509_extensions=ext\n[subject]\nCN=${name}\n[ext]\nsubjectAltName=DNS:${name}\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`);
    execFileSync("/usr/bin/openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-x509", "-sha256",
      "-days", "365", "-keyout", keyFile, "-out", certFile, "-config", config], { stdio: "ignore" });
    chmodSync(keyFile, 0o600);
  }
  return { key: readFileSync(keyFile), cert: readFileSync(certFile) };
}

export function macHostControl(server: Server, home: string, passwordRequired: () => Promise<boolean>, stop: () => void, commands: Readable = process.stdin) {
  const file = join(home, `wifi-${process.pid}.json`);
  const report = (state: object) => {
    writeFileSync(file + ".tmp", JSON.stringify(state), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  };
  let listener: ReturnType<typeof createServer> | undefined;
  let active: { address: string; host: string; url: string } | undefined;
  const connections = new Set<Socket>();
  function close() {
    listener?.close();
    listener = undefined;
    active = undefined;
    for (const socket of connections) socket.destroy();
    connections.clear();
  }
  async function enable() {
    if (!(await passwordRequired())) throw new Error("Set a Threebot password in Settings → Remote access first.");
    const address = Object.entries(networkInterfaces()).filter(([name]) => /^en\d+$/.test(name))
      .flatMap(([, addresses]) => addresses ?? []).find(i => i.family === "IPv4" && privateIPv4(i.address))?.address;
    if (!address) throw new Error("Join a private Wi-Fi or Ethernet network first.");
    const name = execFileSync("/usr/sbin/scutil", ["--get", "LocalHostName"], { encoding: "utf8" }).trim().toLowerCase();
    if (!/^[a-z0-9-]{1,63}$/.test(name)) throw new Error("Set a local hostname in System Settings → Sharing.");
    const host = name + ".local:3788";
    // A repeat scan must recheck the password and current network without interrupting
    // phones that are already connected to a healthy listener.
    if (listener?.listening && active?.address === address && active.host === host) {
      report({ url: active.url });
      return;
    }
    close();
    const credentials = identity(home, name + ".local");
    const pin = new X509Certificate(credentials.cert).fingerprint256.replaceAll(":", "").toLowerCase();
    const https = createServer({ ...credentials, minVersion: "TLSv1.2" });
    listener = https;
    https.on("connection", (socket) => {
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    });
    async function allow(req: IncomingMessage) {
      if (listener !== https || !acceptsPeer(req, host)) return false;
      if (!(await passwordRequired().catch(() => false))) {
        if (listener === https) { close(); report({ off: true }); }
        return false;
      }
      // This is a direct client. Never trust proxy metadata supplied by it.
      for (const key of Object.keys(req.headers)) {
        if (/^(forwarded$|x-forwarded-|cf-|tailscale-|x-real-ip$)/.test(key)) delete req.headers[key];
      }
      req.headers["x-forwarded-proto"] = "https";
      return listener === https;
    }
    https.on("request", async (req, res) => {
      if (await allow(req)) server.emit("request", req, res);
      else res.writeHead(403).end();
    });
    forwardUpgrades(https, allow, server);
    await new Promise<void>((resolve, reject) => {
      https.once("error", reject);
      https.listen(3788, address, resolve);
    });
    active = { address, host, url: `https://${host}/#threebot-pin=${pin}` };
    report({ url: active.url });
  }
  const input = createInterface({ input: commands });
  input.once("close", stop);
  let pending = Promise.resolve();
  input.on("line", command => {
    pending = pending.then(async () => {
      if (command === "wifi-on") await enable();
      else { close(); report({ off: true }); }
    }).catch(error => { close(); report({ error: String(error.message) }); });
  });
  return close;
}
