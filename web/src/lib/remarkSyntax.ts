// GitHub Flavored Markdown and math for the parser only. remark-gfm and remark-math also register
// the serializer that writes Markdown back out, which the app never does, so its code stays out of
// the startup bundle.
import { gfmFromMarkdown } from "mdast-util-gfm";
import { mathFromMarkdown } from "mdast-util-math";
import { gfm, type Options as GfmOptions } from "micromark-extension-gfm";
import { math, type Options as MathOptions } from "micromark-extension-math-extended";
import type {} from "remark-parse";
import type { Processor } from "unified";

export function remarkGfm(this: Processor, options?: GfmOptions) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(gfm(options));
  (data.fromMarkdownExtensions ??= []).push(gfmFromMarkdown());
}

export function remarkMath(this: Processor, options?: MathOptions) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(math(options));
  (data.fromMarkdownExtensions ??= []).push(mathFromMarkdown());
}
