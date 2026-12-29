import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import { buildOnce, entryChunk } from "./support.mts";

const jsdom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://mermaid-security.test",
  pretendToBeVisual: true,
});
const { window } = jsdom;
for (const key of [
  "window",
  "document",
  "navigator",
  "Element",
  "HTMLElement",
  "SVGElement",
  "DOMParser",
  "XMLSerializer",
  "MutationObserver",
  "CSSStyleSheet",
  "getComputedStyle",
  "Node",
  "Event",
  "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (window as Record<string, unknown>)[key] });
}
Object.defineProperty(window.SVGElement.prototype, "getComputedTextLength", {
  configurable: true,
  value() {
    return (this.textContent ?? "").length * 8;
  },
});
Object.defineProperty(window.SVGElement.prototype, "getBBox", {
  configurable: true,
  value() {
    return { x: 0, y: 0, width: Math.max(16, (this.textContent ?? "").length * 8), height: 20 };
  },
});

// Import DOMPurify AFTER globalThis.window is initialized so Mermaid's shared dompurify import gets an initialized instance.
const { default: purifier } = await import("dompurify");
const src = fileURLToPath(new URL("../src/", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "bot-mermaid-security-"));
await symlink(fileURLToPath(new URL("../node_modules/", import.meta.url)), join(directory, "node_modules"), "junction");

const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "mermaid-security-test-entry",
      resolveId: (id) => (id.endsWith("virtual:mermaid-security") ? "\0mermaid-security" : undefined),
      load: (id) =>
        id === "\0mermaid-security"
          ? `
            export { renderMermaid } from ${JSON.stringify(`${src}components/MermaidDiagram.tsx`)};
            export { hasUnsafeSvgCss, MERMAID_DOMPURIFY_CONFIG, sanitizeMermaidSvg } from ${JSON.stringify(`${src}lib/mermaidSanitize.ts`)};
            export { buildMermaidConfig } from ${JSON.stringify(`${src}lib/mermaidTheme.ts`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true, external: ["mermaid", "dompurify", "katex"] },
  build: { ssr: "virtual:mermaid-security", write: false },
});
for (const output of bundle.output) {
  if (output.type === "chunk") await writeFile(join(directory, output.fileName), output.code);
}
const entry = entryChunk(bundle);
assert.ok(entry);
const { renderMermaid, hasUnsafeSvgCss, MERMAID_DOMPURIFY_CONFIG, sanitizeMermaidSvg, buildMermaidConfig } =
  await import(pathToFileURL(join(directory, entry.fileName)).href);

after(async () => {
  window.close();
  await rm(directory, { recursive: true, force: true });
});

function assertSafeSvg(svg: string, label: string) {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  assert.equal(doc.querySelector("parsererror"), null, `${label}: output is valid SVG XML`);
  assert.equal(doc.documentElement.localName.toLowerCase(), "svg", `${label}: root is <svg>`);
  assert.equal(
    doc.querySelector("script,foreignObject,foreignobject,iframe,object,embed,a,image,use,feImage,feimage,animate,animateMotion,animateTransform,set,handler,listener"),
    null,
    `${label}: no forbidden elements remain`,
  );
  for (const el of [doc.documentElement, ...doc.querySelectorAll("*")]) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      assert.equal(name.startsWith("on"), false, `${label}: no event handler attribute (${attr.name})`);
      assert.notEqual(name, "href", `${label}: no href attribute`);
      assert.notEqual(name, "xlink:href", `${label}: no xlink:href attribute`);
      assert.doesNotMatch(attr.value, /javascript\s*:|vbscript\s*:|data\s*:\s*(?:text\/html|image\/svg)/i, `${label}: no dangerous URI in ${attr.name}`);
    }
  }
  assert.doesNotMatch(svg, /<script\b|<foreignObject\b|javascript\s*:|onerror\s*=|onload\s*=|onclick\s*=/i, `${label}: serialized SVG is clean`);
  return doc;
}

test("sanitizeMermaidSvg strips scripts, event handlers, javascript: hrefs, foreignObject HTML, SMIL, and external CSS", () => {
  const malicious = `
    <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 240 120" onload="alert(1)" onclick="evil()">
      <defs>
        <marker id="arrow-head" viewBox="0 0 10 10" refX="5" refY="5"><path d="M 0 0 L 10 5 L 0 10 z" /></marker>
      </defs>
      <style>.safe { fill: #2563eb; }</style>
      <style>.metadata:hover { fill: #10b981; }</style>
      <style>.a{content:"/*"} .b{background:url(https://evil.invalid/string-comment-bypass)} .c{content:"*/"}</style>
      <style>@im/*bypass*/port url(https://evil.invalid/leak.css);</style>
      <style>.x { background: u/*bypass*/rl(https://evil.invalid/bg.png); }</style>
      <style>.y { background: image-set(url(https://evil.invalid/hi.png) 2x); }</style>
      <rect x="0" y="0" width="10" height="10" fill="\\75rl(https://evil.invalid/escaped-fill)" />
      <script>alert("xss")</script>
      <foreignObject width="120" height="40">
        <div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(2)" /><iframe srcdoc="&lt;script&gt;alert(3)&lt;/script&gt;"></iframe></div>
      </foreignObject>
      <a href="javascript:alert(4)" xlink:href="javascript:alert(5)" target="_blank"><text x="10" y="20">Link</text></a>
      <image href="https://evil.invalid/track.png" onerror="alert(6)" width="10" height="10" />
      <use xlink:href="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoNykvPg==" />
      <animate onbegin="alert(8)" attributeName="x" from="0" to="10" />
      <set attributeName="onmouseover" to="alert(9)" />
      <g class="node" onmouseover="alert(10)" style="fill: #10b981; background: url(https://evil.invalid/exfil)">
        <rect class="safe" style='content:"/*";cursor:url(https://evil.invalid/c.png),auto;x:"*/"' x="10" y="10" width="100" height="40" rx="6" />
        <path d="M 110 30 L 180 30" marker-end="url(#arrow-head)" />
        <text x="20" y="35">Safe Node Label</text>
      </g>
    </svg>
  `;

  const clean = sanitizeMermaidSvg(malicious, purifier);
  const doc = assertSafeSvg(clean, "malicious payload");

  // Clean SVG structure, safe styles, fragment markers, and text labels survive intact.
  assert.match(doc.documentElement.textContent ?? "", /Safe Node Label/);
  assert.ok(doc.querySelector("rect.safe"), "safe shape preserved");
  assert.equal(doc.querySelector("path[marker-end]")?.getAttribute("marker-end"), "url(#arrow-head)", "fragment marker preserved");
  const styles = [...doc.querySelectorAll("style")].map((node) => node.textContent ?? "").join("\n");
  assert.match(styles, /\.safe\s*\{\s*fill:\s*#2563eb;\s*\}/);
  assert.match(styles, /\.metadata:hover\s*\{\s*fill:\s*#10b981;\s*\}/, "benign class ending in data:hover is preserved");
  assert.doesNotMatch(styles, /evil\.invalid|import|image-set|string-comment-bypass/i);
  assert.equal(doc.querySelector("g.node")?.hasAttribute("style"), false, "unsafe inline style attribute stripped");
  assert.equal(doc.querySelector("rect.safe")?.hasAttribute("style"), false, "string-comment bypass inline style stripped");

  // Rejects non-SVG or malformed input outright.
  assert.throws(() => sanitizeMermaidSvg("", purifier));
  assert.throws(() => sanitizeMermaidSvg("<html><body><script>alert(1)</script></body></html>", purifier));
  assert.throws(() => sanitizeMermaidSvg("<svg><unclosed></svg>", purifier));
});

test("hasUnsafeSvgCss catches comment-split, string-comment, backslash-escaped, image-set, and external url() bypasses while allowing fragment url(#id) and benign selectors", () => {
  assert.equal(hasUnsafeSvgCss(".node rect { fill: #123456; stroke: #abcdef; }"), false);
  assert.equal(hasUnsafeSvgCss(".metadata:hover { fill: #fff; } .my-data:focus { stroke: #000; }"), false);
  assert.equal(hasUnsafeSvgCss("marker-end: url(#mermaid-arrow_1); fill: url('#grad-1');"), false);
  assert.equal(hasUnsafeSvgCss("@import url('https://evil.invalid/x.css');"), true);
  assert.equal(hasUnsafeSvgCss("@im/*x*/port 'https://evil.invalid/x.css';"), true);
  assert.equal(hasUnsafeSvgCss('.a{content:"/*"} .b{background:url(https://evil.invalid/x)} .c{content:"*/"}'), true);
  assert.equal(hasUnsafeSvgCss('content:"/*";cursor:url(https://evil.invalid/c.png),auto;x:"*/"'), true);
  assert.equal(hasUnsafeSvgCss("background: u/*x*/rl(https://evil.invalid/a.png);"), true);
  assert.equal(hasUnsafeSvgCss("background: image-set(url(https://evil.invalid/a.png) 1x);"), true);
  assert.equal(hasUnsafeSvgCss("width: expression(alert(1));"), true);
  assert.equal(hasUnsafeSvgCss("\\75 rl(https://evil.invalid/a.png)"), true);
  assert.equal(hasUnsafeSvgCss("background: url(javascript:alert(1));"), true);
  assert.equal(hasUnsafeSvgCss("background: data:image/svg+xml,foo;"), true);
});

test("buildMermaidConfig enforces strict securityLevel, disables htmlLabels, and locks secure keys without breaking label <br/>", () => {
  const config = buildMermaidConfig();
  assert.equal(config.securityLevel, "strict");
  assert.equal(config.htmlLabels, false);
  assert.equal(config.flowchart?.htmlLabels, false);
  assert.equal(config.class?.htmlLabels, false);
  assert.equal(config.dompurifyConfig, undefined, "does not override Mermaid label sanitizer with SVG-only tags that strip <br/>");
  for (const key of ["securityLevel", "htmlLabels", "flowchart", "class", "themeCSS", "dompurifyConfig"]) {
    assert.ok(config.secure?.includes(key), `secure list locks ${key}`);
  }
  assert.ok(MERMAID_DOMPURIFY_CONFIG.USE_PROFILES);
});

test("real Mermaid renders flowchart, sequence, state, class, ER, and XY diagrams intact under strict SVG sanitization", { timeout: 30000 }, async () => {
  const cases: Array<{ name: string; source: string; expectedLabels: string[] }> = [
    {
      name: "flowchart",
      source: "flowchart LR\n  A[User Request] --> B[Sanitized SVG]",
      expectedLabels: ["User Request", "Sanitized SVG"],
    },
    {
      name: "sequence",
      source: "sequenceDiagram\n  Alice->>Bob: Hello Bob\n  Bob-->>Alice: Confirmed",
      expectedLabels: ["Alice", "Bob", "Hello Bob", "Confirmed"],
    },
    {
      name: "state",
      source: "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running: Start\n  Running --> [*]",
      expectedLabels: ["Idle", "Running", "Start"],
    },
    {
      name: "class",
      source: "classDiagram\n  class Renderer {\n    +sanitize()\n  }\n  class Diagram\n  Renderer --> Diagram",
      expectedLabels: ["Renderer", "Diagram", "sanitize"],
    },
    {
      name: "er",
      source: "erDiagram\n  BOT ||--o{ THREAD : owns\n  THREAD ||--o{ MESSAGE : contains",
      expectedLabels: ["BOT", "THREAD", "MESSAGE"],
    },
    {
      name: "xychart",
      source: 'xychart-beta\n  title "Bundle Size"\n  x-axis [Before, After]\n  y-axis "KiB" 0 --> 600\n  bar [510, 417]',
      expectedLabels: ["Bundle Size", "Before", "After"],
    },
  ];

  for (const [idx, item] of cases.entries()) {
    const svg = await renderMermaid(item.source, "dark", `mermaid-sec-valid-${idx}`);
    const doc = assertSafeSvg(svg, item.name);
    const text = doc.documentElement.textContent ?? "";
    for (const label of item.expectedLabels) {
      assert.ok(text.includes(label), `${item.name}: preserved label "${label}"`);
    }
  }
});

test("real Mermaid blocks init directive securityLevel/htmlLabels/themeCSS overrides and malicious node payloads", { timeout: 15000 }, async () => {
  const adversarial = [
    '%%{init: {"securityLevel":"loose","htmlLabels":true,"flowchart":{"htmlLabels":true},"themeCSS":"@im/*x*/port url(https://evil.invalid/steal.css);"}}%%',
    "flowchart TD",
    '  A["<img src=x onerror=alert(1)>SafeStart"] --> B["<script>alert(2)</script>SafeEnd"]',
    '  click A href "javascript:alert(3)"',
    '  click B call alert(4)',
  ].join("\n");

  const svg = await renderMermaid(adversarial, "light", "mermaid-sec-adversarial");
  const doc = assertSafeSvg(svg, "adversarial mermaid");
  const text = doc.documentElement.textContent ?? "";
  assert.ok(text.includes("SafeStart"), "node A text survives");
  assert.ok(text.includes("SafeEnd"), "node B text survives");
  assert.doesNotMatch(svg, /evil\.invalid|steal\.css/i);
});

test("real Mermaid preserves <br/> multi-line labels in flowcharts and state diagrams while keeping output SVG-safe", { timeout: 15000 }, async () => {
  const flowchartSvg = await renderMermaid("flowchart LR\n  A[Line1<br/>Line2] --> B[Done]", "dark", "mermaid-sec-br-flow");
  const flowDoc = assertSafeSvg(flowchartSvg, "flowchart multi-line");
  const tspans = [...flowDoc.querySelectorAll("tspan")].map((node) => node.textContent?.trim()).filter(Boolean);
  assert.ok(tspans.includes("Line1"), `expected separate Line1 tspan, got: ${JSON.stringify(tspans)}`);
  assert.ok(tspans.includes("Line2"), `expected separate Line2 tspan, got: ${JSON.stringify(tspans)}`);
  assert.equal(tspans.includes("Line1Line2"), false, "lines must not be collapsed into Line1Line2");

  const stateSvg = await renderMermaid("stateDiagram-v2\n  Idle --> Busy: Step1<br/>Step2", "light", "mermaid-sec-br-state");
  const stateDoc = assertSafeSvg(stateSvg, "state multi-line");
  const stateLines = [...stateDoc.querySelectorAll("tspan")].map((node) => node.textContent?.trim()).filter(Boolean);
  assert.ok(stateLines.includes("Step1"), `expected Step1 tspan, got: ${JSON.stringify(stateLines)}`);
  assert.ok(stateLines.includes("Step2"), `expected Step2 tspan, got: ${JSON.stringify(stateLines)}`);
});
