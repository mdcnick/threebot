import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { ACCESS_COLD_BACKOFF_MS, ACCESS_KEYS_MAX_STALE_MS, ACCESS_REFRESH_BACKOFF_MS, createAccessVerifier } from "./access.mts";

const team = "example.cloudflareaccess.com";
const aud = "test-aud";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" };
const fetchImpl = async () => ({ ok: true, json: async () => ({ keys: [jwk] }) });
const now = () => 1_800_000_000_000;
const t = Math.floor(now() / 1000);

const b64 = (o: unknown) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
function token(claims: Record<string, unknown>, { kid = "k1", alg = "RS256", key = privateKey }: { kid?: string; alg?: string; key?: KeyObject } = {}) {
  const head = b64({ alg, kid, typ: "JWT" });
  const body = b64({ aud: [aud], iss: `https://${team}`, email: "me@example.com", exp: t + 600, iat: t, nbf: t, ...claims });
  const sig = sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url");
  return `${head}.${body}.${sig}`;
}

const verifier = createAccessVerifier({ teamDomain: team, aud, emails: ["Me@example.com"], fetchImpl, now })!;

test("accepts a valid token for an allowed email", async () => {
  assert.equal(await verifier(token({})), "me@example.com");
});

test("rejects other emails, audiences, issuers and expired tokens", async () => {
  assert.equal(await verifier(token({ email: "someone@else.com" })), null);
  assert.equal(await verifier(token({ aud: ["other-aud"] })), null);
  assert.equal(await verifier(token({ iss: "https://evil.cloudflareaccess.com" })), null);
  assert.equal(await verifier(token({ exp: t - 3600 })), null);
});

test("rejects forged signatures, unknown keys and alg none", async () => {
  assert.equal(await verifier(token({}, { key: other.privateKey })), null);
  assert.equal(await verifier(token({}, { kid: "nope" })), null);
  const [h, b] = token({}).split(".");
  assert.equal(await verifier(`${b64({ alg: "none", kid: "k1" })}.${b}.`), null);
  assert.equal(await verifier(`${h}.${b}.`), null);
  assert.equal(await verifier("garbage"), null);
});

test("is disabled without configuration", () => {
  assert.equal(createAccessVerifier({ teamDomain: "", aud, emails: ["a@b.c"] }), null);
});

// ---------- cert refresh: coalescing, stale-on-error, backoff, fail closed ----------

const second = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk2 = { ...second.publicKey.export({ format: "jwk" }), kid: "k2", alg: "RS256" };
const certs = (...keys: unknown[]) => ({ ok: true, json: async () => ({ keys }) });

/** A scripted certs endpoint and clock: each fetch takes the next answer (a response, or an Error to throw). */
function harness(answers: (ReturnType<typeof certs> | Error | { ok: false; status: number; json(): Promise<unknown> })[]) {
  let clock = now();
  const calls: number[] = [];
  const logs: string[] = [];
  const gates: (() => void)[] = [];
  let gated = false;
  const fetchImpl = async () => {
    calls.push(clock);
    if (gated) await new Promise<void>((resolve) => gates.push(resolve));
    const next = answers.length > 1 ? answers.shift()! : answers[0];
    if (next instanceof Error) throw next;
    return next;
  };
  const verify = createAccessVerifier({ teamDomain: team, aud, emails: ["me@example.com"], fetchImpl, now: () => clock, log: (line) => logs.push(line) })!;
  const at = (ms: number) => Math.floor(ms / 1000);
  const tokenAt = (kid = "k1", key = privateKey) => {
    const head = b64({ alg: "RS256", kid, typ: "JWT" });
    const body = b64({ aud: [aud], iss: `https://${team}`, email: "me@example.com", exp: at(clock) + 600, iat: at(clock), nbf: at(clock) });
    return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url")}`;
  };
  return {
    verify, calls, logs, tokenAt,
    advance(ms: number) { clock += ms; },
    gate() { gated = true; },
    release() { gated = false; for (const open of gates.splice(0)) open(); },
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

test("concurrent requests on a cold start share one certs fetch", async () => {
  const h = harness([certs(jwk)]);
  h.gate();
  const pending = Array.from({ length: 25 }, () => h.verify(h.tokenAt()));
  await settle();
  assert.equal(h.calls.length, 1, "one fetch for every waiting request");
  h.release();
  assert.deepEqual(new Set(await Promise.all(pending)), new Set(["me@example.com"]));
  assert.equal(h.calls.length, 1);
});

test("when the hour is up, requests stampede into one refresh and keep verifying meanwhile", async () => {
  const h = harness([certs(jwk)]);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  h.advance(60 * 60 * 1000 + 1);
  h.gate();
  const results = await Promise.all(Array.from({ length: 25 }, () => h.verify(h.tokenAt())));
  assert.deepEqual(new Set(results), new Set(["me@example.com"]), "answered from the held keys while the refresh runs");
  assert.equal(h.calls.length, 2, "one refresh for all of them");
  h.release();
  await settle();
});

test("a refresh that times out keeps the held keys, logs once and backs off", async () => {
  const h = harness([certs(jwk), timeout()]);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  h.advance(60 * 60 * 1000 + 1);
  for (let i = 0; i < 10; i += 1) {
    assert.equal(await h.verify(h.tokenAt()), "me@example.com", "a Cloudflare blip doesn't sign anyone out");
    await settle();
    h.advance(1000);
  }
  assert.equal(h.calls.length, 2, "no fetch per request during the backoff");
  assert.equal(h.logs.filter((line) => line.includes("could not load certs")).length, 1);
  assert.match(h.logs[0], /using the keys from 60 min ago/);
  // After the backoff it asks again; a success clears the failure.
  h.advance(60 * 1000);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  await settle();
  assert.equal(h.calls.length, 3);
});

test("a 5xx refresh is treated like a timeout, and a recovered refresh is logged", async () => {
  const h = harness([certs(jwk), { ok: false, status: 503, json: async () => ({}) }, certs(jwk, jwk2)]);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  h.advance(60 * 60 * 1000 + 1);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  await settle();
  assert.match(h.logs.join("\n"), /Access certs 503/);
  h.advance(ACCESS_REFRESH_BACKOFF_MS + 1);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  await settle();
  assert.match(h.logs.at(-1)!, /certs loaded again/);
  assert.equal(await h.verify(h.tokenAt("k2", second.privateKey)), "me@example.com", "the refreshed set is in use");
});

test("fails closed with no keys: a cold start whose fetch fails, without hammering the endpoint", async () => {
  const h = harness([timeout(), certs(jwk)]);
  assert.equal(await h.verify(h.tokenAt()), null);
  for (let i = 0; i < 5; i += 1) assert.equal(await h.verify(h.tokenAt()), null);
  assert.equal(h.calls.length, 1, "a failed first load waits out its short backoff");
  h.advance(ACCESS_COLD_BACKOFF_MS + 1);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
});

test("an unknown kid fails closed when its refresh fails, even with good keys held", async () => {
  const h = harness([certs(jwk), timeout()]);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  h.advance(31 * 1000);
  assert.equal(await h.verify(h.tokenAt("k2", second.privateKey)), null);
  assert.equal(h.calls.length, 2);
  // Unknown kids ask at most every 30 s.
  assert.equal(await h.verify(h.tokenAt("k3", second.privateKey)), null);
  assert.equal(h.calls.length, 2);
  // The known key still works.
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
});

test("an unknown kid is picked up by a refresh after a key rotation", async () => {
  const h = harness([certs(jwk), certs(jwk2)]);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  h.advance(31 * 1000);
  assert.equal(await h.verify(h.tokenAt("k2", second.privateKey)), "me@example.com");
});

test("held keys stop being trusted after a day without a successful refresh", async () => {
  const h = harness([certs(jwk), timeout()]);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  h.advance(ACCESS_KEYS_MAX_STALE_MS + 1);
  assert.equal(await h.verify(h.tokenAt()), null);
  h.advance(ACCESS_COLD_BACKOFF_MS - 1000);
  assert.equal(await h.verify(h.tokenAt()), null);
  assert.equal(h.calls.length, 2, "and it doesn't hammer while it waits");
});

test("an empty certs answer doesn't replace good keys", async () => {
  const h = harness([certs(jwk), certs()]);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  h.advance(60 * 60 * 1000 + 1);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  await settle();
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
  assert.match(h.logs.join("\n"), /no keys/);
});

test("one key Node can't import doesn't throw away the rest", async () => {
  const h = harness([certs({ kid: "broken", kty: "RSA", n: "!!", e: "AQAB" }, jwk)]);
  assert.equal(await h.verify(h.tokenAt()), "me@example.com");
});

test("a cold start that keeps failing logs at most once a minute", async () => {
  const h = harness([timeout()]);
  for (let i = 0; i < 11; i += 1) { assert.equal(await h.verify(h.tokenAt()), null); h.advance(ACCESS_COLD_BACKOFF_MS + 1); }
  assert.equal(h.calls.length, 11, "it keeps trying every few seconds");
  assert.equal(h.logs.length, 1);
});
