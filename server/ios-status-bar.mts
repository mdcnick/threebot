// The status bar style of an installed iPhone app lives in the page head, so the gateway rewrites it
// while serving index.html. A changed style also changes the served service worker: its build
// revision (so the browser installs a new worker) and the index.html meta marker it precaches
// (so an installed PWA fetches the rewritten page instead of reusing the old cached one).
import { createHash } from "node:crypto";
import { DEFAULT_IOS_STATUS_BAR_STYLE, type IosStatusBarStyle } from "../shared/ios-status-bar.mts";

const STATUS_BAR_META = /(<meta\s+name="apple-mobile-web-app-status-bar-style"\s+content=")[^"]*(")/i;
// Inside the worker's BUILD JSON the same marker carries escaped quotes.
const WORKER_STATUS_BAR_MARKER = /(name=\\"apple-mobile-web-app-status-bar-style\\" content=\\")([^\\"]*)(\\")/;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

export function iosStatusBarHtml(html: string, style: IosStatusBarStyle): string {
  return html.replace(STATUS_BAR_META, `$1${style}$2`);
}

export function iosStatusBarWorker(worker: string, style: IosStatusBarStyle): string {
  if (style === DEFAULT_IOS_STATUS_BAR_STYLE) return worker;
  let changed = false;
  const stamped = worker
    .replace(/"revision":"([0-9a-f]+)"/, (_match, original: string) => {
      changed = true;
      return `"revision":"${sha(`${original}:ios-status-bar:${style}`).slice(0, 24)}"`;
    })
    .replace(WORKER_STATUS_BAR_MARKER, (_match, head: string, _previous: string, tail: string) => `${head}${style}${tail}`);
  return changed ? `${stamped}\n// ios-status-bar:${style}\n` : worker;
}
