// threebot.dev aggregate counter. See PRIVACY.md, "The threebot.dev website".
// Counts a page view, a copied install command, a click to the install steps, a download click or a GitHub click as one anonymous
// {event, page, source} triple. Nothing else leaves the browser: no cookies, no storage, no IDs, no URL,
// no query, no referrer, no credentials. It only runs on https://threebot.dev, so the copy of this page a
// Threebot gateway serves at /welcome/ (and any dev or preview copy) never sends anything. Do Not Track and
// Global Privacy Control turn it off.
(() => {
  "use strict";
  const ENDPOINT = "https://events.swk.tools/v1/count";
  const SITE_HOST = "threebot.dev";

  const EVENTS = ["view", "install_copy", "install_link", "download", "github"];

  /** The page group for a path: one of a fixed list, never the path itself. */
  function pageOf(pathname) {
    const path = String(pathname || "/").replace(/^\/welcome(?=\/|$)/, "") || "/";
    if (path === "/" || path === "/index.html") return "home";
    if (/^\/docs\/github-daily-digest\//.test(path)) return "digest";
    if (/^\/docs\/routines\//.test(path)) return "routines";
    if (/^\/docs\/phone-access\//.test(path)) return "phone";
    if (/^\/docs\/(mobile-ios|mobile-android)\//.test(path)) return "mobile";
    if (/^\/docs\/(self-hosting|cloudflare-access|sandbox|home-server-routines)\//.test(path)) return "hosting";
    if (/^\/docs\/existing-subscriptions\//.test(path)) return "docs";
    if (/^\/docs(\/|$)/.test(path)) return "docs";
    if (/^\/vs\//.test(path)) return "compare";
    if (/^\/catalog(\/|$)/.test(path)) return "catalog";
    if (/^\/roadmap(\/|$)/.test(path)) return "roadmap";
    return "other";
  }

  // Referring sites, matched on the hostname only (it never leaves this function). First match wins.
  const HOSTS = [
    ["gemini", /^gemini\.google\.com$/],
    ["google", /(^|\.)google\.[a-z]{2,3}(\.[a-z]{2})?$/],
    ["bing", /(^|\.)bing\.com$/],
    ["other_search", /(^|\.)(duckduckgo\.com|search\.brave\.com|yahoo\.com|ecosia\.org|yandex\.[a-z]{2,3}|baidu\.com|kagi\.com|startpage\.com|qwant\.com)$/],
    ["chatgpt", /^(chatgpt\.com|chat\.openai\.com)$/],
    ["perplexity", /(^|\.)perplexity\.ai$/],
    ["claude", /^claude\.ai$/],
    ["copilot", /^copilot\.microsoft\.com$/],
    ["other_ai", /(^|\.)(you\.com|phind\.com|poe\.com|chat\.mistral\.ai|grok\.com|meta\.ai|chat\.deepseek\.com)$/],
    ["github", /(^|\.)github\.com$/],
    ["x", /^(x\.com|twitter\.com|t\.co|mobile\.twitter\.com)$/],
    ["reddit", /(^|\.)(reddit\.com|redd\.it)$/],
    ["hn", /^news\.ycombinator\.com$/],
    ["youtube", /(^|\.)(youtube\.com|youtu\.be)$/],
    ["linkedin", /(^|\.)(linkedin\.com|lnkd\.in)$/],
  ];

  // utm_source values recognised on entry, mapped to the same sources. Anything else is ignored.
  const UTM = {
    "chatgpt.com": "chatgpt", chatgpt: "chatgpt", openai: "chatgpt",
    perplexity: "perplexity", "perplexity.ai": "perplexity",
    claude: "claude", "claude.ai": "claude",
    gemini: "gemini", copilot: "copilot",
    google: "google", bing: "bing",
    github: "github", x: "x", twitter: "x", reddit: "reddit",
    hn: "hn", hackernews: "hn", "news.ycombinator.com": "hn",
    youtube: "youtube", linkedin: "linkedin",
  };

  function hostOf(url) {
    try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
  }

  /** Where this visit came from, as one of a fixed list. The referrer and query are read here and dropped. */
  function sourceOf(referrer, search, ownHost) {
    const host = hostOf(referrer);
    if (host && host === ownHost) return "internal";
    try {
      const utm = new URLSearchParams(search || "").get("utm_source");
      const mapped = utm && Object.prototype.hasOwnProperty.call(UTM, utm.toLowerCase()) ? UTM[utm.toLowerCase()] : "";
      if (mapped) return mapped;
    } catch { /* fall through */ }
    if (!host) return "direct";
    for (const [source, re] of HOSTS) if (re.test(host)) return source;
    return "other";
  }

  /**
   * What a click on a link means: the install steps on the home page (from any other page), an app download,
   * the GitHub repository's home, or nothing.
   */
  function eventForLink(href, ownHost, page) {
    let url;
    try { url = new URL(href); } catch { return ""; }
    if (url.hostname === ownHost) {
      const home = url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/welcome/";
      return home && url.hash === "#install" && page !== "home" ? "install_link" : "";
    }
    if (url.hostname !== "github.com") return "";
    if (/^\/swk-tools\/threebot\/releases\/(download\/[^/]+\/[^/]+|latest\/?)$/i.test(url.pathname)) return "download";
    // Only the repository itself; links to a file, PR or issue in it are not counted.
    if (/^\/swk-tools\/threebot\/?$/i.test(url.pathname)) return "github";
    return "";
  }

  function optedOut(nav, win) {
    const dnt = nav.doNotTrack ?? win.doNotTrack ?? nav.msDoNotTrack;
    return dnt === "1" || dnt === "yes" || nav.globalPrivacyControl === true;
  }

  function enabled(win) {
    try {
      if (win.location.protocol !== "https:" || win.location.hostname !== SITE_HOST) return false;
      if (win.top !== win.self) return false;
      return !optedOut(win.navigator, win);
    } catch { return false; }
  }

  const api = { pageOf, sourceOf, eventForLink, optedOut, enabled, ENDPOINT, EVENTS };
  if (typeof module === "object" && module.exports) { module.exports = api; return; }

  const win = window;
  if (win.threebotCount || !enabled(win)) { win.threebotCount = win.threebotCount || (() => {}); return; }

  const page = pageOf(win.location.pathname);
  const source = sourceOf(document.referrer, win.location.search, SITE_HOST);
  const sent = new Set();

  /** Send one event, at most once per page load. Never throws, never waits, never blocks navigation. */
  function count(event) {
    if (!EVENTS.includes(event) || sent.has(event)) return;
    sent.add(event);
    try {
      win.fetch(ENDPOINT, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        keepalive: true,
        referrerPolicy: "no-referrer",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ event, page, source }),
      }).catch(() => {});
    } catch { /* never surface */ }
  }

  win.threebotCount = count;
  count("view");
  document.addEventListener("click", (e) => {
    try {
      const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
      const event = link ? eventForLink(link.href, SITE_HOST, page) : "";
      if (event) count(event);
    } catch { /* never surface */ }
  }, { capture: true, passive: true });
})();
