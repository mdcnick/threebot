import Foundation

/// What the Mac app tells its page, with no UI here so `swift test` checks it.
public enum DesktopShell {
    /// The window property web/src/lib/shortcuts.ts reads to treat the page as a desktop app window.
    public static let flagName = "__threebotDesktop"
    /// The window event web/src/lib/nativeMenu.ts answers by opening Settings.
    public static let settingsEvent = "threebot:settings"

    /// Marks the gateway's own page as the Mac app window, so its keyboard shortcuts work as in the
    /// installed web app. The flag grants nothing; a sign-in page from another site (Cloudflare
    /// Access, Google) during sign-in still never sees it. The browser's own URL parser compares the
    /// origins, so IPv6 brackets, letter case and default ports match exactly as `location.origin` does.
    public static func flagScript(gateway: URL) -> String {
        """
        (() => {
          try {
            if (window.location.origin !== new URL(\(jsString(gateway.absoluteString))).origin) return;
            Object.defineProperty(window, \(jsString(flagName)), { value: true, configurable: true });
          } catch {}
        })();
        """
    }

    /// Asks the page to open Settings. It evaluates to true when the page handled it, because the
    /// page's listener cancels the event.
    public static let openSettingsScript = "!window.dispatchEvent(new Event(\(jsString(settingsEvent)), { cancelable: true }))"

    /// A JavaScript string literal for any text: JSON's escaping, which JavaScript reads the same way.
    static func jsString(_ value: String) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        guard let data = try? encoder.encode(value), let literal = String(data: data, encoding: .utf8) else { return "\"\"" }
        return literal
    }
}
