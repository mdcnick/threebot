import type { Plugin } from "vite";

const OLD_FORMAT = /,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g;

/** KaTeX lists each font as woff2, woff and ttf. Every browser the app runs in takes woff2, so ship only that. */
export function katexWoff2(): Plugin {
  return {
    name: "bot-katex-woff2",
    enforce: "pre",
    transform: {
      filter: { id: /[\\/]katex[\\/]dist[\\/]katex(?:\.min)?\.css(?:$|\?)/ },
      handler(code) {
        const css = code.replace(OLD_FORMAT, "");
        if (!css.includes(".woff2") || /\.(?:woff|ttf)\)/.test(css)) this.error("KaTeX's font list changed; update plugins/katexWoff2.ts.");
        return { code: css, map: null };
      },
    },
  };
}
