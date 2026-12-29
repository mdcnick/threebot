import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { convert, utils } from "@asamuzakjp/css-color";
import postcss from "postcss";
import { compositeOver, contrastRatio, type Rgba } from "../src/lib/color.ts";

const tokens = postcss.parse(readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8"));
const renderTheme = readFileSync(new URL("../src/lib/useHtmlRenderTheme.ts", import.meta.url), "utf8");

function paletteColors(palette: string, dark: boolean) {
  const selector = `[data-palette="${palette}"]`;
  const vars = new Map<string, string>();
  for (const target of dark ? [selector, ".dark" + selector] : [selector]) {
    tokens.walkRules((rule) => {
      if (rule.selectors.includes(target)) {
        rule.walkDecls((decl) => { vars.set(decl.prop, decl.value); });
      }
    });
  }
  function resolve(name: string): string {
    const value = vars.get(name);
    assert.ok(value, `Missing ${name} in ${palette}`);
    return value.replace(/var\((--[\w-]+)\)/g, (_, ref) => resolve(ref));
  }
  return (name: string): Rgba => {
    const value = resolve(name);
    assert.ok(utils.isColor(value), value);
    return convert.colorToRgb(value);
  };
}

for (const palette of ["t3-chat", "grove", "ocean", "ember", "iris"]) {
  for (const mode of ["light", "dark"]) {
    test(`${palette} ${mode} muted text stays readable and secondary`, () => {
      const color = paletteColors(palette, mode === "dark");
      const muted = color("--fg-muted");
      // html_render, Mermaid and exports fall back to a copy of these tokens.
      const fallback = new RegExp(`"${mode}:${palette}": \\{[^}]*?muted: "([^"]+)"`).exec(renderTheme)?.[1];
      assert.ok(fallback, `Missing ${mode}:${palette} html render fallback`);
      assert.deepEqual(convert.colorToRgb(fallback), color("--p-muted"), `${mode}:${palette} html render fallback muted drifted from tokens.css`);
      const primary = color("--fg");
      // Dialogs and popovers use elevated. Search filters and selected results
      // add the same translucent overlays used by sidebar rows.
      for (const surface of ["app", "chat", "sidebar", "details", "card", "card-inner", "elevated"]) {
        const base = color("--bg-" + surface);
        for (const state of ["rest", "hover", "active"]) {
          const bg = state === "rest" ? base : compositeOver(color("--bg-" + state), base);
          const ratio = contrastRatio(muted, bg);
          assert.ok(ratio >= 4.5, `${surface} ${state}: ${ratio.toFixed(2)}:1`);
          assert.ok(ratio < contrastRatio(primary, bg), `${surface} ${state}: muted competes with primary`);
        }
      }
    });
  }
}
