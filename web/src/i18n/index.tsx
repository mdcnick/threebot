// Web React i18n runtime for Threebot v0.2.
// English (`en`) is bundled synchronously with zero extra bytes for other locales.
// Non-English catalogs lazy-load via Vite code-split dynamic `import()` chunks with instant `en` fallback.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { en } from "../../../shared/i18n/en.mts";
import { createFormatters, createTranslator } from "../../../shared/i18n/format.mts";
import {
  DEFAULT_LOCALE,
  LOCALE_LIST,
  LOCALE_META,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  matchLocale,
  normalizeLocale,
  type LocaleCode,
  type LocaleMeta,
  type NonEnglishLocaleCode,
} from "../../../shared/i18n/locales.mts";
import type {
  Formatters,
  LocaleLoader,
  MessageKey,
  MessageParams,
  PartialMessageCatalog,
  TranslateFn,
} from "../../../shared/i18n/types.mts";

export {
  DEFAULT_LOCALE,
  LOCALE_LIST,
  LOCALE_META,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  normalizeLocale,
};
export type {
  Formatters,
  LocaleCode,
  LocaleLoader,
  LocaleMeta,
  MessageKey,
  MessageParams,
  NonEnglishLocaleCode,
  PartialMessageCatalog,
  TranslateFn,
};

/**
 * Lazy dynamic `import()` loaders for all 7 non-English locales.
 * Each entry becomes its own Vite async chunk so English users download zero non-English strings.
 */
export const LOCALE_LOADERS: Readonly<Record<NonEnglishLocaleCode, LocaleLoader>> = {
  es: () => import("../../../shared/i18n/locales/es.mts"),
  "pt-BR": () => import("../../../shared/i18n/locales/pt-BR.mts"),
  fr: () => import("../../../shared/i18n/locales/fr.mts"),
  de: () => import("../../../shared/i18n/locales/de.mts"),
  ja: () => import("../../../shared/i18n/locales/ja.mts"),
  "zh-CN": () => import("../../../shared/i18n/locales/zh-CN.mts"),
  ko: () => import("../../../shared/i18n/locales/ko.mts"),
};

/** Module-level catalog cache for the default production loaders. */
const defaultCatalogCache = new Map<LocaleCode, PartialMessageCatalog>([["en", en]]);
const defaultInFlight = new Map<NonEnglishLocaleCode, Promise<PartialMessageCatalog>>();

function unwrapCatalog(
  loaded: PartialMessageCatalog | { readonly default: PartialMessageCatalog },
): PartialMessageCatalog {
  if (loaded && typeof loaded === "object" && "default" in loaded && loaded.default && typeof loaded.default === "object") {
    return loaded.default;
  }
  return loaded as PartialMessageCatalog;
}

/** Detect the user's preferred supported locale from `navigator.languages` / `navigator.language`. */
export function detectBrowserLocale(): LocaleCode {
  if (typeof navigator === "undefined") return DEFAULT_LOCALE;
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
    return normalizeLocale(navigator.languages, DEFAULT_LOCALE);
  }
  return normalizeLocale(navigator.language, DEFAULT_LOCALE);
}

/** Read the persisted locale from `localStorage` (`threebot.locale`), or `null` if unset/invalid. */
export function readStoredLocale(): LocaleCode | null {
  if (typeof localStorage === "undefined") return null;
  try {
    return matchLocale(localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Persist a chosen locale to `localStorage`, or clear it when `null` is passed. */
export function writeStoredLocale(locale: LocaleCode | null): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (locale === null) localStorage.removeItem(LOCALE_STORAGE_KEY);
    else localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Private browsing or quota errors must never break rendering.
  }
}

/** Load a locale catalog on demand. English resolves synchronously from memory. */
export async function loadLocaleCatalog(
  locale: LocaleCode,
  loaders: Readonly<Partial<Record<NonEnglishLocaleCode, LocaleLoader>>> = LOCALE_LOADERS,
): Promise<PartialMessageCatalog> {
  if (locale === "en") return en;
  const usingDefault = loaders === LOCALE_LOADERS;
  if (usingDefault) {
    const hit = defaultCatalogCache.get(locale);
    if (hit) return hit;
    const pending = defaultInFlight.get(locale);
    if (pending) return pending;
  }
  const loader = loaders[locale];
  if (!loader) return en;

  const task = Promise.resolve()
    .then(() => loader())
    .then((mod) => {
      const catalog = unwrapCatalog(mod);
      if (usingDefault) defaultCatalogCache.set(locale, catalog);
      return catalog;
    });

  if (usingDefault) {
    defaultInFlight.set(locale, task);
    // Not `finally`: its own promise would reject too, with nobody listening.
    const settled = () => { if (defaultInFlight.get(locale) === task) defaultInFlight.delete(locale); };
    void task.then(settled, settled);
  }
  return task;
}

type I18nContextValue = {
  readonly locale: LocaleCode;
  readonly isLoading: boolean;
  readonly t: TranslateFn;
  readonly format: Formatters;
  readonly setLocale: (next: LocaleCode | string) => void;
  readonly resetLocale: () => void;
};

const fallbackContext: I18nContextValue = {
  locale: DEFAULT_LOCALE,
  isLoading: false,
  t: createTranslator(DEFAULT_LOCALE, en),
  format: createFormatters(DEFAULT_LOCALE),
  setLocale: () => {},
  resetLocale: () => {},
};

const I18nContext = createContext<I18nContextValue>(fallbackContext);

export type I18nProviderProps = {
  readonly children: ReactNode;
  /** Explicit starting locale (takes precedence over `localStorage` and browser detection). */
  readonly initialLocale?: LocaleCode | string;
  /** Custom lazy loader map (primarily for testing custom/deferred locale chunks). */
  readonly loaders?: Readonly<Partial<Record<NonEnglishLocaleCode, LocaleLoader>>>;
  /** Whether to read/write `localStorage` (`threebot.locale`). Defaults to `true`. */
  readonly persist?: boolean;
  /** Whether to keep `<html lang="..." dir="...">` synced with the active locale. Defaults to `true`. */
  readonly syncDocument?: boolean;
};

export function I18nProvider({
  children,
  initialLocale,
  loaders = LOCALE_LOADERS,
  persist = true,
  syncDocument = true,
}: I18nProviderProps) {
  const customCache = useRef<Map<LocaleCode, PartialMessageCatalog> | null>(null);
  if (loaders !== LOCALE_LOADERS && customCache.current === null) {
    customCache.current = new Map<LocaleCode, PartialMessageCatalog>([["en", en]]);
  }
  const cache = loaders === LOCALE_LOADERS ? defaultCatalogCache : customCache.current!;

  const [locale, setLocaleState] = useState<LocaleCode>(() => {
    if (initialLocale !== undefined) return normalizeLocale(initialLocale, DEFAULT_LOCALE);
    if (persist) {
      const stored = readStoredLocale();
      if (stored) return stored;
    }
    return detectBrowserLocale();
  });

  const [loaded, setLoaded] = useState<{ readonly locale: LocaleCode; readonly catalog: PartialMessageCatalog }>(() => ({
    locale: cache.has(locale) ? locale : DEFAULT_LOCALE,
    catalog: cache.get(locale) ?? en,
  }));
  const requestSeq = useRef(0);

  const cachedForLocale = locale === "en" ? en : cache.get(locale);
  const activeCatalog = cachedForLocale ?? (loaded.locale === locale ? loaded.catalog : en);
  const isLoading = locale !== "en" && cachedForLocale === undefined && loaded.locale !== locale;

  // Sync `<html lang="..." dir="...">` whenever the active locale changes.
  useEffect(() => {
    if (!syncDocument || typeof document === "undefined") return;
    const meta = LOCALE_META[locale];
    document.documentElement.lang = meta.bcp47;
    document.documentElement.dir = meta.dir;
  }, [locale, syncDocument]);

  // Lazy-load the active non-English catalog with instant `en` fallback while the chunk resolves.
  useEffect(() => {
    const seq = ++requestSeq.current;
    if (locale === "en" || cache.has(locale)) return;
    let cancelled = false;
    void loadLocaleCatalog(locale, loaders).then(
      (nextCatalog) => {
        if (cancelled || requestSeq.current !== seq) return;
        cache.set(locale, nextCatalog);
        setLoaded({ locale, catalog: nextCatalog });
      },
      () => {
        if (cancelled || requestSeq.current !== seq) return;
        // Graceful degradation: stay readable in English without poisoning the cache for retries.
        setLoaded({ locale, catalog: en });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [locale, loaders, cache]);

  // Keep multiple open tabs synced when the user switches language in another tab.
  useEffect(() => {
    if (!persist || typeof window === "undefined") return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== LOCALE_STORAGE_KEY) return;
      const next = event.newValue ? normalizeLocale(event.newValue, DEFAULT_LOCALE) : detectBrowserLocale();
      setLocaleState(next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [persist]);

  const setLocale = useCallback(
    (next: LocaleCode | string) => {
      const normalized = normalizeLocale(next, DEFAULT_LOCALE);
      if (persist) writeStoredLocale(normalized);
      setLocaleState(normalized);
    },
    [persist],
  );

  const resetLocale = useCallback(() => {
    if (persist) writeStoredLocale(null);
    setLocaleState(detectBrowserLocale());
  }, [persist]);

  const t = useMemo(() => createTranslator(locale, activeCatalog), [locale, activeCatalog]);
  const format = useMemo(() => createFormatters(locale), [locale]);

  const value = useMemo<I18nContextValue>(
    () => ({ locale, isLoading, t, format, setLocale, resetLocale }),
    [locale, isLoading, t, format, setLocale, resetLocale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/** Returns the locale-bound translation function `t(key, params)`. */
export function useT(): TranslateFn {
  return useContext(I18nContext).t;
}

export type UseLocaleResult = {
  readonly locale: LocaleCode;
  readonly meta: LocaleMeta;
  readonly locales: readonly LocaleMeta[];
  readonly isLoading: boolean;
  readonly setLocale: (next: LocaleCode | string) => void;
  readonly resetLocale: () => void;
};

/** Returns the active locale, metadata, loading state, and `setLocale` / `resetLocale` controls. */
export function useLocale(): UseLocaleResult {
  const { locale, isLoading, setLocale, resetLocale } = useContext(I18nContext);
  return useMemo(
    () => ({
      locale,
      meta: LOCALE_META[locale],
      locales: LOCALE_LIST,
      isLoading,
      setLocale,
      resetLocale,
    }),
    [locale, isLoading, setLocale, resetLocale],
  );
}

/** Returns locale-bound `Intl` formatters (`formatDate`, `formatTime`, `formatRelativeTime`, `formatNumber`, `formatCurrency`). */
export function useFormat(): Formatters {
  return useContext(I18nContext).format;
}

/** Declarative inline translation component: `<T k="nav.needsYou" />` or `<T k="chat.composer.placeholder" params={{ bot: "Aria" }} />`. */
export function T({ k, params }: { readonly k: MessageKey; readonly params?: MessageParams }) {
  const t = useT();
  return <>{t(k, params)}</>;
}
