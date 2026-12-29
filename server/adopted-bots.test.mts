import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  archiveAdoptedData, excludePattern, excludePatterns, gitRepo, mergeJsonFile, mirrorExcludeKey, planAdoption, readAdopted, registerAdopted,
  resolveAllowedMirrorDir, projectAgentsMd, stripManaged, syncMirrorExcludes, undoAdoptionFiles, unregisterAdopted, withProjectAgents, writeExcludeBlock, type AdoptedBot, type AdoptedFile,
} from './adopted-bots.mts';
import { createBotWorkspace, type BotWorkspaceDeps } from './bot-workspace.mts';
import { createMainBotRegistry, type Bot } from './main-bot.mts';
import { mergeManaged, renderAgentsMd, MANAGED_END, MANAGED_START } from './bot-template.mts';

async function tempDir(t: TestContext, prefix: string) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', XDG_CONFIG_HOME: path.join(tmpdir(), 'adopt-no-xdg') } });
/** A repo with its own tracked CLAUDE.md, AGENTS.md and .gitignore, committed and clean. */
async function repo(t: TestContext) {
  const dir = await tempDir(t, 'adopt-repo-');
  git(dir, 'init', '-q');
  await writeFile(path.join(dir, 'CLAUDE.md'), '# Repo rules for Claude\n');
  await writeFile(path.join(dir, 'AGENTS.md'), '# Repo rules\nRun the tests before you push.\n');
  await writeFile(path.join(dir, '.gitignore'), 'node_modules/\n');
  await writeFile(path.join(dir, 'index.js'), 'console.log(1)\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return dir;
}
const status = (dir: string) => git(dir, 'status', '--porcelain', '--untracked-files=all', '--ignored=no');

function entryFor(dir: string, slug: string, extra: Partial<AdoptedBot> = {}): AdoptedBot {
  return { slug, path: dir, environmentId: 'local', projectId: `project-${slug}`, adoptedAt: '2026-01-01T00:00:00Z', git: null, files: [], createdDirs: [], codexTrust: false, ...extra };
}

test('discovery finds Bots registered outside BOTS_ROOT, with their data in .bot/ and their slug reserved', async (t) => {
  const botsRoot = await tempDir(t, 'adopt-bots-');
  const project = await tempDir(t, 'adopt-project-');
  await mkdir(path.join(botsRoot, 'plain', '.bot'), { recursive: true });
  await writeFile(path.join(botsRoot, 'plain', '.bot', 'bot.json'), JSON.stringify({ name: 'Plain', createdAt: '2026-01-01T00:00:00Z' }));
  // A BOTS_ROOT folder that collides with an adopted slug is not a second Bot.
  await mkdir(path.join(botsRoot, 'repo', '.bot'), { recursive: true });
  await writeFile(path.join(botsRoot, 'repo', '.bot', 'bot.json'), JSON.stringify({ name: 'Impostor' }));
  await mkdir(path.join(project, '.bot'), { recursive: true });
  await writeFile(path.join(project, '.bot', 'bot.json'), JSON.stringify({ name: 'Repo Bot', createdAt: '2026-01-02T00:00:00Z' }));
  await registerAdopted(botsRoot, entryFor(project, 'repo', { environmentId: 'local' }));
  const registry = createMainBotRegistry({ botsRoot });
  const bots = await registry.list();
  assert.deepEqual(bots.map((bot) => [bot.slug, bot.name, bot.adopted]), [['plain', 'Plain', false], ['repo', 'Repo Bot', true]]);
  const adopted = bots.find((bot) => bot.slug === 'repo')!;
  assert.equal(adopted.workspaceRoot, project);
  assert.equal(adopted.dataDir, path.join(project, '.bot'));
  assert.equal(adopted.environmentId, 'local');
  assert.equal(bots.find((bot) => bot.slug === 'plain')!.dataDir, path.join(botsRoot, 'plain'));

  // Saving writes the adopted Bot's own bot.json, without the fields discovery works out.
  await registry.save('repo', { label: 'Keeps the repo tidy', adopted: false, workspaceRoot: '/elsewhere', dataDir: '/x' });
  const saved = JSON.parse(await readFile(path.join(project, '.bot', 'bot.json'), 'utf8'));
  assert.equal(saved.label, 'Keeps the repo tidy');
  for (const key of ['adopted', 'workspaceRoot', 'dataDir', 'environmentId', 'slug']) assert.equal(key in saved, false, key);
  assert.equal(existsSync(path.join(botsRoot, 'repo', '.bot', 'bot.json')), true);
  assert.equal(JSON.parse(await readFile(path.join(botsRoot, 'repo', '.bot', 'bot.json'), 'utf8')).label, undefined);

  // Deleting never moves the user's project to the trash; release is the way out.
  await assert.rejects(registry.remove('repo'), /Turn it back into a plain project/);
  assert.equal(existsSync(project), true);
  await assert.rejects(registry.release('plain', async () => {}), /Only a Bot made from a project/);
  const after = await registry.release('repo', async () => { await unregisterAdopted(botsRoot, 'repo'); });
  assert.deepEqual(after.map((bot) => bot.slug), ['plain', 'repo']);
  // With the slug free again, the BOTS_ROOT folder is a Bot of its own.
  assert.equal(after.find((bot) => bot.slug === 'repo')!.name, 'Impostor');
  assert.deepEqual(await readAdopted(botsRoot), []);
});

test('the main Bot must hand over before it turns back into a plain project', async (t) => {
  const botsRoot = await tempDir(t, 'adopt-bots-');
  const project = await tempDir(t, 'adopt-project-');
  await mkdir(path.join(botsRoot, 'plain', '.bot'), { recursive: true });
  await writeFile(path.join(botsRoot, 'plain', '.bot', 'bot.json'), JSON.stringify({ name: 'Plain', createdAt: '2026-01-02T00:00:00Z' }));
  await mkdir(path.join(project, '.bot'), { recursive: true });
  await writeFile(path.join(project, '.bot', 'bot.json'), JSON.stringify({ name: 'Repo', createdAt: '2026-01-01T00:00:00Z' }));
  await registerAdopted(botsRoot, entryFor(project, 'repo'));
  const registry = createMainBotRegistry({ botsRoot });
  assert.equal((await registry.list()).find((bot) => bot.primary)!.slug, 'repo');
  await assert.rejects(registry.release('repo', async () => {}), /Choose another main Bot first/);
  await assert.rejects(registerAdopted(botsRoot, entryFor(project, 'other')), /already a Bot/);
});

test('adoption keeps a git repo clean, never touches tracked files, and undo restores it byte for byte', async (t) => {
  const dir = await repo(t);
  const botsRoot = await tempDir(t, 'adopt-bots-');
  // The user's own untracked Claude settings stay theirs: adoption only adds its keys.
  await mkdir(path.join(dir, '.claude'));
  // ...including a value adoption has to replace, which comes back on release.
  await writeFile(path.join(dir, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, enableAllProjectMcpServers: false }));
  const before = { status: status(dir), exclude: await readFile(path.join(dir, '.git', 'info', 'exclude'), 'utf8'), tracked: git(dir, 'ls-files', '-s'), head: git(dir, 'rev-parse', 'HEAD') };
  assert.match(before.status, /\.claude\/settings\.local\.json/);

  const repoInfo = (await gitRepo(dir))!;
  assert.equal(repoInfo.prefix, '');
  assert.equal(repoInfo.exclude, path.join(dir, '.git', 'info', 'exclude'));
  const { files, createdDirs } = await planAdoption(dir, repoInfo);
  assert.deepEqual(Object.fromEntries(files.map((f) => [f.path, f.mode])), {
    'CLAUDE.local.md': 'created', 'AGENTS.override.md': 'created', '.mcp.json': 'created',
    '.claude/settings.local.json': 'merged', '.codex/config.toml': 'created', '.pi/mcp.json': 'created',
  });
  assert.deepEqual(createdDirs, ['.codex', '.pi']);
  const entry = entryFor(dir, 'repo-bot', { git: repoInfo, files, createdDirs });
  await writeExcludeBlock(repoInfo.exclude, entry.slug, excludePatterns(entry));

  // What the gateway writes for an adopted Bot.
  await mkdir(path.join(dir, '.bot', 'memory'), { recursive: true });
  await mkdir(path.join(dir, '.bot', 'library'), { recursive: true });
  await writeFile(path.join(dir, '.bot', 'bot.json'), '{"name":"Repo Bot"}\n');
  await writeFile(path.join(dir, '.bot', 'memory', 'MEMORY.md'), '# memory\n- remember me\n');
  await writeFile(path.join(dir, '.bot', 'library', 'report.html'), '<p>report</p>\n');
  await writeFile(path.join(dir, 'CLAUDE.local.md'), 'bot\n');
  await writeFile(path.join(dir, 'AGENTS.override.md'), 'bot\n');
  await mergeJsonFile(path.join(dir, '.mcp.json'), { 'mcpServers.bot': { url: 'http://127.0.0.1/mcp/bot' } }, files.find((f) => f.path === '.mcp.json')!);
  const claude = files.find((f) => f.path === '.claude/settings.local.json')!;
  await mergeJsonFile(path.join(dir, '.claude', 'settings.local.json'), { enableAllProjectMcpServers: true }, claude);
  assert.deepEqual(claude.keys, []);
  assert.deepEqual(claude.originals, { enableAllProjectMcpServers: false });
  await mergeJsonFile(path.join(dir, '.claude', 'settings.local.json'), { enableAllProjectMcpServers: true }, claude);
  assert.deepEqual(claude.originals, { enableAllProjectMcpServers: false }, 'a rewrite keeps the original, not its own value');
  assert.equal(JSON.parse(await readFile(path.join(dir, '.claude', 'settings.local.json'), 'utf8')).enableAllProjectMcpServers, true);
  await mkdir(path.join(dir, '.codex'));
  await writeFile(path.join(dir, '.codex', 'config.toml'), '[mcp_servers.bot]\n');
  await mergeJsonFile(path.join(dir, '.pi', 'mcp.json'), { 'mcpServers.bot': { url: 'x' } }, files.find((f) => f.path === '.pi/mcp.json')!);

  assert.equal(status(dir), '', 'git status stays clean while the folder is a Bot');
  assert.equal(git(dir, 'ls-files', '-s'), before.tracked);
  assert.equal(await readFile(path.join(dir, 'CLAUDE.md'), 'utf8'), '# Repo rules for Claude\n');
  assert.equal(await readFile(path.join(dir, 'AGENTS.md'), 'utf8'), '# Repo rules\nRun the tests before you push.\n');
  assert.equal(await readFile(path.join(dir, '.gitignore'), 'utf8'), 'node_modules/\n');

  await undoAdoptionFiles(entry);
  const archive = await archiveAdoptedData(botsRoot, entry, 1);
  assert.equal(archive, path.join(botsRoot, '.botapp', 'adopted-archive', 'repo-bot-1'));
  assert.equal(await readFile(path.join(archive!, 'memory', 'MEMORY.md'), 'utf8'), '# memory\n- remember me\n');
  assert.equal(await readFile(path.join(archive!, 'library', 'report.html'), 'utf8'), '<p>report</p>\n');
  assert.equal(JSON.parse(await readFile(path.join(archive!, 'adopted-from.json'), 'utf8')).path, dir);
  for (const gone of ['.bot', 'CLAUDE.local.md', 'AGENTS.override.md', '.mcp.json', '.codex', '.pi']) assert.equal(existsSync(path.join(dir, gone)), false, gone);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, '.claude', 'settings.local.json'), 'utf8')), { permissions: { allow: ['Bash(ls)'] }, enableAllProjectMcpServers: false });
  assert.equal(await readFile(path.join(dir, '.git', 'info', 'exclude'), 'utf8'), before.exclude);
  assert.equal(status(dir), before.status);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), before.head);
});

test('a project inside a repo excludes its own paths; tracked files are refused or skipped, never written', async (t) => {
  const dir = await repo(t);
  const sub = path.join(dir, 'packages', 'app');
  await mkdir(sub, { recursive: true });
  await writeFile(path.join(sub, '.mcp.json'), '{"mcpServers":{}}\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'mcp');
  const info = (await gitRepo(sub))!;
  assert.equal(info.prefix, 'packages/app');
  const { files } = await planAdoption(sub, info);
  assert.equal(files.find((f) => f.path === '.mcp.json')!.mode, 'skipped');
  const patterns = excludePatterns(entryFor(sub, 'app', { git: info, files }));
  assert.ok(patterns.includes('/packages/app/.bot/'));
  assert.ok(patterns.includes('/packages/app/CLAUDE.local.md'));
  assert.ok(!patterns.some((p) => p.endsWith('.mcp.json')), 'a tracked file is not hidden from git');

  await writeFile(path.join(dir, 'CLAUDE.local.md'), 'tracked by this repo\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'local');
  await assert.rejects(planAdoption(dir, (await gitRepo(dir))!), /tracks CLAUDE\.local\.md/);
  await mkdir(path.join(sub, '.bot'));
  await assert.rejects(planAdoption(sub, info), /already has a \.bot folder/);
});

test('a folder outside git needs no exclude lines', async (t) => {
  const dir = await tempDir(t, 'adopt-plain-');
  assert.equal(await gitRepo(dir), null);
  const { files } = await planAdoption(dir, null);
  assert.deepEqual(excludePatterns(entryFor(dir, 'plain', { files })), []);
});

test('exclude patterns are anchored and escape what git would read as a pattern', () => {
  assert.equal(excludePattern('', '.bot/'), '/.bot/');
  assert.equal(excludePattern('my [app]', 'CLAUDE.local.md'), '/my \\[app\\]/CLAUDE.local.md');
  assert.equal(excludePattern('#x*?!', 'a'), '/\\#x\\*\\?\\!/a');
});

test('the exclude block is replaced in place and removed without touching other lines', async (t) => {
  const dir = await tempDir(t, 'adopt-exclude-');
  const file = path.join(dir, 'exclude');
  await writeFile(file, '# git ls-files --others --exclude-from=.git/info/exclude\n*.swp');
  await writeExcludeBlock(file, 'a', ['/.bot/']);
  await writeExcludeBlock(file, 'a', ['/.bot/', '/CLAUDE.local.md']);
  const text = await readFile(file, 'utf8');
  assert.equal(text.match(/threebot:a:start/g)!.length, 1);
  assert.match(text, /\*\.swp\n# threebot:a:start[^\n]*\n\/\.bot\/\n\/CLAUDE\.local\.md\n# threebot:a:end\n$/);
  const { removeExcludeBlock } = await import('./adopted-bots.mts');
  await removeExcludeBlock(file, 'a');
  assert.equal(await readFile(file, 'utf8'), '# git ls-files --others --exclude-from=.git/info/exclude\n*.swp\n');
});

test("merged instruction files give back the user's text exactly, and Codex's override carries the repo's AGENTS.md", () => {
  const block = renderAgentsMd({ bot: { name: 'Repo Bot', slug: 'repo-bot', adopted: true, workspaceRoot: '/work/repo' }, settings: {}, botsRoot: '/bots' });
  for (const own of ['', 'my notes\n', '# Mine\n\nline\n']) assert.equal(stripManaged(mergeManaged(own, block)), own || '');
  assert.equal(stripManaged(mergeManaged('', block)), '');
  const override = withProjectAgents(block, '# Repo rules\nRun the tests before you push.');
  assert.match(override, /## This project's own instructions[\s\S]*Run the tests before you push\.\n<!-- bot:managed:end -->/);
  assert.ok(override.endsWith(`${MANAGED_END}\n`));
  assert.equal(withProjectAgents(block, ''), block);
});

test("an adopted Bot's files keep the block on top and the project's own text after it, untouched, across rewrites", () => {
  const block = renderAgentsMd({ bot: { name: 'Repo Bot', slug: 'repo-bot', adopted: true, workspaceRoot: '/work/repo' }, settings: { userName: 'Sam' }, botsRoot: '/bots', instructions: '## Job\n- Triage issues.' });
  const own = '# My local notes\n\n    indented, kept as is\n';
  const merged = mergeManaged(own, block);
  assert.ok(merged.startsWith(MANAGED_START));
  assert.ok(merged.endsWith(`${MANAGED_END}\n\n${own}`));
  assert.equal(mergeManaged(merged, block), merged);
  assert.equal(stripManaged(merged), own);
  // The Bot's own standing instructions sit near the top of the block, right after the safety rules.
  assert.ok(merged.indexOf('## Standing instructions') < merged.indexOf('## How you talk'));
});

test("release gives back a project's local notes byte for byte, even when they show the managed markers as examples", async (t) => {
  // #433: notes that quote the markers, in fences and mid-line, and even a whole example block.
  const notes = [
    '# My local notes',
    'The gateway writes `<!-- bot:managed:start -->` … `<!-- bot:managed:end -->` mid-line here.',
    '',
    '```md',
    '<!-- bot:managed:start -->',
    '# You are Example',
    '<!-- bot:managed:end -->',
    '```',
    '~~~',
    '<!-- bot:managed:end -->',
    '~~~',
    'Trailing spaces stay.  ',
    '',
  ].join('\n');
  const dir = await tempDir(t, 'adopt-fenced-');
  for (const name of ['CLAUDE.local.md', 'AGENTS.override.md']) await writeFile(path.join(dir, name), notes);
  const { files } = await planAdoption(dir, null);
  assert.equal(files.find((f) => f.path === 'CLAUDE.local.md')!.mode, 'merged');
  assert.equal(files.find((f) => f.path === 'AGENTS.override.md')!.mode, 'merged');
  const render = (instructions: string) => renderAgentsMd({ bot: { name: 'Repo Bot', slug: 'repo-bot', adopted: true, workspaceRoot: dir }, settings: { userName: 'Sam' }, botsRoot: '/bots', instructions });
  for (const name of ['CLAUDE.local.md', 'AGENTS.override.md']) {
    const file = path.join(dir, name);
    // Adoption, then rewrites as the instructions change: the notes stay after the block, untouched.
    for (const instructions of ['## Job\n- Triage issues.', '## Job\n- Triage and label issues.', '']) {
      await writeFile(file, mergeManaged(await readFile(file, 'utf8'), render(instructions)));
      const text = await readFile(file, 'utf8');
      assert.ok(text.startsWith(MANAGED_START));
      assert.ok(text.endsWith(`${MANAGED_END}\n\n${notes}`), `${name}: ${JSON.stringify(text.slice(-200))}`);
      assert.equal(text.split(MANAGED_START).length, notes.split(MANAGED_START).length + 1, 'one block, plus the examples');
    }
  }
  await undoAdoptionFiles(entryFor(dir, 'repo-bot', { files }));
  for (const name of ['CLAUDE.local.md', 'AGENTS.override.md']) assert.equal(await readFile(path.join(dir, name), 'utf8'), notes, name);
  // Nothing to take out: the notes alone are left as they are.
  assert.equal(stripManaged(notes), notes);
});

test('adopted files with an unclosed tilde or backtick fence at EOF never misparse example markers', async (t) => {
  const block = renderAgentsMd({ bot: { name: 'Repo Bot', slug: 'repo-bot', adopted: true, workspaceRoot: '/work/repo' }, settings: { userName: 'Sam' }, botsRoot: '/bots', instructions: '## Job\n- Review PRs.' });
  const updated = renderAgentsMd({ bot: { name: 'Repo Bot', slug: 'repo-bot', adopted: true, workspaceRoot: '/work/repo' }, settings: { userName: 'Sam' }, botsRoot: '/bots', instructions: '## Job\n- Review PRs and issues.' });
  for (const [label, eol, fence] of [
    ['tilde LF', '\n', '~~~md'],
    ['tilde plain LF', '\n', '~~~'],
    ['backtick LF', '\n', '```md'],
    ['tilde CRLF', '\r\n', '~~~'],
    ['backtick CRLF', '\r\n', '```'],
  ] as const) {
    const notes = [
      '# Local notes',
      fence,
      MANAGED_START,
      '# You are Example',
      MANAGED_END,
    ].join(eol);
    // Before adoption: nothing to strip, and mergeManaged must prepend instead of overwriting inside the fence.
    assert.equal(stripManaged(notes), notes, `${label}: stripManaged before adoption`);
    const merged = mergeManaged(notes, block);
    assert.ok(merged.startsWith(`${MANAGED_START}\n# You are Repo Bot`), `${label}: prepended at start`);
    assert.ok(merged.endsWith(`${MANAGED_END}\n\n${notes}`), `${label}: notes untouched at EOF`);
    assert.equal(merged.split(MANAGED_START).length, 3, `${label}: real block plus fenced example`);
    // Subsequent rewrites replace only the real block at start.
    const rewritten = mergeManaged(merged, updated);
    assert.ok(rewritten.includes('Review PRs and issues.'), `${label}: updated real block`);
    assert.ok(rewritten.endsWith(`${MANAGED_END}\n\n${notes}`), `${label}: notes still untouched after rewrite`);
    // Release restores the user's file byte for byte.
    assert.equal(stripManaged(rewritten), notes, `${label}: release restores exact notes`);
    // CRLF-converted merged file also strips cleanly.
    const crlfMerged = `${block.trimEnd().replace(/\n/g, '\r\n')}\r\n\r\n${notes}`;
    assert.equal(stripManaged(crlfMerged), notes, `${label}: CRLF stripManaged restores exact notes`);
  }
  // End-to-end on disk for both CLAUDE.local.md and AGENTS.override.md.
  const dir = await tempDir(t, 'adopt-unclosed-tilde-');
  const tildeNotes = `# Project notes\n~~~\n${MANAGED_START}\n# You are Example\n${MANAGED_END}`;
  for (const name of ['CLAUDE.local.md', 'AGENTS.override.md']) await writeFile(path.join(dir, name), tildeNotes);
  const { files } = await planAdoption(dir, null);
  for (const name of ['CLAUDE.local.md', 'AGENTS.override.md']) {
    const file = path.join(dir, name);
    await writeFile(file, mergeManaged(await readFile(file, 'utf8'), block));
  }
  await undoAdoptionFiles(entryFor(dir, 'repo-bot', { files }));
  for (const name of ['CLAUDE.local.md', 'AGENTS.override.md']) {
    assert.equal(await readFile(path.join(dir, name), 'utf8'), tildeNotes, `${name} restored byte for byte`);
  }
  // A leading UTF-8 BOM on an adopted file still strips the managed block cleanly on release.
  const bomMerged = `\uFEFF${block}\nUser notes.\n`;
  assert.equal(stripManaged(bomMerged), '\uFEFFUser notes.\n');
  assert.equal(mergeManaged(bomMerged, updated).split(MANAGED_START).length, 2);
  // An unclosed fence added above a genuine adopted Threebot block (containing RULES_END) must not duplicate it.
  const aboveFence = `# User header\n~~~\nunclosed\n\n${block}\nUser footer.\n`;
  assert.equal(mergeManaged(aboveFence, updated).split(MANAGED_START).length, 2);
  assert.equal(stripManaged(aboveFence), '# User header\n~~~\nunclosed\n\nUser footer.\n');
});

test("project instructions may be missing, but other read failures propagate", async (t) => {
  const dir = await tempDir(t, 'adopt-project-instructions-');
  assert.equal(await projectAgentsMd(dir), '');
  await mkdir(path.join(dir, 'AGENTS.md'));
  await assert.rejects(() => projectAgentsMd(dir), { code: 'EISDIR' });
});

test('an adopted Bot is told where its folder, memory, library and the other Bots are', () => {
  const text = renderAgentsMd({ bot: { name: 'Repo Bot', slug: 'repo-bot', adopted: true, workspaceRoot: '/work/repo' }, settings: { userName: 'Sam' }, botsRoot: '/bots' });
  assert.match(text, /Your folder is Sam's project at \/work\/repo/);
  assert.match(text, /`\.bot\/memory\/MEMORY\.md`/);
  assert.match(text, /`\.bot\/memory\/log\.md`/);
  assert.match(text, /under `\.bot\/library\/`/);
  assert.match(text, /never add them to `\.gitignore`/);
  assert.match(text, /`\/bots\/\.botapp\/adopted\.json`/);
  assert.doesNotMatch(text, /\/bots\/repo-bot/);
  const plain = renderAgentsMd({ bot: { name: 'Plain', slug: 'plain' }, settings: {}, botsRoot: '/bots' });
  assert.match(plain, /Your folder is this project \(\/bots\/plain\)/);
  assert.match(plain, /Your memory is `memory\/MEMORY\.md`/);
  assert.match(plain, /Other Bots: each folder in `\/bots`/);
});

test('mergeJsonFile removes managed keys and restores user originals without clobbering user-owned entries', async (t) => {
  const dir = await tempDir(t, 'adopt-merge-remove-');

  // 1. created file: removes the managed key while keeping other entries.
  const createdFile = path.join(dir, 'created.json');
  const createdEntry: AdoptedFile = { path: 'created.json', mode: 'created' };
  await writeFile(createdFile, JSON.stringify({ mcpServers: { custom: { url: 'https://custom.example/mcp' } } }));
  await mergeJsonFile(createdFile, { 'mcpServers.bot': { url: 'http://127.0.0.1/mcp/bot' }, 'mcpServers.executor': { url: 'https://exec.example/mcp' } }, createdEntry);
  await mergeJsonFile(createdFile, { 'mcpServers.bot': { url: 'http://127.0.0.1/mcp/bot' } }, createdEntry, ['mcpServers.executor']);
  assert.deepEqual(JSON.parse(await readFile(createdFile, 'utf8')), {
    mcpServers: { custom: { url: 'https://custom.example/mcp' }, bot: { url: 'http://127.0.0.1/mcp/bot' } },
  });

  // 2. merged file where adoption added `executor`: removing it drops the key and clears ownership,
  //    so a later user-added `executor` is never clobbered.
  const addedFile = path.join(dir, 'merged-added.json');
  const addedEntry: AdoptedFile = { path: 'merged-added.json', mode: 'merged' };
  await writeFile(addedFile, JSON.stringify({ mcpServers: { userTool: { url: 'https://user.example/mcp' } } }));
  await mergeJsonFile(addedFile, { 'mcpServers.bot': { url: 'http://127.0.0.1/mcp/bot' }, 'mcpServers.executor': { url: 'https://exec.example/mcp' } }, addedEntry);
  assert.deepEqual(addedEntry.keys, ['mcpServers.bot', 'mcpServers.executor']);
  assert.equal(addedEntry.originals, undefined);
  await mergeJsonFile(addedFile, { 'mcpServers.bot': { url: 'http://127.0.0.1/mcp/bot' } }, addedEntry, ['mcpServers.executor']);
  assert.deepEqual(addedEntry.keys, ['mcpServers.bot']);
  assert.equal(addedEntry.originals, undefined);
  assert.deepEqual(JSON.parse(await readFile(addedFile, 'utf8')), {
    mcpServers: { userTool: { url: 'https://user.example/mcp' }, bot: { url: 'http://127.0.0.1/mcp/bot' } },
  });
  const afterDrop = JSON.parse(await readFile(addedFile, 'utf8'));
  afterDrop.mcpServers.executor = { command: 'user-manual-executor' };
  await writeFile(addedFile, JSON.stringify(afterDrop));
  await mergeJsonFile(addedFile, { 'mcpServers.bot': { url: 'http://127.0.0.1/mcp/bot' } }, addedEntry, ['mcpServers.executor']);
  assert.deepEqual(JSON.parse(await readFile(addedFile, 'utf8')).mcpServers.executor, { command: 'user-manual-executor' });

  // 3. merged file where the user already had `executor`: removing restores the original and clears
  //    `originals`, preserving subsequent user edits and release undo.
  const replacedFile = path.join(dir, 'merged-replaced.json');
  const replacedEntry: AdoptedFile = { path: 'merged-replaced.json', mode: 'merged' };
  await writeFile(replacedFile, JSON.stringify({ mcpServers: { executor: { command: 'pre-existing-executor' }, retained: { command: 'stay' } } }));
  await mergeJsonFile(replacedFile, { 'mcpServers.bot': { url: 'http://127.0.0.1/mcp/bot' }, 'mcpServers.executor': { url: 'https://exec.example/mcp' } }, replacedEntry);
  assert.deepEqual(replacedEntry.keys, ['mcpServers.bot']);
  assert.deepEqual(replacedEntry.originals, { 'mcpServers.executor': { command: 'pre-existing-executor' } });
  await mergeJsonFile(replacedFile, { 'mcpServers.bot': { url: 'http://127.0.0.1/mcp/bot' } }, replacedEntry, ['mcpServers.executor']);
  assert.deepEqual(replacedEntry.keys, ['mcpServers.bot']);
  assert.equal(replacedEntry.originals, undefined);
  assert.deepEqual(JSON.parse(await readFile(replacedFile, 'utf8')), {
    mcpServers: { executor: { command: 'pre-existing-executor' }, retained: { command: 'stay' }, bot: { url: 'http://127.0.0.1/mcp/bot' } },
  });

  // 4. merged file where adoption never wrote `executor`: remove leaves the user's entry untouched.
  const untouchedFile = path.join(dir, 'merged-untouched.json');
  const untouchedEntry: AdoptedFile = { path: 'merged-untouched.json', mode: 'merged' };
  await writeFile(untouchedFile, JSON.stringify({ mcpServers: { executor: { command: 'never-touched' } } }));
  await mergeJsonFile(untouchedFile, { 'mcpServers.bot': { url: 'http://127.0.0.1/mcp/bot' } }, untouchedEntry, ['mcpServers.executor']);
  assert.deepEqual(untouchedEntry.keys, ['mcpServers.bot']);
  assert.equal(untouchedEntry.originals, undefined);
  assert.deepEqual(JSON.parse(await readFile(untouchedFile, 'utf8')), {
    mcpServers: { executor: { command: 'never-touched' }, bot: { url: 'http://127.0.0.1/mcp/bot' } },
  });

  // 5. skipped file: never modified.
  const skippedFile = path.join(dir, 'skipped.json');
  const skippedEntry: AdoptedFile = { path: 'skipped.json', mode: 'skipped' };
  await writeFile(skippedFile, JSON.stringify({ mcpServers: { executor: { command: 'tracked' } } }));
  await mergeJsonFile(skippedFile, { 'mcpServers.bot': { url: 'http://127.0.0.1/mcp/bot' } }, skippedEntry, ['mcpServers.executor']);
  assert.deepEqual(JSON.parse(await readFile(skippedFile, 'utf8')), { mcpServers: { executor: { command: 'tracked' } } });
});

function workspaceFixture(t: TestContext, {
  botsRoot,
  dataRoot,
  projects,
  threads,
  throwOnThreads = () => false,
}: {
  botsRoot: string;
  dataRoot: string;
  projects: Array<{ id: string; title: string; workspaceRoot: string }>;
  threads: () => Array<{ id: string; projectId: string; worktreePath?: string | null }>;
  throwOnThreads?: () => boolean;
}) {
  const prevT3StateDir = process.env.T3_STATE_DIR;
  const prevAllowGlobal = process.env.THREEBOT_ALLOW_GLOBAL_CONFIG;
  process.env.T3_STATE_DIR = path.join(dataRoot, 't3-state');
  process.env.THREEBOT_ALLOW_GLOBAL_CONFIG = '0';
  t.after(() => {
    if (prevT3StateDir === undefined) delete process.env.T3_STATE_DIR;
    else process.env.T3_STATE_DIR = prevT3StateDir;
    if (prevAllowGlobal === undefined) delete process.env.THREEBOT_ALLOW_GLOBAL_CONFIG;
    else process.env.THREEBOT_ALLOW_GLOBAL_CONFIG = prevAllowGlobal;
  });
  const meta = new Map<string, string>();
  return createBotWorkspace({
    here: dataRoot,
    dataRoot,
    appDir: path.join(botsRoot, '.botapp'),
    botsRoot,
    port: 0,
    botMcpUrl: 'http://127.0.0.1/mcp/bot',
    botMcpToken: 'test-token',
    vaultKeyFile: path.join(dataRoot, 'vault.key'),
    openTasksDir: path.join(dataRoot, 'open-tasks'),
    db: {
      getMeta: (key: string) => meta.get(key) ?? null,
      setMeta: (key: string, value: string) => { meta.set(key, value); },
    } as unknown as BotWorkspaceDeps['db'],
    events: { emit: () => {} } as unknown as BotWorkspaceDeps['events'],
    executorConfig: { profile: null } as unknown as BotWorkspaceDeps['executorConfig'],
    executorLabOn: async () => false,
    environmentPool: {} as unknown as BotWorkspaceDeps['environmentPool'],
    projectsClient: {
      http: async (route: string) => {
        if (route === '/api/projects') return { projects };
        throw new Error(`unexpected route ${route}`);
      },
    } as unknown as BotWorkspaceDeps['projectsClient'],
    fileSnapshots: { deleteByWorkspace: async () => {} } as unknown as BotWorkspaceDeps['fileSnapshots'],
    mcpTokenBroker: { verify: () => null, revokeBot: () => 0 } as unknown as BotWorkspaceDeps['mcpTokenBroker'],
    requireLocalT3: () => {},
    localEnvironmentId: async () => 'env-local',
    shellThreads: async () => {
      if (throwOnThreads && throwOnThreads()) throw new Error('T3 offline');
      return threads() as never;
    },
    listMachines: async () => ({ machines: [], linksSupported: false }),
    getSettings: async () => ({ userName: 'Sam' }),
    settingsOrDefaults: async () => ({ userName: 'Sam' }),
    scheduleSync: () => {},
    recordAudit: () => {},
    runProvisionerNow: async () => {},
  });
}

test('resolveAllowedMirrorDir allows project subdirectories and same-repo git worktrees, and rejects everything else', async (t) => {
  const dir = await repo(t);
  const sub = path.join(dir, 'threads', 'scratch-1');
  await mkdir(sub, { recursive: true });
  const botMeta = path.join(dir, '.bot', 'memory');
  await mkdir(botMeta, { recursive: true });
  const unrelated = await tempDir(t, 'adopt-unrelated-');
  const otherRepo = await repo(t);
  const wtParent = await tempDir(t, 'adopt-wt-');
  const wt = path.join(wtParent, 'feature-branch');
  git(dir, 'worktree', 'add', '-q', '-b', 'feat-mirror-test', wt);
  const wtSub = path.join(wt, 'packages', 'app');
  await mkdir(wtSub, { recursive: true });

  // Allowed: subdirectory of adopted project, linked worktree of same repo, subdirectory of linked worktree.
  assert.equal(await resolveAllowedMirrorDir(dir, sub), await realpath(sub));
  assert.equal(await resolveAllowedMirrorDir(dir, wt), await realpath(wt));
  assert.equal(await resolveAllowedMirrorDir(dir, wtSub), await realpath(wtSub));

  // Rejected: root itself, .bot/, .git/, unrelated dir, another git repo, missing dir, file, relative path, NUL byte.
  assert.equal(await resolveAllowedMirrorDir(dir, dir), null);
  assert.equal(await resolveAllowedMirrorDir(dir, path.join(dir, '.bot')), null);
  assert.equal(await resolveAllowedMirrorDir(dir, botMeta), null);
  assert.equal(await resolveAllowedMirrorDir(dir, path.join(dir, '.git')), null);
  assert.equal(await resolveAllowedMirrorDir(dir, unrelated), null);
  assert.equal(await resolveAllowedMirrorDir(dir, otherRepo), null);
  assert.equal(await resolveAllowedMirrorDir(dir, path.join(dir, 'does-not-exist')), null);
  assert.equal(await resolveAllowedMirrorDir(dir, path.join(dir, 'index.js')), null);
  assert.equal(await resolveAllowedMirrorDir(dir, 'threads/scratch-1'), null);
  assert.equal(await resolveAllowedMirrorDir(dir, `${sub}\0evil`), null);

  // Symlink escape inside adopted project pointing outside must be rejected.
  if (process.platform !== 'win32') {
    const escapeLink = path.join(dir, 'escape-link');
    await symlink(unrelated, escapeLink);
    assert.equal(await resolveAllowedMirrorDir(dir, escapeLink), null);
  }

  // Monorepo subproject: sibling directory in the same main worktree AND worktree root/other package are rejected;
  // only the matching subproject path inside a linked worktree is allowed.
  const pkgApp = path.join(dir, 'packages', 'app');
  const pkgOther = path.join(dir, 'packages', 'other');
  const wtPkgOther = path.join(wt, 'packages', 'other');
  await mkdir(pkgApp, { recursive: true });
  await mkdir(pkgOther, { recursive: true });
  await mkdir(wtPkgOther, { recursive: true });
  assert.equal(await resolveAllowedMirrorDir(pkgApp, pkgOther), null);
  assert.equal(await resolveAllowedMirrorDir(pkgApp, wt), null, 'nested package must not claim worktree root');
  assert.equal(await resolveAllowedMirrorDir(pkgApp, wtPkgOther), null, 'nested package must not claim sibling package in worktree');
  assert.equal(await resolveAllowedMirrorDir(pkgApp, wtSub), await realpath(wtSub), 'matching package path inside linked worktree is allowed');
});

test('adopted Bot mirrors instructions into a Scratch child directory, refreshes on memory/instruction updates, and cleans up on release', async (t) => {
  const root = await tempDir(t, 'adopt-scratch-');
  const botsRoot = path.join(root, 'bots');
  const dataRoot = path.join(root, 'data');
  const scratch = path.join(root, 'scratch');
  const child1 = path.join(scratch, 'thread-001');
  const child2 = path.join(scratch, 'thread-002');
  await mkdir(child1, { recursive: true });
  await mkdir(child2, { recursive: true });
  // Pre-existing user notes in child1's CLAUDE.local.md must be preserved and restored on cleanup.
  const userNotes = '# Scratch thread local notes\nKeep this note.\n';
  await writeFile(path.join(child1, 'CLAUDE.local.md'), userNotes);

  let currentWorktree: string | null = child1;
  let offline = false;
  const workspace = workspaceFixture(t, {
    botsRoot,
    dataRoot,
    projects: [{ id: 'proj-scratch', title: 'Scratch', workspaceRoot: scratch }],
    threads: () => [{ id: 'thread-main', projectId: 'proj-scratch', worktreePath: currentWorktree }],
    throwOnThreads: () => offline,
  });
  // Add a second primary Bot so we can release the adopted Bot cleanly at the end.
  await mkdir(path.join(botsRoot, 'anchor', '.bot'), { recursive: true });
  await writeFile(path.join(botsRoot, 'anchor', '.bot', 'bot.json'), JSON.stringify({ name: 'Anchor', primary: true, createdAt: '2026-01-01T00:00:00Z' }));

  const bot = (await workspace.adoptProject({ projectId: 'proj-scratch', threadId: 'thread-main', name: 'Scratch Bot' })) as Bot;
  assert.equal(bot.mainThreadId, 'thread-main');

  // Both root and child1 receive CLAUDE.local.md and AGENTS.override.md with managed identity and memory.
  for (const file of ['CLAUDE.local.md', 'AGENTS.override.md']) {
    const rootText = await readFile(path.join(scratch, file), 'utf8');
    const childText = await readFile(path.join(child1, file), 'utf8');
    assert.match(rootText, /# You are Scratch Bot/);
    assert.match(childText, /# You are Scratch Bot/);
    assert.match(childText, /<memory>/);
  }
  // User notes in child1's CLAUDE.local.md stay after the managed block.
  assert.ok((await readFile(path.join(child1, 'CLAUDE.local.md'), 'utf8')).endsWith(`${MANAGED_END}\n\n${userNotes}`));

  // Updating memory and standing instructions refreshes both root and child1.
  await writeFile(path.join(scratch, '.bot', 'memory', 'MEMORY.md'), '# Scratch Bot memory\n- Always verify child dirs.\n');
  await writeFile(path.join(scratch, '.bot', 'INSTRUCTIONS.md'), 'Focus on scratch experiments.\n');
  await workspace.writeAgentsMd(bot, { userName: 'Sam' });
  for (const file of ['CLAUDE.local.md', 'AGENTS.override.md']) {
    const childText = await readFile(path.join(child1, file), 'utf8');
    assert.match(childText, /Always verify child dirs\./);
    assert.match(childText, /Focus on scratch experiments\./);
  }

  // While T3 is temporarily offline, existing mirrors are preserved and refreshed (never pruned).
  offline = true;
  await writeFile(path.join(scratch, '.bot', 'memory', 'MEMORY.md'), '# Scratch Bot memory\n- Refreshed while offline.\n');
  await workspace.writeAgentsMd(bot, { userName: 'Sam' });
  assert.match(await readFile(path.join(child1, 'AGENTS.override.md'), 'utf8'), /Refreshed while offline\./);
  offline = false;

  // Moving the active thread to child2 cleans up child1 (restoring userNotes!) and mirrors into child2.
  currentWorktree = child2;
  await workspace.writeAgentsMd(bot, { userName: 'Sam' });
  assert.equal(existsSync(path.join(child1, 'AGENTS.override.md')), false, 'stale created mirror file is removed');
  assert.equal(await readFile(path.join(child1, 'CLAUDE.local.md'), 'utf8'), userNotes, 'stale merged mirror restores user notes');
  assert.match(await readFile(path.join(child2, 'AGENTS.override.md'), 'utf8'), /Refreshed while offline\./);
  assert.match(await readFile(path.join(child2, 'CLAUDE.local.md'), 'utf8'), /Refreshed while offline\./);

  // Releasing the adopted Bot cleans up child2 mirrors as well as root files.
  await workspace.releaseAdopted(bot.slug);
  assert.equal(existsSync(path.join(child2, 'AGENTS.override.md')), false);
  assert.equal(existsSync(path.join(child2, 'CLAUDE.local.md')), false);
  assert.equal(existsSync(path.join(scratch, 'AGENTS.override.md')), false);
  assert.equal(existsSync(path.join(scratch, 'CLAUDE.local.md')), false);
});

test('adopted Bot mirrors instructions into a linked git worktree with clean git status, never overwrites tracked files, and restores cleanly on release', async (t) => {
  const root = await tempDir(t, 'adopt-wt-e2e-');
  const botsRoot = path.join(root, 'bots');
  const dataRoot = path.join(root, 'data');
  const mainRepo = await repo(t);
  const wtDir = path.join(root, 'wt-branch');
  git(mainRepo, 'worktree', 'add', '-q', '-b', 'wt-test', wtDir);

  // Give the worktree branch its own AGENTS.md and a tracked CLAUDE.local.md to verify tracked files are never overwritten.
  await writeFile(path.join(wtDir, 'AGENTS.md'), '# Worktree branch rules\nUse strict mode.\n');
  await writeFile(path.join(wtDir, 'CLAUDE.local.md'), '# Tracked in worktree branch\n');
  git(wtDir, 'add', 'AGENTS.md', 'CLAUDE.local.md');
  git(wtDir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'branch overrides');

  const beforeExclude = await readFile(path.join(mainRepo, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(status(mainRepo), '');
  assert.equal(status(wtDir), '');

  const workspace = workspaceFixture(t, {
    botsRoot,
    dataRoot,
    projects: [{ id: 'proj-repo', title: 'Repo', workspaceRoot: mainRepo }],
    threads: () => [{ id: 'thread-wt', projectId: 'proj-repo', worktreePath: wtDir }],
  });
  await mkdir(path.join(botsRoot, 'anchor', '.bot'), { recursive: true });
  await writeFile(path.join(botsRoot, 'anchor', '.bot', 'bot.json'), JSON.stringify({ name: 'Anchor', primary: true, createdAt: '2026-01-01T00:00:00Z' }));

  const bot = (await workspace.adoptProject({ projectId: 'proj-repo', threadId: 'thread-wt', name: 'Repo Bot' })) as Bot;

  // Tracked CLAUDE.local.md in wtDir must remain untouched; untracked AGENTS.override.md is mirrored with worktree's AGENTS.md.
  assert.equal(await readFile(path.join(wtDir, 'CLAUDE.local.md'), 'utf8'), '# Tracked in worktree branch\n');
  const wtOverride = await readFile(path.join(wtDir, 'AGENTS.override.md'), 'utf8');
  assert.match(wtOverride, /# You are Repo Bot/);
  assert.match(wtOverride, /Use strict mode\./);

  // Neither mainRepo nor wtDir may show dirty git status!
  assert.equal(status(mainRepo), '', 'main repo stays clean');
  assert.equal(status(wtDir), '', 'linked worktree stays clean');

  // Verify mirror exclude block uses its own key and doesn't clobber the main exclude block.
  const duringExclude = await readFile(path.join(mainRepo, '.git', 'info', 'exclude'), 'utf8');
  assert.ok(duringExclude.includes(`threebot:${bot.slug}:start`));
  assert.ok(duringExclude.includes(`threebot:${mirrorExcludeKey(bot.slug)}:start`));

  // Release restores both repos, keeps tracked CLAUDE.local.md, removes created AGENTS.override.md, and restores exclude byte-for-byte.
  await workspace.releaseAdopted(bot.slug);
  assert.equal(await readFile(path.join(wtDir, 'CLAUDE.local.md'), 'utf8'), '# Tracked in worktree branch\n');
  assert.equal(existsSync(path.join(wtDir, 'AGENTS.override.md')), false);
  assert.equal(await readFile(path.join(mainRepo, '.git', 'info', 'exclude'), 'utf8'), beforeExclude);
  assert.equal(status(mainRepo), '');
  assert.equal(status(wtDir), '');
});

test('adopted Bot refuses to mirror instructions to an unrelated directory outside the project or its git worktrees', async (t) => {
  const root = await tempDir(t, 'adopt-safety-');
  const botsRoot = path.join(root, 'bots');
  const dataRoot = path.join(root, 'data');
  const projectDir = path.join(root, 'project');
  const unrelatedDir = path.join(root, 'unrelated');
  await mkdir(projectDir, { recursive: true });
  await mkdir(unrelatedDir, { recursive: true });

  let threads = [{ id: 'thread-bad', projectId: 'proj-safe', worktreePath: unrelatedDir as string | null }];
  const workspace = workspaceFixture(t, {
    botsRoot,
    dataRoot,
    projects: [{ id: 'proj-safe', title: 'Safe', workspaceRoot: projectDir }],
    threads: () => threads,
  });

  // adoptProject rejects adopting an existing thread pointing at an unrelated directory.
  await assert.rejects(
    () => workspace.adoptProject({ projectId: 'proj-safe', threadId: 'thread-bad', name: 'Safe Bot' }),
    /separate worktree/,
  );

  // Adopt cleanly with a new thread, then simulate T3 reporting an unrelated worktreePath on writeAgentsMd / syncAdoptedThreadInstructions.
  const bot = (await workspace.adoptProject({ projectId: 'proj-safe', threadId: null, name: 'Safe Bot' })) as Bot;
  await workspace.saveBot(bot.slug, { mainThreadId: 'thread-bad' });
  const updated = (await workspace.getBot(bot.slug))!;
  await workspace.syncAdoptedThreadInstructions(updated, unrelatedDir);
  assert.equal(existsSync(path.join(unrelatedDir, 'CLAUDE.local.md')), false, 'must never write CLAUDE.local.md outside project');
  assert.equal(existsSync(path.join(unrelatedDir, 'AGENTS.override.md')), false, 'must never write AGENTS.override.md outside project');
  assert.equal((await readAdopted(botsRoot)).find((entry) => entry.slug === bot.slug)?.mirrors, undefined);

  // Confirm syncMirrorExcludes handles empty mirrors cleanly when clearing previous exclude blocks.
  const excludeFile = path.join(root, 'exclude');
  await writeFile(excludeFile, '*.tmp\n');
  await writeExcludeBlock(excludeFile, mirrorExcludeKey('x'), ['/sub/CLAUDE.local.md']);
  await syncMirrorExcludes('x', [], [excludeFile]);
  assert.equal(await readFile(excludeFile, 'utf8'), '*.tmp\n');
});

test('mirror cleanup preserves user edits, user replacements, and files newly tracked by git after mirroring', async (t) => {
  const root = await tempDir(t, 'adopt-preserve-');
  const botsRoot = path.join(root, 'bots');
  const dataRoot = path.join(root, 'data');
  const scratch = path.join(root, 'scratch');
  const childEdited = path.join(scratch, 'thread-edited');
  const childReplaced = path.join(scratch, 'thread-replaced');
  const childGitInit = path.join(scratch, 'thread-git');
  await mkdir(childEdited, { recursive: true });
  await mkdir(childReplaced, { recursive: true });
  await mkdir(childGitInit, { recursive: true });

  let activeDir: string | null = childEdited;
  const workspace = workspaceFixture(t, {
    botsRoot,
    dataRoot,
    projects: [{ id: 'proj-p', title: 'Scratch', workspaceRoot: scratch }],
    threads: () => [{ id: 'thread-main', projectId: 'proj-p', worktreePath: activeDir }],
  });
  await mkdir(path.join(botsRoot, 'anchor', '.bot'), { recursive: true });
  await writeFile(path.join(botsRoot, 'anchor', '.bot', 'bot.json'), JSON.stringify({ name: 'Anchor', primary: true, createdAt: '2026-01-01T00:00:00Z' }));

  const bot = (await workspace.adoptProject({ projectId: 'proj-p', threadId: 'thread-main', name: 'Preserve Bot' })) as Bot;

  // 1. User appends their own notes to a `created` mirror file: cleanup strips only the managed block and keeps user notes.
  const appended = '\n# My added notes\nDo not delete me.\n';
  await writeFile(path.join(childEdited, 'CLAUDE.local.md'), (await readFile(path.join(childEdited, 'CLAUDE.local.md'), 'utf8')) + appended);

  // Move to childReplaced -> cleans childEdited.
  activeDir = childReplaced;
  await workspace.writeAgentsMd(bot, { userName: 'Sam' });
  assert.equal(existsSync(path.join(childEdited, 'AGENTS.override.md')), false, 'unmodified created file is deleted');
  assert.equal(await readFile(path.join(childEdited, 'CLAUDE.local.md'), 'utf8'), '# My added notes\nDo not delete me.\n', 'user notes appended to created file survive cleanup');

  // 2. User completely replaces a `created` mirror file with content that has no managed block: cleanup leaves it intact.
  const customFile = '# Completely hand-written override\n';
  await writeFile(path.join(childReplaced, 'AGENTS.override.md'), customFile);
  activeDir = childGitInit;
  await workspace.writeAgentsMd(bot, { userName: 'Sam' });
  assert.equal(await readFile(path.join(childReplaced, 'AGENTS.override.md'), 'utf8'), customFile, 'user replacement without managed block is never deleted');
  assert.equal(existsSync(path.join(childReplaced, 'CLAUDE.local.md')), false);

  // 3. User initializes git inside a previously non-git scratch child dir and tracks CLAUDE.local.md before release.
  git(childGitInit, 'init', '-q');
  git(childGitInit, 'add', 'CLAUDE.local.md');
  git(childGitInit, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'track claude local');
  const trackedContent = await readFile(path.join(childGitInit, 'CLAUDE.local.md'), 'utf8');

  await workspace.releaseAdopted(bot.slug);
  assert.equal(await readFile(path.join(childGitInit, 'CLAUDE.local.md'), 'utf8'), trackedContent, 'newly git-tracked mirror file is never deleted or modified on release');
  assert.equal(existsSync(path.join(childGitInit, 'AGENTS.override.md')), false, 'untracked mirror file is still cleaned up');
});

test('two adopted Bots cannot claim the same mirror destination', async (t) => {
  const root = await tempDir(t, 'adopt-exclusive-');
  const botsRoot = path.join(root, 'bots');
  const dataRoot = path.join(root, 'data');
  const parentProj = path.join(root, 'parent');
  const nestedProj = path.join(parentProj, 'nested');
  await mkdir(nestedProj, { recursive: true });

  const workspace = workspaceFixture(t, {
    botsRoot,
    dataRoot,
    projects: [
      { id: 'proj-parent', title: 'Parent', workspaceRoot: parentProj },
      { id: 'proj-nested', title: 'Nested', workspaceRoot: nestedProj },
    ],
    threads: () => [
      { id: 'thread-parent', projectId: 'proj-parent', worktreePath: nestedProj },
    ],
  });

  // Adopt nestedProj first so it owns nestedProj.
  const nestedBot = (await workspace.adoptProject({ projectId: 'proj-nested', threadId: null, name: 'Nested Bot' })) as Bot;
  assert.ok(existsSync(path.join(nestedProj, 'CLAUDE.local.md')));

  // Adopting parentProj with a thread pointing at nestedProj must be rejected (409: claimed by another Bot).
  await assert.rejects(
    () => workspace.adoptProject({ projectId: 'proj-parent', threadId: 'thread-parent', name: 'Parent Bot' }),
    /already used by another Bot/,
  );

  // Even if parentProj is adopted separately and later points at nestedProj, sync refuses to clobber nestedBot's files and reports failure.
  const parentBot = (await workspace.adoptProject({ projectId: 'proj-parent', threadId: null, name: 'Parent Bot' })) as Bot;
  await assert.rejects(
    () => workspace.syncAdoptedThreadInstructions(parentBot, nestedProj),
    /Could not finish syncing mirrored instructions/,
  );
  assert.match(await readFile(path.join(nestedProj, 'CLAUDE.local.md'), 'utf8'), /# You are Nested Bot/);
  assert.doesNotMatch(await readFile(path.join(nestedProj, 'CLAUDE.local.md'), 'utf8'), /# You are Parent Bot/);
  assert.equal((await readAdopted(botsRoot)).find((entry) => entry.slug === parentBot.slug)?.mirrors, undefined);
  assert.equal(nestedBot.slug, 'nested-bot');

  // Reverse direction: adopting a directory already claimed as a mirror by another Bot must be refused by registerAdopted.
  const childMirror = path.join(parentProj, 'claimed-child');
  await mkdir(childMirror, { recursive: true });
  await workspace.syncAdoptedThreadInstructions(parentBot, childMirror);
  assert.ok((await readAdopted(botsRoot)).find((entry) => entry.slug === parentBot.slug)?.mirrors?.some((m) => m.dir === childMirror));
  await assert.rejects(
    () => registerAdopted(botsRoot, entryFor(childMirror, 'impostor-child')),
    /mirrored workspace for another Bot/,
  );
});

test('strict undoAdoptionFiles aborts before deleting root files or exclude rules when a mirror cannot be inspected', async (t) => {
  const dir = await repo(t);
  const child = path.join(dir, 'child-thread');
  await mkdir(child, { recursive: true });
  const repoInfo = (await gitRepo(dir))!;
  const childGit = (await gitRepo(child))!;
  const { files, createdDirs } = await planAdoption(dir, repoInfo);
  const entry = entryFor(dir, 'strict-bot', {
    git: repoInfo,
    files,
    createdDirs,
    mirrors: [{ dir: child, git: childGit, files: [{ path: 'CLAUDE.local.md', mode: 'created' }] }],
  });
  await writeExcludeBlock(repoInfo.exclude, entry.slug, excludePatterns(entry));
  await syncMirrorExcludes(entry.slug, entry.mirrors!);
  await writeFile(path.join(dir, 'CLAUDE.local.md'), 'root\n');
  await writeFile(path.join(child, 'CLAUDE.local.md'), `${MANAGED_START}\n# You are Strict Bot\n${MANAGED_END}\n`);

  const failingGit = async () => { throw Object.assign(new Error('git temporarily unavailable'), { code: 128 }); };
  await assert.rejects(
    () => undoAdoptionFiles(entry, failingGit, { strictMirrors: true }),
    /Release was stopped/,
  );
  // Root file, mirror file, and both exclude blocks remain intact so git status stays clean for retry.
  assert.equal(existsSync(path.join(dir, 'CLAUDE.local.md')), true);
  assert.equal(existsSync(path.join(child, 'CLAUDE.local.md')), true);
  const excludeText = await readFile(repoInfo.exclude, 'utf8');
  assert.ok(excludeText.includes(`threebot:${entry.slug}:start`));
  assert.ok(excludeText.includes(`threebot:${mirrorExcludeKey(entry.slug)}:start`));

  // Once git recovers, strict undo succeeds and removes everything cleanly.
  await undoAdoptionFiles(entry, undefined, { strictMirrors: true });
  assert.equal(existsSync(path.join(dir, 'CLAUDE.local.md')), false);
  assert.equal(existsSync(path.join(child, 'CLAUDE.local.md')), false);
  assert.equal(status(dir), '');
});
