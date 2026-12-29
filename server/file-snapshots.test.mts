import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { promises as fs } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test, type TestContext } from "node:test";
import { createFileSnapshots } from "./file-snapshots.mts";
import { createFileSnapshotRoutes } from "./routes/files.mts";

async function setup(t: TestContext, options: { maxBytes?: number; maxTotalBytes?: number } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-snapshots-"));
  const workspace = path.join(root, "bots", "example");
  const outside = path.join(root, "outside");
  const store = path.join(root, "store");
  await mkdir(path.join(workspace, "library"), { recursive: true });
  await mkdir(outside, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const snapshots = createFileSnapshots({
    root: store,
    workspaces: async () => [workspace],
    maxBytes: options.maxBytes,
    maxTotalBytes: options.maxTotalBytes,
  });
  return { root, workspace, outside, store, snapshots };
}

test("snapshots are keyed by message (itemId + path): revising a file shows the new copy in new messages while old messages keep theirs", async (t) => {
  const { workspace, snapshots } = await setup(t);
  const report = path.join(workspace, "library", "report.md");
  await writeFile(report, "Version one\n");

  const first = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/report.md" });
  assert.equal(first.kind, "ready");
  assert.equal(first.snapshot.name, "report.md");

  // Revising the file does NOT change message m1's snapshot...
  await writeFile(report, "Version two with updates\n");
  const repeatM1 = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/report.md" });
  assert.equal(repeatM1.kind, "ready");
  assert.equal(repeatM1.snapshot.sha256, first.snapshot.sha256);

  // ...but a new message m2 linking the same path captures the revised bytes!
  const second = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m2", path: "library/report.md" });
  assert.equal(second.kind, "ready");
  assert.notEqual(second.snapshot.sha256, first.snapshot.sha256);

  const bytes1 = await readFile((await snapshots.read(first.snapshot.id))!.file, "utf8");
  const bytes2 = await readFile((await snapshots.read(second.snapshot.id))!.file, "utf8");
  assert.equal(bytes1, "Version one\n");
  assert.equal(bytes2, "Version two with updates\n");

  // Identical bytes in a third message share the same content-addressed blob.
  const third = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m3", path: "library/report.md" });
  assert.equal(third.kind, "ready");
  assert.equal(third.snapshot.sha256, second.snapshot.sha256);
});

test("a missing stored blob is reported as unavailable instead of substituting the edited workspace file", async (t) => {
  const { workspace, store, snapshots } = await setup(t);
  const file = path.join(workspace, "library", "notes.txt");
  await writeFile(file, "Original");
  const created = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/notes.txt" });
  assert.equal(created.kind, "ready");

  await writeFile(file, "Edited later");
  await unlink(path.join(store, "files", created.snapshot.sha256));

  const afterDelete = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/notes.txt" });
  assert.equal(afterDelete.kind, "unavailable");
});

test("deleteByThread and deleteByWorkspace remove entries and prune unreferenced blobs while keeping shared blobs", async (t) => {
  const { workspace, store, snapshots } = await setup(t);
  const shared = path.join(workspace, "library", "shared.txt");
  const onlyT1 = path.join(workspace, "library", "only-t1.txt");
  await writeFile(shared, "Shared bytes");
  await writeFile(onlyT1, "Only thread 1");

  const s1 = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/shared.txt" });
  const s2 = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t2", itemId: "m2", path: "library/shared.txt" });
  const s3 = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m3", path: "library/only-t1.txt" });
  assert.equal(s1.kind, "ready");
  assert.equal(s2.kind, "ready");
  assert.equal(s3.kind, "ready");

  const removedT1 = await snapshots.deleteByThread("t1");
  assert.equal(removedT1, 2);
  assert.equal(await snapshots.read(s3.snapshot.id), null, "unreferenced blob from t1 is pruned");
  assert.ok(await snapshots.read(s1.snapshot.id), "blob still referenced by t2 is kept");

  const removedWs = await snapshots.deleteByWorkspace(workspace);
  assert.equal(removedWs, 1);
  assert.equal(await snapshots.read(s2.snapshot.id), null, "all blobs pruned after workspace delete");
  assert.deepEqual(await readdir(path.join(store, "files")), []);
});

test("total storage cap evicts oldest snapshots and prunes their blobs", async (t) => {
  const { workspace, store, snapshots } = await setup(t, { maxTotalBytes: 25 });
  const file = path.join(workspace, "library", "item.txt");

  await writeFile(file, "aaaaaaaaaa"); // 10 bytes
  const first = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/item.txt" });
  assert.equal(first.kind, "ready");
  await new Promise((resolve) => setTimeout(resolve, 15));

  await writeFile(file, "bbbbbbbbbb"); // 10 bytes (total 20 <= 25)
  const second = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m2", path: "library/item.txt" });
  assert.equal(second.kind, "ready");
  await new Promise((resolve) => setTimeout(resolve, 15));

  await writeFile(file, "cccccccccc"); // 10 bytes (total 30 > 25 -> evicts m1)
  const third = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m3", path: "library/item.txt" });
  assert.equal(third.kind, "ready");

  assert.equal(await snapshots.read(first.snapshot.id), null, "oldest blob evicted");
  assert.ok(await snapshots.read(second.snapshot.id), "second blob kept");
  assert.ok(await snapshots.read(third.snapshot.id), "newest blob kept");
  const filesOnDisk = await readdir(path.join(store, "files"));
  assert.equal(filesOnDisk.length, 2);
});

test("a damaged index is set aside instead of refusing every snapshot from then on", async (t) => {
  const { workspace, store, snapshots } = await setup(t);
  await mkdir(store, { recursive: true });
  await writeFile(path.join(store, "index.json"), "{ not json");
  await mkdir(path.join(store, "files"), { recursive: true });
  const orphan = path.join(store, "files", "f".repeat(64));
  await writeFile(orphan, "bytes only the damaged index knew");
  await writeFile(path.join(workspace, "library", "report.md"), "Version one\n");
  const result = await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/report.md" });
  assert.equal(result.kind, "ready");
  assert.ok((await readdir(store)).some((name) => name.startsWith("index.json.corrupt-")), "the damaged index is kept for inspection");
  assert.ok(!(await readdir(path.join(store, "files"))).includes("f".repeat(64)), "its orphaned blobs no longer take space");
});

test("cold concurrent captures share one index, so neither message loses its snapshot", async (t) => {
  const { workspace, store, snapshots } = await setup(t);
  await writeFile(path.join(workspace, "library", "a.txt"), "aaa");
  await writeFile(path.join(workspace, "library", "b.txt"), "bbb");
  const results = await Promise.all([
    snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/a.txt" }),
    snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/b.txt" }),
  ]);
  assert.deepEqual(results.map((result) => result.kind), ["ready", "ready"]);
  const saved = JSON.parse(await readFile(path.join(store, "index.json"), "utf8"));
  assert.equal(Object.keys(saved.entries).length, 2, "both captures are on disk");
});

test("an evicted message says unavailable instead of snapshotting today's file as its history", async (t) => {
  const { workspace, store, snapshots } = await setup(t, { maxTotalBytes: 15 });
  const file = path.join(workspace, "library", "report.md");
  const take = (itemId: string) => snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId, path: "library/report.md" });
  await writeFile(file, "version one");
  assert.equal((await take("m1")).kind, "ready");
  await new Promise((resolve) => setTimeout(resolve, 15));
  await writeFile(file, "version two");
  assert.equal((await take("m2")).kind, "ready", "m2 pushes m1 out of the budget");
  assert.equal((await take("m1")).kind, "unavailable", "m1 never shows version two");
  const reloaded = createFileSnapshots({ root: store, workspaces: async () => [workspace], maxTotalBytes: 15 });
  assert.equal((await reloaded.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/report.md" })).kind, "unavailable", "and still not after a restart");
});

test("a failed index write does not fail every later snapshot", async (t) => {
  const { workspace, snapshots } = await setup(t);
  await writeFile(path.join(workspace, "library", "a.txt"), "aaa");
  await writeFile(path.join(workspace, "library", "b.txt"), "bbb");
  const writeFileReal = fs.writeFile.bind(fs);
  let failOnce = true;
  mock.method(fs, "writeFile", async (file: string, ...rest: unknown[]) => {
    if (failOnce && String(file).includes("index.json")) { failOnce = false; throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }
    return (writeFileReal as (...args: unknown[]) => Promise<void>)(file, ...rest);
  });
  t.after(() => mock.restoreAll());
  await assert.rejects(snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/a.txt" }));
  assert.equal((await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m2", path: "library/b.txt" })).kind, "ready");
});

test("deleting a Bot clears its snapshots even after its folder moved to the trash under a symlinked data folder", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-snapshots-link-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(root, "real", "example", "library"), { recursive: true });
  await symlink(path.join(root, "real"), path.join(root, "bots"), process.platform === "win32" ? "junction" : "dir");
  const workspace = path.join(root, "bots", "example");
  await writeFile(path.join(workspace, "library", "a.txt"), "aaa");
  const snapshots = createFileSnapshots({ root: path.join(root, "store"), workspaces: async () => [workspace] });
  assert.equal((await snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/a.txt" })).kind, "ready");
  await rename(path.join(root, "real", "example"), path.join(root, "real", "trashed"));
  assert.equal(await snapshots.deleteByWorkspace(workspace), 1);
});


test("an eviction prune never deletes a blob another snapshot has written but not yet indexed", async (t) => {
  const { workspace, snapshots } = await setup(t, { maxTotalBytes: 25 });
  const write = (name: string, text: string) => writeFile(path.join(workspace, "library", name), text);
  const take = (itemId: string, name: string) => snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId, path: `library/${name}` });
  await write("old.txt", "oooooooooo");
  assert.equal((await take("m0", "old.txt")).kind, "ready");
  await new Promise((resolve) => setTimeout(resolve, 15));
  await write("mid.txt", "mmmmmmmmmm");
  assert.equal((await take("m1", "mid.txt")).kind, "ready");
  await write("late.txt", "llllllllll");
  await write("new.txt", "nnnnnnnnnn");

  // Hold "late" just after its blob lands, while "new" pushes the store over budget and prunes.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let landed!: () => void;
  const blobLanded = new Promise<void>((resolve) => { landed = resolve; });
  const rename = fs.rename.bind(fs);
  let holdOnce = true;
  mock.method(fs, "rename", async (from: string, to: string) => {
    await rename(from, to);
    if (holdOnce && path.basename(path.dirname(to)) === "files") { holdOnce = false; landed(); await held; }
  });
  t.after(() => mock.restoreAll());
  const late = take("m2", "late.txt");
  await blobLanded;
  assert.equal((await take("m3", "new.txt")).kind, "ready");
  release();
  const lateResult = await late;
  assert.equal(lateResult.kind, "ready");
  assert.ok(await snapshots.read(lateResult.snapshot.id), "the in-flight blob survived the other snapshot's prune");
});

test("rejects paths outside the workspace, symlinks out of bounds, missing scope ids, and oversized files", async (t) => {
  const { workspace, outside, snapshots } = await setup(t, { maxBytes: 8 });
  const secret = path.join(outside, "secret.txt");
  await writeFile(secret, "top");
  if (process.platform !== "win32") {
    await symlink(secret, path.join(workspace, "library", "escape.txt"));
    await assert.rejects(snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/escape.txt" }), /outside/);
  }
  await symlink(outside, path.join(workspace, "library", "escape"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/escape/secret.txt" }), /outside/);
  await assert.rejects(snapshots.snapshot({ workspaceRoot: outside, threadId: "t1", itemId: "m1", path: "secret.txt" }), /not one of this machine/);
  await assert.rejects(snapshots.snapshot({ workspaceRoot: workspace, threadId: "", itemId: "m1", path: "library/x.txt" }), /conversation id/);
  await assert.rejects(snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "", path: "library/x.txt" }), /message id/);

  const big = path.join(workspace, "library", "big.bin");
  await writeFile(big, "0123456789");
  await assert.rejects(snapshots.snapshot({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/big.bin" }), /too large/);
});

test("HTTP routes serve snapshots with range support and delete by threadId", async (t) => {
  const { workspace, snapshots } = await setup(t);
  await writeFile(path.join(workspace, "library", "clip.txt"), "0123456789");
  const routes = createFileSnapshotRoutes({
    snapshots,
    send: (res, status, body, headers = {}) => {
      const payload = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(payload);
    },
    readBody: async (req) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    },
    requireJson: () => {},
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!(await routes.handle(req, res, url))) { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const created = await fetch(`${base}/api/file-snapshots`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceRoot: workspace, threadId: "t1", itemId: "m1", path: "library/clip.txt" }),
  });
  assert.equal(created.status, 200);
  const { snapshot } = await created.json() as any;

  const ranged = await fetch(`${base}${snapshot.url}`, { headers: { range: "bytes=2-5" } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(await ranged.text(), "2345");
  assert.equal(ranged.headers.get("cache-control"), "private, max-age=31536000, immutable", "workspace bytes never go to a shared cache");
  const head = await fetch(`${base}${snapshot.url}`, { method: "HEAD" });
  assert.equal(head.status, 200);

  const cleared = await fetch(`${base}/api/file-snapshots?threadId=t1`, { method: "DELETE" });
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { ok: true, deleted: 1 });

  const afterClear = await fetch(`${base}${snapshot.url}`);
  assert.equal(afterClear.status, 404);
});
