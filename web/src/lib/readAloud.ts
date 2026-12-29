// Read a message aloud. T3 Code's own voices first (POST /api/read-aloud → T3's /api/voice/synthesis/audio:
// ElevenLabs, xAI, OpenRouter), with paragraph and word timings for highlighting. When this T3 has no voice
// synthesis, or it fails, the browser's `speechSynthesis` reads it instead, highlighting from its word
// boundaries. Either way the caller gets the same callbacks and a `stop()`.
import { pickVoice } from "./voicePrefs.ts";

export type ReadAloudTiming = { start: number; end: number; text: string; offset: number };
export type ReadAloudAnswer =
  | { engine: "t3"; mimeType: string; audio: string; paragraphs: ReadAloudTiming[]; words: ReadAloudTiming[] }
  | { engine: "browser"; reason: string };

/** A paragraph of the text with where it starts, for highlighting and for the browser voice. */
export type Paragraph = { text: string; offset: number };
export function paragraphsOf(text: string): Paragraph[] {
  const out: Paragraph[] = [];
  const pattern = /[^\n]+(?:\n(?![^\S\n]*\n)[^\n]+)*/g;
  for (const match of text.matchAll(pattern)) {
    const trimmed = match[0].trim();
    if (trimmed) out.push({ text: trimmed, offset: (match.index ?? 0) + match[0].indexOf(trimmed) });
  }
  return out;
}

/** The timing playing at `seconds`, by binary search over sorted timings; -1 between or outside them. */
export function activeTiming(timings: readonly ReadAloudTiming[], seconds: number): number {
  let low = 0, high = timings.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const timing = timings[mid];
    if (seconds < timing.start) high = mid - 1;
    else if (seconds >= timing.end) low = mid + 1;
    else return mid;
  }
  return -1;
}

/**
 * The word at a character index, as the browser's boundary events give it. Their own length wins when they
 * have one: Chinese and Japanese put no spaces around words. Without it, the word ends at the next space.
 */
export function wordAt(text: string, index: number, length = 0): { offset: number; length: number } | null {
  if (index < 0 || index >= text.length) return null;
  if (length > 0) return { offset: index, length: Math.min(length, text.length - index) };
  const before = text.slice(0, index + 1).search(/\S+$/);
  const start = before === -1 ? index : before;
  const rest = /^\S+/.exec(text.slice(start));
  return rest ? { offset: start, length: rest[0].length } : null;
}

/** Ask the gateway for T3's voice. Any failure reads as "use the browser", an aborted request too: the caller owns the signal. */
export async function requestReadAloud(text: string, options: { voice?: string; fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<ReadAloudAnswer> {
  const doFetch = options.fetch ?? fetch;
  try {
    const res = await doFetch("/api/read-aloud", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, ...(options.voice ? { voice: options.voice } : {}) }), signal: options.signal });
    if (!res.ok) return { engine: "browser", reason: "unavailable" };
    const value = await res.json() as ReadAloudAnswer;
    return value?.engine === "t3" && typeof value.audio === "string" ? value : { engine: "browser", reason: value?.engine === "browser" ? value.reason : "unavailable" };
  } catch {
    return { engine: "browser", reason: "unavailable" };
  }
}

/** Speaking speed, 0.5 to 2, for either engine. Normal when it is missing, 0 or NaN. */
const clampRate = (rate?: number) => Math.min(2, Math.max(0.5, rate || 1));

// About 13 seconds of speech at normal speed: Chrome goes silent some 15 seconds into an utterance and
// never reports its end. Han, kana and Hangul take around three times as long per character.
const UTTERANCE_CHARS = 180;
const DENSE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// Where an utterance may end, best first: a sentence, a line or clause, a word.
const UTTERANCE_BREAKS = [/[.!?…]["'”’)\]]*(?=\s)|[。！？]/g, /\S(?=\n)|[,;:](?=\s)|[、，；：]/g, /\S(?=\s)/g];

/** One paragraph as utterances short enough for the browser, each with where it starts in the whole text. */
export function utterancesOf(paragraph: Paragraph, rate = 1): Paragraph[] {
  const { text } = paragraph;
  // At least one character each, or the loop below would never move on.
  const limit = Math.max(1, Math.round(UTTERANCE_CHARS * Math.min(1, clampRate(rate)) / (DENSE_SCRIPT.test(text) ? 3 : 1)));
  const out: Paragraph[] = [];
  let start = 0;
  while (text.length - start > limit) {
    // Only what fits is searched, plus the one character that shows whether a break may fall right at the limit.
    const piece = text.slice(start, start + limit + 1);
    let cut = 0;
    for (const pattern of UTTERANCE_BREAKS) {
      for (const match of piece.matchAll(pattern)) {
        const end = match.index + match[0].length;
        if (end > limit) break;
        cut = end;
      }
      // A very short first piece would sound choppy: try the next kind of break.
      if (cut >= limit / 3) break;
    }
    // No break at all: cut anywhere except inside a surrogate pair.
    if (!cut) cut = piece.codePointAt(limit - 1)! > 0xffff ? limit - 1 : limit;
    out.push({ text: piece.slice(0, cut), offset: paragraph.offset + start });
    start += cut;
    while (start < text.length && /\s/.test(text[start])) start++;
  }
  if (start < text.length) out.push({ text: text.slice(start), offset: paragraph.offset + start });
  return out;
}

export type ReadAloudHighlight = { offset: number; length: number };
export type ReadAloudOptions = {
  /** One of T3's voices. The browser's voices have their own ids: see `browserVoice`. */
  voice?: string;
  /** The saved browser voice (its `voiceURI`), used only when the browser reads. */
  browserVoice?: string | null;
  lang?: string;
  /** Speaking speed, 0.5 to 2, for either engine. */
  rate?: number;
  /** Drops the request, or stops the voice. Nothing plays once it is aborted. */
  signal?: AbortSignal;
  /** The word being spoken (character range in the text), or null between words. */
  onWord?: (word: ReadAloudHighlight | null) => void;
  /** The paragraph being spoken (its index in `paragraphsOf(text)`) and where it starts, or -1 for both. */
  onParagraph?: (index: number, offset: number) => void;
};
type Speech = Pick<SpeechSynthesis, "speak" | "cancel"> & Partial<Pick<SpeechSynthesis, "getVoices" | "addEventListener" | "removeEventListener">>;
/** What reading aloud runs on. Tests and other hosts pass their own. */
export type ReadAloudHost = {
  fetch?: typeof fetch;
  createAudio?: (src: string) => HTMLAudioElement;
  speech?: Speech | null;
  createUtterance?: (text: string) => SpeechSynthesisUtterance;
};
export type ReadAloudPlayback = { engine: "t3" | "browser" | "none"; done: Promise<void>; stop: () => void };

function browserHost(): Required<Pick<ReadAloudHost, "speech" | "createUtterance">> | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window) || typeof SpeechSynthesisUtterance !== "function") return null;
  return { speech: window.speechSynthesis, createUtterance: (text) => new SpeechSynthesisUtterance(text) };
}

const VOICES_WAIT_MS = 1_000;
/** Chrome lists its voices only some time after the first ask. Wait for them briefly, or until aborted, so the saved voice is found. */
export async function voicesLoaded(speech: Speech, signal?: AbortSignal) {
  if (signal?.aborted || speech.getVoices?.().length !== 0 || !speech.addEventListener) return;
  await new Promise<void>((resolve) => {
    const ready = () => {
      clearTimeout(timer);
      speech.removeEventListener?.("voiceschanged", ready);
      signal?.removeEventListener("abort", ready);
      resolve();
    };
    const timer = setTimeout(ready, VOICES_WAIT_MS);
    speech.addEventListener?.("voiceschanged", ready);
    signal?.addEventListener("abort", ready);
  });
}

/** Read `text` aloud, highlighting as it goes. Resolves `done` when it ends, is stopped or is aborted. */
export async function readAloud(text: string, options: ReadAloudOptions = {}, host: ReadAloudHost = {}): Promise<ReadAloudPlayback> {
  const { signal } = options;
  const rate = clampRate(options.rate);
  const paragraphs = paragraphsOf(text);
  const silent: ReadAloudPlayback = { engine: "none", done: Promise.resolve(), stop: () => {} };
  if (signal?.aborted) return silent;
  const browser = host.speech !== undefined && host.createUtterance ? { speech: host.speech, createUtterance: host.createUtterance } : browserHost();
  browser?.speech?.getVoices?.(); // The first ask starts loading them, while the request below runs.
  const answer = await requestReadAloud(text, { voice: options.voice, fetch: host.fetch, signal });
  if (answer.engine === "browser" && browser?.speech && options.browserVoice) await voicesLoaded(browser.speech, signal);
  // An aborted request answers "use the browser" too. Speaking now would talk over whatever replaced it.
  if (signal?.aborted) return silent;

  // Every way out (the end, an error, stop, abort) goes through `finish`, once.
  let ended = false;
  let release = () => {};
  let resolveDone = () => {};
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  const finish = () => {
    if (ended) return;
    ended = true;
    signal?.removeEventListener("abort", finish);
    release();
    options.onWord?.(null);
    options.onParagraph?.(-1, -1);
    resolveDone();
  };
  signal?.addEventListener("abort", finish);
  let lastParagraph = -1;
  const showParagraph = (index: number) => {
    if (index === lastParagraph) return;
    lastParagraph = index;
    options.onParagraph?.(index, paragraphs[index]?.offset ?? -1);
  };

  if (answer.engine === "t3") {
    const audio = (host.createAudio ?? ((src: string) => new Audio(src)))(`data:${answer.mimeType};base64,${answer.audio}`);
    audio.defaultPlaybackRate = audio.playbackRate = rate;
    // The gateway sends 0 for an offset T3 left out, which only the first word can really have.
    // Such a word, or one outside the text or behind the word before it, has no place: `reached` is the last that had.
    let reached = -1;
    const places = answer.words.map(({ offset, text: spoken }, index) => {
      const known = (index === 0 || offset > 0) && offset >= reached && offset + spoken.length <= text.length;
      if (known) reached = offset;
      return { known, reached };
    });
    const byWord = reached > 0 || !answer.paragraphs.length;
    let lastWord = -2;
    const tick = () => {
      const t = audio.currentTime;
      const word = activeTiming(answer.words, t);
      // T3 may read several of our paragraphs as one, so the last word to start says which one is being read, in
      // the pause after it too, and the first word does before any has. T3's paragraphs only decide without its offset.
      const place = places[Math.max(0, answer.words.findLastIndex((item) => item.start <= t))];
      let offset = place?.reached ?? -1;
      if (!byWord) offset = answer.paragraphs[activeTiming(answer.paragraphs, t)]?.offset ?? -1;
      // One T3 paragraph can start well before the last known word: never jump back to it.
      else if (!place?.known) offset = Math.max(offset, answer.paragraphs.findLast((item) => item.start <= t)?.offset ?? -1);
      showParagraph(paragraphs.filter((paragraph) => paragraph.offset <= offset).length - 1);
      if (word !== lastWord) { lastWord = word; options.onWord?.(!places[word]?.known ? null : { offset: answer.words[word].offset, length: answer.words[word].text.length }); }
    };
    const events = [["timeupdate", tick], ["ended", finish], ["error", finish], ["pause", finish]] as const;
    release = () => {
      for (const [name, listener] of events) audio.removeEventListener(name, listener);
      audio.pause();
      // Lets go of the decoded audio now instead of whenever the element is collected.
      audio.removeAttribute("src");
      audio.load();
    };
    for (const [name, listener] of events) audio.addEventListener(name, listener);
    void audio.play()?.catch?.(finish);
    return { engine: "t3", done, stop: finish };
  }

  if (!browser?.speech) { finish(); return silent; }
  const { speech, createUtterance } = browser;
  const { lang, browserVoice } = options;
  const voices = speech.getVoices?.() ?? [];
  // Without a language only the saved voice will do. If it is gone, the browser uses its own.
  const voice = lang ? pickVoice(voices, browserVoice ?? null, lang) : voices.find((item) => item.voiceURI === browserVoice) ?? null;
  const utterances = paragraphs.flatMap((paragraph, index) => utterancesOf(paragraph, rate).map((part) => ({ ...part, index })));
  // Held until it ends: Chrome may collect an utterance nothing refers to, and its `end` never comes.
  let speaking: SpeechSynthesisUtterance | null = null;
  release = () => {
    if (!speaking) return;
    speaking.onstart = speaking.onboundary = speaking.onend = speaking.onerror = null;
    speaking = null;
    speech.cancel();
  };
  const next = () => {
    if (ended) return;
    speaking = null;
    const part = utterances.shift();
    if (!part) { finish(); return; }
    try {
      const utterance = createUtterance(part.text);
      if (lang) utterance.lang = lang;
      if (voice) utterance.voice = voice;
      utterance.rate = rate;
      // A stopped or finished utterance can still report. By then the floor belongs to another one.
      const live = () => !ended && speaking === utterance;
      utterance.onstart = () => { if (live()) showParagraph(part.index); };
      utterance.onboundary = (event) => {
        if (!live() || (event.name && event.name !== "word")) return;
        const word = wordAt(part.text, event.charIndex, event.charLength);
        options.onWord?.(word ? { offset: part.offset + word.offset, length: word.length } : null);
      };
      utterance.onend = () => { if (live()) next(); };
      utterance.onerror = () => { if (live()) finish(); };
      speaking = utterance;
      speech.speak(utterance);
    } catch { finish(); }
  };
  next();
  return { engine: "browser", done, stop: finish };
}
