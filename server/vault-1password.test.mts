// A 1Password pull runs the real `op` CLI; these tests run a fake one from a folder at the front of
// PATH, so argument handling, the child environment and the error mapping are exercised for real.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createVault, type Vault } from "./vault.mts";
import { createBotTools, type BotToolsDeps, type ToolResult } from "./vault-mcp.mts";
import { ONEPASSWORD_CLI_URL, findOp, listVaults, mapItem, opCommand, pullVault } from "./vault-1password.mts";

const windows = process.platform === "win32";
const TOKEN = "ops_TESTTOKEN0123456789abcdefghij";
const VAULT_ID = "vault-work";

// Answers `op vault list`, `op item list --vault …` and `op item get …` from fixture files, and
// records which arguments and environment it was given.
const SHIM = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const dir = process.env.FAKE_OP_DIR;
if (process.env.FAKE_OP_LOG) {
  appendFileSync(process.env.FAKE_OP_LOG, JSON.stringify({ args, envToken: Boolean(process.env.OP_SERVICE_ACCOUNT_TOKEN), tokenTail: (process.env.OP_SERVICE_ACCOUNT_TOKEN || "").slice(-4), opKeys: Object.keys(process.env).filter((key) => /^OP_/i.test(key)).sort(), argvHasToken: args.some((arg) => arg.startsWith("ops_")) }) + "\\n");
}
const mode = process.env.FAKE_OP_MODE || "ok";
if (mode === "auth") {
  process.stderr.write("[ERROR] 2026/01/01 401: invalid service account token\\n");
  process.exit(1);
}
if (mode === "ratelimit") {
  process.stderr.write("[ERROR] 429 Too Many Requests: hourly read limit reached\\n");
  process.exit(1);
}
if (mode === "echo") {
  process.stderr.write("failed for token " + process.env.OP_SERVICE_ACCOUNT_TOKEN + "\\n");
  process.exit(1);
}
if (mode === "garbage") {
  process.stdout.write("op: something went sideways\\n");
  process.exit(0);
}
if (mode === "slow") await new Promise((resolve) => setTimeout(resolve, 8000));
const read = (name) => readFileSync(path.join(dir, name), "utf8");
if (args[0] === "vault" && args[1] === "list") process.stdout.write(read("vaults.json"));
else if (args[0] === "item" && args[1] === "list") process.stdout.write(read("items-" + args[args.indexOf("--vault") + 1] + ".json"));
else if (args[0] === "item" && args[1] === "get") process.stdout.write(read(args[2] + ".json"));
else {
  process.stderr.write("fake op: unexpected arguments " + args.join(" ") + "\\n");
  process.exit(2);
}
`;

const VAULTS = [{ id: VAULT_ID, name: "Work" }, { id: "vault-empty", name: "Empty", items: 0 }];

const ITEM_LIST = [
  { id: "item-github", title: "GitHub", vault: { id: VAULT_ID, name: "Work" }, category: "LOGIN", urls: [{ href: "https://github.com", label: "website", primary: true }], additional_information: "octo@example.com" },
  { id: "item-multi", title: "Acme", category: "LOGIN", urls: [{ href: "https://app.acme.test", primary: false }, { href: "https://acme.test", primary: true }, { href: "https://admin.acme.test", primary: false }] },
  { id: "item-apikey", title: "Acme API key", category: "API_CREDENTIAL" },
  { id: "item-leaky", title: "Leaky", category: "LOGIN", urls: [{ href: "https://user:pw@leaky.test/login", primary: true }] },
  { id: "item-note", title: "Safe combination", category: "SECURE_NOTE" },
  { id: "item-card", title: "Company card", category: "CREDIT_CARD" },
];

const ITEMS: Record<string, unknown> = {
  "item-github": {
    id: "item-github", title: "GitHub", category: "LOGIN",
    urls: [{ href: "https://github.com", label: "website", primary: true }],
    fields: [
      { id: "username", label: "username", purpose: "USERNAME", type: "STRING", value: "octo@example.com" },
      { id: "password", label: "password", purpose: "PASSWORD", type: "CONCEALED", value: "gh-website-secret" },
      { id: "notesPlain", label: "notesPlain", purpose: "NOTES", type: "STRING", value: "Use for work" },
    ],
  },
  "item-multi": {
    id: "item-multi", title: "Acme", category: "LOGIN",
    urls: [{ href: "https://app.acme.test", primary: false }, { href: "https://acme.test", primary: true }, { href: "https://admin.acme.test", primary: false }],
    fields: [
      { id: "username", label: "username", purpose: "USERNAME", value: "ada" },
      { id: "password", label: "password", purpose: "PASSWORD", value: "acme-secret" },
    ],
  },
  // API credentials keep their host in a field rather than urls[].
  // The shape `op item get` really returns: the secret is a concealed field called "credential"
  // with no purpose at all.
  "item-apikey": {
    id: "item-apikey", title: "Acme API key", category: "API_CREDENTIAL",
    urls: [],
    fields: [
      { id: "hostname", label: "hostname", type: "STRING", value: "https://api.acme.test" },
      { id: "credential", label: "credential", type: "CONCEALED", value: "api-token-secret" },
      { id: "notesPlain", label: "notesPlain", purpose: "NOTES", type: "STRING", value: "Rotate every 90 days" },
    ],
  },
  // Credentials in the URL, and concealed fields that must stay out of Bot-visible metadata.
  "item-leaky": {
    id: "item-leaky", title: "Leaky", category: "LOGIN",
    urls: [{ href: "https://user:pw@leaky.test/login", primary: true }],
    fields: [
      { id: "username", label: "username", purpose: "USERNAME", type: "STRING", value: "ada" },
      { id: "password", label: "password", purpose: "PASSWORD", type: "CONCEALED", value: "  spaced-secret  " },
      { id: "extra-host", label: "hostname", type: "CONCEALED", value: "https://hidden.test" },
    ],
  },
};

function withPath(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  return { ...env, [key]: [dir, env[key] ?? ""].filter(Boolean).join(path.delimiter) };
}

/** An environment whose PATH is only `dir`, so an `op` installed on this machine can't answer. */
function onlyPath(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "PATH")), PATH: dir };
}

type Shim = {
  /** Environment for one `op` call; `mode` picks how the fake behaves. */
  env: (mode?: string) => NodeJS.ProcessEnv;
  /** Rewrites a fixture between calls. */
  write: (name: string, value: unknown) => Promise<void>;
  /** Every call the fake saw, in order. */
  calls: () => Promise<{ args: string[]; envToken: boolean; tokenTail: string; opKeys: string[]; argvHasToken: boolean }[]>;
};

async function fakeOp(t: TestContext): Promise<Shim> {
  const root = await mkdtemp(path.join(tmpdir(), "fake-op-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const bin = path.join(root, "bin");
  const fixtures = path.join(root, "fixtures");
  await mkdir(bin, { recursive: true });
  await mkdir(fixtures, { recursive: true });
  await writeFile(path.join(fixtures, "fake-op.mjs"), SHIM, "utf8");
  const write = async (name: string, value: unknown) => writeFile(path.join(fixtures, name), typeof value === "string" ? value : JSON.stringify(value), "utf8");
  await write("vaults.json", VAULTS);
  await write(`items-${VAULT_ID}.json`, ITEM_LIST);
  for (const [name, item] of Object.entries(ITEMS)) await write(`${name}.json`, item);
  if (windows) {
    await writeFile(path.join(bin, "op.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0..\\fixtures\\fake-op.mjs" %*\r\n`, "utf8");
  } else {
    await writeFile(path.join(bin, "op"), SHIM, "utf8");
    await chmod(path.join(bin, "op"), 0o755);
  }
  const log = path.join(root, "calls.log");
  return {
    env: (mode = "ok") => ({ ...withPath({ ...process.env }, bin), FAKE_OP_DIR: fixtures, FAKE_OP_LOG: log, FAKE_OP_MODE: mode }),
    write,
    calls: async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  };
}

async function tempVault(t: TestContext): Promise<Vault & { dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "op-vault-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return Object.assign(createVault({ file: path.join(dir, "vault.enc"), keyFile: path.join(dir, ".vault-key") }), { dir });
}

const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("\n");
const statusOf = (error: unknown) => (error as { status?: number }).status;
const messageOf = (error: unknown) => (error as Error).message;

test("the token goes to the child's environment and never into its arguments", async (t) => {
  const shim = await fakeOp(t);
  const vaults = await listVaults({ token: TOKEN, env: shim.env() });
  assert.deepEqual(vaults, [{ id: VAULT_ID, name: "Work" }, { id: "vault-empty", name: "Empty" }]);
  const calls = await shim.calls();
  assert.deepEqual(calls, [{ args: ["vault", "list", "--format=json"], envToken: true, tokenTail: TOKEN.slice(-4), opKeys: ["OP_SERVICE_ACCOUNT_TOKEN"], argvHasToken: false }]);
  const previous = process.env.OP_SERVICE_ACCOUNT_TOKEN;
  assert.equal(previous, undefined, "the gateway's own environment is never given the token");
});

test("a Windows .cmd shim runs through cmd.exe with quoted arguments, never a shell string", () => {
  const shimCmd = "C:\\Users\\Test User\\bin\\op.cmd";
  const wrapped = opCommand(shimCmd, ["item", "get", "abc"], "win32");
  assert.match(wrapped.command, /cmd\.(exe|com)$/i);
  assert.equal(wrapped.windowsVerbatimArguments, true);
  assert.deepEqual(wrapped.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(wrapped.args[3], '""C:\\Users\\Test User\\bin\\op.cmd" "item" "get" "abc""');
  assert.ok(wrapped.args[3].startsWith('""') && wrapped.args[3].endsWith('""'), "the line is wrapped so cmd.exe keeps its quotes");
  assert.deepEqual(opCommand("/usr/local/bin/op", ["vault", "list"], "linux"), { command: "/usr/local/bin/op", args: ["vault", "list"] });
});

test("a pull maps 1Password items to Vault logins and counts what it left alone", async (t) => {
  const shim = await fakeOp(t);
  assert.ok(findOp(shim.env()), "the fake op is found on PATH");
  const result = await pullVault({ token: TOKEN, vaultId: VAULT_ID, env: shim.env() });
  assert.equal(result.ignored, 2, "the secure note and the credit card are counted, not imported");
  assert.deepEqual(result.items.map((item) => item.title), ["GitHub", "Acme", "Acme API key", "Leaky"]);

  const [github, acme, apiKey, leaky] = result.items;
  const { source, ...githubFields } = github;
  assert.deepEqual(githubFields, { type: "login", title: "GitHub", websites: ["https://github.com"], username: "octo@example.com", password: "gh-website-secret", hints: "Use for work", botCanRead: false });
  assert.deepEqual(source, { provider: "1password", vaultId: VAULT_ID, itemId: "item-github" }, "each login carries the item it came from");
  assert.deepEqual(acme.websites, ["https://acme.test", "https://app.acme.test", "https://admin.acme.test"], "the primary URL comes first and the rest keep their order");
  assert.deepEqual(apiKey.websites, ["https://api.acme.test"], "an API credential's host field is its site");
  assert.equal(apiKey.password, "api-token-secret", "an API credential's secret is its concealed credential field");
  assert.equal(leaky.password, "  spaced-secret  ", "a password keeps its own leading and trailing spaces");
  assert.deepEqual(leaky.websites, ["https://leaky.test/login"], "credentials in a URL never reach a Bot-visible site");
  assert.equal(leaky.hints, "", "a concealed field is not a note");
  for (const item of result.items) assert.equal(item.botCanRead, false, "nothing pulled is readable by a Bot");

  const seen = (await shim.calls()).map((call) => call.args.join(" "));
  assert.deepEqual(seen.slice(0, 2), [`item list --vault ${VAULT_ID} --format=json`, `item get item-github --vault ${VAULT_ID} --format=json`]);
  assert.ok(seen.every((line) => line.startsWith("item list ") || line.includes(` --vault ${VAULT_ID} `)), "every read names the chosen vault");
  assert.ok(!seen.some((line) => line.includes("item-note") || line.includes("item-card")), "a skipped category is never read");
});

test("missing op, a rejected token, a read limit, bad JSON and a timeout each get a readable message", async (t) => {
  const shim = await fakeOp(t);
  const noCli = await mkdtemp(path.join(tmpdir(), "no-op-"));
  t.after(() => rm(noCli, { recursive: true, force: true }));
  await assert.rejects(() => listVaults({ token: TOKEN, env: onlyPath(process.env, noCli) }), (error: unknown) => {
    assert.equal(statusOf(error), 503);
    assert.match(messageOf(error), /Install it from https:\/\/developer\.1password\.com/);
    assert.ok(messageOf(error).includes(ONEPASSWORD_CLI_URL));
    return true;
  });

  await assert.rejects(() => listVaults({ token: TOKEN, env: shim.env("auth") }), (error: unknown) => {
    assert.equal(statusOf(error), 400);
    assert.match(messageOf(error), /rejected this service-account token/);
    return true;
  });

  await assert.rejects(() => pullVault({ token: TOKEN, vaultId: VAULT_ID, env: shim.env("ratelimit") }), (error: unknown) => {
    assert.equal(statusOf(error), 429);
    assert.match(messageOf(error), /read limit/);
    return true;
  });

  await assert.rejects(() => listVaults({ token: TOKEN, env: shim.env("garbage") }), (error: unknown) => {
    assert.equal(statusOf(error), 502);
    assert.ok(!messageOf(error).includes("sideways"), "the CLI's own output is never echoed");
    return true;
  });

  await assert.rejects(() => listVaults({ token: TOKEN, env: shim.env("slow"), timeoutMs: 300 }), (error: unknown) => {
    assert.equal(statusOf(error), 504);
    assert.match(messageOf(error), /didn't answer in time/);
    return true;
  });
});

test("nothing a failed call reports contains the token", async (t) => {
  const shim = await fakeOp(t);
  await assert.rejects(() => listVaults({ token: TOKEN, env: shim.env("echo") }), (error: unknown) => {
    assert.ok(!messageOf(error).includes(TOKEN), "the token is redacted out of the CLI's stderr");
    assert.match(messageOf(error), /1Password CLI failed/);
    return true;
  });
});

test("a vault id that would read as an option is refused before anything runs", async (t) => {
  const shim = await fakeOp(t);
  for (const vaultId of ["-vault-work", "--help", "vault work", ""]) {
    await assert.rejects(() => pullVault({ token: TOKEN, vaultId, env: shim.env() }), (error: unknown) => {
      assert.equal(statusOf(error), 400);
      return true;
    });
  }
  assert.deepEqual(await shim.calls(), [], "no process is started for a bad vault id");
});

test("a pull lands in the Vault: dedupe on re-pull, a cleared password clears, Bots never read a pulled login", async (t) => {
  const shim = await fakeOp(t);
  const vault = await tempVault(t);
  // Saved before the first pull: the GitHub login is updated, the Acme login loses a password that was cleared.
  await vault.create({ type: "login", website: "https://github.com", username: "octo@example.com", password: "old-github-secret" });
  await vault.create({ type: "login", website: "https://acme.test", username: "ada", password: "stale-acme-secret" });

  const pull = async () => {
    const { items, ignored } = await pullVault({ token: TOKEN, vaultId: VAULT_ID, env: shim.env() });
    const counts = await vault.importItems(items, { replacePasswords: true });
    return { ...counts, ignored };
  };

  assert.deepEqual(await pull(), { added: 2, updated: 2, skipped: 0, ignored: 2 });
  const logins = (await vault.list()).filter((item) => item.type === "login");
  assert.deepEqual(logins.map((login) => login.domain).sort(), ["acme.test", "api.acme.test", "github.com", "leaky.test"], "the two saved logins were updated, the API key and the new login were added");
  for (const login of logins) assert.notEqual(login.botCanRead, true, "no pulled login is readable by a Bot");
  const acme = logins.find((login) => login.domain === "acme.test")!;
  assert.deepEqual(acme.websites, ["https://acme.test", "https://app.acme.test", "https://admin.acme.test"]);
  assert.equal(acme.hasPassword, true);
  assert.equal((await vault.get(acme.id, { reveal: true }))!.password, "acme-secret", "the pull's password replaces the saved one");
  const github = logins.find((login) => login.domain === "github.com")!;
  assert.equal((await vault.get(github.id, { reveal: true }))!.password, "gh-website-secret");

  // Same fixtures again: nothing changes.
  assert.deepEqual(await pull(), { added: 0, updated: 0, skipped: 4, ignored: 2 });

  // 1Password drops the Acme password, so the Vault drops it too instead of keeping the old one.
  await shim.write("item-multi.json", { ...(ITEMS["item-multi"] as { fields: unknown[] }), fields: [{ id: "username", label: "username", purpose: "USERNAME", value: "ada" }, { id: "password", label: "password", purpose: "PASSWORD", value: "" }] });
  assert.deepEqual(await pull(), { added: 0, updated: 1, skipped: 3, ignored: 2 });
  const cleared = (await vault.list()).find((login) => login.domain === "acme.test")!;
  assert.equal(cleared.hasPassword, false, "a password cleared in 1Password clears in the Vault");
});


test("an inherited OP_* variable never reaches the child, and ours does", async (t) => {
  const shim = await fakeOp(t);
  const env = { ...shim.env(), OP_CONNECT_HOST: "https://elsewhere.test", op_account: "elsewhere", OP_SERVICE_ACCOUNT_TOKEN: "inherited-token" };
  await listVaults({ token: TOKEN, env });
  const [call] = await shim.calls();
  assert.deepEqual(call.opKeys, ["OP_SERVICE_ACCOUNT_TOKEN"], "an inherited OP_CONNECT_HOST would send the call somewhere else");
  assert.equal(call.tokenTail, TOKEN.slice(-4), "the pasted token wins over an inherited one");
});

test("findOp only takes an absolute PATH entry that is a regular file", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "op-path-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const folders = path.join(root, "folders");
  await mkdir(bin, { recursive: true });
  await mkdir(path.join(folders, "op"), { recursive: true });
  assert.equal(findOp({ PATH: folders }), null, "a directory named op is not the CLI");
  const binFile = path.join(bin, windows ? "op.cmd" : "op");
  await writeFile(binFile, windows ? "@echo off\r\n" : "#!/bin/sh\n", "utf8");
  if (!windows) await chmod(binFile, 0o755);
  // A relative entry that names this very folder is still ignored. (Computed from the temp root, so it
  // stays relative on Windows too, where the working directory can be on another drive.)
  assert.equal(findOp({ PATH: path.relative(path.dirname(root), bin) }), null, "a relative PATH entry is ignored, even with a file in it");
  assert.equal(findOp({ PATH: `${root}${path.delimiter}${bin}` }), binFile);
  assert.ok(statSync(findOp({ PATH: bin })!).isFile());
});

test("an item id that isn't a plain id is never handed to the CLI", async (t) => {
  const shim = await fakeOp(t);
  await shim.write(`items-${VAULT_ID}.json`, [
    ...ITEM_LIST,
    { id: "%OP_SERVICE_ACCOUNT_TOKEN%&whoami", title: "Expansion", category: "LOGIN" },
    { id: "-rf", title: "Option", category: "LOGIN" },
    { id: "x".repeat(80), title: "Too long", category: "LOGIN" },
  ]);
  const result = await pullVault({ token: TOKEN, vaultId: VAULT_ID, env: shim.env() });
  assert.equal(result.ignored, 5, "the three unusable ids are counted, not read");
  const seen = (await shim.calls()).map((call) => call.args.join(" "));
  assert.ok(!seen.some((line) => line.includes("%") || line.includes("&")), "nothing with a metacharacter reaches cmd.exe");
  assert.ok(!seen.some((line) => line.includes("get -rf")), "a leading - never reaches the CLI as an option");
});

test("mapItem reads a real API credential, keeps a password verbatim and drops concealed metadata", () => {
  const credential = mapItem({ title: "API", urls: [{ href: "https://api.test" }], fields: [
    { id: "credential", label: "credential", type: "CONCEALED", value: "tok-123" },
    { id: "extra-host", label: "hostname", type: "CONCEALED", value: "https://hidden.test" },
    { id: "notesPlain", purpose: "NOTES", type: "CONCEALED", value: "a secret note" },
  ] })!;
  assert.equal(credential.password, "tok-123", "the concealed credential field is the secret");
  assert.deepEqual(credential.websites, ["https://api.test"], "a concealed field never becomes a website");
  assert.equal(credential.hints, "", "a concealed field never becomes a hint");
  assert.equal(credential.botCanRead, false);

  const padded = mapItem({ title: "P", urls: [{ href: "https://p.test" }], fields: [{ purpose: "PASSWORD", type: "CONCEALED", value: "  spaced  " }] })!;
  assert.equal(padded.websites.length, 1);

  // A custom field on a Login is information, not a place a Bot may fill the password.
  const custom = mapItem({ title: "C", category: "LOGIN", urls: [{ href: "https://login.test", primary: true }], fields: [
    { id: "extra", label: "server", type: "STRING", value: "https://elsewhere.test" },
    { purpose: "PASSWORD", type: "CONCEALED", value: "pw" },
  ] }, "LOGIN")!;
  assert.deepEqual(custom.websites, ["https://login.test"], "an informational field never becomes a fill origin");

  // An API credential with no urls[] of its own keeps its host field.
  const credentialHost = mapItem({ title: "H", fields: [{ id: "hostname", label: "hostname", type: "STRING", value: "https://api.test" }, { id: "credential", type: "CONCEALED", value: "tok" }] }, "API_CREDENTIAL")!;
  assert.deepEqual(credentialHost.websites, ["https://api.test"]);
  assert.equal(padded.password, "  spaced  ", "a password keeps its own edges");

  const empty = mapItem({ title: "E", urls: [{ href: "https://e.test" }], fields: [{ purpose: "PASSWORD", type: "CONCEALED", value: "" }] })!;
  assert.equal(empty.password, "", "a field 1Password holds empty is a clear");
  const absent = mapItem({ title: "N", urls: [{ href: "https://n.test" }], fields: [{ purpose: "USERNAME", value: "ada" }] })!;
  assert.ok(!("password" in absent), "an item with no password field says nothing about the saved password");
});

test("a password field cleared in 1Password clears; one that was never mapped does not", async (t) => {
  const vault = await tempVault(t);
  await vault.create({ type: "login", website: "https://empty.test", username: "ada", password: "old-empty" });
  await vault.create({ type: "login", website: "https://nopass.test", username: "ada", password: "keep-me" });
  const counts = await vault.importItems([
    { type: "login", title: "Empty", websites: ["https://empty.test"], username: "ada", password: "", hints: "", botCanRead: false },
    { type: "login", title: "No password", websites: ["https://nopass.test"], username: "ada", hints: "", botCanRead: false },
  ], { replacePasswords: true });
  assert.deepEqual(counts, { added: 0, updated: 1, skipped: 1 });
  const cleared = (await vault.list()).find((login) => login.domain === "empty.test")!;
  assert.equal(cleared.hasPassword, false);
  const kept = (await vault.list()).find((login) => login.domain === "nopass.test")!;
  assert.equal((await vault.get(kept.id, { reveal: true }))!.password, "keep-me", "a missing field leaves the saved password alone");
});

test("a pull never overwrites a login a Bot may read", async (t) => {
  const shim = await fakeOp(t);
  const vault = await tempVault(t);
  const readable = await vault.create({ type: "login", website: "https://github.com", username: "octo@example.com", password: "readable-api-token", botCanRead: true });
  const { items } = await pullVault({ token: TOKEN, vaultId: VAULT_ID, env: shim.env() });
  const counts = await vault.importItems(items, { replacePasswords: true });
  assert.equal(counts.skipped, 1, "the readable login is left alone and counted");
  const after = await vault.get(readable.id, { reveal: true });
  assert.equal(after!.password, "readable-api-token", "a Bot-readable token keeps its own secret");
  assert.equal(after!.botCanRead, true);
});

test("a token with a control character is refused before the CLI is started", async (t) => {
  const shim = await fakeOp(t);
  for (const token of ["ops_WITHNUL\u0000TOKEN", "ops_WITH\nNEWLINE", "ops_WITH\u007fDEL"]) {
    await assert.rejects(() => listVaults({ token, env: shim.env() }), (error: unknown) => {
      assert.equal(statusOf(error), 400);
      assert.ok(!messageOf(error).includes("ops_"), "the message never quotes what was pasted");
      return true;
    });
  }
  assert.deepEqual(await shim.calls(), [], "no process is started for a token that can't be one");
});

test("a pull stops at its own deadline instead of one call at a time", async (t) => {
  const shim = await fakeOp(t);
  await assert.rejects(() => pullVault({ token: TOKEN, vaultId: VAULT_ID, env: shim.env("slow"), timeoutMs: 5000, deadlineMs: 300 }), (error: unknown) => {
    assert.equal(statusOf(error), 504);
    return true;
  });
});

test("two items on one host with no username stay two logins across pulls", async (t) => {
  const vault = await tempVault(t);
  const staging = { type: "login" as const, title: "Acme staging key", websites: ["https://api.acme.test"], username: "", password: "staging-secret", hints: "", botCanRead: false as const, source: { provider: "1password" as const, vaultId: VAULT_ID, itemId: "item-staging" } };
  const production = { ...staging, title: "Acme production key", password: "production-secret", source: { provider: "1password" as const, vaultId: VAULT_ID, itemId: "item-production" } };
  assert.deepEqual(await vault.importItems([staging, production], { replacePasswords: true }), { added: 2, updated: 0, skipped: 0 });
  const logins = (await vault.list()).filter((login) => login.type === "login");
  assert.equal(logins.length, 2, "the second credential did not collapse into the first");
  assert.deepEqual(logins.map((login) => login.title).sort(), ["Acme production key", "Acme staging key"]);
  const secrets = await Promise.all(logins.map(async (login) => (await vault.get(login.id, { reveal: true }))!.password));
  assert.deepEqual(secrets.sort(), ["production-secret", "staging-secret"], "each keeps its own secret");

  // A re-pull matches on the item it came from, not on the shared host.
  assert.deepEqual(await vault.importItems([{ ...staging, password: "staging-rotated" }, production], { replacePasswords: true }), { added: 0, updated: 1, skipped: 1 });
  const rotated = (await vault.list()).find((login) => login.title === "Acme staging key")!;
  assert.equal((await vault.get(rotated.id, { reveal: true }))!.password, "staging-rotated");
  assert.equal((await vault.list()).find((login) => login.title === "Acme production key")!.hasPassword, true);
  assert.ok(!JSON.stringify(await vault.list()).includes("1password"), "the upstream id is never part of what the app sees");
});

test("the service-account token never reaches the app, a Bot, a CSV export or the vault file", async (t) => {
  const shim = await fakeOp(t);
  const vault = await tempVault(t);
  const source = await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.deepEqual(source, { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: null });

  const { items } = await pullVault({ token: TOKEN, vaultId: VAULT_ID, env: shim.env() });
  await vault.importItems(items, { replacePasswords: true });
  await vault.setSource({ lastPullAt: "2026-12-19T10:00:00.000Z" });

  const sources = await vault.sources();
  assert.deepEqual(sources, { onepassword: { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T10:00:00.000Z" } });
  assert.ok(!JSON.stringify(sources).includes(TOKEN), "GET /api/vault/sources never carries the token");

  const tools = createBotTools({
    vault,
    findBotByThread: async (id) => (id === "thread-1" ? { slug: "scout", name: "Scout", mainThreadId: "thread-1" } : null),
    listTabs: async () => [],
    typeIntoTab: async () => {},
    secretsDir: path.join(vault.dir, "t3-secrets"),
    tokenDir: path.join(vault.dir, "bot-secrets"),
  } as BotToolsDeps);
  t.after(() => (tools.ready as Promise<unknown>).catch(() => {}));
  const listed = textOf(await tools.callTool("vault_list", {}));
  assert.ok(!listed.includes(TOKEN), "vault_list never carries the token");
  assert.ok(!listed.includes("api-token-secret"), "vault_list never carries an item secret either");

  const csv = await vault.exportCsv("login");
  assert.ok(csv.includes("Acme"), "the export holds the pulled logins");
  assert.ok(!csv.includes(TOKEN), "a CSV export never carries the token");

  const stored = await readFile(path.join(vault.dir, "vault.enc"), "utf8");
  assert.ok(!stored.includes(TOKEN), "the token is not in the vault file in plain text");

  // A fresh instance (or a node-synced vault.enc) sees the connection without a restart.
  await vault.reload();
  assert.equal(await vault.sourceToken(), TOKEN);
  assert.deepEqual(await vault.sources(), { onepassword: { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T10:00:00.000Z" } });
});
