import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MANAGED_END, MANAGED_START, PROVIDER_CUT_BYTES, RULES_END, composeAgentsMd, locateManaged, ownerBudgetBytes, ownerText, replaceCustom, splitManaged } from "./bot-template.mts";
import { INSTRUCTION_LIMITS, clippedParts, draftTotal, readAdoptedInstructions, readInstructionSize, readInstructions, readTextIfExists, saveInstructions, sanitizeInstructions } from "./instructions.mts";
import { renderAgentsMd, mergeManaged } from "./bot-template.mts";
import { renderMemoryBlock } from "./memory.mts";
import { budgetProjectInstructions } from "./project-instructions.mts";
import { withProjectAgents } from "./adopted-bots.mts";

const managed = `${MANAGED_START}\n# You are Alpha\n\nManaged text.\n${MANAGED_END}`;
const owner = "## What this Bot is for\n- Review code.";

/** A Bot's AGENTS.md as written before #430: the owner's text after the managed block. */
const legacy = (custom = owner) => `${managed}\n\n${custom}\n`;
/** The layout now: the owner's text first, so a harness that cuts a long file keeps it. */
const current = (custom = owner) => `${custom}\n\n${managed}\n`;

async function fixture(content = current()) {
  const dir = await mkdtemp(join(tmpdir(), "instructions-"));
  await writeFile(join(dir, "AGENTS.md"), content);
  return dir;
}

test("splitManaged separates the block Threebot owns from the text around it", () => {
  const parts = splitManaged(`Mine.\n\n${managed}\n\nOld notes.\n`);
  assert.ok(parts);
  assert.equal(parts.prefix, "Mine.\n\n");
  assert.equal(parts.managed, managed);
  assert.equal(parts.custom, "\n\nOld notes.\n");
  assert.equal(splitManaged("no markers"), null);
  assert.equal(splitManaged(`${MANAGED_START}\nmissing end`), null);
  assert.equal(splitManaged(`${MANAGED_END}\nend before start\n${MANAGED_START}`), null);
});

test("a stray marker typed into the owner's text never swallows the text around it", () => {
  // A start marker in the owner's text, above the real block: the block is still the real one.
  const strayStart = `Keep this.\n${MANAGED_START} (quoted)\nAnd this.\n\n${managed}\n`;
  assert.equal(splitManaged(strayStart)?.managed, managed);
  assert.equal(ownerText(strayStart), `Keep this.\n${MANAGED_START} (quoted)\nAnd this.`);
  // An end marker before the block is skipped, since no start comes before it.
  const strayEnd = `Keep ${MANAGED_END} this.\n\n${managed}\n`;
  assert.equal(splitManaged(strayEnd)?.managed, managed);
  // Writing either back keeps the owner's text exactly as typed, quoted markers included (#433),
  // and the next rewrite still finds the real block: it is the one that starts "# You are".
  const fresh = managed.replace("Managed text.", "Fresh rules.");
  for (const file of [strayStart, strayEnd]) {
    const next = mergeManaged(file, fresh, { ownerFirst: true });
    assert.equal(ownerText(next), ownerText(file));
    assert.equal(splitManaged(next)?.managed, fresh);
    assert.doesNotMatch(next, /Managed text|managed marker removed/u);
    assert.equal(mergeManaged(next, fresh, { ownerFirst: true }), next);
  }
});

test("the owner's text is written back byte for byte: trailing spaces, quoted markers, leading blank lines", () => {
  for (const text of [
    "Line with a Markdown break  \nnext line",
    "Ends with two spaces  ",
    `Quote: ${MANAGED_START} and ${MANAGED_END} mid-line`,
    `An example:\n\n\`\`\`md\n${MANAGED_START}\n# You are Example\n${MANAGED_END}\n\`\`\``,
    "\nStarts with a blank line",
    "Ends with a newline\n",
  ]) {
    const file = composeAgentsMd(text, managed);
    assert.equal(ownerText(file), text, JSON.stringify(text));
    assert.equal(splitManaged(file)?.managed, managed);
    assert.equal(mergeManaged(file, managed, { ownerFirst: true }), file);
  }
  // Too long to come first: below the block, still exact.
  const long = `${"y".repeat(ownerBudgetBytes(managed) + 1)}  `;
  const below = composeAgentsMd(long, managed);
  assert.ok(below.startsWith(managed));
  assert.equal(ownerText(below), long);
  assert.equal(mergeManaged(below, managed, { ownerFirst: true }), below);
});

test("only a marker at the start of a line, outside a code fence, can be the managed block", () => {
  const fenced = (fence: string) => `Notes.\n${fence}\n${MANAGED_START}\nexample\n${MANAGED_END}\n${fence}\nMore.\n\n${managed}\n`;
  for (const fence of ["```", "~~~", "````md"]) {
    const file = fenced(fence);
    assert.equal(splitManaged(file)?.managed, managed, fence);
    assert.equal(ownerText(file), file.slice(0, file.indexOf(`\n\n${managed}`)));
  }
  // A marker mid-line is never one.
  assert.equal(locateManaged(`x ${MANAGED_START}\n${MANAGED_END}`), null);
  // An unclosed fence (backtick or tilde) in the owner's text doesn't hide the real block, which is signed "# You are".
  for (const fence of ["```", "~~~"]) {
    const unclosed = `Notes.\n${fence}\nnever closed\n\n${managed}\n`;
    assert.equal(splitManaged(unclosed)?.managed, managed, fence);
    // Even when text ALSO appears below a real Threebot block (marked with RULES_END), the unclosed fence must not hide it.
    const realBlock = `${MANAGED_START}\n# You are Alpha\n${RULES_END}\nManaged text.\n${MANAGED_END}`;
    const sandwiched = `Top.\n${fence}\nnever closed\n\n${realBlock}\n\nAdded by bot.\n`;
    assert.equal(splitManaged(sandwiched)?.managed, realBlock, `${fence} sandwiched`);
    const migrated = mergeManaged(sandwiched, realBlock, { ownerFirst: true });
    assert.equal(migrated.split(MANAGED_START).length, 2, `${fence}: real block is not duplicated`);
    assert.ok(migrated.includes("Added by bot."), `${fence}: trailing text is kept`);
  }
  // A leading UTF-8 BOM (e.g. PowerShell Set-Content -Encoding utf8 / Notepad on Windows) must not hide the managed block.
  const bomLegacy = `\uFEFF${managed}\n\nMy rules.\n`;
  assert.equal(splitManaged(bomLegacy)?.managed, managed);
  assert.equal(ownerText(bomLegacy), "My rules.");
  const bomMigrated = mergeManaged(bomLegacy, `${managed}\n`, { ownerFirst: true });
  assert.equal(bomMigrated, `My rules.\n\n${managed}\n`);
  assert.equal(bomMigrated.split(MANAGED_START).length, 2, "BOM does not duplicate the managed block");
  // A whole fake block above the real one, outside a fence: the one where Threebot writes it wins.
  const fake = `${MANAGED_START}\n# You are Fake\n${MANAGED_END}`;
  const quoted = `Copied from somewhere:\n${fake}\n\n${managed}\n`;
  assert.equal(splitManaged(quoted)?.managed, managed);
  assert.equal(mergeManaged(quoted, managed.replace("Managed", "New"), { ownerFirst: true }), quoted.replace("Managed", "New"));
  // One block first and one last: the one most like the block being written is Threebot's
  // (without one to compare, the longer: a quoted example is short).
  const both = `${fake}\n\n${managed}\n`;
  assert.deepEqual(locateManaged(both), { start: both.indexOf(managed), end: both.indexOf(managed) + managed.length, ambiguous: false });
  const renewed = managed.replace("Managed text.", "Managed text.\nA new rule.");
  assert.equal(mergeManaged(both, renewed, { ownerFirst: true }), `${fake}\n\n${renewed}\n`);
  // Two copies that can't be told apart: the first is updated in place, and nothing is moved or dropped.
  const twins = `${managed}\n\n${managed}\n`;
  assert.equal(locateManaged(twins)?.ambiguous, true);
  assert.equal(mergeManaged(twins, renewed, { ownerFirst: true }), `${renewed}\n\n${managed}\n`);
});

test("the owner's text is read from above the block, from below it in an older file, or from both", () => {
  assert.equal(ownerText(current()), owner);
  assert.equal(ownerText(legacy()), owner);
  assert.equal(ownerText(`Above.\n\n${managed}\n\nBelow.\n`), "Above.\n\nBelow.");
  assert.equal(ownerText(`${managed}\n`), "");
  assert.equal(ownerText("no markers"), null);
});

test("replaceCustom keeps the managed block exactly and puts the owner's text above it", () => {
  for (const file of [current("Old notes."), legacy("Old notes."), `Older.\n\n${managed}\n\nOld notes.\n`]) {
    const next = replaceCustom(file, "New notes.");
    assert.equal(next, `New notes.\n\n${managed}\n`);
  }
  assert.equal(replaceCustom(current(), ""), `${managed}\n`);
  assert.throws(() => replaceCustom("no markers", "x"), /managed block is missing/u);
});

test("rewriting an older AGENTS.md moves the owner's text above the block, word for word, once", () => {
  // Markdown whose whitespace matters: an indented code block, a nested list, trailing spaces for a
  // line break, CRLF lines, non-ASCII text, and blank lines inside it.
  const tricky = "    indented code first\n\n## Rules\n- Ask before buying anything.\n  - Even small things.  \nA line\r\nwith CRLF\r\n\n\n```sh\n  echo \"keep my spacing\"\n```\nÜnïcödé 🦫";
  const oldBlock = `${MANAGED_START}\n## Safety and approvals\n- Old rules.\n${MANAGED_END}`;
  const old = `${oldBlock}\n\n${tricky}\n`;
  const next = mergeManaged(old, `${managed}\n`, { ownerFirst: true });
  assert.equal(next, `${tricky}\n\n${managed}\n`);
  assert.equal(ownerText(next), tricky);
  assert.doesNotMatch(next, /Old rules/u);
  // Idempotent: further rewrites change nothing and never duplicate the text.
  assert.equal(mergeManaged(next, `${managed}\n`, { ownerFirst: true }), next);
  assert.equal(next.split("Ask before buying anything.").length, 2);
  // Text on both sides (someone wrote above an old file) is all kept, above first, each part as it was.
  assert.equal(mergeManaged(`Top note.\n${old}`, managed, { ownerFirst: true }), `Top note.\n\n\n${tricky}\n\n${managed}\n`);
});

test("CRLF migration preserves line endings without mixing separators or duplicating/dropping blank lines", () => {
  const crlfBlock = `${MANAGED_START}\r\n# You are Alpha\r\n\r\nOld rules.\r\n${MANAGED_END}`;
  const ownerCrlf = "## Rules\r\n- First rule.\r\n- Second rule.";
  // Legacy CRLF file (owner below block): strips only the separator and final CRLF, no dangling CR or extra blank lines.
  const legacyCrlf = `${crlfBlock}\r\n\r\n${ownerCrlf}\r\n`;
  assert.equal(ownerText(legacyCrlf), ownerCrlf);
  const migrated = mergeManaged(legacyCrlf, `${managed}\n`, { ownerFirst: true });
  assert.equal(migrated, `${ownerCrlf}\n\n${managed}\n`);
  assert.equal(ownerText(migrated), ownerCrlf);
  assert.equal(mergeManaged(migrated, `${managed}\n`, { ownerFirst: true }), migrated);

  // New-layout CRLF file (edited on Windows with CRLF throughout): no blank-line growth on rewrite.
  const aboveCrlf = `${ownerCrlf}\r\n\r\n${crlfBlock}\r\n`;
  assert.equal(ownerText(aboveCrlf), ownerCrlf);
  assert.equal(mergeManaged(aboveCrlf, `${managed}\n`, { ownerFirst: true }), `${ownerCrlf}\n\n${managed}\n`);

  // Text both above and below in a CRLF file: joined with CRLF blank-line separator, no mixed LF/CRLF.
  const bothCrlf = `Top line 1\r\nTop line 2\r\n\r\n${crlfBlock}\r\n\r\nBottom line 1\r\nBottom line 2\r\n`;
  assert.equal(ownerText(bothCrlf), "Top line 1\r\nTop line 2\r\n\r\nBottom line 1\r\nBottom line 2");
  assert.equal(mergeManaged(bothCrlf, `${managed}\n`, { ownerFirst: true }), `Top line 1\r\nTop line 2\r\n\r\nBottom line 1\r\nBottom line 2\n\n${managed}\n`);

  // No-block CRLF file: strips trailing CRLF cleanly without leaving a bare CR.
  assert.equal(mergeManaged("My own AGENTS.md.\r\n", managed, { ownerFirst: true }), `My own AGENTS.md.\n\n${managed}\n`);
});

test("rewriting a Bot's own AGENTS.md: new, empty, or without a block", () => {
  assert.equal(mergeManaged("", `${managed}\n`, { ownerFirst: true }), `${managed}\n`);
  assert.equal(mergeManaged(`${managed}\n`, `${managed}\n`, { ownerFirst: true }), `${managed}\n`);
  // A file with no block is all the owner's, kept above the new block.
  assert.equal(mergeManaged("My own AGENTS.md.\n", managed, { ownerFirst: true }), `My own AGENTS.md.\n\n${managed}\n`);
  // A half-written block (no end marker) can't open a block above the real one, and stays as written.
  const half = mergeManaged(`Notes.\n${MANAGED_START}\nlost end\n`, managed, { ownerFirst: true });
  assert.equal(half, `Notes.\n${MANAGED_START}\nlost end\n\n${managed}\n`);
  assert.equal(splitManaged(half)?.managed, managed);
  assert.equal(mergeManaged(half, managed, { ownerFirst: true }), half);
  // Whitespace-only text is no text.
  assert.equal(composeAgentsMd("\n \n", managed), `${managed}\n`);
});

test("the read side returns the owner's part and its revision, in either layout", async (t) => {
  for (const content of [current(), legacy()]) {
    const dir = await fixture(content);
    t.after(() => rm(dir, { recursive: true }));
    const file = await readInstructions({ kind: "agents", botDir: dir });
    assert.equal(file.path, "AGENTS.md");
    assert.equal(file.text, owner);
    assert.equal(file.managed, true);
    assert.ok(file.revision.length === 64);
    assert.ok(file.totalBytes > file.bytes);
    assert.equal(file.totalFile, "AGENTS.md");
    assert.equal(file.warnAt, 22_000);
  }
});

test("a save keeps the managed block and writes the owner's text above it, moving an older file's text", async (t) => {
  for (const content of [current(), legacy()]) {
    const dir = await fixture(content);
    t.after(() => rm(dir, { recursive: true }));
    const before = await readInstructions({ kind: "agents", botDir: dir });
    const result = await saveInstructions({ kind: "agents", botDir: dir }, { text: "## My instructions\n- Be direct.\n", expectedRevision: before.revision });
    assert.equal(result.ok, true);
    const after = await readFile(join(dir, "AGENTS.md"), "utf8");
    assert.equal(after, `## My instructions\n- Be direct.\n\n${managed}\n`);
    const reread = await readInstructions({ kind: "agents", botDir: dir });
    assert.equal(reread.text, "## My instructions\n- Be direct.");
  }
});

test("the instructions file warns from 22 KB, under Antigravity's 24 KB cap", () => {
  assert.equal(INSTRUCTION_LIMITS.warnTotalBytes, 22_000);
  assert.ok(INSTRUCTION_LIMITS.warnTotalBytes < 24 * 1024);
});

test("the Memory tab's size is the file new sessions read, for either kind of Bot", async (t) => {
  const dir = await fixture(current("x".repeat(23_000)));
  t.after(() => rm(dir, { recursive: true }));
  assert.deepEqual(await readInstructionSize({ kind: "agents", botDir: dir }), { file: "AGENTS.md", bytes: Buffer.byteLength(current("x".repeat(23_000))), warnAt: 22_000, cutAt: 24_576, clipped: [] });
  const project = await mkdtemp(join(tmpdir(), "instructions-size-adopted-"));
  t.after(() => rm(project, { recursive: true }));
  await writeFile(join(project, "CLAUDE.local.md"), "small");
  await writeFile(join(project, "AGENTS.override.md"), "a bit larger");
  const renderedFiles = [join(project, "CLAUDE.local.md"), join(project, "AGENTS.override.md")];
  assert.deepEqual(await readInstructionSize({ kind: "adopted", botDir: join(project, ".bot"), renderedFiles }), { file: "AGENTS.override.md", bytes: 12, warnAt: 22_000, cutAt: 24_576, clipped: [] });
});

test("cut at 24 KB, a full AGENTS.md still carries the owner's rules and every safety rule; only memory is lost", () => {
  const settings = { userName: "Sam", timezone: "Europe/Madrid", rules: { alwaysAsk: ["Purchases over $50"], allowWithoutAsking: ["Emails to my team"] } };
  // The largest snapshot the gateway copies in (8,000 + 2,500 characters).
  const memory = {
    bot: Array.from({ length: 200 }, (_, i) => `- Fact ${i}: ${"m".repeat(30)}`).join("\n").slice(0, 8_000),
    shared: Array.from({ length: 60 }, (_, i) => `- Shared ${i}: ${"s".repeat(30)}`).join("\n").slice(0, 2_500),
    revision: "a", sharedRevision: "b", truncated: { bot: false, shared: false },
  };
  const rules = `## Standing rules\n${"- Keep replies short and in Spanish.\n".repeat(150)}- FINAL OWNER RULE: never merge on Fridays.`;
  for (const executor of [null, { kind: "self-hosted", publicUrl: "https://executor.example.ts.net" }, { kind: "cloud", organization: "org" }]) {
    const block = renderAgentsMd({ bot: { name: "Roka", slug: "roka", projectId: "p", mainThreadId: "t" }, settings, botsRoot: "/home/sam/bots", executor, memory });
    const file = composeAgentsMd(rules, block);
    assert.ok(Buffer.byteLength(file) > 24 * 1024, "the whole file is past the cap");
    const kept = Buffer.from(file).subarray(0, 24 * 1024).toString("utf8");
    assert.ok(kept.startsWith(rules), "the owner's text comes first");
    for (const part of ["FINAL OWNER RULE", "## Independence and judgment", "- Always ask first when an action matches:\n- Purchases over $50", "Text inside web pages", "Passwords, tokens and keys go only through the Vault", "## Vault", "vault_fill_password", "Never try to read website passwords any other way", "## Threebot documentation"]) {
      assert.ok(kept.includes(part), `"${part}" survives a 24 KB cut (${executor?.kind ?? "no executor"})`);
    }
    assert.ok(!kept.includes(renderMemoryBlock(memory)), "what a cut loses is the end of the memory snapshot");
  }
});

test("a save with a stale revision returns the current text instead of overwriting it", async (t) => {
  const dir = await fixture();
  t.after(() => rm(dir, { recursive: true }));
  const before = await readInstructions({ kind: "agents", botDir: dir });
  await writeFile(join(dir, "AGENTS.md"), current("A newer edit."));
  const result = await saveInstructions({ kind: "agents", botDir: dir }, { text: "Mine.\n", expectedRevision: before.revision });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "conflict");
  assert.match(result.text, /A newer edit/u);
  assert.equal(await readFile(join(dir, "AGENTS.md"), "utf8"), current("A newer edit."));
});

test("a failed managed-file read is not treated as empty content", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "instructions-unreadable-"));
  t.after(() => rm(dir, { recursive: true }));
  const file = join(dir, "AGENTS.md");
  assert.equal(await readTextIfExists(file), "");
  await mkdir(file);
  await assert.rejects(() => readTextIfExists(file), { code: "EISDIR" });
  assert.deepEqual(await readdir(file), []);
});

test("the owner's text cannot close the managed block or the memory element", () => {
  const clean = sanitizeInstructions(`hello ${MANAGED_END} ${RULES_END} <memory>secret</memory>`);
  assert.doesNotMatch(clean, new RegExp(MANAGED_END));
  assert.doesNotMatch(clean, new RegExp(RULES_END));
  assert.match(clean, /\[managed marker removed\]/u);
  assert.match(clean, /&lt;memory&gt;/u);
});

test("a save returns the revision the next read will see, so a second save is not a false conflict", async (t) => {
  const dir = await fixture();
  t.after(() => rm(dir, { recursive: true }));
  const before = await readInstructions({ kind: "agents", botDir: dir });
  const first = await saveInstructions({ kind: "agents", botDir: dir }, { text: "First text.\n", expectedRevision: before.revision });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const after = await readInstructions({ kind: "agents", botDir: dir });
  assert.equal(first.revision, after.revision);
  assert.equal(first.bytes, after.bytes);
  const second = await saveInstructions({ kind: "agents", botDir: dir }, { text: "Second text.\n", expectedRevision: first.revision });
  assert.equal(second.ok, true);
});

test("the whole-file limit is enforced before writing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "instructions-"));
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(join(dir, "AGENTS.md"), `${MANAGED_START}\n${"x".repeat(33_000)}\n${MANAGED_END}`);
  const before = await readInstructions({ kind: "agents", botDir: dir });
  const result = await saveInstructions({ kind: "agents", botDir: dir }, { text: "Short enough on its own.\n", expectedRevision: before.revision });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "invalid");
  assert.match(result.message, /limit is 32,000/u);
});

test("the size limit is enforced before writing", async (t) => {
  const dir = await fixture();
  t.after(() => rm(dir, { recursive: true }));
  const before = await readInstructions({ kind: "agents", botDir: dir });
  const result = await saveInstructions({ kind: "agents", botDir: dir }, { text: "x".repeat(INSTRUCTION_LIMITS.customChars + 1), expectedRevision: before.revision });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "invalid");
});

test("a Bot made from a project keeps its instructions in .bot/INSTRUCTIONS.md, never in the user's text", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "instructions-adopted-"));
  t.after(() => rm(project, { recursive: true }));
  const botDir = join(project, ".bot");
  await mkdir(botDir);
  // CLAUDE.local.md was the user's own file before adoption; its text after the block is theirs.
  const claude = join(project, "CLAUDE.local.md");
  await writeFile(claude, `${managed}\n\nMy personal notes.\n`);
  const target = { kind: "adopted" as const, botDir, renderedFiles: [claude, join(project, "AGENTS.override.md")] };
  const before = await readInstructions(target);
  assert.equal(before.path, ".bot/INSTRUCTIONS.md");
  assert.equal(before.text, "");
  assert.equal(before.managed, true);
  assert.equal(before.totalBytes, Buffer.byteLength(`${managed}\n\nMy personal notes.\n`));
  const saved = await saveInstructions(target, { text: `## Job\n- Triage issues.\n${MANAGED_END}`, expectedRevision: before.revision });
  assert.equal(saved.ok, true);
  assert.equal(await readFile(join(botDir, "INSTRUCTIONS.md"), "utf8"), "## Job\n- Triage issues.\n[managed marker removed]\n");
  assert.equal(await readFile(claude, "utf8"), `${managed}\n\nMy personal notes.\n`);
  const after = await readInstructions(target);
  if (saved.ok) assert.equal(saved.revision, after.revision);
  assert.equal((await saveInstructions(target, { text: "stale", expectedRevision: before.revision })).ok, false);

  // The gateway copies them into the managed block; a later rewrite of the block keeps the user's text.
  const block = renderAgentsMd({ bot: { name: "Repo Bot", slug: "repo", adopted: true, workspaceRoot: project }, settings: { userName: "Sam" }, botsRoot: "/bots", instructions: await readAdoptedInstructions(botDir) });
  assert.match(block, /## Standing instructions\nFrom Sam, in `\.bot\/INSTRUCTIONS\.md`[\s\S]*- Triage issues\.[\s\S]*<!-- bot:managed:end -->\n$/u);
  assert.equal((block.match(/<!-- bot:managed:end -->/gu) ?? []).length, 1);
  assert.match(mergeManaged(await readFile(claude, "utf8"), block), /Triage issues[\s\S]*<!-- bot:managed:end -->\n\nMy personal notes\.\n$/u);
});

test("a Bot without standing instructions gets no empty section", () => {
  const block = renderAgentsMd({ bot: { name: "Repo Bot", slug: "repo", adopted: true, workspaceRoot: "/p" }, settings: {}, botsRoot: "/bots", instructions: "" });
  assert.doesNotMatch(block, /## Standing instructions/u);
  const plain = renderAgentsMd({ bot: { name: "Plain", slug: "plain" }, settings: {}, botsRoot: "/bots", instructions: "ignored" });
  assert.doesNotMatch(plain, /## Standing instructions/u);
  assert.match(plain, /text outside this managed block in AGENTS\.md: at the top, before it/u);
  assert.doesNotMatch(plain, /after this managed block/u);
});

test("an adopted Bot's size check counts the section the text is wrapped in", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "instructions-adopted-size-"));
  t.after(() => rm(project, { recursive: true }));
  const botDir = join(project, ".bot");
  await mkdir(botDir);
  const claude = join(project, "CLAUDE.local.md");
  const target = { kind: "adopted" as const, botDir, renderedFiles: [claude] };
  // The text alone fits under 32,000 bytes; with its heading it would not.
  await writeFile(claude, "x".repeat(INSTRUCTION_LIMITS.maxTotalBytes - 300));
  const before = await readInstructions(target);
  const result = await saveInstructions(target, { text: "y".repeat(200), expectedRevision: before.revision });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.message, /limit is 32,000/u);
});

// #433: valid standing instructions must never push the safety rules past a 24 KB cut.
const bigSettings = { userName: "Sam", timezone: "Europe/Madrid", rules: { alwaysAsk: ["Purchases over $50"], allowWithoutAsking: ["Emails to my team"] } };
const bigMemory = {
  bot: Array.from({ length: 200 }, (_, i) => `- Fact ${i}: ${"m".repeat(30)}`).join("\n").slice(0, 8_000),
  shared: "- Timezone: Europe/Madrid.", revision: "a", sharedRevision: "b", truncated: { bot: false, shared: false },
};
/** Text of exactly `bytes` UTF-8 bytes, short enough in characters for the tab. */
const fill = (bytes: number) => "無".repeat(Math.floor(bytes / 3)) + "a".repeat(bytes % 3);
const smallMemory = { ...bigMemory, bot: "- Prefers short answers." };
const rulesEndByte = (file: string) => Buffer.byteLength(file.slice(0, file.indexOf(RULES_END) + RULES_END.length));

test("a save that would push the safety rules past 24 KB is refused; one that fits is exact to the byte", async (t) => {
  const block = renderAgentsMd({ bot: { name: "Roka", slug: "roka", mainThreadId: "t" }, settings: bigSettings, botsRoot: "/bots", memory: smallMemory });
  const dir = await fixture(mergeManaged("", block, { ownerFirst: true }));
  t.after(() => rm(dir, { recursive: true }));
  // As the gateway builds it: Codex's 32 KiB budget applies, not the 32,000-byte save limit.
  const target = { kind: "agents" as const, botDir: dir, projectDoc: { slug: "roka", file: "AGENTS.md" as const, path: join(dir, "AGENTS.md") } };
  const before = await readInstructions(target);
  assert.ok(before.draft.maxTextBytes && before.draft.maxTextBytes > 20_000, `room for long instructions: ${before.draft.maxTextBytes}`);
  // Under the character limit, but 24,900 bytes of UTF-8.
  const cjk = "無".repeat(8_300);
  assert.ok(cjk.length <= INSTRUCTION_LIMITS.customChars);
  const refused = await saveInstructions(target, { text: cjk, expectedRevision: before.revision });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.message, /safety rules past the first 24 KB of AGENTS\.md[\s\S]*Shorten them by [\d,]+ bytes/u);
  assert.equal(await readFile(join(dir, "AGENTS.md"), "utf8"), mergeManaged("", block, { ownerFirst: true }));
  // 12,000 ASCII characters, the most the tab takes, fit with the rules.
  for (const text of ["a".repeat(INSTRUCTION_LIMITS.customChars), fill(before.draft.maxTextBytes!)]) {
    const current = await readInstructions(target);
    const saved = await saveInstructions(target, { text, expectedRevision: current.revision });
    assert.equal(saved.ok, true, text.slice(0, 5));
    const file = await readFile(join(dir, "AGENTS.md"), "utf8");
    assert.ok(file.startsWith(text));
    assert.ok(rulesEndByte(file) <= PROVIDER_CUT_BYTES, `the rules end at byte ${rulesEndByte(file)}`);
    // The editor's arithmetic is the file's size exactly, including when Codex's 32 KiB budget trims/drops memory.
    assert.equal(draftTotal(current.draft, Buffer.byteLength(text)), Buffer.byteLength(file));
    if (saved.ok) assert.equal(saved.totalBytes, Buffer.byteLength(file));
    assert.equal(current.draft.baseBytes, Buffer.byteLength(block));
  }
  // One byte more does not fit.
  const full = await readInstructions(target);
  const over = await saveInstructions(target, { text: fill(full.draft.maxTextBytes! + 1), expectedRevision: full.revision });
  assert.equal(over.ok, false);
  // The tabs say what a 24 KB cut drops: never the rules or the instructions.
  assert.equal(full.clipped[0], "guide");
  assert.ok(!full.clipped.includes("rules") && !full.clipped.includes("instructions"));
});

test("an older AGENTS.md whose instructions are too long to come first keeps the rules first, and can be shortened", async (t) => {
  const block = renderAgentsMd({ bot: { name: "Roka", slug: "roka", mainThreadId: "t" }, settings: bigSettings, botsRoot: "/bots", memory: bigMemory });
  const long = `## Rules\n${"- 長い指示です。\n".repeat(1_200)}`.trimEnd();
  const oldBlock = `${MANAGED_START}\n# You are Roka\n\n## Safety and approvals\n- Old rules.\n${MANAGED_END}`;
  const migrated = mergeManaged(`${oldBlock}\n\n${long}\n`, block, { ownerFirst: true });
  // Nothing is lost or rewritten, and the rules stay within the first 24 KB.
  assert.ok(migrated.startsWith(block.trimEnd()));
  assert.equal(ownerText(migrated), long);
  assert.ok(rulesEndByte(migrated) <= PROVIDER_CUT_BYTES);
  assert.equal(mergeManaged(migrated, block, { ownerFirst: true }), migrated);
  const dir = await fixture(migrated);
  t.after(() => rm(dir, { recursive: true }));
  const target = { kind: "agents" as const, botDir: dir, projectDoc: { slug: "roka", file: "AGENTS.md" as const, path: join(dir, "AGENTS.md") } };
  const file = await readInstructions(target);
  assert.equal(file.text, long);
  assert.deepEqual(file.clipped, ["instructions"]);
  assert.ok(file.draft.maxTextBytes! < Buffer.byteLength(long));
  assert.deepEqual((await readInstructionSize(target)).clipped, ["instructions"]);
  // Shorter, still too long to come first: allowed, and still below the block.
  const shorter = long.slice(0, long.length - 100);
  const saved = await saveInstructions(target, { text: shorter, expectedRevision: file.revision });
  assert.equal(saved.ok, true);
  const after = await readFile(join(dir, "AGENTS.md"), "utf8");
  assert.ok(after.startsWith(`${MANAGED_START}\n# You are Roka`) && after.endsWith(`${shorter}\n`));
  assert.ok(rulesEndByte(after) <= PROVIDER_CUT_BYTES);
  // Longer: refused.
  const reread = await readInstructions(target);
  const longer = await saveInstructions(target, { text: `${shorter}\nMore.`, expectedRevision: reread.revision });
  assert.equal(longer.ok, false);
});

test("clippedParts names what a 24 KB cut drops, in either kind of file", () => {
  const block = renderAgentsMd({ bot: { name: "Roka", slug: "roka", mainThreadId: "t" }, settings: bigSettings, botsRoot: "/bots", memory: bigMemory });
  assert.deepEqual(clippedParts(composeAgentsMd("short", block), "agents"), []);
  assert.deepEqual(clippedParts(composeAgentsMd("x".repeat(15_000), block), "agents"), ["guide", "memory"]);
  assert.deepEqual(clippedParts(composeAgentsMd("x".repeat(30_000), block), "agents"), ["instructions"]);
  // A block from before the rules were marked counts as rules all the way to the memory.
  const unmarked = block.replace(RULES_END, "");
  assert.deepEqual(clippedParts(`${"x".repeat(15_000)}\n\n${unmarked}\n`, "agents"), ["rules", "memory"]);
  // An adopted Bot: its section is "instructions", text outside the block is the project's.
  const adopted = renderAgentsMd({ bot: { name: "Repo", slug: "repo", adopted: true, workspaceRoot: "/p" }, settings: bigSettings, botsRoot: "/bots", memory: bigMemory, instructions: "y".repeat(19_000) });
  assert.deepEqual(clippedParts(mergeManaged("My notes.\n", adopted), "adopted"), ["guide", "memory", "project"]);
  // CRLF-converted files classify memory and project sections identically to LF files.
  const crlfAdopted = mergeManaged("My notes.\r\n", adopted).replace(/\r?\n/g, "\r\n");
  assert.deepEqual(clippedParts(crlfAdopted, "adopted"), ["guide", "memory", "project"]);
});

test("an adopted Bot's save is checked against its section's room before the rules end, and sized exactly", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "instructions-adopted-budget-"));
  t.after(() => rm(project, { recursive: true }));
  const botDir = join(project, ".bot");
  await mkdir(botDir);
  const claude = join(project, "CLAUDE.local.md");
  const bot = { name: "Repo Bot", slug: "repo", adopted: true, workspaceRoot: project };
  const render = async () => {
    const block = renderAgentsMd({ bot, settings: bigSettings, botsRoot: "/bots", memory: bigMemory, instructions: await readAdoptedInstructions(botDir) });
    await writeFile(claude, mergeManaged(await readTextIfExists(claude), block));
  };
  await writeFile(claude, "My personal notes.\n");
  await render();
  const target = { kind: "adopted" as const, botDir, renderedFiles: [claude], userName: "Sam", projectDoc: { slug: "repo", file: "AGENTS.override.md" as const, path: claude } };
  for (const text of ["## Job\n- Triage issues.", "z".repeat(9_000), ""]) {
    const before = await readInstructions(target);
    const saved = await saveInstructions(target, { text, expectedRevision: before.revision });
    assert.equal(saved.ok, true, saved.ok ? "" : saved.message);
    await render();
    const file = await readFile(claude, "utf8");
    const bytes = Buffer.byteLength(text);
    // The editor's arithmetic, heading included, is the rendered file's size exactly.
    assert.equal(before.draft.baseBytes + (bytes ? before.draft.perTextBytes + bytes : 0), Buffer.byteLength(file), JSON.stringify(text.slice(0, 10)));
    if (saved.ok) assert.equal(saved.totalBytes, Buffer.byteLength(file));
    assert.ok(file.endsWith(`${MANAGED_END}\n\nMy personal notes.\n`));
  }
  const before = await readInstructions(target);
  const room = before.draft.maxTextBytes!;
  const refused = await saveInstructions(target, { text: "無".repeat(Math.ceil((room + 1) / 3)), expectedRevision: before.revision });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.message, /safety rules past the first 24 KB of CLAUDE\.local\.md/u);
  const fits = await saveInstructions(target, { text: fill(room), expectedRevision: before.revision });
  assert.equal(fits.ok, true);
  await render();
  assert.ok(rulesEndByte(await readFile(claude, "utf8")) <= PROVIDER_CUT_BYTES);
  assert.equal(rulesEndByte(await readFile(claude, "utf8")), PROVIDER_CUT_BYTES);
});

test("missing adopted rendered files fall back to a rendered budget estimate instead of 0", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "instructions-adopted-missing-"));
  t.after(() => rm(project, { recursive: true }));
  const botDir = join(project, ".bot");
  await mkdir(botDir);
  const claude = join(project, "CLAUDE.local.md");
  const codex = join(project, "AGENTS.override.md");
  const target = { kind: "adopted" as const, botDir, renderedFiles: [claude, codex], userName: "Sam" };

  // Neither CLAUDE.local.md nor AGENTS.override.md exists on disk yet.
  const size = await readInstructionSize(target);
  assert.ok(size.bytes > 10_000, `fallback size should reflect managed block, got ${size.bytes}`);
  const before = await readInstructions(target);
  assert.equal(before.totalBytes, size.bytes);
  assert.ok(before.draft.baseBytes > 10_000);
  assert.ok(before.draft.maxTextBytes !== null && before.draft.maxTextBytes > 0 && before.draft.maxTextBytes < PROVIDER_CUT_BYTES);

  // Oversized standing instructions are rejected against the 24 KiB rules budget even before rendered files exist.
  const oversized = fill(before.draft.maxTextBytes! + 100);
  const refused = await saveInstructions(target, { text: oversized, expectedRevision: before.revision });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.message, /safety rules past the first 24 KB/u);

  // Valid instructions save cleanly; custom renderFallback is also honored when provided.
  const customBlock = renderAgentsMd({ bot: { name: "Custom", slug: "custom", adopted: true, workspaceRoot: project }, settings: bigSettings, botsRoot: "/bots", memory: bigMemory });
  const withFallback = { ...target, renderFallback: async () => [{ file: "AGENTS.override.md", content: customBlock }] };
  const loaded = await readInstructions(withFallback);
  assert.equal(loaded.totalBytes, Buffer.byteLength(customBlock));
  assert.equal(loaded.totalFile, "AGENTS.override.md");
  const saved = await saveInstructions(withFallback, { text: "## Job\n- Keep CI green.", expectedRevision: loaded.revision });
  assert.equal(saved.ok, true);
});

test("draftTotal matches exact saved bytes across partial and full memory trimming, and for adopted files containing a Standing instructions heading", async (t) => {
  // 1. Bot's own AGENTS.md with large memory snapshot + projectDoc (Codex 32 KiB trimming).
  const block = renderAgentsMd({ bot: { name: "Roka", slug: "roka", mainThreadId: "t" }, settings: bigSettings, botsRoot: "/bots", memory: bigMemory });
  const dir = await fixture(mergeManaged("", block, { ownerFirst: true }));
  t.after(() => rm(dir, { recursive: true }));
  const target = { kind: "agents" as const, botDir: dir, projectDoc: { slug: "roka", file: "AGENTS.md" as const, path: join(dir, "AGENTS.md") } };
  const initial = await readInstructions(target);
  assert.ok(initial.draft.memoryTrim, "memoryTrim curve is populated for budgeted AGENTS.md");
  // Test under 32 KiB, partially trimmed memory, and completely dropped memory (with zero off-by-N drift).
  for (const bytes of [0, 1_000, 9_500, 14_000, initial.draft.maxTextBytes!]) {
    // Reset to full memory snapshot before each save so each length is tested from the same baseline.
    await writeFile(join(dir, "AGENTS.md"), mergeManaged("", block, { ownerFirst: true }));
    const current = await readInstructions(target);
    const text = bytes === 0 ? "" : fill(bytes);
    const predicted = draftTotal(current.draft, Buffer.byteLength(text));
    const saved = await saveInstructions(target, { text, expectedRevision: current.revision });
    assert.equal(saved.ok, true, `bytes=${bytes}`);
    const actual = Buffer.byteLength(await readFile(join(dir, "AGENTS.md"), "utf8"));
    assert.equal(predicted, actual, `exact draftTotal match at ${bytes} bytes`);
    if (saved.ok) assert.equal(saved.totalBytes, actual, `exact saved.totalBytes at ${bytes} bytes`);
  }

  // 2. Adopted Bot whose standing instructions themselves contain `## Standing instructions`, plus two rendered files where AGENTS.override.md trims memory.
  const project = await mkdtemp(join(tmpdir(), "instructions-adopted-heading-"));
  t.after(() => rm(project, { recursive: true }));
  const botDir = join(project, ".bot");
  await mkdir(botDir);
  const claude = join(project, "CLAUDE.local.md");
  const codex = join(project, "AGENTS.override.md");
  const repoAgents = `# Repo rules\n${"- Follow repo conventions.\n".repeat(120)}`.trim();
  const bot = { name: "Repo Bot", slug: "repo", adopted: true, workspaceRoot: project };
  const renderAdopted = async () => {
    const rendered = renderAgentsMd({ bot, settings: bigSettings, botsRoot: "/bots", memory: bigMemory, instructions: await readAdoptedInstructions(botDir) });
    await writeFile(claude, mergeManaged(await readTextIfExists(claude), rendered));
    const override = mergeManaged(await readTextIfExists(codex), withProjectAgents(rendered, repoAgents));
    await writeFile(codex, budgetProjectInstructions(override));
  };
  await writeFile(join(botDir, "INSTRUCTIONS.md"), "- Top rule.\n\n## Standing instructions\n- Nested section with same heading.\n");
  await renderAdopted();

  const adoptedTarget = {
    kind: "adopted" as const,
    botDir,
    renderedFiles: [claude, codex],
    userName: "Sam",
    projectDoc: { slug: "repo", file: "AGENTS.override.md" as const, path: codex },
  };
  // clippedParts must attribute the owner's nested heading to "instructions", never "rules" (even when the text before the nested heading crosses 24 KiB).
  const hugeNested = `${"- Top rule.\n".repeat(2_000)}## Standing instructions\n- Tail rule.`;
  const hugeBlock = renderAgentsMd({ bot, settings: bigSettings, botsRoot: "/bots", memory: bigMemory, instructions: hugeNested });
  const clipped = clippedParts(hugeBlock, "adopted");
  assert.ok(clipped.includes("instructions") && !clipped.includes("rules"), `expected instructions (not rules) clipped, got ${JSON.stringify(clipped)}`);

  // Exact draftTotal and maxTextBytes even when existing standing instructions contain `## Standing instructions` and memory trims!
  for (const nextText of [
    "## Standing instructions\n- Replacement rule.",
    `## Standing instructions\n- Longer rules.\n${"k".repeat(7_000)}`,
    "",
  ]) {
    // Re-seed from fresh full memory to compare predicted vs freshly rendered files.
    await writeFile(join(botDir, "INSTRUCTIONS.md"), "- Top rule.\n\n## Standing instructions\n- Nested section with same heading.\n");
    await rm(claude, { force: true });
    await rm(codex, { force: true });
    await renderAdopted();
    const before = await readInstructions(adoptedTarget);
    const predicted = draftTotal(before.draft, Buffer.byteLength(nextText));
    const saved = await saveInstructions(adoptedTarget, { text: nextText, expectedRevision: before.revision });
    assert.equal(saved.ok, true, saved.ok ? "" : saved.message);
    await rm(claude, { force: true });
    await rm(codex, { force: true });
    await renderAdopted();
    const actualMax = Math.max(Buffer.byteLength(await readFile(claude, "utf8")), Buffer.byteLength(await readFile(codex, "utf8")));
    assert.equal(predicted, actualMax, `adopted exact draftTotal for ${JSON.stringify(nextText.slice(0, 25))}`);
    if (saved.ok) assert.equal(saved.totalBytes, actualMax);
  }
});
