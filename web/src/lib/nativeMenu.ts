/**
 * Events the native Mac app menu dispatches on the page's window (macos/Sources/ThreebotMac).
 * A DOM event grants no access to native code; the listener cancels the event so the app knows
 * the page handled it.
 */
export const NATIVE_SETTINGS_EVENT = "threebot:settings";
export const NATIVE_REMOTE_ACCESS_EVENT = "threebot:remote-access";

export type NativeMenuActions = {
  /** Threebot > Settings... (Cmd+,): opens Settings like the page's own Cmd+, shortcut. */
  openSettings: () => void;
  /** Threebot > Pair iPhone > Open Remote Access: opens Settings on one pane. */
  openSettingsPane: (pane: string) => void;
};

export function installNativeMenuEvents(
  actions: NativeMenuActions,
  win: Pick<Window, "addEventListener" | "removeEventListener"> = window,
): () => void {
  const onSettings = (event: Event) => {
    event.preventDefault();
    actions.openSettings();
  };
  const onRemoteAccess = (event: Event) => {
    event.preventDefault();
    actions.openSettingsPane("access");
  };
  win.addEventListener(NATIVE_SETTINGS_EVENT, onSettings);
  win.addEventListener(NATIVE_REMOTE_ACCESS_EVENT, onRemoteAccess);
  return () => {
    win.removeEventListener(NATIVE_SETTINGS_EVENT, onSettings);
    win.removeEventListener(NATIVE_REMOTE_ACCESS_EVENT, onRemoteAccess);
  };
}
