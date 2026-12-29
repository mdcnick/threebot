import assert from 'node:assert/strict';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import type { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startFakeT3 } from '../scripts/fixture-t3.mts';
import type { Bot } from './main-bot.mts';
import { tokenForBot } from './bot-token.mts';
import { ownerBudgetBytes } from './bot-template.mts';

async function seedBots(root: string, withProjects = false) {
  const botsRoot = path.join(root, 'bots');
  for (const slug of ['alpha', 'beta']) {
    const dir = path.join(botsRoot, slug, '.bot');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'bot.json'), JSON.stringify({
      name: slug, mainThreadId: `thread-${slug}`, primary: true, createdAt: '2026-01-01T00:00:00Z',
      ...(withProjects ? { projectId: `project-${slug}` } : {}),
    }));
  }
  return botsRoot;
}

async function gateway(root: string, t3Url = 'http://127.0.0.1:1', allowGlobalConfig = false) {
  // PORT=0: each start binds a free port itself and prints it, so no other test can take it between a
  // choice here and the bind. A restart can land on another port, so read `url` after each start.
  let url = '';
  let processHandle: ChildProcessByStdio<null, Readable, Readable> | undefined;
  let stderr = '';

  return {
    get url() { return url; },
    logs: () => stderr,
    async start() {
      stderr = '';
      const child = processHandle = spawn(process.execPath, [fileURLToPath(new URL('./gateway.mts', import.meta.url))], {
        env: {
          PATH: process.env.PATH, HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'),
          CLAUDE_CONFIG_DIR: path.join(root, 'claude'), THREEBOT_ALLOW_GLOBAL_CONFIG: allowGlobalConfig ? '1' : undefined,
          HOST: '127.0.0.1', PORT: '0', BOTS_ROOT: path.join(root, 'bots'), T3_URL: t3Url,
          T3_TOKEN: 'fixture-only', BOT_MCP_TOKEN: 'fixture-only', BOT_PASSWORD: '', THREEBOT_TELEMETRY: '0',
          VAULT_FILE: path.join(root, 'vault.enc'), VAULT_KEY_FILE: path.join(root, 'vault-key'),
        }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      await new Promise<void>((resolve, reject) => {
        // A cold Node process loading the gateway competes with the other server test workers.
        const timeout = setTimeout(() => reject(new Error(`fixture gateway did not start: ${stderr}`)), 20_000);
        child.once('error', (error) => { clearTimeout(timeout); reject(error); });
        child.once('exit', (code) => { clearTimeout(timeout); reject(new Error(`fixture gateway exited ${code}: ${stderr}`)); });
        child.stdout.on('data', (chunk) => {
          output += String(chunk);
          const listening = /bot gateway on (http:\/\/[^ ]+) /.exec(output);
          if (listening) { url = listening[1]; clearTimeout(timeout); resolve(); }
        });
      });
    },
    async stop() {
      const child = processHandle;
      if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    },
    async request(route: string, method = 'GET', body?: unknown) {
      // Generous: on a loaded Windows CI runner a settings save queued behind others, each rewriting
      // every Bot's AGENTS.md, takes seconds. The test timeout still catches a hang.
      const started = Date.now();
      try {
        const response = await fetch(url + route, { method, signal: AbortSignal.timeout(30_000), headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
      } catch (error) {
        throw new Error(`${method} ${route} failed after ${Date.now() - started} ms: ${(error as Error).message}`, { cause: error });
      }
    },
  };
}

// This gateway only sees temporary fixture directories and an unreachable local T3 port.
// It never reads real credentials, connects to a real T3, or changes a user's Bots.
test('gateway budgets AGENTS.md on save and warns without logging owner rules', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'instruction-budget-api-'));
  const botsRoot = await seedBots(root);
  const memoryDir = path.join(botsRoot, 'alpha', 'memory');
  const memory = `# Memory\n${Array.from({ length: 60 }, (_, index) => `- Fact ${index}: ${'🦫'.repeat(50)}`).join('\n')}\n`;
  await mkdir(memoryDir, { recursive: true });
  await writeFile(path.join(memoryDir, 'MEMORY.md'), memory);
  const app = await gateway(root);
  t.after(async () => { await app.stop(); await rm(root, { recursive: true, force: true }); });
  await app.start();
  const route = '/api/instructions?slug=alpha';
  const agents = path.join(botsRoot, 'alpha', 'AGENTS.md');
  const before = (await app.request(route)).body;
  assert.match(await readFile(agents, 'utf8'), /Fact 59/u);
  const rules = `${'a'.repeat(9_000)}\nNever publish without asking.`;
  assert.ok(before.totalBytes + Buffer.byteLength(rules) > 32_768);
  const fitted = await app.request('/api/instructions', 'PUT', { slug: 'alpha', text: rules, expectedRevision: before.revision });
  assert.equal(fitted.status, 200);
  const content = await readFile(agents, 'utf8');
  assert.ok(Buffer.byteLength(content) <= 32_768);
  assert.match(content, /Snapshot shortened/u);
  // The owner's rules come first, so a harness that cuts a long file keeps them; the memory snapshot comes last.
  assert.ok(content.startsWith(`${rules}\n\n<!-- bot:managed:start -->\n`));
  assert.ok(content.indexOf('</memory>') > content.indexOf('## Independence and judgment'));
  assert.equal(await readFile(path.join(memoryDir, 'MEMORY.md'), 'utf8'), memory);
  assert.equal((await app.request(route)).body.projectDocWarning, undefined);

  // Under the character limit, but 33,000 bytes: it would push the safety rules past a 24 KB cut (#433).
  const oversized = `${'無'.repeat(11_000)}\nprivate-rule-marker`;
  const refused = await app.request('/api/instructions', 'PUT', { slug: 'alpha', text: oversized, expectedRevision: fitted.body.revision });
  assert.equal(refused.status, 400);
  assert.match(refused.body.message, /safety rules past the first 24 KB of AGENTS\.md/u);
  assert.ok((await readFile(agents, 'utf8')).startsWith(`${rules}\n\n`));
  // Long enough that the owner's text and the managed block alone pass Codex's 32 KB (the memory snapshot is
  // trimmed first), yet short enough to keep the safety rules within the first 24 KB. Both bounds come from the
  // block the gateway rendered, so trimming or growing the template doesn't break this.
  const managed = content.slice(content.indexOf('<!-- bot:managed:start -->'));
  const managedWithoutMemory = managed.replace(/^<memory>\n[\s\S]*?^<\/memory>\n?/mu, '');
  const marker = '\nprivate-rule-marker';
  const unit = Buffer.byteLength('無');
  const fewest = Math.floor((32_768 - Buffer.byteLength(`\n\n${managedWithoutMemory}`) - Buffer.byteLength(marker)) / unit) + 1;
  const most = Math.floor((ownerBudgetBytes(managed) - Buffer.byteLength(marker)) / unit);
  assert.ok(fewest <= most, `no owner text both passes 32 KB and keeps the rules in 24 KB (${fewest} > ${most} characters)`);
  const long = `${'無'.repeat(Math.floor((fewest + most) / 2))}${marker}`;
  const saved = await app.request('/api/instructions', 'PUT', { slug: 'alpha', text: long, expectedRevision: fitted.body.revision });
  assert.equal(saved.status, 200);
  const warned = (await app.request(route)).body;
  assert.equal(warned.text, long);
  assert.equal(warned.totalFile, 'AGENTS.md');
  assert.equal(warned.warnAt, 22_000);
  // A 24 KB cut keeps the instructions and the rules; the tabs say what it does drop.
  assert.ok(warned.clipped.length && !warned.clipped.includes('rules') && !warned.clipped.includes('instructions'));
  // The Memory tab gets the same size, since memory is copied into this file.
  assert.deepEqual((await app.request('/api/memory?slug=alpha')).body.instructionsSize, { file: 'AGENTS.md', bytes: warned.totalBytes, warnAt: 22_000, cutAt: 24_576, clipped: warned.clipped });
  assert.deepEqual(warned.projectDocWarning, { file: 'AGENTS.md', bytes: warned.totalBytes, limitBytes: 32_768 });
  assert.match(app.logs(), /\[instructions\] alpha\/AGENTS\.md: \d+ bytes; Codex may truncate/u);
  assert.doesNotMatch(app.logs(), /private-rule-marker/u);
});

test('at start, the gateway moves an existing Bot\'s standing instructions above the managed block, word for word', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'instructions-migrate-'));
  const botsRoot = await seedBots(root);
  const agents = path.join(botsRoot, 'alpha', 'AGENTS.md');
  // An AGENTS.md as gateways before #430 wrote it: an old managed block, then the owner's text.
  // Whitespace and markers that must survive as typed (#433): a Markdown line break (two trailing spaces),
  // a marker quoted mid-line, and a fenced example of a whole block.
  const own = '## Approval gates\n- Never pay an invoice over $500 without asking.  \n- Quote: <!-- bot:managed:end --> stays.\n\n```sh\n  keep   this spacing\n```\n```md\n<!-- bot:managed:start -->\n# You are Example\n<!-- bot:managed:end -->\n```\nÜnïcödé 🦫  ';
  await writeFile(agents, `<!-- bot:managed:start -->\n# You are alpha\n\nOld managed text.\n<!-- bot:managed:end -->\n\n${own}\n`);
  const app = await gateway(root);
  t.after(async () => { await app.stop(); await rm(root, { recursive: true, force: true }); });
  await app.start();
  let content = '';
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 100))) {
    // The rewrite moves the old file aside before the new one takes its place, so for a moment there is none.
    content = await readFile(agents, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || (process.platform === 'win32' && ['EPERM', 'EBUSY'].includes(error.code ?? ''))) return '';
      throw error;
    });
    if (content.startsWith(own)) break;
  }
  assert.ok(content.startsWith(`${own}\n\n<!-- bot:managed:start -->\n# You are alpha`), content.slice(0, 300));
  assert.ok(content.endsWith('<!-- bot:managed:end -->\n'));
  assert.equal(content.split('Never pay an invoice').length, 2, 'moved, not copied');
  assert.doesNotMatch(content, /Old managed text/u);
  const loaded = (await app.request('/api/instructions?slug=alpha')).body;
  assert.equal(loaded.text, own);
  assert.doesNotMatch(content, /managed marker removed/u);
  // Only trailing spaces change: that is a change, with a new revision.
  await writeFile(agents, content.replace('asking.  \n', 'asking.\n'));
  const edited = (await app.request('/api/instructions?slug=alpha')).body;
  assert.equal(edited.text, own.replace('asking.  \n', 'asking.\n'));
  assert.notEqual(edited.revision, loaded.revision);
});

test('gateway main-Bot endpoints persist replacement and reject unsafe hides/deletes', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'main-bot-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const botsRoot = await seedBots(root);
  await mkdir(path.join(botsRoot, 'alpha', 'memory'), { recursive: true });
  await writeFile(path.join(botsRoot, 'alpha', 'memory', 'MEMORY.md'), '# Alpha memory\n\n- [preference] Prefers short answers.\n');
  const app = await gateway(root);
  const { start, stop, request } = app;
  try {
    const mcp = async (token: string, body: unknown) => {
      const response = await fetch(app.url + '/mcp/bot', {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body),
      });
      return (await response.json()) as any;
    };
    const main = (bots: Bot[]) => bots.filter((bot) => bot.primary).map((bot) => bot.slug);
    await start();
    assert.deepEqual(main((await request('/api/bots')).body.bots), ['alpha']);
    const replacement = await request('/api/main-bot', 'PUT', { slug: 'beta' });
    assert.equal(replacement.status, 200);
    assert.deepEqual(main(replacement.body.bots), ['beta']);
    assert.equal((await request('/api/bots/alpha')).body.primary, false);
    assert.equal((await request('/api/bots/beta')).body.primary, true);
    assert.equal((await request('/api/bots/beta', 'PUT', { hidden: true })).status, 409);
    assert.equal((await request('/api/bots/beta', 'DELETE')).status, 409);
    assert.equal((await request('/api/main-bot', 'PUT', { slug: 'missing' })).status, 404);
    assert.equal((await request('/api/main-bot', 'PUT', null)).status, 400);

    assert.equal((await request('/api/bots/alpha', 'PUT', { creator: true })).body.creator, true);
    assert.equal((await request('/api/bots/beta', 'PUT', { creator: true })).status, 409);
    assert.equal((await request('/api/bots/alpha', 'GET')).body.creator, true);
    assert.equal((await request('/api/bots/alpha', 'PUT', { creator: false })).body.creator, false);

    // Instructions: the owner's part is editable; the managed block is left alone. This file is laid
    // out the old way, with the owner's text after the block: the save puts the new text above it.
    const agents = path.join(botsRoot, 'alpha', 'AGENTS.md');
    await writeFile(agents, '<!-- bot:managed:start -->\n# You are Alpha\n\nManaged text.\n<!-- bot:managed:end -->\n\n## Mine\n- Review code.\n');
    const instructionsResponse = await request('/api/instructions?slug=alpha');
    assert.equal(instructionsResponse.status, 200);
    assert.match(instructionsResponse.body.text, /Review code/u);
    const savedInstructions = await request('/api/instructions', 'PUT', { slug: 'alpha', text: '## Mine\n- Be direct.\n', expectedRevision: instructionsResponse.body.revision });
    assert.equal(savedInstructions.status, 200);
    const rewritten = await readFile(agents, 'utf8');
    assert.match(rewritten, /<!-- bot:managed:start -->[\s\S]*Managed text\.[\s\S]*<!-- bot:managed:end -->/u);
    assert.match(rewritten, /^## Mine\n- Be direct\.\n\n<!-- bot:managed:start -->/u);
    assert.ok(rewritten.endsWith('<!-- bot:managed:end -->\n'));
    assert.doesNotMatch(rewritten, /Review code/u);
    assert.equal((await request('/api/instructions', 'PUT', { slug: 'alpha', text: 'stale', expectedRevision: instructionsResponse.body.revision })).status, 409);

    // A new Bot can be born with its owner's instructions.
    const created = await request('/api/bots', 'POST', { name: 'Gamma', instructions: '## What this Bot does\n- Keep the docs true.\n' });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const gammaAgents = await readFile(path.join(botsRoot, 'gamma', 'AGENTS.md'), 'utf8');
    assert.match(gammaAgents, /## What this Bot does\n- Keep the docs true\.\n/u);
    assert.match(gammaAgents, /<!-- bot:managed:start -->/u);
    // Leave the rest of this fixture as it was: two Bots, one main.
    assert.equal((await request('/api/bots/gamma', 'DELETE')).status, 200);
    // The same 12k cap as the tab applies before the folder exists.
    const tooLong = await request('/api/bots', 'POST', { name: 'Delta', instructions: 'x'.repeat(12_001) });
    assert.equal(tooLong.status, 400);
    assert.equal((await request('/api/bots')).body.bots.some((bot: Bot) => bot.slug === 'delta'), false);
    // Instructions under 12k chars but past the 24 KB safety-rules budget fail during seed and roll back cleanly (#433).
    const overBudget = await request('/api/bots', 'POST', {
      name: 'Epsilon',
      primary: true,
      executorApproval: 'ask',
      instructions: '無'.repeat(9_000),
    });
    assert.equal(overBudget.status, 400);
    assert.match(overBudget.body.error ?? overBudget.body.message ?? '', /safety rules past the first 24 KB/u);
    assert.equal(existsSync(path.join(botsRoot, 'epsilon')), false, 'no half-created Bot folder left on disk');
    assert.equal((await request('/api/bots')).body.bots.some((bot: Bot) => bot.slug === 'epsilon'), false, 'no Bot left in registry');
    assert.deepEqual(main((await request('/api/bots')).body.bots), ['beta'], 'existing main Bot is preserved after rollback');
    // The slug is completely free to reuse cleanly afterward.
    const recreated = await request('/api/bots', 'POST', { name: 'Epsilon', instructions: 'Keep it brief.' });
    assert.equal(recreated.status, 200, JSON.stringify(recreated.body));
    assert.equal(recreated.body.slug, 'epsilon');
    assert.equal((await request('/api/bots/epsilon', 'DELETE')).status, 200);
    assert.equal((await request('/api/bots/missing', 'PUT', { primary: true })).status, 404);
    // A colour is a palette name or a hex colour, stored as "#rrggbb"; anything else is refused.
    assert.equal((await request('/api/bots/alpha', 'PUT', { color: '#3FA7D6' })).body.color, '#3fa7d6');
    assert.equal((await request('/api/bots/alpha', 'PUT', { color: '#3fa' })).body.color, '#33ffaa');
    assert.equal((await request('/api/bots/alpha', 'PUT', { color: 'violet' })).body.color, 'violet');
    for (const color of ['3fa7d6', '#3fa7d', 'rgb(1, 2, 3)', 'url(#x)', '__proto__', 12, null]) {
      const refused = await request('/api/bots/alpha', 'PUT', { color });
      assert.equal(refused.status, 400, `${JSON.stringify(color)} should be refused`);
      assert.match(refused.body.error, /Invalid colour/);
    }
    assert.equal((await request('/api/bots/alpha')).body.color, 'violet');
    assert.deepEqual(main((await request('/api/bots')).body.bots), ['beta']);
    const instructions = await readFile(path.join(botsRoot, 'alpha/AGENTS.md'), 'utf8');
    assert.doesNotMatch(instructions, /You are the primary Bot/);
    assert.match(instructions, /<memory>/);
    assert.match(instructions, /Prefers short answers/);
    const alphaMcp = JSON.parse(await readFile(path.join(botsRoot, 'alpha/.mcp.json'), 'utf8'));
    const alphaToken = String(alphaMcp.mcpServers.bot.headers.Authorization).replace(/^Bearer\s+/u, '');
    assert.match(alphaToken, /^[a-f0-9]{64}$/u);
    assert.notEqual(alphaToken, 'fixture-only');
    const alphaPi = JSON.parse(await readFile(path.join(botsRoot, 'alpha/.pi/mcp.json'), 'utf8'));
    assert.equal(alphaPi.mcpServers.bot.url, app.url + '/mcp/bot');
    assert.equal(alphaPi.mcpServers.bot.type, 'streamable-http');
    assert.equal(alphaPi.mcpServers.bot.headers.Authorization, `Bearer ${alphaToken}`);
    const listed = await mcp(alphaToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const toolNames = listed.result.tools.map((tool: { name: string }) => tool.name);
    assert.ok(toolNames.includes('vault_list'));
    // Memory is searched, not edited: the one memory tool is read-only.
    assert.ok(toolNames.includes('memory_search'));
    assert.ok(!toolNames.some((name: string) => name.startsWith('memory_') && name !== 'memory_search'));
    const memoryFiles = await request('/api/memory?slug=alpha');
    assert.equal(memoryFiles.status, 200);
    assert.equal(memoryFiles.body.bot.text, '# Alpha memory\n\n- [preference] Prefers short answers.\n');
    assert.equal(memoryFiles.body.bot.path, 'memory/MEMORY.md');
    // The tab's meter reads the snapshot's own numbers off the same response.
    assert.deepEqual([memoryFiles.body.bot.snapshot.maxLines, memoryFiles.body.bot.snapshot.maxChars, memoryFiles.body.bot.snapshot.truncated], [200, 8_000, false]);
    assert.deepEqual([memoryFiles.body.shared.snapshot.maxLines, memoryFiles.body.shared.snapshot.maxChars], [60, 2_500]);
    assert.match(memoryFiles.body.tidyPrompt, /snapshot budget/u);
    const notesDir = path.join(botsRoot, 'alpha/memory/notes');
    await mkdir(notesDir, { recursive: true });
    await writeFile(path.join(notesDir, 'work.md'), '# Work\n');
    assert.deepEqual((await request('/api/bots/alpha/memory/notes')).body.notes, ['work.md']);
    assert.equal((await request('/api/bots/alpha/memory/notes/work.md')).body.text, '# Work\n');
    assert.equal((await request('/api/bots/alpha/memory/notes/%2e%2e%2fMEMORY.md')).status, 404);
    assert.equal((await request('/api/bots/missing/memory/notes')).status, 404);
    const saved = await request('/api/memory', 'PUT', { slug: 'alpha', scope: 'bot', text: '# Alpha memory\n\n- Prefers long answers.\n', expectedRevision: memoryFiles.body.bot.revision });
    assert.deepEqual([saved.status, saved.body.ok], [200, true]);
    assert.equal(await readFile(path.join(botsRoot, 'alpha/memory/MEMORY.md'), 'utf8'), '# Alpha memory\n\n- Prefers long answers.\n');
    const stale = await request('/api/memory', 'PUT', { slug: 'alpha', scope: 'bot', text: 'stale', expectedRevision: memoryFiles.body.bot.revision });
    assert.deepEqual([stale.status, stale.body.code, stale.body.text], [409, 'conflict', '# Alpha memory\n\n- Prefers long answers.\n']);
    assert.equal((await request('/api/memory', 'PUT', { slug: 'nobody', scope: 'bot', text: '', expectedRevision: '' })).status, 404);
    assert.match(await readFile(path.join(botsRoot, 'beta/AGENTS.md'), 'utf8'), /You are the primary Bot/);
    const pushKey = await request('/api/push/key');
    assert.equal(pushKey.status, 200);
    assert.equal(typeof pushKey.body.publicKey, 'string');
    const pushSub = await request('/api/push/subscribe', 'POST', { subscription: { endpoint: 'https://push.example/sub', keys: { p256dh: 'p256dh-value-1234567890', auth: 'auth-value-1234' } } });
    assert.equal(pushSub.status, 200);
    assert.equal(pushSub.body.ok, true);
    const watching = await request('/api/push/presence', 'POST', { endpoint: 'https://push.example/sub', bot: 'alpha' });
    assert.deepEqual([watching.status, watching.body], [200, { ok: true, watching: true }]);
    const away = await request('/api/push/presence', 'POST', { endpoint: 'https://push.example/sub', bot: null });
    assert.deepEqual([away.status, away.body], [200, { ok: true, watching: false }]);
    const roomWatch = await request('/api/push/presence', 'POST', { endpoint: 'https://push.example/sub', bot: null, room: 'room-1' });
    assert.deepEqual([roomWatch.status, roomWatch.body], [200, { ok: true, watching: true }]);
    const badRoom = await request('/api/push/presence', 'POST', { endpoint: 'https://push.example/sub', bot: null, room: { id: 'room-1' } });
    assert.deepEqual([badRoom.status, typeof badRoom.body.error], [400, 'string']);
    const badBot = await request('/api/push/presence', 'POST', { endpoint: 'https://push.example/sub', bot: '../../etc' });
    assert.equal(badBot.status, 400);
    const rotation = await request('/api/bots/alpha/mcp-token/revoke', 'POST');
    assert.equal(rotation.status, 200);
    const rotatedMcp = JSON.parse(await readFile(path.join(botsRoot, 'alpha/.mcp.json'), 'utf8'));
    const rotatedToken = String(rotatedMcp.mcpServers.bot.headers.Authorization).replace(/^Bearer\s+/u, '');
    assert.notEqual(rotatedToken, alphaToken);
    const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    assert.ok((await mcp(rotatedToken, listTools)).result?.tools.length);
    assert.equal((await mcp(alphaToken, listTools)).result, undefined);
    await stop();
    await start();
    assert.ok((await mcp(rotatedToken, listTools)).result?.tools.length);
    assert.equal((await mcp(alphaToken, listTools)).result, undefined);
    assert.deepEqual(main((await request('/api/bots')).body.bots), ['beta']);
    assert.equal((await request('/api/bots/alpha', 'DELETE')).status, 200);
    const archived = (await request('/api/bot-identities')).body.bots;
    assert.equal(archived[0].name, 'alpha');
    assert.equal(archived[0].mainThreadId, 'thread-alpha');
    assert.equal(archived[0].primary, false);
    assert.equal((await request('/api/bots/beta', 'DELETE')).status, 200);
    assert.deepEqual((await request('/api/bots')).body.bots, []);
  } finally {
    await stop();
  }
});

test('gateway keeps healthy Bots available and preserves an unreadable saved Main Bot selection', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'malformed-bot-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const botsRoot = await seedBots(root);
  const selectedProfile = path.join(botsRoot, 'alpha/.bot/bot.json');
  await writeFile(selectedProfile, '{');
  const selectionFile = path.join(botsRoot, '.botapp/main-bot.json');
  await mkdir(path.dirname(selectionFile), { recursive: true });
  const savedSelection = '{ "slug": "alpha" }\n';
  await writeFile(selectionFile, savedSelection);
  const app = await gateway(root);
  try {
    await app.start();
    const available = await app.request('/api/bots');
    assert.equal(available.status, 200);
    assert.deepEqual(available.body.bots.map((bot: Bot) => bot.slug), ['beta']);
    assert.equal(available.body.bots[0].primary, false);
    assert.equal(await readFile(selectionFile, 'utf8'), savedSelection);

    await writeFile(selectedProfile, JSON.stringify({ name: 'Recovered Alpha', mainThreadId: 'thread-alpha', createdAt: '2026-01-01T00:00:00Z' }));
    const recovered = await app.request('/api/bots');
    assert.equal(recovered.status, 200);
    assert.deepEqual(recovered.body.bots.filter((bot: Bot) => bot.primary).map((bot: Bot) => bot.slug), ['alpha']);
  } finally {
    await app.stop();
  }
});

test('settings saves serialize concurrent updates', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'settings-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const botsRoot = await seedBots(root);
  const settingsFile = path.join(botsRoot, '.botapp', 'settings.json');
  await mkdir(path.dirname(settingsFile), { recursive: true });
  await writeFile(settingsFile, JSON.stringify({ userName: 'Last good value' }));
  const { start, stop, request, logs } = await gateway(root);
  try {
    await start();

    // A userName change also refreshes every Bot's AGENTS.md under the settings lock.
    const updates = [...Array.from({ length: 12 }, (_, index) => [`parallel${index}`, index] as const), ['userName', 'Sam'] as const];
    const results = await Promise.all(updates.map(([key, value]) => request('/api/settings', 'PUT', { [key]: value })));
    assert.deepEqual(results.filter((result) => result.status !== 200), [], logs());
    const settings = (await request('/api/settings')).body;
    for (const [key, value] of updates) assert.equal(settings[key], value, `${key} should survive overlapping saves`);
  } finally {
    await stop();
  }
});

test('an invalid settings file survives startup and is not replaced by defaults', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'settings-invalid-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const botsRoot = await seedBots(root);
  const settingsFile = path.join(botsRoot, '.botapp', 'settings.json');
  await mkdir(path.dirname(settingsFile), { recursive: true });
  const invalid = '[]';
  await writeFile(settingsFile, invalid);
  const codexInstructions = path.join(root, 'codex', 'AGENTS.md');
  const claudeInstructions = path.join(root, 'claude', 'CLAUDE.md');
  await mkdir(path.dirname(codexInstructions), { recursive: true });
  await mkdir(path.dirname(claudeInstructions), { recursive: true });
  await writeFile(codexInstructions, '# User disabled chat permissions\n');
  await writeFile(claudeInstructions, '# User disabled chat permissions\n');
  const app = await gateway(root, undefined, true);
  const { start, stop, request } = app;
  try {
    await start();
    assert.equal(await readFile(settingsFile, 'utf8'), invalid);
    assert.equal(await readFile(codexInstructions, 'utf8'), '# User disabled chat permissions\n');
    assert.equal(await readFile(claudeInstructions, 'utf8'), '# User disabled chat permissions\n');
    // The app still opens (its boot reads the settings), but a save refuses and says why.
    const shown = await request('/api/settings');
    assert.equal(shown.status, 200);
    assert.equal(shown.body.userName, '');
    const refused = await request('/api/settings', 'PUT', { userName: 'Default overwrite' });
    assert.equal(refused.status, 500);
    assert.match(refused.body.error, /couldn't read .*settings\.json, so it won't save over it/u);
    assert.equal(await readFile(settingsFile, 'utf8'), invalid);
    assert.equal((await request('/api/bots')).status, 200);
    assert.equal((await request('/api/bots/alpha', 'PUT', { label: 'Still editable' })).status, 200);

    const rpc = async (message: unknown) => {
      const response = await fetch(app.url + '/mcp/bot', {
        method: 'POST', headers: { authorization: `Bearer ${tokenForBot('fixture-only', 'alpha')}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(message),
      });
      return { status: response.status, body: await response.json() as { result?: { isError?: boolean; content?: Array<{ text: string }>; capabilities?: { tools?: { listChanged?: boolean } }; tools?: Array<{ name: string }> } } };
    };
    const initialized = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(initialized.status, 200);
    assert.ok(initialized.body.result?.capabilities?.tools);
    const toolList = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(toolList.status, 200);
    const toolNames = toolList.body.result?.tools?.map((tool) => tool.name) ?? [];
    assert.ok(toolNames.includes('vault_list'));
    assert.equal(toolNames.some((name) => name.startsWith('projects_')), false);
    const vaultList = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'vault_list', arguments: {} } });
    assert.equal(vaultList.status, 200);
    assert.ok(vaultList.body.result?.content);
    assert.equal(vaultList.body.result.isError, undefined);
    assert.match(vaultList.body.result.content[0].text, /Nothing saved/u);
  } finally {
    await stop();
  }
});

test('an unreadable settings file stops Bot writes before they change anything', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'settings-writes-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const botsRoot = await seedBots(root);
  const settingsFile = path.join(botsRoot, '.botapp', 'settings.json');
  await mkdir(path.dirname(settingsFile), { recursive: true });
  await writeFile(settingsFile, '{}');
  const app = await gateway(root);
  const { start, stop, request } = app;
  const tools = async (token: string) => (await (await fetch(app.url + '/mcp/bot', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })).json() as { result?: { tools: unknown[] } }).result;
  try {
    await start();
    const mcpFile = path.join(botsRoot, 'alpha/.mcp.json');
    for (const deadline = Date.now() + 5000; Date.now() < deadline && !existsSync(mcpFile);) await delay(20);
    const token = String(JSON.parse(await readFile(mcpFile, 'utf8')).mcpServers.bot.headers.Authorization).replace(/^Bearer\s+/u, '');
    assert.ok((await tools(token))?.tools.length);
    await stop();
    await writeFile(settingsFile, '{"userName":');
    await start();

    // Rotating the token would leave the workspace holding a revoked one.
    assert.equal((await request('/api/bots/alpha/mcp-token/revoke', 'POST')).status, 500);
    assert.ok((await tools(token))?.tools.length);
    // A new Bot would exist without its AGENTS.md or the instructions it was given.
    assert.equal((await request('/api/bots', 'POST', { name: 'Gamma', instructions: 'Keep the docs true.' })).status, 500);
    await assert.rejects(() => readFile(path.join(botsRoot, 'gamma/.bot/bot.json')), { code: 'ENOENT' });
    assert.equal(await readFile(settingsFile, 'utf8'), '{"userName":');
  } finally {
    await stop();
  }
});

test('gateway shares one archived-project fetch between roster reads and retries a failure', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'main-bot-cache-'));
  const botsRoot = await seedBots(root);
  let projectReads = 0;
  const t3 = http.createServer((req, res) => {
    if (req.url !== '/api/projects') { res.writeHead(404).end(); return; }
    if (++projectReads === 1) { res.writeHead(503).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      projects: [{ id: 'project-beta', workspaceRoot: path.join(botsRoot, 'beta') }],
    }));
  });
  t3.listen(0, '127.0.0.1');
  await once(t3, 'listening');
  const { port } = t3.address() as net.AddressInfo;
  const app = await gateway(root, `http://127.0.0.1:${port}`);
  t.after(async () => {
    await app.stop();
    await new Promise<void>((resolve) => { t3.close(() => resolve()); t3.closeAllConnections(); });
    await rm(root, { recursive: true, force: true });
  });
  await app.start();
  assert.equal((await app.request('/api/bots')).status, 200);
  const profile = path.join(botsRoot, 'beta/.bot/bot.json');
  await writeFile(profile, JSON.stringify({ ...JSON.parse(await readFile(profile, 'utf8')), projectId: 'project-beta', creator: true }));

  const readRoster = async () => {
    const response = await app.request('/api/bots');
    assert.equal(response.status, 200);
    assert.equal(response.body.bots.find((bot: Bot) => bot.slug === 'beta')?.creator, true);
  };
  await readRoster();
  assert.equal(projectReads, 1, 'a failed project fetch should leave the roster available');
  await readRoster();
  assert.equal(projectReads, 2, 'the next roster read should retry the project fetch');
  await readRoster();
  assert.equal(projectReads, 2, 'the successful project fetch should be reused');
});

test('Bot Map endpoint rebuilds counts from a bad state file', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bot-map-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const botsRoot = await seedBots(root, true);
  const appDir = path.join(botsRoot, '.botapp');
  await mkdir(appDir, { recursive: true });
  const file = path.join(appDir, 'bot-map.json');
  const t3 = await startFakeT3(root, 0, { scenario: 'interactions' });
  t.after(t3.close);
  const app = await gateway(root, `http://127.0.0.1:${t3.port}`);
  t.after(app.stop);
  for (const badState of ['{', '{"receivers":{"thread-alpha":{"sequence":1,"messages":null}},"senders":{}}']) {
    await writeFile(file, badState);
    await app.start();
    const first = await app.request('/api/bot-map');
    assert.deepEqual(first, { status: 200, body: { edges: [], unread: ['alpha', 'beta'] } });

    const deadline = Date.now() + 5000;
    let current = first;
    while (current.body.unread?.length && Date.now() < deadline) {
      await delay(20);
      current = await app.request('/api/bot-map');
    }
    assert.deepEqual(current, { status: 200, body: { edges: [
      { from: 'beta', to: 'alpha', count: 1 },
      { from: 'alpha', to: 'beta', count: 1 },
    ], unread: [] } }, app.logs());
    assert.equal((app.logs().match(/Bot Map could not load its saved state/g) ?? []).length, 1);
    await app.stop();
  }
});

test('Bot ZIP export, preview and import preserve portable files without overwriting a collision', { timeout: 60000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'bot-archive-api-'));
  let app: Awaited<ReturnType<typeof gateway>> | undefined;
  let t3: Awaited<ReturnType<typeof startFakeT3>> | undefined;
  t.after(async () => {
    try { await app?.stop(); } finally {
      try { await t3?.close(); } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });
  const bots = await seedBots(root);
  const source = path.join(bots, 'alpha');
  await mkdir(path.join(source, 'memory'), { recursive: true });
  await mkdir(path.join(source, '.agents', 'skills', 'demo'), { recursive: true });
  await writeFile(path.join(source, 'memory', 'MEMORY.md'), 'remember tea\n');
  await writeFile(path.join(source, '.agents', 'skills', 'demo', 'SKILL.md'), `use ghp_${'a'.repeat(36)}\n`);
  await writeFile(path.join(source, '.agents', 'skills', 'demo', '.env'), 'secret');
  if (process.platform !== 'win32') {
    const outside = path.join(root, 'outside-secret'); await writeFile(outside, 'secret outside');
    await symlink(outside, path.join(source, '.agents', 'skills', 'demo', 'linked.md'));
  }
  t3 = await startFakeT3(root, 0, { scenario: 'interactions' });
  app = await gateway(root, `http://127.0.0.1:${t3.port}`);
  await app.start();
  const sharp = (await import('sharp')).default;
  const picture = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#ee8844' } }).png().toBuffer();
  assert.equal((await app.request('/api/bots/alpha', 'PUT', { avatarImage: `data:image/png;base64,${picture.toString('base64')}` })).status, 200);
  const original = await app.request('/api/instructions?slug=alpha');
  assert.equal((await app.request('/api/instructions', 'PUT', { slug: 'alpha', text: 'Be helpful', expectedRevision: original.body.revision })).status, 200);
  const agents = path.join(source, 'AGENTS.md');
  // The gateway refreshes AGENTS.md's managed block in the background (at start, after the avatar save) with a
  // read-merge-write. One that read the file just before this edit writes it back without the prefix, as a person
  // editing the file at that moment would see too. So add the prefix until it has stayed for half a second.
  for (let kept = 0, deadline = Date.now() + 15000; kept < 5;) {
    assert.ok(Date.now() < deadline, 'the personal prefix should stay once background refreshes are done');
    const text = await readFile(agents, 'utf8');
    if (text.startsWith('Personal prefix\n')) kept++;
    else { kept = 0; await writeFile(agents, `Personal prefix\n${text}`); }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const downloaded = await fetch(`${app.url}/api/bots/alpha/export`);
  assert.equal(downloaded.status, 200);
  const bytes = Buffer.from(await downloaded.arrayBuffer());
  const { readBotArchive } = await import('./bot-archive.mts');
  const archive = await readBotArchive(bytes);
  const bot = JSON.parse(archive.get('.bot/bot.json')!.toString());
  assert.equal(bot.mainThreadId, undefined);
  assert.equal(bot.projectId, undefined);
  assert.ok(archive.has('avatar.png'));
  assert.equal(archive.has('.agents/skills/demo/.env'), false);
  assert.equal(archive.has('.agents/skills/demo/linked.md'), false);
  assert.equal(archive.get('.agents/skills/demo/SKILL.md')!.toString(), 'use [REDACTED]\n');
  const post = (route: string, body: Buffer) => fetch(`${app.url}${route}`, { method: 'POST', headers: { 'content-type': 'application/zip' }, body: new Uint8Array(body) });
  const invalid = await post('/api/bots/import/preview', Buffer.from('not zip'));
  assert.equal(invalid.status, 400);
  const before = (await app.request('/api/bots')).body.bots.length;
  const response = await post('/api/bots/import/preview', bytes);
  assert.equal(response.status, 200);
  const preview = await response.json() as any;
  assert.equal(preview.name, 'alpha 2');
  assert.match(preview.avatarImage, /^data:image\/png;base64,/);
  // Text a person adds above the block is part of the owner's instructions, which now sit there too.
  assert.equal(preview.instructions, 'Personal prefix\nBe helpful');
  assert.deepEqual(preview.skills, ['.agents/skills/demo']);
  assert.equal((await app.request('/api/bots')).body.bots.length, before);
  const result = await post('/api/bots/import?name=alpha', bytes);
  assert.equal(result.status, 200, await result.clone().text());
  const created = await result.json() as any;
  assert.equal(created.bot.name, 'alpha 2');
  assert.notEqual(created.bot.slug, 'alpha');
  assert.equal((await fetch(`${app.url}${created.bot.avatarImage}`)).status, 200);
  assert.equal(await readFile(path.join(bots, created.bot.slug, 'memory', 'MEMORY.md'), 'utf8'), 'remember tea\n');
  assert.equal(await readFile(path.join(bots, created.bot.slug, '.agents', 'skills', 'demo', 'SKILL.md'), 'utf8'), 'use [REDACTED]\n');
  assert.equal(await readFile(path.join(source, 'memory', 'MEMORY.md'), 'utf8'), 'remember tea\n');
  const pair = await Promise.all([post('/api/bots/import?name=Copy', bytes), post('/api/bots/import?name=Copy', bytes)]);
  assert.deepEqual(pair.map(item => item.status), [200, 200]);
  const names = await Promise.all(pair.map(async item => (await item.json() as any).bot.name));
  assert.deepEqual(names.sort(), ['Copy', 'Copy 2']);
  const { writeBotArchive } = await import('./bot-archive.mts');
  const invalidFiles = new Map(archive);
  invalidFiles.set('.agents/skills/conflict', Buffer.from('file'));
  invalidFiles.set('.agents/skills/conflict/SKILL.md', Buffer.from('child'));
  const count = (await app.request('/api/bots')).body.bots.length;
  const brokenArchive = await writeBotArchive(invalidFiles);
  assert.equal((await post('/api/bots/import/preview', brokenArchive)).status, 400);
  const failure = await post('/api/bots/import?name=Broken', brokenArchive);
  assert.equal(failure.status, 400);
  assert.equal((await app.request('/api/bots')).body.bots.length, count);
  assert.equal(existsSync(path.join(bots, 'broken')), false);
});
