import Foundation
import JavaScriptCore
import XCTest
@testable import ThreebotMacCore

final class DesktopShellTests: XCTestCase {
    /// A bare JavaScript context with just enough of a page: `window.location.origin`, a URL whose
    /// origin is its scheme and authority, and window events that report `preventDefault`.
    private func page(origin: String) -> JSContext {
        let context = JSContext()!
        context.exceptionHandler = { _, exception in
            XCTFail("JavaScript threw: \(exception?.toString() ?? "unknown")")
        }
        context.evaluateScript("""
        function URL(text) {
          var match = /^([a-z][a-z0-9+.-]*:\\/\\/[^\\/?#]+)/i.exec(String(text));
          if (!match) throw new TypeError("Invalid URL");
          this.origin = match[1].toLowerCase();
        }
        function Event(type, init) {
          this.type = type;
          this.cancelable = Boolean(init && init.cancelable);
          this.defaultPrevented = false;
        }
        Event.prototype.preventDefault = function () { if (this.cancelable) this.defaultPrevented = true; };
        var window = {
          location: { origin: \(DesktopShell.jsString(origin)) },
          listeners: {},
          addEventListener: function (type, listener) { (this.listeners[type] = this.listeners[type] || []).push(listener); },
          dispatchEvent: function (event) {
            (this.listeners[event.type] || []).forEach(function (listener) { listener(event); });
            return !event.defaultPrevented;
          }
        };
        """)
        return context
    }

    private func flag(in context: JSContext) -> Bool {
        context.evaluateScript("window.\(DesktopShell.flagName) === true")?.toBool() ?? false
    }

    // MARK: Desktop flag

    func testFlagMatchesTheNameShortcutsReads() {
        XCTAssertEqual(DesktopShell.flagName, "__threebotDesktop")
    }

    func testGatewayPageGetsTheFlag() {
        let context = page(origin: "http://127.0.0.1:3780")
        context.evaluateScript(DesktopShell.flagScript(gateway: URL(string: "http://127.0.0.1:3780/")!))
        XCTAssertTrue(flag(in: context))
    }

    func testRemoteGatewayPageGetsTheFlag() {
        let context = page(origin: "https://bot.example.com")
        context.evaluateScript(DesktopShell.flagScript(gateway: URL(string: "https://bot.example.com/")!))
        XCTAssertTrue(flag(in: context))
    }

    func testSignInPageFromAnotherSiteNeverSeesTheFlag() {
        let context = page(origin: "https://team.cloudflareaccess.com")
        context.evaluateScript(DesktopShell.flagScript(gateway: URL(string: "https://bot.example.com/")!))
        XCTAssertFalse(flag(in: context))
        XCTAssertTrue(context.evaluateScript("!('\(DesktopShell.flagName)' in window)")?.toBool() ?? false)
    }

    func testAnotherPortIsAnotherSite() {
        let context = page(origin: "http://127.0.0.1:9999")
        context.evaluateScript(DesktopShell.flagScript(gateway: URL(string: "http://127.0.0.1:3780/")!))
        XCTAssertFalse(flag(in: context))
    }

    func testFlagCannotBeOverwrittenButCanBeRemoved() {
        let context = page(origin: "http://127.0.0.1:3780")
        context.evaluateScript(DesktopShell.flagScript(gateway: URL(string: "http://127.0.0.1:3780/")!))
        context.evaluateScript("window.\(DesktopShell.flagName) = false")
        XCTAssertTrue(flag(in: context))
        XCTAssertTrue(context.evaluateScript("delete window.\(DesktopShell.flagName)")?.toBool() ?? false)
        XCTAssertFalse(flag(in: context))
    }

    func testUnparsableGatewayLeavesThePageAlone() {
        let context = page(origin: "http://127.0.0.1:3780")
        // The script catches the URL error itself; the context's handler fails the test on any throw.
        context.evaluateScript(DesktopShell.flagScript(gateway: URL(string: "relative/path")!))
        XCTAssertFalse(flag(in: context))
    }

    // MARK: Settings menu

    func testSettingsScriptIsHandledOnlyWhenThePageCancelsIt() {
        let context = page(origin: "http://127.0.0.1:3780")
        XCTAssertFalse(context.evaluateScript(DesktopShell.openSettingsScript)?.toBool() ?? true)
        context.evaluateScript("""
        window.addEventListener(\(DesktopShell.jsString(DesktopShell.settingsEvent)), function (event) { event.preventDefault(); });
        """)
        XCTAssertTrue(context.evaluateScript(DesktopShell.openSettingsScript)?.toBool() ?? false)
    }

    func testSettingsEventMatchesTheWebListener() {
        XCTAssertEqual(DesktopShell.settingsEvent, "threebot:settings")
    }

    // MARK: String literals

    func testStringLiteralRoundTripsAwkwardText() {
        let text = "a\"b\\c'd</script>\n\u{2028}e"
        let context = JSContext()!
        XCTAssertEqual(context.evaluateScript(DesktopShell.jsString(text))?.toString(), text)
        XCTAssertNil(context.exception)
    }
}
