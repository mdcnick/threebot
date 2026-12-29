import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createVault } from "./vault.mts";
import {
  collectEnvSecrets,
  collectTokenFileSecrets,
  collectVaultSecrets,
  createGatewaySecretMasker,
  createRevealStore,
  createSecretMasker,
  createServerRevealStore,
  createStreamMasker,
  DEFAULT_MASK_PLACEHOLDER,
  DEFAULT_REVEAL_TTL_MS,
  maskObject,
  maskText,
} from "./secret-mask.mts";

test("minimum length guard prevents false positives while masking secrets >= 8 chars", () => {
  const masker = createSecretMasker({
    secrets: ["short", "1234567", "       ", "eightchr", "super-secret-token-99"],
    patterns: false,
  });
  assert.equal(masker.secretCount, 2);
  assert.equal(masker.maskText("short 1234567 eightchr super-secret-token-99"), "short 1234567 [REDACTED] [REDACTED]");
});

test("longest-match-first prevents partial leaks of overlapping known secrets", () => {
  const masker = createSecretMasker({
    secrets: ["secret12", "secret12345678"],
    patterns: false,
  });
  assert.equal(masker.maskText("val=secret12345678 and val2=secret12"), "val=[REDACTED] and val2=[REDACTED]");
});

test("URL-encoded variants of known secrets are also masked", () => {
  const secret = "pass+with/special=chars!";
  const encoded = encodeURIComponent(secret);
  const masker = createSecretMasker({ secrets: [secret], patterns: false });
  assert.equal(masker.maskText(`raw=${secret} url=?k=${encoded}`), "raw=[REDACTED] url=?k=[REDACTED]");
});

test("built-in patterns redact common token formats while preserving safe prefixes", () => {
  const ghp = "ghp_1234567890abcdefghijklmnop";
  const aws = "AKIAIOSFODNN7EXAMPLE";
  const slack = "xoxb-1234567890-abcdefghij";
  const openai = "sk-proj-abcdefghijklmnopqrstuvwxyz1234";
  const tbMcp = "tb_mcp_" + "a1b2c3d4".repeat(6);
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const bearer = "Bearer abcdefghijklmnopqrstuvwxyz123456";
  const url = "https://alice:supersecretpass@db.example.com/app";
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----";

  const input = [ghp, aws, slack, openai, tbMcp, jwt, bearer, url, pem].join("\n");
  const out = maskText(input);

  for (const leak of [ghp, aws, slack, openai, tbMcp, jwt, "abcdefghijklmnopqrstuvwxyz123456", "supersecretpass", "MIIEowIBAAKCAQEAtest"]) {
    assert.ok(!out.includes(leak), `expected secret to be redacted: ${leak.slice(0, 12)}`);
  }
  assert.ok(out.includes("Bearer [REDACTED]"));
  assert.ok(out.includes("https://alice:[REDACTED]@db.example.com/app"));
});

test("streaming ring-buffer masker never leaks a secret split across any chunk boundary", () => {
  const secret = "TOP_SECRET_VALUE_987654321";
  const full = `Before ${secret} middle ${secret} after.`;

  // Every possible 2-way split point.
  for (let cut = 1; cut < full.length; cut++) {
    const stream = createStreamMasker({ secrets: [secret], patterns: false });
    assert.equal(stream.holdbackLength, secret.length - 1);
    const out1 = stream.push(full.slice(0, cut));
    assert.ok(stream.bufferedLength <= secret.length - 1, `buffer must stay <= maxSecretLen - 1 (cut=${cut})`);
    const out2 = stream.push(full.slice(cut));
    const out3 = stream.flush();
    assert.equal(out1 + out2 + out3, "Before [REDACTED] middle [REDACTED] after.");
    assert.ok(!out1.includes("TOP_SECRET"), `partial leak in chunk 1 at cut=${cut}: ${out1}`);
  }

  // 1-character-at-a-time streaming.
  const single = createStreamMasker({ secrets: [secret], patterns: false });
  let combined = "";
  for (const ch of full) {
    const emitted = single.push(ch);
    assert.ok(single.bufferedLength <= secret.length - 1);
    combined += emitted;
  }
  combined += single.flush();
  assert.equal(combined, "Before [REDACTED] middle [REDACTED] after.");
  assert.equal(single.bufferedLength, 0);
});

test("streaming masker waits for longer overlapping secrets so suffixes never leak", () => {
  const stream = createStreamMasker({
    secrets: ["secret12", "secret123456"],
    patterns: false,
  });
  const a = stream.push("xx secret12");
  assert.equal(a, "");
  const b = stream.push("3456 yy");
  const c = stream.flush();
  assert.equal(a + b + c, "xx [REDACTED] yy");
});

test("streaming masker redacts split pattern secrets (GitHub, JWT, PEM) and stays memory-bounded", () => {
  const ghp = "ghp_1234567890abcdefghijklmnopXYZ";
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzNCJ9.signaturepart123456789";
  const pem = "-----BEGIN PRIVATE KEY-----\nmysecret123456-body-line\n-----END PRIVATE KEY-----";
  const input = `token=${ghp}\njwt=${jwt}\n${pem}\ndone`;

  const stream = createStreamMasker({ secrets: ["mysecret123456"], patterns: true });
  let out = "";
  for (let i = 0; i < input.length; i += 5) {
    const piece = stream.push(input.slice(i, i + 5));
    assert.ok(!piece.includes("BEGIN PRIVATE KEY"), `PEM header leaked mid-stream: ${piece}`);
    assert.ok(!piece.includes("ghp_123456"), `GitHub token leaked mid-stream: ${piece}`);
    assert.ok(!piece.includes("eyJhbGci"), `JWT leaked mid-stream: ${piece}`);
    out += piece;
  }
  out += stream.flush();
  assert.equal(out, "token=[REDACTED]\njwt=[REDACTED]\n[REDACTED]\ndone");

  // Unbounded hostile prefix stays capped by maxStreamBuffer.
  const bounded = createStreamMasker({ patterns: true, maxStreamBuffer: 128 });
  bounded.push("sk-" + "a".repeat(2000));
  assert.ok(bounded.bufferedLength <= 128);
  bounded.reset();
  assert.equal(bounded.bufferedLength, 0);
});

test("maskObject redacts across chat deltas, rooms, routine history, search results, push payloads, and cycles", () => {
  const secret = "vault-super-secret-2026";
  const created = new Date("2026-12-01T00:00:00Z");
  const rawBytes = new Uint8Array([1, 2, 3]);
  const cyclic: Record<string, unknown> = {
    chatDelta: { text: `Here is ${secret}` },
    roomTurn: [{ sender: "alpha", body: `Bearer ${"x".repeat(24)}` }],
    routineHistory: { summary: `failed with ${secret}`, at: created },
    searchResults: new Map([["doc-1", { snippet: `matched ${secret}` }]]),
    push: { title: "Alert", body: `Token ${secret} rotated` },
    tags: new Set([`tag:${secret}`, "safe"]),
    bytes: rawBytes,
  };
  cyclic.self = cyclic;

  const masked = maskObject(cyclic, { secrets: [secret] });
  assert.equal((masked.chatDelta as { text: string }).text, `Here is ${DEFAULT_MASK_PLACEHOLDER}`);
  assert.equal((masked.roomTurn as Array<{ body: string }>)[0].body, `Bearer ${DEFAULT_MASK_PLACEHOLDER}`);
  assert.equal((masked.routineHistory as { summary: string }).summary, `failed with ${DEFAULT_MASK_PLACEHOLDER}`);
  assert.equal((masked.routineHistory as { at: Date }).at, created);
  assert.equal((masked.searchResults as Map<string, { snippet: string }>).get("doc-1")?.snippet, `matched ${DEFAULT_MASK_PLACEHOLDER}`);
  assert.deepEqual(masked.push, { title: "Alert", body: `Token ${DEFAULT_MASK_PLACEHOLDER} rotated` });
  assert.ok((masked.tags as Set<string>).has(`tag:${DEFAULT_MASK_PLACEHOLDER}`));
  assert.ok((masked.tags as Set<string>).has("safe"));
  assert.equal(masked.bytes, rawBytes);
  assert.equal(masked.self, masked);
  // Input object was not mutated.
  assert.equal((cyclic.chatDelta as { text: string }).text, `Here is ${secret}`);
});

test("createRevealStore enforces 10s TTL, single-use consumption, owner scoping, and maxEntries", () => {
  let clock = 1_000_000;
  const store = createRevealStore({ now: () => clock, maxEntries: 2 });
  const r1 = store.issue("secret-alpha-1", { label: "vault", ownerId: "owner-1" });
  assert.equal(r1.expiresAt - r1.createdAt, DEFAULT_REVEAL_TTL_MS);
  assert.equal(store.has(r1.token), true);

  // Wrong owner cannot reveal, and token stays unrevealed for wrong owner.
  assert.equal(store.reveal(r1.token, { ownerId: "attacker" }), null);

  // Correct owner can reveal exactly once.
  assert.deepEqual(store.reveal(r1.token, { ownerId: "owner-1" }), { secret: "secret-alpha-1", label: "vault" });
  assert.equal(store.reveal(r1.token, { ownerId: "owner-1" }), null);
  assert.equal(store.has(r1.token), false);

  // Expiry after 10 seconds.
  const r2 = store.issue("secret-expiring-2");
  clock += DEFAULT_REVEAL_TTL_MS;
  assert.equal(store.has(r2.token), false);
  assert.equal(store.reveal(r2.token), null);

  // Bounded capacity evicts oldest entry.
  const a = store.issue("secret-a-11111");
  const b = store.issue("secret-b-22222");
  const c = store.issue("secret-c-33333");
  assert.equal(store.has(a.token), false);
  assert.equal(store.has(b.token), true);
  assert.equal(store.has(c.token), true);
  assert.equal(store.size(), 2);
});

test("server secret masker collects env, Vault, and token files and supports single-use reveal placeholders", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-secret-mask-"));
  try {
    const vault = createVault({
      file: path.join(dir, "vault.enc"),
      keyFile: path.join(dir, ".vault-key"),
    });
    await vault.create({
      type: "login",
      title: "Example API",
      website: "https://api.example.com",
      username: "bot",
      password: "vault-api-password-42",
      botCanRead: true,
    });
    await vault.create({
      type: "login",
      title: "Short pin",
      website: "https://pin.example.com",
      password: "1234",
    });
    await vault.create({
      type: "contact",
      name: "Alice Example",
      email: "alice@example.com",
    });

    const tokenFile = path.join(dir, ".bot-mcp-token");
    await writeFile(tokenFile, "file-mcp-token-abcdef123456\n");

    const env = {
      HOST: "127.0.0.1",
      PORT: "3780",
      BOTS_ROOT: "/home/user/.threebot/bots",
      T3_TOKEN_FILE: "/home/user/.threebot/t3-token",
      T3_TOKEN: "env-t3-secret-token-9999",
      BOT_PASSWORD: "owner-gateway-password",
      DATABASE_URL: "postgres://admin:db-embedded-pass-77@localhost:5432/app",
      SHORT_TOKEN: "tiny",
    };

    const envSecrets = collectEnvSecrets(env);
    assert.ok(envSecrets.includes("env-t3-secret-token-9999"));
    assert.ok(envSecrets.includes("owner-gateway-password"));
    assert.ok(envSecrets.includes("db-embedded-pass-77"));
    assert.ok(!envSecrets.includes("127.0.0.1"));
    assert.ok(!envSecrets.includes("/home/user/.threebot/t3-token"));
    assert.ok(!envSecrets.includes("tiny"));

    const vaultSecrets = await collectVaultSecrets(vault);
    assert.deepEqual(vaultSecrets, ["vault-api-password-42"]);

    const fileSecrets = await collectTokenFileSecrets([tokenFile, path.join(dir, "missing-token")]);
    assert.deepEqual(fileSecrets, ["file-mcp-token-abcdef123456"]);

    let now = 5_000;
    const revealStore = createServerRevealStore({ now: () => now });
    const gatewayMasker = createGatewaySecretMasker({
      env,
      vault,
      tokenFiles: [tokenFile],
      extraSecrets: ["runtime-extra-secret-888"],
      revealStore,
      embedRevealTokens: true,
      revealOwnerId: "owner",
    });

    await gatewayMasker.refresh();
    const masked = gatewayMasker.maskText(
      "t3=env-t3-secret-token-9999 vault=vault-api-password-42 file=file-mcp-token-abcdef123456 extra=runtime-extra-secret-888 host=127.0.0.1",
    );
    assert.ok(!masked.includes("env-t3-secret-token-9999"));
    assert.ok(!masked.includes("vault-api-password-42"));
    assert.ok(!masked.includes("file-mcp-token-abcdef123456"));
    assert.ok(!masked.includes("runtime-extra-secret-888"));
    assert.ok(masked.includes("host=127.0.0.1"));

    const tokens = [...masked.matchAll(/\[REDACTED:(tb_rev_[A-Za-z0-9_-]+)\]/g)].map((m) => m[1]);
    assert.equal(tokens.length, 4);
    assert.equal(gatewayMasker.revealToken(tokens[1], { ownerId: "other" }), null);
    assert.equal(gatewayMasker.revealToken(tokens[1], { ownerId: "owner" })?.secret, "vault-api-password-42");
    assert.equal(gatewayMasker.revealToken(tokens[1], { ownerId: "owner" }), null);

    // Remaining tokens expire after 10s.
    now += DEFAULT_REVEAL_TTL_MS;
    assert.equal(gatewayMasker.revealToken(tokens[0], { ownerId: "owner" }), null);

    // Generated logins and 1Password commitPull passwords are masked once refresh() runs.
    const generated = await vault.generateLogin({ website: "https://generated.example.com", username: "bot" });
    const generatedSecret = (await vault.get(generated.id, { reveal: true }))!.password!;
    await vault.commitPull({
      items: [{
        type: "login",
        title: "Pulled Login",
        website: "https://pulled.example.com",
        username: "bot",
        password: "pulled-1password-secret-2026",
        botCanRead: false,
      }],
      token: "ops_testtoken0123456789abcdef",
      revision: vault.sourceRevision(),
      vaultId: "vault-1",
      vaultName: "Work",
      lastPullAt: "2026-12-23T10:00:00.000Z",
    });
    await gatewayMasker.refresh();
    const afterRefresh = gatewayMasker.maskText(`gen=${generatedSecret} pull=pulled-1password-secret-2026`);
    assert.ok(!afterRefresh.includes(generatedSecret), "generated login password must be masked after refresh");
    assert.ok(!afterRefresh.includes("pulled-1password-secret-2026"), "1Password pulled password must be masked after refresh");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
