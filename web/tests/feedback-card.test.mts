import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};

const window = domWindow(new Window({
  url: "http://127.0.0.1:3780/",
  width: 1280,
  height: 800,
  settings: { device: { prefersReducedMotion: "reduce" } },
}));
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "location", "history", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver", "ResizeObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (window as unknown as Record<string, unknown>)[key] });
}
globalThis.matchMedia = window.matchMedia.bind(window);
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const directory = await mkdtemp(join(tmpdir(), "bot-feedback-card-"));
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  ssr: { noExternal: true },
  plugins: [{
    name: "feedback-card-test",
    resolveId: (id) => (id.endsWith("virtual:feedback-card") ? "\0feedback-card" : undefined),
    load: (id) => (id === "\0feedback-card"
      ? `export { createElement as h, act } from 'react';
         export { createRoot } from 'react-dom/client';
         export { ThreadFeedbackCards } from ${JSON.stringify(`${src}components/FeedbackCard.tsx`)};
         export { buildManualIssueLink, MAX_ISSUE_URL_LENGTH } from ${JSON.stringify(`${src}components/FeedbackThread.tsx`)};
         export { GithubFeedbackSettings, ReportBugLink, buildBugReportUrl } from ${JSON.stringify(`${src}components/FeedbackSettings.tsx`)};
         export { WhatsNewModal } from ${JSON.stringify(`${src}components/WhatsNewDialog.tsx`)};
         export { chatDraft } from ${JSON.stringify(`${src}lib/chatDrafts.ts`)};
         export { useApp } from ${JSON.stringify(`${src}store.ts`)};
         export { notifyFeedbackChange } from ${JSON.stringify(`${src}store/events.ts`)};`
      : undefined),
  }],
  build: {
    ssr: "virtual:feedback-card",
    write: false,
    rollupOptions: { output: { entryFileNames: "entry.mjs", codeSplitting: false } },
  },
});
for (const output of bundle.output) {
  const file = join(directory, output.fileName);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, output.type === "chunk" ? output.code : output.source);
}

const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
};

const baseSettings = {
  userName: "Sam",
  theme: "dark" as const,
  palette: "amoled" as const,
  accent: "bot" as const,
  timezone: "UTC",
  sections: [],
  autoReview: true,
  chatPermissions: true,
  rules: { alwaysAsk: [], allowWithoutAsking: [] },
  defaultModel: null,
  beta: { projects: false },
  githubFeedback: "ask" as const,
};

let serial = 0;
let mod: any;
let root: any;
let host: HTMLElement;
let fetchHandler: (url: string, init?: RequestInit) => Promise<Response>;

beforeEach(async () => {
  localStorage.clear();
  mod = await import(`${pathToFileURL(join(directory, "entry.mjs")).href}?test=${++serial}`);
  mod.useApp.setState({ settings: { ...baseSettings }, offline: false });
  fetchHandler = async () => Response.json({ mode: "ask", repo: "swk-tools/threebot", gh: { installed: true, authenticated: true, login: "octocat" }, proposals: [] });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => fetchHandler(String(input), init)) as typeof fetch;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = mod.createRoot(host);
});

afterEach(async () => {
  await mod.act(async () => { root.unmount(); });
  host.remove();
});

after(async () => {
  for (const ch of channels) { ch.port1.close(); ch.port2.close(); }
  await rm(directory, { recursive: true, force: true });
});

function sampleProposal(overrides: Record<string, unknown> = {}) {
  return {
    id: "prop-1",
    threadId: "thread-1",
    botSlug: "helper",
    botName: "Helper",
    kind: "bug",
    title: "Sidebar flickers when resizing",
    body: "Drag the sidebar divider quickly to reproduce.",
    repo: "swk-tools/threebot",
    status: "pending",
    issueUrl: null,
    issueNumber: null,
    error: null,
    createdAt: "2026-12-10T10:00:00Z",
    updatedAt: "2026-12-10T10:00:00Z",
    prefilledUrl: "https://github.com/swk-tools/threebot/issues/new?title=Sidebar+flickers+when+resizing",
    ...overrides,
  };
}

test("pending card sends edited issue with background opt-in and renders receipt", async () => {
  let sendPayload: Record<string, unknown> | null = null;
  let serverMode: "ask" | "background" = "ask";
  let proposal = sampleProposal();
  fetchHandler = async (url, init) => {
    if (url.startsWith("/api/feedback?") && (!init?.method || init.method === "GET")) {
      return Response.json({
        mode: serverMode,
        repo: "swk-tools/threebot",
        gh: { installed: true, authenticated: true, login: "octocat" },
        proposals: [proposal],
      });
    }
    if (url === "/api/feedback/prop-1/send" && init?.method === "POST") {
      sendPayload = JSON.parse(String(init.body ?? "{}"));
      if (sendPayload?.enableBackground) serverMode = "background";
      proposal = sampleProposal({
        title: String(sendPayload?.title ?? ""),
        body: String(sendPayload?.body ?? ""),
        status: "sent",
        issueNumber: 42,
        issueUrl: "https://github.com/swk-tools/threebot/issues/42",
      });
      return Response.json({
        proposal,
        mode: serverMode,
        gh: { installed: true, authenticated: true, login: "octocat" },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await mod.act(async () => {
    root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1" }));
    await flush();
  });

  assert.match(host.textContent ?? "", /Suggest a Threebot bug report/);
  assert.match(host.textContent ?? "", /via @octocat/);
  // Browser fallback link is also available alongside direct gh sending.
  const fallbackLink = host.querySelector('a[href^="https://github.com/swk-tools/threebot/issues/new"]') as HTMLAnchorElement;
  assert.ok(fallbackLink);
  assert.equal(new URL(fallbackLink.href).searchParams.get("labels"), "bug");

  const checkbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
  assert.ok(checkbox);
  await mod.act(async () => {
    checkbox.click();
    await flush();
  });

  const sendBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Send to GitHub"));
  assert.ok(sendBtn);
  await mod.act(async () => {
    sendBtn.click();
    await flush();
  });

  assert.equal((sendPayload as Record<string, unknown> | null)?.enableBackground, true);
  assert.equal(mod.useApp.getState().settings?.githubFeedback, "background");
  assert.match(host.textContent ?? "", /Filed #42/);
});

test("Don't ask again permanently turns off feedback cards until re-enabled", async () => {
  let dismissPayload: Record<string, unknown> | null = null;
  let fetchCount = 0;
  fetchHandler = async (url, init) => {
    fetchCount++;
    if (url.startsWith("/api/feedback?") && (!init?.method || init.method === "GET")) {
      return Response.json({
        mode: "ask",
        repo: "swk-tools/threebot",
        gh: { installed: true, authenticated: true, login: "octocat" },
        proposals: [sampleProposal()],
      });
    }
    if (url === "/api/feedback/prop-1/dismiss" && init?.method === "POST") {
      dismissPayload = JSON.parse(String(init.body ?? "{}"));
      return Response.json({ proposal: sampleProposal({ status: "dismissed" }), mode: "off" });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await mod.act(async () => {
    root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1" }));
    await flush();
  });

  const offBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Don't ask again"));
  assert.ok(offBtn);
  await mod.act(async () => {
    offBtn.click();
    await flush();
  });

  assert.equal((dismissPayload as Record<string, unknown> | null)?.disableForever, true);
  assert.equal(mod.useApp.getState().settings?.githubFeedback, "off");
  assert.equal(host.querySelector('[data-testid="thread-feedback-cards"]'), null);

  // Even if an SSE feedback event arrives while off, no extra fetch happens.
  const countAfterOff = fetchCount;
  await mod.act(async () => {
    mod.notifyFeedbackChange({ action: "proposed", threadId: "thread-1" });
    await flush();
  });
  assert.equal(fetchCount, countAfterOff);
});

test("falls back to prefilled GitHub link with labels and URL clamping when gh is not authenticated", async () => {
  fetchHandler = async () => Response.json({
    mode: "ask",
    repo: "swk-tools/threebot",
    gh: { installed: false, authenticated: false, login: null },
    proposals: [sampleProposal({ kind: "feature", title: "Keyboard shortcut for search" })],
  });

  await mod.act(async () => {
    root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1" }));
    await flush();
  });

  assert.match(host.textContent ?? "", /no GitHub CLI/i);
  const link = host.querySelector('a[href^="https://github.com/swk-tools/threebot/issues/new"]') as HTMLAnchorElement;
  assert.ok(link);
  assert.match(link.textContent ?? "", /Open on GitHub/);
  const parsed = new URL(link.href);
  assert.equal(parsed.searchParams.get("labels"), "feature");
  assert.equal(parsed.searchParams.get("title"), "Keyboard shortcut for search");

  // Long body is safely clamped to MAX_ISSUE_URL_LENGTH and marked truncated for clipboard fallback.
  const longLink = mod.buildManualIssueLink("swk-tools/threebot", "bug", "Huge stack trace", "Error line & details\n".repeat(450));
  assert.equal(longLink.truncated, true);
  assert.ok(longLink.url.length <= mod.MAX_ISSUE_URL_LENGTH);
  assert.equal(new URL(longLink.url).searchParams.get("labels"), "bug");
});

test("defaults to ask when settings omit githubFeedback and keeps explicit off hidden", async () => {
  const { githubFeedback: _, ...settingsWithoutFeedback } = baseSettings;
  mod.useApp.setState({ settings: settingsWithoutFeedback, offline: false });
  fetchHandler = async () => Response.json({
    mode: "ask",
    repo: "swk-tools/threebot",
    gh: { installed: false, authenticated: false, login: null },
    proposals: [sampleProposal()],
  });
  await mod.act(async () => {
    root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1" }));
    await flush();
  });
  assert.match(host.textContent ?? "", /Suggest a Threebot bug report/);

  // Explicit "off" stays off.
  mod.useApp.setState({ settings: { ...baseSettings, githubFeedback: "off" }, offline: false });
  await mod.act(async () => {
    root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1" }));
    await flush();
  });
  assert.equal(host.querySelector('[data-testid="thread-feedback-cards"]'), null);
});

test("buildBugReportUrl and ReportBugLink pre-fill template=bug.yml with sanitized versions only", async () => {
  const url = mod.buildBugReportUrl({ threebotVersion: "0.1.44", t3Version: "0.1.9", platform: "win32" });
  const parsed = new URL(url);
  assert.equal(parsed.pathname, "/swk-tools/threebot/issues/new");
  assert.equal(parsed.searchParams.get("template"), "bug.yml");
  assert.equal(parsed.searchParams.get("versions"), "Threebot v0.1.44 · T3 Code 0.1.9 · Windows");

  // Non-version strings are dropped so free text / secrets never enter the URL.
  const bad = new URL(mod.buildBugReportUrl({ threebotVersion: "ghp_secret123", t3Version: "/Users/alice", platform: "linux" }));
  assert.equal(bad.searchParams.get("versions"), "Linux");

  await mod.act(async () => {
    root.render(mod.h(mod.ReportBugLink, { threebotVersion: "0.1.44", t3Version: "0.1.9", platform: "darwin" }));
    await flush();
  });
  const anchor = host.querySelector("a[data-report-bug]") as HTMLAnchorElement;
  assert.ok(anchor);
  assert.equal(new URL(anchor.href).searchParams.get("versions"), "Threebot v0.1.44 · T3 Code 0.1.9 · macOS");
});

test("GithubFeedbackSettings renders 3-state select and gh status", async () => {
  let chosen: string | null = null;
  fetchHandler = async () => Response.json({
    mode: "off",
    repo: "swk-tools/threebot",
    gh: { installed: true, authenticated: true, login: "santi" },
    proposals: [],
  });

  await mod.act(async () => {
    root.render(mod.h(mod.GithubFeedbackSettings, { mode: "off", onChange: (v: string) => { chosen = v; } }));
    await flush();
  });

  assert.match(host.textContent ?? "", /Signed in as @santi via gh/);
  const select = host.querySelector("select") as HTMLSelectElement;
  assert.ok(select);
  assert.equal(select.value, "off");
  await mod.act(async () => {
    select.value = "ask";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
  });
  assert.equal(chosen, "ask");
});

function sampleShipped(overrides: Record<string, unknown> = {}) {
  return {
    id: "ship-1",
    threadId: "thread-1",
    botSlug: "helper",
    botName: "Helper",
    kind: "bug",
    title: "Quick Tunnel link goes stale",
    repo: "swk-tools/threebot",
    issueNumber: 359,
    issueUrl: "https://github.com/swk-tools/threebot/issues/359",
    shippedInVersion: "0.1.56",
    shippedNotifiedAt: "2026-12-14T10:00:00Z",
    ...overrides,
  };
}

const click = async (el: Element | null | undefined) => {
  assert.ok(el, "element to click");
  await mod.act(async () => { (el as HTMLElement).click(); await flush(); });
};
const buttonNamed = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
const type = async (input: HTMLInputElement, value: string) => {
  await mod.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
  });
};

test("after opening on GitHub, a browser-filed issue can be linked by number (and bad input is refused locally)", async () => {
  let proposal = sampleProposal();
  const links: unknown[] = [];
  fetchHandler = async (url, init) => {
    if (url.startsWith("/api/feedback?")) {
      return Response.json({ mode: "ask", repo: "swk-tools/threebot", gh: { installed: false, authenticated: false, login: null }, environment: { version: "0.1.55", channel: "stable", platform: "linux", arch: "x64" }, proposals: [proposal], shipped: [] });
    }
    if (url === "/api/feedback/prop-1/link" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      links.push(body);
      proposal = sampleProposal({ status: "sent", issueNumber: 359, issueUrl: "https://github.com/swk-tools/threebot/issues/359" });
      return Response.json({ proposal, mode: "ask" });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await mod.act(async () => { root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1" })); await flush(); });

  // The prefilled body carries the safe environment footer.
  const open = host.querySelector('a[href^="https://github.com/swk-tools/threebot/issues/new"]') as HTMLAnchorElement;
  assert.match(new URL(open.href).searchParams.get("body") ?? "", /_Filed from Threebot v0\.1\.55 · Stable · Linux x64 · browser tab · desktop \(Bug report\)_/);
  assert.equal(host.querySelector("[data-feedback-link]"), null, "no link box before the issue is opened");
  open.addEventListener("click", (e) => e.preventDefault());
  await click(open);
  const input = host.querySelector("[data-feedback-link] input") as HTMLInputElement;
  assert.ok(input, "link box after Open on GitHub");

  await type(input, "https://github.com/other/repo/issues/359");
  await click(buttonNamed("Link"));
  assert.equal(links.length, 0, "a cross-repo link never reaches the server");
  assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /issue number like 359/);

  await type(input, "#359");
  await click(buttonNamed("Link"));
  assert.deepEqual(links, [{ issue: "#359" }]);
  assert.match(host.textContent ?? "", /Filed #359/);
});

test("likely duplicates show on the card and can be followed instead of filing", async () => {
  let proposal = sampleProposal({ duplicates: [{ number: 364, title: "Stale Quick Tunnel link after a failed start", url: "https://evil.example/x" }] });
  let linked: unknown = null;
  fetchHandler = async (url, init) => {
    if (url.startsWith("/api/feedback?")) return Response.json({ mode: "ask", repo: "swk-tools/threebot", gh: { installed: true, authenticated: true, login: "octocat" }, proposals: [proposal] });
    if (url === "/api/feedback/prop-1/link") {
      linked = JSON.parse(String(init?.body));
      proposal = sampleProposal({ status: "sent", issueNumber: 364, issueUrl: "https://github.com/swk-tools/threebot/issues/364" });
      return Response.json({ proposal, mode: "ask" });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await mod.act(async () => { root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1" })); await flush(); });
  const box = host.querySelector("[data-feedback-duplicates]");
  assert.ok(box);
  assert.match(box.textContent ?? "", /Possibly already reported.*#364 · Stale Quick Tunnel link/);
  // The link is rebuilt from the number, never the server-supplied URL.
  assert.equal((box.querySelector("a") as HTMLAnchorElement).href, "https://github.com/swk-tools/threebot/issues/364");
  await click(buttonNamed("Follow #364"));
  assert.deepEqual(linked, { issue: "#364" });
  assert.match(host.textContent ?? "", /Filed #364/);
});

test("a shipped report shows inline with Looks fixed, Still seeing it and a draft-only Ask", async () => {
  const proposal = sampleProposal({ status: "sent", issueNumber: 359, issueUrl: "https://github.com/swk-tools/threebot/issues/359" });
  let shipped = [sampleShipped({ id: "prop-1" })];
  const acks: unknown[] = [];
  fetchHandler = async (url, init) => {
    if (url.startsWith("/api/feedback?")) return Response.json({ mode: "ask", repo: "swk-tools/threebot", gh: { installed: true, authenticated: true, login: "octocat" }, environment: { version: "0.1.56", channel: "stable", platform: "darwin", arch: "arm64" }, proposals: [proposal], shipped });
    if (url === "/api/feedback/prop-1/ack" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      acks.push(body);
      shipped = [];
      return Response.json({ id: "prop-1", shippedAck: body.ack });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const bot = { slug: "helper", mainThreadId: "thread-1", name: "Helper" };
  await mod.act(async () => { root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1", bot })); await flush(); });
  const card = host.querySelector('[data-card-state="shipped"]');
  assert.ok(card);
  assert.match(card.textContent ?? "", /Shipped in Threebot v0\.1\.56/);
  assert.match(card.textContent ?? "", /Quick Tunnel link goes stale · #359/);
  // The shipped card replaces the "Filed #359" receipt.
  assert.equal(host.querySelector('[data-card-state="sent"]'), null);
  const still = card.querySelector("[data-shipped-still]") as HTMLAnchorElement;
  assert.equal(still.href, "https://github.com/swk-tools/threebot/issues/359#new_comment_field");
  assert.equal(still.target, "_blank");
  assert.match(still.rel, /noopener/);

  // Ask Helper: only a composer draft, nothing is sent, and a half-written message is kept.
  mod.chatDraft(bot, "thread-1").setText("half-written note");
  await click(card.querySelector("[data-shipped-ask]"));
  assert.match(mod.chatDraft(bot, "thread-1").getSnapshot().text, /^half-written note\n\nMy report #359 \("Quick Tunnel link goes stale"\) shipped in Threebot v0\.1\.56\./);
  assert.deepEqual(acks, []);

  await click(card.querySelector("[data-shipped-fixed]"));
  assert.deepEqual(acks, [{ ack: "fixed" }]);
  assert.equal(host.querySelector('[data-card-state="shipped"]'), null);
});

test("Still seeing it answers still_broken and an archived chat offers no Ask button", async () => {
  const acks: unknown[] = [];
  fetchHandler = async (url, init) => {
    if (url.startsWith("/api/feedback?")) return Response.json({ mode: "ask", repo: "swk-tools/threebot", gh: { installed: false, authenticated: false, login: null }, proposals: [], shipped: [sampleShipped()] });
    if (url === "/api/feedback/ship-1/ack") { acks.push(JSON.parse(String(init?.body))); return Response.json({ id: "ship-1", shippedAck: "still_broken" }); }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await mod.act(async () => { root.render(mod.h(mod.ThreadFeedbackCards, { threadId: "thread-1", readOnly: true, bot: { slug: "helper", mainThreadId: "thread-1", name: "Helper" } })); await flush(); });
  assert.equal(host.querySelector("[data-shipped-ask]"), null);
  const still = host.querySelector("[data-shipped-still]") as HTMLAnchorElement;
  still.addEventListener("click", (e) => e.preventDefault());
  await click(still);
  assert.deepEqual(acks, [{ ack: "still_broken" }]);
});

test("What's New leads with 'From your reports' when the user's reports shipped", async () => {
  const acks: unknown[] = [];
  fetchHandler = async (url, init) => {
    if (url === "/api/feedback/shipped") return Response.json({ version: "0.1.56", environment: {}, shipped: [sampleShipped(), sampleShipped({ id: "ship-2", issueNumber: 346, title: "Android back closes the picker", issueUrl: "javascript:alert(1)" })], pendingUpdate: null });
    if (url.endsWith("/ack")) { acks.push([url, JSON.parse(String(init?.body))]); return Response.json({ ok: true }); }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await mod.act(async () => {
    root.render(mod.h(mod.WhatsNewModal, { release: { version: "0.1.56", notes: "## Highlights\n- Faster.", url: "https://github.com/swk-tools/threebot/releases/tag/v0.1.56", publishedAt: null }, onClose: () => {} }));
    await flush();
  });
  const section = document.querySelector("[data-from-your-reports]");
  assert.ok(section, "callout rendered");
  assert.match(section.textContent ?? "", /From your reports/);
  assert.match(section.textContent ?? "", /Quick Tunnel link goes stale · #359/);
  assert.match(section.textContent ?? "", /Android back closes the picker · #346/);
  // A non-GitHub URL never becomes a link.
  assert.equal([...section.querySelectorAll("a")].some((a) => a.getAttribute("href")?.startsWith("javascript:")), false);
  await click(section.querySelector("[data-shipped-fixed]"));
  assert.deepEqual(acks, [["/api/feedback/ship-1/ack", { ack: "fixed" }]]);
  assert.doesNotMatch(document.querySelector("[data-from-your-reports]")?.textContent ?? "", /#359/);
});

test("What's New shows no callout when nothing shipped or the request fails", async () => {
  fetchHandler = async () => { throw new Error("offline"); };
  await mod.act(async () => {
    root.render(mod.h(mod.WhatsNewModal, { release: { version: "0.1.56", notes: "## Highlights\n- Faster.", url: "", publishedAt: null }, onClose: () => {} }));
    await flush();
  });
  assert.equal(document.querySelector("[data-from-your-reports]"), null);
  assert.match(document.body.textContent ?? "", /What's new in v0\.1\.56/);
});
