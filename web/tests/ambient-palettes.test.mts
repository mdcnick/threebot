import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { convert } from "@asamuzakjp/css-color";
import postcss from "postcss";
import { BUILTIN_PALETTE_IDS } from "../../shared/theme-preferences.mts";
import { PALETTES } from "../src/lib/themes.ts";

const sheet = postcss.parse(["styles/tokens.css", "threebot.css"]
  .map((file) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8")).join("\n"));

function luminance([r, g, b]: number[]) {
  const [red, green, blue] = [r, g, b].map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

for (const id of ["warm-parchment", "studio-slate", "midnight-glass"]) {
  for (const mode of ["light", "dark"] as const) {
    test(`${id} ${mode} matches its preview and clears AA on every surface`, () => {
      assert.ok(BUILTIN_PALETTE_IDS.some((value) => value === id));
      const preview = PALETTES.find((palette) => palette.id === id)?.[mode];
      const selector = `[data-palette="${id}"]`;
      const values = new Map<string, string>();
      for (const face of mode === "dark" ? [selector, ".dark" + selector] : [selector]) {
        sheet.walkRules((rule) => {
          if (rule.selectors.includes(face)) rule.walkDecls((decl) => { values.set(decl.prop, decl.value); });
        });
      }
      function resolve(name: string): string {
        const value = values.get("--" + name);
        assert.ok(value, `Missing --${name}`);
        const alias = /^var\(--([\w-]+)\)$/.exec(value);
        return alias ? resolve(alias[1]) : value;
      }
      assert.deepEqual(preview, [resolve("bg-app"), resolve("accent")]);
      const levels = new Map<string, number>();
      function level(name: string) {
        if (!levels.has(name)) {
          const rgba = convert.colorToRgb(resolve(name));
          assert.equal(rgba[3], 1, `${name} must be opaque`);
          levels.set(name, luminance(rgba));
        }
        return levels.get(name)!;
      }
      function check(fg: string, bg: string, min = 4.5) {
        const a = level(fg);
        const b = level(bg);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        assert.ok(ratio >= min, `${fg} on ${bg}: ${ratio}:1`);
      }
      for (const bg of ["bg-app", "bg-chat", "bg-sidebar", "bg-details", "bg-card", "bg-card-inner",
        "bg-elevated", "bg-hover", "bg-active", "bubble-bot", "pill-soft"]) {
        for (const fg of ["fg", "fg-muted", "fg-faint", "accent", "attention", "danger", "success", "merged",
          "dot-needs-you-text", "dot-failed-text", "dot-unread-text"]) check(fg, bg);
        for (const ui of ["dot-needs-you", "dot-failed", "dot-failed-seen",
          "dot-unread", "pill", "bubble-user"]) check(ui, bg, 3);
      }
      // Hairlines separate groups; DESIGN.md forbids wireframe strokes around cards and inputs.
      function ratio(fg: string, bg: string) {
        const [a, b] = [level(fg), level(bg)];
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      }
      const hairline = ratio("border", "bg-app");
      const group = ratio("border-strong", "bg-app");
      assert.ok(hairline >= 1.2 && hairline <= 1.8, `border on bg-app: ${hairline}:1`);
      assert.ok(group > hairline && group <= 2.4, `border-strong on bg-app: ${group}:1`);
      check("pill-fg", "pill");
      check("bubble-user-fg", "bubble-user");
    });
  }
}
