import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  IMPORT_LIMITS, PREVIEW_LIMITS, defaultWorkspaceRoot, importWorkspace, isSecretFileName, memoryKey, nameFromIdentity, planAgentMcpImports,
  planToServerInput, previewHermes, previewOpenClaw, previewWorkspace, safeFileName, skillKey, suggestMcpServerName, validateSkillFiles,
  type BotSelection, type ImportedFile, type ImportedMemoryFile, type WorkspaceImportTarget,
} from "./importers.mts";
import { createImportRoutes } from "./routes/importers.mts";
import { readBody, requireJson } from "./gateway-http.mts";
import { syncBotSkills, writeCanonicalSkill } from "./bot-skills-sync.mts";
import { writeInside } from "./fs-safe.mts";
import { readAgentMcpServer, type AgentMcpServerImport } from "./t3-extended-rpc.mts";

async function folder(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "threebot-import-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
async function put(file: string, text: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}
/** A directory link: a junction on Windows (no admin needed), a symlink elsewhere. */
const linkDir = (target: string, at: string) => symlink(target, at, process.platform === "win32" ? "junction" : "dir");
/** A file link, or false where this machine can't make one (Windows without Developer Mode). */
async function linkFile(target: string, at: string): Promise<boolean> {
  try { await symlink(target, at, "file"); return true; } catch { return false; }
}

test("suggestMcpServerName makes T3-valid names and dedupes against existing servers and reserved names", () => {
  assert.equal(suggestMcpServerName("GitHub MCP", []), "github-mcp");
  assert.equal(suggestMcpServerName("github-mcp", ["github-mcp", "github-mcp-2"]), "github-mcp-3");
  assert.equal(suggestMcpServerName("123 Ünïcode!!", []), "unicode");
  assert.equal(suggestMcpServerName("!!!", []), "mcp");
  assert.equal(suggestMcpServerName("t3-code", []), "t3-code-2", "reserved for T3 Code");
  const long = "a".repeat(60);
  assert.equal(suggestMcpServerName(long, [long.slice(0, 48)]).length, 48);
  assert.ok(suggestMcpServerName(long, [long.slice(0, 48)]).endsWith("-2"));
});

test("agent MCP servers become import plans with values to enter, ${ENV} notes and an SSE warning", () => {
  const raw: unknown[] = [
    { agent: "claude", name: "github", transport: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } } },
    { agent: "cursor", name: "github", transport: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] } },
    { agent: "codex", name: "Linear", transport: { type: "sse", url: "https://mcp.linear.app/sse" }, valuesToEnter: ["Authorization"] },
    { agent: "grok", name: "bad", transport: { type: "http", url: "javascript:alert(1)" } },
    { agent: "opencode", name: "docs", url: "https://docs.example.test/mcp" },
  ];
  const found = raw.flatMap((entry) => readAgentMcpServer(entry) ?? []) as AgentMcpServerImport[];
  assert.equal(found.length, 4, "an unsafe address is dropped");
  const plans = planAgentMcpImports(found, ["docs"]);
  assert.deepEqual(plans.map((plan) => [plan.agent, plan.name]), [["claude", "github"], ["codex", "linear"], ["opencode", "docs-2"]], "the same server in two agents is offered once");
  assert.deepEqual(plans[0].envReferences, ["GITHUB_TOKEN"]);
  assert.match(plans[0].warnings.join(), /\$\{GITHUB_TOKEN\}/);
  assert.equal(plans[1].transport, "http");
  assert.match(plans[1].warnings.join(), /deprecated SSE/);
  assert.throws(() => planToServerInput(plans[1], {}), /Enter Authorization/);
  assert.deepEqual(planToServerInput(plans[1], { Authorization: " Bearer abc " }), { enabled: true, url: "https://mcp.linear.app/sse", headers: { Authorization: { secret: "Bearer abc" } } });
  assert.deepEqual(planToServerInput(plans[0]), { enabled: true, command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: {} });
});

test("OpenClaw: SOUL.md becomes instructions, MEMORY.md and memory/ come along, skills are found", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".openclaw", "workspace");
  await put(path.join(root, "SOUL.md"), "# Soul\nBe kind and brief.\r\n");
  await put(path.join(root, "IDENTITY.md"), "- **Name:** Clawdia\n- Emoji: 🦀\n");
  await put(path.join(root, "USER.md"), "Prefers metric units.");
  await put(path.join(root, "MEMORY.md"), "Long-term notes.");
  await put(path.join(root, "memory", "2026-12-01.md"), "Daily note.");
  await put(path.join(root, "memory", "photo.png"), "not text");
  await put(path.join(root, "skills", "weather", "SKILL.md"), "---\nname: weather\n---\nCheck the forecast.");
  await put(path.join(root, ".secret", "x.md"), "hidden");
  const preview = await previewOpenClaw(root, [home]);
  assert.equal(preview.bots.length, 1);
  const [bot] = preview.bots;
  assert.equal(bot.name, "Clawdia");
  assert.match(bot.instructions, /^# Soul\nBe kind and brief\.\n\n## About the user\n\nPrefers metric units\.$/);
  assert.deepEqual(bot.memory.map((file: ImportedFile) => file.name), ["MEMORY.md", "2026-12-01.md"]);
  assert.deepEqual(bot.skills.map((file: ImportedFile) => file.name), ["weather"]);
  assert.deepEqual(preview.skipped, [{ path: "memory/photo.png", reason: "unsupported" }]);
});

test("OpenClaw: a skill folder comes over whole, references and scripts included", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".openclaw", "workspace");
  await put(path.join(root, "SOUL.md"), "Be kind.");
  await put(path.join(root, "skills", "deploy", "SKILL.md"), "Deploy it.");
  await put(path.join(root, "skills", "deploy", "references", "guide.md"), "# Guide\nStep one.");
  await put(path.join(root, "skills", "deploy", "scripts", "run.sh"), "#!/bin/sh\necho hi\n");
  await put(path.join(root, "skills", "loose.md"), "A loose skill has no folder.");

  const preview = await previewOpenClaw(root, [home]);
  const [bot] = preview.bots;
  assert.equal(bot.skillFiles, 2);
  assert.equal(bot.skippedSkillFiles, 0);
  assert.deepEqual(bot.skills.find((skill) => skill.name === "deploy")?.files?.map((file) => file.path).sort(), ["references/guide.md", "scripts/run.sh"]);
  assert.equal(bot.skills.find((skill) => skill.name === "loose")?.files, undefined, "a loose SKILL.md has no folder to bring");

  const rec = recorder();
  const result = await importWorkspace({ source: "openclaw", root, keys: ["."], allowedRoots: [home] }, rec.target);
  assert.deepEqual(result.imported.map((imported) => [imported.skills, imported.skillFiles, imported.skippedSkillFiles]), [[2, 2, 0]]);
  assert.deepEqual(rec.skills.sort(), [["openclaw", "deploy", 2], ["openclaw", "loose", 0]]);
  assert.deepEqual(rec.projected, ["openclaw"], "projected once, after every skill of the Bot is in place");
});

test("workspace importers reject symlink traversal: linked folders and files are skipped, never followed", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  await put(path.join(outside, "secrets", "MEMORY.md"), "PRIVATE KEY MATERIAL");
  await put(path.join(outside, "id_rsa.md"), "PRIVATE KEY MATERIAL");
  const root = path.join(home, "claw");
  await put(path.join(root, "SOUL.md"), "Hello.");
  await mkdir(path.join(root, "skills"), { recursive: true });
  await linkDir(path.join(outside, "secrets"), path.join(root, "memory"));
  await linkDir(path.join(outside, "secrets"), path.join(root, "skills", "escape"));
  const fileLinked = await linkFile(path.join(outside, "id_rsa.md"), path.join(root, "MEMORY.md"));
  const preview = await previewOpenClaw(root, [home]);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE KEY MATERIAL/);
  const reasons = Object.fromEntries(preview.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons.memory, "link");
  assert.equal(reasons["skills/escape"], "link");
  if (fileLinked) assert.equal(reasons["MEMORY.md"], "link");
  assert.deepEqual(preview.bots[0].memory, []);

  // A root reached through a link is read at its real place, and must still be under an allowed folder.
  await assert.rejects(previewOpenClaw(outside, [home]), /home folder/);
  const linkedRoot = path.join(home, "via-link");
  await linkDir(outside, linkedRoot);
  await assert.rejects(previewOpenClaw(linkedRoot, [home]), /home folder/, "a link inside home pointing out is refused");
  await assert.rejects(previewOpenClaw("relative/path", [home]), /full path/);
  await assert.rejects(previewOpenClaw(path.join(home, "missing"), [home]), /doesn't exist/);
});

const SECRET = "sk-ant-NEVER-IMPORT-ME";

/** A Hermes home as current Hermes writes it, with older-layout leftovers, secrets and two profiles. */
async function hermesHome(home: string) {
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are Hermes. Be direct.\r\n");
  await put(path.join(root, "PERSONA.md"), "Dry humour.");
  // Current Hermes keeps memory in memories/; older versions left MEMORY.md / USER.md at the root.
  await put(path.join(root, "memories", "MEMORY.md"), "Deploys go out on Tuesdays.\n§\nThe NAS is truenas.");
  await put(path.join(root, "memories", "USER.md"), "Prefers metric units.");
  await put(path.join(root, "memories", "MEMORY.md.lock"), "");
  await put(path.join(root, "MEMORY.md"), "Deploys go out on Tuesdays.\n§\nThe NAS is truenas.\n");
  await put(path.join(root, "USER.md"), "Old preferences: imperial units.");
  await put(path.join(root, "memory", "2026-12-01.md"), "Daily note.");
  await put(path.join(root, "memory", "USER.md"), "Old preferences: imperial units.");
  // Skills: category folders (what Hermes ships), a direct skill, a loose file and a name used in two categories.
  await put(path.join(root, "skills", "devops", "DESCRIPTION.md"), "DevOps skills.");
  await put(path.join(root, "skills", "devops", "sdlc-review", "SKILL.md"), "---\nname: sdlc-review\n---\nReview the SDLC.");
  await put(path.join(root, "skills", "devops", "notes", "SKILL.md"), "---\nname: notes\n---\nDevOps notes.");
  await put(path.join(root, "skills", "research", "notes", "SKILL.md"), "---\nname: notes\n---\nResearch notes.");
  await put(path.join(root, "skills", "weather", "SKILL.md"), "---\nname: weather\n---\nForecast.");
  await put(path.join(root, "skills", "quick.md"), "Quick skill.");
  // Never read, wherever they sit.
  await put(path.join(root, ".env"), `ANTHROPIC_API_KEY=${SECRET}`);
  await put(path.join(root, "auth.json"), JSON.stringify({ token: SECRET }));
  await put(path.join(root, "config.yaml"), `mcp_servers:\n  github:\n    env:\n      GITHUB_TOKEN: ${SECRET}\n`);
  await put(path.join(root, "state.db"), SECRET);
  await put(path.join(root, "cron", "jobs.json"), JSON.stringify({ jobs: [{ prompt: SECRET }] }));
  await put(path.join(root, "memories", "credentials.md"), SECRET);
  await put(path.join(root, "memory", "deploy.key"), SECRET);
  await put(path.join(root, "memory", "sessions.sqlite3"), SECRET);
  // Profiles: each its own agent with the same layout.
  await put(path.join(root, "profiles", "coder", "SOUL.md"), "You write code.");
  await put(path.join(root, "profiles", "coder", "memories", "MEMORY.md"), "Uses pnpm.");
  await put(path.join(root, "profiles", "coder", "skills", "software-development", "tdd", "SKILL.md"), "---\nname: tdd\n---\nTests first.");
  await put(path.join(root, "profiles", "coder", ".env"), `OPENAI_API_KEY=${SECRET}`);
  await put(path.join(root, "profiles", "coder", "auth.json"), SECRET);
  await put(path.join(root, "profiles", "writer", "IDENTITY.md"), "Name: Quill");
  await put(path.join(root, "profiles", "writer", "USER.md"), "Likes short sentences.");
  await put(path.join(root, "profiles", "empty", "config.yaml"), "model: x");
  return root;
}

test("Hermes: the home and every profile become Bots with SOUL.md, deduplicated memory and nested skills; secrets are never read", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  assert.equal(defaultWorkspaceRoot("hermes", home), root);
  const preview = await previewHermes(root, [home]);
  assert.equal(preview.source, "hermes");
  assert.doesNotMatch(JSON.stringify(preview), /NEVER-IMPORT-ME/, "no secret reaches the preview");
  assert.deepEqual(preview.bots.map((bot) => [bot.key, bot.name]), [[".", "Hermes"], ["profiles/coder", "coder"], ["profiles/writer", "Quill"]], "an empty profile is left out");

  const [main, coder, writer] = preview.bots;
  assert.equal(main.instructions, "You are Hermes. Be direct.\n\n## Persona\n\nDry humour.");
  // memories/ wins; the identical root MEMORY.md is not imported twice; the different root USER.md is kept beside it.
  assert.deepEqual(main.memory.map((file) => file.name), ["MEMORY.md", "USER.md", "USER-root.md", "2026-12-01.md"]);
  assert.equal(main.memory.find((file) => file.name === "USER.md")?.text, "Prefers metric units.");
  assert.deepEqual(main.skills.map((file) => file.name).sort(), ["notes", "quick", "research-notes", "sdlc-review", "weather"]);
  assert.match(main.skills.find((file) => file.name === "research-notes")?.text ?? "", /Research notes/);
  assert.deepEqual(coder.memory.map((file) => file.name), ["MEMORY.md"]);
  assert.deepEqual(coder.skills.map((file) => file.name), ["tdd"]);
  assert.equal(coder.instructions, "You write code.");
  assert.deepEqual(writer.memory.map((file) => [file.name, file.text]), [["USER.md", "Likes short sentences."]], "a memory file carries its key, but the name and text are the file's own");
  assert.match(writer.instructions, /## Identity\n\nName: Quill/);

  const reasons = Object.fromEntries(preview.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons["memories/credentials.md"], "secret");
  assert.equal(reasons["memory/deploy.key"], "secret");
  assert.equal(reasons["memory/sessions.sqlite3"], "secret");
  assert.ok(!preview.skipped.some((skip) => /(^|\/)\.env$|auth\.json|config\.yaml|state\.db|jobs\.json/.test(skip.path)), "files the importer never looks for are not even listed");
});

test("Hermes: one profile folder, or the profiles folder, can be picked directly", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  const one = await previewHermes(path.join(root, "profiles", "coder"), [home]);
  assert.deepEqual(one.bots.map((bot) => [bot.key, bot.name]), [[".", "coder"]]);
  const all = await previewHermes(path.join(root, "profiles"), [home]);
  assert.deepEqual(all.bots.map((bot) => [bot.key, bot.name]), [["coder", "coder"], ["writer", "Quill"]]);
  // `~/…` as typed in the dialog resolves to the gateway's home folder; nothing outside allowed roots is read.
  await assert.rejects(previewWorkspace("hermes", root, [path.join(home, "elsewhere")]), /home folder/);
});

test("Hermes: linked profiles, skill categories and memory files are skipped, never followed", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  await put(path.join(outside, "agent", "SOUL.md"), "STOLEN SOUL");
  await put(path.join(outside, "cat", "x", "SKILL.md"), "STOLEN SKILL");
  await put(path.join(outside, "MEMORY.md"), "STOLEN MEMORY");
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "Hello.");
  await mkdir(path.join(root, "profiles"), { recursive: true });
  await mkdir(path.join(root, "skills"), { recursive: true });
  await mkdir(path.join(root, "memories"), { recursive: true });
  await linkDir(path.join(outside, "agent"), path.join(root, "profiles", "evil"));
  await linkDir(path.join(outside, "cat"), path.join(root, "skills", "linked-category"));
  const fileLinked = await linkFile(path.join(outside, "MEMORY.md"), path.join(root, "memories", "MEMORY.md"));
  const preview = await previewHermes(root, [home]);
  assert.doesNotMatch(JSON.stringify(preview), /STOLEN/);
  const reasons = Object.fromEntries(preview.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons["profiles/evil"], "link");
  assert.equal(reasons["skills/linked-category"], "link");
  if (fileLinked) assert.equal(reasons["memories/MEMORY.md"], "link");
  assert.deepEqual(preview.bots.map((bot) => bot.key), ["."]);
});

test("Hermes import re-reads the disk and creates only the picked Bots, with safe file names", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  const created: Array<[string, string]> = [];
  const memory: Array<[string, string]> = [];
  const skills: Array<[string, string]> = [];
  const result = await importWorkspace({ source: "hermes", root, keys: [".", "profiles/coder", "profiles/ghost"], allowedRoots: [home] }, {
    createBot: async ({ name, source }) => { created.push([name, source]); return { slug: name.toLowerCase() }; },
    writeMemory: async (slug, file) => { memory.push([slug, file.name]); },
    writeSkill: async (slug, skill) => { skills.push([slug, skill.name]); },
  });
  assert.deepEqual(created, [["Hermes", "hermes"], ["coder", "hermes"]]);
  assert.deepEqual(memory, [["hermes", "MEMORY.md"], ["hermes", "USER.md"], ["hermes", "USER-root.md"], ["hermes", "2026-12-01.md"], ["coder", "MEMORY.md"]]);
  assert.ok(skills.some(([slug, name]) => slug === "coder" && name === "tdd"));
  assert.deepEqual(result.imported.map((bot) => [bot.key, bot.memory, bot.skills]), [[".", 4, 5], ["profiles/coder", 1, 1]]);
});

/** A target that writes into a real folder with the canonical layout the gateway keeps, then syncs it once. */
function diskTarget(root: string) {
  const projected: string[] = [];
  const target: WorkspaceImportTarget = {
    createBot: async ({ name }) => ({ slug: name.toLowerCase() }),
    writeMemory: async () => {},
    writeSkill: async (slug, skill) => {
      const name = safeFileName(skill.name, "").toLowerCase().replace(/[^a-z0-9-]+/g, "-");
      await writeInside(root, `.bot/skills/${name}/SKILL.md`, skill.text);
      for (const file of skill.files ?? []) await writeInside(root, `.bot/skills/${name}/${file.path}`, file.text);
      projected.push(`${slug}:${name}`);
    },
    afterBotImported: async (slug) => { projected.push(`${slug}:synced`); },
  };
  return { projected, target };
}

const SKILL_FILES = {
  "references/guide.md": "# Guide\nStep one.\n",
  "references/nested/schema.json": '{\n  "type": "object"\n}\n',
  "scripts/build.py": "import json\nprint(json.dumps({'ok': True}))\n",
  "scripts/run.sh": "#!/bin/sh\necho hi\n",
};

/** A Hermes profile whose one skill is a whole folder: `SKILL.md`, references and scripts. */
async function skillFolderHome(home: string) {
  const sena = path.join(home, ".hermes", "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(sena, "skills", "deploy", "SKILL.md"), "---\nname: deploy\n---\nDeploy it.");
  for (const [rel, text] of Object.entries(SKILL_FILES)) await put(path.join(sena, "skills", "deploy", rel), text);
  return path.join(home, ".hermes");
}

test("Hermes: a skill folder comes over whole, references and scripts included, and every harness reads it", async (t) => {
  const home = await folder(t);
  const root = await skillFolderHome(home);
  const preview = await previewHermes(root, [home]);
  const draft = preview.bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft);
  assert.equal(draft.skillFiles, 4, "the four support files are counted, SKILL.md is not");
  assert.equal(draft.skippedSkillFiles, 0);
  assert.deepEqual(draft.skills[0].files?.map((file) => file.path).sort(), Object.keys(SKILL_FILES).sort());
  assert.equal(draft.skills[0].files?.find((file) => file.path === "scripts/build.py")?.text, SKILL_FILES["scripts/build.py"]);

  // Imported into a real folder, then projected by the very sync the gateway runs after each Bot.
  const workspace = await folder(t);
  const disk = diskTarget(workspace);
  const result = await importWorkspace({ source: "hermes", root, keys: ["profiles/sena"], allowedRoots: [home] }, disk.target);
  assert.deepEqual(result.imported.map((bot) => [bot.name, bot.skills, bot.skillFiles, bot.skippedSkillFiles]), [["sena", 1, 4, 0]]);
  assert.deepEqual(disk.projected, ["sena:deploy", "sena:synced"], "the Bot is projected once, after all of its files");
  await syncBotSkills({ workspaceRoot: workspace });

  for (const folder of [".bot/skills", ".agents/skills", ".claude/skills"]) {
    const base = path.join(workspace, ...folder.split("/"), "deploy");
    assert.match(await readFile(path.join(base, "SKILL.md"), "utf8"), /Deploy it\./);
    for (const [rel, text] of Object.entries(SKILL_FILES)) {
      const file = path.join(base, ...rel.split("/"));
      assert.equal(await readFile(file, "utf8"), text, `${folder}/deploy/${rel} is there, byte for byte`);
      if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o111, 0, `${folder}/deploy/${rel} is not executable`);
    }
  }
});

test("Hermes: every Bot's SKILL.md is read before any skill's support files spend the budget", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  await put(path.join(root, "profiles", "alpha", "SOUL.md"), "You are Alpha.");
  // Ten skills, each a folder of files they would spend more than one import's worth of budget on.
  const perSkill = 49;
  for (let skill = 0; skill < 10; skill++) {
    const dir = path.join(root, "profiles", "alpha", "skills", `bulk-${skill}`);
    await put(path.join(dir, "SKILL.md"), `Bulk ${skill}.`);
    await mkdir(path.join(dir, "references"), { recursive: true });
    for (let n = 0; n < perSkill; n++) await writeFile(path.join(dir, "references", `${String(n).padStart(2, "0")}.md`), `File ${n}.`);
  }
  const sena = path.join(root, "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(sena, "memories", "MEMORY.md"), "Sena's notes.");
  for (const name of ["one", "two", "three"]) await put(path.join(sena, "skills", name, "SKILL.md"), `Skill ${name}.`);

  const preview = await previewHermes(root, [home]);
  const alpha = preview.bots.find((bot) => bot.key === "profiles/alpha");
  const later = preview.bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(alpha && later);
  // The first pass reads every Bot's instructions, memory and SKILL.md: alpha's own 1 + 10 and sena's 1 + 1 + 3.
  const readFirst = 1 + 10 + (1 + 1 + 3);
  const left = IMPORT_LIMITS.files - readFirst;
  assert.deepEqual([later.instructions, later.memory.length, later.skills.length], ["You are Sena.", 1, 3], "a Bot read after a greedy one still gets everything it needs to be a Bot");
  assert.deepEqual(later.skills.map((skill) => skill.name), ["one", "three", "two"]);
  assert.deepEqual([later.skillFiles, later.skippedSkillFiles, later.skippedSkills], [0, 0, 0]);
  assert.equal(alpha.skillFiles, left, "the rest of the budget goes to the support files, in pass two");
  assert.equal(alpha.skippedSkillFiles, 10 * perSkill - left);
  assert.equal(alpha.skippedSkills, 0, "a support file left out is never charged to skills");
  assert.equal(alpha.skipped.length, 10 * perSkill - left);
  assert.ok(alpha.skipped.every((skip) => skip.reason === "limit" && /\/references\/\d\d\.md$/.test(skip.path)));
});

test("Hermes: a skill is held to the caps its projection reads with, and says which files it left out", async (t) => {
  const home = await folder(t);
  const sena = path.join(home, ".hermes", "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  // More files than a canonical skill may hold: SKILL.md plus 49.
  const many = path.join(sena, "skills", "many", "references");
  await put(path.join(sena, "skills", "many", "SKILL.md"), "Many files.");
  await mkdir(many, { recursive: true });
  for (let n = 0; n < 60; n++) await writeFile(path.join(many, `f${String(n).padStart(2, "0")}.md`), `File ${n}.`);
  // More bytes than one skill may take: nine files of 250 KiB ask for more than 2 MB.
  const heavy = path.join(sena, "skills", "heavy", "data");
  await put(path.join(sena, "skills", "heavy", "SKILL.md"), "Heavy files.");
  await mkdir(heavy, { recursive: true });
  for (let n = 0; n < 9; n++) await writeFile(path.join(heavy, `blob-${n}.json`), "x".repeat(250 * 1024));
  // Deeper than a projected path may be: `<skill>/d1/…/d8/f.md` is nine segments, `d1/…/d7/kept.md` is eight.
  const deep = path.join(sena, "skills", "deep");
  const inside = ["d1", "d2", "d3", "d4", "d5", "d6", "d7"];
  await put(path.join(deep, "SKILL.md"), "Deep files.");
  await put(path.join(deep, ...inside, "kept.md"), "Kept.");
  await put(path.join(deep, ...inside, "d8", "lost.md"), "Lost.");

  const draft = (await previewHermes(path.join(home, ".hermes"), [home])).bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft);
  const skills = new Map(draft.skills.map((skill) => [skill.name, skill]));
  assert.equal(skills.get("many")?.files?.length, IMPORT_LIMITS.skillFiles - 1, "SKILL.md plus 49 is the 50 a skill may hold");
  assert.equal(skills.get("heavy")?.files?.length, 8, "eight files of 250 KiB fit under 2 MB, the ninth doesn't");
  assert.deepEqual(skills.get("deep")?.files?.map((file) => file.path), [`${inside.join("/")}/kept.md`]);
  const reasons = new Map(draft.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons.get("profiles/sena/skills/many/references/f49.md"), "limit");
  assert.equal(reasons.get("profiles/sena/skills/heavy/data/blob-8.json"), "limit");
  assert.equal(reasons.get(`profiles/sena/skills/deep/${inside.join("/")}/d8`), "unsupported", "the folder no projected path fits in is reported once");
  assert.deepEqual([draft.skillFiles, draft.skippedSkillFiles], [49 + 8 + 1, 11 + 1], "a folder is never counted as a skill file");
});

test("Hermes: a skill over the 50-file cap keeps the files its SKILL.md mentions", async (t) => {
  const home = await folder(t);
  const sena = path.join(home, ".hermes", "profiles", "sena");
  const dir = path.join(sena, "skills", "wide");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  // 49 references fill every slot a support file may take; the scripts sort after them, so alphabetical order
  // alone would leave the files the skill actually talks about behind.
  const refs = Array.from({ length: 49 }, (_, n) => `ref-${String(n).padStart(2, "0")}.md`);
  await mkdir(path.join(dir, "references"), { recursive: true });
  for (const name of refs) await writeFile(path.join(dir, "references", name), `Reference ${name}.`);
  await put(path.join(dir, "scripts", "z-helper.py"), "print('helper')\n");
  await put(path.join(dir, "scripts", "z-rel.py"), "print('rel')\n");
  await put(path.join(dir, "scripts", "z-runner.py"), "print('runner')\n");
  await put(path.join(dir, "scripts", "z-unused.py"), "print('unused')\n");
  // Two names that only look mentioned: `a.py` inside `data.py` and `late.md` inside `mylate.md`.
  await put(path.join(dir, "zz", "a.py"), "print('a')\n");
  await put(path.join(dir, "zz", "late.md"), "Late.\n");
  await put(path.join(dir, "SKILL.md"), [
    "---", "name: wide", "---", "# Wide",
    "Run `./scripts/z-runner.py` first, then `scripts/z-rel.py`, and `z-helper.py` once the table is ready.",
    "The sample data sits in data.py and the page template in mylate.md; neither one ships with this skill.",
  ].join("\n"));

  const draft = (await previewHermes(path.join(home, ".hermes"), [home])).bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft);
  const files = (draft.skills.find((skill) => skill.name === "wide")?.files ?? []).map((file) => file.path);
  assert.deepEqual(files.filter((file) => file.startsWith("scripts/")), ["scripts/z-helper.py", "scripts/z-rel.py", "scripts/z-runner.py"],
    "the files SKILL.md mentions take their slots before the references, by path or by name");
  const kept = refs.slice(0, 46).map((name) => `references/${name}`);
  assert.deepEqual(files, [...kept, "scripts/z-helper.py", "scripts/z-rel.py", "scripts/z-runner.py"],
    "what's left of the 49 slots goes alphabetically, and skill.files keeps the folder's own order");
  assert.equal(files.length + 1, IMPORT_LIMITS.skillFiles, "SKILL.md plus 49 is still all a skill may hold");
  const reasons = new Map(draft.skipped.map((skip) => [skip.path, skip.reason]));
  const at = (relative: string) => `profiles/sena/skills/wide/${relative}`;
  for (const left of [...refs.slice(46).map((name) => `references/${name}`), "scripts/z-unused.py", "zz/a.py", "zz/late.md"]) {
    assert.equal(reasons.get(at(left)), "limit", `${left} is left out for the cap, not for being mentioned`);
  }
  assert.equal(reasons.get(at("references/ref-45.md")), undefined, "the last reference that fits is kept");
  assert.deepEqual([draft.skillFiles, draft.skippedSkillFiles], [49, 6], "what came over and what the cap left, counted once each");
});

test("Hermes: two skill files whose names fold into one come over once, the second reported", async (t) => {
  const home = await folder(t);
  const sena = path.join(home, ".hermes", "profiles", "sena");
  const dir = path.join(sena, "skills", "folded");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(dir, "SKILL.md"), "Folded names.");
  await put(path.join(dir, "references", "Ref.md"), "Upper.");
  // A filesystem that folds case keeps the first file where this test needs two: nothing to check there.
  try { await writeFile(path.join(dir, "references", "ref.md"), "Lower.", { flag: "wx" }); }
  catch { return t.skip("this filesystem folds file names"); }

  const draft = (await previewHermes(path.join(home, ".hermes"), [home])).bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft);
  const kept = draft.skills.find((skill) => skill.name === "folded")?.files?.map((file) => file.path) ?? [];
  assert.equal(kept.length, 1, "only one of the two names comes over");
  const other = kept[0] === "references/Ref.md" ? "references/ref.md" : "references/Ref.md";
  const reasons = new Map(draft.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons.get(`profiles/sena/skills/folded/${other}`), "unsupported", "the second name is reported, never quietly overwritten");
  assert.deepEqual([draft.skillFiles, draft.skippedSkillFiles], [1, 0], "a name left out for folding is not a support file the cap took");
});

test("Hermes: a skill folder of thousands of files stops being listed, so a huge folder costs the same as a big one", async (t) => {
  const home = await folder(t);
  const sena = path.join(home, ".hermes", "profiles", "sena");
  const dir = path.join(sena, "skills", "huge");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(dir, "SKILL.md"), "Huge folder.");
  const names = Array.from({ length: IMPORT_LIMITS.skillScan + 10 }, (_, n) => `f${String(n).padStart(4, "0")}.md`);
  await mkdir(path.join(dir, "references"), { recursive: true });
  for (const name of names) await writeFile(path.join(dir, "references", name), `File ${name}.`);

  const draft = (await previewHermes(path.join(home, ".hermes"), [home])).bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft);
  const files = draft.skills.find((skill) => skill.name === "huge")?.files?.map((file) => file.path) ?? [];
  assert.deepEqual(files, names.slice(0, 49).map((name) => `references/${name}`), "the first 49 alphabetical files, as before");
  // 49 read, the rest of the listed ones reported as left out by the cap, plus the entry that hit the scan cap.
  assert.deepEqual([draft.skillFiles, draft.skippedSkillFiles], [49, IMPORT_LIMITS.skillScan + 1 - 49], "the entries past the scan cap are never looked at");
  assert.equal(draft.skippedTruncated, true, "the retained list has room for 500, the counts still add up");
});

test("Hermes: a skill's subfolders are read under the importer's rules, so secrets and binaries stay behind", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  const skill = path.join(home, ".hermes", "profiles", "sena", "skills", "guarded");
  await put(path.join(home, ".hermes", "profiles", "sena", "SOUL.md"), "You are Sena.");
  await put(path.join(skill, "SKILL.md"), "Guarded.");
  await put(path.join(skill, "references", "ok.md"), "Read me.");
  await put(path.join(skill, "scripts", "run.sh"), "#!/bin/sh\necho hi\n");
  await put(path.join(skill, "references", "secrets.yaml"), `token: ${SECRET}`);
  await put(path.join(skill, "scripts", "token.json"), JSON.stringify({ token: SECRET }));
  await put(path.join(skill, "credentials.json"), JSON.stringify({ token: SECRET }));
  await put(path.join(skill, "scripts", ".env"), `OPENAI_API_KEY=${SECRET}`);
  await writeFile(path.join(skill, "scripts", "fake.py"), Buffer.from("print(1)\u0000\u0000", "utf8"));
  await writeFile(path.join(skill, "scripts", "latin.py"), Buffer.from([0x70, 0x72, 0xff, 0xfe, 0x0a]));
  await put(path.join(skill, "__pycache__", "mod.pyc"), "cached");
  await put(path.join(skill, "node_modules", "pkg", "index.js"), "module.exports = 1;");
  await put(path.join(outside, "stolen.md"), "STOLEN");
  await linkDir(outside, path.join(skill, "references", "linked"));
  const linkedFile = await linkFile(path.join(outside, "stolen.md"), path.join(skill, "scripts", "evil.py"));

  const preview = await previewHermes(path.join(home, ".hermes"), [home]);
  assert.doesNotMatch(JSON.stringify(preview), /STOLEN|NEVER-IMPORT-ME/, "nothing behind a secret, a link or a binary reaches the preview");
  const draft = preview.bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft);
  assert.deepEqual(draft.skills[0].files?.map((file) => file.path).sort(), ["references/ok.md", "scripts/run.sh"]);
  assert.equal(draft.skillFiles, 2);
  const reasons = new Map(draft.skipped.map((skip) => [skip.path, skip.reason]));
  const base = "profiles/sena/skills/guarded";
  assert.equal(reasons.get(`${base}/references/secrets.yaml`), "secret");
  assert.equal(reasons.get(`${base}/scripts/token.json`), "secret");
  assert.equal(reasons.get(`${base}/credentials.json`), "secret");
  assert.equal(reasons.get(`${base}/scripts/fake.py`), "unsupported", "a binary wearing a .py name");
  assert.equal(reasons.get(`${base}/scripts/latin.py`), "unsupported", "bytes that aren't UTF-8");
  assert.equal(reasons.get(`${base}/__pycache__`), "unsupported", "reported once, never descended into");
  assert.equal(reasons.get(`${base}/node_modules`), "unsupported");
  assert.equal(reasons.get(`${base}/scripts/.env`), undefined, "a dotfile isn't even looked at");
  assert.equal(reasons.get(`${base}/references/linked`), "link");
  if (linkedFile) assert.equal(reasons.get(`${base}/scripts/evil.py`), "link");
  // Secrets, binaries, cache dirs and uninspected symlinks stay in skipped[] without inflating skippedSkillFiles.
  assert.equal(draft.skippedSkillFiles, 0);
});

test("validateSkillFiles refuses the paths a projection cannot take, and writeCanonicalSkill leaves no half skill", async (t) => {
  const file = (path: string, text = "x") => ({ path, text });
  assert.doesNotThrow(() => validateSkillFiles([file("references/nested/guide.md"), file("d1/d2/d3/d4/d5/d6/d7/deep.sh")], 10));
  for (const bad of ["../x.md", "/abs.md", "a\\b.md", "C:/x.md", "CON.txt", "skill.md", "SKILL.MD", "node_modules/x.js", "__pycache__/x.py", ".hidden.md", "x.tmp", "name.md ", "bad:name.md", "a//b.md"]) {
    assert.throws(() => validateSkillFiles([file(bad)], 10), /skill/, `${JSON.stringify(bad)} is refused`);
  }
  assert.throws(() => validateSkillFiles([file("d1/d2/d3/d4/d5/d6/d7/d8/x.md")], 10), /deeper than/);
  // Two names one filesystem keeps apart and another folds into one, a file where a folder sits, and the caps.
  assert.throws(() => validateSkillFiles([file("Ref.md"), file("ref.md")], 10), /would land on/);
  assert.throws(() => validateSkillFiles([file("caf\u00e9.md"), file("cafe\u0301.md")], 10), /would land on/, "NFC and NFD");
  assert.throws(() => validateSkillFiles([file("foo"), file("foo/bar.md")], 10), /both a file and a folder/);
  assert.throws(() => validateSkillFiles([file("foo/bar.md"), file("foo")], 10), /would land on/);
  assert.throws(() => validateSkillFiles(Array.from({ length: IMPORT_LIMITS.skillFiles }, (_, n) => file(`f${n}.md`)), 10), /up to 49 files/);
  assert.throws(() => validateSkillFiles([file("big.md", "x".repeat(IMPORT_LIMITS.fileBytes + 1))], 10), /bigger than/);
  const heavy = Array.from({ length: 9 }, (_, n) => file(`big-${n}.md`, "x".repeat(250 * 1024)));
  assert.throws(() => validateSkillFiles(heavy, 10), /bigger than the 2 MB/, "each file under its own cap, the whole skill over the skill cap");

  // A real folder: the whole skill lands, then a write that fails halfway leaves nothing behind.
  const workspace = await folder(t);
  await mkdir(path.join(workspace, ".bot"), { recursive: true });
  const full = await writeCanonicalSkill({ workspaceRoot: workspace, parent: ".bot/skills", name: "deploy", text: "Deploy it.", files: [file("references/guide.md", "Guide.")] });
  assert.equal(full.folder, ".bot/skills/deploy");
  assert.equal(await readFile(path.join(workspace, ".bot", "skills", "deploy", "references", "guide.md"), "utf8"), "Guide.");
  if (process.platform !== "win32") assert.equal((await stat(path.join(workspace, ".bot", "skills", "deploy", "SKILL.md"))).mode & 0o111, 0, "never executable");
  // A name already taken gets a free one: `foo_bar` and `foo-bar` are the same folder, the second is `-2`.
  const second = await writeCanonicalSkill({ workspaceRoot: workspace, parent: ".bot/skills", name: "deploy", text: "Again." });
  assert.equal(second.folder, ".bot/skills/deploy-2");
  // A name no filesystem accepts fails after `SKILL.md` and one file are already written, and the rollback takes
  // the whole folder with it: the Bot never keeps half a skill.
  await assert.rejects(writeCanonicalSkill({ workspaceRoot: workspace, parent: ".bot/skills", name: "broken", text: "Broken.", files: [file("ok.md", "Ok."), file(`${"x".repeat(300)}.md`, "Too long.")] }));
  await assert.rejects(stat(path.join(workspace, ".bot", "skills", "broken")), /ENOENT/);
  assert.deepEqual(await readdir(path.join(workspace, ".bot", "skills")).then((names) => names.sort()), ["deploy", "deploy-2"], "no residue in the skills folder");
  await assert.rejects(writeCanonicalSkill({ workspaceRoot: workspace, parent: "skills", name: "deploy", text: "x" }), /A skill goes in/);
  // A path that would climb out of the skill folder is refused before anything is written.
  await assert.rejects(writeCanonicalSkill({ workspaceRoot: workspace, parent: ".bot/skills", name: "escape", text: "x", files: [file("../escape.md")] }), /can't be written at/);
  assert.deepEqual(await readdir(path.join(workspace, ".bot", "skills")).then((names) => names.sort()), ["deploy", "deploy-2"], "and leaves nothing behind either");
});

/** A workspace import target that records what the importer writes, without a Bot store. */
function recorder() {
  const created: Array<{ name: string; instructions: string; source: string }> = [];
  const memory: Array<[string, string]> = [];
  const skills: Array<[string, string, number]> = [];
  const projected: string[] = [];
  const target: WorkspaceImportTarget = {
    createBot: async ({ name, instructions, source }) => { created.push({ name, instructions, source }); return { slug: name.toLowerCase() }; },
    writeMemory: async (slug, file) => { memory.push([slug, file.name]); },
    writeSkill: async (slug, skill) => { skills.push([slug, skill.name, skill.files?.length ?? 0]); },
    afterBotImported: async (slug) => { projected.push(slug); },
  };
  return { created, memory, skills, projected, target };
}

/**
 * `~/.hermes` with a `sena` profile to import and an `alpha` profile that spends the whole import budget on
 * itself: 400 memory files (the file cap) or 20 files of 220 KiB (over the 4 MiB cap).
 */
async function starvedHome(home: string, spent: "files" | "bytes") {
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are Hermes.");
  const alpha = path.join(root, "profiles", "alpha", "memories");
  await mkdir(alpha, { recursive: true });
  const notes = spent === "files" ? IMPORT_LIMITS.files : 17;
  const text = spent === "files" ? (n: number) => `Note ${n}.` : () => "x".repeat(IMPORT_LIMITS.fileBytes);
  for (let n = 0; n < notes; n++) await writeFile(path.join(alpha, `${String(n).padStart(3, "0")}.md`), text(n));
  const sena = path.join(root, "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(sena, "memories", "MEMORY.md"), "Sena's notes.");
  for (const name of ["alpha", "beta", "gamma", "delta", "epsilon"]) {
    await put(path.join(sena, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\nSkill ${name}.`);
  }
  return root;
}

for (const spent of ["files", "bytes"] as const) {
  test(`Hermes: importing one profile isn't starved by the import budget another profile spends (${spent})`, async (t) => {
    const home = await folder(t);
    const root = await starvedHome(home, spent);
    const rec = recorder();
    const result = await importWorkspace({ source: "hermes", root, keys: ["profiles/sena"], allowedRoots: [home] }, rec.target);
    assert.deepEqual(rec.created.map((bot) => bot.name), ["sena"], "the picked profile is created");
    assert.deepEqual(rec.memory, [["sena", "MEMORY.md"]], "its memory comes along");
    assert.deepEqual(rec.skills.map(([, name]) => name).sort(), ["alpha", "beta", "delta", "epsilon", "gamma"]);
    assert.deepEqual(result.imported.map((bot) => [bot.key, bot.name, bot.instructions, bot.memory, bot.skills, bot.skippedMemory, bot.skippedSkills]),
      [["profiles/sena", "sena", true, 1, 5, 0, 0]]);
    assert.deepEqual(result.imported[0].skipped, [], "nothing from the other profile is charged to this one");
    assert.deepEqual(result.notImported, []);
    assert.deepEqual(result.failed, []);
  });
}

test("Hermes: a profile the preview limit emptied still shows up, and only a Bot with content is created", async (t) => {
  const home = await folder(t);
  const root = await starvedHome(home, "files");
  const preview = await previewHermes(root, [home]);
  assert.deepEqual(preview.bots.map((bot) => bot.key), [".", "profiles/alpha", "profiles/sena"], "a profile emptied by the limit still offers itself");
  const sena = preview.bots[2];
  assert.deepEqual([sena.instructions, sena.memory.length, sena.skills.length], ["", 0, 0]);
  assert.ok(sena.skipped.some((skip) => skip.path === "profiles/sena/SOUL.md" && skip.reason === "limit"));

  // Picked alone, it gets the whole budget and comes over complete.
  const alone = recorder();
  const one = await importWorkspace({ source: "hermes", root, keys: ["profiles/sena"], allowedRoots: [home] }, alone.target);
  assert.deepEqual(one.imported.map((bot) => [bot.key, bot.memory, bot.skills]), [["profiles/sena", 1, 5]]);

  // Picked together with the greedy profile, it can't be read: no empty Bot is made for it.
  const both = recorder();
  const result = await importWorkspace({ source: "hermes", root, keys: [".", "profiles/alpha", "profiles/sena"], allowedRoots: [home] }, both.target);
  assert.deepEqual(both.created.map((bot) => bot.name), ["Hermes", "alpha"]);
  assert.deepEqual(result.imported.map((bot) => bot.key), [".", "profiles/alpha"]);
  assert.deepEqual(result.notImported.map((bot) => [bot.key, bot.name, bot.reason]), [["profiles/sena", "sena", "limit"]]);
  assert.ok(result.notImported[0].skipped.some((skip) => skip.reason === "limit"), "the reason carries the skips behind it");
});

test("Hermes: import keys pick the home, a profile or the profiles folder, and nothing else is read", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  await put(path.join(outside, "SOUL.md"), "STOLEN SOUL");
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are the home agent.");
  await put(path.join(root, "memories", "MEMORY.md"), "Home notes.");
  await put(path.join(root, "profiles", "coder", "SOUL.md"), "You write code.");
  await put(path.join(root, "profiles", "coder", "memories", "MEMORY.md"), "Uses pnpm.");
  await put(path.join(root, "profiles", "coder", "skills", "tdd", "SKILL.md"), "Tests first.");
  await linkDir(outside, path.join(root, "profiles", "linked"));

  const onlyHome = recorder();
  const atHome = await importWorkspace({ source: "hermes", root, keys: ["."], allowedRoots: [home] }, onlyHome.target);
  assert.deepEqual(atHome.imported.map((bot) => [bot.key, bot.name, bot.memory, bot.skills]), [[".", "Hermes", 1, 0]]);
  assert.deepEqual(atHome.skipped, [], "the linked profile isn't even looked at, so it leaves no skip behind");

  const onlyCoder = recorder();
  const atCoder = await importWorkspace({ source: "hermes", root, keys: ["profiles/coder", "profiles/coder"], allowedRoots: [home] }, onlyCoder.target);
  assert.deepEqual(onlyCoder.created.map((bot) => bot.name), ["coder"], "a repeated key is imported once");
  assert.deepEqual(atCoder.imported.map((bot) => [bot.memory, bot.skills, bot.instructions]), [[1, 1, true]]);
  assert.deepEqual(atCoder.skipped, []);

  // The profiles folder itself can be the root: keys are then the profile names.
  const atProfiles = recorder();
  const inside = await importWorkspace({ source: "hermes", root: path.join(root, "profiles"), keys: ["coder"], allowedRoots: [home] }, atProfiles.target);
  assert.deepEqual(inside.imported.map((bot) => [bot.key, bot.name]), [["coder", "coder"]]);

  // A linked profile is only reported when it is the one picked.
  const linked = recorder();
  const throughLink = await importWorkspace({ source: "hermes", root, keys: ["profiles/linked"], allowedRoots: [home] }, linked.target);
  assert.deepEqual(linked.created, []);
  assert.deepEqual(throughLink.notImported.map((bot) => [bot.key, bot.name, bot.reason]), [["profiles/linked", "linked", "link"]]);
  assert.deepEqual(throughLink.notImported[0].skipped, [{ path: "profiles/linked", reason: "link" }]);
  assert.doesNotMatch(JSON.stringify(throughLink), /STOLEN SOUL/);

  // Keys that name nothing on disk read nothing and are reported, never resolved as a path.
  const stray = recorder();
  const missing = await importWorkspace({ source: "hermes", root, keys: ["profiles/ghost", "../escape", "profiles/../profiles/coder"], allowedRoots: [home] }, stray.target);
  assert.deepEqual(stray.created, []);
  assert.deepEqual(missing.imported, []);
  assert.deepEqual(missing.notImported.map((bot) => [bot.key, bot.reason]), [["profiles/ghost", "not-found"], ["../escape", "not-found"], ["profiles/../profiles/coder", "not-found"]]);
});

test("Hermes: each skip belongs to its Bot, and only eligible files count as memory or skills", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  const sena = path.join(home, ".hermes", "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(sena, "memories", "MEMORY.md"), "Notes.");
  await put(path.join(sena, "memories", "credentials.md"), SECRET);
  await put(path.join(sena, "memories", "huge.md"), "x".repeat(IMPORT_LIMITS.fileBytes + 1));
  await put(path.join(sena, "memory", "photo.png"), "not text");
  await put(path.join(sena, "skills", "weather", "SKILL.md"), "Forecast.");
  await put(path.join(sena, "skills", "heavy", "SKILL.md"), "x".repeat(IMPORT_LIMITS.fileBytes + 1));
  await linkDir(outside, path.join(sena, "skills", "linked-category"));
  const skipped = [
    "profiles/sena/memories/credentials.md:secret",
    "profiles/sena/memories/huge.md:too-large",
    "profiles/sena/memory/photo.png:unsupported",
    "profiles/sena/skills/heavy/SKILL.md:too-large",
    "profiles/sena/skills/linked-category:link",
  ].sort();

  const preview = await previewHermes(path.join(home, ".hermes"), [home]);
  const draft = preview.bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft);
  assert.deepEqual(draft.skipped.map((skip) => `${skip.path}:${skip.reason}`).sort(), skipped);
  assert.deepEqual([draft.skippedMemory, draft.skippedSkills], [1, 1], "a secret, an image and a linked category aren't memory or skills");
  assert.deepEqual(preview.skipped.map((skip) => `${skip.path}:${skip.reason}`).sort(), skipped, "once each, not once per Bot and again at the root");

  const rec = recorder();
  const result = await importWorkspace({ source: "hermes", root: path.join(home, ".hermes"), keys: ["profiles/sena"], allowedRoots: [home] }, rec.target);
  assert.deepEqual(result.imported.map((bot) => [bot.memory, bot.skills, bot.skippedMemory, bot.skippedSkills, bot.skipped.length]), [[1, 1, 1, 1, 5]]);
  assert.deepEqual(result.imported[0].skipped.map((skip) => `${skip.path}:${skip.reason}`).sort(), skipped);
  assert.deepEqual(result.notImported, []);
});

test("Hermes: an enormous skipped list is capped and says so", async (t) => {
  const home = await folder(t);
  const sena = path.join(home, ".hermes", "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(sena, "memory", "notes.md"), "Kept.");
  await mkdir(path.join(sena, "memory"), { recursive: true });
  for (let n = 0; n < IMPORT_LIMITS.skipped + 100; n++) await writeFile(path.join(sena, "memory", `photo-${n}.png`), "not text");
  // A clean profile read after the skip cap was hit is not falsely marked as truncated.
  await put(path.join(home, ".hermes", "profiles", "zeta", "SOUL.md"), "You are Zeta.");
  const preview = await previewHermes(path.join(home, ".hermes"), [home]);
  assert.equal(preview.skipped.length, IMPORT_LIMITS.skipped);
  assert.equal(preview.skippedTruncated, true);
  const draft = preview.bots.find((bot) => bot.key === "profiles/sena");
  const zeta = preview.bots.find((bot) => bot.key === "profiles/zeta");
  assert.ok(draft && zeta);
  assert.equal(draft.skipped.length, IMPORT_LIMITS.skipped);
  assert.equal(draft.skippedTruncated, true);
  assert.equal(draft.skippedMemory, 0, "images are not memory files");
  assert.equal(zeta.skippedTruncated, undefined, "a clean Bot after a truncated one keeps its own flag unset");
  const result = await importWorkspace({ source: "hermes", root: path.join(home, ".hermes"), keys: ["profiles/sena"], allowedRoots: [home] }, recorder().target);
  assert.equal(result.imported[0].skipped.length, IMPORT_LIMITS.skipped);
  assert.equal(result.imported[0].skippedTruncated, true);
  assert.equal(result.skippedTruncated, true);
});

test("Hermes: a profile emptied by the limit after the skip list is full still surfaces with accurate counts", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  const alpha = path.join(root, "profiles", "alpha");
  await mkdir(path.join(alpha, "memories"), { recursive: true });
  for (let n = 0; n < IMPORT_LIMITS.files; n++) await writeFile(path.join(alpha, "memories", `${String(n).padStart(3, "0")}.md`), `Note ${n}.`);
  for (let n = 0; n < IMPORT_LIMITS.skipped + 20; n++) await writeFile(path.join(alpha, "memories", `img-${n}.png`), "x");
  const sena = path.join(root, "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(sena, "memories", "MEMORY.md"), "Notes.");
  await put(path.join(sena, "skills", "tdd", "SKILL.md"), "Tests first.");

  const preview = await previewHermes(root, [home]);
  const draft = preview.bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft, "sena still shows up in preview even after the 500-entry skip list filled up");
  assert.equal(draft.skippedTruncated, true);
  assert.equal(draft.skippedMemory, 1);
  assert.equal(draft.skippedSkills, 1);

  const both = await importWorkspace({ source: "hermes", root, keys: ["profiles/alpha", "profiles/sena"], allowedRoots: [home] }, recorder().target);
  assert.deepEqual(both.notImported.map((bot) => [bot.key, bot.reason, bot.skippedTruncated]), [["profiles/sena", "limit", true]]);
});

test("Hermes: a file is read within the per-file size and the whole budget, whatever it does while reading", async (t) => {
  const home = await folder(t);
  const sena = path.join(home, ".hermes", "profiles", "sena");
  const soul = "You are Sena.";
  await put(path.join(sena, "SOUL.md"), soul);
  // A file of exactly the per-file cap is read whole.
  await put(path.join(sena, "memories", "a-exact.md"), "x".repeat(IMPORT_LIMITS.fileBytes));
  // Then files that fill what the budget has left, down to the last byte.
  const left = IMPORT_LIMITS.totalBytes - IMPORT_LIMITS.fileBytes - soul.length;
  for (let n = 0, room = left; room > 0; n++, room = left - n * IMPORT_LIMITS.fileBytes) {
    const size = Math.min(IMPORT_LIMITS.fileBytes, room);
    await put(path.join(sena, "memories", `b${String(n).padStart(2, "0")}.md`), "x".repeat(size));
    if (size < IMPORT_LIMITS.fileBytes) break;
  }
  await put(path.join(sena, "memories", "zz-after-budget.md"), "x");
  await put(path.join(sena, "memories", "zz-over.md"), "x".repeat(IMPORT_LIMITS.fileBytes + 1));
  const preview = await previewHermes(path.join(home, ".hermes"), [home]);
  const draft = preview.bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft);
  assert.equal(draft.memory.find((file) => file.name === "a-exact.md")?.text.length, IMPORT_LIMITS.fileBytes, "a file of exactly the cap is read whole");
  const reasons = Object.fromEntries(draft.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons["profiles/sena/memories/zz-after-budget.md"], "limit", "the file the spent budget can't take");
  assert.equal(reasons["profiles/sena/memories/zz-over.md"], "too-large", "the per-file cap comes first");
  assert.equal(draft.skippedMemory, 2);
  const read = draft.memory.reduce((total, file) => total + Buffer.byteLength(file.text), 0) + soul.length;
  assert.ok(read <= IMPORT_LIMITS.totalBytes, `read ${read} bytes, within the ${IMPORT_LIMITS.totalBytes} budget`);
});

test("Hermes: a Bot that can't be saved leaves the others imported", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  const created: string[] = [];
  const result = await importWorkspace({ source: "hermes", root, keys: [".", "profiles/coder", "profiles/writer"], allowedRoots: [home] }, {
    createBot: async ({ name }) => {
      if (name === "coder") throw Object.assign(new Error("A Bot with that name already exists."), { status: 409 });
      created.push(name);
      return { slug: name.toLowerCase() };
    },
    writeMemory: async () => {},
    writeSkill: async () => {},
  });
  assert.deepEqual(created, ["Hermes", "Quill"]);
  assert.deepEqual(result.imported.map((bot) => bot.key), [".", "profiles/writer"]);
  assert.deepEqual(result.failed.map((bot) => [bot.key, bot.name, bot.slug, bot.error]), [["profiles/coder", "coder", undefined, "A Bot with that name already exists."]]);

  const half = await importWorkspace({ source: "hermes", root, keys: [".", "profiles/coder"], allowedRoots: [home] }, {
    createBot: async ({ name }) => ({ slug: name.toLowerCase() }),
    writeMemory: async (slug) => { if (slug === "coder") throw new Error("ENOSPC: no space left on device"); },
    writeSkill: async () => {},
  });
  assert.deepEqual(half.imported.map((bot) => bot.key), ["."], "what was written before the failure stays imported");
  assert.deepEqual(half.failed.map((bot) => [bot.key, bot.slug, bot.error]), [["profiles/coder", "coder", "Couldn't save all files for this Bot."]]);

  // A Bot that can't be projected is reported the same way: it exists, but its skills aren't where its harnesses read.
  const unprojected = await importWorkspace({ source: "hermes", root, keys: [".", "profiles/coder"], allowedRoots: [home] }, {
    createBot: async ({ name }) => ({ slug: name.toLowerCase() }),
    writeMemory: async () => {},
    writeSkill: async () => {},
    afterBotImported: async (slug) => { if (slug === "coder") throw new Error("EBUSY: resource busy or locked"); },
  });
  assert.deepEqual(unprojected.imported.map((bot) => bot.key), ["."]);
  assert.deepEqual(unprojected.failed.map((bot) => [bot.key, bot.slug, bot.error]), [["profiles/coder", "coder", "Couldn't save all files for this Bot."]]);
});

test("workspace import route only takes a sane list of keys", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are Hermes.");
  await put(path.join(root, "profiles", "coder", "SOUL.md"), "You write code.");
  const post = async (value: unknown) => {
    const answers: Array<{ status: number; body: Record<string, unknown> }> = [];
    const routes = createImportRoutes({
      rpc: {} as never,
      mcpNames: async () => [],
      saveMcp: async () => ({}),
      adoptSession: async () => ({ slug: "adopted" }),
      workspace: recorder().target,
      allowedRoots: [home],
      send: (_res, status, body) => { answers.push({ status, body: body as Record<string, unknown> }); },
      readBody: async () => value,
      requireJson: () => {},
    });
    assert.ok(await routes.handle({ method: "POST" } as never, {} as never, new URL("http://gateway.test/api/import/workspace")));
    return answers[0];
  };
  assert.deepEqual(await post({ source: "hermes", root, keys: [] }), { status: 400, body: { error: "Choose at least one Bot to import." } });
  assert.deepEqual(await post({ source: "hermes", root }), { status: 400, body: { error: "Choose at least one Bot to import." } });
  const tooMany = await post({ source: "hermes", root, keys: Array.from({ length: IMPORT_LIMITS.bots + 1 }, (_, n) => `profiles/p${n}`) });
  assert.equal(tooMany.status, 400);
  assert.match(String(tooMany.body.error), /up to 50 Bots/);
  for (const keys of [[".", 42], [".", ""], [".", "x".repeat(201)], [".", "  "]]) {
    const answer = await post({ source: "hermes", root, keys });
    assert.equal(answer.status, 400, `rejects ${JSON.stringify(keys)}`);
  }
  assert.equal((await post({ source: "vercel", root, keys: ["."] })).status, 400);
  const ok = await post({ source: "hermes", root, keys: [".", "profiles/coder", "."] });
  assert.equal(ok.status, 200);
  assert.deepEqual((ok.body.imported as Array<{ key: string }>).map((bot) => bot.key), [".", "profiles/coder"], "a repeated key is imported once");
});

test("the workspace preview route sends the paths of a skill's files, never their text", async (t) => {
  const home = await folder(t);
  const root = await skillFolderHome(home);
  const answers: Array<{ status: number; body: Record<string, unknown> }> = [];
  const routes = createImportRoutes({
    rpc: {} as never,
    mcpNames: async () => [],
    saveMcp: async () => ({}),
    adoptSession: async () => ({ slug: "adopted" }),
    workspace: recorder().target,
    allowedRoots: [home],
    send: (_res, status, body) => { answers.push({ status, body: body as Record<string, unknown> }); },
    readBody: async () => ({ source: "hermes", root }),
    requireJson: () => {},
  });
  assert.ok(await routes.handle({ method: "POST" } as never, {} as never, new URL("http://gateway.test/api/import/workspace/preview")));
  const body = answers[0];
  assert.equal(body.status, 200);
  const preview = body.body.preview as { bots: Array<{ skillFiles: number; skills: Array<{ name: string; files?: Array<{ path: string }> }> }> };
  const [bot] = preview.bots;
  assert.equal(bot.skillFiles, 4);
  assert.deepEqual(bot.skills[0].files?.map((file) => file.path).sort(), Object.keys(SKILL_FILES).sort(), "the browser gets the paths");
  // The import reads the disk again, so the megabytes of a skill's scripts never travel to the browser.
  assert.doesNotMatch(JSON.stringify(body.body), /print\(|Step one|Deploy it/, "and never the text of any file");
});

test("secret-looking file names are recognised", () => {
  for (const name of [".env", ".env.local", "prod.env", "auth.json", "state.db", "state.db-wal", "credentials", "credentials.json", "id.pem", "deploy.key", "cache.sqlite", "x.sqlite3"]) {
    assert.ok(isSecretFileName(name), name);
  }
  for (const name of ["MEMORY.md", "USER.md", "SOUL.md", "notes.txt", "keyboard.md", "environment.md"]) assert.ok(!isSecretFileName(name), name);
});

test("names and file names from other workspaces are made safe", () => {
  assert.equal(nameFromIdentity("# Nova\nA helper.", "fallback"), "Nova");
  assert.equal(nameFromIdentity("Name: Bolt", "fallback"), "Bolt");
  assert.equal(nameFromIdentity(null, "fallback"), "fallback");
  assert.equal(safeFileName("../../etc/passwd", ".md"), "passwd.md");
  assert.equal(safeFileName("..\\..\\boot.ini", ".md"), "boot.ini.md");
  assert.equal(safeFileName(".hidden.md", ".md"), "hidden.md");
  assert.equal(safeFileName("weather", ""), "weather");
});

// ---------- Workspace selection: choosing what to import (keys, selections, bounded preview) ----------

/** The key a file must have, computed here the way the importer does, so the format is pinned by a test. */
const expectedKey = (kind: "skill" | "memory", relativePath: string) =>
  `${kind === "skill" ? "s" : "m"}_${createHash("sha256").update(`${kind}\u0000${relativePath}`).digest("base64url")}`;

/** A small gateway stand-in whose body is whatever the test sets last. */
function testRoutes(home: string, workspace: WorkspaceImportTarget = recorder().target) {
  let current: unknown = {};
  const answers: Array<{ status: number; body: Record<string, unknown> }> = [];
  const routes = createImportRoutes({
    rpc: {} as never, mcpNames: async () => [], saveMcp: async () => ({}), adoptSession: async () => ({ slug: "adopted" }),
    workspace, allowedRoots: [home],
    send: (_res, status, body) => { answers.push({ status, body: body as Record<string, unknown> }); },
    readBody: async () => current, requireJson: () => {},
  });
  const post = async (path: string, body: unknown) => {
    current = body;
    answers.length = 0;
    assert.ok(await routes.handle({ method: "POST" } as never, {} as never, new URL(`http://gateway.test${path}`)));
    return answers[0];
  };
  return { post };
}

/** The same routes, reading the body the way the gateway does: bytes first, JSON after. */
function httpRoutes(home: string, workspace: WorkspaceImportTarget) {
  const answers: Array<{ status: number; body: Record<string, unknown> }> = [];
  const routes = createImportRoutes({
    rpc: {} as never, mcpNames: async () => [], saveMcp: async () => ({}), adoptSession: async () => ({ slug: "adopted" }),
    workspace, allowedRoots: [home],
    send: (_res, status, body) => { answers.push({ status, body: body as Record<string, unknown> }); },
    readBody, requireJson,
  });
  const post = async (path: string, raw: string) => {
    answers.length = 0;
    const req = { method: "POST", headers: { "content-type": "application/json" }, async *[Symbol.asyncIterator]() { yield Buffer.from(raw); } };
    assert.ok(await routes.handle(req as never, {} as never, new URL(`http://gateway.test${path}`)));
    return answers[0];
  };
  return { post };
}

test("workspace selection: keys are opaque 45-character hashes of a path inside the Bot, the same on Hermes and OpenClaw", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  const preview = await previewHermes(root, [home]);
  for (const bot of preview.bots) {
    for (const skill of bot.skills) assert.match(skill.key, /^s_[A-Za-z0-9_-]{43}$/, `skill key ${skill.key} is 45 characters`);
    for (const memory of bot.memory) assert.match(memory.key, /^m_[A-Za-z0-9_-]{43}$/, `memory key ${memory.key} is 45 characters`);
  }
  const main = preview.bots.find((bot) => bot.key === ".")!;
  const key = (items: Array<{ name: string; key: string }>, name: string) => items.find((item) => item.name === name)!.key;
  assert.equal(key(main.skills, "sdlc-review"), expectedKey("skill", "skills/devops/sdlc-review/SKILL.md"), "a category skill hashes its path from the Bot");
  assert.equal(key(main.skills, "research-notes"), expectedKey("skill", "skills/research/notes/SKILL.md"));
  assert.equal(key(main.skills, "quick"), expectedKey("skill", "skills/quick.md"), "a loose skill hashes its own file");
  assert.equal(key(main.memory, "MEMORY.md"), expectedKey("memory", "memories/MEMORY.md"));
  assert.equal(key(main.memory, "2026-12-01.md"), expectedKey("memory", "memory/2026-12-01.md"));
  assert.equal(key(main.memory, "USER-root.md"), expectedKey("memory", "USER.md"), "a copy keeps the key of the path it came from");
  const coder = preview.bots.find((bot) => bot.key === "profiles/coder")!;
  assert.equal(key(coder.skills, "tdd"), expectedKey("skill", "skills/software-development/tdd/SKILL.md"));

  // Reading one Bot alone doesn't move a key: a selection made from the wide preview still matches.
  const alone = await previewHermes(root, [home], { keys: ["."] });
  assert.deepEqual(botOf(alone, ".").skills.map((skill) => skill.key), main.skills.map((skill) => skill.key));
  const again = await previewHermes(root, [home]);
  assert.deepEqual(botOf(again, "profiles/coder").memory.map((file) => file.key), coder.memory.map((file) => file.key));

  // OpenClaw hashes paths from the workspace the same way.
  const clawRoot = path.join(home, ".openclaw", "workspace");
  await put(path.join(clawRoot, "SOUL.md"), "Be kind.");
  await put(path.join(clawRoot, "MEMORY.md"), "Notes.");
  await put(path.join(clawRoot, "memory", "2026-12-01.md"), "Daily.");
  await put(path.join(clawRoot, "skills", "weather", "SKILL.md"), "Forecast.");
  const claw = (await previewOpenClaw(clawRoot, [home])).bots[0];
  assert.equal(claw.skills[0].key, expectedKey("skill", "skills/weather/SKILL.md"));
  assert.deepEqual(claw.memory.map((file) => file.key), [expectedKey("memory", "MEMORY.md"), expectedKey("memory", "memory/2026-12-01.md")]);
});

function botOf<T extends { key: string }>(preview: { bots: T[] }, key: string): T {
  const found = preview.bots.find((bot) => bot.key === key);
  assert.ok(found, `a Bot ${key}`);
  return found as T;
}

test("workspace selection: a Bot keeps everything, all but a few, or only a few, and no choice at all keeps it all", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  const preview = await previewHermes(root, [home]);
  const main = botOf(preview, ".");
  const skill = (name: string) => main.skills.find((entry) => entry.name === name)!.key;
  const memory = (name: string) => main.memory.find((entry) => entry.name === name)!.key;
  const run = async (selections?: BotSelection[]) => {
    const rec = recorder();
    const result = await importWorkspace({ source: "hermes", root, keys: [".", "profiles/coder"], allowedRoots: [home], ...(selections ? { selections } : {}) }, rec.target);
    return { rec, result };
  };

  // No `selections` at all: exactly what the importer did before.
  const everything = await run();
  assert.deepEqual(everything.result.imported.map((bot) => [bot.key, bot.memory, bot.skills]), [[".", 4, 5], ["profiles/coder", 1, 1]]);
  assert.deepEqual(everything.result.notImported, []);
  assert.equal(everything.result.imported[0].excludedSkills, undefined, "nothing is reported as left out when nothing was");

  // Everything except one skill and one memory file.
  const allBut = await run([
    { botKey: ".", skills: { mode: "all", exclude: [skill("weather")] }, memory: { mode: "all", exclude: [memory("USER-root.md")] } },
    { botKey: "profiles/coder", skills: { mode: "all", exclude: [] } },
  ]);
  assert.deepEqual(allBut.rec.skills.map(([, name]) => name).sort(), ["notes", "quick", "research-notes", "sdlc-review", "tdd"]);
  assert.deepEqual(allBut.rec.memory.map(([, name]) => name), ["MEMORY.md", "USER.md", "2026-12-01.md", "USER-memory.md", "MEMORY.md"]);
  assert.deepEqual(allBut.result.imported.map((bot) => [bot.excludedSkills, bot.excludedMemory]), [[1, 1], [undefined, undefined]]);
  assert.deepEqual(allBut.result.imported[0].skipped.filter((skip) => /weather|USER/.test(skip.path)), [], "leaving something out is not a skip");
  assert.deepEqual([allBut.result.imported[0].skippedSkills, allBut.result.imported[0].skippedMemory], [0, 0]);

  // Only two entries of the default agent, and only one of the profile.
  const only = await run([
    { botKey: ".", skills: { mode: "only", include: [skill("weather"), skill("quick")] }, memory: { mode: "only", include: [memory("MEMORY.md")] } },
    { botKey: "profiles/coder", skills: { mode: "only", include: [] } },
  ]);
  assert.deepEqual(only.result.imported.map((bot) => [bot.key, bot.memory, bot.skills]), [[".", 1, 2], ["profiles/coder", 1, 0]]);
  assert.deepEqual(only.result.imported[0].skipped.filter((skip) => skip.reason === "limit" || /weather|quick\.md/.test(skip.path)), []);

  // An empty `only` list keeps nothing: a Bot with instructions still comes over, with them alone.
  const none = await run([
    { botKey: ".", skills: { mode: "only", include: [] }, memory: { mode: "only", include: [] } },
    { botKey: "profiles/coder", skills: { mode: "only", include: [] }, memory: { mode: "only", include: [] } },
  ]);
  assert.deepEqual(none.result.imported.map((bot) => [bot.key, bot.instructions, bot.memory, bot.skills, bot.excludedSkills, bot.excludedMemory]),
    [[".", true, 0, 0, 5, 6], ["profiles/coder", true, 0, 0, 1, 1]], "both have instructions, so both come over as themselves");
  assert.deepEqual(none.result.notImported, []);
});

/** A profile where 390 memory files and a 49-file skill spend nearly the whole budget, before a small skill. */
async function crowdedProfile(home: string) {
  const root = path.join(home, ".hermes");
  const sena = path.join(root, "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await mkdir(path.join(sena, "memories"), { recursive: true });
  for (let n = 0; n < 390; n++) await writeFile(path.join(sena, "memories", `${String(n).padStart(3, "0")}.md`), `Note ${n}.`);
  const big = path.join(sena, "skills", "big");
  await put(path.join(big, "SKILL.md"), "---\nname: big\n---\nBig skill.");
  await mkdir(path.join(big, "references"), { recursive: true });
  for (let n = 0; n < IMPORT_LIMITS.skillFiles - 1; n++) await writeFile(path.join(big, "references", `f${String(n).padStart(2, "0")}.md`), `Support ${n}.`);
  await put(path.join(sena, "skills", "small", "SKILL.md"), "---\nname: small\n---\nSmall skill.");
  await put(path.join(sena, "skills", "small", "references", "guide.md"), "Guide.");
  return root;
}

test("workspace selection: choosing a few entries of a crowded profile spends the budget on those, and only those", async (t) => {
  const home = await folder(t);
  const root = await crowdedProfile(home);
  const preview = await previewHermes(root, [home], { keys: ["profiles/sena"] });
  const sena = botOf(preview, "profiles/sena");
  const big = sena.skills.find((entry) => entry.name === "big")!;
  const small = sena.skills.find((entry) => entry.name === "small")!;
  assert.ok(sena.memory.length === 390);
  const chosenMemory = sena.memory[7];

  // Everything: the small skill's support files arrive after the big one has spent what is left.
  const all = recorder();
  const allResult = await importWorkspace({ source: "hermes", root, keys: ["profiles/sena"], allowedRoots: [home] }, all.target);
  // Soul, 390 memory files and the two SKILL.md files come first; the big skill gets whatever is left and the
  // small skill, read after it, gets nothing.
  const roomLeft = IMPORT_LIMITS.files - (1 + 390 + 2);
  assert.deepEqual(all.skills.map(([, name, files]) => [name, files]), [["big", roomLeft], ["small", 0]], "the budget ends inside the big skill");
  assert.ok(allResult.imported[0].skippedSkillFiles > 0);

  // A few chosen entries: the big skill is never read and never walked, so the small one comes over whole.
  const picked = recorder();
  const result = await importWorkspace({
    source: "hermes", root, keys: ["profiles/sena"], allowedRoots: [home],
    selections: [{
      botKey: "profiles/sena",
      skills: { mode: "only", include: [small.key] },
      memory: { mode: "only", include: [chosenMemory.key] },
    }],
  }, picked.target);
  assert.deepEqual(picked.created.map((bot) => bot.name), ["sena"]);
  assert.deepEqual(picked.memory, [["sena", chosenMemory.name]], "only the chosen memory file was read");
  assert.deepEqual(picked.skills, [["sena", "small", 1]], "only the chosen skill, with its own file");
  assert.deepEqual([result.imported[0].memory, result.imported[0].skills, result.imported[0].skillFiles], [1, 1, 1]);
  assert.deepEqual([result.imported[0].skippedSkillFiles, result.imported[0].skippedSkills, result.imported[0].skippedMemory], [0, 0, 0]);
  assert.deepEqual(result.imported[0].skipped, [], "nothing was skipped: the rest was simply not chosen");
  assert.deepEqual([result.imported[0].excludedSkills, result.imported[0].excludedMemory], [1, 389]);
  assert.equal(big.key, sena.skills.find((entry) => entry.key === big.key)!.key, "the key it was chosen by never changed");
});

test("workspace selection: a preview cut short says which part of which Bot is missing, and reading that Bot alone brings it all", async (t) => {
  const home = await folder(t);
  const root = await starvedHome(home, "files");
  const preview = await previewHermes(root, [home]);
  const alpha = botOf(preview, "profiles/alpha");
  const sena = botOf(preview, "profiles/sena");
  assert.deepEqual(alpha.incomplete, { memory: true }, "only the part that hit the limit is flagged");
  assert.deepEqual(sena.incomplete, { bot: true, skills: true, memory: true }, "its soul, memory and skills were all left behind the limit");

  // The same check as the dialog sees it, through the route.
  const { post } = testRoutes(home);
  const answer = await post("/api/import/workspace/preview", { source: "hermes", root });
  assert.equal(answer.status, 200);
  const body = answer.body.preview as { bots: Array<{ key: string; incomplete?: unknown }> };
  assert.deepEqual(body.bots.find((bot) => bot.key === "profiles/sena")?.incomplete, { bot: true, skills: true, memory: true });

  const alone = await previewHermes(root, [home], { keys: ["profiles/sena"] });
  assert.equal(botOf(alone, "profiles/sena").incomplete, undefined, "picked alone it gets the whole budget");
  assert.deepEqual([botOf(alone, "profiles/sena").memory.length, botOf(alone, "profiles/sena").skills.length], [1, 5]);
  const rec = recorder();
  const result = await importWorkspace({ source: "hermes", root, keys: ["profiles/sena"], allowedRoots: [home] }, rec.target);
  assert.deepEqual(result.imported.map((bot) => [bot.memory, bot.skills]), [[1, 5]]);

  // The preview route's optional keys re-examine one Bot and leave the rest out of the answer.
  const one = await post("/api/import/workspace/preview", { source: "hermes", root, keys: ["profiles/sena"] });
  assert.deepEqual((one.body.preview as { bots: Array<{ key: string }> }).bots.map((bot) => bot.key), ["profiles/sena"]);
});

test("workspace selection: identical Hermes memory copies share one row and all of its keys; different copies keep their own", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are Hermes.");
  await put(path.join(root, "memories", "MEMORY.md"), "Deploys go out on Tuesdays.");
  await put(path.join(root, "MEMORY.md"), "Deploys go out on Tuesdays.");
  await put(path.join(root, "memories", "USER.md"), "Prefers metric units.");
  await put(path.join(root, "USER.md"), "Old preferences: imperial units.");
  await put(path.join(root, "memory", "USER.md"), "Old preferences: imperial units.");
  const preview = await previewHermes(root, [home]);
  const draft = botOf(preview, ".");
  const memory = draft.memory.find((file) => file.name === "MEMORY.md")!;
  assert.deepEqual(memory.keys, [expectedKey("memory", "memories/MEMORY.md"), expectedKey("memory", "MEMORY.md")], "one row groups both copies");
  assert.deepEqual(memory.keys, [memory.key, ...(memory.keys ?? []).slice(1)]);
  const user = draft.memory.find((file) => file.name === "USER.md")!;
  assert.equal(user.keys, undefined, "copies whose text differs are their own rows");
  const legacy = draft.memory.find((file) => file.name === "USER-root.md")!;
  assert.deepEqual(legacy.keys, [expectedKey("memory", "USER.md"), expectedKey("memory", "memory/USER.md")], "the two old copies with the same text share a row");

  // Unchecking the grouped row excludes every key it was found under: neither copy comes back.
  const both = recorder();
  const none = await importWorkspace({
    source: "hermes", root, keys: ["."], allowedRoots: [home],
    selections: [{ botKey: ".", memory: { mode: "all", exclude: memory.keys! } }],
  }, both.target);
  assert.deepEqual(both.memory.map(([, name]) => name), ["USER.md", "USER-root.md"]);
  assert.deepEqual([none.imported[0].excludedMemory, none.imported[0].skipped], [2, []]);

  // One key of the pair leaves the other copy in, which is why the row sends them together.
  const one = recorder();
  await importWorkspace({
    source: "hermes", root, keys: ["."], allowedRoots: [home],
    selections: [{ botKey: ".", memory: { mode: "all", exclude: [memory.key] } }],
  }, one.target);
  assert.equal(one.memory.length, 3);
  assert.ok(one.memory.some(([, name]) => name === "MEMORY.md"), "the copy the selection didn't name is still imported");
});

test("workspace selection: a Bot emptied of everything is kept for its instructions, and refused as nothing-selected without them", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  await put(path.join(root, "profiles", "voice", "SOUL.md"), "You are Voice.");
  await put(path.join(root, "profiles", "voice", "memories", "MEMORY.md"), "Notes.");
  await put(path.join(root, "profiles", "voice", "skills", "weather", "SKILL.md"), "Forecast.");
  await put(path.join(root, "profiles", "bare", "memories", "MEMORY.md"), "Bare notes.");
  await put(path.join(root, "profiles", "bare", "skills", "weather", "SKILL.md"), "Forecast.");
  const rec = recorder();
  const result = await importWorkspace({
    source: "hermes", root, keys: ["profiles/voice", "profiles/bare"], allowedRoots: [home],
    selections: [
      { botKey: "profiles/voice", skills: { mode: "only", include: [] }, memory: { mode: "only", include: [] } },
      { botKey: "profiles/bare", skills: { mode: "only", include: [] }, memory: { mode: "only", include: [] } },
    ],
  }, rec.target);
  assert.deepEqual(rec.created.map((bot) => bot.name), ["voice"], "only the Bot with a soul is created");
  assert.deepEqual(result.imported.map((bot) => [bot.key, bot.instructions, bot.memory, bot.skills]), [["profiles/voice", true, 0, 0]]);
  assert.deepEqual(result.notImported.map((bot) => [bot.key, bot.reason]), [["profiles/bare", "nothing-selected"]]);
  assert.deepEqual(result.notImported[0].skipped, [], "the user's choice is not a skip");
  const folders = await readdir(path.join(root, "profiles"));
  assert.ok(folders.includes("bare"), "the Hermes profile is untouched: nothing was created for it");
});

test("workspace selection: a content choice that no longer matches the disk answers 409 before any Bot is created", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  const rec = recorder();
  const { post } = testRoutes(home, rec.target);
  const stale = expectedKey("skill", "skills/weather/SKILL.md");
  await rm(path.join(root, "skills", "weather"), { recursive: true, force: true });
  const answer = await post("/api/import/workspace", {
    source: "hermes", root, keys: [".", "profiles/coder"],
    selections: [
      { botKey: ".", skills: { mode: "only", include: [stale] } },
      { botKey: "profiles/coder", skills: { mode: "all", exclude: [] } },
    ],
  });
  assert.equal(answer.status, 409);
  assert.match(String(answer.body.error), /out of date/);
  assert.deepEqual(rec.created, [], "not even the Bot whose content was still valid was made");

  // A memory file deleted between the preview and the import is caught the same way.
  const staleMemory = expectedKey("memory", "memories/MEMORY.md");
  await rm(path.join(root, "memories", "MEMORY.md"), { force: true });
  await put(path.join(root, "skills", "weather", "SKILL.md"), "Forecast."); // the skill is back; the memory is not
  const second = await post("/api/import/workspace", {
    source: "hermes", root, keys: ["."],
    selections: [{ botKey: ".", memory: { mode: "all", exclude: [staleMemory] } }],
  });
  assert.equal(second.status, 409);
});

test("workspace selection: the preview route sends a bounded, sanitized fragment of memory and never the bodies", async (t) => {
  const home = await folder(t);
  const sena = path.join(home, ".hermes", "profiles", "sena");
  const soul = `# Sena\n${"soul ".repeat(600)}END-OF-SOUL`;
  const long = `# Memory\n${"line of memory ".repeat(400)}\u202eREVERSED\u0001\u001b[31mEND-OF-MEMORY`;
  await put(path.join(sena, "SOUL.md"), soul);
  await put(path.join(sena, "memories", "MEMORY.md"), long);
  for (let n = 0; n < 280; n++) {
    await put(path.join(sena, "memories", `note-${String(n).padStart(3, "0")}.md`), `note ${n} ${"x".repeat(4096)}`);
  }
  await put(path.join(sena, "skills", "deploy", "SKILL.md"), "---\nname: Deploy it\ndescription: Ships the thing, safely and quickly.\n---\nSECRET SKILL BODY");
  await put(path.join(sena, "skills", "deploy", "references", "guide.md"), "GUIDE BODY");
  await put(path.join(sena, "skills", "deploy", "scripts", "run.sh"), "SCRIPT BODY");
  const { post } = testRoutes(home);
  const answer = await post("/api/import/workspace/preview", { source: "hermes", root: path.join(home, ".hermes") });
  assert.equal(answer.status, 200);
  const preview = answer.body.preview as {
    bots: Array<{
      instructions: string; instructionsTruncated?: boolean; memory: Array<{ key: string; keys?: string[]; name: string; preview: string; truncated: boolean; bytes: number }>;
      skills: Array<{ key: string; name: string; description: string; supportFileCount: number; files?: Array<{ path: string }> }>;
    }>;
    previewCapReached?: boolean;
  };
  const bot = preview.bots[0];
  assert.equal(bot.memory.length, 281);
  const memory = bot.memory.find((item) => item.name === "MEMORY.md")!;
  assert.equal(Array.from(memory.preview).length <= PREVIEW_LIMITS.memoryChars, true);
  assert.equal(memory.truncated, true);
  assert.equal(memory.bytes, Buffer.byteLength(long));
  assert.doesNotMatch(memory.preview, /END-OF-MEMORY/u, "the rest of the file stays on disk");
  assert.doesNotMatch(memory.preview, /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u202a-\u202e]/u, "controls and bidi characters are sanitized on screen");
  assert.equal(bot.instructions.length, PREVIEW_LIMITS.instructionsChars);
  assert.equal(bot.instructionsTruncated, true);
  assert.doesNotMatch(JSON.stringify(answer.body), /END-OF-SOUL/, "the whole instructions never travel either");

  const skill = bot.skills[0];
  assert.equal(skill.name, "Deploy it", "the visible name comes from the skill's frontmatter");
  assert.equal(skill.description, "Ships the thing, safely and quickly.");
  assert.equal(skill.supportFileCount, 2);
  assert.deepEqual(skill.files?.map((file) => file.path).sort(), ["references/guide.md", "scripts/run.sh"]);
  assert.doesNotMatch(JSON.stringify(answer.body), /SECRET SKILL BODY|GUIDE BODY|SCRIPT BODY/, "no skill text reaches the browser");

  assert.equal(preview.previewCapReached, true, "281 previews add up past the 256 KiB the answer may carry");
  const empty = bot.memory.filter((item) => item.preview === "");
  assert.ok(empty.length > 0);
  assert.ok(empty.every((item) => item.truncated), "a preview past the cap says it was cut");
});

test("workspace selection: a skill with a long or absent frontmatter still gets a short, safe row", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are Hermes.");
  await put(path.join(root, "skills", "long", "SKILL.md"), `---\nname: ${"n".repeat(400)}\ndescription: ${"d".repeat(1000)}\n---\nBody.`);
  await put(path.join(root, "skills", "plain", "SKILL.md"), "---\nname: [not, a, string]\n---\nBody.");
  await put(path.join(root, "skills", "absent", "SKILL.md"), "No frontmatter at all.");
  const { post } = testRoutes(home);
  const answer = await post("/api/import/workspace/preview", { source: "hermes", root });
  const skills = (answer.body.preview as { bots: Array<{ skills: Array<{ name: string; description: string }> }> }).bots[0].skills;
  const byName = Object.fromEntries(skills.map((skill) => [skill.name, skill.description]));
  assert.equal(Array.from(Object.keys(byName)[0]).length <= PREVIEW_LIMITS.skillNameChars, true);
  assert.equal(skills.find((skill) => skill.name === "plat") ?? skills.find((skill) => skill.description === ""), skills.find((skill) => !skill.description), "a missing description stays empty");
  assert.equal(skills.find((skill) => skill.name === "absent")?.description, "");
  const longRow = skills.find((skill) => skill.name.startsWith("nnn"))!;
  assert.equal(Array.from(longRow.name).length <= PREVIEW_LIMITS.skillNameChars, true);
  assert.equal(Array.from(longRow.description).length <= PREVIEW_LIMITS.skillDescriptionChars, true);
});

test("workspace selection: the import route takes a 192 KiB body and refuses choices it can't trust", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are Hermes.");
  const created: string[] = [];
  const target: WorkspaceImportTarget = {
    createBot: async ({ name }) => { created.push(name); return { slug: name.toLowerCase() }; },
    writeMemory: async () => {}, writeSkill: async () => {},
  };
  const { post } = httpRoutes(home, target);
  // The body limit is read before parsing: more than the old 16 KiB is fine, more than 192 KiB is not.
  const padded = await post("/api/import/workspace", JSON.stringify({ source: "hermes", root, keys: ["."], padding: "x".repeat(60 * 1024) }));
  assert.equal(padded.status, 200);
  assert.deepEqual(created, ["Hermes"]);
  const huge = await post("/api/import/workspace", JSON.stringify({ source: "hermes", root, keys: ["."], padding: "x".repeat(192 * 1024) }));
  assert.equal(huge.status, 413, "a body past 192 KiB never reaches the importer");

  const routes = testRoutes(home, target);
  const skill = `s_${"a".repeat(43)}`;
  const memory = `m_${"b".repeat(43)}`;
  const send = (body: Record<string, unknown>) => routes.post("/api/import/workspace", { source: "hermes", root, keys: ["."], ...body });

  assert.equal((await send({ selections: [{ botKey: ".", skills: { mode: "only", include: [`s_${"a".repeat(42)}`] } }] })).status, 400, "a key that isn't one is refused");
  assert.equal((await send({ selections: [{ botKey: ".", memory: { mode: "all", exclude: [skill] } }] })).status, 400, "a skill key isn't a memory key");
  assert.equal((await send({ selections: [{ botKey: ".", skills: { mode: "all", exclude: [skill] } }, { botKey: ".", memory: { mode: "only", include: [] } }] })).status, 400, "one choice per Bot");
  assert.equal((await send({ selections: [{ botKey: "profiles/ghost", skills: { mode: "only", include: [] } }] })).status, 400, "a choice for a Bot that wasn't picked");
  assert.equal((await send({ selections: [{ botKey: ".", skills: { mode: "only", include: Array.from({ length: 401 }, () => skill) } }] })).status, 400, "no more than 400 skill keys");
  assert.equal((await send({ selections: Array.from({ length: 51 }, () => ({ botKey: ".", memory: { mode: "only", include: [memory] } })) })).status, 400, "no more than 50 Bots in a selection");
  assert.equal((await send({ keys: Array.from({ length: 51 }, () => ".") })).status, 400, "50 keys are counted before deduping");
  assert.equal((await routes.post("/api/import/workspace", { source: "hermes", root: `/${"x".repeat(4096)}`, keys: ["."] })).status, 400, "a folder path past 4096 characters is refused");
  assert.equal((await send({ selections: [{ botKey: ".", skills: { mode: "only", include: Array.from({ length: 400 }, (_, n) => `s_${String(n).padStart(43, "a")}`) } }] })).status, 409, "400 keys pass validation and only then turn out not to match the disk");
});

test("workspace selection: an excluded direct skill is never descended into as a category folder, and symlinked SKILL.md is never treated as discovered", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  const outside = await folder(t);
  await put(path.join(outside, "secret.md"), "Outside.");
  await put(path.join(root, "SOUL.md"), "You are Hermes.");
  await put(path.join(root, "skills/kept/SKILL.md"), "# Kept");
  await put(path.join(root, "skills/heavy/SKILL.md"), "# Heavy");
  await put(path.join(root, "skills/heavy/references/SKILL.md"), "# Nested inside excluded skill");
  try { await symlink(outside, path.join(root, "skills/heavy/linked-dir"), process.platform === "win32" ? "junction" : "dir"); }
  catch { /* skip symlink assertion if platform forbids symlinks */ }

  const before = await previewHermes(root, [home]);
  const heavyKey = before.bots[0].skills.find((skill) => skill.name === "heavy")!.key;
  const written: string[] = [];
  const target: WorkspaceImportTarget = {
    createBot: async () => ({ slug: "hermes" }),
    writeMemory: async () => {},
    writeSkill: async (_slug, skill) => { written.push(skill.name); },
  };
  const result = await importWorkspace(
    { source: "hermes", root, keys: ["."], allowedRoots: [home], selections: [{ botKey: ".", skills: { mode: "all", exclude: [heavyKey] } }] },
    target,
  );
  assert.deepEqual(written, ["kept"], "excluded direct skill's subfolders are never scanned as category skills");
  assert.equal(result.imported[0].skipped.length, 0, "excluded skill's symlinked subfolder produces zero skips");
  assert.equal(result.imported[0].excludedSkills, 1);

  // Replacing heavy/SKILL.md with a symlink makes the old key fail with 409 instead of passing lstat as a regular file.
  await rm(path.join(root, "skills/heavy/SKILL.md"));
  try { await symlink(path.join(outside, "secret.md"), path.join(root, "skills/heavy/SKILL.md")); }
  catch { return t.skip("links need extra privileges here"); }
  await assert.rejects(
    importWorkspace(
      { source: "hermes", root, keys: ["."], allowedRoots: [home], selections: [{ botKey: ".", skills: { mode: "all", exclude: [heavyKey] } }] },
      target,
    ),
    (error: Error & { status?: number }) => error.status === 409,
  );
});

test("workspace selection: preview sanitizes instructions, bot names, skill metadata and zero-width characters", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "Safe \u202eoverride\u200b and\x07 bell\u{e0001} text");
  await put(path.join(root, "IDENTITY.md"), "Name: \u202eBot\u200cName");
  await put(path.join(root, "skills/clean/SKILL.md"), "---\nname: Clean\u202eSkill\u200b\ndescription: Desc\u2060\u202e\x07text\n---\n# Body");
  const { post } = testRoutes(home);
  const answer = await post("/api/import/workspace/preview", { source: "hermes", root });
  assert.equal(answer.status, 200);
  const bot = (answer.body.preview as { bots: Array<{ name: string; instructions: string; skills: Array<{ name: string; description: string }> }> }).bots[0];
  assert.equal(bot.name, "BotName");
  assert.equal(bot.instructions.includes("\u202e"), false);
  assert.equal(bot.instructions.includes("\u200b"), false);
  assert.equal(bot.instructions.includes("\u{e0001}"), false);
  assert.equal(bot.instructions.includes("\x07"), false);
  assert.equal(bot.skills[0].name, "CleanSkill");
  assert.equal(bot.skills[0].description, "Desc·text");
});

test("workspace selection: secret loose skill files stay secret and skipped kept entries do not report nothing-selected", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  await put(path.join(root, "skills/credentials.md"), "API_KEY=secret");
  await put(path.join(root, "skills/kept/SKILL.md"), "# Kept");
  await put(path.join(root, "skills/left-out/SKILL.md"), "# Left out");
  const before = await previewHermes(root, [home]);
  const keptKey = before.bots[0].skills.find((skill) => skill.name === "kept")!.key;
  const target: WorkspaceImportTarget = {
    createBot: async () => ({ slug: "hermes" }),
    writeMemory: async () => {},
    writeSkill: async () => {},
  };
  const imported = await importWorkspace(
    { source: "hermes", root, keys: ["."], allowedRoots: [home], selections: [{ botKey: ".", skills: { mode: "only", include: [keptKey] } }] },
    target,
  );
  assert.equal(imported.imported[0].excludedSkills, 1, "credentials.md is reported as secret, not counted as excluded");
  assert.equal(imported.imported[0].skipped.some((skip) => skip.path === "skills/credentials.md" && skip.reason === "secret"), true);

  // If the only kept skill grew too large after preview, report empty instead of nothing-selected.
  await put(path.join(root, "skills/kept/SKILL.md"), "x".repeat(IMPORT_LIMITS.fileBytes + 64));
  const emptyResult = await importWorkspace(
    { source: "hermes", root, keys: ["."], allowedRoots: [home], selections: [{ botKey: ".", skills: { mode: "only", include: [keptKey] } }] },
    target,
  );
  assert.equal(emptyResult.imported.length, 0);
  assert.equal(emptyResult.notImported[0].reason, "empty");
});
