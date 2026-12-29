import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';
import { ANIMATION_BYTES, ANIMATION_SIZE, avatarAnimationFile, avatarAnimationPatch, decodeAvatarAnimation, readAvatarAnimation } from './avatar-animation.mts';

const dataUrl = (bytes: Buffer, type = 'gif') => `data:image/${type};base64,${bytes.toString('base64')}`;

/** A split background with a white block crossing it: no two frames match, so the encoder keeps them all. */
async function bandedGif({ frames = 6, width = 160, height = 80, delay = 60 }: { frames?: number; width?: number; height?: number; delay?: number } = {}) {
  const pages: Buffer[] = [];
  for (let index = 0; index < frames; index++) {
    const pixels = Buffer.alloc(width * height * 4);
    const block = Math.round((index / frames) * (width - 12));
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      const white = y < 8 && x >= block && x < block + 12;
      const left = x < width / 2;
      pixels[at] = white ? 255 : left ? 255 : 0;
      pixels[at + 1] = white ? 255 : 0;
      pixels[at + 2] = white ? 255 : left ? 0 : 255;
      pixels[at + 3] = 255;
    }
    pages.push(await sharp(pixels, { raw: { width, height, channels: 4 } }).png().toBuffer());
  }
  return await sharp(pages, { join: { animated: true } }).gif({ delay: Array.from({ length: frames }, () => delay) }).toBuffer();
}

/** Every frame is different noise, so nothing is merged and the frame cap is what decides. */
async function noisyGif({ frames, width = 24, height = 24, delay = 40 }: { frames: number; width?: number; height?: number; delay?: number }) {
  const pages: Buffer[] = [];
  for (let index = 0; index < frames; index++) pages.push(await sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } }).png().toBuffer());
  return await sharp(pages, { join: { animated: true } }).gif({ delay: Array.from({ length: frames }, () => delay) }).toBuffer();
}

test('a GIF or animated WebP is kept as one 512px animation', async () => {
  const fromGif = await decodeAvatarAnimation(dataUrl(await bandedGif()));
  const gif = await sharp(fromGif, { animated: true }).metadata();
  assert.equal(gif.format, 'webp');
  assert.equal(gif.width, ANIMATION_SIZE);
  assert.equal(gif.pageHeight, ANIMATION_SIZE);
  assert.ok((gif.pages ?? 0) > 1, 'the frames survive the re-encode');

  const webpIn = await sharp(await bandedGif(), { animated: true }).webp().toBuffer();
  const fromWebp = await decodeAvatarAnimation(dataUrl(webpIn, 'webp'));
  assert.equal((await sharp(fromWebp, { animated: true }).metadata()).format, 'webp');
});

test('the still\'s crop square is cut from the animation, so both views line up', async () => {
  const source = { width: 160, height: 80 };
  const kept = await decodeAvatarAnimation(dataUrl(await bandedGif(source)), { left: 0, top: 0, size: 80, sourceWidth: source.width, sourceHeight: source.height });
  const { data, info } = await sharp(kept, { animated: true }).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, ANIMATION_SIZE);
  // The left half of the source is red; the crop took only that half, so the far edge is red too.
  const pixel = (x: number, y: number) => { const at = (y * info.width + x) * info.channels; return [data[at], data[at + 1], data[at + 2]]; };
  for (const x of [40, 480]) {
    const [red, green, blue] = pixel(x, 400);
    assert.ok(red > 180 && green < 70 && blue < 70, `x=${x} is red, not the blue half: ${red},${green},${blue}`);
  }
});

test('a still, a too-long, too-many-frame, too-large or non-image file is refused', async () => {
  const still = await sharp({ create: { width: 40, height: 40, channels: 3, background: 'red' } }).webp().toBuffer();
  await assert.rejects(decodeAvatarAnimation(dataUrl(still, 'webp')), /is a still/);
  await assert.rejects(decodeAvatarAnimation(dataUrl(await noisyGif({ frames: 101 }))), /100 frames or fewer/);
  await assert.rejects(decodeAvatarAnimation(dataUrl(await bandedGif({ frames: 20, delay: 600 }))), /10 seconds or less/);
  await assert.rejects(decodeAvatarAnimation(dataUrl(await bandedGif({ width: 2000, height: 2000 }))), /too large to keep/);
  for (const value of [null, {}, '', 'https://example.invalid/pet.gif', dataUrl(Buffer.from('not an image at all')), dataUrl(await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer(), 'gif'), `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`]) {
    await assert.rejects(decodeAvatarAnimation(value as unknown as string), /could not be loaded|Only a GIF or WebP/);
  }
  await assert.rejects(decodeAvatarAnimation(dataUrl(Buffer.alloc(10 * 1024 * 1024 + 1))), (error: { status?: number }) => error.status === 413);
});

test('a kept animation is small enough to store and stays inside the Bot folder', async () => {
  const kept = await decodeAvatarAnimation(dataUrl(await noisyGif({ frames: 100 })));
  assert.ok(kept.length <= ANIMATION_BYTES, `kept ${kept.length} bytes`);

  const workspaceRoot = await mkdtemp(path.join(tmpdir(), 'bot-avatar-animation-'));
  try {
    const bot = { slug: 'test', workspaceRoot };
    const still = '/api/bots/test/avatar/' + 'd'.repeat(64) + '.png';
    // A new animation always arrives with the still it was cut from.
    await assert.rejects(avatarAnimationPatch(bot, { avatarAnimation: dataUrl(await bandedGif()) }), /needs its still picture/);
    const patch = await avatarAnimationPatch(bot, { avatarAnimation: dataUrl(await bandedGif()), avatarImage: still });
    assert.match(patch.avatarAnimation as string, /^\/api\/bots\/test\/avatar\/[a-f0-9]{64}\.webp$/);
    const file = avatarAnimationFile(patch.avatarAnimation);
    assert.ok(file?.startsWith('.bot/avatar-images/'));
    assert.ok((await stat(path.join(workspaceRoot, file!))).size > 0);
    const stored = await readAvatarAnimation(bot, patch.avatarAnimation);
    assert.ok((await sharp(stored, { animated: true }).metadata()).pages! > 1);
    // Identical uploads converge on one file, and the crop never becomes Bot data.
    assert.deepEqual(await avatarAnimationPatch({ ...bot, ...patch }, { avatarAnimation: patch.avatarAnimation }), { avatarAnimation: patch.avatarAnimation });
    // Keeping the old animation over a new still would show the wrong picture, so it is dropped instead.
    assert.deepEqual(await avatarAnimationPatch({ ...bot, ...patch }, { avatarAnimation: patch.avatarAnimation, avatarImage: '/api/bots/test/avatar/' + 'c'.repeat(64) + '.png' }), { avatarAnimation: null, avatarImage: '/api/bots/test/avatar/' + 'c'.repeat(64) + '.png' });
    const cropped = await avatarAnimationPatch(bot, { avatarAnimation: dataUrl(await bandedGif()), avatarImage: still, avatarCrop: { left: 0, top: 0, size: 80, sourceWidth: 160, sourceHeight: 80 } });
    assert.equal('avatarCrop' in cropped, false);
    assert.equal(avatarAnimationFile('/api/bots/test/avatar/' + 'a'.repeat(64) + '.png'), null);
    assert.deepEqual(await avatarAnimationPatch({ ...bot, ...patch }, { avatarAnimation: null }), { avatarAnimation: null });
    // A file the gateway did not mint is refused, like every other avatar reference.
    for (const value of ['/etc/passwd', '/api/bots/test/avatar/' + 'b'.repeat(64) + '.png', 'https://example.invalid/a.webp']) {
      await assert.rejects(avatarAnimationPatch(bot, { avatarAnimation: value, avatarImage: still }), /could not be loaded/);
    }
  } finally { await rm(workspaceRoot, { recursive: true, force: true }); }
});

test('a gateway save serves the animation as WebP and keeps the still in step', { timeout: 60000 }, async t => {
  const { createFixture } = await import('../scripts/fixture.mts');
  const fixture = await createFixture(); t.after(() => fixture.close());
  const png = await sharp({ create: { width: 8, height: 6, channels: 4, background: '#ff1234' } }).png().toBuffer();
  const saved = await fixture.request('/api/bots/alpha', 'PUT', { avatarImage: `data:image/png;base64,${png.toString('base64')}`, avatarAnimation: dataUrl(await bandedGif()) });
  assert.equal(saved.status, 200);
  const animation = saved.body.avatarAnimation as string;
  assert.match(animation, /^\/api\/bots\/alpha\/avatar\/[a-f0-9]{64}\.webp$/);
  const response = await fetch(fixture.url + animation);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/webp');
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'");
  assert.ok((await sharp(Buffer.from(await response.arrayBuffer()), { animated: true }).metadata()).pages! > 1);

  // A room's member list carries the animation to the page. Before this it was always null.
  const room = await fixture.request('/api/rooms', 'POST', { name: 'Animated', members: ['alpha', 'beta'], runtimeMode: 'auto', model: null });
  assert.equal(room.status, 201, JSON.stringify(room.body));
  const rooms = await fixture.request('/api/rooms');
  const member = rooms.body.rooms[0].members.find((entry: { slug: string }) => entry.slug === 'alpha');
  assert.equal(member.avatarAnimation, animation);

  // A new animation without the still it was cut from is refused, so no Bot can point at an orphan.
  const orphan = await fixture.request('/api/bots/alpha', 'PUT', { avatarAnimation: dataUrl(await bandedGif()) });
  assert.equal(orphan.status, 400);
  assert.match(orphan.body.error, /needs its still picture/);
  assert.equal((await fixture.request('/api/bots/alpha')).body.avatarAnimation, animation, 'the refused save changed nothing');

  // A reload keeps it, and a new still without a new animation drops it, so the two never disagree.
  await fixture.restart();
  assert.equal((await fixture.request('/api/bots/alpha')).body.avatarAnimation, animation);
  const replaced = await fixture.request('/api/bots/alpha', 'PUT', { avatarImage: `data:image/png;base64,${(await sharp({ create: { width: 8, height: 6, channels: 4, background: '#1234ff' } }).png().toBuffer()).toString('base64')}` });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.avatarAnimation, null);
  assert.equal((await fetch(fixture.url + animation)).status, 200, 'the old file stays readable by its hashed URL');
});

test('a Bot made from a project keeps the animation it was given', { timeout: 90000 }, async t => {
  const { createFixture } = await import('../scripts/fixture.mts');
  const fixture = await createFixture({ scenario: 'adopt' }); t.after(() => fixture.close());
  const png = await sharp({ create: { width: 8, height: 6, channels: 4, background: '#22aa44' } }).png().toBuffer();
  const adopted = await fixture.request('/api/bots/adopt', 'POST', {
    projectId: 'project-app', threadId: 'thread-app-1', name: 'Animated Keeper', shape: 'sphere', color: 'teal',
    avatarImage: `data:image/png;base64,${png.toString('base64')}`, avatarAnimation: dataUrl(await bandedGif()),
  });
  assert.equal(adopted.status, 200, JSON.stringify({ body: adopted.body, keys: Object.keys(adopted.body) }));
  assert.match(adopted.body.avatarImage as string, /\.png$/);
  assert.match(adopted.body.avatarAnimation as string, /^\/api\/bots\/animated-keeper\/avatar\/[a-f0-9]{64}\.webp$/);
  const served = await fetch(fixture.url + adopted.body.avatarAnimation);
  assert.equal(served.headers.get('content-type'), 'image/webp');
});

test('an archive carries the animation, and older archives without one still import', async () => {
  const { exportBotArchive, readBotArchive, validateBotArchive, writeBotArchive } = await import('./bot-archive.mts');
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), 'bot-avatar-archive-'));
  try {
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(path.join(workspaceRoot, 'memory'), { recursive: true });
    await writeFile(path.join(workspaceRoot, 'AGENTS.md'), '# Alpha\n');
    await writeFile(path.join(workspaceRoot, 'memory/MEMORY.md'), '# Alpha memory\n');
    const still = await sharp({ create: { width: 8, height: 6, channels: 4, background: '#ff1234' } }).png().toBuffer();
    // The still and the animation are stored through the same helpers the gateway uses.
    const { storeAvatarImage, storeAvatarMedia } = await import('./avatar-images.mts');
    const bot = {
      slug: 'alpha', workspaceRoot, name: 'Alpha', label: '', shape: 'sphere', color: 'teal', adopted: false, dataDir: workspaceRoot,
      avatarImage: await storeAvatarImage({ workspaceRoot, slug: 'alpha' }, still),
      avatarAnimation: await storeAvatarMedia({ workspaceRoot, slug: 'alpha' }, 'webp', await decodeAvatarAnimation(dataUrl(await bandedGif()))),
    };
    const { bytes } = await exportBotArchive(bot as never);
    const entries = [...(await readBotArchive(bytes)).keys()];
    assert.ok(entries.includes('avatar.png') && entries.includes('avatar.webp'));
    const { preview } = await validateBotArchive(bytes);
    assert.equal(preview.avatarImage, `data:image/png;base64,${still.toString('base64')}`);
    assert.match(preview.avatarAnimation!, /^data:image\/webp;base64,/);

    // An archive from before this feature has only avatar.png: no animation, no error.
    const older = new Map(await readBotArchive(bytes));
    older.delete('avatar.webp');
    const olderPreview = (await validateBotArchive(await writeBotArchive(older))).preview;
    assert.equal(olderPreview.avatarAnimation, undefined);
    assert.ok(olderPreview.avatarImage);
  } finally { await rm(workspaceRoot, { recursive: true, force: true }); }
});
