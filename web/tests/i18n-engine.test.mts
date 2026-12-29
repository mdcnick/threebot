import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import {
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  en,
  formatCurrency,
  formatDate,
  formatMessage,
  formatNumber,
  formatRelativeTime,
  formatTime,
  normalizeLocale,
  validateCatalog,
  type PartialMessageCatalog,
} from "../../shared/i18n/index.mts";

// React act's browser fallback creates Node message ports; track and close them so the runner exits cleanly.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};

const window = domWindow(new Window({ url: "http://i18n.test", width: 1024, height: 768 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "StorageEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = fileURLToPath(new URL("../", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "i18n-engine-test-entry",
      resolveId: (id) => (id.endsWith("virtual:i18n-tests") ? "\0i18n-tests" : undefined),
      load: (id) =>
        id === "\0i18n-tests"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export {
              I18nProvider,
              LOCALE_LOADERS,
              T,
              detectBrowserLocale,
              loadLocaleCatalog,
              readStoredLocale,
              useFormat,
              useLocale,
              useT,
            } from ${JSON.stringify(`${src}i18n/index.tsx`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:i18n-tests",
    write: false,
    rollupOptions: { output: { codeSplitting: true } },
  },
});

const entry = entryChunk(bundle);
const testDir = await mkdtemp(join(tmpdir(), "threebot-i18n-tests-"));
await writeFile(join(testDir, "package.json"), '{"type":"module"}\n');
for (const output of bundle.output) {
  if (output.type !== "chunk") continue;
  const target = join(testDir, output.fileName);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, output.code);
}
const testEntry = join(testDir, entry.fileName);

const {
  createElement: h,
  act,
  createRoot,
  I18nProvider,
  LOCALE_LOADERS,
  T,
  detectBrowserLocale,
  loadLocaleCatalog,
  useFormat,
  useLocale,
  useT,
} = await import(pathToFileURL(testEntry).href);

after(async () => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  await window.happyDOM.close();
  await rm(testDir, { recursive: true });
});

function setBrowserLanguages(languages: readonly string[], language = languages[0] ?? "en-US") {
  Object.defineProperty(window.navigator, "languages", { configurable: true, value: languages });
  Object.defineProperty(window.navigator, "language", { configurable: true, value: language });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.lang = "en";
  document.documentElement.dir = "ltr";
  setBrowserLanguages(["en-US"]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

test("I18nProvider renders English instantaneously with hooks, <T />, and useFormat()", async () => {
  function Probe() {
    const t = useT();
    const { locale, meta, isLoading, locales } = useLocale();
    const fmt = useFormat();
    const now = Date.parse("2026-12-10T12:00:00Z");
    return h(
      "div",
      null,
      h("span", { id: "locale" }, `${locale}:${meta.nativeName}:${locales.length}:${String(isLoading)}`),
      h("span", { id: "hook" }, t("nav.botMapCount", { count: 3 })),
      h("span", { id: "comp" }, h(T, { k: "chat.composer.placeholder", params: { bot: "Aria" } })),
      h("span", { id: "num" }, fmt.formatNumber(4200)),
      h("span", { id: "cur" }, fmt.formatCurrency(19.5, "USD")),
      h("span", { id: "rel" }, fmt.formatRelativeTime(now - 600_000, { now })),
    );
  }

  await act(async () => root.render(h(I18nProvider, null, h(Probe))));
  assert.equal(document.getElementById("locale")?.textContent, "en:English:8:false");
  assert.equal(document.getElementById("hook")?.textContent, "3 Bots");
  assert.equal(document.getElementById("comp")?.textContent, "Ask Aria");
  assert.equal(document.getElementById("num")?.textContent, "4,200");
  assert.equal(document.getElementById("cur")?.textContent, "$19.50");
  assert.equal(document.getElementById("rel")?.textContent, "10 minutes ago");
  assert.equal(document.documentElement.lang, "en");
  assert.equal(document.documentElement.dir, "ltr");
});

test("detects browser locale with regional fallbacks and respects localStorage threebot.locale", async () => {
  setBrowserLanguages(["pt-PT", "en-US"]);
  assert.equal(detectBrowserLocale(), "pt-BR");

  let observedLocale = "";
  let switchLocale: ((next: string) => void) | null = null;
  let reset: (() => void) | null = null;

  function Controls() {
    const { locale, setLocale, resetLocale } = useLocale();
    observedLocale = locale;
    switchLocale = setLocale;
    reset = resetLocale;
    return h("span", { id: "active" }, locale);
  }

  const noopLoaders = {
    "pt-BR": async () => ({}),
    ja: async () => ({ "common.save": "保存" }),
  };

  await act(async () => root.render(h(I18nProvider, { loaders: noopLoaders }, h(Controls))));
  assert.equal(observedLocale, "pt-BR");
  assert.equal(document.documentElement.lang, "pt-BR");

  // Switching locale persists to localStorage["threebot.locale"] and syncs <html lang>.
  await act(async () => {
    switchLocale?.("ja-JP");
  });
  assert.equal(observedLocale, "ja");
  assert.equal(window.localStorage.getItem(LOCALE_STORAGE_KEY), "ja");
  assert.equal(document.documentElement.lang, "ja");

  // Remounting honors persisted locale over browser navigator.languages.
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(h(I18nProvider, { loaders: noopLoaders }, h(Controls))));
  assert.equal(observedLocale, "ja");

  // Resetting clears localStorage and falls back to browser detection.
  await act(async () => {
    reset?.();
  });
  assert.equal(window.localStorage.getItem(LOCALE_STORAGE_KEY), null);
  assert.equal(observedLocale, "pt-BR");
});

test("lazy loader falls back to en immediately while chunk loads, prevents race overwrites, and degrades on error", async () => {
  const esChunk = deferred<PartialMessageCatalog>();
  const jaChunk = deferred<PartialMessageCatalog>();
  let switchTo: ((next: string) => void) | null = null;

  const loaders = {
    es: () => esChunk.promise,
    ja: () => jaChunk.promise,
    de: () => Promise.reject(new Error("offline chunk")),
  };

  function View() {
    const t = useT();
    const { locale, isLoading, setLocale } = useLocale();
    switchTo = setLocale;
    return h(
      "div",
      null,
      h("span", { id: "state" }, `${locale}|${String(isLoading)}`),
      h("span", { id: "save" }, t("common.save")),
      h("span", { id: "plural" }, t("nav.botMapCount", { count: 2 })),
      h("span", { id: "fallback" }, t("common.cancel")),
    );
  }

  await act(async () => root.render(h(I18nProvider, { initialLocale: "en", loaders, persist: false }, h(View))));
  assert.equal(document.getElementById("state")?.textContent, "en|false");
  assert.equal(document.getElementById("save")?.textContent, "Save");

  // Switch to Spanish: instant English fallback while chunk is pending.
  await act(async () => {
    switchTo?.("es");
  });
  assert.equal(document.getElementById("state")?.textContent, "es|true");
  assert.equal(document.getElementById("save")?.textContent, "Save");
  assert.equal(document.documentElement.lang, "es");

  // Switch rapidly to Japanese before Spanish resolves, then resolve Japanese first and Spanish late.
  await act(async () => {
    switchTo?.("ja");
  });
  assert.equal(document.getElementById("state")?.textContent, "ja|true");

  await act(async () => {
    jaChunk.resolve({
      "common.save": "保存",
      "nav.botMapCount": "{count, plural, other {# 台の Bot}}",
    });
    await jaChunk.promise;
  });
  assert.equal(document.getElementById("state")?.textContent, "ja|false");
  assert.equal(document.getElementById("save")?.textContent, "保存");
  assert.equal(document.getElementById("plural")?.textContent, "2 台の Bot");
  // Keys omitted in partial catalog gracefully fall back to English.
  assert.equal(document.getElementById("fallback")?.textContent, "Cancel");

  // Stale Spanish resolution must NOT overwrite active Japanese catalog.
  await act(async () => {
    esChunk.resolve({ "common.save": "Guardar" });
    await esChunk.promise;
  });
  assert.equal(document.getElementById("state")?.textContent, "ja|false");
  assert.equal(document.getElementById("save")?.textContent, "保存");

  // Failed chunk load settles cleanly to English without throwing.
  await act(async () => {
    switchTo?.("de");
    await Promise.resolve();
  });
  assert.equal(document.getElementById("state")?.textContent, "de|false");
  assert.equal(document.getElementById("save")?.textContent, "Save");
});

test("a language file that can't load is reported once, to whoever asked for it", async (t) => {
  const original = LOCALE_LOADERS.fr;
  (LOCALE_LOADERS as Record<string, unknown>).fr = async () => { throw new Error("offline"); };
  t.after(() => { (LOCALE_LOADERS as Record<string, unknown>).fr = original; });
  const unhandled: unknown[] = [];
  const listen = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", listen);
  t.after(() => { process.off("unhandledRejection", listen); });
  await assert.rejects(loadLocaleCatalog("fr"), /offline/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(unhandled, []);
});

test("default LOCALE_LOADERS map wires all 7 non-English locales as separate lazy chunks", async () => {
  const nonEnglish = SUPPORTED_LOCALES.filter((code) => code !== "en");
  assert.deepEqual(Object.keys(LOCALE_LOADERS).sort(), [...nonEnglish].sort());

  // Verify Vite emitted an independent lazy chunk for every non-English locale.
  const lazyChunks = bundle.output
    .filter((output) => output.type === "chunk" && !output.isEntry)
    .map((chunk) => chunk.name);
  for (const locale of nonEnglish) {
    assert.ok(lazyChunks.includes(locale), `expected separate lazy chunk for ${locale}, got: ${lazyChunks.join(", ")}`);
  }

  for (const locale of SUPPORTED_LOCALES) {
    const catalog = await loadLocaleCatalog(locale);
    assert.equal(typeof catalog, "object");
    assert.deepEqual(validateCatalog(locale, catalog).issues, [], `${locale} has every key and placeholder`);
  }
});

test("shared formatter, normalization, and validateCatalog work identically in web test runtime", () => {
  assert.equal(normalizeLocale("pt"), "pt-BR");
  assert.equal(normalizeLocale("zh"), "zh-CN");
  assert.equal(normalizeLocale("es-MX"), "es");

  assert.equal(formatMessage("{count, plural, one {# Bot} other {# Bots}}", { count: 1 }, "en"), "1 Bot");
  assert.equal(formatMessage("{count, plural, one {# Bot} other {# Bots}}", { count: 5 }, "en"), "5 Bots");
  assert.equal(formatDate(new Date("2026-12-10T00:00:00Z"), "en", { month: "short", day: "numeric", timeZone: "UTC" }), "Dec 10");
  assert.equal(formatTime(new Date("2026-12-10T08:05:00Z"), "en", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" }), "08:05");
  assert.equal(formatRelativeTime(-2, "en", { unit: "hour" }), "2 hours ago");
  assert.equal(formatNumber(9876, "en"), "9,876");
  assert.equal(formatCurrency(12, "USD", "en"), "$12.00");

  const valid = validateCatalog("en", en);
  assert.equal(valid.ok, true);

  const invalid = validateCatalog("fr", { ...en, "common.save": "Enregistrer {bad}" });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.issues.some((issue) => issue.code === "extra-placeholder" && issue.key === "common.save"));
});
