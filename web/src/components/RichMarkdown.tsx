import {
  Children,
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ElementType,
  type ReactNode,
} from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type ExtraProps, type Options } from "react-markdown";
import { remarkGfm, remarkMath } from "../lib/remarkSyntax";
import type Katex from "katex";
import { remarkBotLinks } from "../lib/remarkBotLinks";
import { remarkProse } from "../lib/remarkProse";
import { parseThreadLink } from "../lib/botMessages";
import { SafeMarkdownLink } from "./SafeMarkdownLink";
import {
  hasUnclosedCodeFence,
  INCOMPLETE_IMAGE_URL,
  INCOMPLETE_LINK_URL,
  markdownBlocks,
  stabilizeIncompleteMarkdown,
} from "../lib/streamingMarkdown";
import { Check, ImageDown, LoaderCircle } from "lucide-react";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";
import { LazyMermaidDiagram } from "./LazyMermaidDiagram";
import { isPreviewableCodeLanguage } from "../lib/previewableCodeLanguage";
import { optionalView } from "./optionalView";
import { LazyHtmlRenderDialog } from "./LazyHtmlRenderDialog";

// Code block live previews (HTML/SVG/Markdown) load only when a message contains a previewable fence.
const CodeBlockPreview = optionalView(() => import("./CodeBlockPreview").then((module) => module.CodeBlockPreview));

export type RichMarkdownProps = {
  children: string;
  bots?: { slug: string; name: string }[];
  components?: Omit<Components, "pre" | "code">;
  urlTransform?: Options["urlTransform"];
  /** Tables with more than three rows are sortable and filterable by default; a read-only viewer can turn that off. */
  sortableTables?: boolean;
  /** True while assistant text is still streaming tokens; enables incomplete-markdown stabilization on the active block. */
  isAnimating?: boolean;
  /** Stabilize unfinished bold, italic, strikethrough, code, links, tables, and display math while streaming. Defaults to `isAnimating`. */
  parseIncompleteMarkdown?: boolean;
};

const EMPTY_BOTS: { slug: string; name: string }[] = [];
const StreamingMermaidContext = createContext(false);

/** The links a message keeps by default: thread and Bot links, then react-markdown's safe URLs. */
export const DEFAULT_URL_TRANSFORM: NonNullable<Options["urlTransform"]> = (url) =>
  parseThreadLink(url) || url.startsWith("bot:") ? url : defaultUrlTransform(url);

function literalCode(node: ExtraProps["node"]) {
  return node?.children.map((child) => (child.type === "text" ? child.value : "")).join("") ?? "";
}

// KaTeX is a sixth of the app's startup code, and most chats have no formulas. Its stylesheet comes
// with it, so its 19 fonts stay out of the core shell: the worker caches them once math first paints.
let loadedKatex: typeof Katex | undefined;
let loadingKatex: Promise<typeof Katex> | undefined;
function loadKatex() {
  loadingKatex ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")])
    .then(([module]) => (loadedKatex = module.default))
    .catch((error: unknown) => {
      loadingKatex = undefined;
      throw error;
    });
  return loadingKatex;
}

function MathMarkup({ source, display }: { source: string; display: boolean }) {
  const [katex, setKatex] = useState(() => loadedKatex);
  useEffect(() => {
    if (katex) return;
    let current = true;
    void loadKatex()
      .then((module) => {
        if (current) setKatex(() => module);
      })
      .catch(() => {
        /* The formula stays readable as text. */
      });
    return () => {
      current = false;
    };
  }, [katex]);
  const html = useMemo(
    () =>
      katex && source.length <= 20000
        ? katex.renderToString(source, {
            displayMode: display,
            output: "htmlAndMathml",
            trust: false,
            throwOnError: false,
            strict: "ignore",
            maxExpand: 1000,
            maxSize: 20,
          })
        : null,
    [katex, source, display],
  );
  if (html === null) return <code className="rich-math-literal">{source}</code>;
  return <span className={display ? "rich-math rich-math-display" : "rich-math"} dangerouslySetInnerHTML={{ __html: html }} />;
}

function RichCode({ node, children, className, ...props }: ComponentPropsWithoutRef<"code"> & ExtraProps) {
  if (className?.split(/\s+/).includes("math-inline")) return <MathMarkup source={literalCode(node)} display={false} />;
  return (
    <code {...props} className={className}>
      {children}
    </code>
  );
}

function PreviewableCodeBlock({
  language,
  source,
  children,
}: {
  language: string;
  source: string;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState<{ html: string; title: string } | null>(null);
  return (
    <>
      <CodeBlockPreview
        loading={children}
        failed={children}
        language={language}
        source={source}
        onExpand={({ html, title }) => setExpanded({ html, title })}
      >
        {children}
      </CodeBlockPreview>
      {expanded && (
        <LazyHtmlRenderDialog
          open
          onClose={() => setExpanded(null)}
          html={expanded.html}
          title={expanded.title}
        />
      )}
    </>
  );
}

function RichPre(props: ComponentPropsWithoutRef<"pre"> & ExtraProps) {
  const streamingMermaid = useContext(StreamingMermaidContext);
  const code = props.node?.children.find((child) => child.type === "element" && child.tagName === "code");
  if (code?.type === "element") {
    const rawClasses: unknown = code.properties.className;
    const classes: string[] = Array.isArray(rawClasses) ? rawClasses.map(String) : typeof rawClasses === "string" ? rawClasses.split(/\s+/) : [];
    const source = literalCode(code);
    if (classes.includes("math-display")) return <MathMarkup source={source} display />;
    if (classes.includes("language-mermaid")) return <LazyMermaidDiagram source={source.replace(/\n$/, "")} streaming={streamingMermaid} />;
    const langClass = classes.find((cls) => cls.startsWith("language-"));
    const language = langClass ? langClass.slice("language-".length) : null;
    if (language && isPreviewableCodeLanguage(language)) {
      return (
        <PreviewableCodeBlock language={language} source={source.replace(/\n$/, "")}>
          <MarkdownCodeBlock {...props} />
        </PreviewableCodeBlock>
      );
    }
  }
  return <MarkdownCodeBlock {...props} />;
}

function textOfNode(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOfNode).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOfNode(node.props.children);
  return "";
}

/**
 * A wide table scrolls inside its own box. Only an overflowing table becomes a
 * focusable group, so short tables add no tab stop; the hint under it is the
 * visible, described cue that there are more columns. Tables with more than
 * three body rows also offer inline filtering and column sorting.
 */
function RichTable({ children, node: _node, sortable = true, ...props }: ComponentPropsWithoutRef<"table"> & ExtraProps & { sortable?: boolean }) {
  const hintId = useId();
  const scroll = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [scrollable, setScrollable] = useState(false);
  const [atEnd, setAtEnd] = useState(true);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ col: number; dir: "asc" | "desc" } | null>(null);
  const [pngState, setPngState] = useState<"idle" | "copying" | "copied" | "error">("idle");
  const pngResetTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (pngResetTimer.current !== null) window.clearTimeout(pngResetTimer.current);
  }, []);

  const handleCopyPng = async () => {
    const tableEl = tableRef.current;
    if (!tableEl || pngState === "copying") return;
    if (pngResetTimer.current !== null) {
      window.clearTimeout(pngResetTimer.current);
      pngResetTimer.current = null;
    }
    setPngState("copying");
    try {
      const { copyTableAsPng } = await import("../lib/tablePngExport");
      await copyTableAsPng(tableEl);
      setPngState("copied");
      pngResetTimer.current = window.setTimeout(() => {
        pngResetTimer.current = null;
        setPngState("idle");
      }, 2000);
    } catch {
      setPngState("error");
      pngResetTimer.current = window.setTimeout(() => {
        pngResetTimer.current = null;
        setPngState("idle");
      }, 3000);
    }
  };

  const pngLabel =
    pngState === "copied" ? "Table PNG copied" : pngState === "copying" ? "Copying table PNG…" : pngState === "error" ? "Couldn't copy table PNG" : "Copy table as PNG";

  const copyPngButton = (
    <button
      type="button"
      onClick={() => void handleCopyPng()}
      disabled={pngState === "copying"}
      aria-label={pngLabel}
      title={pngLabel}
      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
    >
      {pngState === "copied" ? (
        <Check size={12} aria-hidden="true" />
      ) : pngState === "copying" ? (
        <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
      ) : (
        <ImageDown size={12} aria-hidden="true" />
      )}
      <span>{pngState === "copied" ? "Copied" : pngState === "error" ? "Failed" : "PNG"}</span>
    </button>
  );

  const parts = Children.toArray(children);
  const thead = parts.find((c) => isValidElement(c) && c.type === "thead");
  const tbody = parts.find((c) => isValidElement(c) && c.type === "tbody");
  const bodyRows = isValidElement<{ children?: ReactNode }>(tbody) ? Children.toArray(tbody.props.children) : [];
  const interactive = sortable && isValidElement<{ children?: ReactNode }>(thead) && isValidElement<{ children?: ReactNode }>(tbody) && bodyRows.length > 3;

  const measure = () => {
    const element = scroll.current;
    if (!element) return;
    const overflows = element.scrollWidth > element.clientWidth + 1;
    setScrollable(overflows);
    setAtEnd(!overflows || element.scrollLeft + element.clientWidth >= element.scrollWidth - 1);
  };

  useEffect(() => {
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    if (scroll.current) observer.observe(scroll.current);
    const table = scroll.current?.firstElementChild;
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [interactive]);

  useEffect(() => {
    measure();
  }, [query, sort]);

  let headCells: ReactNode[] = [];
  let visibleRows: ReactNode[] = bodyRows;
  if (interactive) {
    const headRow = Children.toArray(thead.props.children)[0];
    headCells = isValidElement<{ children?: ReactNode }>(headRow) ? Children.toArray(headRow.props.children) : [];
    const needle = query.trim().toLowerCase();
    visibleRows = bodyRows
      .filter((row) => !needle || textOfNode(row).toLowerCase().includes(needle))
      .sort((a, b) => {
        if (!sort) return 0;
        const ca = isValidElement<{ children?: ReactNode }>(a) ? Children.toArray(a.props.children)[sort.col] : null;
        const cb = isValidElement<{ children?: ReactNode }>(b) ? Children.toArray(b.props.children)[sort.col] : null;
        const ta = textOfNode(ca).trim();
        const tb = textOfNode(cb).trim();
        const na = Number(ta.replace(/[$,%]/g, ""));
        const nb = Number(tb.replace(/[$,%]/g, ""));
        const cmp = Number.isFinite(na) && Number.isFinite(nb) && ta !== "" && tb !== "" ? na - nb : ta.localeCompare(tb);
        return sort.dir === "asc" ? cmp : -cmp;
      });
  }

  return (
    <div className="md-table" data-scrollable={scrollable ? "true" : undefined} data-at-end={atEnd ? "true" : "false"}>
      {interactive ? (
        <div className="md-table-toolbar flex items-center justify-between gap-2 border-b border-line bg-card px-2.5 py-1.5">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter table…"
            aria-label="Filter table rows"
            className="w-44 bg-transparent text-[12px] outline-none placeholder:text-faint"
          />
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-muted">
              {visibleRows.length} / {bodyRows.length}
            </span>
            {copyPngButton}
          </div>
        </div>
      ) : (
        <div role="toolbar" aria-label="Table actions" className="md-table-actions flex justify-end px-1.5 pt-1">
          {copyPngButton}
        </div>
      )}
      <div
        ref={scroll}
        className="md-table-scroll"
        role={scrollable ? "group" : undefined}
        aria-label={scrollable ? "Table" : undefined}
        aria-describedby={scrollable ? hintId : undefined}
        tabIndex={scrollable ? 0 : undefined}
        onScroll={() => {
          const element = scroll.current;
          if (element) setAtEnd(element.scrollLeft + element.clientWidth >= element.scrollWidth - 1);
        }}
      >
        {interactive ? (
          <table ref={tableRef} {...props}>
            <thead>
              <tr>
                {headCells.map((cell, idx) => (
                  <th
                    key={idx}
                    className="cursor-pointer select-none"
                    onClick={() => setSort((s) => (s?.col === idx ? { col: idx, dir: s.dir === "asc" ? "desc" : "asc" } : { col: idx, dir: "asc" }))}
                  >
                    {isValidElement<{ children?: ReactNode }>(cell) ? cell.props.children : cell}
                    {sort?.col === idx ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>{visibleRows}</tbody>
          </table>
        ) : (
          <table ref={tableRef} {...props}>{children}</table>
        )}
      </div>
      {scrollable && (
        <p className="md-table-hint" id={hintId}>
          Scroll horizontally for more columns.
        </p>
      )}
    </div>
  );
}

function shallowEqualRecord(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]));
}

type MarkdownBlockProps = {
  text: string;
  bots: { slug: string; name: string }[];
  botsKey: string;
  renderers: Components;
  transformUrl: NonNullable<Options["urlTransform"]>;
  stabilize: boolean;
};

const MarkdownBlock = memo(
  function MarkdownBlock({ text, bots, renderers, transformUrl, stabilize }: MarkdownBlockProps) {
    const unclosedMermaid = stabilize && hasUnclosedCodeFence(text)?.lang === "mermaid";
    const content = useMemo(() => (stabilize ? stabilizeIncompleteMarkdown(text) : text), [text, stabilize]);
    const plugins = useMemo(
      () => [[remarkGfm, { singleTilde: false }], [remarkMath, { backslashDelimiters: true }], remarkProse, [remarkBotLinks, { bots }]] as Options["remarkPlugins"],
      [bots],
    );
    const rendered = (
      <ReactMarkdown skipHtml remarkPlugins={plugins} components={renderers} urlTransform={transformUrl}>
        {content}
      </ReactMarkdown>
    );
    return <StreamingMermaidContext value={unclosedMermaid}>{rendered}</StreamingMermaidContext>;
  },
  (prev, next) =>
    prev.text === next.text &&
    prev.stabilize === next.stabilize &&
    prev.botsKey === next.botsKey &&
    prev.renderers === next.renderers &&
    prev.transformUrl === next.transformUrl,
);

/** Drop-in message renderer. Caller retains workspace/link/image navigation. */
export function RichMarkdown({
  children,
  bots = EMPTY_BOTS,
  components,
  urlTransform,
  sortableTables = true,
  isAnimating = false,
  parseIncompleteMarkdown = isAnimating,
}: RichMarkdownProps) {
  const botsKey = useMemo(() => (bots.length ? JSON.stringify(bots) : ""), [bots]);
  const stableBots = useMemo(() => bots, [botsKey]);

  const stableComponentsRef = useRef(components);
  if (!shallowEqualRecord(stableComponentsRef.current as Record<string, unknown> | undefined, components as Record<string, unknown> | undefined)) {
    stableComponentsRef.current = components;
  }
  const stableComponents = stableComponentsRef.current;

  const table = useMemo(
    () => (props: ComponentPropsWithoutRef<"table"> & ExtraProps) => <RichTable {...props} sortable={sortableTables} />,
    [sortableTables],
  );

  const linkRenderer = useMemo(() => {
    const CustomA = stableComponents?.a;
    return function RichLink({ href, children: linkChildren, node, ...rest }: ComponentPropsWithoutRef<"a"> & ExtraProps) {
      if (href === INCOMPLETE_LINK_URL) {
        return (
          <span className="md-link md-link-pending" data-incomplete-link="true">
            {linkChildren}
          </span>
        );
      }
      if (CustomA) {
        const Anchor = CustomA as ElementType;
        return typeof CustomA === "string"
          ? <Anchor {...rest} href={href}>{linkChildren}</Anchor>
          : <Anchor {...rest} node={node} href={href}>{linkChildren}</Anchor>;
      }
      return <SafeMarkdownLink href={href}>{linkChildren}</SafeMarkdownLink>;
    };
  }, [stableComponents?.a]);

  const imageRenderer = useMemo(() => {
    const CustomImg = stableComponents?.img;
    return function RichImage({ src, alt, node, ...rest }: ComponentPropsWithoutRef<"img"> & ExtraProps) {
      if (src === INCOMPLETE_IMAGE_URL) {
        return (
          <span className="md-image-pending" data-incomplete-image="true">
            {alt || "Loading image…"}
          </span>
        );
      }
      if (CustomImg) {
        const Img = CustomImg as ElementType;
        return typeof CustomImg === "string"
          ? <Img {...rest} src={src} alt={alt} />
          : <Img {...rest} node={node} src={src} alt={alt} />;
      }
      return <img {...rest} src={src} alt={alt} />;
    };
  }, [stableComponents?.img]);

  const renderers = useMemo<Components>(
    () => ({
      table,
      ...stableComponents,
      a: linkRenderer,
      img: imageRenderer,
      pre: RichPre,
      code: RichCode,
    }),
    [table, stableComponents, linkRenderer, imageRenderer],
  );

  const transformUrl = useMemo<NonNullable<Options["urlTransform"]>>(() => {
    const base = urlTransform ?? DEFAULT_URL_TRANSFORM;
    return (url, key, node) => (url === INCOMPLETE_LINK_URL || url === INCOMPLETE_IMAGE_URL ? url : base(url, key, node));
  }, [urlTransform]);

  const blocks = useMemo(() => markdownBlocks(children), [children]);
  const shouldStabilize = Boolean(parseIncompleteMarkdown);

  return (
    <>
      {blocks.map((block, index) => (
        <MarkdownBlock
          key={index}
          text={block}
          bots={stableBots}
          botsKey={botsKey}
          renderers={renderers}
          transformUrl={transformUrl}
          stabilize={shouldStabilize && index === blocks.length - 1}
        />
      ))}
    </>
  );
}
