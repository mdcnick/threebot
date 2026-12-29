// A Vault source (the opt-in 1Password connection) has to survive every other Vault write, clear on
// reload, and never hand its token to the app. The routes are driven directly here.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createVault, decrypt, loadOrCreateKey, type Vault } from "./vault.mts";
import { createVaultRoutes, type OnePasswordSource } from "./routes/vault.mts";

const TOKEN = "ops_SOURCETOKEN0123456789abcdefgh";
const VAULT_ID = "vault-work";
const SUMMARY = { id: "1password" as const, vaultId: VAULT_ID, vaultName: "Work", lastPullAt: null };

type TempVault = Vault & { dir: string; reopen: () => Vault };

async function tempVault(t: TestContext): Promise<TempVault> {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-sources-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const open = () => createVault({ file: path.join(dir, "vault.enc"), keyFile: path.join(dir, ".vault-key") });
  // A second instance reads the same files, standing in for a node that synced vault.enc over.
  return Object.assign(open(), { dir, reopen: open });
}

type Call = { status: number; body: any; headers: Record<string, string>; handled: boolean };

function harness(vault: Vault, client?: OnePasswordSource) {
  const routes = createVaultRoutes({
    vault,
    onePassword: client,
    requireJson: () => {},
    readBody: async (req) => ((req as unknown as { body?: unknown }).body ?? {}) as Record<string, any>,
    send: (res, status, body, headers = {}) => {
      Object.assign(res, { status, body, headers });
    },
  });
  return async (method: string, target: string, body?: unknown): Promise<Call> => {
    const req = { method, headers: { "content-type": "application/json" }, body } as unknown as IncomingMessage;
    const res = {} as ServerResponse & Call;
    const handled = await routes.handle(req, res, new URL(`http://gateway${target}`));
    return { handled, status: res.status, body: res.body, headers: res.headers ?? {} };
  };
}

test("generate endpoint returns only a redacted login and prevents duplicate or token writes", async (t) => {
  const vault = await tempVault(t);
  const request = harness(vault);
  const generate = (body: unknown) => request("POST", "/api/vault/generate", body);
  const input = { website: "https://example.test", username: "fixture" };
  const first = await generate(input);
  assert.equal(first.status, 200);
  assert.equal(first.headers["cache-control"], "no-store");
  assert.equal(first.body.hasPassword, true);
  assert.equal(first.body.botCanRead, false);
  assert.ok(!("password" in first.body));
  assert.equal((await generate(input)).status, 409);
  assert.equal((await generate({ ...input, username: "token", botCanRead: true })).status, 400);
  assert.deepEqual(await vault.reopen().list(), [first.body]);
});

test("a connected source survives create, update, remove, saveLogin and importItems", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T10:00:00.000Z" });
  const expected = { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T10:00:00.000Z" };

  const login = await vault.create({ type: "login", website: "github.com", username: "octo", password: "pw" });
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "create keeps the source");
  await vault.update(login.id, { username: "octo2" });
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "update keeps the source");
  await vault.saveLogin({ website: "gitlab.com", username: "octo", password: "pw2" });
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "saveLogin keeps the source");
  await vault.importItems([{ type: "login", website: "example.com", username: "me", password: "pw3" }]);
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "importItems keeps the source");
  await vault.remove(login.id);
  assert.deepEqual(await vault.sources(), { onepassword: expected }, "remove keeps the source");

  // Everything above is in the file, not just in memory.
  assert.deepEqual(await vault.reopen().sources(), { onepassword: expected });
  assert.equal(await vault.reopen().sourceToken(), TOKEN);
});

test("a partial update keeps the saved token, and disconnect wipes it from the vault file", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.deepEqual(await vault.setSource({ lastPullAt: "2026-12-19T11:00:00.000Z" }), { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: "2026-12-19T11:00:00.000Z" });
  assert.equal(await vault.sourceToken(), TOKEN, "a field left out keeps its saved value");

  await vault.create({ type: "login", website: "github.com", username: "octo", password: "pw" });
  assert.deepEqual(await vault.clearSource(), { ok: true });
  assert.deepEqual(await vault.sources(), { onepassword: null });
  assert.equal(await vault.sourceToken(), null);
  assert.deepEqual(await vault.reopen().sources(), { onepassword: null }, "the disconnection is saved");
  assert.equal((await vault.reopen().list()).length, 1, "the logins a source pulled stay after a disconnect");
  assert.ok(!(await readFile(path.join(vault.dir, "vault.enc"), "utf8")).includes(TOKEN));
});

test("reload picks up a vault.enc another node wrote, source included", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.equal(await vault.sourceToken(), TOKEN);

  const elsewhere = vault.reopen();
  await elsewhere.setSource({ token: "ops_SYNCEDTOKEN0123456789abcdefgh", vaultId: "vault-synced", vaultName: "Synced" });
  assert.equal(await vault.sourceToken(), TOKEN, "the cached source is served until reload");

  await vault.reload();
  assert.deepEqual(await vault.sources(), { onepassword: { id: "1password", vaultId: "vault-synced", vaultName: "Synced", lastPullAt: null } });
  assert.equal(await vault.sourceToken(), "ops_SYNCEDTOKEN0123456789abcdefgh");
});

test("the source routes answer before the item routes and are never cached", async (t) => {
  const vault = await tempVault(t);
  const call = harness(vault);
  const empty = await call("GET", "/api/vault/sources");
  assert.equal(empty.status, 200, "\"sources\" is not read as an item id");
  assert.deepEqual(empty.body, { onepassword: null });
  assert.equal(empty.headers["cache-control"], "no-store");

  const connected = await call("PUT", "/api/vault/sources/1password", { token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.equal(connected.status, 200);
  assert.deepEqual(connected.body, SUMMARY);
  assert.equal(connected.headers["cache-control"], "no-store");
  assert.ok(!JSON.stringify(connected.body).includes(TOKEN));

  const listed = await call("GET", "/api/vault/sources");
  assert.equal(listed.headers["cache-control"], "no-store");
  assert.deepEqual(listed.body, { onepassword: SUMMARY });
  assert.ok(!JSON.stringify(listed.body).includes(TOKEN), "the app never gets the token back");

  const removed = await call("DELETE", "/api/vault/sources/1password");
  assert.equal(removed.status, 200);
  assert.equal(removed.headers["cache-control"], "no-store");
  assert.deepEqual(removed.body, { ok: true });
  assert.deepEqual((await call("GET", "/api/vault/sources")).body, { onepassword: null });
});

test("the vault picker and a pull use the pasted token, else the saved one", async (t) => {
  const vault = await tempVault(t);
  const used: { token: string; vaultId?: string }[] = [];
  const client: OnePasswordSource = {
    listVaults: async ({ token }) => {
      used.push({ token });
      return [{ id: VAULT_ID, name: "Work" }, { id: "vault-two", name: "Two" }];
    },
    pull: async ({ token, vaultId }) => {
      used.push({ token, vaultId });
      return { items: [{ type: "login", title: "GitHub", websites: ["https://github.com"], username: "octo", password: "gh-secret", hints: "work", botCanRead: false, source: { provider: "1password", vaultId: VAULT_ID, itemId: "item-github" } }], ignored: 3 };
    },
  };
  const call = harness(vault, client);

  const noToken = await call("POST", "/api/vault/1password/vaults", {});
  assert.equal(noToken.status, 400, "nothing to authenticate with yet");
  assert.match(noToken.body.error, /token/i);

  const picker = await call("POST", "/api/vault/1password/vaults", { token: TOKEN });
  assert.equal(picker.status, 200);
  assert.deepEqual(picker.body, { vaults: [{ id: VAULT_ID, name: "Work" }, { id: "vault-two", name: "Two" }] });
  assert.equal(picker.headers["cache-control"], "no-store");
  assert.ok(!JSON.stringify(picker.body).includes(TOKEN), "the picker never echoes the token");

  const noVault = await call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: "" });
  assert.equal(noVault.status, 400);

  const pulled = await call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  assert.equal(pulled.status, 200);
  assert.deepEqual(pulled.body, { added: 1, updated: 0, skipped: 0, ignored: 3, source: { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: pulled.body.source.lastPullAt } });
  assert.equal(pulled.headers["cache-control"], "no-store");
  assert.ok(!JSON.stringify(pulled.body).includes(TOKEN), "a pull's result carries no token");
  assert.deepEqual(used, [{ token: TOKEN }, { token: TOKEN, vaultId: VAULT_ID }]);
  assert.equal((await vault.sources()).onepassword?.vaultName, "Work", "a pull saves the connection");
  assert.equal(await vault.sourceToken(), TOKEN);

  // A later pull with no token pasted reuses the saved one.
  const second = await call("POST", "/api/vault/1password/pull", {});
  assert.equal(second.status, 200);
  assert.deepEqual(used.at(-1), { token: TOKEN, vaultId: VAULT_ID }, "the saved token and vault are reused");
  assert.equal((await vault.list()).length, 1, "a second pull updates instead of adding");
});

test("two pulls fired at the same moment: one runs, the other is refused", async (t) => {
  const vault = await tempVault(t);
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      await gate;
      return { items: [], ignored: 0 };
    },
  });
  // Same tick, no await between them: this is the hole a double-click opens.
  const both = Promise.all([
    call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID }),
    call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID }),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  const results = await both;
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409], "only one pull runs");
});

test("a disconnect queued while a pull is running is not undone by it", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      await gate;
      return { items: [{ type: "login", title: "Pulled", websites: ["https://pulled.test"], username: "ada", password: "pw", hints: "", botCanRead: false, source: { provider: "1password", vaultId: VAULT_ID, itemId: "item-pulled" } }], ignored: 0 };
    },
  });
  const pending = call("POST", "/api/vault/1password/pull", {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Queued behind the pull's own write, not awaited first: this is the ordering that used to restore it.
  const disconnect = call("DELETE", "/api/vault/sources/1password");
  release();
  const done = await pending;
  assert.equal((await disconnect).status, 200);
  assert.equal(done.status, 200);
  assert.equal(done.body.added, 1, "the logins it read still land");
  assert.equal(done.body.source, null);
  assert.deepEqual(await vault.sources(), { onepassword: null }, "the deleted token is not written back");
});

test("a double-click cannot start two pulls at once", async (t) => {
  const vault = await tempVault(t);
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let pulls = 0;
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      pulls++;
      await gate;
      return { items: [], ignored: 0 };
    },
  });
  const first = call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = await call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID });
  assert.equal(second.status, 409);
  assert.match(second.body.error, /already running/);
  release();
  assert.equal((await first).status, 200);
  assert.equal(pulls, 1, "only one pull ran");
});

test("a failed write leaves the cached source as it was", async (t) => {
  const vault = await tempVault(t);
  const source = { id: "1password", vaultId: VAULT_ID, vaultName: "Work", lastPullAt: null };
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  // Turn the vault file into a directory, so the rename the next write needs cannot land.
  await rm(path.join(vault.dir, "vault.enc"));
  await mkdir(path.join(vault.dir, "vault.enc"));
  await assert.rejects(() => vault.clearSource());
  assert.deepEqual(await vault.sources(), { onepassword: source }, "sources are published only once the file is written");
  assert.equal(await vault.sourceToken(), TOKEN);
});

test("a pull that fails answers with no-store, like every other source route", async (t) => {
  const vault = await tempVault(t);
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      throw Object.assign(new Error("1Password's read limit for this service account was reached."), { status: 429 });
    },
  });
  const failed = await call("POST", "/api/vault/1password/pull", { token: TOKEN, vaultId: VAULT_ID });
  assert.equal(failed.status, 429);
  assert.equal(failed.headers["cache-control"], "no-store", "an error body is not cacheable either");
  assert.match(failed.body.error, /read limit/);
  assert.ok(!JSON.stringify(failed.body).includes(TOKEN));

  const listFailed = await call("POST", "/api/vault/1password/vaults", {});
  assert.equal(listFailed.status, 400);
  assert.equal(listFailed.headers["cache-control"], "no-store");
});

test("a disconnect during a pull is not undone when that pull finishes", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      await gate;
      return { items: [{ type: "login", title: "Pulled", websites: ["https://pulled.test"], username: "ada", password: "pw", hints: "", botCanRead: false, source: { provider: "1password", vaultId: VAULT_ID, itemId: "item-pulled" } }], ignored: 0 };
    },
  });
  const pending = call("POST", "/api/vault/1password/pull", {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await call("DELETE", "/api/vault/sources/1password")).status, 200);
  release();
  const done = await pending;
  assert.equal(done.status, 200);
  assert.equal(done.body.added, 1, "the logins it read still land");
  assert.equal(done.body.source, null);
  assert.deepEqual(await vault.sources(), { onepassword: null }, "the disconnected token is not saved again");
  assert.equal(await vault.sourceToken(), null);
});

test("a pull in flight never re-saves a token that was swapped underneath it", async (t) => {
  const vault = await tempVault(t);
  await vault.setSource({ token: TOKEN, vaultId: VAULT_ID, vaultName: "Work" });
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const call = harness(vault, {
    listVaults: async () => [],
    pull: async () => {
      await gate;
      return { items: [], ignored: 0 };
    },
  });
  const pending = call("POST", "/api/vault/1password/pull", {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  await vault.setSource({ token: "ops_NEWERTOKEN0123456789abcdef", vaultName: "Newer" });
  release();
  assert.equal((await pending).status, 200);
  assert.equal(await vault.sourceToken(), "ops_NEWERTOKEN0123456789abcdef", "the newer token stays");
});

test("new logins queue for Apple Passwords once it's on, and only those are exported", async (t) => {
  const vault = await tempVault(t);
  const call = harness(vault);
  const waiting = async () => (await call("GET", "/api/vault/apple")).body.waiting;
  const old = await vault.create({ type: "login", website: "old.example", username: "me", password: "old" });
  await call("PUT", "/api/vault/apple", { on: true });
  const made = await vault.generateLogin({ website: "https://jobs.example", username: "me" });
  const { item: saved } = await vault.saveLogin({ website: "https://bank.example", username: "me", password: 'a,"b', hints: "asks for my hardware token" });
  const token = await vault.create({ type: "login", website: "api.example", username: "me", password: "k", botCanRead: true });
  await vault.saveLogin({ website: "https://old.example", username: "me", password: "changed" });
  await vault.importItems([{ type: "login", website: "https://imported.example", username: "me", password: "x" }]);
  await vault.create({ type: "contact", name: "Someone" });
  assert.deepEqual((await waiting()).map((x: any) => [x.id, x.problem]), [[made.id, undefined], [saved.id, undefined], [token.id, "API token"]]);

  const csv = await call("POST", "/api/vault/apple/export", { ids: [saved.id] });
  assert.equal(csv.headers["cache-control"], "no-store");
  assert.equal(csv.body, 'Title,URL,Username,Password,Notes,OTPAuth\r\nbank.example,https://bank.example,me,"a,""b",,\r\n');
  for (const ids of [[], undefined, [old.id], [token.id], [saved.id, old.id]]) {
    assert.equal((await call("POST", "/api/vault/apple/export", { ids })).status, 409);
  }

  // A login saved during the import keeps waiting, and off keeps the list but stops adding.
  const late = await vault.create({ type: "login", website: "late.example", username: "me", password: "l" });
  await call("POST", "/api/vault/apple/done", { ids: [made.id, saved.id, token.id] });
  await call("PUT", "/api/vault/apple", { on: false });
  await vault.create({ type: "login", website: "after.example", username: "me", password: "a" });
  assert.deepEqual((await vault.reopen().appleQueue()), { on: false, waiting: [{ id: late.id, title: "late.example", username: "me", updatedAt: late.updatedAt }] });
});

test("vault.remove prunes deleted login IDs from the persisted Apple queue", async (t) => {
  const vault = await tempVault(t);
  await vault.setApple(true);
  const first = await vault.create({ type: "login", website: "first.example", username: "me", password: "pw1" });
  const second = await vault.create({ type: "login", website: "second.example", username: "me", password: "pw2" });

  await vault.remove(first.id);
  assert.deepEqual((await vault.reopen().appleQueue()).waiting.map((x) => x.id), [second.id]);

  // Verify the encrypted vault file itself dropped first.id from apple.ids.
  const key = await loadOrCreateKey(path.join(vault.dir, ".vault-key"), { create: false });
  const payload = decrypt(key, JSON.parse(await readFile(path.join(vault.dir, "vault.enc"), "utf8")));
  assert.deepEqual(payload.apple, { on: true, ids: [second.id] });

  // Turning off and removing the last queued login omits apple from vault.enc altogether.
  await vault.setApple(false);
  await vault.remove(second.id);
  const finalPayload = decrypt(key, JSON.parse(await readFile(path.join(vault.dir, "vault.enc"), "utf8")));
  assert.equal(finalPayload.apple, undefined);
});

test("Apple export and done guard against post-download password edits via updatedAt snapshots", async (t) => {
  const vault = await tempVault(t);
  const call = harness(vault);
  await call("PUT", "/api/vault/apple", { on: true });
  const edited = await vault.generateLogin({ website: "https://edited.example", username: "me" });
  const untouched = await vault.generateLogin({ website: "https://untouched.example", username: "me" });

  const initial = (await call("GET", "/api/vault/apple")).body.waiting;
  const snapshot = initial.map((x: { id: string; updatedAt: string }) => ({ id: x.id, updatedAt: x.updatedAt }));
  assert.equal(snapshot.length, 2);

  // Exporting with the matching snapshot succeeds.
  const exported = await call("POST", "/api/vault/apple/export", { ids: snapshot.map((x: { id: string }) => x.id), items: snapshot });
  assert.equal(exported.status, 200);
  assert.match(exported.body, /^Title,URL,Username,Password,Notes,OTPAuth\r\n/);

  // Password edited after CSV download advances updatedAt (even in the same millisecond).
  const updated = await vault.update(edited.id, { password: "rotated-after-download" });
  assert.notEqual(updated.updatedAt, edited.updatedAt);

  // Exporting with the stale snapshot is rejected with 409 so the client reloads.
  const staleExport = await call("POST", "/api/vault/apple/export", { items: snapshot });
  assert.equal(staleExport.status, 409);

  // Confirming import with the downloaded snapshot clears untouched, but keeps edited in the waiting list.
  const done = await call("POST", "/api/vault/apple/done", { ids: snapshot.map((x: { id: string }) => x.id), items: snapshot });
  assert.equal(done.status, 200);
  assert.equal(done.headers["cache-control"], "no-store");
  const afterDone = await vault.reopen().appleQueue();
  assert.deepEqual(afterDone.waiting, [{ id: edited.id, title: "edited.example", username: "me", updatedAt: updated.updatedAt }]);

  // Re-downloading and confirming with the updated snapshot clears edited too.
  const freshSnapshot = [{ id: edited.id, updatedAt: updated.updatedAt }];
  assert.equal((await call("POST", "/api/vault/apple/export", { items: freshSnapshot })).status, 200);
  assert.equal((await call("POST", "/api/vault/apple/done", { items: freshSnapshot })).status, 200);
  assert.deepEqual((await vault.reopen().appleQueue()).waiting, []);

  // Malformed done payloads return 400 with no-store.
  const badDone = await call("POST", "/api/vault/apple/done", { items: [{ id: 123 }] });
  assert.equal(badDone.status, 400);
  assert.equal(badDone.headers["cache-control"], "no-store");
});
