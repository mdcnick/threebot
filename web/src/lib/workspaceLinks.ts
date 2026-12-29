function normalizePath(path: string): string[] | null {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!parts.length) return null; parts.pop(); }
    else parts.push(part);
  }
  return parts;
}

/** Filesystem paths from RPC are already decoded; percent signs are literal filename characters. */
export function workspaceFilePath(path: string): string | null {
  if (path.startsWith("/") || /^[a-z][a-z\d+.-]*:/i.test(path) || /[\\\x00-\x1f\x7f]/.test(path)) return null;
  const parts = normalizePath(path);
  return parts?.length ? parts.join("/") : null;
}

const WINDOWS_DRIVE = /^([a-z]):[\\/]/i;

/**
 * Normalized segments of a host path. On Windows either separator works, and a colon (an alternate
 * data stream) or a name ending in a dot or space (Windows drops those, so `.. ` would mean `..`) is refused.
 */
function hostSegments(path: string, windows: boolean): string[] | null {
  if (!windows && path.includes("\\")) return null;
  const parts = normalizePath(windows ? path.replaceAll("\\", "/") : path);
  return parts && windows && parts.some((part) => part.includes(":") || /[. ]$/.test(part)) ? null : parts;
}

/** An absolute host path: `/...` on POSIX, or `C:\...` / `C:/...` on Windows. Never UNC (`//host`, `\\host`). */
function absoluteHostPath(path: string): { drive: string; parts: string[] } | null {
  const drive = WINDOWS_DRIVE.exec(path);
  const rest = drive ? path.slice(3) : path.startsWith("/") ? path.slice(1) : null;
  if (rest === null || /^[\\/]/.test(rest)) return null;
  const parts = hostSegments(rest, Boolean(drive));
  return parts && { drive: drive ? drive[1].toUpperCase() : "", parts };
}

/** An absolute host path in one spelling: `/a/b`, or `C:\a\b` with the drive upper-cased. */
export function canonicalHostPath(path: string): string | null {
  const absolute = absoluteHostPath(path);
  if (!absolute?.parts.length) return null;
  return absolute.drive ? `${absolute.drive}:\\${absolute.parts.join("\\")}` : `/${absolute.parts.join("/")}`;
}

/** One key per host file: the canonical path, lower-cased on Windows, where names match case-insensitively. */
export function hostPathKey(path: string): string {
  const canonical = canonicalHostPath(path) ?? path;
  return /^[A-Z]:\\/.test(canonical) ? canonical.toLowerCase() : canonical;
}

/**
 * The workspace-relative path (`library/chart.png`) of a literal host path, as a tool reports it:
 * already decoded, so `%`, `#` and `?` are filename characters. An absolute path must sit inside
 * `workspaceRoot`; a relative one resolves from it and may not climb out. On a Windows root
 * (`C:\...` or `C:/...`) either separator works, and the drive and names match case-insensitively.
 */
export function hostWorkspacePath(path: string, workspaceRoot: string): string | null {
  if (UNSAFE_PATH_CHARACTERS.test(path)) return null;
  const windows = WINDOWS_DRIVE.test(workspaceRoot);
  let parts: string[] | null;
  if (path.startsWith("/") || /^[a-z]:/i.test(path) || (windows && path.startsWith("\\"))) {
    const root = absoluteHostPath(workspaceRoot), absolute = absoluteHostPath(path);
    if (!root?.parts.length || !absolute || absolute.drive !== root.drive || absolute.parts.length <= root.parts.length) return null;
    const same = (a: string, b: string) => windows ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!root.parts.every((part, index) => same(part, absolute.parts[index]))) return null;
    parts = absolute.parts.slice(root.parts.length);
  } else {
    if (/^[a-z][a-z\d+.-]*:/i.test(path)) return null;
    parts = hostSegments(path, windows);
  }
  return parts?.length ? parts.join("/") : null;
}

/**
 * Resolve local references without ever treating an HTTP URL as a workspace file. On a Windows
 * workspace a backslash is a separator (Markdown sends it as `%5C`); on POSIX it is refused.
 */
export function workspaceLinkPath(href: string, workspaceRoot: string, fromPath?: string): string | null {
  const windows = WINDOWS_DRIVE.test(workspaceRoot);
  if (!absoluteHostPath(workspaceRoot)?.parts.length || /[\x00-\x1f\x7f]/.test(href) || (!windows && href.includes("\\"))) return null;
  // A drive (`C:/`, or `C:%5C` as Markdown encodes `C:\`) is a path on a Windows workspace, not a URL scheme.
  const foreign = (path: string) => (/^[a-z][a-z\d+.-]*:/i.test(path) && !(windows && /^[a-z]:(\/|%5c)/i.test(path))) || path.startsWith("//");
  let source = windows ? href.replaceAll("\\", "/") : href;
  if (/^file:/i.test(source)) {
    try {
      const url = new URL(source);
      if (url.hostname || url.search) return null;
      source = url.pathname;
    } catch { return null; }
    // `file:///C:/x`: the drive follows the URL's leading slash.
    if (windows && /^\/[a-z]:/i.test(source)) source = source.slice(1);
  } else if (foreign(source)) return null;
  // Fragments identify content within the file, never a different resource.
  source = source.split("#", 1)[0];
  if (!source || source.includes("?")) return null;
  try { source = decodeURIComponent(source); } catch { return null; }
  if (windows) source = source.replaceAll("\\", "/");
  if (/[\\\x00-\x1f\x7f?#]/.test(source) || /%[\da-f]{2}/i.test(source) || foreign(source)) return null;
  if (source.startsWith("/") || /^[a-z]:/i.test(source)) return hostWorkspacePath(source, workspaceRoot);
  // Plain prose, web routes and anchors are not implicit filesystem links.
  if (!source.startsWith("./") && !source.startsWith("../") && !source.startsWith("library/") && !/\.[a-z\d]{1,12}$/i.test(source)) return null;
  const directory = fromPath ? fromPath.split("/").slice(0, -1).join("/") : "";
  const parts = hostSegments(`${source.startsWith("library/") ? "" : directory}/${source}`, windows);
  return parts?.length ? parts.join("/") : null;
}

/** Control characters (C0, DEL, C1), line separators and bidirectional overrides: never in a path we show or sign. */
const UNSAFE_PATH_CHARACTERS = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;

/** A path in the home folder: `~/…` or `~\…` (`~%5C` as Markdown encodes it). Never another user's (`~name/…`). */
export function isHomePath(path: string): boolean {
  return /^~(?:[\\/]|%5c)/i.test(path);
}

/**
 * The picture, video or sound a literal host path names, as a tool reports it: `/…`, `C:\…`, `C:/…` or
 * `~/…`, already decoded, so `%`, `#` and `?` are filename characters. A home path keeps its `~`: only
 * the T3 that signs the file knows its machine's home folder. That machine may run Windows, so a home
 * path takes either separator and follows the Windows name rules, and `..` may not climb out of it.
 */
export function hostMediaPath(path: string): string | null {
  if (UNSAFE_PATH_CHARACTERS.test(path)) return null;
  let host: string | null;
  if (isHomePath(path)) {
    const parts = /^~[\\/](?![\\/])/.test(path) ? hostSegments(path.slice(2), true) : null;
    host = parts?.length ? `~/${parts.join("/")}` : null;
  } else host = canonicalHostPath(path);
  return host && ["image", "video", "audio"].includes(workspaceFileKind(host)) ? host : null;
}

/**
 * The host file a Markdown image names by absolute or home path: `/…`, `C:\…`, `C:/…`, `~/…` or a local
 * `file:///…` URL, as T3 Code draws it. Pictures, videos and sounds only, and only for an image's `src`:
 * never a link's `href`, so a message can't turn a host path into something to click.
 *
 * Markdown percent-encodes what it can't put in a URL (a space, a backslash), so the path is decoded
 * once; a fragment is dropped. A query, a `file://` URL for another host, another user's `~name` path, a
 * control character, a double encoding or a name that isn't media are refused. T3 checks the file again
 * before it signs a URL for it.
 */
export function localMediaPath(src: string): string | null {
  if (typeof src !== "string" || UNSAFE_PATH_CHARACTERS.test(src)) return null;
  let source = src;
  if (/^file:/i.test(source)) {
    // `file:tmp/x.png` would parse as `/tmp/x.png`: a file URL must name its path from the root.
    if (!/^file:\//i.test(source)) return null;
    let url: URL;
    try { url = new URL(source); } catch { return null; }
    if (url.protocol !== "file:" || url.hostname || url.port || url.username || url.password || url.search) return null;
    source = url.pathname;
    // `file:///C:/x.png`: the drive follows the URL's leading slash.
    if (/^\/[a-z]:/i.test(source)) source = source.slice(1);
  } else {
    // Absolute as written: an encoded slash or drive (`%2Ftmp`, `C%3A`) is not a way in.
    if (!/^(\/|[a-z]:)/i.test(source) && !isHomePath(source)) return null;
    source = source.split("#", 1)[0];
    if (source.includes("?")) return null;
  }
  // Markdown leaves a `%` that isn't an escape (`50%off.png`) as written: only whole escapes decode.
  source = source.replace(/(?:%[\da-f]{2})+/gi, (run) => { try { return decodeURIComponent(run); } catch { return run; } });
  if (UNSAFE_PATH_CHARACTERS.test(source) || /[?#]/.test(source) || /%[\da-f]{2}/i.test(source)) return null;
  // Windows takes either separator; a colon past the drive names an alternate data stream, not a file.
  return hostMediaPath(source);
}

/**
 * Whether react-markdown's `urlTransform` should keep `url` as written: only an image's `src` naming a
 * host file to draw. `key` and `tagName` are the attribute and element react-markdown passes in.
 */
export function keepsLocalImageSrc(url: string, key: string, tagName: string | undefined): boolean {
  return key === "src" && tagName === "img" && localMediaPath(url) !== null;
}

/** What a file's name says it is. The pictures are T3's own list, so a picture it previews is never taken for another file. */
export function workspaceFileKind(path: string): "image" | "video" | "audio" | "html" | "pdf" | "sheet" | "doc" | "text" | "file" {
  if (/\.(a?png|jpe?g|jfif|gif|webp|svg|avif|bmp|ico|hei[cf]|tiff?)$/i.test(path)) return "image";
  if (/\.(mp4|webm|mov|m4v|ogv)$/i.test(path)) return "video";
  if (/\.(mp3|wav|ogg|oga|m4a|aac|flac|opus)$/i.test(path)) return "audio";
  if (/\.html?$/i.test(path)) return "html";
  if (/\.pdf$/i.test(path)) return "pdf";
  if (/\.xlsx$/i.test(path)) return "sheet";
  if (/\.docx$/i.test(path)) return "doc";
  if (/\.(md|txt|csv|json|ya?ml|xml|log|[cm]?[jt]sx?|css|sh|py|sql)$/i.test(path) || /(^|\/)(README|LICENSE)$/i.test(path)) return "text";
  return "file";
}

/**
 * The image file a tool names: workspace-relative inside the workspace, else by absolute or `~/` path for
 * T3's media-file grant, as a Markdown image is. Null when it isn't an image or no such path.
 * Literal filesystem paths preserve `#`, `?`, and `%`; only actual `file:` URLs go through URL link parsing.
 */
export function imageFile(path: string, workspaceRoot: string): { kind: "workspace" | "host"; path: string } | null {
  const normalized = path.trim();
  if (!normalized) return null;
  const url = /^file:/i.test(normalized);
  const rel = isHomePath(normalized) ? null : url ? workspaceLinkPath(normalized, workspaceRoot) : hostWorkspacePath(normalized, workspaceRoot);
  const file = rel ?? (url ? localMediaPath(normalized) : hostMediaPath(normalized));
  return file && workspaceFileKind(file) === "image" ? { kind: rel ? "workspace" : "host", path: file } : null;
}

export type WorkspaceResource = { _tag: "workspace-file"; threadId: string; path: string };
/** Media on the host outside the workspace, by absolute or home path (see `localMediaPath`). */
export type MediaFileResource = { _tag: "media-file"; threadId: string; path: string };
export type LibraryResource = WorkspaceResource | MediaFileResource | { _tag: "attachment"; attachmentId: string; disposition?: "inline" | "attachment" };
