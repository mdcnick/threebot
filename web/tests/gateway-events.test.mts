import assert from "node:assert/strict";
import { test } from "node:test";
import { startGatewayEvents } from "../src/store/events.ts";

test("a first connection that only came after a failed one catches up like any reconnect", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sources: FakeEventSource[] = [];
  class FakeEventSource {
    listeners = new Map<string, () => void>();
    onerror: (() => void) | null = null;
    constructor() { sources.push(this); }
    addEventListener(type: string, listener: () => void) { this.listeners.set(type, listener); }
    close() {}
  }
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  let caughtUp = 0;
  const ignore = () => {};
  startGatewayEvents({ onBots: ignore, onRooms: ignore, onMachines: ignore, onMcp: ignore, onReconnect: () => { caughtUp++; } });

  // The app opened from its saved copy while the gateway was down: that copy is all it has.
  sources[0].onerror!();
  t.mock.timers.tick(1_000);
  sources[1].listeners.get("hello")!();
  assert.equal(caughtUp, 1);
});

test("launching genuinely offline still catches up once connectivity returns", async (t) => {
  const eventsUrl = new URL("../src/store/events.ts?offline-launch", import.meta.url).href;
  const { startGatewayEvents: startFresh, resumeGatewayEvents: resumeFresh } = await import(eventsUrl) as typeof import("../src/store/events.ts");
  const sources: FakeEventSource[] = [];
  class FakeEventSource {
    listeners = new Map<string, () => void>();
    onerror: (() => void) | null = null;
    constructor() { sources.push(this); }
    addEventListener(type: string, listener: () => void) { this.listeners.set(type, listener); }
    close() {}
  }
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let online = false;
  Object.defineProperty(globalThis, "navigator", { configurable: true, get: () => ({ onLine: online }) });
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  t.after(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete (globalThis as Record<string, unknown>).navigator;
  });
  let caughtUp = 0;
  const ignore = () => {};
  startFresh({ onBots: ignore, onRooms: ignore, onMachines: ignore, onMcp: ignore, onReconnect: () => { caughtUp++; } });
  assert.equal(sources.length, 0, "does not open EventSource while navigator.onLine is false");

  online = true;
  resumeFresh();
  assert.equal(sources.length, 1);
  sources[0].listeners.get("hello")!();
  assert.equal(caughtUp, 1);
});
