import type { Config as DomPurifyConfig } from "dompurify";

export type SvgPurifier = {
  sanitize: (dirty: string, config?: DomPurifyConfig) => string;
};

/**
 * Explicit SVG-safe DOMPurify tag deny-list layered on top of `USE_PROFILES: { svg: true, svgFilters: true }`.
 * Blocks scripts, HTML `<foreignObject>` execution, external loads (`<image>`, `<use>`, `<feImage>`),
 * clickable navigation (`<a>`), and SMIL animation event vectors (`<animate*>`, `<set>`).
 */
export const MERMAID_FORBID_TAGS = [
  "a",
  "foreignobject",
  "foreignObject",
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "image",
  "use",
  "feimage",
  "feImage",
  "animate",
  "animatemotion",
  "animateMotion",
  "animatetransform",
  "animateTransform",
  "set",
  "discard",
  "mpath",
  "handler",
  "listener",
  "audio",
  "video",
  "canvas",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "link",
  "meta",
  "base",
  "math",
  "annotation-xml",
] as const;

export const MERMAID_FORBID_ATTR = [
  "href",
  "xlink:href",
  "target",
  "tabindex",
  "src",
  "srcdoc",
  "action",
  "formaction",
  "data",
  "codebase",
  "ping",
  "poster",
  "autofocus",
] as const;

/** Strict DOMPurify profile for our post-render Mermaid SVG sanitizer. */
export const MERMAID_DOMPURIFY_CONFIG: DomPurifyConfig = {
  USE_PROFILES: { svg: true, svgFilters: true },
  RETURN_TRUSTED_TYPE: false,
  FORBID_TAGS: [...MERMAID_FORBID_TAGS],
  FORBID_ATTR: [...MERMAID_FORBID_ATTR],
};

const FORBIDDEN_ATTR_NAMES = new Set<string>(MERMAID_FORBID_ATTR.map((name) => name.toLowerCase()));
const PRESENTATION_CSS_ATTRS = new Set<string>([
  "style",
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "marker-start",
  "marker-mid",
  "marker-end",
  "background",
  "color",
  "cursor",
  "font-family",
  "stop-color",
  "flood-color",
  "lighting-color",
]);
const DANGEROUS_URI_PATTERN = /(?:javascript|vbscript)\s*:|data\s*:\s*(?:text\/html|image\/svg)/i;

/**
 * Returns true if CSS text attempts external resource loads, script execution, legacy bindings,
 * CSS comments, CSS escape obfuscation, or non-fragment `url(...)` references.
 * Rejects CSS comment delimiters outright so string/comment differentials cannot hide external
 * URLs from the check; Mermaid's generated SVG stylesheets contain no comments.
 */
export function hasUnsafeSvgCss(css: string): boolean {
  if (/\/\*|\*\//.test(css)) return true;
  if (
    /\\|@(?:import|font-face|namespace|document|charset)\b|expression\s*\(|(?:behavior|-moz-binding)\s*:|(?:-webkit-)?image-set\s*\(|(?<![a-z0-9_-])(?:javascript|vbscript|data)\s*:/i.test(
      css,
    )
  ) {
    return true;
  }
  const withoutSafeFragments = css.replace(/url\(\s*["']?#[\w:.-]+["']?\s*\)/gi, "");
  return /url\s*\(/i.test(withoutSafeFragments);
}

function serializeSvgElement(element: Element): string {
  if (typeof XMLSerializer === "function") {
    return new XMLSerializer().serializeToString(element);
  }
  return element.outerHTML;
}

/**
 * Defense-in-depth SVG sanitizer for rendered Mermaid output before `dangerouslySetInnerHTML`.
 *
 * 1. Parses the SVG strictly as `image/svg+xml` and rejects malformed/non-SVG documents.
 * 2. Strips unsafe CSS (`<style>` blocks and inline `style` / `url()` attributes), `on*` event
 *    handlers, forbidden URI attributes (`href`, `xlink:href`, etc.), and dangerous URI schemes.
 * 3. Runs `DOMPurify` with `MERMAID_DOMPURIFY_CONFIG` (`USE_PROFILES: { svg: true, svgFilters: true }`).
 * 4. Verifies the sanitized result still yields a clean `<svg>` root.
 */
export function sanitizeMermaidSvg(rawSvg: string, purifier: SvgPurifier): string {
  const trimmed = rawSvg.trim();
  if (!trimmed) throw new Error("Invalid diagram output.");

  const parsed = new DOMParser().parseFromString(trimmed, "image/svg+xml");
  if (parsed.querySelector("parsererror") || parsed.documentElement.localName.toLowerCase() !== "svg") {
    throw new Error("Invalid diagram output.");
  }

  for (const element of [parsed.documentElement, ...parsed.querySelectorAll("*")]) {
    const tag = element.localName.toLowerCase();
    if (tag === "style" && hasUnsafeSvgCss(element.textContent ?? "")) {
      element.remove();
      continue;
    }
    for (const attribute of [...element.attributes]) {
      const lowerName = attribute.name.toLowerCase();
      const lowerLocal = attribute.localName.toLowerCase();
      const rawValue = attribute.value;
      const valueNoComments = rawValue.replace(/\/\*[\s\S]*?\*\//g, "");
      if (
        lowerName.startsWith("on") ||
        lowerLocal.startsWith("on") ||
        FORBIDDEN_ATTR_NAMES.has(lowerName) ||
        FORBIDDEN_ATTR_NAMES.has(lowerLocal) ||
        DANGEROUS_URI_PATTERN.test(rawValue.replace(/[\u0000-\u0020]+/g, "")) ||
        DANGEROUS_URI_PATTERN.test(valueNoComments.replace(/[\u0000-\u0020]+/g, "")) ||
        ((PRESENTATION_CSS_ATTRS.has(lowerLocal) || /url\s*\(|\/\*|\*\//i.test(rawValue) || /url\s*\(/i.test(valueNoComments)) &&
          hasUnsafeSvgCss(rawValue))
      ) {
        element.removeAttributeNode(attribute);
      }
    }
  }

  const serialized = serializeSvgElement(parsed.documentElement);
  const clean = purifier.sanitize(serialized, MERMAID_DOMPURIFY_CONFIG);
  if (typeof clean !== "string" || !/<svg[\s>]/i.test(clean)) {
    throw new Error("Diagram output was unavailable.");
  }
  return clean;
}
