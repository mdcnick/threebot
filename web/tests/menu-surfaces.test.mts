import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { convert, utils } from "@asamuzakjp/css-color";
import { type HTMLElement, Window } from "happy-dom";
import postcss from "postcss";
import { contrastRatio, formatHex, mixRgba, type Rgba } from "../src/lib/color.ts";

const ALL_PALETTES = [
  "grokbot", "midnight", "amoled", "graphite", "t3",
  "t3-chat", "grove", "ocean", "ember", "iris",
  "warm-parchment", "studio-slate", "midnight-glass",
] as const;

const rawTokens = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
const rawLayout = readFileSync(new URL("../src/styles/layout.css", import.meta.url), "utf8");

const styles = postcss.parse([
  "styles/tokens", "styles/base", "styles/layout", "styles/mobile",
  "components/AnchoredPopover", "components/ChatMessageActions", "components/ModelPicker",
  "components/SideChat", "components/Topics",
  "mobile-chat", "mobile-settings", "styles/theme-grokbot",
]
  .map(name => readFileSync(new URL(`../src/${name}.css`, import.meta.url), "utf8")).join("\n"));

// Happy DOM treats comma-separated media queries as AND. Each alternative
// must also apply on its own (e.g. a wide tablet with a coarse pointer).
styles.walkAtRules("media", rule => {
  const [first, ...others] = rule.params.split(",");
  rule.params = first;
  for (const query of others) rule.cloneBefore({ params: query.trim() });
});

// Happy DOM drops oklch() values when computing backgroundColor, so translate
// them to hex (preserving any alpha channel so translucent tokens still fail).
styles.walkDecls(decl => {
  if (!decl.value.includes("oklch(")) return;
  decl.value = decl.value.replace(/oklch\([^)]+\)/g, token => formatHex(convert.colorToRgb(token)));
});

function menus(width: number, touch = false) {
  const window = new Window({ width, height: 844 });
  Object.defineProperty(window.navigator, "maxTouchPoints", { value: touch ? 1 : 0 });
  const { document } = window;
  document.head.innerHTML = `<style>${styles}</style>`;
  document.body.innerHTML = `
    <div class="app-menu" role="menu"><button class="app-menu-item" role="menuitem"></button></div>
    <div class="chat-attachment-menu pop-in" role="menu"><label role="menuitem" tabindex="-1"></label></div>
    <div class="chat-message-action-menu" role="menu"><button role="menuitem"></button></div>
    <div class="chat-selection-bar" role="toolbar"><div class="chat-selection-actions"><button></button></div></div>
    <div class="anchored-popover pop-in" role="dialog"><ul class="topic-rows" data-popover-scroll><li><button class="topic-row"></button></li></ul></div>
    <div class="anchored-popover side-chats-popover pop-in" role="dialog"><button class="side-chat-row"></button></div>
    <div class="pop-in" data-popover><button></button></div>
    <div class="pop-in" role="listbox"><div role="option" aria-selected="true"></div></div>
    <div class="bot-modal-backdrop model-picker-backdrop is-anchored">
      <div data-bot-modal class="model-picker pop-in"><button class="model-row"></button><button class="mp-signin"></button></div>
    </div>
    <div class="pop-in" role="menu"><button role="menuitem" data-rule-policy="deny"></button></div>`;
  return window;
}

test("floating menus cover underlying text with the palette's solid elevated surface", () => {
  const window = menus(1440);
  const { document } = window;
  const root = document.documentElement;
  for (const palette of ALL_PALETTES) {
    root.dataset.palette = palette;
    for (const skin of ["default", "grokbot"]) {
      root.dataset.uiStyle = skin;
      for (const dark of [true, false]) {
        root.classList.toggle("dark", dark);
        const elevated = window.getComputedStyle(root).getPropertyValue("--bg-elevated").trim();
        assert.match(elevated, /^#[\da-f]{6}$/i, `${palette} ${dark ? "dark" : "light"} --bg-elevated`);
        for (const menu of document.querySelectorAll('[role="menu"], [role="listbox"], [data-popover], .chat-selection-bar, .anchored-popover, .side-chats-popover, .model-picker')) {
          const style = window.getComputedStyle(menu);
          const label = `${palette} ${skin} ${dark ? "dark" : "light"} ${menu.className}`;
          assert.equal(style.backgroundColor, elevated, label);
          assert.match(style.boxShadow, /\d+px/, label);
        }
      }
    }
  }
});

test("menu rows keep a 44px touch target even with the Grok Bot skin or a wide viewport", () => {
  for (const width of [390, 1280]) {
    const window = menus(width, true);
    const { document } = window;
    for (const skin of ["grokbot", "default"]) {
      document.documentElement.dataset.uiStyle = skin;
      for (const row of document.querySelectorAll('button, label[role="menuitem"]')) {
        const style = window.getComputedStyle(row);
        const height = Math.max(parseFloat(style.minHeight) || 0, parseFloat(style.height) || 0);
        assert.ok(height >= 44, `${skin} ${width}px ${row.parentElement?.className} has a ${height}px row`);
      }
    }
  }
});

test("focused menu rows have a visible inset ring even in scrollable popovers", () => {
  const window = menus(1440);
  for (const row of window.document.querySelectorAll<HTMLElement>('[role="menuitem"], .model-row, .side-chat-row, .topic-row')) {
    row.focus();
    const style = window.getComputedStyle(row);
    assert.equal(style.outlineStyle, "solid", row.outerHTML);
    assert.ok(parseFloat(style.outlineWidth) >= 2, row.outerHTML);
    assert.ok(parseFloat(style.outlineOffset) <= -2, row.outerHTML);
  }
});

test("anchored popovers and model pickers use an opaque scale entrance instead of opacity fade", () => {
  const window = menus(700, true);
  for (const selector of [".model-picker", ".anchored-popover", ".side-chats-popover"]) {
    const el = window.document.querySelector(selector)!;
    const anim = window.getComputedStyle(el).animation;
    assert.doesNotMatch(anim, /\bpop-in\b/, selector);
  }
  let scaleKeyframesHasOpacity = false;
  let anchoredUsesScaleIn = false;
  styles.walkAtRules("keyframes", rule => {
    if (rule.params === "popover-scale-in") {
      rule.walkDecls("opacity", () => { scaleKeyframesHasOpacity = true; });
    }
  });
  styles.walkAtRules("media", media => {
    if (!media.params.includes("prefers-reduced-motion: no-preference")) return;
    media.walkRules(rule => {
      if (!rule.selectors.includes(".anchored-popover.pop-in")) return;
      rule.walkDecls("animation", decl => {
        if (/\bpopover-scale-in\b/.test(decl.value)) anchoredUsesScaleIn = true;
      });
    });
  });
  assert.equal(scaleKeyframesHasOpacity, false);
  assert.equal(anchoredUsesScaleIn, true);
});

test("destructive menu items meet WCAG AA contrast across every palette", () => {
  const mixMatch = /\[role="menuitem"\]\.text-danger\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--danger\)\s+(\d+(?:\.\d+)?)%,\s*var\(--fg\)\)/.exec(rawLayout);
  assert.ok(mixMatch, "Expected [role=\"menuitem\"].text-danger color-mix rule in layout.css");
  const dangerWeight = parseFloat(mixMatch[1]) / 100;

  const tokens = postcss.parse(rawTokens);
  function paletteColor(palette: string, dark: boolean, name: string): Rgba {
    const vars = new Map<string, string>();
    const targets = [":root", ...(dark ? [".dark"] : []), `[data-palette="${palette}"]`, ...(dark ? [`.dark[data-palette="${palette}"]`] : [])];
    for (const target of targets) {
      tokens.walkRules(rule => {
        if (rule.parent?.type === "atrule") return;
        if (rule.selectors.includes(target)) {
          rule.walkDecls(decl => { vars.set(decl.prop, decl.value); });
        }
      });
    }
    const resolve = (prop: string): string => {
      const value = vars.get(prop);
      assert.ok(value, `Missing ${prop} in ${palette} ${dark ? "dark" : "light"}`);
      return value.replace(/var\((--[\w-]+)\)/g, (_, ref) => resolve(ref));
    };
    const resolved = resolve(name);
    assert.ok(utils.isColor(resolved), `Expected valid color for ${name} in ${palette}: ${resolved}`);
    return convert.colorToRgb(resolved);
  }

  for (const palette of ALL_PALETTES) {
    for (const dark of [false, true]) {
      const danger = paletteColor(palette, dark, "--danger");
      const fg = paletteColor(palette, dark, "--fg");
      const elevated = paletteColor(palette, dark, "--bg-elevated");
      const mixed = mixRgba(fg, danger, dangerWeight);
      const ratio = contrastRatio(mixed, elevated);
      assert.ok(ratio >= 4.76, `${palette} ${dark ? "dark" : "light"} destructive menu contrast is ${ratio.toFixed(2)}:1`);
    }
  }
});
