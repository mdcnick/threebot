import AppKit
import WebKit
#if SWIFT_PACKAGE
import ThreebotMacCore
#endif

/// The main window's page. WebKit never lets a press move the window, so an empty part of the
/// page's title strip hands its drag to the window here.
final class MainWebView: WKWebView {
    private static let world = WKContentWorld.world(name: "ThreebotWindow")
    /// The only site that may move the window.
    private var gateway: URL?
    private var press = WindowPress()
    private var pressEvent: NSEvent?
    private var releaseTimer: Timer?

    /// WebKit keeps its handlers alive, so it gets this one instead of the web view.
    private final class Handler: NSObject, WKScriptMessageHandlerWithReply {
        weak var view: MainWebView?

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                                   replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
            replyHandler(view?.answer(message) ?? false, nil)
        }
    }

    func enableWindowDrag() {
        let handler = Handler()
        handler.view = self
        configuration.userContentController.addScriptMessageHandler(handler, contentWorld: Self.world, name: WindowDrag.handlerName)
    }

    func windowDragScript(gateway: URL) -> WKUserScript {
        self.gateway = gateway
        return WKUserScript(source: WindowDrag.script(gateway: gateway), injectionTime: .atDocumentStart, forMainFrameOnly: true, in: Self.world)
    }

    override func mouseDown(with event: NSEvent) {
        stopWaitingForRelease()
        let point = convert(event.locationInWindow, from: nil)
        let age = ProcessInfo.processInfo.systemUptime - event.timestamp
        let at = (Date().timeIntervalSince1970 - age) * 1000
        if press.mouseDown(WindowPress.Point(x: point.x, y: point.y, clicks: event.clickCount, at: at)) { sendRelease() }
        pressEvent = event
        super.mouseDown(with: event)
    }

    override func mouseUp(with event: NSEvent) {
        stopWaitingForRelease()
        pressEvent = nil
        if press.mouseUp(at: event.timestamp) { super.mouseUp(with: event) }
    }

    /// Whether the window did what the page asked.
    private func answer(_ message: WKScriptMessage) -> Bool {
        let origin = message.frameInfo.securityOrigin
        // Popups share this handler, so check which page is asking.
        guard message.webView === self, message.frameInfo.isMainFrame, let gateway,
              WindowDrag.isGateway(scheme: origin.protocol, host: origin.host, port: origin.port, gateway: gateway),
              let window, window.isKeyWindow, window.attachedSheet == nil, !window.styleMask.contains(.fullScreen),
              let request = WindowDrag.Request(message: message.body) else { return false }
        switch request.action {
        case .drag:
            guard let event = pressEvent,
                  press.takeDrag(request, zoom: pageZoom, buttonDown: NSEvent.pressedMouseButtons & 1 == 1) else { return false }
            window.performDrag(with: event)
            waitForRelease()
            return true
        case .doubleClick:
            guard press.takeDoubleClick(request, zoom: pageZoom, at: ProcessInfo.processInfo.systemUptime) else { return false }
            switch TitleBarDoubleClick(setting: UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick")) {
            case .zoom: window.performZoom(nil)
            case .minimize: window.performMiniaturize(nil)
            case .nothing: break
            }
            return true
        }
    }

    // Closing the window or leaving it pauses the wait. The page can't get a press until the window is back.
    override func viewWillMove(toWindow newWindow: NSWindow?) {
        super.viewWillMove(toWindow: newWindow)
        stopWaitingForRelease()
        let center = NotificationCenter.default
        let pauses = [NSWindow.didResignKeyNotification, NSWindow.willCloseNotification]
        for name in pauses + [NSWindow.didBecomeKeyNotification] { center.removeObserver(self, name: name, object: window) }
        guard let newWindow else { return }
        for name in pauses { center.addObserver(self, selector: #selector(pauseReleaseWait(_:)), name: name, object: newWindow) }
        center.addObserver(self, selector: #selector(resumeReleaseWait(_:)), name: NSWindow.didBecomeKeyNotification, object: newWindow)
        if newWindow.isKeyWindow { waitForRelease() }
    }

    @objc private func pauseReleaseWait(_ notification: Notification) {
        stopWaitingForRelease()
    }

    @objc private func resumeReleaseWait(_ notification: Notification) {
        if window?.isKeyWindow == true { waitForRelease() }
    }

    /// performDrag returns at once and macOS may keep the mouse-up. Without one, WebKit reports the next
    /// press as a move, so the page gets a stand-in once the buttons are up.
    private func waitForRelease() {
        stopWaitingForRelease()
        guard press.owesRelease else { return }
        scheduleReleaseCheck(since: ProcessInfo.processInfo.systemUptime)
    }

    /// Each check schedules the next one, so there is never more than one timer to stop.
    private func scheduleReleaseCheck(since start: TimeInterval) {
        let waited = ProcessInfo.processInfo.systemUptime - start
        let timer = Timer(timeInterval: WindowPress.releaseInterval(waited: waited), repeats: false) { [weak self] _ in
            guard let self else { return }
            MainActor.assumeIsolated { self.checkRelease(since: start) }
        }
        releaseTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func checkRelease(since start: TimeInterval) {
        switch press.releaseStep(buttons: NSEvent.pressedMouseButtons, waited: ProcessInfo.processInfo.systemUptime - start) {
        case .wait: scheduleReleaseCheck(since: start)
        case .stop: stopWaitingForRelease()
        case .send:
            stopWaitingForRelease()
            if sendRelease() { press.sentRelease() }
        }
    }

    /// False when macOS can't make the event, so the real release still counts.
    @discardableResult
    private func sendRelease() -> Bool {
        guard let event = pressEvent, let release = NSEvent.mouseEvent(
            with: .leftMouseUp, location: event.locationInWindow, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: event.windowNumber,
            context: nil, eventNumber: event.eventNumber, clickCount: event.clickCount, pressure: 0
        ) else { return false }
        super.mouseUp(with: release)
        return true
    }

    private func stopWaitingForRelease() {
        releaseTimer?.invalidate()
        releaseTimer = nil
    }
}
