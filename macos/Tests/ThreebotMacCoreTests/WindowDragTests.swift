import AppKit
import Foundation
import JavaScriptCore
import XCTest
@testable import ThreebotMacCore

final class WindowDragTests: XCTestCase {
    /// A bare JavaScript context with just enough of a page to press on. Each element names the
    /// selector parts it matches; `text` stands in for the caret lookup finding text at the point.
    /// `accepts` is the app's answer, which waits in `answers` while `late` is set. `runTimers` lets queued timers fire.
    private func page(origin: String = "http://127.0.0.1:3780") -> JSContext {
        let context = JSContext()!
        context.exceptionHandler = { _, exception in
            XCTFail("JavaScript threw: \(exception?.toString() ?? "unknown")")
        }
        context.evaluateScript("""
        var sent = [], timers = [], accepts = true, late = false, answers = [], listeners = [], headers = [], text = false, selection = "None";
        function URL(text) { this.origin = /^([a-z]+:\\/\\/[^\\/]+)/.exec(text)[1]; }
        var Date = { now: function () { return 1000500; } }, performance = { now: function () { return 700; } };
        function setTimeout(callback) { timers.push(callback); }
        function runTimers() { timers.splice(0).forEach(function (callback) { callback(); }); }
        var document = {
          querySelectorAll: function () { return headers; },
          caretRangeFromPoint: function () { return text ? { startContainer: { nodeType: 3, parentElement: element([]) } } : null; },
          createRange: function () {
            return { selectNodeContents: function () {}, getClientRects: function () { return [{ left: 0, right: 1200, top: 0, bottom: 800 }]; } };
          }
        };
        var window = {
          innerWidth: 1200,
          location: { origin: \(DesktopShell.jsString(origin)) },
          webkit: { messageHandlers: { \(WindowDrag.handlerName): { postMessage: function (request) { sent.push(request); return late ? new Promise(function (answer) { answers.push(answer); }) : Promise.resolve(accepts); } } } },
          getSelection: function () { return { type: selection, removeAllRanges: function () { selection = "None"; } }; },
          addEventListener: function (type, listener, capture) { listeners.push({ type: type, listener: listener, capture: Boolean(capture) }); }
        };
        function element(matches, options) {
          options = options || {};
          var style = Object.assign({ cursor: "auto", touchAction: "auto", overflowX: "visible", overflowY: "visible", webkitUserSelect: "text" }, options.style);
          return {
            nodeType: 1, style: style,
            scrollHeight: options.scrollHeight || 0, clientHeight: 800, scrollWidth: 0, clientWidth: 1200,
            matches: function (selector) { return matches.some(function (part) { return selector.split(",").indexOf(part) >= 0; }); },
            getBoundingClientRect: function () { return options.box || { left: 0, right: 1200, top: 0, bottom: 800, width: 1200 }; }
          };
        }
        function getComputedStyle(element) { return element.style; }
        function fire(type, x, y, options) {
          var event = Object.assign({ isTrusted: true, button: 0, buttons: 1, ctrlKey: false, defaultPrevented: false, clientX: x, clientY: y, detail: 1, timeStamp: 650, path: [element([])] }, options);
          event.composedPath = function () { return event.path; };
          event.preventDefault = function () { event.defaultPrevented = true; };
          event.stopImmediatePropagation = function () { event.stopped = true; };
          [true, false].forEach(function (capture) {
            listeners.forEach(function (entry) { if (!event.stopped && entry.type === type && entry.capture === capture) entry.listener(event); });
          });
          return !event.stopped;
        }
        function drag(x, y, options) { fire("mousedown", x, y, options); fire("mousemove", x + 5, y, options); fire("mousemove", x + 9, y, options); fire("mouseup", x + 9, y, options); }
        """)
        context.evaluateScript(WindowDrag.script(gateway: URL(string: "http://127.0.0.1:3780/")!))
        return context
    }

    /// What the page asked the app for after running `script`, in order.
    private func requests(_ script: String) -> String {
        let context = page()
        context.evaluateScript(script)
        return context.evaluateScript("sent.map(function (request) { return request.action; }).join()")?.toString() ?? ""
    }

    // MARK: Page script

    func testEmptyStripAsksForOneDragPerPress() {
        XCTAssertEqual(requests("drag(400, 20)"), "drag")
        XCTAssertEqual(requests("drag(400, 20); drag(400, 45)"), "drag,drag")
    }

    func testClickNeverMovesTheWindow() {
        XCTAssertEqual(requests("fire('mousedown', 400, 20); fire('mousemove', 401, 21); fire('mouseup', 401, 21)"), "")
    }

    func testBelowTheStripIsThePages() {
        XCTAssertEqual(requests("drag(400, 52)"), "")
    }

    func testControlsKeepTheirPresses() {
        for control in ["button", "a", "input", "textarea", "select", "[role=tab]", "[role=separator]", "[draggable=true]"] {
            XCTAssertEqual(requests("drag(400, 20, { path: [element([]), element(['\(control)']), element([])] })"), "", control)
        }
        XCTAssertEqual(requests("drag(400, 20, { path: [element([], { style: { cursor: 'col-resize' } })] })"), "")
    }

    func testThePagesOwnDragsWin() {
        XCTAssertEqual(requests("drag(400, 20, { defaultPrevented: true })"), "")
        XCTAssertEqual(requests("drag(400, 20, { path: [element([]), element([], { style: { touchAction: 'none' } })] })"), "")
    }

    func testPopoverKeepsItsPressesButAFullWindowDialogHasATitleStrip() {
        XCTAssertEqual(requests("drag(400, 20, { path: [element(['[role=dialog]'], { box: { left: 300, right: 700, top: 8, bottom: 400, width: 400 } })] })"), "")
        XCTAssertEqual(requests("drag(400, 20, { path: [element(['[role=dialog]'])] })"), "drag")
    }

    func testScrollBarKeepsItsPresses() {
        let scroller = "{ path: [element([], { scrollHeight: 4000, style: { overflowY: 'auto' } })] }"
        XCTAssertEqual(requests("drag(1190, 20, \(scroller))"), "")
        XCTAssertEqual(requests("drag(400, 20, \(scroller))"), "drag")
    }

    func testTextBelowTheTitleBarCanBeSelected() {
        XCTAssertEqual(requests("text = true; drag(400, 40)"), "")
        XCTAssertEqual(requests("text = true; drag(400, 20)"), "drag")
    }

    func testTextScrolledUnderAHeaderDoesNotStopADrag() {
        XCTAssertEqual(requests("text = true; headers = [element([], { box: { left: 280, right: 880, top: 0, bottom: 60 } })]; drag(400, 40)"), "drag")
    }

    func testOnlyARealLeftPressCounts() {
        XCTAssertEqual(requests("drag(400, 20, { isTrusted: false })"), "")
        XCTAssertEqual(requests("fire('mousedown', 400, 20, { isTrusted: false }); fire('mousemove', 420, 20)"), "")
        XCTAssertEqual(requests("fire('dblclick', 400, 20, { isTrusted: false })"), "")
        XCTAssertEqual(requests("drag(400, 20, { button: 2 })"), "")
        XCTAssertEqual(requests("drag(400, 20, { ctrlKey: true })"), "")
        XCTAssertEqual(requests("fire('mousemove', 400, 20)"), "")
        XCTAssertEqual(requests("fire('mousedown', 400, 20); fire('mousemove', 420, 20, { buttons: 0 }); fire('mousemove', 440, 20)"), "")
    }

    func testARequestNamesItsPress() {
        let context = page()
        context.evaluateScript("fire('mousedown', 400, 20, { detail: 2 }); fire('mousemove', 409, 21)")
        // Pressed 50 ms before the page got to it.
        XCTAssertEqual(context.evaluateScript("JSON.stringify(sent)")?.toString(), #"[{"action":"drag","x":400,"y":20,"clicks":2,"at":1000450}]"#)
    }

    func testAnotherSitesSignInPageNeverAsks() {
        for origin in ["https://team.cloudflareaccess.com", "http://127.0.0.1:9999", "null"] {
            let context = page(origin: origin)
            context.evaluateScript("drag(400, 20); fire('dblclick', 400, 20)")
            XCTAssertEqual(context.evaluateScript("sent.length + listeners.length")?.toString(), "0", origin)
        }
    }

    // MARK: After the app answers

    /// Presses and moves, then lets the app's answer arrive before anything else happens.
    private func pressAndMove(in context: JSContext, accepts: Bool) {
        context.evaluateScript("accepts = \(accepts); selection = 'Range'; fire('mousedown', 400, 20); fire('mousemove', 409, 20)")
    }

    private func reaches(_ event: String, in context: JSContext) -> Bool {
        context.evaluateScript(event)?.toBool() ?? false
    }

    func testMovingTheWindowLeavesNoTextSelectedAndItsReleaseIsNotAClick() {
        let context = page()
        pressAndMove(in: context, accepts: true)
        XCTAssertEqual(context.evaluateScript("selection")?.toString(), "None")
        XCTAssertFalse(reaches("fire('mouseup', 409, 20); fire('click', 409, 20)", in: context))
        XCTAssertTrue(reaches("fire('mousedown', 400, 20); fire('mouseup', 400, 20); fire('click', 400, 20)", in: context))
    }

    func testARefusedDragLeavesTheSelectionAndTheClickAlone() {
        let context = page()
        pressAndMove(in: context, accepts: false)
        XCTAssertTrue(reaches("fire('mouseup', 409, 20); fire('click', 409, 20)", in: context))
        XCTAssertEqual(context.evaluateScript("selection")?.toString(), "Range")
        XCTAssertEqual(context.evaluateScript("sent.length")?.toString(), "1")
    }

    func testARefusedDoubleClickLeavesTheSelectionAlone() {
        let context = page()
        context.evaluateScript("accepts = false; selection = 'Range'; fire('dblclick', 400, 20)")
        XCTAssertEqual(context.evaluateScript("selection")?.toString(), "Range")
        context.evaluateScript("accepts = true; fire('dblclick', 400, 20)")
        XCTAssertEqual(context.evaluateScript("selection")?.toString(), "None")
    }

    func testKeyboardClickRightAfterADragStillWorks() {
        let context = page()
        pressAndMove(in: context, accepts: true)
        // The release brought no click. Space or Return on a button clicks with a detail of 0.
        XCTAssertTrue(reaches("fire('mouseup', 409, 20); fire('click', 0, 0, { detail: 0 })", in: context))
    }

    func testALateAnswerNeverTouchesANewerPress() {
        for first in ["fire('mousedown', 400, 20); fire('mousemove', 409, 20); fire('mouseup', 409, 20)", "fire('dblclick', 400, 20)"] {
            let context = page()
            context.evaluateScript("late = true; \(first)")
            // A newer press selects text, then the app's answer about the first one arrives.
            context.evaluateScript("fire('mousedown', 400, 300); selection = 'Range'")
            context.evaluateScript("answers[0](true)")
            XCTAssertEqual(context.evaluateScript("selection")?.toString(), "Range", first)
            XCTAssertTrue(reaches("fire('mouseup', 480, 300); fire('click', 480, 300)", in: context), first)
            XCTAssertEqual(context.evaluateScript("selection")?.toString(), "Range", first)
        }
    }

    func testClickSwallowingEndsWithTheReleaseOrTheNextInput() {
        for next in ["runTimers()", "fire('keydown', 0, 0)", "fire('mousedown', 400, 300)"] {
            let context = page()
            pressAndMove(in: context, accepts: true)
            XCTAssertTrue(reaches("fire('mouseup', 409, 20); \(next); fire('click', 400, 300)", in: context), next)
        }
    }

    func testDoubleClickOnlyInTheEmptyStrip() {
        XCTAssertEqual(requests("fire('dblclick', 400, 20)"), "doubleClick")
        XCTAssertEqual(requests("fire('dblclick', 400, 200)"), "")
        XCTAssertEqual(requests("fire('dblclick', 400, 20, { path: [element(['button'])] })"), "")
    }

    // MARK: Native check

    private func request(_ action: WindowDrag.Action = .drag, x: Double = 400, y: Double = 20, clicks: Int = 1, at: Double = 5000) -> WindowDrag.Request {
        WindowDrag.Request(message: ["action": action.rawValue, "x": x, "y": y, "clicks": clicks, "at": at] as [String: Any])!
    }

    private func pressed(x: Double = 400, y: Double = 20, clicks: Int = 1) -> WindowPress {
        var press = WindowPress()
        XCTAssertFalse(press.mouseDown(.init(x: x, y: y, clicks: clicks, at: 5000)))
        return press
    }

    func testMalformedRequestsAreIgnored() {
        XCTAssertNil(WindowDrag.Request(message: "drag"))
        XCTAssertNil(WindowDrag.Request(message: ["action": "drag"]))
        XCTAssertNil(WindowDrag.Request(message: ["action": "drag", "x": 1.0, "y": 1.0, "clicks": 1] as [String: Any]))
        XCTAssertNil(WindowDrag.Request(message: ["action": "close", "x": 1.0, "y": 1.0, "clicks": 1, "at": 1.0] as [String: Any]))
    }

    func testNoDragWithoutAHeldPress() {
        var press = WindowPress()
        XCTAssertFalse(press.takeDrag(request(), zoom: 1, buttonDown: true))
        press = pressed()
        XCTAssertFalse(press.takeDrag(request(), zoom: 1, buttonDown: false))
        XCTAssertTrue(press.mouseUp(at: 1))
        XCTAssertFalse(press.takeDrag(request(), zoom: 1, buttonDown: true))
    }

    func testALateRequestCannotMoveTheWindowWithALaterPress() {
        // Press A asked, but ended before the app heard about it. Press B is held on a button.
        let late = request(x: 400, y: 20)
        for later in [WindowPress.Point(x: 700, y: 20, clicks: 1, at: 5000), .init(x: 400, y: 40, clicks: 1, at: 5000), .init(x: 400, y: 20, clicks: 2, at: 5000)] {
            var press = pressed()
            XCTAssertTrue(press.mouseUp(at: 1))
            XCTAssertFalse(press.mouseDown(later))
            XCTAssertFalse(press.takeDrag(late, zoom: 1, buttonDown: true))
            // Press B itself is still good.
            XCTAssertTrue(press.takeDrag(request(x: later.x, y: later.y, clicks: later.clicks), zoom: 1, buttonDown: true))
        }
    }

    func testALateRequestIsRejectedEvenAtTheSamePoint() {
        var press = pressed()
        XCTAssertTrue(press.mouseUp(at: 1))
        XCTAssertFalse(press.mouseDown(.init(x: 400, y: 20, clicks: 1, at: 5150)))
        XCTAssertFalse(press.takeDrag(request(at: 5000), zoom: 1, buttonDown: true))
        // The page rounds its clocks to a millisecond or so.
        XCTAssertTrue(press.takeDrag(request(at: 5148), zoom: 1, buttonDown: true))
    }

    func testRequestsFollowPageZoomAndRounding() {
        var press = pressed(x: 600.4, y: 30.6)
        XCTAssertFalse(press.takeDrag(request(), zoom: 1, buttonDown: true))
        XCTAssertTrue(press.takeDrag(request(), zoom: 1.5, buttonDown: true))
    }

    func testAPressMovesTheWindowOnce() {
        var press = pressed()
        XCTAssertFalse(press.owesRelease)
        XCTAssertTrue(press.takeDrag(request(), zoom: 1, buttonDown: true))
        XCTAssertTrue(press.owesRelease)
        XCTAssertFalse(press.takeDrag(request(), zoom: 1, buttonDown: true))
    }

    func testThePageGetsExactlyOneRelease() {
        var press = pressed()
        XCTAssertTrue(press.takeDrag(request(), zoom: 1, buttonDown: true))
        // No stand-in was sent, or none could be made: the real release goes through.
        XCTAssertTrue(press.mouseUp(at: 1))
        XCTAssertFalse(press.owesRelease)

        press = pressed()
        XCTAssertTrue(press.takeDrag(request(), zoom: 1, buttonDown: true))
        press.sentRelease()
        XCTAssertFalse(press.owesRelease)
        XCTAssertFalse(press.mouseUp(at: 1))
        XCTAssertFalse(press.mouseDown(.init(x: 1, y: 1, clicks: 1, at: 6000)))
        XCTAssertTrue(press.mouseUp(at: 2))
    }

    func testANewPressFirstSendsTheReleaseStillOwed() {
        var press = pressed()
        XCTAssertTrue(press.takeDrag(request(), zoom: 1, buttonDown: true))
        XCTAssertTrue(press.mouseDown(.init(x: 700, y: 300, clicks: 1, at: 6000)))
        // Owed once. The new press is an ordinary one, and its own release goes through.
        XCTAssertFalse(press.owesRelease)
        XCTAssertTrue(press.mouseUp(at: 2))
    }

    func testTheReleaseWaitsForEveryButtonAndNotForever() {
        var press = pressed()
        XCTAssertEqual(press.releaseStep(buttons: 0, waited: 0), .stop)
        XCTAssertTrue(press.takeDrag(request(), zoom: 1, buttonDown: true))
        XCTAssertEqual(press.releaseStep(buttons: 1, waited: 30), .wait)
        // The right button went down during the drag and is still held.
        XCTAssertEqual(press.releaseStep(buttons: 2, waited: 30), .wait)
        XCTAssertEqual(press.releaseStep(buttons: 1, waited: 600), .stop)
        XCTAssertEqual(press.releaseStep(buttons: 0, waited: 900), .send)
        press.sentRelease()
        XCTAssertEqual(press.releaseStep(buttons: 0, waited: 0), .stop)
    }

    func testTheReleaseIsCheckedLessOftenAfterASecond() {
        for waited in [0, 0.5, 0.999] { XCTAssertEqual(WindowPress.releaseInterval(waited: waited), 1.0 / 60) }
        for waited in [1, 30, 599.0] { XCTAssertEqual(WindowPress.releaseInterval(waited: waited), 0.25) }
    }

    func testDoubleClickNeedsARecentRealOneAtThatPoint() {
        let ask = request(.doubleClick, clicks: 2)
        var press = pressed()
        XCTAssertTrue(press.mouseUp(at: 1))
        XCTAssertFalse(press.takeDoubleClick(ask, zoom: 1, at: 1))
        press = pressed(clicks: 2)
        XCTAssertFalse(press.takeDoubleClick(ask, zoom: 1, at: 1))
        XCTAssertTrue(press.mouseUp(at: 2))
        XCTAssertFalse(press.takeDoubleClick(ask, zoom: 1, at: 3))
        XCTAssertFalse(press.takeDoubleClick(request(.doubleClick, x: 700, clicks: 2), zoom: 1, at: 2.1))
        XCTAssertTrue(press.takeDoubleClick(ask, zoom: 1, at: 2.1))
        XCTAssertFalse(press.takeDoubleClick(ask, zoom: 1, at: 2.1))
    }

    func testOnlyTheGatewaysOriginCounts() {
        let remote = URL(string: "https://Bot.example.com/")!
        XCTAssertTrue(WindowDrag.isGateway(scheme: "https", host: "bot.example.com", port: 0, gateway: remote))
        XCTAssertTrue(WindowDrag.isGateway(scheme: "https", host: "bot.example.com", port: 443, gateway: remote))
        XCTAssertFalse(WindowDrag.isGateway(scheme: "http", host: "bot.example.com", port: 0, gateway: remote))
        XCTAssertFalse(WindowDrag.isGateway(scheme: "https", host: "team.cloudflareaccess.com", port: 0, gateway: remote))
        XCTAssertFalse(WindowDrag.isGateway(scheme: "https", host: "bot.example.com", port: 8443, gateway: remote))
        XCTAssertFalse(WindowDrag.isGateway(scheme: "", host: "", port: 0, gateway: remote))
        let local = URL(string: "http://[::1]:3780/")!
        XCTAssertTrue(WindowDrag.isGateway(scheme: "http", host: "::1", port: 3780, gateway: local))
        XCTAssertFalse(WindowDrag.isGateway(scheme: "http", host: "::1", port: 0, gateway: local))
    }

    func testDoubleClickSetting() {
        XCTAssertEqual(TitleBarDoubleClick(setting: nil), .zoom)
        XCTAssertEqual(TitleBarDoubleClick(setting: "Maximize"), .zoom)
        XCTAssertEqual(TitleBarDoubleClick(setting: "Fill"), .zoom)
        XCTAssertEqual(TitleBarDoubleClick(setting: "Minimize"), .minimize)
        XCTAssertEqual(TitleBarDoubleClick(setting: "None"), .nothing)
    }

    // MARK: Window content

    @MainActor
    func testTheWindowStillResizesAfterTheLoadingScreen() throws {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: true
        )
        window.isReleasedWhenClosed = false
        window.contentMinSize = NSSize(width: 360, height: 480)
        let content = try XCTUnwrap(window.contentView)

        // The loading screen in Pairing.swift.
        let label = NSTextField(labelWithString: "Starting")
        label.translatesAutoresizingMaskIntoConstraints = false
        let loading = NSView()
        loading.addSubview(label)
        NSLayoutConstraint.activate([label.centerXAnchor.constraint(equalTo: loading.centerXAnchor), label.centerYAnchor.constraint(equalTo: loading.centerYAnchor)])
        WindowContent.show(loading, in: window)
        window.layoutIfNeeded()

        let page = NSView()
        WindowContent.show(page, in: window)
        XCTAssertTrue(window.contentView === content)
        XCTAssertEqual(content.subviews, [page])
        XCTAssertEqual(page.autoresizingMask, [.width, .height])
        for size in [NSSize(width: 1400, height: 900), NSSize(width: 500, height: 600)] {
            window.setContentSize(size)
            window.layoutIfNeeded()
            XCTAssertEqual(content.frame.size, size)
            XCTAssertEqual(page.frame, NSRect(origin: .zero, size: size))
        }
    }
}
