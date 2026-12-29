// Requests nobody signed in for must never stop the gateway: every Bot, room and routine runs behind this one process.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stopChild } from "../scripts/fixture-gateway.mts";

async function boot(t: { after(fn: () => unknown): void }) {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-crash-"));
  await mkdir(path.join(root, "dist"));
  await writeFile(path.join(root, "dist/index.html"), "APP");
  const child: ChildProcess = spawn(process.execPath, [fileURLToPath(new URL("./gateway.mts", import.meta.url))], {
    env: {
      PATH: process.env.PATH, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      CODEX_HOME: path.join(root, "codex"), THREEBOT_HOME: root, BOTS_ROOT: path.join(root, "bots"), STATIC_DIR: path.join(root, "dist"),
      HOST: "127.0.0.1", PORT: "0", T3_URL: "http://127.0.0.1:1", THREEBOT_REMOTE_ONLY: "1", BOT_MCP_TOKEN: "fixture-only",
      VAULT_FILE: path.join(root, "vault.enc"), VAULT_KEY_FILE: path.join(root, "vault-key"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => { await stopChild(child); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  let log = "", errors = "";
  child.stderr!.on("data", (data) => { errors += data; });
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no start: ${log}${errors}`)), 20_000);
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`exited ${code}: ${errors}`)); });
    child.stdout!.on("data", (data) => {
      log += data;
      const match = /bot gateway on http:\/\/[^:]+:(\d+) /.exec(log);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
  });
  const alive = async (after: string) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(child.exitCode, null, `the gateway exited after ${after}: ${errors.slice(-600)}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
  };
  return { port, alive };
}

/** Sends raw bytes, which fetch would normalize, and returns the status line; `reset` drops the connection right away. */
function raw(port: number, text: string, reset = false): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(text, () => { if (reset) setImmediate(() => socket.resetAndDestroy()); });
    });
    let answer = "";
    const timer = setTimeout(() => socket.destroy(), 3_000);
    socket.on("data", (data) => { answer += data; if (answer.includes("\r\n")) socket.destroy(); });
    socket.on("error", () => {});
    socket.on("close", () => { clearTimeout(timer); resolve(answer.split("\r\n")[0]); });
  });
}
const UPGRADE = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";

test("a request for a path that isn't a URL gets a 400 and the gateway keeps running", async (t) => {
  const { port, alive } = await boot(t);
  const status = await raw(port, "GET // HTTP/1.1\r\nHost: localhost\r\n\r\n");
  await alive("GET //");
  assert.match(status, /^HTTP\/1\.1 400 /);
});

test("a WebSocket upgrade for a path that isn't a URL gets a 400 and the gateway keeps running", async (t) => {
  const { port, alive } = await boot(t);
  const status = await raw(port, `GET // HTTP/1.1\r\nHost: localhost\r\n${UPGRADE}\r\n`);
  await alive("an upgrade of //");
  assert.match(status, /^HTTP\/1\.1 400 /);
});

test("a phone that drops its connection while its WebSocket is being authorized doesn't stop the gateway", async (t) => {
  const { port, alive } = await boot(t);
  for (const target of ["/t3/ws", "/api/voice/cloud/live"]) {
    for (let i = 0; i < 40; i++) await raw(port, `GET ${target} HTTP/1.1\r\nHost: localhost\r\n${UPGRADE}\r\n`, true);
    await alive(`dropped upgrades of ${target}`);
  }
});

test("a cookie another app on the same host left with a stray % doesn't break every API call", async (t) => {
  const { port } = await boot(t);
  // Cookies ignore the port, so any dev server on localhost can add one to Threebot's requests.
  const answer = await fetch(`http://127.0.0.1:${port}/api/access`, { headers: { cookie: "discount=100%; other=a%20b" } });
  assert.notEqual(answer.status, 500, await answer.text());
});
