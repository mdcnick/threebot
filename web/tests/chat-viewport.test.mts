import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import postcss from "postcss";
import { readBundledCss } from "./support.mts";

const sheets = ["index.css", "mobile-chat.css", "threebot.css", "styles/theme-grokbot.css"];
const css = await Promise.all(sheets.map((file) => readBundledCss(new URL("../src/" + file, import.meta.url))));

// Check CSS clearance for focus rings. Browser scroll geometry needs the fixture.
for (const width of [1440, 390]) test(`floating chat keeps anchors and the first message clear at ${width}px`, (t) => {
  const window = new Window({ width, height: 844 });
  t.after(() => window.happyDOM.close());
  const { document } = window;
  document.documentElement.dataset.uiStyle = "grokbot";
  const style = document.createElement("style");
  // happy-dom does not evaluate comma-separated media conditions in stylesheets.
  const rules = postcss.parse(css.join("\n"));
  rules.walkAtRules("media", (rule) => {
    if (rule.params.split(",").some((query) => window.matchMedia(query.trim()).matches)) rule.replaceWith(...rule.nodes);
    else rule.remove();
  });
  rules.walkAtRules((rule) => { rule.remove(); });
  style.textContent = rules.toString();
  document.head.append(style);
  const chat = `<section class="chat-view">
    <header class="chat-header"><button class="chat-title">Alpha</button></header>
    <div class="chat-scroller"><div class="chat-messages"><button>Preview</button></div></div>
  </section>`;
  document.body.innerHTML = chat;
  const computed = (selector: string) => window.getComputedStyle(document.querySelector(selector)!);
  const header = parseFloat(computed(".chat-header").height);
  assert.equal(header, width === 390 ? 68 : 52, "the matching header breakpoint is active");
  const title = parseFloat(computed(".chat-title").height);
  if (width === 390) assert.ok(title >= 44, "the title matches the mobile action targets");
  const viewport = computed(".chat-scroller");
  const inset = parseFloat(viewport.marginTop);
  assert.ok(inset >= (header + title) / 2, "the hit area of scrolled controls ends below the pill");
  assert.ok(inset + parseFloat(viewport.getPropertyValue("scroll-padding-top")) >= header + 12);
  assert.ok(inset + parseFloat(computed(".chat-messages").paddingTop) >= header + 12);
  assert.match(viewport.getPropertyValue("mask-image"), /linear-gradient\(\s*transparent,.*transparent\s*\)/s);
  assert.ok(parseFloat(viewport.getPropertyValue("scroll-padding-bottom")) >= 16);

  document.querySelector(".chat-header")!.remove();
  assert.ok(!parseFloat(computed(".chat-scroller").marginTop), "embedded chats have no floating title to clear");

  document.documentElement.dataset.uiStyle = "default";
  document.body.innerHTML = chat;
  assert.ok(parseFloat(computed(".chat-scroller").getPropertyValue("scroll-padding-top")) >= 64, "classic header clears anchors too");
});
