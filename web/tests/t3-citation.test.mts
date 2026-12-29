import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildOnce, entryChunk } from "./support.mts";
import { parseCitationUrl, splitCitations } from "../src/lib/t3Citation.ts";

/** T3 Code's path encoder: encodeURIComponent plus `!'()*`, so no literal `)` reaches the link. */
const encodeSegment = (value: string) => encodeURIComponent(value).replace(/[!'()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** A citation link as T3 Code writes it: the query through URLSearchParams, the path segments escaped. */
const cite = (fields: Record<string, string | number>, label = "Assistant quote", path = ["env-1", "thread-9", "msg:42"]) =>
  `[${label}](t3-citation://v1/${path.map(encodeSegment).join("/")}?${new URLSearchParams(Object.entries(fields).map(([key, value]) => [key, String(value)]))})`;

test("a single citation becomes the quoted passage and the user's comment", () => {
  const text = cite({ text: "Use a jittered backoff.", start: 10, end: 33, prefix: "So ", suffix: " Then", comment: "Why 250 ms?" });
  assert.deepEqual(splitCitations(text), [{ kind: "citation", text: "Use a jittered backoff.", comment: "Why 250 ms?", threadId: "thread-9" }]);
});

test("several citations keep their order between plain text", () => {
  const text = `Two things:\n${cite({ text: "First point", comment: "agree" })}\n${cite({ text: "Second point", comment: "" })}${cite({ text: "Third", comment: "and this" })}\nThanks!`;
  assert.deepEqual(splitCitations(text).map((part) => part.kind === "text" ? `text:${part.text}` : `quote:${part.text}|${part.comment}`), [
    "text:Two things:",
    "quote:First point|agree",
    "quote:Second point|",
    "quote:Third|and this",
    "text:Thanks!",
  ]);
});

test("a missing comment leaves only the passage", () => {
  const [part] = splitCitations(cite({ text: "Only the quote" }));
  assert.deepEqual(part, { kind: "citation", text: "Only the quote", comment: "", threadId: "thread-9" });
});

test("special characters, parentheses and markup survive as text", () => {
  const passage = "Call f(x) (twice) & check <b>bold</b> 'quotes' \"too\" 100% — ünïcödé 🚀\nsecond line";
  const comment = "<img src=x onerror=alert(1)> [link](javascript:alert(1)) + plus";
  const [part] = splitCitations(cite({ text: passage, comment }));
  assert.equal(part.kind, "citation");
  assert.equal(part.kind === "citation" && part.text, passage);
  assert.equal(part.kind === "citation" && part.comment, comment);
  // A literal + in the URL (not T3's encoding) still reads as URLSearchParams decodes it.
  assert.equal(parseCitationUrl("t3-citation://v1/e/t/m?text=a+b")?.text, "a b");
});

test("text glued right after a citation, even a ), stays text", () => {
  const link = "[Assistant quote](t3-citation://v1/e/t/m?text=hi)";
  assert.deepEqual(splitCitations(`${link}:)`), [
    { kind: "citation", text: "hi", comment: "", threadId: "t" },
    { kind: "text", text: ":)" },
  ]);
  assert.deepEqual(splitCitations(`${cite({ text: "f(x)", comment: "(really?)" })}) and (more)`), [
    { kind: "citation", text: "f(x)", comment: "(really?)", threadId: "thread-9" },
    { kind: "text", text: ") and (more)" },
  ]);
});

test("links built the way T3 Code builds them decode cleanly", () => {
  const passage = "Retry (with jitter) after 250 ms!";
  const comment = "Why not 'exponential'*? (asking)";
  const link = cite({ text: passage, start: 4, end: 37, comment }, "Assistant quote", ["env (1)", "thread's 9", "msg*42"]);
  // URLSearchParams writes spaces as + and parentheses as %28/%29; the path escapes !'()* too.
  assert.match(link, /text=Retry\+%28with\+jitter%29\+after\+250\+ms%21/u);
  assert.doesNotMatch(link.slice("[Assistant quote](".length, -1), /[()\s]/u);
  assert.deepEqual(splitCitations(`See ${link} thanks`), [
    { kind: "text", text: "See" },
    { kind: "citation", text: passage, comment, threadId: "thread's 9" },
    { kind: "text", text: "thanks" },
  ]);
});

test("malformed links stay as the text they were", () => {
  const plain = "No citation here [Assistant quote](https://example.com)";
  assert.deepEqual(splitCitations(plain), [{ kind: "text", text: plain }]);
  for (const broken of [
    "[Assistant quote](t3-citation://v2/e/t/m?text=x)",
    "[Assistant quote](t3-citation://v1/e/t/m?comment=no-text)",
    "[Assistant quote](t3-citation://v1/e/t/m?text=unclosed",
    "[Assistant quote](t3-citation://v1/e/t/m?text=%E0%A4%A)",
  ]) {
    const parts = splitCitations(broken);
    if (broken.includes("%E0%A4%A)")) {
      // A broken percent escape is kept literally by URLSearchParams, never thrown.
      assert.equal(parts[0].kind, "citation");
      continue;
    }
    assert.deepEqual(parts, [{ kind: "text", text: broken }], broken);
  }
  assert.equal(parseCitationUrl("not a url"), null);
  assert.equal(parseCitationUrl("https://v1/e/t/m?text=x"), null);
  // One bad link doesn't take a good one down with it.
  const mixed = `[Assistant quote](t3-citation://v9/x?text=a) then ${cite({ text: "good", comment: "ok" })}`;
  assert.deepEqual(splitCitations(mixed).map((part) => part.kind), ["text", "citation"]);
});

test("the bubble renders citations as a quote and text, with no HTML from the link", async () => {
  const componentPath = fileURLToPath(new URL("../src/components/UserMessageText.tsx", import.meta.url));
  const citationPath = fileURLToPath(new URL("../src/components/CitationText.tsx", import.meta.url));
  const bundle = await buildOnce({
    configFile: false,
    logLevel: "silent",
    plugins: [{
      name: "t3-citation-test",
      resolveId: (id) => id.endsWith("virtual:t3-citation-test") ? "\0t3-citation-test" : undefined,
      load: (id) => id === "\0t3-citation-test" ? `
        export { UserMessageText } from ${JSON.stringify(componentPath)};
        export { default as CitationText } from ${JSON.stringify(citationPath)};
        export { createElement } from "react";
        export { renderToStaticMarkup } from "react-dom/server";
      ` : undefined,
    }],
    ssr: { noExternal: true },
    build: { ssr: "virtual:t3-citation-test", write: false, rollupOptions: { output: { codeSplitting: false } } },
  });
  const entry = entryChunk(bundle);
  assert.ok(entry);
  globalThis.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} } as Partial<Storage> as Storage;
  globalThis.window ??= {} as typeof globalThis.window;
  const temporary = await mkdtemp(join(tmpdir(), "bot-t3-citation-test-"));
  let loaded;
  try {
    const output = join(temporary, "citation.mjs");
    await writeFile(output, entry.code);
    loaded = await import(pathToFileURL(output).href);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  const { UserMessageText, CitationText, createElement: h, renderToStaticMarkup: render } = loaded;
  const message = `Look:\n${cite({ text: "<script>alert(1)</script>", comment: "<b>no</b>" })}`;
  const html = render(h(CitationText, { text: message, muted: false, Text: UserMessageText, h }));
  assert.match(html, /<blockquote class="chat-citation"[^>]*>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/blockquote>/u);
  assert.match(html, /&lt;b&gt;no&lt;\/b&gt;/u);
  assert.doesNotMatch(html, /t3-citation:|<script|<b>/u);
  assert.match(html, /Look:/u);
  // The bubble loads the citation view on first use; until then it shows the message as text.
  const waiting = render(h(UserMessageText, { text: message }));
  assert.doesNotMatch(waiting, /<script|<b>|<blockquote/u);
  assert.match(waiting, /t3-citation:\/\/v1/u);
  // A link that doesn't parse stays raw text beside a good one, and never loads the view again.
  const mixed = render(h(CitationText, { text: `[Assistant quote](t3-citation://v9/x?text=a) and ${cite({ text: "good" })}`, muted: false, Text: UserMessageText, h }));
  assert.match(mixed, /<span class="chat-citation-text">\[Assistant quote\]\(t3-citation:\/\/v9\/x\?text=a\) and<\/span>/u);
  assert.match(mixed, /<blockquote class="chat-citation" title="good">good<\/blockquote>/u);
  // A message with no citation renders exactly as before.
  assert.equal(render(h(UserMessageText, { text: "plain <i>text</i>" })), "plain &lt;i&gt;text&lt;/i&gt;");
});
