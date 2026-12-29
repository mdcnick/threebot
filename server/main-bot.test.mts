import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMainBotRegistry, type Bot } from './main-bot.mts';
import { archivedBotIdentities } from './bot-identities.mts';
import { renderAgentsMd } from './bot-template.mts';

async function fixture(t: TestContext, entries: Record<string, Record<string, unknown>>) {
  const botsRoot = await mkdtemp(path.join(tmpdir(), 'main-bot-'));
  t.after(() => rm(botsRoot, { recursive: true, force: true }));
  const file = (slug: string) => path.join(botsRoot, slug, '.bot', 'bot.json');
  for (const [slug, meta] of Object.entries(entries)) {
    await mkdir(path.dirname(file(slug)), { recursive: true });
    await writeFile(file(slug), JSON.stringify({ name: slug, createdAt: '2026-01-01T00:00:00Z', ...meta }));
  }
  const instructions = new Map<string, string>();
  const registry = createMainBotRegistry({ botsRoot, onBotChanged: async (bot) => {
    instructions.set(bot.slug, renderAgentsMd({ bot, settings: {}, botsRoot }));
  } });
  return { botsRoot, file, registry, instructions };
}
function assertMain(bots: Bot[], slug: string | null) {
  assert.deepEqual(bots.filter((bot) => bot.primary).map((bot) => bot.slug), slug ? [slug] : []);
  if (slug) assert.equal(bots.find((bot) => bot.slug === slug)!.hidden, false);
}

test('Bot material is optional and unknown values resolve to flat', async (t) => {
  const { registry, file } = await fixture(t, { alpha: {}, beta: { material: 'chrome' } });
  assert.equal((await registry.get('alpha'))?.material, undefined);
  assert.equal((await registry.get('beta'))?.material, 'flat');
  assert.equal((await registry.save('alpha', { material: 'fluffy' })).material, 'fluffy');
  assert.equal(JSON.parse(await readFile(file('alpha'), 'utf8')).material, 'fluffy');
  assert.equal((await registry.save('alpha', { material: 'glass' })).material, 'glass');
  assert.equal((await registry.save('alpha', { material: { id: 'fluffy' } })).material, 'flat');
  assert.equal(JSON.parse(await readFile(file('alpha'), 'utf8')).material, 'flat');
});

test('legacy duplicates migrate once to a deterministic visible main; selection survives restart and stale self-written flags', async (t) => {
  const { registry, botsRoot, file, instructions } = await fixture(t, { alpha: { primary: true }, beta: { primary: true }, gamma: { primary: true, hidden: true } });
  assertMain(await registry.list(), 'alpha');
  assertMain(await registry.select('beta'), 'beta');
  assert.match(instructions.get('beta')!, /You are the primary Bot/);
  assert.doesNotMatch(instructions.get('alpha')!, /You are the primary Bot/);
  const alpha = JSON.parse(await readFile(file('alpha'), 'utf8'));
  await writeFile(file('alpha'), JSON.stringify({ ...alpha, primary: true }));
  const restarted = createMainBotRegistry({ botsRoot });
  assertMain(await restarted.list(), 'beta');
  assert.equal((await restarted.get('alpha'))!.primary, false);
  assert.equal(JSON.parse(await readFile(file('alpha'), 'utf8')).primary, false);
  assert.deepEqual(JSON.parse(await readFile(path.join(botsRoot, '.botapp/main-bot.json'), 'utf8')), { slug: 'beta' });
});

test('malformed Bot records are skipped without replacing an unreadable selected Main Bot', async (t) => {
  const { registry, botsRoot, file } = await fixture(t, { broken: {}, healthy: { primary: true }, 'also-broken': {}, 'bad-fields': {} });
  await writeFile(file('broken'), '{');
  await writeFile(file('also-broken'), '[]');
  await writeFile(file('bad-fields'), JSON.stringify({ hidden: 'false' }));
  const selectionFile = path.join(botsRoot, '.botapp', 'main-bot.json');
  await mkdir(path.dirname(selectionFile), { recursive: true });
  const savedSelection = '{ "slug": "broken" }\n';
  await writeFile(selectionFile, savedSelection);

  const bots = await registry.list();
  assert.deepEqual(bots.map((bot) => bot.slug), ['healthy']);
  assertMain(bots, null);
  assert.equal(await readFile(selectionFile, 'utf8'), savedSelection);

  await rm(file('broken'));
  assert.deepEqual((await registry.list()).map((bot) => bot.slug), ['healthy']);
  assert.equal(await readFile(selectionFile, 'utf8'), savedSelection);

  await writeFile(file('broken'), JSON.stringify({ name: 'Recovered', createdAt: '2026-02-01T00:00:00Z' }));
  const recovered = await registry.list();
  assert.deepEqual(recovered.map((bot) => bot.slug), ['healthy', 'broken']);
  assertMain(recovered, 'broken');
  assert.equal(JSON.parse(await readFile(selectionFile, 'utf8')).slug, 'broken');
});

test('a save never writes metadata the registry would skip', async (t) => {
  const { registry, file } = await fixture(t, { alpha: { name: 'Alpha' } });
  await registry.list();
  const before = await readFile(file('alpha'), 'utf8');
  await assert.rejects(registry.save('alpha', { label: 123 }), { status: 400 });
  await assert.rejects(registry.save('alpha', { pinned: 'yes' }), { status: 400 });
  assert.equal(await readFile(file('alpha'), 'utf8'), before);
  assert.deepEqual((await registry.list()).map((bot) => bot.slug), ['alpha']);
});

test('unreadable Bot metadata logs once until that record is readable again', async (t) => {
  const { registry, file } = await fixture(t, { broken: {} });
  const messages: string[] = [];
  const originalError = console.error;
  console.error = (...args) => messages.push(args.map(String).join(' '));
  try {
    await writeFile(file('broken'), '{');
    await registry.list();
    await registry.list();
    assert.equal(messages.length, 1);

    await rm(file('broken'));
    await registry.list();
    assert.equal(messages.length, 1);

    await writeFile(file('broken'), JSON.stringify({ name: 'Recovered' }));
    await registry.list();
    await writeFile(file('broken'), '{');
    await registry.list();
    assert.equal(messages.length, 2);
  } finally {
    console.error = originalError;
  }
});

test('first creation supplies a main automatically; explicit creation replaces it and provisioning saves preserve that choice', async (t) => {
  const { registry } = await fixture(t, {});
  assert.equal((await registry.save('alpha', { name: 'Alpha', mainThreadId: 'thread-a' }, { create: true })).primary, true);
  assert.equal((await registry.save('beta', { name: 'Beta', primary: true }, { create: true })).primary, true);
  await registry.save('alpha', { projectId: 'project-a', mainThreadId: 'thread-a' });
  await registry.save('beta', { projectId: 'project-b', mainThreadId: 'thread-b', model: null });
  assertMain(await registry.list(), 'beta');
  assert.equal((await registry.get('alpha'))!.mainThreadId, 'thread-a');
});

test('concurrent selection and provisioning updates leave one main and retain unrelated identity metadata', async (t) => {
  const { registry, file } = await fixture(t, { alpha: { primary: true, shape: 'clover' }, beta: { label: 'Research', color: 'purple' } });
  await Promise.all([registry.select('beta'), registry.save('beta', { mainThreadId: 'thread-b' }), registry.select('alpha'), registry.save('alpha', { label: 'Planning' })]);
  assertMain(await registry.list(), 'alpha');
  assert.equal((await registry.get('beta'))!.mainThreadId, 'thread-b');
  assert.equal((await registry.get('beta'))!.color, 'purple');
  assert.equal((await registry.get('alpha'))!.shape, 'clover');
  assert.equal(JSON.parse(await readFile(file('beta'), 'utf8')).primary, false);
});

test('hiding or deleting a main with other Bots requires explicit replacement; hidden alternatives can be selected', async (t) => {
  const { registry, botsRoot } = await fixture(t, { alpha: { primary: true }, beta: { hidden: true } });
  await assert.rejects(registry.save('alpha', { hidden: true }), { status: 409 });
  await assert.rejects(registry.save('alpha', { primary: false }), { status: 409 });
  await assert.rejects(registry.remove('alpha'), { status: 409 });
  assertMain(await registry.list(), 'alpha');
  assertMain(await registry.select('beta'), 'beta');
  await registry.save('alpha', { hidden: true });
  assert.equal((await registry.get('alpha'))!.hidden, true);
  await registry.remove('alpha');
  assertMain(await registry.list(), 'beta');
  await registry.remove('beta');
  assertMain(await registry.list(), null);
  assert.deepEqual(JSON.parse(await readFile(path.join(botsRoot, '.botapp/main-bot.json'), 'utf8')), { slug: null });
});

test('deletion preserves exact archived identities, and reusing a slug does not revive a primary flag', async (t) => {
  const { registry, botsRoot } = await fixture(t, { alpha: { primary: true, mainThreadId: 'old-thread', shape: 'flower', color: 'pink' } });
  await registry.remove('alpha');
  const historical = await archivedBotIdentities(path.join(botsRoot, '.botapp/trash'));
  assert.equal(historical.length, 1);
  assert.equal(historical[0].mainThreadId, 'old-thread');
  assert.equal(historical[0].shape, 'flower');
  assert.equal(historical[0].primary, false);
  await registry.save('beta', { name: 'Beta' }, { create: true });
  await registry.save('alpha', { name: 'New Alpha', mainThreadId: 'new-thread' }, { create: true });
  assertMain(await registry.list(), 'beta');
});

test('a missing selection target fails without changing the selection; malformed slugs and unknown update targets never create Bots', async (t) => {
  const { registry } = await fixture(t, { alpha: { primary: true } });
  await assert.rejects(registry.select('missing'), { status: 404 });
  await assert.rejects(registry.select('../outside'), { status: 400 });
  await assert.rejects(registry.save('missing', { primary: true }), { status: 404 });
  await assert.rejects(registry.save('alpha', { primary: 'yes' }), { status: 400 });
  assertMain(await registry.list(), 'alpha');
});

test('external removal repairs the authority and interrupted mirror updates cannot create multiple main flags', async (t) => {
  const { registry, botsRoot, file } = await fixture(t, { alpha: { primary: true }, beta: {} });
  await registry.list();
  await writeFile(path.join(botsRoot, '.botapp/main-bot.json'), JSON.stringify({ slug: 'beta' }));
  assertMain(await registry.list(), 'beta');
  assert.equal(JSON.parse(await readFile(file('alpha'), 'utf8')).primary, false);
  await rm(path.join(botsRoot, 'beta'), { recursive: true });
  assertMain(await registry.list(), 'alpha');
});

test('a self-written hidden flag cannot silently replace the persisted main', async (t) => {
  const { registry, file } = await fixture(t, { alpha: { primary: true }, beta: {} });
  await registry.list();
  const alpha = JSON.parse(await readFile(file('alpha'), 'utf8'));
  await writeFile(file('alpha'), JSON.stringify({ ...alpha, hidden: true }));
  assertMain(await registry.list(), 'alpha');
  assert.equal(JSON.parse(await readFile(file('alpha'), 'utf8')).hidden, false);
});

test('settings instruction refresh and replacement share the writer, so old prompts cannot overwrite the new main', async (t) => {
  const { registry, instructions } = await fixture(t, { alpha: { primary: true }, beta: {} });
  await Promise.all([registry.refreshInstructions(), registry.select('beta'), registry.refreshInstructions()]);
  assert.doesNotMatch(instructions.get('alpha')!, /You are the primary Bot/);
  assert.match(instructions.get('beta')!, /You are the primary Bot/);
});

test('Bot Creator can move to another Bot, be removed, and cannot also be Main Bot', async (t) => {
  const { registry, file } = await fixture(t, { alpha: { primary: true }, beta: {}, gamma: {} });
  assert.equal((await registry.get('beta'))?.creator, false);
  await assert.rejects(registry.save('alpha', { creator: true }), { status: 409 });
  await assert.rejects(registry.save('beta', { creator: 'yes' }), { status: 400 });
  await Promise.all([registry.save('beta', { creator: true }), registry.save('gamma', { creator: true })]);
  assert.deepEqual((await registry.list()).filter((bot) => bot.creator).map((bot) => bot.slug), ['gamma']);
  assert.equal(JSON.parse(await readFile(file('beta'), 'utf8')).creator, false);
  assert.equal((await registry.save('gamma', { creator: false })).creator, false);
  await registry.save('beta', { creator: true });
  const promoted = (await registry.select('beta')).find((bot) => bot.slug === 'beta');
  assert.equal(promoted?.primary, true);
  assert.equal(promoted?.creator, false);
});

test('loading duplicate Creator flags keeps the latest visible non-main Bot and clears the other flags on disk', async (t) => {
  const { registry, file } = await fixture(t, {
    alpha: { primary: true, creator: true },
    beta: { creator: true },
    gamma: { creator: true, updatedAt: '2026-02-01T00:00:00Z' },
    delta: { creator: true, hidden: true, updatedAt: '2026-03-01T00:00:00Z' },
  });
  assert.deepEqual((await registry.list()).filter((bot) => bot.creator).map((bot) => bot.slug), ['gamma']);
  for (const slug of ['alpha', 'beta', 'delta']) {
    assert.equal(JSON.parse(await readFile(file(slug), 'utf8')).creator, false);
  }
});

test('hiding, archiving or deleting the Bot Creator clears its role', async (t) => {
  const { botsRoot, file } = await fixture(t, {
    alpha: { primary: true },
    beta: { creator: true, projectId: 'project-b', mainThreadId: 'thread-b' },
  });
  const archived = new Set<string>();
  const registry = createMainBotRegistry({ botsRoot, archivedProjects: async () => archived });
  assert.equal((await registry.save('beta', { hidden: true })).creator, false);
  await registry.save('beta', { hidden: false, creator: true });
  archived.add('project-b');
  assert.equal((await registry.get('beta'))?.creator, false);
  assert.equal(JSON.parse(await readFile(file('beta'), 'utf8')).creator, false);
  archived.clear();
  await registry.save('beta', { creator: true });
  assert.equal((await registry.remove('beta')).some((bot) => bot.creator), false);
  const [historical] = await archivedBotIdentities(path.join(botsRoot, '.botapp/trash'));
  assert.equal(historical.creator, false);
  assert.equal((await registry.save('beta', { name: 'New Beta' }, { create: true })).creator, false);
});

test('a new still without a new sheet drops the pet, decided against the stored Bot', async (t) => {
  const pet = '/api/bots/alpha/avatar/' + 'b'.repeat(64) + '.png';
  const { registry } = await fixture(t, { alpha: { avatarImage: 'x', avatarPetdex: pet } });
  assert.equal((await registry.save('alpha', { avatarImage: 'x' })).avatarPetdex, pet, 'the same still keeps it');
  assert.equal((await registry.save('alpha', { color: 'blue' })).avatarPetdex, pet);
  // A slow photo-only save read the Bot before this pet existed; it lands after the pet was saved.
  assert.equal((await registry.save('alpha', { avatarImage: 'y' })).avatarPetdex ?? null, null);
  assert.equal((await registry.save('alpha', { avatarImage: 'z', avatarPetdex: pet })).avatarPetdex, pet, 'a new sheet saved with its still stays');
});

test('reconcile honors synced primary: true when main-bot.json has { slug: null } from a freshly booted node (#558)', async (t) => {
  const { registry, botsRoot, file } = await fixture(t, {});
  // Fresh node boots with 0 bots and persists `{ slug: null }`.
  assert.deepEqual(await registry.list(), []);
  assert.deepEqual(JSON.parse(await readFile(path.join(botsRoot, '.botapp', 'main-bot.json'), 'utf8')), { slug: null });

  // Bots arrive from a peer (with `alpha` sorting before `threebot`, and `threebot` marked primary).
  await mkdir(path.dirname(file('alpha')), { recursive: true });
  await mkdir(path.dirname(file('threebot')), { recursive: true });
  await writeFile(file('alpha'), JSON.stringify({ name: 'Alpha', primary: false, createdAt: '2026-01-01T00:00:00Z' }));
  await writeFile(file('threebot'), JSON.stringify({ name: 'Threebot', primary: true, createdAt: '2026-01-02T00:00:00Z' }));
  registry.invalidate();

  const bots = await registry.list();
  assertMain(bots, 'threebot');
  assert.deepEqual(JSON.parse(await readFile(path.join(botsRoot, '.botapp', 'main-bot.json'), 'utf8')), { slug: 'threebot' });
  assert.equal(JSON.parse(await readFile(file('alpha'), 'utf8')).primary, false);
  assert.equal(JSON.parse(await readFile(file('threebot'), 'utf8')).primary, true);
});

test('local-binding-only saves preserve updatedAt and mtime while flagging localBindingOnly, and portable/placement saves bump both (#558)', async (t) => {
  const botsRoot = await mkdtemp(path.join(tmpdir(), 'main-bot-bindings-'));
  t.after(() => rm(botsRoot, { recursive: true, force: true }));
  const botFile = path.join(botsRoot, 'threebot', '.bot', 'bot.json');
  await mkdir(path.dirname(botFile), { recursive: true });
  const initialUpdatedAt = '2026-12-01T00:00:00.000Z';
  await writeFile(botFile, JSON.stringify({ name: 'Threebot', primary: true, createdAt: initialUpdatedAt, updatedAt: initialUpdatedAt }, null, 2) + '\n');
  const oldTime = new Date(1_700_000_000_000);
  await utimes(botFile, oldTime, oldTime);

  const notifications: Array<{ slug: string; localBindingOnly?: boolean }> = [];
  const registry = createMainBotRegistry({
    botsRoot,
    onBotChanged: async (bot, options) => { notifications.push({ slug: bot.slug, localBindingOnly: options?.localBindingOnly }); },
  });
  await registry.list();
  // Re-pin oldTime in case initial reconcile wrote main-bot.json only (bot.json shouldn't have changed).
  assert.equal(Math.floor((await stat(botFile)).mtimeMs), oldTime.getTime());

  // Provisioning writes for an unplaced local Bot preserve updatedAt and file mtime.
  await registry.save('threebot', { projectId: 'proj-local' });
  await registry.save('threebot', { provisioningMain: { projectId: 'proj-local', threadId: 't-local', commandId: 'cmd-1' } });
  const saved = await registry.save('threebot', { mainThreadId: 't-local', provisioningMain: null, model: null });
  assert.equal(saved.projectId, 'proj-local');
  assert.equal(saved.mainThreadId, 't-local');
  assert.equal(saved.updatedAt, initialUpdatedAt);
  assert.equal(Math.floor((await stat(botFile)).mtimeMs), oldTime.getTime(), 'local binding writes must not bump bot.json mtime');
  assert.equal(notifications.length, 3);
  assert.equal(notifications.every((n) => n.localBindingOnly === true), true);
  const rawAfterLocal = JSON.parse(await readFile(botFile, 'utf8'));
  assert.equal(rawAfterLocal.updatedAt, initialUpdatedAt);
  assert.equal(Object.hasOwn(rawAfterLocal, 'model'), false, 'no-op model: null is not injected into portable fields');

  // A portable profile edit DOES bump updatedAt and mtime and is NOT localBindingOnly.
  const edited = await registry.save('threebot', { label: 'Main helper' });
  assert.notEqual(edited.updatedAt, initialUpdatedAt);
  assert.ok(Math.floor((await stat(botFile)).mtimeMs) > oldTime.getTime());
  assert.equal(notifications.at(-1)?.localBindingOnly, undefined);

  // An explicit placement write (e.g. failover/move) is ALSO not localBindingOnly.
  const placed = await registry.save('threebot', {
    activeEnvironmentId: 'env-m5',
    projectId: 'proj-m5',
    mainThreadId: 'thread-m5',
    placementEpoch: 1,
  });
  assert.equal(placed.activeEnvironmentId, 'env-m5');
  assert.equal(notifications.at(-1)?.localBindingOnly, undefined);

  // Even on an explicitly placed Bot, a purely local reservation write (provisioningMain/provisioningBrief)
  // must not advance updatedAt or mtime.
  const placedUpdatedAt = placed.updatedAt;
  const placedMtime = Math.floor((await stat(botFile)).mtimeMs);
  const reserved = await registry.save('threebot', {
    provisioningMain: { projectId: 'proj-m5', threadId: 't-res', commandId: 'c-res' },
  });
  assert.equal(reserved.updatedAt, placedUpdatedAt);
  assert.equal(Math.floor((await stat(botFile)).mtimeMs), placedMtime);
  assert.equal(notifications.at(-1)?.localBindingOnly, true);
});

test('applyExternal serializes separate per-file synced bot.json and main-bot.json writes and recovers from corrupt selection (#558)', async (t) => {
  const { registry, botsRoot, file } = await fixture(t, {
    alpha: { primary: true, createdAt: '2026-01-01T00:00:00Z' },
    threebot: { primary: false, createdAt: '2026-01-02T00:00:00Z' },
  });
  // Warm the cache with `alpha` as main.
  assertMain(await registry.list(), 'alpha');

  // Mirror production gateway behavior: each file lands under its own `applyExternal` call.
  await registry.applyExternal(async () => {
    await writeFile(file('threebot'), JSON.stringify({ name: 'threebot', primary: true, createdAt: '2026-01-02T00:00:00Z' }));
    return true;
  });
  await registry.applyExternal(async () => {
    await writeFile(path.join(botsRoot, '.botapp', 'main-bot.json'), JSON.stringify({ slug: 'threebot' }));
    return true;
  });
  await registry.applyExternal(async () => {
    await writeFile(file('alpha'), JSON.stringify({ name: 'alpha', primary: false, hidden: true, createdAt: '2026-01-01T00:00:00Z' }));
    return true;
  });
  const afterSwitch = await registry.list();
  assertMain(afterSwitch, 'threebot');
  assert.equal(afterSwitch.find((b) => b.slug === 'alpha')?.hidden, true);

  // Corrupt local main-bot.json recovers cleanly instead of throwing SyntaxError.
  await writeFile(path.join(botsRoot, '.botapp', 'main-bot.json'), '{not-json');
  registry.invalidate();
  const recovered = await registry.list();
  assertMain(recovered, 'threebot');
  assert.deepEqual(JSON.parse(await readFile(path.join(botsRoot, '.botapp', 'main-bot.json'), 'utf8')), { slug: 'threebot' });
});

test('expectedPlacement guard rejects stale in-flight provisioning writes after a failover or move (#558)', async (t) => {
  const { registry } = await fixture(t, {
    ops: { primary: true, projectId: 'proj-old', createdAt: '2026-01-01T00:00:00Z' },
  });
  await registry.list();
  // Failover lands while a local provisioner was launching a thread at epoch 0.
  await registry.save('ops', {
    activeEnvironmentId: 'env-m5',
    projectId: 'proj-m5',
    mainThreadId: 'thread-m5',
    placementEpoch: 1,
  });
  // Stale provisioner tries to publish its old thread against epoch 0 / local: must fail with 409!
  await assert.rejects(
    registry.save('ops', { mainThreadId: 'thread-stale-old', provisioningMain: null }, {
      expectedPlacement: { environmentId: 'local', epoch: 0, projectId: 'proj-old' },
    }),
    { status: 409 },
  );
  const current = await registry.get('ops');
  assert.equal(current?.activeEnvironmentId, 'env-m5');
  assert.equal(current?.mainThreadId, 'thread-m5');
  assert.equal(current?.placementEpoch, 1);
});
