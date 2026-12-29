// Security boundaries, attacked: most tests replay a way past one that worked before it was fixed; the
// site icon and container tests pin boundaries that already held.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import { redactTemplateText } from "../shared/catalog.mts";
import { endpointProblem, sanitizeRetainText } from "../shared/external-memory.mts";
import { redactSecrets } from "../shared/secret-text.mts";
import { blockedAddress, blockedResolvedAddress, pinnedFetch } from "./external-fetch.mts";
import { embeddedIpv4, isPublicAddress } from "./ip-address.mts";
import { createPreviewBroker } from "./preview-broker.mts";
import { createSiteIcons, pinnedFetch as iconFetch } from "./site-icons.mts";
import { createBotTools, handleMcpHttp, parseMcpAllowedIps, type BotToolsDeps, type ToolResult } from "./vault-mcp.mts";
import { createVault, fillScope, matchesSite, sharedSuffix, siteDomain } from "./vault.mts";

const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

// ---------- outbound requests ----------

test("external memory: a metadata or link-local address is refused however it is spelled", async () => {
  const hosts = [
    "169.254.169.254", "[::ffff:169.254.169.254]", "[::ffff:a9fe:a9fe]", "[::169.254.169.254]", "[64:ff9b::169.254.169.254]", "[2002:a9fe:a9fe::1]",
    "[::ffff:100.100.100.200]", "[fd00:ec2::254]", "[fe80::1]", "[fe90::1]", "[febf::1]", "[fec0::1]", "[ff02::1]", "[ff05::1]",
    "[fd20:ce::254]", "[64:ff9b:1::a9fe:a9fe]", "[::ffff:0:169.254.169.254]", "[2001::1]", "[2001:0:a9fe:a9fe::1]",
    "0.0.0.0", "[::]", "[::ffff:0.0.0.0]", "224.0.0.1", "2852039166", "0xa9fea9fe", "metadata.google.internal", "metadata.google.internal.",
  ];
  for (const host of hosts) {
    const url = `https://${host}/latest`;
    assert.match(endpointProblem(url) ?? "", /link-local or metadata/u, `settings accept ${host}`);
    assert.equal(blockedAddress(new URL(url).hostname), true, `the socket guard accepts ${host}`);
    await assert.rejects(() => pinnedFetch(url), /link-local|Couldn't resolve/u, host);
  }
  // What an owner may name on purpose still works.
  for (const host of ["memory.example.com", "10.0.0.5", "192.168.1.20", "[fd12:3456::1]", "100.64.0.7", "[2606:4700::1111]", "[2001:4860::8888]", "[::1]", "127.0.0.1", "0.pool.example.com", "feed.example"]) {
    assert.equal(endpointProblem(`https://${host}/`), null, host);
    assert.equal(blockedAddress(new URL(`https://${host}/`).hostname), false, host);
  }
});

test("external memory: a name that resolves to this machine or a private network is refused, in any spelling", () => {
  for (const address of ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a00:1", "::ffff:c0a8:101", "64:ff9b::a00:1", "::7f00:1", "fc00::1", "fdff::1", "0.0.0.0", "::", "fe80::1%eth0"]) {
    assert.equal(blockedResolvedAddress(address), true, address);
  }
  for (const address of ["1.1.1.1", "2606:4700::1111", "::ffff:1.1.1.1", "172.32.0.1"]) assert.equal(blockedResolvedAddress(address), false, address);
});

test("external memory: an IPv4 address inside an IPv6 one is found when its zero half is folded into `::`", async () => {
  for (const [address, ipv4] of [
    ["2002:a9fe::1", "169.254.0.0"], ["2002:7f00::1", "127.0.0.0"], ["2002:a00::1", "10.0.0.0"], ["2002:c0a8::1", "192.168.0.0"], ["2002::1", "0.0.0.0"],
    ["64:ff9b::", "0.0.0.0"], ["64:ff9b::1", "0.0.0.1"], ["::2", "0.0.0.2"], ["::0.0.169.254", "0.0.169.254"],
    // The same wrappers with nothing folded, or folded elsewhere.
    ["2002:7f00:1::", "127.0.0.1"], ["2002:a00:1:2:3:4:5:6", "10.0.0.1"], ["2002:0:a9fe::", "0.0.169.254"], ["64:ff9b::a00:1", "10.0.0.1"], ["64:ff9b::a9fe:0", "169.254.0.0"],
    ["::7f00:1", "127.0.0.1"], ["2002:ac10::1", "172.16.0.0"],
  ] as const) {
    const url = `https://[${address}]/`;
    assert.equal(embeddedIpv4(address), ipv4, address);
    assert.match(endpointProblem(url) ?? "", /link-local or metadata/u, `settings accept ${address}`);
    assert.equal(blockedAddress(new URL(url).hostname), true, `the socket guard accepts ${address}`);
    assert.equal(blockedResolvedAddress(address), true, `a name may resolve to ${address}`);
    assert.equal(isPublicAddress(address), false, `${address} counts as public`);
    await assert.rejects(() => pinnedFetch(url), /link-local/u, address);
  }
  // `::` and `::1` are addresses of their own, and a public address isn't mistaken for a wrapper.
  for (const address of ["::", "::1", "64:ff9c::1", "1::2"]) assert.equal(embeddedIpv4(address), null, address);
  for (const address of ["2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001:80b::200e", "2003::1"]) {
    assert.equal(embeddedIpv4(address), null, address);
    assert.equal(endpointProblem(`https://[${address}]/`), null, address);
    assert.equal(blockedAddress(address), false, address);
    assert.equal(blockedResolvedAddress(address), false, address);
    assert.equal(isPublicAddress(address), true, address);
  }
  // NAT64 to a public IPv4 host is how an IPv6-only network reaches it, and a mapped address is that IPv4 address.
  for (const address of ["64:ff9b::101:101", "::ffff:10.0.0.5"]) {
    assert.equal(endpointProblem(`https://[${address}]/`), null, address);
    assert.equal(blockedAddress(address), false, address);
  }
});

test("external memory: plain http to a name that only starts like loopback is refused", async () => {
  await assert.rejects(() => pinnedFetch("http://127.evil.example/"), /Plain http/u);
});

test("site icons: rebinding, a private IPv6 answer and a redirect inside all stay out", async (t) => {
  for (const address of ["::ffff:7f00:1", "::ffff:169.254.169.254", "64:ff9b::a00:1", "2002:7f00:1::", "fe80::1%eth0", "fec0::1", "fd00::1", "::", "::1", "0.0.0.0", "100.64.0.1"]) {
    assert.equal(isPublicAddress(address), false, address);
    await assert.rejects(iconFetch(async () => [{ address }])(new URL("https://rebind.example/"), {}), /not a public address/u, address);
  }
  // One private answer among public ones is enough to refuse the name.
  await assert.rejects(iconFetch(async () => [{ address: "1.1.1.1" }, { address: "10.0.0.1" }])(new URL("https://mixed.example/"), {}), /not a public address/u);
  assert.equal(embeddedIpv4("::ffff:a9fe:a9fe"), "169.254.169.254");
  assert.equal(embeddedIpv4("2606:4700::1111"), null);

  const dir = await mkdtemp(path.join(tmpdir(), "icons-ssrf-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  for (const location of ["https://127.0.0.1/", "https://[::1]/", "https://[::ffff:169.254.169.254]/", "http://site.example/", "https://site.example:8443/", "https://user:pw@site.example/", "https://inside.example/", "file:///etc/passwd"]) {
    const asked: string[] = [];
    const icons = createSiteIcons({
      dir: path.join(dir, randomUUID()),
      resolve: async (host) => [{ address: host === "inside.example" ? "10.0.0.1" : "1.1.1.1" }],
      fetcher: async (url) => { asked.push(url.href); return new Response(null, { status: 302, headers: { location } }); },
    });
    assert.equal(await icons.get("site.example"), null);
    assert.ok(asked.length > 0 && asked.every((url) => /^https:\/\/site\.example\/(?:favicon\.\w+)?$/u.test(url)), `${location} was followed: ${asked}`);
  }
});

// ---------- secrets in text ----------

test("recognizable secrets are masked in every shape they are usually written in", () => {
  const cases: [string, string][] = [
    ["OPENAI_API_KEY=abcdef123456", "abcdef123456"],
    ["export DB_PASSWORD=hunter2pass", "hunter2pass"],
    ["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENG", "wJalrXUtnFEMI"],
    ["GITHUB_TOKEN: abc123def456", "abc123def456"],
    ['password: "correct horse battery"', "horse"],
    [`password: "it's-a-secret"`, "a-secret"],
    ["passphrase = 'open the door'", "the door"],
    ['{"password":"hunter2pass","next":"kept"}', "hunter2pass"],
    [String.raw`{\"password\":\"hunter2pass\"}`, "hunter2pass"],
    ["password: pass'word12", "word12"],
    ["authorization: bearer abcdefghijklmnopqrstuv", "abcdefghijklmnop"],
    ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNz"],
    ["postgres://admin:s3cretpw@db.example/x", "s3cretpw"],
    ["https://me:s3cretpw@git.example/repo.git", "s3cretpw"],
    [`tb_mcp_${"0123456789abcdef".repeat(2)}`, "0123456789abcdef"],
    ["glpat-abcdefghij0123456789", "abcdefghij"],
    [`npm_${"a1B2".repeat(9)}`, "a1B2a1B2"],
    [`hf_${"aB3d".repeat(8)}`, "aB3daB3d"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEabcdef\n(cut off)", "MIIEabcdef"],
    ["-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\nMIIEabcdef\nGHIJklmnop", "GHIJklmnop"],
    [String.raw`{"key":"-----BEGIN PRIVATE KEY-----\nMIIEabcdefgh"}`, "MIIEabcdefgh"],
    ["**Password:** hunter2pass", "hunter2pass"], ["**Password**: hunter2pass", "hunter2pass"], ["DB_PASS=hunter2", "hunter2"], ["TOKEN=abc123def456", "abc123def456"],
    ["mysql --password hunter2pass -u root", "hunter2pass"], ["password: `hunter2pass`", "hunter2pass"], ["password: “hunter2pass”", "hunter2pass"], ['password: "hunter2pass', "hunter2pass"],
    ["password: Abc&def)123", "Abc&def"], ["password: Tr0&&ub4dor", "ub4dor"], ["password: Ab)cd:efghij", "efghij"], ["password: hunter2&&pass9876", "pass9876"],
    [`ACCESS_TOKEN="$(curl -s -d 'password=hunter2pass' https://auth.example/token)"`, "hunter2pass"], ['token: "log in with password: hunter2pass"', "hunter2pass"],
    [`secret=AKIAIOSFODNN7EXAMPLE:${"wJalrXUt".repeat(4)}`, "wJalrXUt"], ["password=${DB_PASSWORD:-hunter2pass}", "hunter2pass"],
    ["-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBGabc\n-----END PGP PRIVATE KEY BLOCK-----", "lQOYBGabc"],
  ];
  for (const [text, secret] of cases) {
    for (const [name, result] of [["shared rules", redactSecrets(text)], ["exported template", redactTemplateText(text)]] as const) {
      assert.ok(!result.text.includes(secret), `${name} leaked ${JSON.stringify(text)} as ${JSON.stringify(result.text)}`);
      assert.equal(result.redacted, true, `${name}: ${text}`);
    }
  }
  assert.equal(redactSecrets('{"password":"hunter2pass","next":"kept"}').text, '{"password":"[REDACTED]","next":"kept"}');
  assert.equal(redactSecrets("postgres://admin:s3cretpw@db.example/x").text, "postgres://admin:[REDACTED]@db.example/x");
  // Only the secret goes; what follows it stays.
  for (const [text, masked] of [
    [String.raw`{\"password\":\"hunter2pass\"}`, String.raw`{\"password\":\"[REDACTED]\"}`],
    ["curl -d 'password=hunter2pass' https://x.example", "curl -d 'password=[REDACTED]' https://x.example"],
    ["['--password=hunter2pass', '-v']", "['--password=[REDACTED]', '-v']"],
    ["password: `hunter2pass` works", "password: `[REDACTED]` works"],
    ["-----BEGIN PRIVATE KEY-----\nMIIEabcdefgh\n\nRotate it monthly.", "[REDACTED]\n\nRotate it monthly."],
  ]) assert.equal(redactSecrets(text!).text, masked);
});

test("ordinary text about passwords and links is left alone", () => {
  for (const text of [
    "My password manager is fine.", "Reset the password, then sign in.", "The secret is good sleep.", "See https://example.com:8443/a@b and http://localhost:3780/.",
    "Bearer of good news", "The token expired yesterday.", "Meet at 10:30 @ the office", "max_tokens: 100000", "npm_config_cache is set",
    "GITHUB_TOKEN=${GITHUB_TOKEN:-$(gh auth token)}", "DB_PASSWORD=${DB_PASSWORD}", "BOT_PASSWORD: ${BOT_PASSWORD:?Set it first}", "DB_PASSWORD: $DB_PASSWORD", "refresh_token: process.env.REFRESH_TOKEN_2",
    "password='abc',host=db.example", "envPassword: string;", "hasPassword: Boolean(password)", '"setup.auth.wrongPassword": "Wrong password"', '"password": "Your password"',
    "written to 1Password:** nothing", "const token = parts[1];", "first_pass: completed", "http://localhost:3000?email=me@example.com", "docker://alpine:3.18@sha256:abcdef", "https://x.example/?page_token=abcdef1234&limit=50", "design-token: primary-blue", "Use the --password option instead.",
    "A key starts with -----BEGIN PRIVATE KEY----- and then base64.\nEverything after it stays.", '{"help":"-----BEGIN PRIVATE KEY-----","next":"kept"}',
  ]) assert.deepEqual(redactSecrets(text), { text, redacted: false });
});

test("a reference to a secret stays as written under every name, and masking twice changes nothing", () => {
  for (const text of [
    "password: $DB_PASSWORD", 'password: "$DB_PASSWORD"', "PASSWORD=$DB_PASSWORD", "password: ${BOT_PASSWORD:?Set it first}", "password: ${DB_PASSWORD}", "password: $(gh auth token)", "Password: {{ vault.password }}",
    "api_key: process.env.API_KEY", "client_secret: import.meta.env.CLIENT_SECRET", "password: os.environ['PW']", 'password = os.getenv("DB_PW")', "set `password: $DB_PASSWORD`, then restart",
    "PASSWORD=${PASSWORD:?required}", "BOT_PASSWORD=${BOT_PASSWORD:?required}", "password: ${PASSWORD:-$(cat /run/secret)}", "password: ${DB_PASSWORD:-${PASSWORD}}",
    'password: "[REDACTED]"', "password: '[REDACTED]'", "password: [REDACTED]", "password: `[REDACTED]`", "password: “[REDACTED]”",
  ]) assert.deepEqual(redactSecrets(text), { text, redacted: false });
  // What only looks like a reference, or carries a secret of its own, still goes, and goes once.
  for (const [text, secret] of [
    ["password=${DB_PASSWORD:-hunter2pass}", "hunter2pass"], ["password: ${DB_PASSWORD:-hunterpass}", "hunterpass"], ["password: $ecretpass", "ecretpass"], ["password: $DB_PASSWORD!x9", "!x9"],
    ["password: [REDACTED]hunterpass", "hunterpass"], ["password: [REDACTED]`hunterpass", "hunterpass"], ["password: $ABC`hunterpass", "hunterpass"], ["PassWord: hunterpass", "hunterpass"],
    ["password: ${DB_USER}hunterpass", "hunterpass"], ["password=${A:-${B:-hunterpass}}", "hunterpass"], ["${PASSWORD:-hunterpass}", "hunterpass"],
  ] as const) {
    const once = redactSecrets(text);
    assert.ok(once.redacted && !once.text.includes(secret), `${text} leaked as ${once.text}`);
    assert.deepEqual(redactSecrets(once.text), { text: once.text, redacted: false }, `masked twice: ${once.text}`);
  }
});

test("nothing the plain password rule masks gets past the finer rules before it", () => {
  // Those rules once stopped at `&` or skipped a value that held a password. Generated, but the same on every run.
  const symbols = "!@#$%^&*()-_=+[]{};:,.<>/?|~`\\", letters = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let seed = 1;
  const next = (limit: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % limit; };
  for (let round = 0; round < 5_000; round++) {
    const password = Array.from({ length: 16 }, () => { const set = next(4) ? letters : symbols; return set[next(set.length)]; }).join("");
    const { text } = redactSecrets(`password: ${password} and more`);
    const rest = text.replaceAll("[REDACTED]", " ");
    for (let at = 0; at + 5 <= password.length; at++) assert.ok(!rest.includes(password.slice(at, at + 5)), `${password} leaked as ${text}`);
  }
});

test("an invisible character can't hide a secret from the masking, and emoji and scripts survive", () => {
  for (const hidden of ["\u200b", "\u200c", "\u200d", "\u2060", "\ufeff", "\u00ad", "\u202e", "\u200b\u200d", "\u200d\u2060\u200c", "\u034f", "\ufe0f", "\u180e", "\u3164", "\u{e0041}", "\u2800", "\ufff9"]) {
    assert.ok(!sanitizeRetainText(`pass${hidden}word: hunter2pass`).includes("hunter2pass"), `U+${hidden.charCodeAt(0).toString(16)}`);
    assert.ok(!sanitizeRetainText(`sk-${hidden}proj-abcdefghijklmnopqrstuvwx`).includes("abcdefghijklmnop"), `U+${hidden.charCodeAt(0).toString(16)}`);
  }
  for (const text of ["👩‍💻 shipped it", "می‌خواهم", "❤️ it", "press 1️⃣ now"]) assert.equal(sanitizeRetainText(text), text);
});

test("masking stays fast on hostile input", () => {
  const started = performance.now();
  for (const text of ['password:"'.repeat(20_000), "a://".repeat(50_000), "-----BEGIN ".repeat(20_000), `password=${"\\".repeat(200_000)}`, "eyJ".repeat(60_000), "eyJ-".repeat(50_000), "eyJabcdefgh.".repeat(20_000), "-----BEGIN PRIVATE KEY-----\nabcdefgh ".repeat(5_000), "password=a&".repeat(20_000), "_token".repeat(30_000), "a".repeat(200_000),
    `password=$${"A".repeat(200_000)}`, "password=$A`".repeat(20_000), `password=$A${"`".repeat(200_000)}`, "password=${A".repeat(20_000), "password=$(".repeat(20_000), 'password="$A'.repeat(20_000),
    `password:${" ".repeat(200_000)}$A`, "password: [REDACTED]`".repeat(10_000), `password="${"a".repeat(200_000)}`,
    `\${${"A".repeat(200_000)}`, `\${${"PASSWORD".repeat(25_000)}`, "${PASSWORD:-${A".repeat(15_000)]) redactSecrets(text);
  assert.ok(performance.now() - started < 5_000, `took ${Math.round(performance.now() - started)} ms`);
});

// ---------- the Vault ----------

test("a login saved for a shared suffix never fills on someone else's subdomain", () => {
  const spoofs: [string, string][] = [
    ["https://evil.com/", "https://www.com"], ["https://evil.com/", "com"], ["https://council.gov.uk/", "https://www.gov.uk"], ["https://evil.co.uk/", "co.uk"],
    ["https://evil.github.io/", "https://github.io"], ["https://evil.vercel.app/", "https://www.vercel.app"], ["https://evil.pages.dev/", "pages.dev"],
    ["https://evil.webflow.io/", "webflow.io"], ["https://evil.s3.amazonaws.com/", "s3.amazonaws.com"], ["https://evil.me.uk/", "me.uk"],
    ["https://evil.github.io/", "https://github.io.."], ["https://evil.github.io../", "https://github.io.."],
  ];
  for (const [page, site] of spoofs) assert.equal(matchesSite(page, site), false, `${site} fills on ${page}`);
  // The saved site itself, and sites under a shared suffix, work as before.
  for (const [page, site] of [
    ["https://www.gov.uk/sign-in", "https://www.gov.uk"], ["https://www.com/", "https://www.com"], ["https://login.shop.co.uk/", "https://www.shop.co.uk"],
    ["https://me.github.io/", "https://me.github.io"], ["https://app.me.github.io/", "https://me.github.io"], ["http://router/", "http://router"], ["http://localhost:3000/", "http://localhost"], ["http://app.localhost:3000/", "http://localhost:3000"],
  ]) assert.equal(matchesSite(page, site), true, `${site} no longer fills on ${page}`);
  assert.equal(siteDomain("https://www.github.io.."), "github.io");
  assert.equal(matchesSite("https://github.io../", "https://github.io"), true);
  assert.equal(sharedSuffix("google.com"), false);
  assert.equal(fillScope("gov.uk"), "gov.uk only, not its subdomains");
  assert.equal(fillScope("github.com"), "github.com and its subdomains");
});

const PASSWORD = "hunter2-Sup3r$ecret";

/** A T3 preview stream that grants control, records what it is told, and answers probes. `send` speaks for T3. */
async function previewServer(t: TestContext) {
  let send = (_message: unknown) => {};
  const seen: { type: string; text?: string }[] = [];
  const server = http.createServer();
  new WebSocketServer({ server }).on("connection", (client) => { send = (message) => client.send(JSON.stringify(message)); client.on("message", (data) => {
    const message = JSON.parse(String(data)); seen.push(message);
    if (message.type === "takeControl") client.send(JSON.stringify({ type: "control", canOperate: true, controller: "you" }));
    if (message.type === "probe") client.send(JSON.stringify({ type: "probe" }));
    if (message.type === "releaseControl") client.send(JSON.stringify({ type: "control", canOperate: true, controller: null }));
  }); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, send: (message: unknown) => send(message), baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("a tab that leaves the login's site between the check and the typing gets no password", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-race-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const vault = createVault({ file: path.join(dir, "vault.enc"), keyFile: path.join(dir, ".vault-key") });
  const login = await vault.create({ type: "login", website: "https://github.com", username: "octo", password: PASSWORD });
  const { seen, baseUrl } = await previewServer(t);
  let pages: string[] = [];
  const { typeIntoTab } = createPreviewBroker({
    environmentForThread: async () => null,
    environmentPool: { call: async () => null } as unknown as Parameters<typeof createPreviewBroker>[0]["environmentPool"],
    resolveEnvironment: async () => ({ baseUrl, token: "t" }) as Awaited<ReturnType<Parameters<typeof createPreviewBroker>[0]["resolveEnvironment"]>>,
  });
  const deps: BotToolsDeps = {
    vault, typeIntoTab,
    findBotByThread: async (id) => id === "main" ? { slug: "scout" } : null,
    listTabs: async () => { const url = pages.shift(); if (url === undefined) throw new Error("T3 is away"); return [{ tabId: "tab", url }]; },
  };
  const tools = createBotTools(deps);
  t.after(() => tools.stop());
  const fill = () => tools.callTool("vault_fill_password", { loginId: login.id, threadId: "main" }, { botSlug: "scout", legacy: false });

  // Moved to a lookalike, or its page can no longer be read: nothing is typed either way.
  for (const next of [["https://github.com/login", "https://github.com.evil.io/"], ["https://github.com/login"]]) {
    pages = next; seen.length = 0;
    const refused = await fill();
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /moved to another page before anything was typed/u);
    assert.ok(!JSON.stringify([refused, seen]).includes(PASSWORD), "the password reached the page");
    assert.ok(!seen.some((message) => message.type === "text"));
  }
  pages = ["https://github.com/login", "https://github.com/session"]; seen.length = 0;
  const filled = await fill();
  assert.equal(filled.isError, undefined, textOf(filled));
  assert.deepEqual(seen.filter((message) => message.type === "text"), [{ type: "text", text: PASSWORD }]);
});

test("a person who takes the tab over while its page is being checked gets no password typed for them", async (t) => {
  for (const controller of ["another-viewer", null]) {
    const { seen, send, baseUrl } = await previewServer(t);
    const { typeIntoTab } = createPreviewBroker({
      environmentForThread: async () => null,
      environmentPool: { call: async () => null } as unknown as Parameters<typeof createPreviewBroker>[0]["environmentPool"],
      resolveEnvironment: async () => ({ baseUrl, token: "t" }) as Awaited<ReturnType<Parameters<typeof createPreviewBroker>[0]["resolveEnvironment"]>>,
    });
    const confirmPage = async () => {
      send({ type: "control", canOperate: true, controller });
      await new Promise((resolve) => setTimeout(resolve, 100));
      return true;
    };
    await assert.rejects(typeIntoTab({ threadId: "main", tabId: "tab", text: PASSWORD, confirmPage }), /user is controlling this tab/u);
    assert.ok(!seen.some((message) => message.type === "text"));
  }
});

// ---------- the Bot tool server ----------
// The allowlist and its first tests are adapted from mdcnick/threebot#3 (MIT).

const bridge = "192.0.2.1", scoped = randomUUID(), legacy = randomUUID();
async function mcp(remoteAddress: string, { allowed, headers = {}, requireBot }: { allowed?: string; headers?: Record<string, string>; requireBot?: boolean } = {}) {
  let status = 0, calls = 0;
  const req = { method: "POST", socket: { remoteAddress }, headers: { authorization: `Bearer ${scoped}`, ...headers } } as unknown as IncomingMessage;
  const res = { writeHead(code: number) { status = code; }, end() {} } as unknown as ServerResponse;
  await handleMcpHttp(req, res, {
    requireBot,
    ...(allowed === undefined ? {} : { allowedIps: parseMcpAllowedIps(allowed).ips }),
    resolveAuth: async (value) => value === legacy ? { botSlug: null, legacy: true } : value === scoped ? { botSlug: "demo", legacy: false } : null,
    readBody: async () => ({ jsonrpc: "2.0", id: 1, method: "ping" }),
    tools: { handleRpc: async (message) => { calls += 1; return { jsonrpc: "2.0", id: message.id, result: {} }; } },
  });
  assert.equal(calls, status === 200 ? 1 : 0, "a refused request reached the tools");
  return status;
}

test("the Bot tool server answers only loopback by default", async () => {
  for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) assert.equal(await mcp(ip), 200, ip);
  for (const ip of [bridge, "127.0.0.2", "::ffff:127.0.0.2", "10.0.0.1", ""]) assert.equal(await mcp(ip), 403, ip);
});

test("the opt-in allowlist takes exact addresses only", async () => {
  const allowed = `2001:db8::1, ${bridge}, 198.51.100.0/24, *, 0.0.0.0, ::, fe80::1%eth0, host.docker.internal,`;
  assert.deepEqual(parseMcpAllowedIps(allowed).ignored, ["198.51.100.0/24", "*", "0.0.0.0", "::", "fe80::1%eth0", "host.docker.internal"]);
  for (const ip of [bridge, `::ffff:${bridge}`, "2001:0db8::1", "::1"]) assert.equal(await mcp(ip, { allowed }), 200, ip);
  assert.equal(await mcp(bridge, { allowed: `::ffff:${bridge}` }), 200);
  for (const ip of ["192.0.2.10", "198.51.100.7", "0.0.0.0", "::", "fe80::1%eth0", ""]) assert.equal(await mcp(ip, { allowed }), 403, ip);
  assert.equal(await mcp(bridge, { allowed: "" }), 403);
});

test("an allowed address needs a Bot's own token, never the shared one", async () => {
  for (const authorization of ["", `Bearer ${randomUUID()}`, `Bearer ${legacy}`]) assert.equal(await mcp(bridge, { allowed: bridge, headers: { authorization } }), 401);
  assert.equal(await mcp("127.0.0.1", { headers: { authorization: `Bearer ${legacy}` } }), 200, "the shared token still works on this machine");
});

test("a request that came through any proxy is refused, even with an empty header", async () => {
  for (const name of ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded", "x-real-ip", "cf-ray", "cf-connecting-ip", "cf-access-jwt-assertion", "tailscale-user-login"]) {
    for (const value of ["203.0.113.5", ""]) {
      assert.equal(await mcp("127.0.0.1", { headers: { [name]: value } }), 403, `${name}: ${JSON.stringify(value)}`);
      assert.equal(await mcp(bridge, { allowed: bridge, headers: { [name]: value } }), 403, `${name}: ${JSON.stringify(value)}`);
    }
  }
});

// ---------- the container ----------

test("the Docker image never runs as root, and compose keeps it unprivileged and on loopback", async () => {
  const read = async (name: string) => (await readFile(new URL(`../deploy/docker/${name}`, import.meta.url), "utf8")).replaceAll("\r\n", "\n");
  const dockerfile = await read("Dockerfile"), compose = await read("docker-compose.yml"), ignored = (await read("Dockerfile.dockerignore")).split("\n");
  const runtime = dockerfile.slice(dockerfile.indexOf("# ---- runtime ----"));
  assert.match(runtime, /useradd [^\n]*--uid 10001/u);
  const users = [...runtime.matchAll(/^USER (.+)$/gmu)].map((match) => match[1]);
  assert.deepEqual(users, ["threebot"], "one USER, and it isn't root");
  assert.ok(runtime.indexOf("USER threebot") < runtime.indexOf("ENTRYPOINT"));
  assert.match(runtime, /COPY --from=build --chown=root:root \/out \/opt\/threebot/u, "the app can't rewrite its own code");
  assert.match(compose, /- "127\.0\.0\.1:3780:3780"/u);
  assert.match(compose, /no-new-privileges:true/u);
  assert.match(compose, /cap_drop:\n\s+- ALL/u);
  assert.match(compose, /BOT_PASSWORD: \$\{THREEBOT_PASSWORD:\?/u);
  assert.doesNotMatch(compose, /^\s+(?:user: ["']?(?:0|root)|privileged: true|THREEBOT_BOT_MCP_ALLOWED_IPS:)/mu, "nothing opens the container up by default");
  for (const secret of ["**/.env", "**/.threebot", "**/.vault-key*", "**/vault*.enc", "**/.t3-token*", "**/.bot-mcp-token*", "**/.ssh"]) assert.ok(ignored.includes(secret), `${secret} is kept out of the build context`);
});
