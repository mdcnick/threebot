// High-DPI theme-styled PNG export & clipboard copy for Markdown HTML `<table>` elements
// (T3 #43435 parity). Uses SVG `<foreignObject>` with automatic Canvas 2D fallback so it
// works crisply across browsers and never fails on canvas-taint restrictions.
import {
  mixRgbaColors,
  parseCssColor,
  rgbaToHex,
} from "./htmlRenderProtocol";
import { readActiveHtmlRenderTheme } from "./useHtmlRenderTheme";

export type TableExportTheme = {
  dark: boolean;
  background: string;
  surface: string;
  elevated: string;
  foreground: string;
  mutedForeground: string;
  border: string;
  borderStrong: string;
  accent: string;
  fontSans: string;
  fontMono: string;
};

export type TableCellAlign = "left" | "center" | "right";

export type ExtractedTableData = {
  headers: string[];
  rows: string[][];
  alignments: TableCellAlign[];
};

export type TablePngOptions = {
  /** Device pixel ratio multiplier (default `2`). */
  scale?: number;
  /** Maximum PNG pixel dimension along either axis (default `4096`). */
  maxDimension?: number;
  /** Outer card padding in CSS px (default `16`). */
  padding?: number;
  /** Maximum target width in CSS px before wrapping cells (default `960`). */
  maxWidth?: number;
  /** Force Canvas 2D renderer instead of SVG `<foreignObject>` (useful in headless environments). */
  preferCanvasFallback?: boolean;
};

export type TablePngCopyOptions = TablePngOptions & {
  clipboard?: Pick<Clipboard, "write">;
  ClipboardItemCtor?: typeof ClipboardItem;
};

function blendColor(base: string, tint: string, ratio: number): string {
  const a = parseCssColor(base);
  const b = parseCssColor(tint);
  if (!a || !b) return base;
  return rgbaToHex(mixRgbaColors([a[0], a[1], a[2], 1], [b[0], b[1], b[2], 1], ratio));
}

export function resolveTableExportTheme(theme?: Partial<TableExportTheme>): TableExportTheme {
  const active = readActiveHtmlRenderTheme();
  return {
    dark: theme?.dark ?? active.dark,
    background: theme?.background ?? active.background,
    surface: theme?.surface ?? active.surface,
    elevated: theme?.elevated ?? active.elevated,
    foreground: theme?.foreground ?? active.foreground,
    mutedForeground: theme?.mutedForeground ?? active.mutedForeground,
    border: theme?.border ?? active.border,
    borderStrong: theme?.borderStrong ?? active.borderStrong,
    accent: theme?.accent ?? active.accent,
    fontSans: theme?.fontSans ?? active.fontSans,
    fontMono: theme?.fontMono ?? active.fontMono,
  };
}

function readCellAlign(cell: Element | undefined): TableCellAlign {
  if (!cell) return "left";
  const attr = cell.getAttribute("align")?.trim().toLowerCase();
  const styleAlign =
    cell instanceof HTMLElement ? cell.style.textAlign.trim().toLowerCase() : "";
  const raw = styleAlign || attr || "";
  if (raw === "right" || raw === "end") return "right";
  if (raw === "center") return "center";
  return "left";
}

function cleanCellText(cell: Element): string {
  return (cell.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** Extract normalized headers, body rows, and column alignments from an HTML `<table>`. */
export function extractTableData(tableEl: HTMLTableElement): ExtractedTableData {
  const theadRow = tableEl.querySelector("thead tr");
  const allRows = Array.from(tableEl.querySelectorAll("tr"));

  let headerCells: Element[] = [];
  let bodyRows: Element[] = [];

  if (theadRow) {
    headerCells = Array.from(theadRow.children).filter(
      (el) => el.tagName.toLowerCase() === "th" || el.tagName.toLowerCase() === "td",
    );
    const tbodyRows = Array.from(tableEl.querySelectorAll("tbody tr"));
    bodyRows = tbodyRows.length > 0 ? tbodyRows : allRows.filter((row) => row !== theadRow);
  } else if (allRows.length > 0) {
    const firstCells = Array.from(allRows[0].children);
    const firstIsHeader = firstCells.length > 0 && firstCells.every((c) => c.tagName.toLowerCase() === "th");
    if (firstIsHeader) {
      headerCells = firstCells;
      bodyRows = allRows.slice(1);
    } else {
      bodyRows = allRows;
    }
  }

  const headers = headerCells.map(cleanCellText);
  const rows = bodyRows.map((row) =>
    Array.from(row.children)
      .filter((el) => el.tagName.toLowerCase() === "td" || el.tagName.toLowerCase() === "th")
      .map(cleanCellText),
  );

  const colCount = Math.max(headers.length, ...rows.map((r) => r.length), 0);
  const alignments: TableCellAlign[] = [];
  for (let col = 0; col < colCount; col++) {
    const sampleCell =
      headerCells[col] ??
      (bodyRows[0] ? Array.from(bodyRows[0].children)[col] : undefined);
    alignments.push(readCellAlign(sampleCell));
  }

  return { headers, rows, alignments };
}

function sanitizeClonedTable(tableEl: HTMLTableElement): HTMLTableElement {
  const clone = tableEl.cloneNode(true) as HTMLTableElement;
  for (const forbidden of Array.from(clone.querySelectorAll("script, iframe, object, embed, link, style"))) {
    forbidden.remove();
  }
  const elements: Element[] = [clone, ...Array.from(clone.querySelectorAll("*"))];
  for (const el of elements) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim();
      if (name.startsWith("on") || name === "srcdoc") {
        el.removeAttribute(attr.name);
      } else if ((name === "href" || name === "src") && /^\s*(?:javascript|vbscript|data):/i.test(val)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  return clone;
}

function estimateTableDimensions(
  tableEl: HTMLTableElement,
  data: ExtractedTableData,
  padding: number,
  maxWidth: number,
): { width: number; height: number } {
  const rect = typeof tableEl.getBoundingClientRect === "function" ? tableEl.getBoundingClientRect() : null;
  if (rect && rect.width > 40 && rect.height > 24) {
    return {
      width: Math.min(maxWidth, Math.ceil(rect.width) + padding * 2),
      height: Math.ceil(rect.height) + padding * 2,
    };
  }
  const colCount = Math.max(1, data.alignments.length);
  const colWidths = new Array<number>(colCount).fill(80);
  const inspectRow = (cells: string[]) => {
    cells.forEach((text, i) => {
      if (i < colCount) {
        colWidths[i] = Math.min(320, Math.max(colWidths[i], text.length * 8 + 28));
      }
    });
  };
  if (data.headers.length) inspectRow(data.headers);
  for (const row of data.rows) inspectRow(row);

  const naturalWidth = colWidths.reduce((sum, w) => sum + w, 0);
  const innerWidth = Math.max(280, Math.min(maxWidth - padding * 2, naturalWidth));
  const rowCount = (data.headers.length > 0 ? 1 : 0) + data.rows.length;
  const innerHeight = Math.max(48, rowCount * 38 + 4);
  return {
    width: Math.ceil(innerWidth + padding * 2),
    height: Math.ceil(innerHeight + padding * 2),
  };
}

/**
 * Build a clean, sanitized, theme-styled SVG `<foreignObject>` representation of `tableEl`
 * suitable for crisp high-DPI PNG rasterization.
 */
export function buildTableSvgMarkup(
  tableEl: HTMLTableElement,
  themeInput?: Partial<TableExportTheme>,
  options: TablePngOptions = {},
): { svg: string; width: number; height: number } {
  const theme = resolveTableExportTheme(themeInput);
  const padding = Math.max(0, options.padding ?? 16);
  const maxWidth = Math.max(320, options.maxWidth ?? 960);
  const data = extractTableData(tableEl);
  const { width, height } = estimateTableDimensions(tableEl, data, padding, maxWidth);

  const sanitizedTable = sanitizeClonedTable(tableEl);
  const xhtmlTable = new XMLSerializer().serializeToString(sanitizedTable);
  const headerBg = blendColor(theme.surface, theme.accent, theme.dark ? 0.14 : 0.08);
  const stripeBg = blendColor(theme.background, theme.surface, 0.45);
  const safeSans = theme.fontSans.replace(/"/g, "'");
  const safeMono = theme.fontMono.replace(/"/g, "'");

  const css = [
    `*{box-sizing:border-box}`,
    `.tbl-card{width:100%;height:100%;padding:${padding}px;background:${theme.background};font-family:${safeSans};color:${theme.foreground};-webkit-font-smoothing:antialiased}`,
    `.tbl-frame{border:1px solid ${theme.borderStrong};border-radius:12px;overflow:hidden;background:${theme.surface}}`,
    `table{width:100%;border-collapse:collapse;font-size:13px;line-height:19px;margin:0}`,
    `thead th{background:${headerBg};color:${theme.foreground};font-weight:600;border-bottom:1px solid ${theme.borderStrong};padding:9px 12px;text-align:left;vertical-align:top}`,
    `tbody td,tbody th{padding:8px 12px;border-bottom:1px solid ${theme.border};color:${theme.foreground};vertical-align:top;overflow-wrap:break-word}`,
    `tbody tr:nth-child(even) td{background:${stripeBg}}`,
    `tbody tr:last-child td,tbody tr:last-child th{border-bottom:0}`,
    `code{font-family:${safeMono};font-size:0.92em;background:${theme.elevated};padding:1px 4px;border-radius:4px}`,
  ].join("");

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="${theme.background}" />`,
    `<foreignObject x="0" y="0" width="${width}" height="${height}">`,
    `<div xmlns="http://www.w3.org/1999/xhtml" class="tbl-card">`,
    `<style>${css}</style>`,
    `<div class="tbl-frame">${xhtmlTable}</div>`,
    `</div>`,
    `</foreignObject>`,
    `</svg>`,
  ].join("");

  return { svg, width, height };
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxLineWidth: number,
): string[] {
  if (!text) return [""];
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  const measure = (s: string) =>
    typeof ctx.measureText === "function" ? ctx.measureText(s).width : s.length * 7.5;

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (measure(candidate) <= maxLineWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [""];
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/**
 * Pure Canvas 2D table renderer fallback (never taints the canvas).
 * Produces a crisp theme-styled high-DPI PNG `Blob` from extracted table data.
 */
export async function renderTableToCanvasFallback(
  data: ExtractedTableData,
  themeInput?: Partial<TableExportTheme>,
  options: TablePngOptions = {},
): Promise<Blob> {
  if (typeof document === "undefined") {
    throw new Error("PNG export requires a browser document.");
  }
  const theme = resolveTableExportTheme(themeInput);
  const padding = Math.max(8, options.padding ?? 16);
  const maxWidth = Math.max(320, options.maxWidth ?? 960);
  const cellPadX = 12;
  const cellPadY = 9;
  const lineHeight = 19;
  const fontSize = 13;

  const colCount = Math.max(1, data.headers.length, ...data.rows.map((r) => r.length));
  const measureCanvas = document.createElement("canvas");
  const mctx = measureCanvas.getContext("2d");
  if (!mctx) throw new Error("Canvas 2D context unavailable.");
  mctx.font = `${fontSize}px ${theme.fontSans}`;

  const measureTextWidth = (text: string, bold = false) => {
    mctx.font = `${bold ? "600 " : ""}${fontSize}px ${theme.fontSans}`;
    const width = typeof mctx.measureText === "function" ? mctx.measureText(text).width : 0;
    return width > 0 ? width : text.length * 7.6;
  };

  const colWidths = new Array<number>(colCount).fill(72);
  for (let c = 0; c < colCount; c++) {
    if (data.headers[c]) {
      colWidths[c] = Math.max(colWidths[c], measureTextWidth(data.headers[c], true) + cellPadX * 2);
    }
    for (const row of data.rows) {
      if (row[c]) {
        colWidths[c] = Math.max(colWidths[c], measureTextWidth(row[c], false) + cellPadX * 2);
      }
    }
  }

  const maxInnerWidth = maxWidth - padding * 2;
  const totalNaturalWidth = colWidths.reduce((a, b) => a + b, 0);
  if (totalNaturalWidth > maxInnerWidth) {
    const shrink = maxInnerWidth / totalNaturalWidth;
    for (let c = 0; c < colCount; c++) {
      colWidths[c] = Math.max(64, Math.floor(colWidths[c] * shrink));
    }
  }

  const innerWidth = Math.max(240, colWidths.reduce((a, b) => a + b, 0));

  const layoutRow = (cells: string[], bold: boolean) => {
    mctx.font = `${bold ? "600 " : ""}${fontSize}px ${theme.fontSans}`;
    const wrapped = Array.from({ length: colCount }, (_, c) =>
      wrapTextLines(mctx, cells[c] ?? "", Math.max(36, colWidths[c] - cellPadX * 2)),
    );
    const maxLines = Math.max(1, ...wrapped.map((lines) => lines.length));
    return { wrapped, height: maxLines * lineHeight + cellPadY * 2 };
  };

  const laidOutHeader = data.headers.length > 0 ? layoutRow(data.headers, true) : null;
  const laidOutRows = data.rows.map((row) => layoutRow(row, false));

  const innerHeight =
    (laidOutHeader?.height ?? 0) + laidOutRows.reduce((sum, r) => sum + r.height, 0);
  const totalWidth = Math.ceil(innerWidth + padding * 2);
  const totalHeight = Math.ceil(Math.max(48, innerHeight) + padding * 2);

  const maxDim = Math.max(256, options.maxDimension ?? 4096);
  const scale = Math.max(1, Math.min(options.scale ?? 2, maxDim / Math.max(totalWidth, totalHeight)));

  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(totalWidth * scale);
  canvas.height = Math.ceil(totalHeight * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable.");
  ctx.scale(scale, scale);

  // Outer theme backdrop
  ctx.fillStyle = theme.background;
  ctx.fillRect(0, 0, totalWidth, totalHeight);

  // Rounded table surface card
  const frameX = padding;
  const frameY = padding;
  const frameW = innerWidth;
  const frameH = Math.max(48, innerHeight);

  ctx.save();
  drawRoundedRect(ctx, frameX, frameY, frameW, frameH, 12);
  ctx.fillStyle = theme.surface;
  ctx.fill();
  ctx.clip();

  const headerBg = blendColor(theme.surface, theme.accent, theme.dark ? 0.14 : 0.08);
  const stripeBg = blendColor(theme.background, theme.surface, 0.45);
  let y = frameY;

  const paintRow = (
    laidOut: { wrapped: string[][]; height: number },
    bold: boolean,
    bgFill: string | null,
    borderColor: string | null,
  ) => {
    if (bgFill) {
      ctx.fillStyle = bgFill;
      ctx.fillRect(frameX, y, frameW, laidOut.height);
    }
    ctx.fillStyle = theme.foreground;
    ctx.font = `${bold ? "600 " : ""}${fontSize}px ${theme.fontSans}`;
    ctx.textBaseline = "top";
    let x = frameX;
    for (let c = 0; c < colCount; c++) {
      const colW = colWidths[c];
      const align = data.alignments[c] ?? "left";
      ctx.textAlign = align;
      const textX =
        align === "right" ? x + colW - cellPadX : align === "center" ? x + colW / 2 : x + cellPadX;
      laidOut.wrapped[c].forEach((line, lineIdx) => {
        ctx.fillText(line, textX, y + cellPadY + lineIdx * lineHeight);
      });
      x += colW;
    }
    if (borderColor) {
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(frameX, y + laidOut.height - 0.5);
      ctx.lineTo(frameX + frameW, y + laidOut.height - 0.5);
      ctx.stroke();
    }
    y += laidOut.height;
  };

  if (laidOutHeader) {
    paintRow(laidOutHeader, true, headerBg, theme.borderStrong);
  }
  laidOutRows.forEach((row, index) => {
    const isLast = index === laidOutRows.length - 1;
    paintRow(row, false, index % 2 === 1 ? stripeBg : null, isLast ? null : theme.border);
  });

  ctx.restore();

  // Crisp outer card stroke
  drawRoundedRect(ctx, frameX + 0.5, frameY + 0.5, frameW - 1, frameH - 1, 12);
  ctx.strokeStyle = theme.borderStrong;
  ctx.lineWidth = 1;
  ctx.stroke();

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Could not encode table PNG."))),
      "image/png",
    );
  });
}

/**
 * Render an HTML `<table>` into a crisp, theme-styled high-DPI PNG `Blob`.
 * Attempts SVG `<foreignObject>` rasterization first to preserve inline formatting,
 * automatically falling back to direct Canvas 2D rendering if unsupported or tainted.
 */
export async function exportTableAsPng(
  tableEl: HTMLTableElement,
  themeInput?: Partial<TableExportTheme>,
  options: TablePngOptions = {},
): Promise<Blob> {
  const theme = resolveTableExportTheme(themeInput);
  if (!options.preferCanvasFallback && typeof document !== "undefined" && typeof Image === "function") {
    let svgUrl: string | null = null;
    try {
      const { svg, width, height } = buildTableSvgMarkup(tableEl, theme, options);
      const maxDim = Math.max(256, options.maxDimension ?? 4096);
      const scale = Math.max(1, Math.min(options.scale ?? 2, maxDim / Math.max(width, height)));
      svgUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
      const img = document.createElement("img");
      img.src = svgUrl;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(width * scale);
      canvas.height = Math.ceil(height * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas 2D unavailable.");
      ctx.scale(scale, scale);
      ctx.fillStyle = theme.background;
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      return await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error("SVG foreignObject toBlob failed"))),
          "image/png",
        );
      });
    } catch {
      // Fall through to guaranteed untainted Canvas 2D renderer.
    } finally {
      if (svgUrl) URL.revokeObjectURL(svgUrl);
    }
  }
  const data = extractTableData(tableEl);
  return renderTableToCanvasFallback(data, theme, options);
}

/**
 * Render a Markdown `<table>` as a high-DPI theme-styled PNG and copy it to the clipboard.
 * Starts `clipboard.write` immediately within the click event for Safari compatibility.
 */
export async function copyTableAsPng(
  tableEl: HTMLTableElement,
  themeInput?: Partial<TableExportTheme>,
  options: TablePngCopyOptions = {},
): Promise<Blob> {
  const clipboard = options.clipboard ?? (typeof navigator !== "undefined" ? navigator.clipboard : undefined);
  const ClipboardItemCtor = options.ClipboardItemCtor ?? globalThis.ClipboardItem;
  if (!clipboard?.write || typeof ClipboardItemCtor !== "function") {
    throw new Error("Copying table PNGs isn't supported in this browser.");
  }

  const pngPromise = exportTableAsPng(tableEl, themeInput, options);
  const pngFailure = pngPromise.then(() => null, (err: unknown) => err);
  try {
    await clipboard.write([new ClipboardItemCtor({ "image/png": pngPromise })]);
  } catch (err) {
    const renderErr = await pngFailure;
    if (renderErr) throw renderErr;
    throw err;
  }
  const renderErr = await pngFailure;
  if (renderErr) throw renderErr;
  return await pngPromise;
}
