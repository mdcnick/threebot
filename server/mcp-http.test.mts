import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import test from "node:test";
import { handleMcpHttp, parseMcpAllowedIps } from "./vault-mcp.mts";

const bridge = "192.0.2.1";
const scoped = randomUUID();
const legacy = randomUUID();

async function request(remoteAddress: string, allowedIps?: ReadonlySet<string>, headers: Record<string, string> = {}) {
  const req = {
    method: "POST", socket: { remoteAddress },
    headers: { authorization: `Bearer ${scoped}`, ...headers },
  } as IncomingMessage;
  let status = 0;
  const res = { writeHead(code: number) { status = code; }, end() {} } as ServerResponse;
  await handleMcpHttp(req, res, {
    allowedIps,
    async resolveAuth(value) {
      if (value === legacy) return { botSlug: null, legacy: true };
      return value === scoped ? { botSlug: "demo", legacy: false } : null;
    },
    async readBody() { return { id: 1, method: "ping" }; },
    tools: {
      async handleRpc(message, auth) {
        assert.equal(auth?.botSlug, "demo");
        return { jsonrpc: "2.0", id: message.id, result: {} };
      },
    },
  });
  return status;
}

test("only the three loopback forms work by default", async () => {
  for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    assert.equal(await request(ip), 200);
  }
  for (const ip of [bridge, "127.0.0.2", "::ffff:127.0.0.2", ""]) {
    assert.equal(await request(ip), 403);
  }
});

test("the allowlist matches exact IPv4, mapped IPv4, and IPv6 addresses", async () => {
  const parsed = parseMcpAllowedIps(`2001:db8::1, ${bridge}, 192.0.2.0/24, *,`);
  assert.deepEqual(parsed.ignored, ["192.0.2.0/24", "*"]);
  const ips = parsed.ips;
  assert.equal(await request(bridge, ips), 200);
  assert.equal(await request(`::ffff:${bridge}`, ips), 200);
  assert.equal(await request(bridge, parseMcpAllowedIps(`::ffff:${bridge}`).ips), 200);
  assert.equal(await request("2001:0db8::1", ips), 200);
  assert.equal(await request("192.0.2.10", ips), 403);
  assert.equal(await request("", ips), 403);
  assert.equal(await request("::1", ips), 200);
});

test("proxy headers block even trusted peers", async () => {
  for (const name of ["x-forwarded-for", "cf-ray", "cf-connecting-ip", "cf-access-jwt-assertion"]) {
    assert.equal(await request(bridge, parseMcpAllowedIps(bridge).ips, { [name]: "present" }), 403);
    assert.equal(await request("127.0.0.1", undefined, { [name]: "" }), 403);
  }
});

test("a listed peer needs a per-bot bearer", async () => {
  for (const authorization of ["", `Bearer ${randomUUID()}`, `Bearer ${legacy}`]) {
    assert.equal(await request(bridge, parseMcpAllowedIps(bridge).ips, { authorization }), 401);
  }
});
