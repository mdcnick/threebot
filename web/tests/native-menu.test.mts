import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { installNativeMenuEvents, NATIVE_REMOTE_ACCESS_EVENT, NATIVE_SETTINGS_EVENT } from "../src/lib/nativeMenu.ts";

function setup() {
  const win = new EventTarget();
  const calls: string[] = [];
  const uninstall = installNativeMenuEvents(
    { openSettings: () => calls.push("settings"), openSettingsPane: (pane) => calls.push(`pane:${pane}`) },
    win as unknown as Window,
  );
  // What the Mac app evaluates: true when the page handled the event.
  const dispatch = (type: string) => !win.dispatchEvent(new Event(type, { cancelable: true }));
  return { win, calls, uninstall, dispatch };
}

test("Threebot > Settings... opens Settings and tells the Mac app it was handled", () => {
  const { calls, dispatch } = setup();
  assert.equal(dispatch(NATIVE_SETTINGS_EVENT), true);
  assert.deepEqual(calls, ["settings"]);
});

test("Open Remote Access still opens Settings on the access pane", () => {
  const { calls, dispatch } = setup();
  assert.equal(dispatch(NATIVE_REMOTE_ACCESS_EVENT), true);
  assert.deepEqual(calls, ["pane:access"]);
});

test("other events are left alone and uninstall removes both listeners", () => {
  const { calls, dispatch, uninstall } = setup();
  assert.equal(dispatch("threebot:something-else"), false);
  uninstall();
  assert.equal(dispatch(NATIVE_SETTINGS_EVENT), false);
  assert.equal(dispatch(NATIVE_REMOTE_ACCESS_EVENT), false);
  assert.deepEqual(calls, []);
});

test("the Mac app and the page agree on event names and the desktop flag", async () => {
  const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
  const [desktopShell, pairing, mainSource, shortcuts] = await Promise.all([
    read("../../macos/Sources/ThreebotMacCore/DesktopShell.swift"),
    read("../../macos/Sources/ThreebotMac/Pairing.swift"),
    read("../src/main.tsx"),
    read("../src/lib/shortcuts.ts"),
  ]);
  assert.match(desktopShell, new RegExp(`settingsEvent = "${NATIVE_SETTINGS_EVENT}"`));
  assert.match(pairing, new RegExp(`new Event\\('${NATIVE_REMOTE_ACCESS_EVENT}'`));
  assert.match(desktopShell, /flagName = "__threebotDesktop"/);
  assert.match(shortcuts, /__threebotDesktop === true/);
  // Installed outside the production-only service worker block, so `vite dev` in the Mac app works too.
  const install = mainSource.indexOf("installNativeMenuEvents(");
  assert.ok(install > 0, "main.tsx installs the native menu events");
  assert.ok(install < mainSource.indexOf('if ("serviceWorker" in navigator'), "installed before the service worker block");
});
