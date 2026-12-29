import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { acceptsPeer, forwardUpgrades, macHostControl, privateIPv4 } from "./mac-wifi.mts";

test("Wi-Fi sharing accepts the advertised host and same-site private network clients only", () => {
  const host = "studio.local:3788";
  const request = (remoteAddress: string, extra: Record<string, string> = {}) =>
    acceptsPeer({ socket: { remoteAddress }, headers: { host, ...extra } } as IncomingMessage, host);
  assert.equal(request("192.168.0.2"), true);
  assert.equal(request("10.2.3.4", { origin: "https://" + host }), true);
  assert.equal(request("10.2.3.4", { origin: "http://" + host }), false);
  assert.equal(request("10.2.3.4", { host: "localhost" }), false);
  assert.equal(request("10.2.3.4", { "sec-fetch-site": "cross-site" }), false);
  assert.equal(request("10.2.3.4", { origin: "https://another.local" }), false);
  for (const address of ["172.16.0.2", "172.31.0.2"]) assert.ok(privateIPv4(address));
  for (const address of ["172.32.0.2", "172.15.0.2", "127.0.0.1", "203.0.113.1", "::1"]) assert.ok(!request(address));
});

test("repeat pairing rechecks password status and replaces a stale Wi-Fi address", async () => {
  const home = mkdtempSync(join(tmpdir(), "threebot-wifi-"));
  const file = join(home, `wifi-${process.pid}.json`);
  const commands = new PassThrough();
  let stopped = false, checks = 0;
  const close = macHostControl(createServer(), home, async () => { checks++; return false; },
    () => { stopped = true; }, commands);
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      writeFileSync(file, JSON.stringify({ url: "https://previous.local:3788/" }));
      commands.write("wifi-on\n");
      await setImmediate();
      const result = JSON.parse(readFileSync(file, "utf8"));
      assert.match(result.error, /password/);
      assert.equal(result.url, undefined);
      assert.equal(checks, attempt);
    }
    commands.end();
    await setImmediate();
    assert.ok(stopped);
  } finally {
    close();
    commands.destroy();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a phone that resets its WebSocket while Wi-Fi sharing checks it doesn't stop the gateway", async () => {
  const listener = createServer(), main = createServer();
  let checking!: () => void;
  const checked = new Promise<void>((resolve) => { checking = resolve; });
  let answer!: (allowed: boolean) => void;
  let forwarded = 0;
  main.on("upgrade", () => { forwarded++; });
  forwardUpgrades(listener, () => new Promise<boolean>((resolve) => { answer = resolve; checking(); }), main);
  const closed = new Promise<void>((resolve) => listener.on("connection", (socket) => socket.once("close", () => resolve())));
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const phone = connect((listener.address() as AddressInfo).port, "127.0.0.1");
  phone.on("error", () => {});
  phone.write("GET /t3/ws HTTP/1.1\r\nHost: studio.local:3788\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  await checked;
  phone.resetAndDestroy();
  // Without a listener for its error, the reset socket throws here and ends the process.
  await closed;
  answer(true);
  await setImmediate();
  assert.equal(forwarded, 0, "a connection that is gone is not handed on");
  listener.close();
});

test("a failed Wi-Fi sharing check refuses the WebSocket instead of stopping the gateway", async () => {
  const listener = createServer(), main = createServer();
  forwardUpgrades(listener, async () => { throw new Error("access.json can't be read"); }, main);
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const phone = connect((listener.address() as AddressInfo).port, "127.0.0.1");
  phone.on("error", () => {});
  phone.write("GET /t3/ws HTTP/1.1\r\nHost: studio.local:3788\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  await new Promise<void>((resolve) => phone.once("close", () => resolve()));
  listener.close();
});
