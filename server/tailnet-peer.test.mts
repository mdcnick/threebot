import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import { test } from "node:test";
import {
  createTailnetPeerVerifier,
  encodeProcIpv4,
  encodeProcIpv6,
  forwardedClientIp,
  isLoopbackIp,
  lookupProcTcpUid,
  parseTailnetProxyUid,
} from "./tailnet-peer.mts";

test("encodeProcIpv4 and encodeProcIpv6 match Linux /proc/net/tcp formats", () => {
  assert.equal(encodeProcIpv4("127.0.0.1", 3781, true), "0100007F:0EC5");
  assert.equal(encodeProcIpv4("::ffff:127.0.0.1", 3781, true), "0100007F:0EC5");
  assert.equal(encodeProcIpv4("127.0.0.1", 3781, false), "7F000001:0EC5");
  assert.equal(encodeProcIpv6("::1", 3781, true), "00000000000000000000000001000000:0EC5");
  assert.equal(encodeProcIpv6("127.0.0.1", 3781, true), "0000000000000000FFFF00000100007F:0EC5");
});

test("lookupProcTcpUid returns the UID for ESTABLISHED non-zero-inode sockets and ignores TIME_WAIT/orphans", () => {
  const table = [
    "  sl  local_address rem_address   st tx_queue:rx_queue tr:tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:C350 0100007F:0EC5 06 00000000:00000000 00:00000000 00000000     0        0 0 1 0",
    "   1: 0100007F:C351 0100007F:0EC5 01 00000000:00000000 00:00000000 00000000     0        0 0 1 0",
    "   2: 0100007F:C352 0100007F:0EC5 01 00000000:00000000 00:00000000 00000000     0        0 98765 1 0",
    "   3: 0100007F:C353 0100007F:0EC5 01 00000000:00000000 00:00000000 00000000  1000        0 98766 1 0",
  ].join("\n");

  assert.equal(lookupProcTcpUid(table, "0100007F:C350", "0100007F:0EC5"), null, "TIME_WAIT ignored");
  assert.equal(lookupProcTcpUid(table, "0100007F:C351", "0100007F:0EC5"), null, "inode 0 orphan ignored");
  assert.equal(lookupProcTcpUid(table, "0100007F:C352", "0100007F:0EC5"), 0, "root tailscaled socket");
  assert.equal(lookupProcTcpUid(table, "0100007F:C353", "0100007F:0EC5"), 1000, "unprivileged local socket");
});

test("forwardedClientIp picks the last hop and rejects loopback or self interface IPs", () => {
  assert.equal(forwardedClientIp("1.2.3.4, 100.64.0.9"), "100.64.0.9");
  assert.equal(forwardedClientIp("::ffff:100.64.0.9"), "100.64.0.9");
  assert.equal(forwardedClientIp(""), "");
  assert.equal(isLoopbackIp("127.0.0.1"), true);
  assert.equal(isLoopbackIp("::1"), true);
  assert.equal(isLoopbackIp("100.64.0.9"), false);

  const verifier = createTailnetPeerVerifier({
    platform: "darwin",
    getLocalIps: () => new Set(["127.0.0.1", "100.64.0.1", "192.168.1.50"]),
  });
  const fakeSocket = {} as net.Socket;
  assert.deepEqual(verifier.verifyPeer({ headers: {}, socket: fakeSocket }), { ok: false, reason: "missing-forwarded-ip" });
  assert.deepEqual(verifier.verifyPeer({ headers: { "x-forwarded-for": "127.0.0.1" }, socket: fakeSocket }), { ok: false, reason: "local-forwarded-ip" });
  assert.deepEqual(verifier.verifyPeer({ headers: { "x-forwarded-for": "100.64.0.1" }, socket: fakeSocket }), { ok: false, reason: "local-forwarded-ip" });
  assert.deepEqual(verifier.verifyPeer({ headers: { "x-forwarded-for": "1.2.3.4, 100.64.0.1" }, socket: fakeSocket }), { ok: false, reason: "local-forwarded-ip" });
  assert.deepEqual(verifier.verifyPeer({ headers: { "x-forwarded-for": "100.64.0.2" }, socket: fakeSocket }), { ok: true });
});

test("parseTailnetProxyUid defaults to 0 and accepts numeric UIDs or any", () => {
  assert.equal(parseTailnetProxyUid(undefined), 0);
  assert.equal(parseTailnetProxyUid(""), 0);
  assert.equal(parseTailnetProxyUid("1000"), 1000);
  assert.equal(parseTailnetProxyUid("any"), "any");
  assert.equal(parseTailnetProxyUid("bad"), 0);
});

test("Linux verifier matches a real loopback TCP socket against /proc/net/tcp", { skip: process.platform !== "linux" }, async () => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;

  const acceptedPromise = once(server, "connection") as Promise<[net.Socket]>;
  const client = net.createConnection({ host: "127.0.0.1", port });
  await once(client, "connect");
  const [serverSocket] = await acceptedPromise;

  try {
    const myUid = process.getuid?.() ?? 0;
    const matchVerifier = createTailnetPeerVerifier({
      env: { TAILNET_PROXY_UID: String(myUid) },
      getLocalIps: () => new Set(["127.0.0.1"]),
    });
    assert.deepEqual(matchVerifier.verifyPeer({ headers: { "x-forwarded-for": "100.64.0.99" }, socket: serverSocket }), { ok: true });

    const mismatchVerifier = createTailnetPeerVerifier({
      env: { TAILNET_PROXY_UID: String(myUid + 1) },
      getLocalIps: () => new Set(["127.0.0.1"]),
    });
    assert.deepEqual(
      mismatchVerifier.verifyPeer({ headers: { "x-forwarded-for": "100.64.0.99" }, socket: serverSocket }),
      { ok: false, reason: "peer-uid-mismatch" },
    );
  } finally {
    client.destroy();
    serverSocket.destroy();
    server.close();
  }
});
