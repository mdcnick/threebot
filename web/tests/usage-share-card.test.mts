import assert from "node:assert/strict";
import { test } from "node:test";
import { buildUsageDashboard } from "../../server/usage-dashboard.mts";
import {
  apportionPercents,
  buildUsageShareCardData,
  canCopyShareCard,
  copyUsageShareCardPng,
  drawUsageShareCard,
  formatCachePercent,
  formatSharePercent,
  formatShareTokens,
  renderUsageShareCardPng,
  SHARE_CARD_HEIGHT,
  SHARE_CARD_WIDTH,
  ShareCardError,
  usageShareCardFilename,
} from "../src/lib/usageShareCard.ts";

const NOW = Date.parse("2026-12-11T12:00:00Z");

// Private names that must never reach the card: bot names and slugs, project-ish bot names, model ids.
const PRIVATE = ["Scout", "scout", "Chief", "chief", "Secret Project Bot", "secret-project", "claude-opus-5-5", "claude-sonnet-4-5", "gpt-6.1-sol", "codex-mini", "gemini-3-pro", "my-laptop.local", "jaime"];

function dashboard() {
  const data = buildUsageDashboard({
    rows: [
      { day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, cached: 300_000, cacheWrite: 0, output: 20_000, turns: 3 },
      { day: "2026-12-09", bot: "chief", source: "routine", model: "claude-sonnet-4-5", input: 160_000, cached: 40_000, cacheWrite: 0, output: 20_000, turns: 5 },
      { day: "2026-12-10", bot: "secret-project", source: "you", model: "gpt-6.1-sol", input: 240_000, cached: 0, cacheWrite: 0, output: 60_000, turns: 4 },
      { day: "2026-12-11", bot: "chief", source: "routine", model: "codex-mini", input: 80_000, cached: 0, cacheWrite: 0, output: 20_000, turns: 2 },
      { day: "2026-12-11", bot: "scout", source: "you", model: "gemini-3-pro", input: 50_000, cached: 0, cacheWrite: 0, output: 10_000, turns: 1 },
    ],
    bots: [
      { slug: "scout", name: "Scout", color: "teal" },
      { slug: "chief", name: "Chief", color: "orange" },
      { slug: "secret-project", name: "Secret Project Bot", color: "violet" },
    ],
    accounts: [{ account: "jaime@my-laptop.local", input: 1, cached: 0, cacheWrite: 0, output: 1, costUsd: 123.45, unpricedRecords: 0 }],
    timeZone: "UTC",
    now: NOW,
  });
  // Spend the server might attach, which the card must ignore.
  const all = data.views.all!;
  all.costUsd = 987.65;
  for (const group of Object.values(all.groups)) for (const slice of group!.slices) slice.costUsd = 42.42;
  return data;
}

test("the share payload holds only lab aggregates: no bot, model, account names or spend", () => {
  const data = dashboard();
  const card = buildUsageShareCardData(data, 7);
  assert.ok(card);
  const json = JSON.stringify(card);
  for (const secret of PRIVATE) assert.equal(json.includes(secret), false, `payload leaks ${secret}`);
  assert.equal(/cost|usd|\$|987|42\.42|123\.45/i.test(json), false, "payload carries no spend");
  assert.deepEqual(Object.keys(card).sort(), ["cacheHitPercent", "days", "labs", "rangeDays", "totalTokens", "turns"]);
  for (const lab of card.labs) assert.deepEqual(Object.keys(lab).sort(), ["color", "dailyTokens", "id", "name", "percent", "tokens"]);
  assert.deepEqual(card.labs.map((lab) => lab.id), ["anthropic", "openai", "google"]);
  assert.deepEqual(card.labs.map((lab) => lab.name), ["Anthropic", "OpenAI", "Google"]);
  assert.deepEqual(card.labs.map((lab) => lab.color), ["#d97757", "#10a37f", "#4285f4"]);
});

test("the card ignores the lab tab on screen and the bot/model grouping", () => {
  const data = dashboard();
  const narrowed = { ...data, activeLab: "openai" as const, view: data.views.openai! };
  const card = buildUsageShareCardData(narrowed, 7)!;
  assert.deepEqual(card.labs.map((lab) => lab.id), ["anthropic", "openai", "google"]);
});

test("totals, turns, lab percentages and cache hit rate are computed from the lab view", () => {
  const card = buildUsageShareCardData(dashboard(), 7)!;
  // 420k + 220k Anthropic, 300k + 100k OpenAI, 60k Google.
  assert.equal(card.totalTokens, 1_100_000);
  assert.equal(card.turns, 15);
  assert.deepEqual(card.labs.map((lab) => lab.tokens), [640_000, 400_000, 60_000]);
  assert.equal(card.labs.reduce((sum, lab) => sum + lab.percent * 10, 0), 1000, "percentages sum to exactly 100");
  assert.deepEqual(card.labs.map((lab) => lab.percent), [58.2, 36.4, 5.4]);
  // 340k cache reads of 970k input tokens.
  assert.equal(card.cacheHitPercent, 35.1);
  assert.equal(card.days.length, 7);
  for (const lab of card.labs) {
    assert.equal(lab.dailyTokens.length, 7);
    assert.equal(lab.dailyTokens.reduce((a, b) => a + b, 0), lab.tokens);
  }
  assert.equal(card.rangeDays, 7);
});

test("no usage, no input, unknown labs and junk are handled", () => {
  assert.equal(buildUsageShareCardData(null, 7), null);
  const empty = buildUsageDashboard({ rows: [], timeZone: "UTC", now: NOW });
  assert.equal(buildUsageShareCardData(empty, 30), null);

  const data = dashboard();
  const view = data.views.all!;
  view.inputTokens = 0;
  view.groups.lab.slices.push({ ...view.groups.lab.slices[0]!, id: "Leaky Bot Name", label: "Leaky Bot Name", tokens: 10, dailyTokens: [10] });
  const card = buildUsageShareCardData(data, 30)!;
  assert.equal(card.cacheHitPercent, null);
  assert.equal(JSON.stringify(card).includes("Leaky"), false);
  assert.equal(card.labs.at(-1)!.id, "other", "unknown lab ids fold into Other, listed last");
  assert.equal(card.labs.at(-1)!.name, "Other");
});

test("percent apportioning always sums to 100 and formatters read cleanly", () => {
  for (const weights of [[1, 1, 1], [2, 1], [999_999, 1], [5, 5, 5, 5, 5, 5, 5], [0, 3]]) {
    assert.equal(Math.round(apportionPercents(weights).reduce((a, b) => a + b, 0) * 10), 1000, String(weights));
  }
  assert.deepEqual(apportionPercents([0, 0]), [0, 0]);
  assert.equal(formatShareTokens(1_290_000_000), "1.29B");
  assert.equal(formatShareTokens(12_345_678), "12.3M");
  assert.equal(formatShareTokens(456_400), "456k");
  assert.equal(formatShareTokens(999_999), "1M");
  assert.equal(formatShareTokens(980), "980");
  assert.equal(formatSharePercent(60), "60%");
  assert.equal(formatSharePercent(39.5), "39.5%");
  assert.equal(formatSharePercent(0), "<0.1%");
  assert.equal(formatCachePercent(87.4), "87%");
  assert.equal(formatCachePercent(4.5), "4.5%");
  assert.equal(usageShareCardFilename(7), "threebot-usage-7d.png");
  assert.equal(usageShareCardFilename(30), "threebot-usage-30d.png");
});

/** A 2D context that records every call and the text drawn. */
function recorder() {
  const calls: string[] = [];
  const texts: string[] = [];
  const gradient = { addColorStop: () => {} };
  const state: Record<string, unknown> = {};
  const ctx = new Proxy(state, {
    get(target, key) {
      if (key in target) return target[key as string];
      if (key === "fillText") return (value: string, x: number, y: number) => {
        assert.ok(Number.isFinite(x) && Number.isFinite(y), `finite text position for ${value}`);
        texts.push(value);
      };
      if (key === "measureText") return (value: string) => ({ width: value.length * 10 });
      if (key === "createLinearGradient" || key === "createRadialGradient") return () => gradient;
      return (...args: unknown[]) => {
        for (const arg of args) if (typeof arg === "number") assert.ok(Number.isFinite(arg), `finite ${String(key)} argument`);
        calls.push(String(key));
      };
    },
    set(target, key, value) { target[key as string] = value; return true; },
  });
  return { ctx: ctx as any, calls, texts };
}

test("the canvas renderer draws the card without throwing and writes no private text", () => {
  const card = buildUsageShareCardData(dashboard(), 7)!;
  const { ctx, texts, calls } = recorder();
  drawUsageShareCard(ctx, card, { period: "7 days · Dec 5 – Dec 11", formatNumber: (n) => n.toLocaleString("en-US") });
  const drawn = texts.join("\n");
  for (const secret of PRIVATE) assert.equal(drawn.includes(secret), false, `card draws ${secret}`);
  assert.equal(drawn.includes("$"), false);
  for (const expected of ["Threebot", "1.1M", "tokens", "15", "35%", "Anthropic", "58.2%", "OpenAI", "36.4%", "Google", "5.4%", "7 days · Dec 5 – Dec 11", "Self-hosted on Threebot · ", "threebot.dev/stats", "Dec 5", "Dec 11"]) {
    assert.ok(texts.includes(expected) || drawn.includes(expected), `card shows ${expected}`);
  }
  assert.ok(calls.filter((name) => name === "fillRect").length > 7, "draws bars");
  assert.equal(calls.filter((name) => name === "save").length, calls.filter((name) => name === "restore").length, "balanced save/restore");

  // A window with no cache data, a single day and a 30-day window all draw cleanly too.
  drawUsageShareCard(recorder().ctx, { ...card, cacheHitPercent: null, days: card.days.slice(0, 1), labs: card.labs.map((lab) => ({ ...lab, dailyTokens: lab.dailyTokens.slice(0, 1) })) });
  drawUsageShareCard(recorder().ctx, { ...card, rangeDays: 30, days: Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`), labs: card.labs.map((lab) => ({ ...lab, dailyTokens: Array.from({ length: 30 }, (_, i) => i * 1000) })) });
});

test("renderUsageShareCardPng sizes the canvas for high DPI and resolves a PNG", async () => {
  const card = buildUsageShareCardData(dashboard(), 7)!;
  const { ctx, calls } = recorder();
  const canvas = { width: 0, height: 0, getContext: () => ctx, toBlob: (cb: (blob: Blob | null) => void, type?: string) => cb(new Blob(["png"], { type })) };
  const blob = await renderUsageShareCardPng(card, {}, { createCanvas: () => canvas });
  assert.equal(blob.type, "image/png");
  assert.equal(canvas.width, SHARE_CARD_WIDTH * 2);
  assert.equal(canvas.height, SHARE_CARD_HEIGHT * 2);
  assert.equal(calls[1], "scale");

  await assert.rejects(
    renderUsageShareCardPng(card, {}, { createCanvas: () => ({ ...canvas, getContext: () => null }) }),
    (error: unknown) => error instanceof ShareCardError && error.reason === "unsupported",
  );
  await assert.rejects(
    renderUsageShareCardPng(card, {}, { createCanvas: () => ({ ...canvas, getContext: () => recorder().ctx, toBlob: (cb: (blob: Blob | null) => void) => cb(null) }) }),
    (error: unknown) => error instanceof ShareCardError && error.reason === "failed",
  );
});

test("copying writes a PNG ClipboardItem, and reports unsupported browsers", async () => {
  const written: Array<Record<string, unknown>> = [];
  class FakeItem { items: Record<string, unknown>; constructor(items: Record<string, unknown>) { this.items = items; } }
  const png = new Blob(["png"], { type: "image/png" });
  const env = { clipboard: { write: async (items: FakeItem[]) => { written.push(items[0]!.items); } }, ClipboardItemCtor: FakeItem as any };
  assert.equal(canCopyShareCard(env as any), true);
  await copyUsageShareCardPng(png, env as any);
  assert.equal(written[0]!["image/png"], png);

  assert.equal(canCopyShareCard({ clipboard: undefined, ClipboardItemCtor: undefined }), false);
  await assert.rejects(copyUsageShareCardPng(png, { clipboard: undefined, ClipboardItemCtor: undefined }), (error: unknown) => error instanceof ShareCardError && error.reason === "unsupported");
  await assert.rejects(
    copyUsageShareCardPng(png, { clipboard: { write: async () => { throw new DOMException("no", "NotAllowedError"); } }, ClipboardItemCtor: FakeItem as any }),
    (error: unknown) => error instanceof ShareCardError && error.reason === "failed",
  );
});
