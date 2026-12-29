import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { JSDOM } from "jsdom";
import { buildOnce, entryChunk } from "./support.mts";
import { fileURLToPath } from "node:url";

// Actual Markdown parser, KaTeX, Mermaid renderer and DOMPurify. jsdom has no
// layout engine: only SVG text/bounds metrics are approximated. These assertions
// verify content, security and interactions, never diagram geometry or parity.
const window = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://rich-markdown.test", pretendToBeVisual: true }).window;
for (const key of ["window", "document", "navigator", "Element", "HTMLElement", "SVGElement", "DOMParser", "MutationObserver", "CSSStyleSheet", "getComputedStyle", "Node", "Event", "MouseEvent", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
Object.defineProperty(window.SVGElement.prototype, "getComputedTextLength", { configurable: true, value() { return (this.textContent ?? "").length * 8; } });
Object.defineProperty(window.SVGElement.prototype, "getBBox", { configurable: true, value() { return { x: 0, y: 0, width: Math.max(16, (this.textContent ?? "").length * 8), height: 20 }; } });
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "bot-rich-markdown-"));
await symlink(fileURLToPath(new URL("../node_modules/", import.meta.url)), join(directory, "node_modules"), "junction");
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "rich-markdown-test-entry", resolveId: (id) => id.endsWith("virtual:rich-markdown-tests") ? "\0rich-markdown-tests" : undefined,
    load: (id) => id === "\0rich-markdown-tests" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { RichMarkdown } from ${JSON.stringify(src + "components/RichMarkdown.tsx")};
      export { renderMermaid } from ${JSON.stringify(src + "components/MermaidDiagram.tsx")};
      export { stabilizeIncompleteMarkdown } from ${JSON.stringify(src + "lib/streamingMarkdown.ts")};
      export { createTurnItemBatcher } from ${JSON.stringify(src + "lib/turnItemBatch.ts")};
      export { sameEntry, stableEntries } from ${JSON.stringify(src + "lib/sameEntry.ts")};` : undefined }],
  ssr: { noExternal: true, external: ["mermaid", "dompurify", "katex"] },
  build: { ssr: "virtual:rich-markdown-tests", write: false },
});
for (const output of bundle.output) if (output.type === "chunk") await writeFile(join(directory, output.fileName), output.code);
const entry = entryChunk(bundle);
assert.ok(entry);
const { createElement: h, act, createRoot, RichMarkdown, renderMermaid, stabilizeIncompleteMarkdown, createTurnItemBatcher, sameEntry, stableEntries } = await import(pathToFileURL(join(directory, entry.fileName)).href);
let root, host, copied;
beforeEach(() => {
  copied = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => copied.push(text) } });
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); document.documentElement.classList.remove("dark"); });
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } window.close(); await rm(directory, { recursive: true, force: true }); });
const render = async (text, props = {}) => {
  await act(async () => root.render(h(RichMarkdown, props, text)));
  // The first formula loads KaTeX and shows its source until then.
  if (document.querySelector(".rich-math-literal")) await waitFor(() => !document.querySelector(".rich-math-literal"));
};
const click = async (button) => { assert.ok(button); await act(async () => button.click()); };
const waitFor = async (predicate) => {
  const deadline = Date.now() + 7000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail("Expected renderer state did not appear.");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
};

test("actual parser renders dollar and backslash inline/display math with accessible MathML", async () => {
  await render("Inline $x^2+1$ and \\(\\frac{1}{2}\\).\n\n$$\na^2+b^2=c^2\n$$\n\n\\[E=mc^2\\]");
  assert.equal(document.querySelectorAll(".rich-math").length, 4);
  assert.equal(document.querySelectorAll(".rich-math-display").length, 2);
  assert.equal(document.querySelectorAll("math").length, 4);
  assert.equal(document.querySelectorAll("annotation[encoding='application/x-tex']").length, 4);
  assert.equal(document.querySelector("annotation").textContent, "x^2+1");
  assert.equal(document.querySelector(".md-code-block"), null);
});

test("two prices on one line stay text while inline math still renders", async () => {
  await render("Groq costs about $36 for all 888 hours at $0.04/hour, or about $99 with large-v3. Area is $x^2$.");
  const paragraph = document.querySelector("p");
  assert.match(paragraph.textContent, /about \$36 for all 888 hours at \$0\.04\/hour, or about \$99 with large-v3/);
  assert.equal(document.querySelectorAll(".katex").length, 1, "only the formula is math");
  assert.match(document.querySelector(".katex annotation").textContent, /x\^2/);
});

test("prices stay text wherever the dollar sign is written, and links between them still work", async () => {
  for (const text of [
    "Rates are [50–80 $](https://example.com/rates) an hour. Monthly 1.500 $, about 60 $/hour.",
    "First year 8,20 $, renewal 14,20 $/year.", "Use the $10'a plan, then 20$.", "It costs $72K now and $5, then 10$.",
    "The order was $71.88 (tip ($6.41)).", "Set $HOME and $PATH, or $HOME/$USER.", "Pay $5, then run `echo $x$`.",
  ]) {
    await render(text);
    assert.equal(document.querySelector(".katex"), null, text);
    assert.equal(document.body.textContent, text.replace(/\[(.*?)\]\(.*?\)/g, "$1").replaceAll("`", ""));
  }
  await render("Rates are [50–80 $](https://example.com/rates) an hour. Monthly 1.500 $.");
  assert.equal(document.querySelector("a").getAttribute("href"), "https://example.com/rates");
  await render("**8,20 $** then **14,20 $/year**, and a \\$5 to \\$6 range");
  assert.deepEqual([...document.querySelectorAll("strong")].map((el) => el.textContent), ["8,20 $", "14,20 $/year"]);
  assert.match(document.body.textContent, /a \$5 to \$6 range/);
});

test("formulas still render next to prices, including ones that start with a number", async () => {
  await render("Between $N$ and $2x + 1$, ($\\to$), **$k+1$**, $5$, $88.9\\% < 90\\%$ and $2^n$ for $36.\n\n$$x$$");
  assert.deepEqual([...document.querySelectorAll("annotation")].map((el) => el.textContent), ["N", "2x + 1", "\\to", "k+1", "5", "88.9\\% < 90\\%", "2^n", "x"]);
  await render("The $n$th term, the $2^k$th power and the $i$-th element, but $HOME/$USER and $FOO$BAR stay text.");
  assert.deepEqual([...document.querySelectorAll("annotation")].map((el) => el.textContent), ["n", "2^k", "i"]);
  assert.match(document.body.textContent, /but \$HOME\/\$USER and \$FOO\$BAR stay text\.$/);
  await render("Sums $2+3$, $1 + 2 = 3$, $0 < x < 1$, $1/2$ and $88.9 \\% < 90 \\%$.");
  assert.deepEqual([...document.querySelectorAll("annotation")].map((el) => el.textContent), ["2+3", "1 + 2 = 3", "0 < x < 1", "1/2", "88.9 \\% < 90 \\%"]);
});

test("a price never opens a formula that runs into prose, links or bold", async () => {
  for (const text of [
    "Price $36 for [x^2](https://example.com), or 80$.", "Cost $5 for \\alpha then 6$ ok", "Monthly 1.500 $, total 60$.",
    "Rates are [50–80 $](https://example.com/rates). Monthly 1.500$.", "**8,20 $** then **14,20$**",
  ]) {
    await render(text);
    assert.equal(document.querySelector(".katex"), null, text);
    if (text.includes("](")) assert.ok(document.querySelector("a[href^='https://example.com']"), text);
  }
  await render("Monthly 1.500 $, area is ($\\frac{1}{2}$).");
  assert.deepEqual([...document.querySelectorAll("annotation")].map((el) => el.textContent), ["\\frac{1}{2}"]);
});

test("bold closes before a suffix, and approximate amounts are not struck through", async () => {
  await render('Moved from **"Open"**den. **Note:**text. About ~5 days (~6) and ~~gone~~');
  assert.deepEqual([...document.querySelectorAll("strong")].map((el) => el.textContent), ['"Open"', "Note:"]);
  assert.deepEqual([...document.querySelectorAll("del")].map((el) => el.textContent), ["gone"]);
  await render("a ~$55) + b (~$10) c **bold**, *em* and ***both***");
  assert.equal(document.querySelector("del"), null);
  assert.equal(document.querySelectorAll("strong").length, 2);
  assert.equal(document.querySelectorAll("em").length, 2);
  await render("**outer (**inner**)**");
  assert.deepEqual([...document.querySelectorAll("strong")].map((el) => el.textContent), ["outer (inner)", "inner"]);
});

test("a suffix after a host is not part of the link", async () => {
  await render("Open http://localhost:3100'de, or https://example.com/wiki/Wendy's now.");
  assert.deepEqual([...document.querySelectorAll("a")].map((el) => [el.getAttribute("href"), el.textContent]), [
    ["http://localhost:3100", "http://localhost:3100"], ["https://example.com/wiki/Wendy's", "https://example.com/wiki/Wendy's"]]);
  assert.match(document.body.textContent, /3100'de, or/);
  await render("[http://example.com's](https://en.wikipedia.org/wiki/Wendy's)");
  assert.equal(document.querySelector("a").getAttribute("href"), "https://en.wikipedia.org/wiki/Wendy's");
});

test("placeholders are readable while real HTML stays hidden", async () => {
  await render("Run install <name> in <weeks-old folder>, <b>now</b>.<br>Next <img src=x onerror=alert(1)><script>alert(1)</script>");
  assert.match(document.body.textContent, /^Run install <name> in <weeks-old folder>, now\.\s*Next/);
  assert.equal(document.querySelectorAll("br").length, 1);
  assert.equal(document.querySelector("img,script,b"), null);
  await render("Pass <br-code>, <input-file> and <img-url> to [open <name>](https://example.com), not <div/> or <svg onload=alert(1)/>.");
  assert.equal(document.body.textContent.trim(), "Pass <br-code>, <input-file> and <img-url> to open <name>, not  or .");
  assert.equal(document.querySelector("br,svg,div"), null);
});

test("a long line of unmatched dollars and tags parses in linear time", async () => {
  const time = async (n) => { const started = performance.now(); await render("$a $$ ".repeat(n) + "<x>".repeat(n)); return performance.now() - started; };
  await time(200);
  const small = await time(1000), large = await time(4000);
  assert.ok(large < small * 10 + 200, `${small} ms, then ${large} ms for four times the text`);
});

test("code, GFM, Bot references and caller navigation survive the math extension", async () => {
  let clicked;
  await render("Ask @Beta. Keep `\\(x\\)` and `$cash$` literal. Price: $25.\n\n| Name | Value |\n| --- | --- |\n| sample | yes |\n\n```js\nconst value = '$x$ \\(x\\)';\n```\n\n```math\nx^2\n```", {
    bots: [{ slug: "beta", name: "Beta" }],
    components: { a: ({ href, children }) => h("button", { onClick: () => { clicked = href; }, "data-link": href }, children) },
  });
  assert.equal(document.querySelector("table tbody td").textContent, "sample");
  assert.deepEqual([...document.querySelectorAll("p > code")].map((code) => code.textContent), ["\\(x\\)", "$cash$"]);
  assert.equal(document.querySelectorAll(".rich-math").length, 0);
  assert.deepEqual([...document.querySelectorAll(".md-code-block pre")].map((pre) => pre.textContent), ["const value = '$x$ \\(x\\)';\n", "x^2\n"]);
  await click(document.querySelector('[data-link="bot:beta"]'));
  assert.equal(clicked, "bot:beta");
});

test("code, preview and table actions keep usable targets in both table layouts", async () => {
  const style = document.createElement("style");
  style.textContent = await readFile(join(src, "styles/chat.css"), "utf8") + "\n" +
    await readFile(join(src, "components/HtmlRender.css"), "utf8");
  host.className = "md";
  document.body.append(style);
  await render([
    "```html\n<p>Sample</p>\n```",
    "```js\nconsole.log(42)\n```",
    "| Item |\n| --- |\n| Alpha |",
    "| Item |\n| --- |\n| A |\n| B |\n| C |\n| D |",
  ].join("\n\n"));
  await waitFor(() => host.querySelector(".code-block-preview-tabs"));
  const actions = [...host.querySelectorAll('.code-block-preview-tab, .code-copy-button, [aria-label="Copy table as PNG"]')];
  assert.equal(actions.length, 6);
  for (const action of actions) {
    assert.ok(parseFloat(getComputedStyle(action).minHeight) >= 30, action.outerHTML);
  }

  // jsdom has no pointer hardware. Apply the coarse-pointer declarations to the same controls.
  const touch = document.createElement("style");
  touch.textContent = Array.from(style.sheet!.cssRules)
    .filter((rule): rule is CSSMediaRule => rule instanceof window.CSSMediaRule)
    .filter((rule) => /pointer:\s*coarse/.test(rule.conditionText))
    .flatMap((rule) => Array.from(rule.cssRules, (child) => child.cssText)).join("\n");
  document.body.append(touch);
  for (const action of actions) {
    assert.ok(parseFloat(getComputedStyle(action).minHeight) >= 40, action.outerHTML);
  }
  const copy = host.querySelector(".code-block-preview-code .code-copy-button");
  await click(copy);
  assert.equal(copy.getAttribute("aria-label"), "Copied");
  assert.deepEqual(copied, ["<p>Sample</p>"]);
});

test("only a table that overflows becomes a focusable group with a visible hint", async () => {
  const observers: Array<() => void> = [];
  const previous = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class { constructor(callback: () => void) { observers.push(callback); } observe() {} disconnect() {} } as unknown as typeof ResizeObserver;
  try {
    await render("| Name | Value |\n| --- | --- |\n| sample | yes |");
    const box = document.querySelector<HTMLElement>(".md-table");
    assert.ok(box);
    const scroll = box.querySelector<HTMLElement>(".md-table-scroll");
    assert.ok(scroll);
    assert.equal(box.querySelector("table").parentElement, scroll, "the table scrolls inside its own box");
    assert.equal(scroll.hasAttribute("tabindex"), false, "a table that fits adds no tab stop");
    assert.equal(box.querySelector(".md-table-hint"), null);
    // jsdom has no layout: report the numbers a browser would, then wake the observer.
    Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 300 });
    Object.defineProperty(scroll, "scrollWidth", { configurable: true, value: 520 });
    await act(async () => { for (const notify of observers) notify(); });
    assert.equal(scroll.getAttribute("tabindex"), "0");
    assert.equal(scroll.getAttribute("role"), "group");
    assert.equal(scroll.getAttribute("aria-label"), "Table");
    const hint = document.getElementById(scroll.getAttribute("aria-describedby") ?? "");
    assert.ok(hint);
    assert.equal(hint.textContent, "Scroll horizontally for more columns.");
    assert.equal(box.dataset.scrollable, "true");
    assert.equal(box.dataset.atEnd, "false");
    scroll.scrollLeft = 220;
    await act(async () => { scroll.dispatchEvent(new window.Event("scroll", { bubbles: true })); });
    assert.equal(box.dataset.atEnd, "true", "the edge fade stops once the last column shows");
    assert.equal(hint.isConnected, true, "the hint stays for screen readers");
  } finally { globalThis.ResizeObserver = previous; }
});

test("interactive tables keep filtering, sorting and overflow scrolling when growing past three rows", async () => {
  const observed: Array<Element> = [];
  const callbacks: Array<() => void> = [];
  const previous = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback: () => void) { callbacks.push(callback); }
    observe(target: Element) { observed.push(target); }
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  try {
    const shortTable = "| Item | Price |\n| --- | --- |\n| Pear | $30 |\n| Apple | $10 |\n| Plum | $20 |";
    await render(shortTable);
    assert.equal(document.querySelector(".md-table-toolbar"), null, "short tables stay compact");

    const longTable = `${shortTable}\n| Fig | $5 |`;
    await render(longTable);
    const box = document.querySelector<HTMLElement>(".md-table");
    const scroll = box?.querySelector<HTMLElement>(".md-table-scroll");
    const nextTable = box?.querySelector("table");
    assert.ok(box && scroll && nextTable);
    assert.ok(box.querySelector(".md-table-toolbar"), "tables over three rows get the filter bar");
    assert.match(box.querySelector(".md-table-toolbar")!.textContent ?? "", /4 \/ 4/);
    assert.ok(observed.includes(nextTable), "ResizeObserver attaches to the interactive table");

    // Sort by Price ascending, then descending.
    const priceHeader = box.querySelectorAll("thead th")[1];
    await click(priceHeader);
    assert.deepEqual([...box.querySelectorAll("tbody tr td:first-child")].map((td) => td.textContent), ["Fig", "Apple", "Plum", "Pear"]);
    await click(priceHeader);
    assert.deepEqual([...box.querySelectorAll("tbody tr td:first-child")].map((td) => td.textContent), ["Pear", "Plum", "Apple", "Fig"]);

    // Filter rows via the toolbar input.
    const input = box.querySelector<HTMLInputElement>('input[type="search"]')!;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "apple");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    assert.deepEqual([...box.querySelectorAll("tbody tr td:first-child")].map((td) => td.textContent), ["Apple"]);
    assert.match(box.querySelector(".md-table-toolbar")!.textContent ?? "", /1 \/ 4/);

    // Overflow still activates accessible scroll attributes on the interactive table.
    Object.defineProperty(scroll, "clientWidth", { configurable: true, value: 260 });
    Object.defineProperty(scroll, "scrollWidth", { configurable: true, value: 480 });
    await act(async () => { callbacks[callbacks.length - 1](); });
    assert.equal(scroll.getAttribute("tabindex"), "0");
    assert.equal(box.dataset.scrollable, "true");
    assert.ok(box.querySelector(".md-table-hint"));
  } finally { globalThis.ResizeObserver = previous; }
});

test("untrusted math cannot create links, remote images or HTML and malformed math remains readable", async () => {
  await render("$\\href{javascript:alert(1)}{click}$\n\n$\\includegraphics{https://example.invalid/private}$\n\n$\\htmlClass{injected}{x}$\n\n$\\frac{$");
  assert.equal(document.querySelector("a,img,.injected,script"), null);
  assert.ok(document.querySelector(".katex-error"));
  assert.match(document.body.textContent, /\\frac\{/);
});

test("real Mermaid parser and engine produce nodes/edges and enforce the SVG boundary", async () => {
  const source = '%%{init: {"securityLevel":"loose","htmlLabels":true,"themeCSS":"@import url(https://example.invalid/style);"}}%%\nflowchart LR\nA["Input <img src=x onerror=alert(1)>"] --> B[Result]\nclick A href "javascript:alert(1)"';
  const svg = await renderMermaid(source, "light", "rich-mermaid-security");
  const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
  assert.equal(parsed.documentElement.localName, "svg");
  assert.match(parsed.documentElement.textContent, /Input/);
  assert.match(parsed.documentElement.textContent, /Result/);
  assert.ok(parsed.querySelector("path"), "engine generated an actual edge");
  assert.equal(parsed.querySelector("a,script,foreignObject,image,use,animate,set"), null);
  assert.equal(parsed.querySelector('[href],[onclick],[onerror]'), null);
  assert.doesNotMatch(svg, /@import|https:\/\/example\.invalid\/style/);
  await assert.rejects(renderMermaid("not a valid diagram", "light", "rich-mermaid-invalid"));
});

test("diagram source/copy, retry and source replacement use actual render outcomes", { timeout: 15000 }, async () => {
  const invalid = "not a valid diagram <literal>";
  await render("```mermaid\n" + invalid + "\n```");
  await waitFor(() => document.querySelector('[data-diagram-state="error"]'));
  assert.equal(document.querySelector(".mermaid-source").textContent, invalid);
  await click(document.querySelector('[aria-label="Copy diagram source"]'));
  assert.deepEqual(copied, [invalid]);
  assert.ok(document.querySelector('[aria-label="Copied"]'));
  await click([...document.querySelectorAll("button")].find((button) => button.textContent.includes("Try again")));
  await waitFor(() => document.querySelector('[data-diagram-state="error"]'));
  await click([...document.querySelectorAll("button")].find((button) => button.textContent === "Source"));
  const valid = "flowchart LR\nA[Start] --> B[Finish]";
  await render("```mermaid\n" + valid + "\n```");
  assert.equal(document.querySelector<HTMLElement>(".mermaid-card").dataset.diagramState, "loading");
  assert.equal(document.querySelector(".mermaid-toolbar button").getAttribute("aria-pressed"), "true");
  assert.equal(document.querySelector(".mermaid-source").textContent, valid);
  await waitFor(() => document.querySelector('[data-diagram-state="ready"]'));
  await click([...document.querySelectorAll("button")].find((button) => button.textContent === "Source"));
  assert.match(document.querySelector(".mermaid-canvas svg").textContent, /Finish/);
  assert.equal(document.querySelector(".mermaid-source"), null);
  await click(document.querySelector('[aria-label="Copy diagram source"]'));
  assert.deepEqual(copied, [invalid, valid]);
});

test("concurrent diagrams keep their own theme and renderer errors do not poison the queue", async () => {
  const source = "flowchart LR\nA[One] --> B[Two]";
  const [light, dark] = await Promise.all([renderMermaid(source, "light", "rich-theme-light"), renderMermaid(source, "dark", "rich-theme-dark")]);
  assert.match(light, /One/); assert.match(dark, /Two/);
  const lightStyle = new DOMParser().parseFromString(light, "image/svg+xml").querySelector("style").textContent;
  const darkStyle = new DOMParser().parseFromString(dark, "image/svg+xml").querySelector("style").textContent;
  assert.match(lightStyle, /#eee/);
  assert.match(darkStyle, /#1f2020/);
  await assert.rejects(renderMermaid("bad diagram", "light", "rich-queue-error"));
  assert.match(await renderMermaid(source, "light", "rich-queue-recovered"), /Two/);
});


test("diagram preview opens the rendered drawing, zooms and returns without changing source", async () => {
  const source = "flowchart LR\nA[Preview] --> B[Return]";
  await render("```mermaid\n" + source + "\n```");
  await waitFor(() => document.querySelector('[data-diagram-state="ready"]'));
  await click(document.querySelector('[aria-label="Open diagram preview"]'));
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  assert.match(dialog.textContent, /Preview/);
  assert.equal(dialog.querySelectorAll("svg").length > 0, true);
  await click(dialog.querySelector('[aria-label="Zoom in"]'));
  assert.equal(dialog.querySelector('[aria-label="Zoom level"]').textContent, "125%");
  await click(dialog.querySelector('[aria-label="Reset zoom"]'));
  assert.equal(dialog.querySelector('[aria-label="Zoom level"]').textContent, "100%");
  await click(dialog.querySelector('[aria-label="Close"]'));
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(document.querySelector<HTMLElement>('.mermaid-card').dataset.diagramState, "ready");
  await click(document.querySelector('[aria-label="Copy diagram source"]'));
  assert.deepEqual(copied, [source]);
});

test("streaming incomplete markdown stabilizes bold, italic, code, links, images, tables, and display math without raw delimiter flicker", async () => {
  // Unfinished bold (including trailing space and bare opener), italic, bold+italic, strikethrough, inline code.
  await render("Hello **world", { isAnimating: true });
  assert.equal(document.querySelector("strong")?.textContent, "world");
  assert.doesNotMatch(document.body.textContent, /\*\*/);

  await render("This is **very ", { isAnimating: true });
  assert.equal(document.querySelector("strong")?.textContent, "very");
  assert.doesNotMatch(document.body.textContent, /\*\*/);

  await render("Hello **", { isAnimating: true });
  assert.equal(document.body.textContent.trim(), "Hello");

  await render("Check *italic and ~~deleted", { isAnimating: true });
  assert.equal(document.querySelector("em")?.textContent, "italic and deleted");
  assert.equal(document.querySelector("del")?.textContent, "deleted");

  await render("Use `const total = 42", { isAnimating: true });
  assert.equal(document.querySelector("p > code")?.textContent, "const total = 42");

  // Prices, single tildes, and snake_case identifiers stay literal while streaming.
  await render("Price $36 (~5 days) for my_var_name and **bold", { isAnimating: true });
  assert.equal(document.querySelector("del"), null);
  assert.equal(document.querySelector("em"), null);
  assert.equal(document.querySelector(".katex"), null);
  assert.equal(document.querySelector("strong")?.textContent, "bold");
  assert.match(document.body.textContent, /Price \$36 \(~5 days\) for my_var_name and bold/);

  // Incomplete links and images become quiet non-clickable placeholders instead of raw markdown.
  await render("Read [the guide](https://example.com/do", { isAnimating: true });
  assert.equal(document.querySelector("a"), null, "incomplete links are not clickable yet");
  assert.equal(document.querySelector('[data-incomplete-link="true"]')?.textContent, "the guide");
  assert.doesNotMatch(document.body.textContent, /https:\/\/example/);

  await render("Read [the guide](https://example.com/docs)", { isAnimating: true });
  assert.equal(document.querySelector('[data-incomplete-link="true"]'), null);
  assert.equal(document.querySelector("a")?.getAttribute("href"), "https://example.com/docs");

  await render("Chart: ![Latency](https://example.com/lat.p", { isAnimating: true });
  assert.equal(document.querySelector("img"), null);
  assert.equal(document.querySelector('[data-incomplete-image="true"]')?.textContent, "Latency");

  // Incomplete GFM table separator stabilizes immediately into a real table.
  await render("| Service | Status |\n| ---", { isAnimating: true });
  assert.ok(document.querySelector("table"), "partial separator renders as a table without raw pipes");
  assert.deepEqual([...document.querySelectorAll("thead th")].map((th) => th.textContent), ["Service", "Status"]);

  // Incomplete fenced code block and display math stabilize cleanly.
  await render("```ts\nconst answer = 42;", { isAnimating: true });
  assert.equal(document.querySelector(".md-code-block")?.getAttribute("data-code-language"), "ts");
  assert.match(document.querySelector(".md-code-block pre")?.textContent ?? "", /const answer = 42;/);

  await render("$$\na^2 + b^2", { isAnimating: true });
  assert.equal(document.querySelectorAll(".rich-math-display").length, 1);
  assert.equal(document.querySelector("annotation")?.textContent?.trim(), "a^2 + b^2");

  // Complete markdown is untouched by stabilization.
  const complete = "Keep **bold**, `code`, [link](https://example.com), ~5 days, and $36 intact.";
  assert.equal(stabilizeIncompleteMarkdown(complete), complete);
});

test("streaming mermaid fence stays calm until closed, then renders ready without losing the card", { timeout: 15000 }, async () => {
  await render("```mermaid\nflowchart LR\nA[Start] --> ", { isAnimating: true });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 250)));
  assert.equal(document.querySelector<HTMLElement>(".mermaid-card")?.dataset.diagramState, "loading");

  await render("```mermaid\nflowchart LR\nA[Start] --> B[Done]\n```", { isAnimating: false });
  await waitFor(() => document.querySelector('[data-diagram-state="ready"]'));
  assert.match(document.querySelector(".mermaid-canvas svg")?.textContent ?? "", /Done/);
});

test("interactive table sort and filter state survive streaming updates and stream completion", async () => {
  const table = "| Item | Price |\n| --- | --- |\n| Pear | $30 |\n| Apple | $10 |\n| Plum | $20 |\n| Fig | $5 |";
  await render(`${table}\n\nSummary: **still writ`, { isAnimating: true });

  const box = document.querySelector<HTMLElement>(".md-table");
  assert.ok(box);
  const priceHeader = box.querySelectorAll("thead th")[1];
  await click(priceHeader);
  assert.deepEqual([...box.querySelectorAll("tbody tr td:first-child")].map((td) => td.textContent), ["Fig", "Apple", "Plum", "Pear"]);

  const input = box.querySelector<HTMLInputElement>('input[type="search"]')!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, "p");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  assert.deepEqual([...box.querySelectorAll("tbody tr td:first-child")].map((td) => td.textContent), ["Apple", "Plum", "Pear"]);

  // Stream more tokens into the trailing paragraph, then complete the stream.
  await render(`${table}\n\nSummary: **still writing more**`, { isAnimating: true });
  await render(`${table}\n\nSummary: **still writing more** — done.`, { isAnimating: false });

  const afterBox = document.querySelector<HTMLElement>(".md-table");
  assert.equal(afterBox, box, "the interactive table stays mounted across stream completion");
  assert.equal(afterBox?.querySelector<HTMLInputElement>('input[type="search"]')?.value, "p");
  assert.deepEqual([...afterBox!.querySelectorAll("tbody tr td:first-child")].map((td) => td.textContent), ["Apple", "Plum", "Pear"]);
  assert.match(afterBox!.querySelectorAll("thead th")[1].textContent ?? "", /▲/);
});

test("1-frame turn-item batcher coalesces bursts per animation frame and structural entry equality keeps unchanged rows stable", () => {
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  let frames: Array<() => void> = [];
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: ((cb: FrameRequestCallback) => frames.push(() => cb(0))) as unknown as typeof requestAnimationFrame,
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    value: ((id: number) => { frames[id - 1] = () => {}; }) as unknown as typeof cancelAnimationFrame,
  });
  try {
    const flushed: Array<Array<[string, Map<string, { text: string }>]>> = [];
    const batcher = createTurnItemBatcher({ onFlush: (batch) => flushed.push(batch), fallbackMs: 500 });

    for (let i = 1; i <= 30; i++) batcher.queue("t1", "m1", { text: "a".repeat(i) });
    batcher.queue("t1", "m2", { text: "second" });
    assert.equal(flushed.length, 0, "deltas wait for the next animation frame");
    assert.equal(frames.length, 1, "only one frame is scheduled for the whole burst");
    assert.equal(batcher.pendingCount(), 2, "updates for the same item coalesce");

    const due = frames;
    frames = [];
    for (const run of due) run();
    assert.equal(flushed.length, 1, "31 updates commit in one frame");
    assert.equal(flushed[0][0][1].get("m1")?.text, "a".repeat(30));
    assert.equal(flushed[0][0][1].get("m2")?.text, "second");
    assert.equal(batcher.pendingCount(), 0);

    // Synchronous flush commits immediately without waiting for a frame.
    batcher.queue("t1", "m1", { text: "final" });
    batcher.flush();
    assert.equal(flushed.length, 2);
    assert.equal(flushed[1][0][1].get("m1")?.text, "final");
    batcher.clear();

    // Structural entry equality retains previous object identity for unchanged entries.
    const prev = [
      { id: "tg-1", kind: "tool-group", calls: [{ id: "c1", label: "a.ts", status: "completed" }] },
      { id: "m1", kind: "bot", text: "Hello", streaming: true },
    ];
    const next = [
      { id: "tg-1", kind: "tool-group", calls: [{ id: "c1", label: "a.ts", status: "completed" }] },
      { id: "m1", kind: "bot", text: "Hello world", streaming: true },
    ];
    assert.equal(sameEntry(prev[0], next[0]), true);
    assert.equal(sameEntry(prev[1], next[1]), false);
    const stabilized = stableEntries(prev, next);
    assert.equal(stabilized[0], prev[0], "unchanged tool-group keeps exact object reference");
    assert.notEqual(stabilized[1], prev[1], "changed streaming message gets updated entry");
    assert.equal(stableEntries(prev, prev.map((e) => JSON.parse(JSON.stringify(e)))), prev, "fully identical rebuild returns the previous array");
  } finally {
    Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: originalRaf });
    Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: originalCancel });
  }
});
