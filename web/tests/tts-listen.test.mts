import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk, isModule } from "./support.mts";
import {
  chunkSpeechText,
  createTtsController,
  stripMarkdownForSpeech,
  type SpeechSynthesisLike,
  type UtteranceLike,
} from "../src/lib/tts.ts";
import { paragraphsOf, readAloud, utterancesOf } from "../src/lib/readAloud.ts";
import { splitBubbles } from "../src/lib/chatBehavior.ts";
import * as speechText from "../src/lib/speechText.ts";

function makeFakeSynth() {
  const spoken: UtteranceLike[] = [];
  let cancelCount = 0;
  let pauseCount = 0;
  let resumeCount = 0;
  const synth: SpeechSynthesisLike = {
    speak(utterance) {
      spoken.push(utterance);
    },
    cancel() {
      cancelCount++;
    },
    pause() {
      pauseCount++;
    },
    resume() {
      resumeCount++;
    },
  };
  const createUtterance = (text: string): UtteranceLike => ({
    text,
    lang: "",
    rate: 1,
    pitch: 1,
    voice: null,
    onend: null,
    onerror: null,
  });
  return {
    synth,
    createUtterance,
    spoken,
    counts: () => ({ cancelCount, pauseCount, resumeCount }),
  };
}

test("stripMarkdownForSpeech removes markdown syntax, code blocks, links, tables, and HTML comments while keeping snake_case", () => {
  const md = [
    "## Deploy Summary <!-- yours -->",
    "",
    "- **Status**: Shipped `code_verifier` and [release notes](https://example.com/notes).",
    "- See https://status.example.com for live metrics.",
    "",
    "```ts",
    "const secret = 42;",
    "```",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    "| Latency | 12ms |",
    "",
    "![chart](https://example.com/chart.png)",
    "All _checks_ passed!",
  ].join("\n");

  const clean = stripMarkdownForSpeech(md);
  assert.ok(!clean.includes("##"));
  assert.ok(!clean.includes("<!--"));
  assert.ok(!clean.includes("```"));
  assert.ok(!clean.includes("const secret = 42"));
  assert.ok(!clean.includes("https://"));
  assert.ok(!clean.includes("**"));
  assert.ok(clean.includes("Deploy Summary"));
  assert.ok(clean.includes("code_verifier"), "underscores inside identifiers are preserved");
  assert.ok(clean.includes("release notes"));
  assert.ok(clean.includes("Code block."));
  assert.ok(clean.includes("All checks passed!"));

  const chunks = chunkSpeechText("First sentence. Second sentence is a bit longer to test splitting nicely. Third sentence.", 45);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 45));
});

test("createTtsController degrades gracefully when speechSynthesis is unavailable", () => {
  const controller = createTtsController({ speechSynthesis: null, createUtterance: null });
  assert.equal(controller.isSupported(), false);
  assert.equal(controller.getSnapshot().status, "unsupported");
  assert.equal(controller.play("r1", "Hello world"), false);
  assert.equal(controller.pause(), false);
  assert.equal(controller.resume(), false);
  controller.stop();
  assert.equal(controller.getSnapshot().status, "unsupported");
});

test("createTtsController manages play, pause, resume, stop, and auto-cancels when switching replies", () => {
  const fake = makeFakeSynth();
  const controller = createTtsController({
    speechSynthesis: fake.synth,
    createUtterance: fake.createUtterance,
    maxChunkLength: 50,
  });

  assert.equal(controller.play("reply-1", "First chunk here. Second chunk right after that is also spoken."), true);
  assert.equal(controller.getSnapshot().status, "playing");
  assert.equal(controller.getSnapshot().activeId, "reply-1");
  assert.equal(fake.spoken.length, 1);

  assert.equal(controller.pause(), true);
  assert.equal(controller.getSnapshot().status, "paused");
  assert.equal(fake.counts().pauseCount, 1);

  assert.equal(controller.resume(), true);
  assert.equal(controller.getSnapshot().status, "playing");
  assert.equal(fake.counts().resumeCount, 1);

  // Switching to reply-2 cancels reply-1 immediately, and stale onend from reply-1 is ignored.
  const firstUtterance = fake.spoken[0]!;
  assert.equal(controller.play("reply-2", "Second reply."), true);
  assert.equal(controller.getSnapshot().activeId, "reply-2");
  assert.equal(fake.counts().cancelCount, 2);

  firstUtterance.onend?.();
  assert.equal(controller.getSnapshot().status, "playing");
  assert.equal(controller.getSnapshot().activeId, "reply-2");

  // Completing reply-2's utterance returns cleanly to idle.
  fake.spoken.at(-1)!.onend?.();
  assert.equal(controller.getSnapshot().status, "idle");
  assert.equal(controller.getSnapshot().activeId, null);
});

// ---------- ListenButton React component tests ----------

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
} as unknown as typeof MessageChannel;

const NativeEvent = globalThis.Event;
const window = domWindow(new Window({ url: "http://tts.test/", width: 390, height: 844 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "CustomEvent"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const chat = `${src}components/Chat.tsx`;
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "listen-button-test",
      resolveId: (id) => (id.endsWith("virtual:listen-button") ? "\0listen-button" : undefined),
      load: (id) =>
        id === "\0listen-button"
          ? `
            export { createElement as h, act } from "react";
            export { createRoot } from "react-dom/client";
            export { ListenButton } from ${JSON.stringify(`${src}components/ListenButton.tsx`)};
            export { createTtsController } from ${JSON.stringify(`${src}lib/tts.ts`)};
            export { BotReplyRow } from ${JSON.stringify(chat)};
            export { WorkspaceFileContext } from ${JSON.stringify(`${src}components/WorkspaceResource.tsx`)};
          `
          : undefined,
      transform: (code, id) => (isModule(id, chat) ? { code: `${code}\nexport { BotReplyRow };`, map: null } : undefined),
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:listen-button", write: false },
});

const entry = entryChunk(bundle);
const directory = await mkdtemp(join(tmpdir(), "bot-listen-btn-"));
const filename = join(directory, "entry.mjs");
await writeFile(filename, entry.code);
const { h, act, createRoot, ListenButton, BotReplyRow, WorkspaceFileContext, createTtsController: createBundledTts } = await import(pathToFileURL(filename).href);

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
after(async () => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true });
});

test("ListenButton toggles play/pause/stop, cancels on reply switch and unmount, and hides when unsupported", async () => {
  // Unsupported browser hides button cleanly without throwing.
  const unsupported = createBundledTts({ speechSynthesis: null, createUtterance: null });
  await act(async () => {
    root.render(h(ListenButton, { replyId: "r1", text: "Hello", controller: unsupported }));
  });
  assert.equal(host.querySelector("button"), null);

  // Supported browser: mount two replies side by side.
  const fake = makeFakeSynth();
  const controller = createBundledTts({ speechSynthesis: fake.synth, createUtterance: fake.createUtterance });

  await act(async () => {
    root.render(
      h(
        "div",
        null,
        h(ListenButton, { replyId: "r1", text: "Hello **first** reply.", controller }),
        h(ListenButton, { replyId: "r2", text: "Hello **second** reply.", controller }),
      ),
    );
  });

  const listenButtons = () => [...host.querySelectorAll("button")];
  assert.equal(listenButtons().length, 2);

  // Start playing r1 -> shows Pause + Stop on r1, Listen stays idle on r2.
  await act(async () => listenButtons()[0]!.click());
  assert.equal(controller.getSnapshot().status, "playing");
  assert.equal(controller.getSnapshot().activeId, "r1");
  assert.equal(host.querySelector('[aria-label="Pause"]') !== null, true);
  assert.equal(host.querySelector('[aria-label="Stop"]') !== null, true);

  // Pause r1 -> shows Resume.
  await act(async () => (host.querySelector('[aria-label="Pause"]') as HTMLButtonElement).click());
  assert.equal(controller.getSnapshot().status, "paused");
  assert.equal(host.querySelector('[aria-label="Resume"]') !== null, true);

  // Clicking Listen on r2 cancels r1 and plays r2.
  const r2Listen = host.querySelector('[aria-label="Listen"]') as HTMLButtonElement;
  await act(async () => r2Listen.click());
  assert.equal(controller.getSnapshot().status, "playing");
  assert.equal(controller.getSnapshot().activeId, "r2");

  // Unmounting active ListenButton automatically cancels playback.
  await act(async () => root.render(null));
  assert.equal(controller.getSnapshot().status, "idle");
  assert.equal(controller.getSnapshot().activeId, null);
});

// ---------- Reading a reply aloud: text, utterances, requests and highlighting ----------

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const useBrowser = () => json({ engine: "browser", reason: "unsupported" });
const useT3 = (value = {}) => json({ engine: "t3", mimeType: "audio/mpeg", audio: "SUQz", words: [], paragraphs: [], ...value });
const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

/** The browser's speech queue: `cancel` empties it for every caller, as the real one does. */
function fakeSpeech(voices: Array<{ voiceURI: string; lang: string; default: boolean }> = []) {
  const target = new EventTarget();
  const spoken: any[] = [];
  const speech = {
    voices,
    queue: [] as any[],
    cancels: 0,
    speak(utterance: any) { spoken.push(utterance); speech.queue.push(utterance); },
    cancel() { speech.cancels++; speech.queue = []; },
    getVoices: () => speech.voices,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };
  /** Say the utterance at the front, reporting every word in it. */
  const sayNext = () => {
    const utterance = speech.queue.shift();
    utterance.onstart?.({});
    for (const word of utterance.text.matchAll(/\S+/g)) utterance.onboundary?.({ name: "word", charIndex: word.index });
    utterance.onend?.({});
  };
  return { speech: speech as any, spoken, sayNext, createUtterance: (text: string) => ({ text }) as any };
}

/** An audio element that reports events itself, so nothing is heard or decoded. */
class FakeAudio extends EventTarget {
  static made: FakeAudio[] = [];
  src: string;
  currentTime = 0;
  duration = 10;
  defaultPlaybackRate = 1;
  playbackRate = 1;
  playing = false;
  loads = 0;
  constructor(src: string) { super(); this.src = src; FakeAudio.made.push(this); }
  play() { this.playing = true; return Promise.resolve(); }
  // A real element only reports `pause` if it was playing, and only later.
  pause() { if (this.playing) queueMicrotask(() => this.dispatchEvent(new NativeEvent("pause"))); this.playing = false; }
  removeAttribute(name: string) { if (name === "src") this.src = ""; }
  load() { this.loads++; }
}

test("stripMarkdownForSpeech keeps lines and paragraphs apart, around rules, lists and tables too", () => {
  const markdown = "First *part*.\r\n\r\n- One\n- Two\n\n---\n\n![chart](a.png)\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n.gitignore stays";
  assert.equal(stripMarkdownForSpeech(markdown), "First part.\n\nOne\nTwo\n\nA, B,\n1, 2,\n\n.gitignore stays");
  assert.deepEqual(paragraphsOf(stripMarkdownForSpeech("One.\n\nTwo.\n\nThree.")).map((paragraph) => paragraph.text), ["One.", "Two.", "Three."]);
});

test("speechOfBubbles knows which bubble each character belongs to", () => {
  const { text, starts } = speechText.speechOfBubbles(["![only a picture](a.png)", "Pick one:\n\n- A\n- B", "<!-- note", "still a note -->", "Last."]);
  assert.equal(text, "Pick one:\n\nA\nB\n\nLast.", "a comment across bubbles is not read");
  const bubble = (word: string) => speechText.bubbleAt(starts, text.indexOf(word));
  assert.deepEqual([bubble("Pick"), bubble("A"), bubble("B"), bubble("Last")], [1, 1, 1, 4]);
  assert.equal(speechText.bubbleAt(starts, -1), -1);
});

test("the browser reads a long reply in short utterances, and every word still maps to the whole text", async () => {
  const sentence = "The build finished and v1.25 is out, with every check green on all three platforms. ";
  const text = `${sentence.repeat(12).trim()}\n\n${"word ".repeat(120).trim()}\n\nDone.`;
  const read = async (value: string, rate?: number) => {
    const fake = fakeSpeech();
    const words: string[] = [], paragraphs: number[] = [];
    const playback = await readAloud(value, {
      rate,
      onWord: (word) => { if (word) words.push(value.slice(word.offset, word.offset + word.length)); },
      onParagraph: (index) => paragraphs.push(index),
    }, { ...fake, fetch: (async () => useBrowser()) as typeof fetch });
    while (fake.speech.queue.length) fake.sayNext();
    await playback.done;
    return { spoken: fake.spoken.map((utterance) => utterance.text as string), rates: fake.spoken.map((utterance) => utterance.rate), words, paragraphs };
  };

  const normal = await read(text);
  assert.ok(normal.spoken.every((part) => part.length <= 180), `longest: ${Math.max(...normal.spoken.map((part) => part.length))}`);
  assert.ok(normal.spoken.slice(0, 6).every((part) => part.endsWith("platforms.")), "split at sentences, not at v1.25");
  assert.deepEqual(normal.words, text.split(/\s+/), "nothing is lost, repeated or shifted");
  assert.deepEqual(normal.paragraphs, [0, 1, 2, -1], "a paragraph in several utterances is reported once");

  const slow = await read(text, 0.5);
  assert.ok(slow.spoken.every((part) => part.length <= 90), "slower speech takes longer per character");
  assert.ok(slow.rates.every((rate) => rate === 0.5));
  assert.deepEqual(slow.words, text.split(/\s+/));

  const chinese = "\u4f60\u597d\u4e16\u754c\u3002".repeat(60);
  const dense = await read(chinese);
  assert.ok(dense.spoken.every((part) => part.length <= 60 && part.endsWith("\u3002")), "Chinese takes longer per character and has no spaces");
  assert.equal(dense.spoken.join(""), chinese);
  const emoji = "\u{1F600}".repeat(200);
  const unbroken = await read(emoji);
  assert.ok(unbroken.spoken.every((part) => part.isWellFormed()), "never cut inside a character");
  assert.equal(unbroken.spoken.join(""), emoji);
});

test("an aborted read never speaks or plays, whatever the gateway answers", async () => {
  for (const answer of [useBrowser, useT3]) {
    FakeAudio.made = [];
    const fake = fakeSpeech();
    const abort = new AbortController();
    let respond = (_: Response) => {};
    let sent: AbortSignal | null | undefined;
    const pending = readAloud("Hello there.", { signal: abort.signal }, {
      ...fake,
      createAudio: (src) => new FakeAudio(src) as any,
      fetch: ((_url: unknown, init?: RequestInit) => { sent = init?.signal; return new Promise<Response>((resolve) => { respond = resolve; }); }) as typeof fetch,
    });
    await settled();
    abort.abort();
    respond(answer());
    const playback = await pending;
    assert.equal(sent?.aborted, true, "the request is dropped");
    assert.equal(playback.engine, "none");
    assert.equal(fake.spoken.length, 0);
    assert.equal(FakeAudio.made.length, 0);
    assert.equal(fake.speech.cancels, 0, "another reply may be speaking");
  }
});

test("late events of a stopped or finished utterance never resume it, nor touch the one now speaking", async () => {
  const fake = fakeSpeech();
  const events: unknown[] = [];
  const read = (text: string) => readAloud(text, { onWord: (word) => events.push(word), onParagraph: (index) => events.push(index) }, { ...fake, fetch: (async () => useBrowser()) as typeof fetch });
  // Taken while it speaks: the browser may already have queued the event by the time the handler is cleared.
  const handlersOf = (utterance: any) => {
    const saved = [utterance.onstart, utterance.onboundary, utterance.onend, utterance.onerror];
    assert.ok(saved.every((handler) => typeof handler === "function"), "it is listening");
    return saved;
  };
  const fireLate = (handlers: any[], why: string) => {
    const before = [events.length, fake.spoken.length, fake.speech.cancels, fake.speech.queue.length];
    for (const handler of handlers) handler({ name: "word", charIndex: 0 });
    assert.deepEqual([events.length, fake.spoken.length, fake.speech.cancels, fake.speech.queue.length], before, why);
  };

  const stopped = await read("One.\n\nTwo.");
  const ofStopped = handlersOf(fake.spoken[0]);
  stopped.stop();
  await stopped.done;
  assert.equal(fake.speech.cancels, 1);
  fireLate(ofStopped, "stopped: its next paragraph never starts");

  const replacement = await read("Three.\n\nFour.");
  assert.deepEqual(fake.speech.queue.map((utterance: any) => utterance.text), ["Three."]);
  fireLate(ofStopped, "the replacement keeps speaking");

  // Within one reading, a finished chunk can't skip or cancel the chunk after it.
  const ofThree = handlersOf(fake.spoken[1]);
  fake.sayNext();
  assert.deepEqual(fake.speech.queue.map((utterance: any) => utterance.text), ["Four."]);
  fireLate(ofThree, "the next chunk keeps speaking");

  const ofFour = handlersOf(fake.spoken[2]);
  fake.sayNext();
  await replacement.done;
  fireLate(ofFour, "nothing after the end");
  replacement.stop();
  assert.equal(fake.speech.cancels, 1, "nothing of its own is left to cancel");
});

test("a word's own length wins over the spaces around it, so Chinese lights up word by word", async () => {
  const chinese = String.fromCodePoint(0x4f60, 0x597d, 0x4e16, 0x754c, 0x3002).repeat(6);
  const read = async (text: string, event: Record<string, unknown>) => {
    const fake = fakeSpeech();
    const words: unknown[] = [];
    const playback = await readAloud(text, { onWord: (word) => words.push(word) }, { ...fake, fetch: (async () => useBrowser()) as typeof fetch });
    fake.spoken.at(-1).onboundary({ name: "word", ...event });
    playback.stop();
    return words[0];
  };
  assert.equal(chinese.length, 30);
  assert.deepEqual(await read(chinese, { charIndex: 2, charLength: 2 }), { offset: 2, length: 2 });
  assert.deepEqual(await read(chinese, { charIndex: 28, charLength: 99 }), { offset: 28, length: 2 }, "never past the end");
  for (const charLength of [undefined, 0, -1, Number.NaN]) {
    assert.deepEqual(await read("Hello there you", { charIndex: 6, charLength }), { offset: 6, length: 5 }, `${charLength}: up to the next space`);
  }
});

test("speech is cut at 8,000 characters without splitting a surrogate pair", () => {
  const emoji = String.fromCodePoint(0x1f600);
  const straddling = stripMarkdownForSpeech(`${"a".repeat(7_999)}${emoji.repeat(3)}`);
  assert.equal(straddling, "a".repeat(7_999), "the pair across the limit is left out whole");
  assert.equal(stripMarkdownForSpeech(`${"a".repeat(7_998)}${emoji.repeat(3)}`), `${"a".repeat(7_998)}${emoji}`, "a pair that just fits stays");
  assert.equal(stripMarkdownForSpeech("a".repeat(9_000)).length, 8_000);
});

test("100,000 hostile characters are cleaned and split in linear time", () => {
  const size = 100_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  // Quadratic matching takes seconds on each of these. Linear takes a few milliseconds.
  const quick = <T,>(name: string, run: () => T): T => {
    const start = performance.now();
    const value = run();
    const ms = performance.now() - start;
    assert.ok(ms < 500, `${name} took ${Math.round(ms)} ms`);
    return value;
  };
  const hostile = {
    "spaces in a line": `x${fill(" ")}x`, "spaces after a table rule": `| - |${fill(" ")}x`, "an open tag with spaces": `<a${fill(" ")}`,
    comments: fill("<!--"), images: fill("!["), "image targets": fill("![a]("), links: fill("["), "link targets": fill("[a]("), tags: fill("<a "),
  };
  for (const [name, markdown] of Object.entries(hostile)) {
    quick(`stripMarkdownForSpeech: ${name}`, () => stripMarkdownForSpeech(markdown));
    quick(`speechOfBubbles: ${name}`, () => speechText.speechOfBubbles([markdown]));
  }
  assert.equal(stripMarkdownForSpeech(hostile["spaces in a line"]), "x x");
  quick("paragraphsOf: blank lines", () => paragraphsOf(`a${fill("\n ")}`));

  for (const unit of ["a", "[a](", "a, ", "*", "\""]) {
    const text = `.${fill(unit)}`.trim();
    const parts = quick(`utterancesOf: ${unit}`, () => utterancesOf({ text, offset: 0 }));
    assert.ok(parts.every((part) => part.text.length <= 180 && text.startsWith(part.text, part.offset)));
    assert.equal(parts.map((part) => part.text).join("").replace(/\s/g, ""), text.replace(/\s/g, ""), "nothing is lost");
  }
});

test("a speed that makes no sense still splits the text, and never hangs", () => {
  const long = "word ".repeat(100).trim();
  const dense = String.fromCodePoint(0x4f60).repeat(200);
  for (const rate of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.001]) {
    assert.deepEqual(utterancesOf({ text: "Hello world.", offset: 3 }, rate), [{ text: "Hello world.", offset: 3 }], `${rate}`);
    for (const [text, most] of [[long, 180], [dense, 60]] as const) {
      const parts = utterancesOf({ text, offset: 0 }, rate);
      assert.ok(parts.length > 1 && parts.every((part) => part.text.length > 0 && part.text.length <= most), `${rate}: short enough`);
      assert.equal(parts.map((part) => part.text).join("").replace(/\s/g, ""), text.replace(/\s/g, ""), `${rate}: nothing is lost`);
    }
  }
  assert.deepEqual(utterancesOf({ text: long, offset: 0 }, 0.1), utterancesOf({ text: long, offset: 0 }, 0.5), "no slower than readAloud goes");
});

test("T3's audio follows the saved speed, matches paragraphs by position and is released however it ends", async () => {
  const text = "One.\n\nTwo.\n\nThree.";
  const paragraphs = [{ start: 0, end: 1, text: "One. Two.", offset: 0 }, { start: 1, end: 2, text: "Three.", offset: 12 }];
  for (const end of ["stop", "abort", "ended", "error"]) {
    FakeAudio.made = [];
    const abort = new AbortController();
    const seen: Array<[number, number]> = [];
    const playback = await readAloud(text, { rate: 1.5, signal: abort.signal, onParagraph: (index, offset) => seen.push([index, offset]) }, {
      createAudio: (src) => new FakeAudio(src) as any,
      fetch: (async () => useT3({ paragraphs })) as typeof fetch,
    });
    const [audio] = FakeAudio.made;
    assert.equal(audio.playbackRate, 1.5);
    for (const time of [0.5, 1.5]) { audio.currentTime = time; audio.dispatchEvent(new NativeEvent("timeupdate")); }
    if (end === "stop") playback.stop();
    else if (end === "abort") abort.abort();
    else audio.dispatchEvent(new NativeEvent(end));
    await playback.done;
    assert.deepEqual(seen, [[0, 0], [2, 12], [-1, -1]], end);
    assert.deepEqual([audio.playing, audio.src, audio.loads], [false, "", 1], `released after ${end}`);
    audio.dispatchEvent(new NativeEvent("timeupdate"));
    assert.equal(seen.length, 3, "no highlight after the end");
  }
});

test("when T3 reads several paragraphs as one, the word says which one is being read", async () => {
  const text = "One.\n\nTwo. Yes.\n\nThree.";
  const timing = (start: number, end: number, value: string, offset: number) => ({ start, end, text: value, offset });
  const paragraphs = [timing(0, 4, "One. Two. Yes.", 0), timing(4, 6, "Three.", 17)];
  const words = [timing(0, 1, "One.", 0), timing(1, 2, "Two.", 6), timing(3, 4, "Yes.", 11), timing(5, 6, "Three.", 17)];
  const read = async (answer: Record<string, unknown>) => {
    FakeAudio.made = [];
    const seen: Array<[number, number]> = [];
    const playback = await readAloud(text, { onParagraph: (index, offset) => seen.push([index, offset]) }, {
      createAudio: (src) => new FakeAudio(src) as any,
      fetch: (async () => useT3(answer)) as typeof fetch,
    });
    const [audio] = FakeAudio.made;
    for (const time of [0.5, 1.5, 2.5, 3.5, 4.5, 5.5]) { audio.currentTime = time; audio.dispatchEvent(new NativeEvent("timeupdate")); }
    playback.stop();
    return seen;
  };
  const all = [[0, 0], [1, 6], [2, 17], [-1, -1]];
  assert.deepEqual(await read({ words, paragraphs }), all, "no jump back in the pause at 2.5 s");
  assert.deepEqual(await read({ words }), all, "words alone are enough");
  // The gateway sends 0 for an offset T3 left out: then the paragraph's own start is all there is.
  assert.deepEqual(await read({ words: words.map((word) => ({ ...word, offset: 0 })), paragraphs }), [[0, 0], [2, 17], [-1, -1]]);
});

test("a word whose offset T3 left out gets no highlight, and its paragraph says where the reading is", async () => {
  const text = "One two\n\nThree. Four.";
  const timing = (start: number, end: number, value: string, offset: number) => ({ start, end, text: value, offset });
  const paragraphs = [timing(0, 2, "One two", 0), timing(2, 5, "Three. Four.", 9)];
  const read = async (offsets: number[], spoken = paragraphs) => {
    FakeAudio.made = [];
    let word: unknown = null, paragraph = -1;
    const playback = await readAloud(text, { onWord: (value) => { word = value; }, onParagraph: (index) => { paragraph = index; } }, {
      createAudio: (src) => new FakeAudio(src) as any,
      fetch: (async () => useT3({ words: ["One", "two", "Three.", "Four."].slice(0, offsets.length).map((value, index) => timing(index, index + 0.9, value, offsets[index]!)), paragraphs: spoken })) as typeof fetch,
    });
    const [audio] = FakeAudio.made;
    const seen = offsets.map((_, index) => {
      audio.currentTime = index + 0.5;
      audio.dispatchEvent(new NativeEvent("timeupdate"));
      return [word, paragraph];
    });
    playback.stop();
    return seen;
  };
  const first = [{ offset: 0, length: 3 }, 0], second = [{ offset: 4, length: 3 }, 0];
  assert.deepEqual(await read([0, 4, 0]), [first, second, [null, 1]]);
  assert.deepEqual(await read([0, 4, 9, 16]), [first, second, [{ offset: 9, length: 6 }, 1], [{ offset: 16, length: 5 }, 1]], "all there");
  assert.deepEqual(await read([0, 0, 0]), [first, [null, 0], [null, 1]], "all missing");
  assert.deepEqual(await read([0, 4, 0, 16]), [first, second, [null, 1], [{ offset: 16, length: 5 }, 1]], "words take over again");
  assert.deepEqual(await read([0, 4, 90]), [first, second, [null, 1]], "past the end of the text");
  assert.deepEqual(await read([0, 4, 2]), [first, second, [null, 1]], "back before the last word");
  // One T3 paragraph over both of ours starts before the last word that has an offset.
  assert.deepEqual(await read([0, 4, 9, 0], [timing(0, 5, text, 0)]).then((seen) => seen[3]), [null, 1], "no jump back");
  assert.deepEqual(await read([0, 4, 0], []), [first, second, [null, 0]], "no paragraphs: the last known word");
});

test("the saved voice is used even when the browser lists its voices late", async () => {
  const voices = [{ voiceURI: "us", lang: "en-US", default: true }, { voiceURI: "uk", lang: "en-GB", default: false }];
  const fake = fakeSpeech();
  const pending = readAloud("Hello.", { lang: "en-GB", browserVoice: "uk" }, { ...fake, fetch: (async () => useBrowser()) as typeof fetch });
  await settled();
  assert.equal(fake.spoken.length, 0, "waits for the voices");
  fake.speech.voices = voices;
  fake.speech.dispatchEvent(new NativeEvent("voiceschanged"));
  (await pending).stop();
  assert.equal(fake.spoken[0].voice.voiceURI, "uk");
});

test("the saved voice is used without a language too, and the browser's own when it is gone", async () => {
  const voices = [{ voiceURI: "us", lang: "en-US", default: true }, { voiceURI: "uk", lang: "en-GB", default: false }];
  const read = async (browserVoice: string | null, late: boolean) => {
    const fake = fakeSpeech(late ? [] : voices);
    const pending = readAloud("Hello.", { browserVoice }, { ...fake, fetch: (async () => useBrowser()) as typeof fetch });
    if (late) {
      await settled();
      assert.equal(fake.spoken.length, 0, "waits for the voices");
      fake.speech.voices = voices;
      fake.speech.dispatchEvent(new NativeEvent("voiceschanged"));
    }
    (await pending).stop();
    assert.equal(fake.spoken.length, 1);
    return [fake.spoken[0].voice?.voiceURI, fake.spoken[0].lang];
  };
  assert.deepEqual(await read("uk", false), ["uk", undefined]);
  assert.deepEqual(await read("uk", true), ["uk", undefined]);
  assert.deepEqual(await read("gone", false), [undefined, undefined]);
  assert.deepEqual(await read(null, false), [undefined, undefined]);
});

// ---------- The Listen button in a real reply ----------

type Pending = { signal: AbortSignal; body: any; answer: (response: Response) => void };
/** The page's own speech, audio and gateway, with every read-aloud request held until it is answered. */
function fakePage(t: { after: (fn: () => void) => void }, voices: Parameters<typeof fakeSpeech>[0] = []) {
  const fake = fakeSpeech(voices);
  const requests: Pending[] = [];
  const saved = { fetch: globalThis.fetch, Audio: globalThis.Audio, Utterance: globalThis.SpeechSynthesisUtterance };
  FakeAudio.made = [];
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: fake.speech });
  globalThis.SpeechSynthesisUtterance = class { text: string; constructor(text: string) { this.text = text; } } as any;
  globalThis.Audio = FakeAudio as any;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url) !== "/api/read-aloud") return new Response("{}", { status: 404 });
    return new Promise<Response>((answer) => requests.push({ signal: init?.signal as AbortSignal, body: JSON.parse(String(init?.body)), answer }));
  }) as typeof fetch;
  t.after(() => {
    Reflect.deleteProperty(window, "speechSynthesis");
    globalThis.fetch = saved.fetch;
    globalThis.Audio = saved.Audio;
    globalThis.SpeechSynthesisUtterance = saved.Utterance;
    window.localStorage.clear();
  });
  return { ...fake, requests };
}
const step = (run: () => void) => act(async () => { run(); await settled(); });
const listenState = () => [...host.querySelectorAll("[data-listen-state]")].map((element) => element.getAttribute("data-listen-state"));
const listenButton = (index = 0) => host.querySelectorAll<HTMLElement>("[data-listen-state] button")[index]!;

test("the bubble being read lights up, past lists, silent bubbles and file links that have no bubble", async (t) => {
  const page = fakePage(t);
  const text = "Choose one:\n\n- First\n- Second\n\n[report.pdf](library/report.pdf)\n\nThen tell me.";
  const entry = { kind: "bot", id: "m1", text, at: "2026-12-23T10:00:00.000Z", attachments: [], streaming: false, runId: null };
  const workspace = { workspaceRoot: "/workspace/bots/example", threadId: "main", openFile() {} };
  await step(() => root.render(h(WorkspaceFileContext, { value: workspace }, h(BotReplyRow, { entry, tight: false, threadId: "main" }))));
  const lit = () => [...host.querySelectorAll(".bubble")].map((element) => element.getAttribute("data-speech-paragraph"));
  assert.equal(splitBubbles(text).length, 3);
  assert.deepEqual(lit(), [null, null], "the file link has a card, not a bubble");

  await step(() => listenButton().click());
  await step(() => page.requests[0]!.answer(useBrowser()));
  const seen: Array<[string, Array<string | null>]> = [];
  while (page.speech.queue.length) {
    const utterance = page.speech.queue.shift();
    await step(() => utterance.onstart({}));
    seen.push([utterance.text, lit()]);
    await step(() => utterance.onend({}));
  }
  assert.deepEqual(seen, [
    ["Choose one:", ["active", null]],
    ["First\nSecond", ["active", null]],
    ["report.pdf", [null, null]],
    ["Then tell me.", [null, "active"]],
  ]);
  assert.deepEqual(lit(), [null, null]);
  assert.deepEqual(listenState(), ["idle"]);
});

test("T3 reading two bubbles as one paragraph lights up the bubble of the word", async (t) => {
  const page = fakePage(t);
  const entry = { kind: "bot", id: "m1", text: "One.\n\nTwo.", at: "2026-12-23T10:00:00.000Z", attachments: [], streaming: false, runId: null };
  await step(() => root.render(h(BotReplyRow, { entry, tight: false, threadId: "main" })));
  const lit = () => [...host.querySelectorAll(".bubble")].map((element) => element.getAttribute("data-speech-paragraph"));
  await step(() => listenButton().click());
  assert.deepEqual(page.requests[0]!.body, { text: "One.\n\nTwo." });
  await step(() => page.requests[0]!.answer(useT3({
    paragraphs: [{ start: 0, end: 2, text: "One. Two.", offset: 0 }],
    words: [{ start: 0, end: 1, text: "One.", offset: 0 }, { start: 1, end: 1.8, text: "Two.", offset: 6 }],
  })));
  const [audio] = FakeAudio.made;
  const seen: unknown[] = [];
  for (const time of [0.5, 1.5, 1.9]) {
    await step(() => { audio!.currentTime = time; audio!.dispatchEvent(new NativeEvent("timeupdate")); });
    seen.push(lit());
  }
  assert.deepEqual(seen, [["active", null], [null, "active"], [null, "active"]]);
  await step(() => listenButton().click());
  assert.deepEqual(lit(), [null, null]);
});

const one = { start: 0, end: 1, text: "One.", offset: 0 };
const two = { start: 2, end: 3, text: "Two.", offset: 6 };
for (const { name, text = "One.\n\nTwo.", words, paragraphs, times, expected } of [
  {
    name: "a short word skipped between two ticks still moves the highlight to its bubble",
    words: [one, { ...two, start: 1.1, end: 1.2 }],
    paragraphs: [{ start: 0, end: 3, text: "One. Two.", offset: 0 }],
    times: [0.9, 1.3],
    expected: [["active", null], [null, "active"]],
  },
  {
    name: "a gap between T3's paragraphs keeps the last word's bubble lit",
    words: [{ ...one, start: 0.2 }, two],
    paragraphs: [{ ...one, start: 0.2 }, two],
    times: [0.1, 0.5, 1.5, 2.5, 3.5],
    expected: [["active", null], ["active", null], ["active", null], [null, "active"], [null, "active"]],
  },
  {
    name: "a T3 paragraph that starts early never overrides the word being spoken",
    words: [one, two],
    paragraphs: [{ ...one, end: 0.8 }, { ...two, start: 0.8 }],
    times: [0.5, 0.9, 1.5, 2.5],
    expected: [["active", null], ["active", null], ["active", null], [null, "active"]],
  },
  {
    name: "a word without an offset leaves the bubble to T3's paragraph",
    text: "One two\n\nThree.",
    words: [{ ...one, text: "One" }, { start: 1, end: 2, text: "two", offset: 4 }, { start: 2, end: 3, text: "Three.", offset: 0 }],
    paragraphs: [{ start: 0, end: 2, text: "One two", offset: 0 }, { start: 2, end: 3, text: "Three.", offset: 9 }],
    times: [0.5, 1.5, 2.5],
    expected: [["active", null], ["active", null], [null, "active"]],
  },
]) {
  test(name, async (t) => {
    const page = fakePage(t);
    const entry = { kind: "bot", id: "m1", text, at: "2026-12-23T10:00:00.000Z", attachments: [], streaming: false, runId: null };
    await step(() => root.render(h(BotReplyRow, { entry, tight: false, threadId: "main" })));
    await step(() => listenButton().click());
    await step(() => page.requests[0]!.answer(useT3({ words, paragraphs })));
    const [audio] = FakeAudio.made;
    const seen: unknown[] = [];
    for (const time of times) {
      await step(() => { audio!.currentTime = time; audio!.dispatchEvent(new NativeEvent("timeupdate")); });
      seen.push([...host.querySelectorAll(".bubble")].map((element) => element.getAttribute("data-speech-paragraph")));
    }
    assert.deepEqual(seen, expected);
    await step(() => listenButton().click());
  });
}

test("ListenButton reads with the saved voice, speed and language, and keeps the browser's voice id from T3", async (t) => {
  const page = fakePage(t, [{ voiceURI: "us", lang: "en-US", default: true }, { voiceURI: "uk", lang: "en-GB", default: false }]);
  await step(() => root.render(h(ListenButton, { replyId: "r1", text: "Hello." })));
  // Saved after the button is drawn: it reads the settings of the moment.
  window.localStorage.setItem("bot.voice", JSON.stringify({ voice: "uk", rate: 1.5, lang: "en-GB", t3: false }));
  await step(() => listenButton().click());
  assert.deepEqual(page.requests[0]!.body, { text: "Hello." });
  await step(() => page.requests[0]!.answer(useBrowser()));
  const { voice, rate, lang } = page.spoken[0];
  assert.deepEqual([voice?.voiceURI, rate, lang], ["uk", 1.5, "en-GB"]);

  await step(() => listenButton().click());
  await step(() => listenButton().click());
  await step(() => page.requests[1]!.answer(useT3()));
  assert.equal(FakeAudio.made[0]!.playbackRate, 1.5, "T3's voice follows the speed too");

  // The caller's own choices win, and a saved British voice doesn't read Spanish.
  await step(() => root.render(h(ListenButton, { key: "es", replyId: "r2", text: "Hola.", lang: "es-ES", rate: 0.75 })));
  await step(() => listenButton().click());
  await step(() => page.requests[2]!.answer(useBrowser()));
  assert.deepEqual([page.spoken[1].voice, page.spoken[1].rate, page.spoken[1].lang], [undefined, 0.75, "es-ES"]);
});

test("a controlled ListenButton uses the saved Voice settings as well", async (t) => {
  fakePage(t, [{ voiceURI: "uk", lang: "en-GB", default: false }]);
  window.localStorage.setItem("bot.voice", JSON.stringify({ voice: "uk", rate: 1.5, lang: "en-GB", t3: false }));
  const fake = makeFakeSynth();
  const controller = createBundledTts({ speechSynthesis: fake.synth, createUtterance: fake.createUtterance });
  await step(() => root.render(h(ListenButton, { replyId: "r1", text: "Hello.", controller })));
  await step(() => listenButton().click());
  const { voice, rate, lang } = fake.spoken[0]!;
  assert.deepEqual([voice?.voiceURI, rate, lang], ["uk", 1.5, "en-GB"]);
});

/** Two controlled replies in a browser that has not listed its voices yet, with a British one saved. */
async function coldControlled(t: Parameters<typeof fakePage>[0]) {
  const page = fakePage(t);
  let listeners = 0;
  const { addEventListener, removeEventListener } = page.speech;
  page.speech.addEventListener = (...args: unknown[]) => { listeners++; addEventListener(...args); };
  page.speech.removeEventListener = (...args: unknown[]) => { listeners--; removeEventListener(...args); };
  window.localStorage.setItem("bot.voice", JSON.stringify({ voice: "uk", rate: 1, lang: "en-GB", t3: false }));
  const fake = makeFakeSynth();
  const controller = createBundledTts({ speechSynthesis: fake.synth, createUtterance: fake.createUtterance });
  const button = (replyId: string, props = {}) => h(ListenButton, { key: replyId, replyId, text: `This is ${replyId}.`, controller, ...props });
  await step(() => root.render(h("div", null, button("r1"), button("r2"))));
  const loadVoices = (then = () => {}) => step(() => {
    page.speech.voices = [{ voiceURI: "us", lang: "en-US", default: true }, { voiceURI: "uk", lang: "en-GB", default: false }];
    page.speech.dispatchEvent(new NativeEvent("voiceschanged"));
    then();
  });
  return { controller, button, loadVoices, listening: () => listeners, spoken: () => fake.spoken.map(({ text, voice }) => [text, voice?.voiceURI]) };
}

test("a controlled ListenButton waits for voices the browser lists late", async (t) => {
  const { controller, loadVoices, listening, spoken } = await coldControlled(t);
  await step(() => listenButton(0).click());
  assert.deepEqual(spoken(), [], "waits for the voices");
  assert.deepEqual(listenState(), ["loading", "idle"]);
  assert.equal(listenButton(0).getAttribute("aria-label"), "Loading audio\u2026");
  await loadVoices();
  assert.deepEqual(spoken(), [["This is r1.", "uk"]]);
  assert.deepEqual(listenState(), ["playing", "idle"]);
  assert.equal(listening(), 0);
  await step(() => listenButton(0).click());
  assert.equal(controller.getSnapshot().status, "paused", "the next click is an ordinary pause");
});

test("a controlled ListenButton reads anyway when no voices ever come", async (t) => {
  const { listening, spoken } = await coldControlled(t);
  await step(() => listenButton(0).click());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)); });
  assert.deepEqual(spoken(), [["This is r1.", undefined]]);
  assert.deepEqual(listenState(), ["playing", "idle"]);
  assert.equal(listening(), 0);
});

test("stopping a controlled read that waits for voices drops it", async (t) => {
  const { loadVoices, listening, spoken } = await coldControlled(t);
  await step(() => listenButton(0).click());
  assert.equal(listening(), 1);
  await step(() => listenButton(0).click());
  assert.deepEqual(listenState(), ["idle", "idle"]);
  assert.equal(listening(), 0, "the wait itself is dropped");
  await loadVoices();
  assert.deepEqual(spoken(), []);
});

test("another controlled Listen replaces the one that waits for voices", async (t) => {
  const { loadVoices, listening, spoken } = await coldControlled(t);
  await step(() => listenButton(0).click());
  await step(() => listenButton(1).click());
  assert.deepEqual(listenState(), ["idle", "loading"]);
  assert.equal(listening(), 1);
  await loadVoices();
  assert.deepEqual(spoken(), [["This is r2.", "uk"]], "only the last one asked for");
});

test("unmounting drops a controlled read that waits for voices", async (t) => {
  const { button, loadVoices, listening, spoken } = await coldControlled(t);
  await step(() => listenButton(0).click());
  await step(() => root.render(h("div", null, button("r2"))));
  assert.equal(listening(), 0);
  await loadVoices();
  assert.deepEqual(spoken(), []);
  assert.deepEqual(listenState(), ["idle"]);
});

test("a read the controller started meanwhile keeps the floor", async (t) => {
  const { controller, loadVoices, spoken } = await coldControlled(t);
  await step(() => listenButton(0).click());
  await step(() => controller.play("r2", "This is r2."));
  await loadVoices();
  assert.deepEqual(spoken(), [["This is r2.", undefined]]);
  assert.deepEqual(listenState(), ["idle", "playing"]);
});

test("a read the controller started and stopped meanwhile drops the one that waits for voices", async (t) => {
  const { controller, loadVoices, listening, spoken } = await coldControlled(t);
  for (const replyId of ["r1", "r2"]) {
    const before = spoken().length;
    await step(() => listenButton(0).click());
    assert.equal(listening(), 1);
    await step(() => controller.play(replyId, "Something else."));
    assert.equal(listening(), 0, `${replyId}: the wait is dropped at once`);
    await step(() => controller.stop());
    assert.deepEqual(listenState(), ["idle", "idle"]);
    assert.equal(spoken().length, before + 1, `${replyId}: only the controller's own read`);
  }
  // Both in one tick: React never renders the read in between.
  await step(() => listenButton(0).click());
  await step(() => { controller.play("r2", "Something else."); controller.stop(); });
  assert.equal(listening(), 0, "one tick is enough");
  assert.deepEqual(listenState(), ["idle", "idle"]);
  await loadVoices();
  assert.deepEqual(spoken(), Array(3).fill(["Something else.", undefined]), "the stale read never starts");
  assert.equal(controller.getSnapshot().status, "idle");
});

// The wait ends a few microtasks after `voiceschanged`. Whichever one the controller starts in, its own read wins.
for (const { name, replyId, stops } of [
  { name: "of the same reply", replyId: "r1", stops: false },
  { name: "of another reply", replyId: "r2", stops: false },
  { name: "of the same reply, stopped at once,", replyId: "r1", stops: true },
  { name: "of another reply, stopped at once,", replyId: "r2", stops: true },
]) {
  for (let microtasks = 0; microtasks <= 6; microtasks++) {
    test(`a controller read ${name} ${microtasks} microtasks after the voices come has the last word`, async (t) => {
      const { controller, loadVoices, listening, spoken } = await coldControlled(t);
      await step(() => listenButton(0).click());
      const playAfter = (left: number) => {
        if (left) return queueMicrotask(() => playAfter(left - 1));
        controller.play(replyId, "Something else.");
        if (stops) controller.stop();
      };
      await loadVoices(() => playAfter(microtasks));
      assert.deepEqual(spoken().at(-1), ["Something else.", undefined], "the waiting read never starts after it");
      const { status, activeId } = controller.getSnapshot();
      assert.deepEqual([status, activeId], stops ? ["idle", null] : ["playing", replyId]);
      assert.equal(listening(), 0);
    });
  }
}

test("stopping, switching reply and unmounting drop the request, and its late answer stays silent", async (t) => {
  const page = fakePage(t);
  const [r1, r2] = ["r1", "r2"].map((replyId) => h(ListenButton, { key: replyId, replyId, text: `This is ${replyId}.` }));
  await step(() => root.render(h("div", null, r1, r2)));

  await step(() => listenButton(0).click());
  assert.deepEqual(listenState(), ["loading", "idle"]);
  await step(() => listenButton(0).click());
  assert.equal(page.requests[0]!.signal?.aborted, true, "stop");
  assert.deepEqual(listenState(), ["idle", "idle"]);

  await step(() => listenButton(0).click());
  await step(() => listenButton(1).click());
  assert.equal(page.requests[1]!.signal?.aborted, true, "switch");
  assert.deepEqual(listenState(), ["idle", "loading"]);
  await step(() => page.requests[2]!.answer(useBrowser()));
  assert.deepEqual(page.speech.queue.map((utterance: any) => utterance.text), ["This is r2."]);

  // The two dropped requests answer now, one with audio: r2 keeps the floor.
  await step(() => { page.requests[0]!.answer(useBrowser()); page.requests[1]!.answer(useT3()); });
  assert.deepEqual(page.speech.queue.map((utterance: any) => utterance.text), ["This is r2."]);
  assert.equal(FakeAudio.made.length, 0);
  assert.deepEqual(listenState(), ["idle", "playing"]);

  await step(() => root.render(h("div", null, r1)));
  assert.equal(page.speech.queue.length, 0, "unmounting stops the voice");
  await step(() => listenButton(0).click());
  await step(() => root.render(null));
  assert.equal(page.requests[3]!.signal?.aborted, true, "unmount");
  await step(() => page.requests[3]!.answer(useT3()));
  assert.equal(FakeAudio.made.length, 0);
  assert.equal(page.spoken.length, 1);
});
