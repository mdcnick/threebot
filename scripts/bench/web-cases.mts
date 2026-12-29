// The web app's heavy paths, each run against the real modules and store of the version under test.
import { bot, roster, transcript, type Item } from "./fixtures.mts";
import type { Case } from "./worker.mts";

/** The browser globals the store reads while it loads, and a frame clock the cases never need. */
function browser() {
  const target = { addEventListener() {}, removeEventListener() {} };
  Object.assign(globalThis, {
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: new URL("http://bench.test"),
    window: { ...target, setInterval() {}, clearInterval() {}, setTimeout: () => 0, clearTimeout() {}, matchMedia: () => ({ matches: false, ...target }) },
    document: { ...target, visibilityState: "visible", querySelector: () => null },
    matchMedia: () => ({ matches: false, ...target }),
    history: { state: null, replaceState() {}, pushState() {} },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  });
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

export async function webCases(load: () => Promise<any>): Promise<Case[]> {
  browser();
  const app = await load();
  const { t3, api, useApp } = app;
  const streams = new Map<string, (it: unknown) => void>();
  t3.onState = () => () => {};
  t3.onReconnect = () => () => {};
  t3.connect = () => {};
  t3.call = async () => ({ providers: [], threads: [] });
  t3.stream = (tag: string, payload: { threadId?: string }, receive: (it: unknown) => void) => {
    streams.set(payload.threadId ? `${tag}:${payload.threadId}` : tag, receive);
    return { cancel() {}, done: new Promise(() => {}), live: () => true };
  };
  globalThis.fetch = (async () => Response.json([])) as typeof fetch;
  // The gateway answers as soon as it is asked: what is counted is how many reads a burst of events costs.
  const reads = { bots: 0 };
  const cases: Case[] = [];
  const { bots: rosterBots } = roster(20, 20);
  const slow = async (value: unknown) => { reads.bots++; await new Promise((resolve) => setTimeout(resolve, 2)); return value; };
  Object.assign(api, {
    session: async () => ({ authenticated: true }), config: async () => ({}), settings: async () => ({}), threadPreviews: async () => ({}),
    bots: () => slow(rosterBots), botIdentities: () => slow([]),
  });
  const events = new Map<string, () => void>();
  globalThis.EventSource = class { addEventListener(type: string, listener: () => void) { events.set(type, listener); } close() {} } as unknown as typeof EventSource;
  await app.boot();
  app.subscribeShell();
  await settle();

  for (const count of [10_000, 16_000]) {
    const mega = transcript(count);
    const runs = Object.values(mega.runs);
    const ctx = (tools: boolean) => ({ bot, botsByThread: new Map([[bot.mainThreadId, bot]]), tasks: [], requests: mega.requests, readImages: !tools, threadId: mega.threadId, localEnvironmentId: "local", ...(tools ? { toolCallSummary: app.toToolCallSummary } : {}) });
    let text = mega.lastReply.text as string;
    const nextItems = () => {
      text += " word";
      return { ...mega.items, [mega.lastReply.id]: { ...mega.lastReply, text } };
    };
    const activeRun = runs.at(-1);
    for (const tools of [false, true]) {
      let previous: any[] = [];
      cases.push({
        name: `chat frame, ${count / 1000}k items, tool rows ${tools ? "on" : "off"}`,
        run() {
          // What Chat works out again for each streamed frame.
          const loaded: Item[] = Object.values(nextItems());
          const items = app.withoutRolledBack(app.supplementSubagents(loaded, Object.values(mega.subagents), mega.threadId, app.loadedRunFloor(loaded, mega.runs, true)), mega.runs);
          previous = app.stableEntries(previous, app.buildEntries(items, ctx(tools)));
          app.describeActivity({ items, run: activeRun, toolDetails: tools });
          app.detectEmptyTurnFromTranscript(runs, items);
        },
      });
    }
    cases.push({
      name: `pending cards, ${count / 1000}k items`,
      prepare: () => ({ items: nextItems(), requests: mega.requests }),
      run: (data) => { app.pendingThreadEntriesFor(data, bot, mega.threadId); },
    });
    cases.push({
      name: `library search, ${count / 1000}k items`,
      run() { app.filterLibraryEntries(app.conversationLibrary(Object.values(mega.items), { workspaceRoot: bot.workspaceRoot, threadId: mega.threadId }), "Links"); },
    });
    cases.push({
      name: `older page merge, ${count / 1000}k items`,
      prepare() {
        const rows = Object.values(mega.items);
        const older = rows.slice(0, 200);
        useApp.setState({ threadData: { [mega.threadId]: { items: Object.fromEntries(rows.slice(200).map((item) => [item.id, item])), runs: mega.runs, requests: mega.requests, subagents: {}, loaded: true, hasMoreHistory: true, historyCursor: "older" } } });
        globalThis.fetch = (async () => Response.json({ items: older.map((item) => ({ item })), hasMoreHistory: false, nextCursor: null })) as typeof fetch;
      },
      run: () => app.loadOlderMessages(mega.threadId),
    });
  }

  for (const [bots, threads] of [[20, 500], [80, 3_000]]) {
    const { bots: list, shells } = roster(bots, threads);
    const byId = Object.fromEntries(shells.map((shell) => [shell.id, shell]));
    let revision = 0;
    const ready = async () => {
      useApp.setState({ bots: Object.fromEntries(list.map((entry) => [entry.slug, entry])), threads: byId, archivedThreads: {}, projects: {} });
      return streams.get("orchestration.subscribeShell")!;
    };
    cases.push({
      name: `reconnect shell snapshot, ${bots} Bots, ${threads} threads`,
      prepare: ready,
      run: (receive) => { receive({ kind: "snapshot", snapshot: { projects: [], threads: shells } }); },
    });
    cases.push({
      name: `100 shell updates, ${bots} Bots, ${threads} threads`,
      prepare: ready,
      run(receive) {
        for (let i = 0; i < 100; i++) receive({ kind: "thread.updated", thread: { ...shells[i % shells.length], updatedAt: new Date(1.8e12 + revision++).toISOString() } });
      },
    });
  }

  cases.push({
    name: "burst of 10 Bot events (gateway reads)", unit: "reads",
    prepare() { reads.bots = 0; },
    async run() {
      for (let i = 0; i < 10; i++) events.get("bots")!();
      for (let seen = -1; seen !== reads.bots;) {
        seen = reads.bots;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return reads.bots;
    },
  });
  return cases;
}
