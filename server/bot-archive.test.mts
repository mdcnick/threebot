import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as yazl from "yazl";
import { SKILL_ROOTS, archivePath, excludedArchivePath, exportBotArchive, isSkillArchivePath, readBotArchive, redactArchiveText, validateBotArchive, writeBotArchive } from "./bot-archive.mts";
import { inspectBotSkillsSync, syncBotSkills } from "./bot-skills-sync.mts";
import type { Bot } from "./main-bot.mts";

const botFor = (workspaceRoot: string): Bot => ({ slug: "alpha", workspaceRoot, name: "Alpha", label: "Reviews", shape: "sphere", color: "teal", section: null, pinned: false, hidden: false, primary: false, creator: false, notifications: false, projectId: null, mainThreadId: null, createdAt: "2026-01-01", adopted: false, environmentId: "local", dataDir: workspaceRoot });

test("archive paths reject traversal on Unix and Windows", () => {
  for (const name of ["../secret", "a/../secret", "a\\..\\secret", "/etc/passwd", "C:\\secret", "a//b"]) assert.equal(archivePath(name), null);
  assert.equal(archivePath("skills\\example\\SKILL.md"), "skills/example/SKILL.md");
});

test("sensitive paths are excluded at every depth", () => {
  for (const name of ["skills/x/.env.local", "skills/x/private-ssh-key.txt", "skills/x/id.key", "skills/x/token.json", "skills/.git/config", "skills/node_modules/x"]) assert.equal(excludedArchivePath(name), true, name);
  for (const name of ["skills/x/credentials.json", "skills/x/.npmrc", "skills/x/id_ed25519", "skills/x/client_secret.txt", "skills/x/cert.p12"]) assert.equal(excludedArchivePath(name), true, name);
  assert.equal(excludedArchivePath("skills/x/SKILL.md"), false);
});

test("redaction reports high confidence secrets without claiming complete coverage", () => {
  const result = redactArchiveText(`hello ghp_${"a".repeat(36)} end`);
  assert.equal(result.redacted, true);
  assert.equal(result.text, "hello [REDACTED] end");
  assert.equal(redactArchiveText("nothing detected").redacted, false);
  for (const secret of [`xoxb-${"1".repeat(12)}`, `Bearer ${"a".repeat(24)}`, `AIza${"b".repeat(35)}`, `sk_live_${"c".repeat(20)}`, "eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeK"]) {
    const cleaned = redactArchiveText(`key ${secret} end`);
    assert.equal(cleaned.redacted, true, secret);
    assert.doesNotMatch(cleaned.text, new RegExp(secret.slice(0, 12).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  const assigned = redactArchiveText('password: hunter2pass\nAPI_KEY="abcdef123456"\nNo password here.');
  assert.equal(assigned.text, 'password: [REDACTED]\nAPI_KEY="[REDACTED]"\nNo password here.');
  // Structured config, as a skill's JSON file would hold it.
  assert.equal(redactArchiveText('{"api_key": "abcdef123456", "name": "demo"}').text, '{"api_key": "[REDACTED]", "name": "demo"}');
});

test('masking a value in bot.json keeps the file importable', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bot-archive-masked-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const label of ['-----BEGIN PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----\nMIIEabcdefgh', 'say "password: hunter2pass"', 'password: "hunter2pass']) {
    const { bytes, report } = await exportBotArchive({ ...botFor(root), label });
    const text = (await readBotArchive(bytes)).get('.bot/bot.json')!.toString('utf8');
    const identity = JSON.parse(text) as { label: string; color: string };
    assert.equal(identity.color, botFor(root).color, label);
    assert.doesNotMatch(text, /MIIEabcdefgh|hunter2pass/);
    assert.equal(report.redacted.includes('.bot/bot.json'), identity.label !== label);
  }
});

test('a secret under a telling name in bot.json is masked too', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bot-archive-named-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bytes } = await exportBotArchive({ ...botFor(root), avatarDefinition: { password: 'hunter2pass', title: 'kept' } } as unknown as Parameters<typeof exportBotArchive>[0]);
  const identity = JSON.parse((await readBotArchive(bytes)).get('.bot/bot.json')!.toString('utf8'));
  assert.deepEqual(identity.avatarDefinition, { password: '[REDACTED]', title: 'kept' });
});

test('export keeps every harness skill folder, so .pi/skills survives export and import', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bot-archive-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of SKILL_ROOTS) {
    await mkdir(path.join(root, ...folder.split('/'), 'demo'), { recursive: true });
    await writeFile(path.join(root, ...folder.split('/'), 'demo', 'SKILL.md'), `---\nname: Demo for ${folder}\n---\n`);
  }
  // A linked skill is not exported; it could point outside the Bot.
  const outside = await mkdtemp(path.join(tmpdir(), 'bot-archive-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(path.join(outside, 'linked'), { recursive: true });
  await writeFile(path.join(outside, 'linked', 'SKILL.md'), '---\nname: Outside\n---\n');
  await symlink(path.join(outside, 'linked'), path.join(root, '.pi', 'skills', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

  const { bytes, report } = await exportBotArchive(botFor(root));
  const files = [...(await readBotArchive(bytes)).keys()].sort();
  for (const folder of SKILL_ROOTS) assert.ok(files.includes(`${folder}/demo/SKILL.md`), `${folder} is exported`);
  assert.equal(isSkillArchivePath('.pi/skills/demo/SKILL.md'), true);
  assert.equal(isSkillArchivePath('pi/skills/demo/SKILL.md'), false, 'only the leading dot form is a skill folder');
  assert.equal(isSkillArchivePath('.pi/skills'), false, 'a bare folder is not a file to restore');
  assert.ok(report.excluded.some((name) => name.startsWith('.pi/skills/linked')), 'the linked skill is reported as excluded');

  const { preview } = await validateBotArchive(bytes);
  for (const folder of SKILL_ROOTS) assert.ok(preview.skills.includes(`${folder}/demo`), `${folder} is previewed as a skill`);
});

test("archive round trips allowed files and rejects unsupported entries", async () => {
  const input = new Map([["threebot-export.json", Buffer.from('{}')], ["skills/example/SKILL.md", Buffer.from('hello')]]);
  assert.deepEqual(await readBotArchive(await writeBotArchive(input)), input);
  await assert.rejects(writeBotArchive(new Map([["skills/.env", Buffer.from('secret')]])), /Unsupported/);
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from("secret"), "skills/.env");
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
  await assert.rejects(readBotArchive(Buffer.concat(chunks)), /Unsupported/);
});

test('ZIP reader rejects real traversal names, duplicate names and symlinks', async () => {
  const unsafeZip = async (name: string, duplicate = false) => {
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from('one'), name);
    if (duplicate) zip.addBuffer(Buffer.from('two'), name);
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  };
  const traversal = await unsafeZip('xx/secret');
  for (let index = traversal.indexOf('xx/secret'); index >= 0; index = traversal.indexOf('xx/secret', index + 1)) traversal.write('../secret', index);
  await assert.rejects(readBotArchive(traversal));
  await assert.rejects(readBotArchive(await unsafeZip('same', true)), /Duplicate/);
  const symlink = await unsafeZip('link');
  const central = symlink.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(central >= 0);
  symlink.writeUInt32LE((0o120777 << 16) >>> 0, central + 38);
  await assert.rejects(readBotArchive(symlink), /Unsupported/);
  for (const name of ['CON', 'file:secret', 'folder/name.']) assert.equal(archivePath(name), null);
});

test('canonical skills travel once: the projected copies and the manifest stay behind', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bot-archive-canonical-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const put = async (rel: string, text: string) => {
    await mkdir(path.join(root, ...rel.split('/').slice(0, -1)), { recursive: true });
    await writeFile(path.join(root, ...rel.split('/')), text);
  };
  await put('.bot/skills/demo/SKILL.md', '---\nname: Demo\n---\n');
  await put('.bot/skills/demo/references/notes.md', 'Notes.\n');
  await syncBotSkills({ workspaceRoot: root });
  // A hand-written skill of the user's, in a folder the gateway also projects into.
  await put('.claude/skills/manual/SKILL.md', '---\nname: Manual\n---\n');
  // A copy of the canonical skill that somebody edited: it is not Threebot's copy any more.
  await put('.agents/skills/demo/SKILL.md', '---\nname: Edited by hand\n---\n');
  // A file that is not one skill folder and its files, or a temporary one: import would refuse it, so it stays here.
  await put('.bot/skills/stray.md', 'not a skill\n');
  const { managedPaths } = await inspectBotSkillsSync({ workspaceRoot: root });
  assert.equal(managedPaths.length, 3, 'the edited copy is no longer one of ours');

  const { bytes, report } = await exportBotArchive(botFor(root), { managed: managedPaths });
  const names = [...(await readBotArchive(bytes)).keys()].sort();
  assert.ok(names.includes('.bot/skills/demo/SKILL.md'), 'the canonical skill travels');
  assert.ok(names.includes('.bot/skills/demo/references/notes.md'));
  assert.equal(names.includes('.bot/skills/.manifest.json'), false, 'the manifest never travels');
  assert.equal(names.includes('.claude/skills/demo/SKILL.md'), false, 'a copy Threebot still owns is not exported twice');
  assert.ok(names.includes('.claude/skills/manual/SKILL.md'), "the user's own skill still travels");
  assert.ok(names.includes('.agents/skills/demo/SKILL.md'), 'an edited copy is exported as the skill it now is');
  assert.ok(report.excluded.some((name) => name.startsWith('.claude/skills/demo/SKILL.md')), 'the skipped copy is reported');
  assert.equal(names.includes('.bot/skills/stray.md'), false, 'a stray file beside the skill folders never travels');
  assert.ok(report.excluded.some((name) => name.startsWith('.bot/skills/stray.md')), 'and is reported as left behind');

  const { preview } = await validateBotArchive(bytes);
  assert.ok(preview.skills.includes('.bot/skills/demo'), 'the canonical skill is previewed as a skill');
  assert.equal(isSkillArchivePath('.bot/skills/demo/SKILL.md'), true);
  assert.equal(isSkillArchivePath('.bot/skills/.manifest.json'), false);
  assert.equal(isSkillArchivePath('.bot/skills/demo/notes.tmp'), false);
  assert.equal(isSkillArchivePath('.bot/skills'), false);
});

test('import refuses a manifest, a temporary file and a traversal inside the canonical folder', async () => {
  const valid = async (extra: Record<string, string>) => {
    const files = new Map<string, Buffer>([
      ['threebot-export.json', Buffer.from(JSON.stringify({ format: 'threebot-bot-export', version: 1 }))],
      ['.bot/bot.json', Buffer.from(JSON.stringify({ name: 'Alpha', label: '', shape: 'sphere', color: 'teal' }))],
      ['AGENTS.md', Buffer.from('Be useful.\n')],
      ['memory/MEMORY.md', Buffer.from('')],
      ...Object.entries(extra).map(([name, text]) => [name, Buffer.from(text)] as [string, Buffer]),
    ]);
    return writeBotArchive(files);
  };
  const accepted = await validateBotArchive(await valid({ '.bot/skills/demo/SKILL.md': '---\nname: Demo\n---\n' }));
  assert.deepEqual(accepted.preview.skills, ['.bot/skills/demo']);
  for (const name of ['.bot/skills/.manifest.json', '.bot/skills/demo/notes.tmp']) {
    await assert.rejects(validateBotArchive(await valid({ [name]: 'x' })), /Unsupported ZIP entry/u, name);
  }
});

test('import refuses anything under .bot/skills that is not one skill folder and its files', async () => {
  const valid = async (extra: Record<string, string>) => writeBotArchive(new Map<string, Buffer>([
    ['threebot-export.json', Buffer.from(JSON.stringify({ format: 'threebot-bot-export', version: 1 }))],
    ['.bot/bot.json', Buffer.from(JSON.stringify({ name: 'Alpha', label: '', shape: 'sphere', color: 'teal' }))],
    ['AGENTS.md', Buffer.from('Be useful.\n')],
    ['memory/MEMORY.md', Buffer.from('')],
    ...Object.entries(extra).map(([name, text]) => [name, Buffer.from(text)] as [string, Buffer]),
  ]));
  // A Windows or macOS filesystem folds `.MANIFEST.json` into the manifest Threebot never ships, and `.TMP`
  // into a temporary file: neither is a skill file, whatever its case.
  for (const name of ['.bot/skills/.MANIFEST.json', '.bot/skills/demo/.hidden', '.bot/skills/demo/foo.TMP', '.bot/skills/stray.md']) {
    assert.equal(isSkillArchivePath(name), false, name);
    await assert.rejects(validateBotArchive(await valid({ [name]: 'x' })), /Unsupported ZIP entry/u, name);
  }
  // Names a restore on Windows could not even create are not skill paths either.
  for (const name of ['.bot/skills/CON/SKILL.md', '.bot/skills/demo/node_modules/x.js', '.bot/skills/demo', '.bot/skills']) assert.equal(isSkillArchivePath(name), false, name);
  assert.equal(isSkillArchivePath('.bot/skills/demo/SKILL.md'), true);
  const ok = await validateBotArchive(await valid({ '.bot/skills/demo/references/notes.md': 'Notes.\n' }));
  assert.deepEqual(ok.preview.skills, ['.bot/skills/demo']);
});

test('shared skills ride along only when the caller includes them, as canonical copies', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bot-archive-shared-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const put = async (rel: string, text: string) => {
    await mkdir(path.join(root, ...rel.split('/').slice(0, -1)), { recursive: true });
    await writeFile(path.join(root, ...rel.split('/')), text);
  };
  await put('.bot/skills/demo/SKILL.md', '---\nname: Demo\n---\n');
  const shared = [{ slug: 'handbook', files: [{ rel: 'SKILL.md', bytes: Buffer.from('---\nname: Handbook\n---\n') }, { rel: 'references/rules.md', bytes: Buffer.from('Rules.\n') }] }];

  const without = await exportBotArchive(botFor(root));
  assert.equal([...(await readBotArchive(without.bytes)).keys()].some((name) => name.includes('handbook')), false, 'not included by default');

  const withShared = await exportBotArchive(botFor(root), { sharedSkills: shared });
  const names = [...(await readBotArchive(withShared.bytes)).keys()].sort();
  assert.ok(names.includes('.bot/skills/handbook/SKILL.md'), 'travels as a canonical copy');
  assert.ok(names.includes('.bot/skills/handbook/references/rules.md'));
  assert.equal(names.includes('.bot/skills/.manifest.json'), false, 'the manifest never travels');
  const { preview } = await validateBotArchive(withShared.bytes);
  assert.ok(preview.skills.includes('.bot/skills/handbook'));

  // A slug the Bot already exports (its own canonical skill) is never written twice.
  const duplicate = await exportBotArchive(botFor(root), { sharedSkills: [{ slug: 'demo', files: [{ rel: 'SKILL.md', bytes: Buffer.from('---\nname: Other\n---\n') }] }] });
  const dupNames = [...(await readBotArchive(duplicate.bytes)).keys()].filter((name) => name === '.bot/skills/demo/SKILL.md');
  assert.equal(dupNames.length, 1);
});
