import assert from "node:assert/strict";
import { test } from "node:test";
import { T3_FEATURE_IDS, readFeatureMap } from "../../shared/t3-features.mts";
import { normalizeRoutineAdvanced } from "../../shared/routine-advanced.mts";
import { ExtensionError, currentT3Features, loadT3Features, noteFeature, resetT3Features, t3Extensions } from "../src/lib/t3Extensions.ts";
import { activeTiming, paragraphsOf, readAloud, requestReadAloud, wordAt, type ReadAloudTiming } from "../src/lib/readAloud.ts";
import { anchoredScrollTop, shouldPrefetch } from "../src/lib/historyPrefetch.ts";
import {
  AUTONOMY_LEVELS, FEATURED_ACCOUNTS, OTHER_ACCOUNTS, STARTER_TEMPLATES, accentTint, autonomyInstructions, firstStep, nextStep, previousStep, stepPosition, t3SetupAction, visibleSteps,
} from "../src/lib/firstRun.ts";

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;
let handler: Handler = () => new Response("{}", { status: 404 });
const requests: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => { requests.push(String(input)); return handler(String(input), init); }) as typeof fetch;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

test("the feature map: loaded once from the gateway, anything odd read as unknown", async () => {
  resetT3Features();
  requests.length = 0;
  handler = () => json({ features: { providerAuth: "unsupported", hostResources: "supported", workflows: 7 } });
  const [a, b] = await Promise.all([loadT3Features(), loadT3Features()]);
  assert.equal(requests.length, 1, "concurrent asks share one request");
  assert.equal(requests[0], "/api/t3/features?probe=1");
  assert.equal(a, b);
  assert.equal(a.providerAuth, "unsupported");
  assert.equal(a.hostResources, "supported");
  assert.equal(a.workflows, "unknown");
  assert.equal(Object.keys(readFeatureMap(null)).length, T3_FEATURE_IDS.length);
  // A broken gateway leaves the map as it was.
  handler = () => { throw new Error("offline"); };
  assert.equal((await loadT3Features()).hostResources, "supported");
});

test("a 501 hides the feature for every component, a { supported: false } read does too, and a failure doesn't", async () => {
  resetT3Features();
  handler = () => json({ error: "This T3 Code doesn't have Guest share links yet.", unsupported: true, feature: "guestShare" }, 501);
  await assert.rejects(t3Extensions.createGuestShare("thread-1", "read-only"), (error: unknown) => error instanceof ExtensionError && error.unsupported && error.status === 501);
  assert.equal(currentT3Features().guestShare, "unsupported");
  handler = () => json({ supported: false, feature: "hostResources", resources: null });
  assert.deepEqual(await t3Extensions.hostResources(), { supported: false, feature: "hostResources", resources: null });
  assert.equal(currentT3Features().hostResources, "unsupported");
  handler = () => json({ supported: true, limits: [] });
  await t3Extensions.usageLimits();
  assert.equal(currentT3Features().providerUsageLimits, "supported");
  handler = () => json({ error: "T3 Code couldn't do that right now." }, 500);
  await assert.rejects(t3Extensions.workflows());
  assert.equal(currentT3Features().workflows, "unknown", "a failure inside T3 isn't a missing feature");
  noteFeature("threadTags", "unsupported");
  assert.equal(currentT3Features().threadTags, "unsupported");
});

test("read aloud: T3's voice with word and paragraph highlighting", async () => {
  const text = "Hello there.\n\nSecond part here.";
  assert.deepEqual(paragraphsOf(text), [{ text: "Hello there.", offset: 0 }, { text: "Second part here.", offset: 14 }]);
  const words: ReadAloudTiming[] = [{ start: 0, end: 0.4, text: "Hello", offset: 0 }, { start: 0.5, end: 0.9, text: "there.", offset: 6 }, { start: 1.2, end: 1.6, text: "Second", offset: 14 }];
  assert.equal(activeTiming(words, 0.6), 1);
  assert.equal(activeTiming(words, 1.0), -1, "between words");
  assert.equal(activeTiming(words, 9), -1);
  const paragraphs: ReadAloudTiming[] = [{ start: 0, end: 1, text: "Hello there.", offset: 0 }, { start: 1, end: 2.5, text: "Second part here.", offset: 14 }];

  let sentBody = "";
  const fake = async (_input: RequestInfo | URL, init?: RequestInit) => { sentBody = String(init?.body); return json({ engine: "t3", mimeType: "audio/mpeg", audio: "SUQz", words, paragraphs }); };
  const listeners = new Map<string, Array<() => void>>();
  const audio = {
    currentTime: 0, duration: 2.5, src: "",
    addEventListener(name: string, fn: () => void) { listeners.set(name, [...(listeners.get(name) ?? []), fn]); },
    removeEventListener(name: string, fn: () => void) { listeners.set(name, (listeners.get(name) ?? []).filter((item) => item !== fn)); },
    removeAttribute() {}, load() {},
    play: async () => {}, pause() { (listeners.get("pause") ?? []).forEach((fn) => fn()); },
    dispatchEvent() { return true; },
  };
  const seenWords: Array<string | null> = [];
  const seenParagraphs: number[] = [];
  const playback = await readAloud(text, {
    voice: "nova",
    onWord: (word) => seenWords.push(word ? text.slice(word.offset, word.offset + word.length) : null),
    onParagraph: (index) => seenParagraphs.push(index),
  }, { fetch: fake as typeof fetch, createAudio: (src) => { audio.src = src; return audio as unknown as HTMLAudioElement; } });
  assert.equal(playback.engine, "t3");
  assert.equal(audio.src, "data:audio/mpeg;base64,SUQz");
  assert.deepEqual(JSON.parse(sentBody), { text, voice: "nova" });
  for (const t of [0.1, 0.6, 1.3]) { audio.currentTime = t; (listeners.get("timeupdate") ?? []).forEach((fn) => fn()); }
  (listeners.get("ended") ?? []).forEach((fn) => fn());
  await playback.done;
  assert.deepEqual(seenWords, ["Hello", "there.", "Second", null]);
  assert.deepEqual(seenParagraphs, [0, 1, -1]);
});

test("read aloud: the browser's speechSynthesis when T3 has no voice, or the gateway fails", async () => {
  assert.deepEqual(await requestReadAloud("Hi", { fetch: (async () => json({ engine: "browser", reason: "unsupported" })) as typeof fetch }), { engine: "browser", reason: "unsupported" });
  assert.deepEqual(await requestReadAloud("Hi", { fetch: (async () => { throw new Error("offline"); }) as typeof fetch }), { engine: "browser", reason: "unavailable" });
  assert.deepEqual(await requestReadAloud("Hi", { fetch: (async () => json({ error: "x" }, 500)) as typeof fetch }), { engine: "browser", reason: "unavailable" });
  assert.deepEqual(wordAt("Hello there", 7), { offset: 6, length: 5 });
  assert.equal(wordAt("Hi", 5), null);

  const text = "One two.\n\nThree four.";
  const spoken: string[] = [];
  const utterances: Array<SpeechSynthesisUtterance & Record<string, unknown>> = [];
  const speech = {
    speak(utterance: SpeechSynthesisUtterance) {
      const u = utterance as SpeechSynthesisUtterance & Record<string, unknown>;
      spoken.push(u.text);
      utterances.push(u);
      queueMicrotask(() => {
        (u.onstart as () => void)?.();
        (u.onboundary as (event: { name: string; charIndex: number }) => void)?.({ name: "word", charIndex: u.text.indexOf(" ") + 1 });
        (u.onend as () => void)?.();
      });
    },
    cancel() {},
  };
  const words: Array<string | null> = [];
  const playback = await readAloud(text, { lang: "en-GB", onWord: (word) => words.push(word ? text.slice(word.offset, word.offset + word.length) : null) }, {
    fetch: (async () => json({ engine: "browser", reason: "unsupported" })) as typeof fetch,
    speech, createUtterance: (value) => ({ text: value } as unknown as SpeechSynthesisUtterance),
  });
  assert.equal(playback.engine, "browser");
  await playback.done;
  assert.deepEqual(spoken, ["One two.", "Three four."], "one utterance per paragraph");
  assert.equal(utterances[0].lang, "en-GB");
  assert.deepEqual(words, ["two.", "four.", null], "boundaries map back to the whole text");

  const silent = await readAloud("x", {}, { fetch: (async () => json({ engine: "browser", reason: "unsupported" })) as typeof fetch, speech: null, createUtterance: (value) => ({ text: value } as unknown as SpeechSynthesisUtterance) });
  assert.equal(silent.engine, "none", "no voice at all: nothing happens, nothing throws");
});

test("history prefetch fires within two screens of the top and keeps the reader's place", () => {
  assert.equal(shouldPrefetch({ scrollTop: 900, clientHeight: 500, hasMore: true, loading: false }), true);
  assert.equal(shouldPrefetch({ scrollTop: 1100, clientHeight: 500, hasMore: true, loading: false }), false);
  assert.equal(shouldPrefetch({ scrollTop: 0, clientHeight: 500, hasMore: false, loading: false }), false);
  assert.equal(shouldPrefetch({ scrollTop: 0, clientHeight: 500, hasMore: true, loading: true }), false, "one page at a time");
  assert.equal(anchoredScrollTop({ scrollTop: 120, scrollHeight: 4000 }, 6000), 2120);
});

test("first-run rules: at most three steps, skipping T3 and the account when they're ready, three autonomy levels, Claude and Codex first", () => {
  assert.deepEqual(visibleSteps(false), ["connect-t3", "account", "bot", "celebrate"], "a fresh machine: three steps, then the celebration");
  assert.deepEqual(visibleSteps(true), ["account", "bot", "celebrate"]);
  assert.deepEqual(visibleSteps({ t3Ready: true, accountReady: true }), ["bot", "celebrate"], "T3 and an AI account ready: just the Bot");
  assert.equal(firstStep(true), "account", "T3 already answers: skip step 1");
  assert.equal(firstStep({ t3Ready: true, accountReady: true }), "bot");
  assert.equal(firstStep(false), "connect-t3");
  assert.equal(nextStep("connect-t3", true), "account");
  assert.equal(nextStep("connect-t3", { t3Ready: true, accountReady: true }), "bot", "connected, and an account was already ready");
  assert.equal(nextStep("account", true), "bot");
  assert.equal(nextStep("bot", true), "celebrate");
  assert.equal(previousStep("account", true), null);
  assert.equal(previousStep("account", false), "connect-t3");
  assert.equal(previousStep("bot", { t3Ready: true, accountReady: true }), null);
  assert.equal(previousStep("celebrate", true), null, "no going back once the Bot exists");
  assert.deepEqual(stepPosition("connect-t3", false), { index: 1, total: 3 });
  assert.deepEqual(stepPosition("bot", true), { index: 2, total: 2 });
  assert.deepEqual(stepPosition("bot", { t3Ready: true, accountReady: true }), { index: 1, total: 1 });
  assert.equal(stepPosition("celebrate", true), null, "the celebration isn't numbered");
  assert.deepEqual(AUTONOMY_LEVELS.map((level) => level.title), ["Ask before acting", "Act on routine work, ask on money/identity", "Full autonomy"]);
  assert.deepEqual(AUTONOMY_LEVELS.map((level) => level.short), ["Ask first", "Routine", "Full auto"]);
  assert.equal(t3SetupAction({ t3Installed: false, t3Reachable: false }), "Install & connect T3 Code");
  assert.equal(t3SetupAction({ t3Installed: true, t3Reachable: false }), "Start & connect T3 Code");
  assert.equal(t3SetupAction({ t3Installed: true, t3Reachable: true }), "Connect T3 Code");
  assert.match(autonomyInstructions("routine"), /spends money/);
  assert.deepEqual(FEATURED_ACCOUNTS.map((account) => account.name), ["Claude", "Codex"]);
  assert.ok(OTHER_ACCOUNTS.length >= 3);
  assert.ok(STARTER_TEMPLATES.every((template) => template.prompts.length === 3));
  assert.equal(accentTint("#ff0000"), "color-mix(in srgb, #ff0000 12%, var(--bg-app))");
});

test("routine advanced fields share the gateway's rules", () => {
  const check = normalizeRoutineAdvanced({ fallbackModels: Array.from({ length: 8 }, (_, i) => ({ instanceId: `p${i}`, model: "m" })), gateScript: "bad\u0000gate" });
  assert.equal(check.errors.length, 3);
  assert.equal("gateTimeoutSeconds" in check.value, false);
});
