import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FILE_STACK_LIMIT, MEDIA_ROW_LIMIT, fileGlyphKind, mediaDuration, mediaFileKind, mediaRowTiles,
  messageFileLinks, soloMarkdownLink, stackPage,
} from "../src/lib/fileCards.ts";
import { workspaceLinkPath } from "../src/lib/workspaceLinks.ts";

const resolve = (href: string) => workspaceLinkPath(href, "/home/user/project");

test("message file links collect workspace links in order from any position", () => {
  const sentence = "I created [lorem.pdf](library/lorem.pdf) and [notes.md](library/notes.md) for you.";
  assert.deepEqual(messageFileLinks(sentence, resolve).map((link) => link.path), ["library/lorem.pdf", "library/notes.md"]);
  const list = "Created the files:\n\n- [a.xlsx](library/a.xlsx) has rows and [b.xlsx](library/b.xlsx) is blank\n- [c.docx](library/c.docx) has a title";
  assert.deepEqual(messageFileLinks(list, resolve).map((link) => link.path), ["library/a.xlsx", "library/b.xlsx", "library/c.docx"]);
  const table = "| File | Notes |\n| --- | --- |\n| [d.pdf](library/d.pdf) | one page |";
  assert.deepEqual(messageFileLinks(table, resolve).map((link) => link.path), ["library/d.pdf"]);
});

test("message file links dedupe by path and skip external links and code", () => {
  const text = "[a.pdf](library/a.pdf) and again [same](library/a.pdf). See [web](https://example.com/a.pdf). Code `[b.md](library/b.md)` stays inline.";
  assert.deepEqual(messageFileLinks(text, resolve).map((link) => link.path), ["library/a.pdf"]);
  const fenced = "```\n[f.md](library/f.md)\n```\nThen [real.md](library/real.md).";
  assert.deepEqual(messageFileLinks(fenced, resolve).map((link) => link.path), ["library/real.md"]);
  assert.deepEqual(messageFileLinks("No files here.", resolve), []);
});

test("a long message lists each linked file once, whether it sits on its own line or inline", () => {
  const solo = Array.from({ length: 20 }, (_, index) => `[file-${index}.png](library/file-${index}.png)`).join("\n\n");
  const text = `${"Long intro. ".repeat(100)}\n\n${solo}\n\nAlso see [file-3.png](library/file-3.png) and [data.xlsx](library/data.xlsx).`;
  const paths = messageFileLinks(text, resolve).map((link) => link.path);
  assert.equal(paths.length, 21);
  assert.equal(new Set(paths).size, 21);
  assert.equal(paths.at(-1), "library/data.xlsx");
});

test("solo link detection accepts a lone workspace link and nothing else", () => {
  assert.match(String(soloMarkdownLink("  [deck.pptx](library/deck.pptx)  ", resolve)?.path), /deck\.pptx/);
  assert.equal(soloMarkdownLink("See [deck.pptx](library/deck.pptx) here", resolve), null);
  assert.equal(soloMarkdownLink("[outside.pdf](../elsewhere/outside.pdf)", resolve), null);
  assert.equal(soloMarkdownLink("[web.pdf](https://example.com/web.pdf)", resolve), null);
});

test("a link's address is read as Markdown reads it: escapes and character references", () => {
  for (const [address, path] of [["library/a&amp;b.pdf", "library/a&b.pdf"], ["library/a&#38;b.pdf", "library/a&b.pdf"], ["library/a&#x26;b.pdf", "library/a&b.pdf"], ["library/a\\_b.pdf", "library/a_b.pdf"], ["library/a\\&amp;b.pdf", "library/a&amp;b.pdf"], ["library/100%.pdf", "library/100%.pdf"]]) {
    assert.deepEqual(messageFileLinks(`See [it](${address}).`, resolve).map((link) => link.path), [path], address);
    assert.equal(soloMarkdownLink(`[it](${address})`, resolve)?.path, path, address);
  }
  for (const number of ["#0", "#x110000", "#xD800", "#xFFFE", "#128"]) assert.deepEqual(messageFileLinks(`[it](library/a&${number};b.pdf)`, resolve).map((link) => link.path), ["library/a\uFFFDb.pdf"], number);
});

test("a lone link is one the stack finds too, however long its text", () => {
  for (const label of ["", "a", "n".repeat(1000), "n".repeat(1001), "n".repeat(50_000), "[odd", "![odd", "two\nlines"]) {
    const text = `[${label}](library/a.pdf "Title")`;
    const solo = soloMarkdownLink(text, resolve);
    assert.equal(solo?.path, "library/a.pdf", label.slice(0, 20));
    assert.deepEqual(messageFileLinks(text, resolve).map((link) => link.path), [solo.path], label.slice(0, 20));
  }
  assert.deepEqual(messageFileLinks("[x] ![a](library/a.png) ![b [c](library/c.pdf) [d](library/d.pdf)", resolve).map((link) => [link.text, link.path]), [["c", "library/c.pdf"], ["d", "library/d.pdf"]]);
});

test("a message built to stall the link scan does not", () => {
  const started = performance.now();
  for (const piece of ["[", "[a", "![", "](", "[a](", "[a](b ", '[a](b "', "]", "[a](b.pdf) ["]) messageFileLinks(piece.repeat(50_000), resolve);
  assert.ok(performance.now() - started < 3_000, `${performance.now() - started} ms`);
});

test("links in a code span of any length, on one line or several, are not files", () => {
  const paths = (text: string, streaming = false) => messageFileLinks(text, resolve, streaming).map((link) => link.path);
  const link = "[a](library/a.pdf)";
  for (const code of [`\`\`${link}\`\``, `\`\`x \` ${link}\`\``, `\`\`\`x \`\` ${link}\`\`\``, `\`foo\n${link}\``, `\`\`foo\n${link} \`\nbar\`\``, `- \`foo\n  ${link}\``, `> \`foo\n> ${link}\``, `\\\\\`${link}\``, `x \`y\n2. ${link}\``]) {
    assert.deepEqual(paths(code), [], code);
    assert.deepEqual(paths(`${code} [b](library/b.pdf)`), ["library/b.pdf"], code);
  }
  // Only a run of the same length closes one, a backslash before it included, and no span leaves its block.
  for (const prose of [`\`\`x\` ${link}`, `\`x\`\` ${link} \`\`\``, `\\\`${link}\``, `\`x\\\` ${link}`, `\`x\n\n${link}\``, `- \`x\n- ${link}\``, `# \`x\n${link}\``, `| \`x | ${link} |\n| --- | --- |\n| y\` | z |`, `\`\`\`x\`\`\`\n${link}`, `> \`\`\`\n> x\n\n${link}`]) assert.deepEqual(paths(prose), ["library/a.pdf"], prose);
  // While it is written, a span with no partner yet is code; in a finished message its backticks are text.
  for (const open of [`\`${link}`, `\`\`${link}\``, `\`foo\n${link}\n`, `\`\`foo\n${link}`]) {
    assert.deepEqual(paths(open, true), [], open);
    assert.deepEqual(paths(open), ["library/a.pdf"], open);
  }
  assert.deepEqual(paths(`\`x\n\n${link}`, true), ["library/a.pdf"], "an earlier paragraph's backtick opens nothing here");
});

test("inside a list item's paragraph, only a marker Markdown reads as one starts a new item", () => {
  const paths = (text: string, streaming = false) => messageFileLinks(text, resolve, streaming).map((link) => link.path);
  const line = "![a](/srv/a.png) [a](library/a.pdf)`";
  for (const code of [`- \`foo\n  2. ${line}`, `1. \`foo\n   2. ${line}`, `- - \`foo\n    2. ${line}`, `> - \`foo\n>   2. ${line}`, `- > \`foo\n  > 2. ${line}`, `-\t\`foo\n\t2. ${line}`, `- \`foo\n      - ${line}`]) {
    assert.deepEqual(paths(code), [], code);
    for (let end = code.indexOf("![a]"); end <= code.length; end++) assert.deepEqual(paths(code.slice(0, end), true), [], code.slice(0, end));
  }
  // These start an item, so the backtick before them opens nothing.
  for (const item of [`- \`foo\n  1. ${line}`, `- \`foo\n  - ${line}`, `- \`foo\n- ${line}`, `1. \`foo\n2. ${line}`, `1. \`foo\n   - ${line}`, `- \`foo\n2. ${line}`, `> - \`foo\n>   1. ${line}`]) {
    assert.deepEqual(paths(item), ["library/a.pdf"], item);
    assert.deepEqual(paths(item.slice(0, -1), true), ["library/a.pdf"], item);
  }
  assert.deepEqual(paths("- `[a](library/a.pdf)\n-", true), [], "the next item's marker alone doesn't finish the span before it");
  assert.deepEqual(paths("- x\n\n      [a](library/a.pdf)\n\n  [b](library/b.pdf)"), ["library/b.pdf"], "indented code in an item");
});

test("a message built to stall the code scan does not", () => {
  const lengths = Array.from({ length: 600 }, (_, index) => "`".repeat(index + 1)).join(" ");
  const texts = [
    ...["`", "` ", "`` ` ", "`a\n", "``a\n", "\\`", "\\", "\\\\`", "```a`\n", "> ", "> `\n", "- ", "- `\n", "1. ", "|", "| ` ", "|-", " ", "\t", "\n", "- - ", "* *", "=", "#", "~~~\n"].map((piece) => piece.repeat(100_000)),
    `${"- ".repeat(50_000)}x${"\n".repeat(50_000)}`, `> ${"- ".repeat(50_000)}x\n${">\n".repeat(50_000)}`,
    lengths, `${lengths} ${lengths}`, `${lengths} ${"` x ".repeat(50_000)}`, `a|b\n-|-\n${"|".repeat(300_000)}`, `${"`".repeat(200_000)}a\``, `${" ".repeat(200_000)}x`, `|${" ".repeat(200_000)}x`,
  ];
  for (const text of texts) for (const streaming of [false, true]) {
    const started = performance.now();
    messageFileLinks(`${text}[a](library/a.pdf)`, resolve, streaming);
    assert.ok(performance.now() - started < 1_000, `${performance.now() - started} ms: ${JSON.stringify(text.slice(0, 20))}`);
  }
});

test("the stack caps at twenty-four cards and expands on demand", () => {
  const files = Array.from({ length: 27 }, (_, index) => ({ href: `library/f${index}.pdf`, path: `library/f${index}.pdf`, text: `f${index}` }));
  const page = stackPage(files, false);
  assert.equal(page.files.length, FILE_STACK_LIMIT);
  assert.equal(page.hidden, 3);
  assert.deepEqual(stackPage(files, true), { files, hidden: 0 });
  assert.deepEqual(stackPage(files.slice(0, 24), false), { files: files.slice(0, 24), hidden: 0 });
});

test("glyph kinds map each file family", () => {
  for (const [name, kind] of [
    ["doc.pdf", "pdf"],
    ["sheet.xlsx", "sheet"], ["table.csv", "sheet"], ["table.tsv", "sheet"], ["old.xls", "sheet"], ["sheet.ods", "sheet"],
    ["memo.docx", "doc"], ["memo.doc", "doc"], ["memo.odt", "doc"],
    ["deck.pptx", "slides"], ["deck.ppt", "slides"], ["deck.key", "slides"], ["deck.odp", "slides"],
    ["data.json", "json"],
    ["notes.txt", "text"], ["notes.md", "text"], ["page.html", "text"], ["feed.xml", "text"],
    ["conf.yaml", "text"], ["conf.yml", "text"], ["app.py", "text"], ["app.ts", "text"], ["app.tsx", "text"],
    ["app.js", "text"], ["app.jsx", "text"], ["run.sh", "text"], ["style.css", "text"], ["main.go", "text"],
    ["lib.rs", "text"], ["App.java", "text"],
    ["bundle.zip", "archive"], ["backup.tar", "archive"], ["logs.gz", "archive"], ["pkg.7z", "archive"], ["disk.rar", "archive"],
    ["song.mp3", "audio"], ["song.wav", "audio"], ["song.m4a", "audio"], ["song.ogg", "audio"],
    ["binary.bin", "other"], ["noextension", "other"],
  ] as const) assert.equal(fileGlyphKind(name), kind, name);
});

test("media kinds cover audio, video and image files", () => {
  for (const [name, kind] of [
    ["a.mp3", "audio"], ["a.wav", "audio"], ["a.m4a", "audio"], ["a.ogg", "audio"],
    ["v.mp4", "video"], ["v.mov", "video"], ["v.webm", "video"],
    ["i.png", "image"], ["i.jpg", "image"], ["i.jpeg", "image"], ["i.gif", "image"], ["i.webp", "image"], ["i.svg", "image"],
    ["d.pdf", null], ["t.txt", null],
  ] as const) assert.equal(mediaFileKind(name), kind, name);
  assert.equal(mediaDuration(2.4), "0:02");
  assert.equal(mediaDuration(61), "1:01");
  assert.equal(mediaDuration(NaN), "0:00");
});

test("media rows show three tiles and overlay the count beyond the first two", () => {
  assert.deepEqual(mediaRowTiles(1), { visible: 1, overlay: null });
  assert.deepEqual(mediaRowTiles(3), { visible: MEDIA_ROW_LIMIT, overlay: null });
  assert.deepEqual(mediaRowTiles(4), { visible: 3, overlay: 2 });
  assert.deepEqual(mediaRowTiles(5), { visible: 3, overlay: 3 });
});
