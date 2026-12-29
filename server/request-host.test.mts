import assert from "node:assert/strict";
import { test } from "node:test";
import { hostnameOf, trustedHost, trustedHosts } from "./request-host.mts";

const req = (host?: string) => ({ headers: host === undefined ? {} : { host } });

test("IP addresses and localhost are trusted: DNS rebinding needs a name it controls", () => {
  for (const host of [
    "127.0.0.1:3780",
    "127.0.0.1",
    "[::1]:3780",
    "192.168.1.5:3780",
    "100.101.102.103",
    "localhost:3780",
    "LOCALHOST",
    "app.localhost:3780",
  ]) {
    assert.equal(trustedHost(req(host), new Set()), true, host);
  }
});

test("any other name is refused unless configured", () => {
  for (const host of [
    "evil.example:3780",
    "7f000001.c0a80001.rbndr.us",
    "localhost.evil.example",
    "127.0.0.1.nip.io:3780",
    "mybox.tail1.ts.net",
    ".localhost",
    "evil@localhost:3780",
    "localhost/path",
    "",
    "bad host",
  ]) {
    assert.equal(trustedHost(req(host), new Set()), false, host);
  }
  assert.equal(trustedHost(req(), new Set()), false, "no Host header");
});

test("Tailscale names count only on the tailnet port", () => {
  assert.equal(trustedHost(req("mybox.tail1.ts.net:8444"), new Set(), { tailnet: true }), true);
  assert.equal(trustedHost(req("MyBox.tail1.TS.NET."), new Set(), { tailnet: true }), true);
  assert.equal(trustedHost(req(".ts.net"), new Set(), { tailnet: true }), false);
  assert.equal(trustedHost(req("evil.example"), new Set(), { tailnet: true }), false);
  assert.equal(trustedHost(req("ts.net.evil.example"), new Set(), { tailnet: true }), false);
});

test("configured names come from ALLOWED_HOSTS, ALLOWED_ORIGINS, APP_URL and the machine name", () => {
  const names = trustedHosts(
    { ALLOWED_HOSTS: " Box.lan:3780 , other ", ALLOWED_ORIGINS: "https://bot.example.com, nonsense", APP_URL: "https://app.example.com/x" },
    "mybox",
  );
  assert.deepEqual([...names].sort(), ["app.example.com", "bot.example.com", "box.lan", "mybox", "mybox.local", "other"]);
  assert.equal(trustedHost(req("box.lan:3780"), names), true);
  assert.equal(trustedHost(req("mybox.local:3780"), names), true);
  assert.equal(trustedHost(req("evil.example"), names), false);
  assert.deepEqual([...trustedHosts({}, "")], []);
});

test("hostnameOf drops the port, brackets and trailing dot and rejects malformed hosts", () => {
  assert.equal(hostnameOf("Example.COM.:80"), "example.com");
  assert.equal(hostnameOf("[::1]:3780"), "::1");
  assert.equal(hostnameOf("user@localhost:3780"), "");
  assert.equal(hostnameOf("localhost/x"), "");
  assert.equal(hostnameOf(undefined), "");
  assert.equal(hostnameOf("a b"), "");
});
