// Live dictation: the microphone streams to the gateway, which relays it to OpenAI with the saved
// key, and the text comes back while you speak. Protocol: we send 24 kHz mono PCM16 frames and
// {"type":"stop"}; the gateway sends {"type":"committed", item, previous},
// {"type":"delta"|"done", item, text}, {"type":"limit"} and
// {"type":"error", message}, then closes once the last phrase is written.

export const LIVE_RATE = 24_000;
/** A recording left on stops itself; the gateway enforces the same cap. */
export const MAX_LIVE_SECONDS = 5 * 60;

/** Linear resampling to 24 kHz and PCM16: speech needs nothing finer, and it runs on every frame. */
export function toPcm16(input: Float32Array, fromRate: number, toRate = LIVE_RATE): Int16Array<ArrayBuffer> {
  const length = Math.floor(input.length * toRate / fromRate);
  const out = new Int16Array(length);
  const step = fromRate / toRate;
  for (let i = 0; i < length; i++) {
    const position = i * step;
    const index = Math.floor(position);
    const next = Math.min(index + 1, input.length - 1);
    // `|| 0` turns a NaN sample into silence without spoiling its neighbour.
    const from = input[index] || 0, to = input[next] || 0;
    const clamped = Math.max(-1, Math.min(1, from + (to - from) * (position - index)));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

/** Phrases in the order they started; a phrase's final text replaces its running deltas. */
export function liveTranscript() {
  const order: string[] = [];
  const text = new Map<string, string>();
  const previous = new Map<string, string | null>();
  const remember = (item: string) => { if (!order.includes(item)) order.push(item); };
  return {
    committed(item: string, before: string | null) { remember(item); previous.set(item, before); },
    delta(item: string, piece: string) { remember(item); text.set(item, (text.get(item) ?? "") + piece); },
    done(item: string, full: string) { remember(item); text.set(item, full); },
    toString() {
      const sorted: string[] = [];
      const visited = new Set<string>();
      const visit = (item: string) => {
        if (visited.has(item)) return;
        visited.add(item);
        const before = previous.get(item);
        if (before) visit(before);
        sorted.push(item);
      };
      order.forEach(visit);
      return sorted.map(item => text.get(item)?.trim()).filter(Boolean).join(" ");
    },
  };
}

export type LiveDictation = { stop: () => void; cancel: () => void; readonly active?: boolean };

/**
 * After Stop, a connection that sends and receives nothing for this long is dead. It covers the 8 s the
 * gateway gives the last phrase (cloud-transcription.mts) and audio the system still holds on a slow uplink.
 */
const FINISH_WAIT_MS = 30_000;
const LOST_ENDING = "The connection dropped before the last words arrived.";

export async function startLiveDictation({ lang, onText, onError, onLimit, onEnd, signal }: {
  lang: string;
  onText: (text: string) => void;
  onError: (message: string) => void;
  onLimit: () => void;
  onEnd: () => void;
  signal?: AbortSignal;
}): Promise<LiveDictation> {
  const noop: LiveDictation = { stop() {}, cancel() {}, active: false };
  if (signal?.aborted) return noop;
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  if (signal?.aborted) {
    for (const track of stream.getTracks()) track.stop();
    return noop;
  }
  const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const context = new Context();
  const source = context.createMediaStreamSource(stream);
  // ScriptProcessor is deprecated but runs everywhere without a separate worklet file; 4096 frames is ~85 ms.
  const processor = context.createScriptProcessor(4096, 1, 1);
  const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/voice/cloud/live?lang=${encodeURIComponent(lang)}`);
  socket.binaryType = "arraybuffer";
  const transcript = liveTranscript();
  const early: ArrayBuffer[] = [];
  let ended = false;
  let stopped = false;
  let cancelled = false;
  let failed = false;
  let finishing: ReturnType<typeof setTimeout> | undefined;
  let settleStartup!: () => void;
  const startupSettled = new Promise<void>((resolve) => { settleStartup = resolve; });

  const releaseAudio = () => {
    processor.onaudioprocess = null;
    try { source.disconnect(); processor.disconnect(); } catch { /* already disconnected */ }
    for (const track of stream.getTracks()) track.stop();
    void context.close().catch(() => {});
  };
  const cleanupAbort = () => {
    signal?.removeEventListener("abort", abortStartup);
  };
  const end = () => {
    if (ended) return;
    ended = true;
    cleanupAbort();
    clearTimeout(limit);
    clearTimeout(finishing);
    releaseAudio();
    settleStartup();
    onEnd();
  };
  const cancel = () => {
    if (cancelled && ended) return;
    cancelled = true;
    stopped = true;
    early.length = 0;
    cleanupAbort();
    clearTimeout(limit);
    clearTimeout(finishing);
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    releaseAudio();
    try { socket.close(); } catch { /* already closed */ }
    end();
  };
  const abortStartup = () => {
    if (cancelled) return;
    cancelled = true;
    stopped = true;
    ended = true;
    early.length = 0;
    cleanupAbort();
    clearTimeout(limit);
    clearTimeout(finishing);
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    releaseAudio();
    try { socket.close(); } catch { /* already closed */ }
    settleStartup();
  };
  const askToFinish = () => {
    if (ended || cancelled || signal?.aborted) return;
    socket.send(JSON.stringify({ type: "stop" }));
    waitForClose();
  };
  const waitForClose = () => {
    clearTimeout(finishing);
    if (ended) return;
    let queued = socket.bufferedAmount;
    let quiet = 0;
    const check = () => {
      if (ended || cancelled || signal?.aborted) return;
      quiet = socket.bufferedAmount < queued ? 0 : quiet + 1_000; // Recorded audio may still be going out.
      queued = socket.bufferedAmount;
      if (quiet < FINISH_WAIT_MS) { finishing = setTimeout(check, 1_000); return; }
      if (!failed) onError(LOST_ENDING);
      cancel();
    };
    finishing = setTimeout(check, 1_000);
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(limit);
    releaseAudio();
    if (socket.readyState === WebSocket.OPEN) askToFinish();
    else if (socket.readyState === WebSocket.CONNECTING) { waitForClose(); socket.addEventListener("open", askToFinish, { once: true }); }
    else end();
  };

  signal?.addEventListener("abort", abortStartup, { once: true });

  processor.onaudioprocess = (event) => {
    if (stopped || cancelled || signal?.aborted) return;
    const pcm = toPcm16(event.inputBuffer.getChannelData(0), context.sampleRate).buffer;
    if (socket.readyState === WebSocket.OPEN) socket.send(pcm);
    else if (socket.readyState === WebSocket.CONNECTING) early.push(pcm);
  };
  source.connect(processor);
  // A ScriptProcessor only runs while connected to the output; it writes silence there.
  processor.connect(context.destination);

  socket.onopen = () => {
    if (cancelled || signal?.aborted) {
      early.length = 0;
      try { socket.close(); } catch { /* already closed */ }
      return;
    }
    for (const pcm of early.splice(0)) socket.send(pcm);
  };
  socket.onmessage = (message) => {
    if (cancelled || signal?.aborted) return;
    if (stopped) waitForClose();
    let event: { type?: string; item?: string; previous?: string | null; text?: string; message?: string };
    try { event = JSON.parse(String(message.data)); } catch { return; }
    if (event.type === "committed" && event.item) {
      transcript.committed(event.item, event.previous ?? null);
      const spoken = transcript.toString();
      if (spoken) onText(spoken);
    }
    else if (event.type === "delta" && event.item) { transcript.delta(event.item, event.text ?? ""); onText(transcript.toString()); }
    else if (event.type === "done" && event.item) { transcript.done(event.item, event.text ?? ""); onText(transcript.toString()); }
    else if (event.type === "limit") { if (!stopped) onLimit(); }
    else if (event.type === "error") { failed = true; onError(event.message ?? "Live dictation failed."); }
  };
  socket.onclose = (event) => {
    clearTimeout(limit);
    clearTimeout(finishing);
    if (cancelled || signal?.aborted) return;
    if (!failed && event.code !== 1000) onError(stopped ? LOST_ENDING : event.code === 1006 ? "Couldn't start live dictation. Check Settings › Beta." : `Live dictation stopped (${event.code}).`);
    end();
  };
  const limit = setTimeout(() => { if (cancelled || signal?.aborted) return; onLimit(); stop(); }, MAX_LIVE_SECONDS * 1000);
  if (context.state === "suspended") {
    await Promise.race([context.resume().catch(() => {}), startupSettled]);
  }
  if (cancelled || signal?.aborted) {
    abortStartup();
    return noop;
  }
  if (ended || socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) {
    end();
    return noop;
  }
  cleanupAbort();

  return {
    stop,
    cancel,
    get active() { return !ended && !cancelled; },
  };
}
