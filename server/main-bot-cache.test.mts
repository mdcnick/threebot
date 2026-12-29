import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { mkdtemp, mkdir, readdir, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMainBotRegistry, RACY_STAMP_MS } from './main-bot.mts';

/**
 * Date every file and folder under these roots a minute back, as if nothing had touched them lately.
 * The registry does not trust a stamp taken right after a change (it may not tell a second change in
 * the same timestamp tick apart), so a test that expects a cache hit starts from files at rest.
 */
async function atRest(...roots: string[]) {
  const then = new Date(Date.now() - 60_000);
  const visit = async (target: string): Promise<void> => {
    for (const entry of await readdir(target, { withFileTypes: true })) {
      const child = path.join(target, entry.name);
      if (entry.isDirectory()) await visit(child);
      await utimes(child, then, then);
    }
    await utimes(target, then, then);
  };
  for (const root of roots) await visit(root);
}

async function fixture(t: TestContext, slugs: string[]) {
  const botsRoot = await mkdtemp(path.join(tmpdir(), 'main-bot-cache-'));
  t.after(() => rm(botsRoot, { recursive: true, force: true }));
  const file = (slug: string) => path.join(botsRoot, slug, '.bot', 'bot.json');
  const write = async (slug: string, meta: Record<string, unknown>) => {
    await mkdir(path.dirname(file(slug)), { recursive: true });
    await writeFile(file(slug), JSON.stringify({ name: slug, createdAt: `2026-01-01T00:00:0${slugs.indexOf(slug) < 0 ? 9 : slugs.indexOf(slug)}Z`, ...meta }));
  };
  for (const slug of slugs) await write(slug, {});
  // Counts reads of Bot metadata, so a test can tell a cache hit from a reload.
  const reads: string[] = [];
  const readFile = fsp.readFile;
  t.mock.method(fsp, 'readFile', function (this: unknown, ...args: Parameters<typeof readFile>) {
    if (path.basename(String(args[0])) === 'bot.json') reads.push(String(args[0]));
    return readFile.apply(this, args);
  });
  const registry = createMainBotRegistry({ botsRoot });
  // The first list settles the main Bot's flag on disk; start each test from that settled state.
  await registry.list();
  await atRest(botsRoot);
  reads.length = 0;
  return { botsRoot, file, write, registry, reads };
}

test('a second list is served from memory, and callers cannot change what the next caller sees', async (t) => {
  const { registry, reads } = await fixture(t, ['alpha', 'bravo', 'charlie']);
  registry.invalidate();
  const first = await registry.list();
  assert.equal(reads.length, 3);
  first[0].name = 'Mutated';
  first.pop();
  const second = await registry.list();
  assert.equal(reads.length, 3, 'nothing on disk changed, so nothing is read again');
  assert.deepEqual(second.map((bot) => [bot.slug, bot.name]), [['alpha', 'alpha'], ['bravo', 'bravo'], ['charlie', 'charlie']]);
  assert.equal((await registry.get('alpha'))!.name, 'alpha');
  assert.deepEqual((await registry.roster()).map((bot) => bot.slug), ['alpha', 'bravo', 'charlie']);
  assert.equal(reads.length, 3);
});

test('concurrent lists share one load and each gets its own copy', async (t) => {
  const { registry, reads } = await fixture(t, ['alpha', 'bravo']);
  registry.invalidate();
  const lists = await Promise.all(Array.from({ length: 25 }, () => registry.list()));
  assert.equal(reads.length, 2, 'one load for all 25 callers');
  assert.notEqual(lists[0], lists[1]);
  assert.notEqual(lists[0][0], lists[1][0]);
  lists[0][0].name = 'Changed';
  assert.equal(lists[1][0].name, 'alpha');
});

test('a list asked for after a save is queued sees that save', async (t) => {
  const { registry } = await fixture(t, ['alpha']);
  const before = registry.list();
  const save = registry.save('alpha', { name: 'Renamed' });
  const after = registry.list();
  assert.equal((await before).find((bot) => bot.slug === 'alpha')!.name, 'alpha');
  await save;
  assert.equal((await after).find((bot) => bot.slug === 'alpha')!.name, 'Renamed');
});

test('every write through the registry drops the cache', async (t) => {
  const { registry, file } = await fixture(t, ['alpha', 'bravo', 'charlie']);
  await registry.list();
  await registry.save('bravo', { name: 'Bravo Two', avatarImage: 'avatar-1.png' });
  let bots = await registry.list();
  assert.equal(bots.find((bot) => bot.slug === 'bravo')!.name, 'Bravo Two');
  assert.equal(bots.find((bot) => bot.slug === 'bravo')!.avatarImage, 'avatar-1.png');

  await registry.save('delta', { name: 'Delta' }, { create: true });
  assert.ok((await registry.list()).some((bot) => bot.slug === 'delta'));

  await registry.select('charlie');
  bots = await registry.list();
  assert.equal(bots.find((bot) => bot.primary)!.slug, 'charlie');

  await registry.remove('delta');
  assert.ok(!(await registry.list()).some((bot) => bot.slug === 'delta'));
  assert.equal(JSON.parse(await fsp.readFile(file('charlie'), 'utf8')).primary, true);
});

test('a Bot renaming itself or changing its avatar on disk shows on the very next list', async (t) => {
  const { registry, write, reads, file } = await fixture(t, ['alpha', 'bravo']);
  await registry.list();
  const start = reads.length;
  // Same size as before, so only the file's stamp can tell the two apart.
  const text = await fsp.readFile(file('alpha'), 'utf8');
  const renamed = text.replace(/"name": ?"alpha"/, (name) => name.replace('alpha', 'alphb'));
  assert.notEqual(renamed, text);
  await writeFile(file('alpha'), renamed);
  assert.equal(Buffer.byteLength(renamed), Buffer.byteLength(text));
  assert.equal((await registry.list()).find((bot) => bot.slug === 'alpha')!.name, 'alphb');
  assert.ok(reads.length > start);
  await write('alpha', { name: 'alphb', avatarImage: 'avatar-2.png' });
  assert.equal((await registry.list()).find((bot) => bot.slug === 'alpha')!.avatarImage, 'avatar-2.png');
  // An atomic replace (write and rename) is seen too.
  const target = file('bravo');
  await writeFile(`${target}.tmp`, JSON.stringify({ name: 'Bravo Renamed', createdAt: '2026-01-01T00:00:01Z' }));
  await fsp.rename(`${target}.tmp`, target);
  assert.equal((await registry.list()).find((bot) => bot.slug === 'bravo')!.name, 'Bravo Renamed');
});

test('a file changed moments ago is read again on every list until it has been still for a while', async (t) => {
  const { registry, write, reads, botsRoot } = await fixture(t, ['alpha']);
  assert.ok(RACY_STAMP_MS >= 20, 'longer than a Windows timestamp tick');
  await registry.list();
  const settled = reads.length;
  await registry.list();
  assert.equal(reads.length, settled, 'a file at rest is served from memory');
  // A second same-size edit in the same tick would keep this stamp, so it is not trusted yet.
  await write('alpha', { name: 'alphb' });
  assert.equal((await registry.list())[0].name, 'alphb');
  const changed = reads.length;
  await registry.list();
  assert.ok(reads.length > changed, 'read again while the change is that recent');
  await atRest(botsRoot);
  await registry.list();
  const rested = reads.length;
  await registry.list();
  assert.equal(reads.length, rested, 'served from memory again once the file is at rest');
});

test('malformed metadata drops the Bot until it is fixed, and folders added or removed on disk are seen', async (t) => {
  const { registry, file, write, botsRoot } = await fixture(t, ['alpha', 'bravo']);
  const errors: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
  await registry.list();
  await writeFile(file('bravo'), '{');
  assert.deepEqual((await registry.list()).map((bot) => bot.slug), ['alpha']);
  assert.equal(errors.length, 1);
  await write('bravo', { name: 'Bravo Back' });
  assert.equal((await registry.list()).find((bot) => bot.slug === 'bravo')!.name, 'Bravo Back');

  // A folder appears before its bot.json: it's skipped, then picked up once written.
  await mkdir(path.join(botsRoot, 'echo', '.bot'), { recursive: true });
  assert.deepEqual((await registry.list()).map((bot) => bot.slug), ['alpha', 'bravo']);
  await write('echo', { name: 'Echo' });
  assert.ok((await registry.list()).some((bot) => bot.slug === 'echo'));

  await rm(path.join(botsRoot, 'echo'), { recursive: true });
  assert.ok(!(await registry.list()).some((bot) => bot.slug === 'echo'));
});

test('an adopted Bot registered on disk is seen, and invalidate forces a reload', async (t) => {
  const { registry, botsRoot, reads } = await fixture(t, ['alpha']);
  await registry.list();
  const project = await mkdtemp(path.join(tmpdir(), 'main-bot-cache-project-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(path.join(project, '.bot'), { recursive: true });
  await writeFile(path.join(project, '.bot', 'bot.json'), JSON.stringify({ name: 'Project Bot', createdAt: '2026-01-02T00:00:00Z' }));
  await mkdir(path.join(botsRoot, '.botapp'), { recursive: true });
  await writeFile(path.join(botsRoot, '.botapp', 'adopted.json'), JSON.stringify({ bots: [{ slug: 'project', path: project, environmentId: 'local', adoptedAt: '2026-01-02T00:00:00Z' }] }));
  const adopted = (await registry.list()).find((bot) => bot.slug === 'project');
  assert.ok(adopted, 'the adopted Bot is listed');
  assert.equal(adopted.adopted, true);
  await atRest(botsRoot, project);
  await registry.list();

  const loaded = reads.length;
  await registry.list();
  assert.equal(reads.length, loaded);
  registry.invalidate();
  await registry.list();
  assert.ok(reads.length > loaded);
});

test('a watcher dropping the cache while it is being checked makes that list read afresh', async (t) => {
  const { registry, reads } = await fixture(t, ['alpha', 'bravo']);
  await registry.list();
  reads.length = 0;
  const stat = fsp.stat;
  let dropped = false;
  t.mock.method(fsp, 'stat', function (this: unknown, ...args: Parameters<typeof stat>) {
    if (!dropped && path.basename(String(args[0])) === 'bot.json') {
      dropped = true;
      registry.invalidate();
    }
    return stat.apply(this, args);
  });
  // Nothing changed on disk, so only the drop itself can send this list back to the files.
  const bots = await registry.list();
  assert.ok(dropped);
  assert.deepEqual(bots.map((bot) => bot.slug), ['alpha', 'bravo']);
  assert.equal(reads.length, 2);
});

test('an adopted Bot with missing metadata drops out when its folder goes away', async (t) => {
  const { registry, botsRoot } = await fixture(t, ['alpha']);
  const project = await mkdtemp(path.join(tmpdir(), 'main-bot-cache-gone-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  await mkdir(path.join(botsRoot, '.botapp'), { recursive: true });
  await writeFile(path.join(botsRoot, '.botapp', 'main-bot.json'), JSON.stringify({ slug: 'project' }));
  await writeFile(path.join(botsRoot, '.botapp', 'adopted.json'), JSON.stringify({ bots: [{ slug: 'project', path: project, environmentId: 'local', adoptedAt: '2026-01-02T00:00:00Z' }] }));
  // Its folder is there but bot.json is not: unreadable, so the selected main stays unavailable.
  // The first list clears alpha's old main flag on disk; the second is served from the cache.
  assert.deepEqual((await registry.list()).filter((bot) => bot.primary).map((bot) => bot.slug), []);
  assert.deepEqual((await registry.list()).filter((bot) => bot.primary).map((bot) => bot.slug), []);
  await rm(project, { recursive: true });
  // Gone entirely: the remaining Bot takes over as main.
  assert.deepEqual((await registry.list()).filter((bot) => bot.primary).map((bot) => bot.slug), ['alpha']);
});

test('lists asked for after a queued write share one run, behind that write', async (t) => {
  const { registry, botsRoot } = await fixture(t, ['alpha', 'bravo']);
  const selection = path.join(botsRoot, '.botapp', 'main-bot.json');
  let reconciles = 0;
  const readFile = fsp.readFile;
  t.mock.method(fsp, 'readFile', function (this: unknown, ...args: Parameters<typeof readFile>) {
    if (String(args[0]) === selection) reconciles++;
    return readFile.apply(this, args);
  });
  const first = registry.list();
  const save = registry.save('bravo', { name: 'Bravo Two' });
  const later = [registry.list()];
  // The first list has run; the save and the shared list after it are still queued.
  await first;
  later.push(registry.list(), registry.list());
  await Promise.all([save, ...later]);
  // One for the first list, two inside the save, one shared by the three later lists.
  assert.equal(reconciles, 4);
  for (const list of await Promise.all(later)) assert.equal(list.find((bot) => bot.slug === 'bravo')!.name, 'Bravo Two');
});
