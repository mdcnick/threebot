import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readdir, readFile, writeFile, stat, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createVault, matchesSite, siteDomain, redact, loadOrCreateKey, encrypt } from "./vault.mts";
import { createBotTools, GENERATE_LOGIN_LIMIT, GENERATE_LOGIN_WINDOW_MS, handleMcpHttp, MCP_MAX_BATCH, TOOLS, type BotToolsDeps, type BrowserTab, type ToolResult } from "./vault-mcp.mts";

type TempVault = Awaited<ReturnType<typeof tempVault>>;

const PASSWORD = "hunter2-Sup3r$ecret";

async function tempVault() {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-vault-"));
  const file = path.join(dir, "vault.enc");
  const keyFile = path.join(dir, ".vault-key");
  // Tool sets from fakeDeps re-create tokenDir inside dir in the background; cleanup waits for them.
  const pending: Promise<unknown>[] = [];
  const cleanup = async () => {
    await Promise.all(pending);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return { dir, file, keyFile, vault: createVault({ file, keyFile }), pending, cleanup };
}

test("vault encrypts at rest and round-trips", async () => {
  const t = await tempVault();
  try {
    const login = await t.vault.create({ type: "login", website: "github.com", username: "octo@example.com", password: PASSWORD, hints: "Work account" });
    assert.equal(login.password, undefined, "create returns no password");
    assert.equal(login.hasPassword, true);
    assert.equal(login.website, "https://github.com");
    assert.equal(login.title, "github.com");
    await t.vault.create({ type: "contact", label: "Secondary (Wilmington)", name: "Ada Lovelace", email: "ada@example.com", street: "1 Main St", city: "Wilmington", state: "DE", zip: "19801", country: "US", kind: "home" });

    const raw = await readFile(t.file, "utf8");
    assert.ok(!raw.includes(PASSWORD), "password not in plaintext");
    assert.ok(!raw.includes("octo@example.com"), "username not in plaintext");
    assert.ok(!raw.includes("Lovelace"), "contact not in plaintext");
    const env = JSON.parse(raw);
    assert.equal(env.format, "bot-vault");
    assert.equal(env.version, 1);
    assert.equal(env.cipher, "aes-256-gcm");

    if (process.platform !== "win32") {
      assert.equal((await stat(t.keyFile)).mode & 0o777, 0o600);
      assert.equal((await stat(t.file)).mode & 0o777, 0o600);
    }
    assert.equal((await readFile(t.keyFile)).length, 32);

    // A fresh instance with the same key reads it back.
    const again = createVault({ file: t.file, keyFile: t.keyFile });
    const list = await again.list();
    assert.equal(list.length, 2);
    assert.ok(!JSON.stringify(list).includes(PASSWORD), "list never includes passwords");
    const full = await again.get(login.id, { reveal: true });
    assert.equal(full!.password, PASSWORD);
    assert.equal((await again.get(login.id))!.password, undefined);

    // Update keeps the password unless it's given.
    await again.update(login.id, { hints: "Personal" });
    assert.equal((await again.get(login.id, { reveal: true }))!.password, PASSWORD);
    await again.update(login.id, { password: "new-pass" });
    assert.equal((await again.get(login.id, { reveal: true }))!.password, "new-pass");

    // Export (the "edit as a file" path) has the Chrome header and the password.
    const csv = await again.exportCsv("login");
    assert.match(csv, /^name,url,username,password,note\r\n/);
    assert.ok(csv.includes("new-pass"));
    assert.match(await again.exportCsv("contact"), /^label,name,email,phone,street,apt,city,state,zip,country,kind,note\r\n"?Secondary \(Wilmington\)/);

    await again.remove(login.id);
    assert.equal((await again.list()).length, 1);
  } finally {
    await t.cleanup();
  }
});

test("vault refuses a wrong key or a tampered file without overwriting it", async () => {
  const t = await tempVault();
  try {
    await t.vault.create({ type: "login", website: "example.com", password: PASSWORD });
    const before = await readFile(t.file, "utf8");

    const otherKey = path.join(t.dir, "other-key");
    await assert.rejects(() => createVault({ file: t.file, keyFile: otherKey }).list(), /key file is missing/);
    await writeFile(otherKey, Buffer.alloc(32, 7));
    const wrong = createVault({ file: t.file, keyFile: otherKey });
    await assert.rejects(() => wrong.list(), (e: Error) => /decrypt/.test(e.message) && !e.message.includes(PASSWORD));
    await assert.rejects(() => wrong.create({ type: "login", website: "x.com" }));
    assert.equal(await readFile(t.file, "utf8"), before, "file untouched");

    const env = JSON.parse(before);
    const data = Buffer.from(env.data, "base64");
    data[0] ^= 1;
    await writeFile(t.file, JSON.stringify({ ...env, data: data.toString("base64") }));
    await assert.rejects(() => createVault({ file: t.file, keyFile: t.keyFile }).list(), /decrypt/);
  } finally {
    await t.cleanup();
  }
});

test("import merges by domain and username", async () => {
  const t = await tempVault();
  try {
    await t.vault.create({ type: "login", website: "https://github.com", username: "octo", password: "old" });
    const r = await t.vault.importItems([
      { website: "https://www.github.com/login", username: "octo", password: "new" },
      { website: "https://github.com", username: "octo", password: "new" },
      { website: "https://gitlab.com", username: "octo", password: "x" },
      { type: "contact", name: "Ada", email: "ada@example.com" },
      { title: "" },
    ]);
    assert.deepEqual(r, { added: 2, updated: 1, skipped: 2 });
  } finally {
    await t.cleanup();
  }
});

test("domain matching allows subdomains and refuses lookalikes", () => {
  assert.equal(siteDomain("https://www.Google.com/signin"), "google.com");
  assert.equal(siteDomain("google.com"), "google.com");
  const site = "https://google.com";
  assert.ok(matchesSite("https://google.com/", site));
  assert.ok(matchesSite("https://accounts.google.com/v3/signin", site));
  assert.ok(matchesSite("https://www.google.com", site));
  assert.ok(matchesSite("https://a.b.google.com:8443/x", site));
  assert.ok(matchesSite("https://GOOGLE.COM./", site));
  assert.ok(!matchesSite("https://google.com.evil.io/", site));
  assert.ok(!matchesSite("https://accounts-google.com/", site));
  assert.ok(!matchesSite("https://evilgoogle.com/", site));
  assert.ok(!matchesSite("https://gооgle.com/", site), "Cyrillic homograph (punycode) doesn't match");
  assert.ok(!matchesSite("https://evil.io/?next=https://google.com", site));
  assert.ok(!matchesSite("https://google.com@evil.io/", site));
  assert.ok(!matchesSite("javascript:alert(1)//google.com", site));
  assert.ok(!matchesSite("about:blank", site));
  assert.ok(!matchesSite("http://google.com/", site), "plain http only matches an http:// login");
  assert.ok(matchesSite("http://router.local/", "http://router.local"));
  // A login saved for a subdomain doesn't fill on the parent domain.
  assert.ok(!matchesSite("https://google.com/", "https://accounts.google.com"));
  assert.ok(!matchesSite("https://google.com/", ""));
});

function fakeDeps(t: TempVault, tabs: BrowserTab[]) {
  const typed: Parameters<BotToolsDeps["typeIntoTab"]>[0][] = [];
  const tools = createBotTools({
    vault: t.vault,
    findBotByThread: async (id) => (id === "thread-1" ? { slug: "scout", name: "Scout", mainThreadId: "thread-1" } : null),
    listTabs: async () => tabs,
    typeIntoTab: async ({ confirmPage: _confirmPage, ...input }) => typed.push(input),
    secretsDir: path.join(t.dir, "t3-secrets"),
    tokenDir: path.join(t.dir, "bot-secrets"),
  });
  t.pending.push(tools.ready);
  return { tools, typed };
}

const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("\n");

test("MCP tools/list and vault_list never expose passwords", async () => {
  const t = await tempVault();
  try {
    await t.vault.create({ type: "login", website: "github.com", username: "octo", password: PASSWORD, hints: "Use for work" });
    await t.vault.create({ type: "contact", name: "Ada", email: "ada@example.com" });
    const { tools } = fakeDeps(t, []);

    const init = await tools.handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    const initResult = init!.result as { protocolVersion: string; capabilities: { tools?: unknown } };
    assert.equal(initResult.protocolVersion, "2025-06-18");
    assert.ok(initResult.capabilities.tools);
    assert.equal(await tools.handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }), null);

    const list = await tools.handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listed = (list!.result as { tools: { name: string; inputSchema: { type: string } }[] }).tools;
    assert.deepEqual(listed.map((x) => x.name).sort(), ["vault_fill_password", "vault_fill_username", "vault_generate_login", "vault_list", "vault_save_contact", "vault_save_login", "vault_secret_file"]);
    for (const tool of listed) assert.equal(tool.inputSchema.type, "object");

    const res = await tools.handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "vault_list", arguments: {} } });
    const text = textOf(res!.result as ToolResult);
    assert.ok(!text.includes(PASSWORD));
    assert.ok(!/"password"/.test(text));
    const parsed = JSON.parse(text);
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.items.find((i: { type: string }) => i.type === "login").username, "octo");
    assert.equal(parsed.items.find((i: { type: string }) => i.type === "contact").email, "ada@example.com");

    const missing = await tools.handleRpc({ jsonrpc: "2.0", id: 4, method: "nope" });
    assert.equal(missing!.error!.code, -32601);
  } finally {
    await t.cleanup();
  }
});

test("vault_fill_password fills only on the saved site and never returns the password", async () => {
  const t = await tempVault();
  try {
    const login = await t.vault.create({ type: "login", website: "https://google.com", username: "me@gmail.com", password: PASSWORD });

    const evil = fakeDeps(t, [{ tabId: "tab-1", url: "https://google.com.evil.io/signin" }]);
    const refused = await evil.tools.callTool("vault_fill_password", { loginId: login.id, threadId: "thread-1" });
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /Refused/);
    assert.ok(!textOf(refused).includes(PASSWORD));
    assert.equal(evil.typed.length, 0, "nothing typed on a lookalike");

    const unknown = await evil.tools.callTool("vault_fill_password", { loginId: login.id, threadId: "someone-else" });
    assert.equal(unknown.isError, true);

    const good = fakeDeps(t, [{ tabId: "tab-1", url: "https://accounts.google.com/v3/signin" }]);
    const ok = await good.tools.callTool("vault_fill_password", { loginId: login.id, threadId: "thread-1" });
    assert.equal(ok.isError, undefined);
    assert.ok(!textOf(ok).includes(PASSWORD));
    assert.deepEqual(JSON.parse(textOf(ok)), { filled: true, field: "password", site: "google.com", tabId: "tab-1" });
    assert.deepEqual(good.typed, [{ threadId: "thread-1", tabId: "tab-1", text: PASSWORD, via: "thread-1" }]);

    const user = await good.tools.callTool("vault_fill_username", { loginId: login.id, threadId: "thread-1" });
    assert.equal(JSON.parse(textOf(user)).filled, true);
    assert.equal(good.typed[1].text, "me@gmail.com");

    // Several tabs: picks the one on the site, or asks for tabId.
    const many = fakeDeps(t, [{ tabId: "a", url: "https://news.ycombinator.com" }, { tabId: "b", url: "https://accounts.google.com" }]);
    assert.equal(JSON.parse(textOf(await many.tools.callTool("vault_fill_password", { loginId: login.id, threadId: "thread-1" }))).tabId, "b");
    const forced = await many.tools.callTool("vault_fill_password", { loginId: login.id, threadId: "thread-1", tabId: "a" });
    assert.equal(forced.isError, true);
  } finally {
    await t.cleanup();
  }
});

test("generated website logins survive restart, fill on site and never become API tokens", async (ctx) => {
  const t = await tempVault();
  ctx.after(t.cleanup);
  const { tools, typed } = fakeDeps(t, [{ tabId: "signup", url: "https://jobs.example.com/signup" }]);
  const threadId = "thread-1";
  const input = { threadId, website: "jobs.example.com", username: "new-user", title: "Example" };
  const call = (args: Record<string, unknown>) => tools.callTool("vault_generate_login", args);
  assert.equal((await call({ ...input, threadId: "unknown" })).isError, true);
  assert.equal((await tools.callTool("vault_generate_login", input, { botSlug: "another", legacy: false })).isError, true);
  assert.equal((await t.vault.list()).length, 0);
  const result = await call(input);
  const { loginId } = JSON.parse(textOf(result));
  assert.ok(loginId);
  assert.deepEqual(JSON.parse(textOf(result)), { saved: true, loginId, site: "jobs.example.com" });
  assert.equal(typed.length, 0, "saving does not fill or register anything");
  const reopened = createVault({ file: t.file, keyFile: t.keyFile });
  const [login] = await reopened.list();
  assert.equal(login.id, loginId);
  assert.equal(login.hasPassword, true);
  assert.equal(login.botCanRead, false);
  assert.ok(!("password" in login));
  const fill = await tools.callTool("vault_fill_password", { threadId, loginId });
  const generated = typed[0].text;
  assert.equal(generated.length, 20);
  assert.ok(/[A-Z]/.test(generated) && /[a-z]/.test(generated) && /[0-9]/.test(generated) && /[!@#$%*_?-]/.test(generated));
  assert.ok((await reopened.get(loginId, { reveal: true }))?.password === generated);
  const refused = await tools.callTool("vault_secret_file", { threadId, loginId });
  assert.equal(refused.isError, true);
  const wrong = fakeDeps(t, [{ tabId: "elsewhere", url: "https://jobs.example.com.invalid" }]);
  assert.equal((await wrong.tools.callTool("vault_fill_password", { threadId, loginId })).isError, true);
  assert.equal(wrong.typed.length, 0);
  for (const value of [result, fill, refused, await tools.callTool("vault_list"), await readFile(t.file, "utf8")]) {
    assert.ok(!JSON.stringify(value).includes(generated));
  }
});

test("generation checks every saved alias under the write lock and leaves collisions untouched", async (ctx) => {
  const t = await tempVault();
  ctx.after(t.cleanup);
  const input = { website: "example.com", username: "Someone" };
  const existing = await t.vault.create({ type: "login", websites: ["first.test", "www.example.com/login"], username: "someone", password: PASSWORD });
  const before = await readFile(t.file, "utf8");
  await assert.rejects(t.vault.generateLogin(input), { status: 409 });
  assert.ok(before === await readFile(t.file, "utf8"));
  assert.ok((await t.vault.get(existing.id, { reveal: true }))?.password === PASSWORD);
  const other = { ...input, username: "second" };
  const attempts = await Promise.allSettled([t.vault.generateLogin(other), t.vault.generateLogin(other)]);
  assert.deepEqual(attempts.map(p => p.status), ["fulfilled", "rejected"]);
  assert.equal((await t.vault.list()).length, 2);
});

test("generation respects site rules and rejects unsafe inputs before saving", async (ctx) => {
  const t = await tempVault();
  ctx.after(t.cleanup);
  const input = { website: "https://example.test", username: "test" };
  for (const bad of [
    { website: "http://example.test" }, { website: "https://user@example.test" }, { website: "javascript:alert(1)" },
    { website: "https://example.test/?code=untrusted" }, { website: "" }, { username: " " },
    { length: 11 }, { length: 65 }, { length: 14.5 }, { length: "20" }, { symbols: "az" }, { symbols: " $" },
    { symbols: false }, { apiToken: true }, { botCanRead: true }, { password: "supplied" }, { websites: ["second.test"] },
  ]) await assert.rejects(t.vault.generateLogin({ ...input, ...bad }), { status: 400 });
  assert.equal((await t.vault.list()).length, 0);
  const short = await t.vault.generateLogin({ ...input, length: 12, symbols: "" });
  const long = await t.vault.generateLogin({ ...input, website: "another.test", length: 64, symbols: "!" });
  assert.ok(/^[A-Za-z0-9]{12}$/.test((await t.vault.get(short.id, { reveal: true }))!.password!));
  const value = (await t.vault.get(long.id, { reveal: true }))!.password!;
  assert.ok(/^[A-Za-z0-9!]{64}$/.test(value) && value.includes("!"));
});

test("vault_generate_login enforces a per-Bot rolling hourly rate cap without leaking secrets", async (ctx) => {
  const t = await tempVault();
  ctx.after(t.cleanup);
  let clock = Date.parse("2026-12-23T10:00:00Z");
  const tools = createBotTools({
    vault: t.vault,
    findBotByThread: async (id) => (id === "thread-1" ? { slug: "scout" } : id === "thread-2" ? { slug: "other" } : null),
    listTabs: async () => [],
    typeIntoTab: async () => {},
    now: () => clock,
  });
  ctx.after(() => tools.stop());

  const gen = (threadId: string, n: number, auth?: { botSlug: string | null; legacy: boolean }) =>
    tools.callTool("vault_generate_login", { threadId, website: `https://site-${n}.example`, username: `user-${n}` }, auth);

  // Invalid or colliding attempts do not consume quota.
  assert.equal((await tools.callTool("vault_generate_login", { threadId: "thread-1", website: "http://insecure.example", username: "u" })).isError, true);

  // First 2 logins at t=0, next 3 at t=30m hit the default rolling cap of 5/hour.
  for (let i = 1; i <= 2; i++) {
    const res = await gen("thread-1", i, { botSlug: "scout", legacy: false });
    assert.equal(res.isError, undefined, `call ${i} should succeed`);
  }
  // Colliding duplicate does not burn quota either.
  assert.equal((await gen("thread-1", 1, { botSlug: "scout", legacy: false })).isError, true);

  clock += 30 * 60 * 1000;
  for (let i = 3; i <= GENERATE_LOGIN_LIMIT; i++) {
    const res = await gen("thread-1", i, { botSlug: "scout", legacy: false });
    assert.equal(res.isError, undefined, `call ${i} should succeed`);
  }

  // 6th call within the rolling hour is refused with a clear, non-secret error message.
  const blocked = await gen("thread-1", 6, { botSlug: "scout", legacy: false });
  assert.equal(blocked.isError, true);
  assert.match(textOf(blocked), /rate limit|at most 5/i);
  assert.equal((await t.vault.list()).length, GENERATE_LOGIN_LIMIT);

  // Another Bot has its own independent rolling window.
  const otherBot = await gen("thread-2", 100, { botSlug: "other", legacy: false });
  assert.equal(otherBot.isError, undefined, "per-Bot isolation lets other Bots generate");
  assert.equal((await t.vault.list()).length, GENERATE_LOGIN_LIMIT + 1);

  // At t=60m, the first 2 calls from t=0 expire, opening 2 slots while the 3 from t=30m remain active.
  clock += 30 * 60 * 1000;
  assert.equal((await gen("thread-1", 7, { botSlug: "scout", legacy: false })).isError, undefined);
  assert.equal((await gen("thread-1", 8, { botSlug: "scout", legacy: false })).isError, undefined);
  assert.equal((await gen("thread-1", 9, { botSlug: "scout", legacy: false })).isError, true, "still capped at 5 within rolling hour");

  // After a full window passes, quota is completely clear again.
  clock += GENERATE_LOGIN_WINDOW_MS;
  assert.equal((await gen("thread-1", 10, { botSlug: "scout", legacy: false })).isError, undefined);
});

test("vault_save_login moves a request_secret file into the Vault", async () => {
  const t = await tempVault();
  try {
    const { tools } = fakeDeps(t, []);
    const secrets = path.join(t.dir, "t3-secrets");
    await mkdir(secrets, { recursive: true });
    const file = path.join(secrets, "a1ca01a31bae");
    await writeFile(file, `${PASSWORD}\n`, { mode: 0o600 });

    const saved = await tools.callTool("vault_save_login", { website: "home.example.com", secretFile: file, title: "Home Assistant token", hints: "REST API", apiToken: true, threadId: "thread-1" });
    const text = textOf(saved);
    assert.ok(!text.includes(PASSWORD));
    const out = JSON.parse(text);
    assert.equal(out.saved, true);
    assert.equal(out.apiToken, true);
    const item = await t.vault.get(out.loginId, { reveal: true });
    assert.equal(item!.password, PASSWORD, "trailing newline dropped");
    assert.equal(item!.botCanRead, true);
    await assert.rejects(() => stat(file), "T3's copy is deleted");

    // Same site and username updates instead of duplicating; title and hints stay unless given.
    await writeFile(file, "rotated", { mode: 0o600 });
    const again = JSON.parse(textOf(await tools.callTool("vault_save_login", { website: "https://home.example.com", secretFile: file, apiToken: true, threadId: "thread-1" })));
    assert.equal(again.loginId, out.loginId);
    assert.equal(again.updated, true);
    const updated = await t.vault.get(out.loginId, { reveal: true });
    assert.equal(updated!.password, "rotated");
    assert.equal(updated!.title, "Home Assistant token");
    assert.equal(updated!.hints, "REST API");
    assert.equal((await t.vault.list()).length, 1);

    // Only files in T3's secrets folder.
    const outside = path.join(t.dir, "not-a-secret");
    await writeFile(outside, "x");
    assert.equal((await tools.callTool("vault_save_login", { website: "x.com", secretFile: outside, threadId: "thread-1" })).isError, true);
    assert.equal((await tools.callTool("vault_save_login", { website: "x.com", secretFile: path.join(secrets, "..", "not-a-secret"), threadId: "thread-1" })).isError, true);
    assert.match(textOf(await tools.callTool("vault_save_login", { website: "x.com", secretFile: path.join(secrets, "gone"), threadId: "thread-1" })), /expired/);
    assert.equal((await tools.callTool("vault_save_login", { website: "x.com", secretFile: file, threadId: "nobody" })).isError, true);
  } finally {
    await t.cleanup();
  }
});

test("vault_secret_file hands out API tokens only", async () => {
  const t = await tempVault();
  try {
    const { tools } = fakeDeps(t, []);
    const token = await t.vault.create({ type: "login", website: "home.example.com", password: "tok-123", botCanRead: true });
    const site = await t.vault.create({ type: "login", website: "github.com", username: "octo", password: PASSWORD });

    const res = await tools.callTool("vault_secret_file", { loginId: token.id, threadId: "thread-1" });
    const out = JSON.parse(textOf(res));
    assert.ok(!textOf(res).includes("tok-123"));
    assert.equal(await readFile(out.file, "utf8"), "tok-123");
    if (process.platform !== "win32") assert.equal((await stat(out.file)).mode & 0o777, 0o600);
    assert.equal(path.dirname(out.file), path.join(t.dir, "bot-secrets"));

    const refused = await tools.callTool("vault_secret_file", { loginId: site.id, threadId: "thread-1" });
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /vault_fill_password/);

    const list = JSON.parse(textOf(await tools.callTool("vault_list", {})));
    assert.equal(list.items.find((i: { id: string }) => i.id === token.id).apiToken, true);
    assert.equal(list.items.find((i: { id: string }) => i.id === site.id).apiToken, false);
  } finally {
    await t.cleanup();
  }
});

test("vault_save_contact saves contact fields", async () => {
  const t = await tempVault();
  try {
    const { tools } = fakeDeps(t, []);
    const out = JSON.parse(textOf(await tools.callTool("vault_save_contact", { name: "Ada", email: "ada@example.com", city: "Madrid", kind: "home", password: "nope", threadId: "thread-1" })));
    const c = await t.vault.get(out.contactId);
    assert.equal(c!.type, "contact");
    assert.equal(c!.city, "Madrid");
    assert.equal(c!.password, undefined);
    assert.equal((await tools.callTool("vault_save_contact", { label: "Empty", threadId: "thread-1" })).isError, true);
  } finally {
    await t.cleanup();
  }
});

test("MCP over HTTP needs the bearer, refuses tunnel traffic and GET", async () => {
  const t = await tempVault();
  const { tools } = fakeDeps(t, []);
  const readBody = async (req: http.IncomingMessage) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  };
  const server = http.createServer((req, res) => handleMcpHttp(req, res, { tools, resolveAuth: async (raw) => raw === "secret-token" ? { botSlug: null, legacy: true } : null, readBody }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/bot`;
  const post = (body: unknown, headers: Record<string, string> = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: "Bearer wrong" })).status, 401);
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: "Bearer secret-token", "cf-connecting-ip": "1.2.3.4" })).status, 403);
    assert.equal((await fetch(url, { headers: { authorization: "Bearer secret-token" } })).status, 405);
    const ok = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: "Bearer secret-token" });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).result.tools.length, TOOLS.length);
    assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" }, { authorization: "Bearer secret-token" })).status, 202);
  } finally {
    server.close();
    await t.cleanup();
  }
});

test("a tool server that needs the Bot's own token refuses the shared one", async () => {
  const tools = { handleRpc: async (message: { id?: unknown }) => ({ jsonrpc: "2.0" as const, id: message.id, result: {} }) };
  const server = http.createServer((req, res) => void handleMcpHttp(req, res, {
    tools: tools as never, requireBot: true, readBody: async () => ({ jsonrpc: "2.0", id: 1, method: "ping" }),
    resolveAuth: async (raw) => (raw === "bot" ? { botSlug: "ada", legacy: false } : raw === "shared" ? { botSlug: null, legacy: true } : null),
  }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const status = async (token: string) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).status;
  try {
    assert.deepEqual([await status("x"), await status("shared"), await status("bot")], [401, 403, 200]);
  } finally {
    server.close();
  }
});

test("/mcp/bot caps a JSON-RPC batch and runs its messages one at a time", async () => {
  let running = 0;
  let peak = 0;
  const handled: unknown[] = [];
  const tools = {
    async handleRpc(message: { id?: unknown }) {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      handled.push(message.id);
      return { jsonrpc: "2.0", id: message.id, result: {} };
    },
  };
  const readBody = async (req: http.IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  };
  const server = http.createServer((req, res) => handleMcpHttp(req, res, { tools: tools as never, resolveAuth: async () => ({ botSlug: "scout", legacy: false }), readBody }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/bot`;
  const post = (body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer x" }, body: JSON.stringify(body) });
  const batchOf = (n: number) => Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "tools/list" }));
  try {
    const tooMany = await post(batchOf(MCP_MAX_BATCH + 1));
    assert.equal(tooMany.status, 400);
    assert.match((await tooMany.json()).error.message, /at most 16/u);
    assert.equal(handled.length, 0, "an oversized batch runs nothing");
    assert.equal((await post([])).status, 400);
    const ok = await post(batchOf(MCP_MAX_BATCH));
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).length, MCP_MAX_BATCH);
    assert.deepEqual(handled, batchOf(MCP_MAX_BATCH).map((m) => m.id), "in order");
    assert.equal(peak, 1, "never more than one tool call at a time");
  } finally {
    server.close();
  }
});

test("redact drops only the password", () => {
  const r = redact({ id: "1", type: "login", website: "https://x.com", username: "u", password: "p" });
  assert.equal(r.password, undefined);
  assert.equal(r.hasPassword, true);
  assert.equal(r.domain, "x.com");
});


test("repeated values persist, mirror primary fields and fill only explicitly saved sites", async () => {
  const t = await tempVault();
  try {
    const login = await t.vault.create({ type: "login", websites: ["example.invalid", "https://login.other.invalid", "example.invalid"], username: "sample", password: PASSWORD });
    assert.deepEqual(login.websites, ["https://example.invalid", "https://login.other.invalid"]);
    assert.equal(login.website, "https://example.invalid");
    assert.equal(login.password, undefined);
    const fresh = createVault({ file: t.file, keyFile: t.keyFile });
    assert.deepEqual((await fresh.get(login.id))!.websites, login.websites);
    for (const [url,allowed] of [["https://sub.login.other.invalid/signin",true],["https://login.other.invalid.evil.test",false],["http://login.other.invalid",false],["https://other.invalid",false]] as [string, boolean][]) {
      const deps = fakeDeps(t, [{ tabId: "sample", url }]);
      const result = await deps.tools.callTool("vault_fill_password", { loginId: login.id, threadId: "thread-1" });
      assert.equal(deps.typed.length, allowed ? 1 : 0, url);
      assert.equal(Boolean(result.isError), !allowed);
      assert.ok(!textOf(result).includes(PASSWORD));
    }
    await t.vault.saveLogin({ website: "https://login.other.invalid", username: "sample", password: "synthetic-new-value" });
    assert.deepEqual((await t.vault.get(login.id))!.websites, login.websites, "updating a secret preserves secondary sites");
    await t.vault.update(login.id, { websites: ["example.invalid"] });
    const removed = fakeDeps(t, [{ tabId: "sample", url: "https://login.other.invalid" }]);
    assert.equal((await removed.tools.callTool("vault_fill_password", { loginId: login.id, threadId: "thread-1" })).isError, true);
    assert.equal(removed.typed.length, 0);
    const tools = fakeDeps(t, []).tools;
    const toolContact = JSON.parse(textOf(await tools.callTool("vault_save_contact", { threadId: "thread-1", emails: ["primary@example.invalid", "other@example.invalid"], phones: ["+15555550101", "+15555550102"] })));
    const contact = await t.vault.get(toolContact.contactId);
    assert.deepEqual(contact!.emails, ["primary@example.invalid", "other@example.invalid"]);
    assert.equal(contact!.email, "primary@example.invalid");
    await t.vault.update(contact!.id, { emails: ["other@example.invalid", "primary@example.invalid"], phones: ["+15555550102"] });
    const saved = await t.vault.get(contact!.id);
    assert.equal(saved!.email, "other@example.invalid");
    assert.equal(saved!.phone, "+15555550102");
    await t.vault.update(contact!.id, { email: "legacy@example.invalid" });
    assert.deepEqual((await t.vault.get(contact!.id))!.emails, ["legacy@example.invalid", "primary@example.invalid"], "legacy scalar edits preserve secondary values");
    for (const websites of ["example.invalid", [null], Array(21).fill("example.invalid"), [{ secret: "never echo this" }]]) {
      await assert.rejects(t.vault.update(login.id, { websites }), (error: Error & { status?: number }) => error.status === 400 && !error.message.includes("never echo"));
    }
    assert.equal((await t.vault.get(login.id))!.website, "https://example.invalid");
  } finally { await t.cleanup(); }
});

test("legacy encrypted records need no migration and repeated CSV exports retain every value", async () => {
  const t = await tempVault();
  try {
    const key = await loadOrCreateKey(t.keyFile);
    await writeFile(t.file, JSON.stringify(encrypt(key, { items: [{id:"old",type:"login",title:"Old",website:"https://old.invalid",password:PASSWORD}] })));
    const legacy = createVault({ file: t.file, keyFile: t.keyFile });
    const old = await legacy.get("old");
    assert.equal(old!.website, "https://old.invalid");
    assert.equal(old!.password, undefined);
    await legacy.update("old", { websites: ["old.invalid", "other.invalid"] });
    const csv = await legacy.exportCsv();
    assert.match(csv, /^name,url,username,password,note,websites/);
    assert.match(csv, /other.invalid/);
    await legacy.create({type:"contact",emails:["first@example.invalid","second@example.invalid"],phones:["111","222"]});
    const contacts = await legacy.exportCsv("contact");
    assert.match(contacts, /kind,note,emails,phones/);
    assert.match(contacts, /second@example.invalid/);
    assert.match(contacts, /222/);
  } finally { await t.cleanup(); }
});

// ---------- vault_secret_file: token file lifecycle ----------

function lifecycleTools(t: TempVault, opts: { now: () => number; ttl?: number; slug?: string }) {
  const tools = createBotTools({
    vault: t.vault,
    findBotByThread: async (id) => (id === "thread-1" ? { slug: opts.slug ?? "scout" } : id === "thread-2" ? { slug: "other" } : null),
    listTabs: async () => [],
    typeIntoTab: async () => {},
    tokenDir: path.join(t.dir, "bot-secrets"),
    secretFileTtlMs: opts.ttl ?? 60 * 60 * 1000,
    now: opts.now,
  });
  t.pending.push(tools.ready);
  return tools;
}

test("token files are written whole, private, named for their Bot, in a private folder", async () => {
  const t = await tempVault();
  const tools = lifecycleTools(t, { now: () => Date.now() });
  try {
    const token = await t.vault.create({ type: "login", website: "api.example.com", password: "tok-abc", botCanRead: true });
    const out = JSON.parse(textOf(await tools.callTool("vault_secret_file", { loginId: token.id, threadId: "thread-1" })));
    assert.equal(path.dirname(out.file), path.join(t.dir, "bot-secrets"));
    assert.match(path.basename(out.file), /^scout\.[0-9a-z]+\.[0-9a-f]{32}$/);
    assert.equal(await readFile(out.file, "utf8"), "tok-abc");
    if (process.platform !== "win32") {
      assert.equal((await stat(out.file)).mode & 0o777, 0o600);
      assert.equal((await stat(path.dirname(out.file))).mode & 0o777, 0o700);
    }
    // No half-written leftovers next to it.
    assert.deepEqual((await readdir(path.join(t.dir, "bot-secrets"))).filter((name) => name.startsWith(".partial-")), []);
  } finally {
    tools.stop();
    await t.cleanup();
  }
});

test("start-up sweeps expired and stray token files, keeps a live one, and tightens the folder", async () => {
  const t = await tempVault();
  const dir = path.join(t.dir, "bot-secrets");
  const clock = Date.parse("2026-12-14T10:00:00Z");
  const hex = "0".repeat(32);
  await mkdir(dir, { recursive: true, mode: 0o755 });
  if (process.platform !== "win32") await chmod(dir, 0o755);
  const expired = path.join(dir, `scout.${(clock - 2 * 60 * 60 * 1000).toString(36)}.${hex}`);
  const live = path.join(dir, `scout.${(clock - 5 * 60 * 1000).toString(36)}.${"1".repeat(32)}`);
  const future = path.join(dir, `scout.${(clock + 365 * 24 * 60 * 60 * 1000).toString(36)}.${"2".repeat(32)}`);
  const legacy = path.join(dir, "a".repeat(32)); // a name from before this version
  const crashed = path.join(dir, `.partial-${"b".repeat(32)}`);
  for (const file of [expired, live, future, legacy, crashed]) await writeFile(file, "secret", { mode: 0o600 });
  const old = new Date(clock - 10 * 60 * 1000);
  await utimes(crashed, old, old);
  const tools = lifecycleTools(t, { now: () => clock });
  try {
    await tools.ready;
    assert.deepEqual(await readdir(dir), [path.basename(live)], "only the file still within its TTL survives a restart");
    if (process.platform !== "win32") assert.equal((await stat(dir)).mode & 0o777, 0o700);
  } finally {
    tools.stop();
    await t.cleanup();
  }
});

test("a periodic sweep removes token files once their TTL passes, by the time in their name", async () => {
  const t = await tempVault();
  let clock = Date.parse("2026-12-14T10:00:00Z");
  const tools = lifecycleTools(t, { now: () => clock, ttl: 10 * 60 * 1000 });
  try {
    const token = await t.vault.create({ type: "login", website: "api.example.com", password: "tok-abc", botCanRead: true });
    const first = JSON.parse(textOf(await tools.callTool("vault_secret_file", { loginId: token.id, threadId: "thread-1" }))).file;
    clock += 6 * 60 * 1000;
    const second = JSON.parse(textOf(await tools.callTool("vault_secret_file", { loginId: token.id, threadId: "thread-1" }))).file;
    // A Bot touching its file doesn't extend its life: the name, not the mtime, says when it was made.
    const later = new Date(clock + 60 * 60 * 1000);
    await utimes(first, later, later);
    clock += 5 * 60 * 1000;
    assert.equal(await tools.sweepTokens(), 1);
    assert.deepEqual(await readdir(path.join(t.dir, "bot-secrets")), [path.basename(second)]);
    clock += 6 * 60 * 1000;
    assert.equal(await tools.sweepTokens(), 1);
    assert.deepEqual(await readdir(path.join(t.dir, "bot-secrets")), []);
  } finally {
    tools.stop();
    await t.cleanup();
  }
});

test("deleting a Bot removes its token files now, and only its own", async () => {
  const t = await tempVault();
  const tools = lifecycleTools(t, { now: () => Date.now() });
  try {
    const token = await t.vault.create({ type: "login", website: "api.example.com", password: "tok-abc", botCanRead: true });
    const mine = JSON.parse(textOf(await tools.callTool("vault_secret_file", { loginId: token.id, threadId: "thread-1" }))).file;
    const theirs = JSON.parse(textOf(await tools.callTool("vault_secret_file", { loginId: token.id, threadId: "thread-2" }))).file;
    assert.match(path.basename(theirs), /^other\./);
    await tools.dropBotTokens("scout");
    assert.deepEqual(await readdir(path.join(t.dir, "bot-secrets")), [path.basename(theirs)]);
    await assert.rejects(readFile(mine, "utf8"));
  } finally {
    tools.stop();
    await t.cleanup();
  }
});

test("an odd slug still gets a sweepable, attributable token file name", async () => {
  const t = await tempVault();
  const tools = lifecycleTools(t, { now: () => Date.now(), slug: "--Weird Slug!" });
  try {
    const token = await t.vault.create({ type: "login", website: "api.example.com", password: "tok-abc", botCanRead: true });
    const file = JSON.parse(textOf(await tools.callTool("vault_secret_file", { loginId: token.id, threadId: "thread-1" }))).file;
    assert.match(path.basename(file), /^weird-slug-\.[0-9a-z]+\.[0-9a-f]{32}$/);
    assert.equal(await tools.sweepTokens(), 0, "a fresh file isn't swept");
    await tools.dropBotTokens("--Weird Slug!");
    assert.deepEqual(await readdir(path.join(t.dir, "bot-secrets")), []);
  } finally {
    tools.stop();
    await t.cleanup();
  }
});
