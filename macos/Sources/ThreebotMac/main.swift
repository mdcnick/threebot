import AppKit
import UserNotifications
import WebKit
#if SWIFT_PACKAGE
import ThreebotCore
import ThreebotMacCore
#endif

/// An IPv6 host without URL brackets, so `[::1]` and `::1` compare equal.
func unbracketed(_ host: String) -> String {
    host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
}

/// The gateway address from THREEBOT_HOME/.env (default ~/.threebot), the file `threebot up` writes.
func gatewayURL() -> URL {
    let environment = ProcessInfo.processInfo.environment
    let home = environment["THREEBOT_HOME"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }
        ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".threebot")
    var settings: [String: String] = [:]
    let text = (try? String(contentsOf: home.appendingPathComponent(".env"), encoding: .utf8)) ?? ""
    for line in text.split(whereSeparator: \.isNewline) {
        let parts = line.split(separator: "=", maxSplits: 1)
        guard parts.count == 2 else { continue }
        let key = parts[0].trimmingCharacters(in: .whitespaces)
        var value = parts[1].trimmingCharacters(in: .whitespaces)
        if value.count >= 2, let first = value.first, first == "\"" || first == "'", value.last == first {
            value = String(value.dropFirst().dropLast())
        }
        settings[key] = value
    }
    let port = settings["PORT"].flatMap { Int($0) }.flatMap { (1...65535).contains($0) ? $0 : nil } ?? 3780
    // A wildcard or loopback listener is reached on 127.0.0.1; a specific address is used as is.
    var host = unbracketed(settings["HOST"] ?? "")
    if ["", "0.0.0.0", "::", "localhost", "127.0.0.1"].contains(host) { host = "127.0.0.1" }
    var components = URLComponents()
    components.scheme = "http"
    components.host = host.contains(":") ? "[\(host)]" : host
    components.port = port
    components.path = "/"
    return components.url ?? URL(string: "http://127.0.0.1:3780/")!
}

/// WebKit in an app view refuses notification permission and has no Push API, so the page's
/// notifications go to macOS through this script. Only Notification and the service worker's
/// showNotification are replaced; nothing else reaches native code.
private let notificationScript = """
(() => {
  const bridge = window.webkit.messageHandlers.threebotNotifications;
  let permission = "__PERMISSION__";
  const shown = new Map();
  const page = Date.now().toString(36);
  let next = 0;
  class NativeNotification extends EventTarget {
    constructor(title, options = {}) {
      super();
      this.title = String(title);
      this.body = String(options.body ?? "");
      this.tag = String(options.tag ?? "");
      this.data = options.data ?? null;
      this.onclick = this.onclose = this.onerror = this.onshow = null;
      this.id = page + "-" + (++next);
      if (permission !== "granted") { setTimeout(() => this.dispatchEvent(new Event("error"))); return; }
      // Keep any earlier same-tag entry until native promotes or cancels the replacement, so
      // clicking the visible earlier notice still fires onclick and cancelled pending ids are dropped.
      shown.set(this.id, this);
      const url = typeof this.data?.url === "string" ? this.data.url : "";
      const icon = typeof options.icon === "string" ? options.icon : "";
      bridge.postMessage({ action: "show", id: this.id, title: this.title, body: this.body, tag: this.tag, url, icon });
    }
    static get permission() { return permission; }
    static async requestPermission(callback) {
      permission = await bridge.postMessage({ action: "permission" });
      callback?.(permission);
      return permission;
    }
    close() {
      shown.delete(this.id);
      bridge.postMessage({ action: "close", id: this.id });
    }
    dispatchEvent(event) {
      const handler = this["on" + event.type];
      if (typeof handler === "function") handler.call(this, event);
      return super.dispatchEvent(event);
    }
  }
  Object.defineProperty(window, "Notification", { value: NativeNotification, configurable: true, writable: true });
  if (window.ServiceWorkerRegistration) {
    ServiceWorkerRegistration.prototype.showNotification = async function (title, options) {
      new NativeNotification(title, options).fromWorker = true;
    };
    // The page closes an answered request's notice by tag; these are the ones macOS shows.
    ServiceWorkerRegistration.prototype.getNotifications = async function (filter = {}) {
      return [...shown.values()].filter((notification) => !filter.tag || notification.tag === filter.tag);
    };
  }
  window.__threebotNotifications = {
    // false: the app opens the notification's URL itself, as the service worker would.
    clicked(id) {
      const notification = shown.get(id);
      if (!notification) return false;
      shown.delete(id);
      if (notification.fromWorker) return false;
      notification.dispatchEvent(new Event("click"));
      return true;
    },
    drop(ids) {
      if (!Array.isArray(ids)) return;
      for (const id of ids) shown.delete(id);
    },
    setPermission(value) { permission = value; },
  };
})();
"""

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate,
    WKScriptMessageHandlerWithReply, UNUserNotificationCenterDelegate, NSWindowDelegate {
    var gateway = gatewayURL()
    var gatewayReady = false
    var pendingNotificationClick: (id: String, path: String, originHash: String?)?
    let host = LocalHost()
    var remote: GatewayOrigin?
    var statusItem: NSStatusItem?
    /// The status item's menu, opened by a right click; a left click opens quick compose.
    var statusMenu: NSMenu?
    var quickCompose: QuickComposeController?
    /// The Bots waiting for the person, and how many of them the menu bar icon says.
    var unread = QuickComposeUnread()
    var shownUnread = 0
    var unreadDelay: Task<Void, Never>?
    var pageObservations: [NSKeyValueObservation] = []
    let hotKey = GlobalHotKey()
    /// The shortcut macOS accepted, nil when it is off or was refused.
    var activeShortcut: QuickComposeHotKey?
    /// Stop Hosting on This Mac ended the local gateway; nothing may be sent to it until a launch.
    var hostingStopped = false
    var busy = false
    var signingIn = false

    func applicationWillTerminate(_ notification: Notification) {
        endMenuBarWork()
        host.stop()
    }
    private var notificationPermission = "default"
    // Set once macOS has answered for notifications; until then the page keeps WebKit's own Notification.
    private var notificationScriptEnabled = false
    // Which page notice owns each macOS request while avatars load; a reused tag replaces the earlier one.
    var notificationTracker = NotificationTracker()
    // Avatar loads by page notification id, with the generation and a text-only flush fallback.
    var avatarLoads: [String: (generation: UInt64, task: Task<Void, Never>, flushTextOnly: @MainActor () -> Void)] = [:]
    let notificationAvatars = NotificationAvatars()
    var window: NSWindow!
    var webView: MainWebView!
    var popupViews: [ObjectIdentifier: WKWebView] = [:]
    var documentWindows: [NSWindow] = []
    private var downloads: [ObjectIdentifier: WKDownload] = [:]
    private var downloadDestinations: [ObjectIdentifier: (temporary: URL, chosen: URL)] = [:]
    private var userNavigation = false
    /// Whether the main page's latest load is the same page again or a new one.
    var mainLoad = QuickComposeMainLoad()
    private var showingLoadError = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        createMenus()
        installStatusItem()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        // The Connect Apps popup must start from a user gesture.
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        webView = MainWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.enableWindowDrag()
        installUserScripts()

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Threebot"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        window.contentMinSize = NSSize(width: 360, height: 480)
        window.collectionBehavior = [.fullScreenPrimary]
        window.isReleasedWhenClosed = false
        show(webView)
        if !window.setFrameUsingName("ThreebotMainWindow") {
            window.center()
        }
        window.setFrameAutosaveName("ThreebotMainWindow")
        watchPageForMenuBar()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        // UserNotifications needs an app bundle; a bare `swift run` binary loads without it.
        guard Bundle.main.bundleIdentifier != nil else {
            Task { await startup() }
            return
        }
        UNUserNotificationCenter.current().delegate = self
        notificationAvatars.removeStaleAttachments()
        webView.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "threebotNotifications")
        Task {
            await refreshNotificationPermission()
            await startup()
        }
    }

    /// Shows one view in the main window.
    func show(_ view: NSView) {
        WindowContent.show(view, in: window)
        if view === webView { window.makeFirstResponder(view) }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        guard webView.url != nil else { return }
        // The page checks for a new version when it becomes visible, but an app window that stays
        // open behind other apps never does, so it would keep running an old build indefinitely.
        webView.evaluateJavaScript("navigator.serviceWorker?.getRegistration().then((r) => r?.update()).catch(() => {}); 0")
        // The user may have changed Threebot's notifications in System Settings.
        guard Bundle.main.bundleIdentifier != nil else { return }
        Task { await refreshNotificationPermission() }
    }

    private func refreshNotificationPermission() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        switch settings.authorizationStatus {
        case .authorized, .provisional: applyNotificationPermission("granted")
        case .denied: applyNotificationPermission("denied")
        default: applyNotificationPermission("default")
        }
    }

    private func applyNotificationPermission(_ permission: String) {
        if permission != notificationPermission || !notificationScriptEnabled {
            notificationPermission = permission
            notificationScriptEnabled = true
            installUserScripts()
        }
        webView.evaluateJavaScript("window.__threebotNotifications?.setPermission(\"\(permission)\")")
    }

    /// Replaces every page script at once, so a notification permission change or a server switch
    /// never drops the desktop flag. Also runs for a bare `swift run` binary, which has no notifications.
    func installUserScripts() {
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        controller.addUserScript(webView.windowDragScript(gateway: gateway))
        controller.addUserScript(WKUserScript(source: DesktopShell.flagScript(gateway: gateway), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        guard notificationScriptEnabled else { return }
        let source = notificationScript.replacingOccurrences(of: "__PERMISSION__", with: notificationPermission)
        controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, message.webView === webView,
              origin.protocol == gateway.scheme, unbracketed(origin.host) == unbracketed(gateway.host ?? ""),
              // WebKit reports the scheme's default port as 0.
              (origin.port == 0 ? (origin.protocol == "https" ? 443 : 80) : origin.port) == (gateway.port ?? (gateway.scheme == "https" ? 443 : 80)),
              let body = message.body as? [String: Any], let action = body["action"] as? String else {
            replyHandler(nil, "Not allowed")
            return
        }
        let center = UNUserNotificationCenter.current()
        switch action {
        case "permission":
            Task {
                let granted = (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
                applyNotificationPermission(granted ? "granted" : "denied")
                replyHandler(notificationPermission, nil)
            }
        case "show":
            guard let id = body["id"] as? String, let title = body["title"] as? String else {
                replyHandler(nil, "Missing notification")
                return
            }
            let url = body["url"] as? String ?? ""
            let tag = body["tag"] as? String ?? ""
            let route = NotificationParity.route(fromURL: url)
            let display = NotificationParity.splitTitle(title, isRoom: route.room != nil)
            let avatar = NotificationParity.avatarTarget(icon: body["icon"] as? String ?? "", gateway: gateway) { isSameOrigin($0) }
            let content = UNMutableNotificationContent()
            content.title = display.title
            content.subtitle = display.subtitle
            content.body = body["body"] as? String ?? ""
            content.sound = .default
            content.threadIdentifier = NotificationParity.threadIdentifier(url: url, tag: tag, avatarSlug: avatar?.slug)
            let originHash = NotificationParity.originHash(for: gateway)
            var userInfo: [AnyHashable: Any] = ["id": id, "url": url]
            if let originHash {
                userInfo["originHash"] = originHash
            }
            content.userInfo = userInfo
            let identifier = NotificationParity.requestIdentifier(id: id, tag: tag, originHash: originHash)
            let shown = notificationTracker.show(id: id, identifier: identifier)
            cancelAvatarLoads(shown.cancelled)
            dropShownNotifications(shown.cancelled)
            replyHandler(nil, nil)
            menuBarNoticed(tag: tag)
            showNotification(ticket: shown.ticket, identifier: identifier, content: content, avatar: avatar)
        case "close":
            if let id = body["id"] as? String {
                let closed = notificationTracker.close(id: id)
                cancelAvatarLoads(closed.cancelled.map { [$0] } ?? [])
                dropShownNotifications(closed.dropped)
                if let identifier = closed.remove {
                    center.removePendingNotificationRequests(withIdentifiers: [identifier])
                    center.removeDeliveredNotifications(withIdentifiers: [identifier])
                }
            }
            replyHandler(nil, nil)
        default:
            replyHandler(nil, "Unknown action")
        }
    }

    /// Adds the notice, with the Bot's avatar when it loads in time. The page has its answer already,
    /// so a slow avatar never blocks it, and a notice closed or replaced meanwhile is not shown.
    private func showNotification(ticket: NotificationTracker.Ticket, identifier: String, content: UNMutableNotificationContent, avatar: NotificationParity.AvatarTarget?) {
        let start = gateway
        guard let avatar, let avatarURL = NotificationParity.avatarURL(slug: avatar.slug, version: avatar.version, gateway: start),
              isSameOrigin(avatarURL), let originHash = NotificationParity.originHash(for: avatarURL) else {
            Task { await deliver(ticket: ticket, identifier: identifier, content: content, png: nil, avatarURL: nil, gateway: start) }
            return
        }
        let avatars = notificationAvatars
        let cookieStore = webView.configuration.websiteDataStore.httpCookieStore
        let load = Task { @MainActor [weak self] in
            // The cookies are read only when the cache can't answer, inside the fetch's deadline.
            let png = await avatars.png(slug: avatar.slug, version: avatar.version, url: avatarURL, originHash: originHash) { @MainActor in
                GatewayCookies.header(for: avatarURL, from: await cookieStore.allCookies())
            }
            guard let self, !Task.isCancelled else { return }
            if self.avatarLoads[ticket.id]?.generation == ticket.generation { self.avatarLoads[ticket.id] = nil }
            await self.deliver(ticket: ticket, identifier: identifier, content: content, png: png, avatarURL: avatarURL, gateway: start)
        }
        avatarLoads[ticket.id] = (ticket.generation, load, { [weak self] in
            guard let self else { return }
            Task { await self.deliver(ticket: ticket, identifier: identifier, content: content, png: nil, avatarURL: nil, gateway: start) }
        })
    }

    /// Hands the notice to macOS if it is still wanted. If macOS refuses it with the avatar, it is
    /// added once more without it, so an image can never cost the notice.
    private func deliver(ticket: NotificationTracker.Ticket, identifier: String, content: UNMutableNotificationContent,
                         png: Data?, avatarURL: URL?, gateway start: URL) async {
        // Closed, replaced by a newer notice with the same tag, or the server changed meanwhile.
        guard gateway == start, let started = notificationTracker.beginAdd(ticket) else { return }
        if let replaced = started.replacedOwner { dropShownNotifications([replaced]) }
        let center = UNUserNotificationCenter.current()
        // A server switch while the avatar loaded: that gateway's image stays off this one's notices.
        let attachment = png.flatMap { data in avatarURL.flatMap { isSameOrigin($0) ? notificationAvatars.attachment(png: data) : nil } }
        if let attachment { content.attachments = [attachment] }
        var added = await addNotification(identifier: identifier, content: content, center: center)
        if !added, let attachment {
            notificationAvatars.discard(attachment)
            content.attachments = []
            if gateway == start, notificationTracker.isOwner(ticket) {
                added = await addNotification(identifier: identifier, content: content, center: center)
            }
        }
        if !added { dropShownNotifications([ticket.id]) }
        if let stale = notificationTracker.finishAdd(ticket, identifier: identifier, succeeded: added) {
            center.removePendingNotificationRequests(withIdentifiers: [stale])
            center.removeDeliveredNotifications(withIdentifiers: [stale])
        }
    }

    private func addNotification(identifier: String, content: UNMutableNotificationContent, center: UNUserNotificationCenter) async -> Bool {
        do {
            try await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
            return true
        } catch {
            return false
        }
    }

    /// Cancels slow avatar waits on document navigation and delivers remaining eligible pending
    /// notices text-only so unrelated Bots' alerts are never silently discarded.
    func flushPendingNotifications() {
        let pending = Array(avatarLoads.values)
        avatarLoads.removeAll()
        for entry in pending {
            entry.task.cancel()
            entry.flushTextOnly()
        }
    }

    /// Stops avatar loads for notices that were closed, superseded or dropped with a server switch.
    func cancelAvatarLoads(_ ids: [String]) {
        for id in ids { avatarLoads.removeValue(forKey: id)?.task.cancel() }
    }

    /// Removes replaced, cancelled, or failed notice ids from the page's `shown` map.
    private func dropShownNotifications(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        webView.callAsyncJavaScript("window.__threebotNotifications?.drop(ids)", arguments: ["ids": ids], in: nil, in: .page) { _ in }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        // The page already skips notifications for the Bot on screen.
        [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        let id = info["id"] as? String ?? ""
        let path = info["url"] as? String ?? ""
        let originHash = info["originHash"] as? String
        await MainActor.run { openNotification(id: id, path: path, originHash: originHash) }
    }

    private func openNotification(id: String, path: String, originHash: String?) {
        NSApp.activate(ignoringOtherApps: true)
        window.deminiaturize(nil)
        window.makeKeyAndOrderFront(nil)
        // Cold launch from a remote notification fires before startup() resolves the saved server;
        // hold the click until launch() sets the resolved gateway.
        guard gatewayReady else {
            pendingNotificationClick = (id: id, path: path, originHash: originHash)
            return
        }
        let startGateway = gateway
        guard NotificationParity.canOpenNotification(noticeOriginHash: originHash, currentGateway: startGateway, startGateway: startGateway) else { return }
        // macOS removes the clicked notice itself; cancel any same-tag replacement before asking JS
        // so it cannot promote to owner during the async round-trip.
        let cancelled = notificationTracker.clicked(id: id)
        cancelAvatarLoads(cancelled)
        dropShownNotifications(cancelled)
        webView.callAsyncJavaScript("return window.__threebotNotifications?.clicked(id) ?? false", arguments: ["id": id], in: nil, in: .page) { [weak self] result in
            guard let self else { return }
            if case .success(let handled) = result, handled as? Bool == true { return }
            guard NotificationParity.canOpenNotification(noticeOriginHash: originHash, currentGateway: self.gateway, startGateway: startGateway),
                  !path.isEmpty, let target = URL(string: path, relativeTo: startGateway)?.absoluteURL,
                  self.isSameOrigin(target) else { return }
            self.webView.load(URLRequest(url: target))
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.deminiaturize(nil)
        window.makeKeyAndOrderFront(nil)
        return true
    }

    private func createMenus() {
        let menu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About Threebot", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        let settings = appMenu.addItem(withTitle: "Settings…", action: #selector(openSettings), keyEquivalent: ",")
        settings.target = self
        appMenu.addItem(.separator())
        addHostMenu(to: appMenu)
        appMenu.addItem(withTitle: "Hide Threebot", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit Threebot", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        menu.addItem(appItem)

        let edit = NSMenu(title: "Edit")
        for (title, selector, key) in [
            ("Undo", "undo:", "z"), ("Redo", "redo:", "Z"),
            ("Cut", "cut:", "x"), ("Copy", "copy:", "c"),
            ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")
        ] {
            edit.addItem(withTitle: title, action: Selector(selector), keyEquivalent: key)
        }
        let editItem = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
        editItem.submenu = edit
        menu.addItem(editItem)

        let view = NSMenu(title: "View")
        for (title, action, key) in [
            ("Reload", #selector(reloadPage), "r"),
            ("Zoom In", #selector(zoomIn), "+"),
            ("Zoom Out", #selector(zoomOut), "-"),
            ("Actual Size", #selector(actualSize), "0")
        ] {
            let item = view.addItem(withTitle: title, action: action, keyEquivalent: key)
            item.target = self
        }
        let viewItem = NSMenuItem(title: "View", action: nil, keyEquivalent: "")
        viewItem.submenu = view
        menu.addItem(viewItem)

        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        let fullscreen = windowMenu.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullscreen.keyEquivalentModifierMask = [.command, .control]
        windowMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(.separator())
        windowMenu.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        let windowItem = NSMenuItem(title: "Window", action: nil, keyEquivalent: "")
        windowItem.submenu = windowMenu
        menu.addItem(windowItem)
        NSApp.mainMenu = menu
        NSApp.windowsMenu = windowMenu
    }

    /// The page answers Cmd+, itself while its shortcuts are on; otherwise the key reaches this menu.
    /// Either way Settings opens in the Threebot page, never in another site's sign-in page.
    @objc func openSettings() {
        NSApp.activate(ignoringOtherApps: true)
        window.deminiaturize(nil)
        window.makeKeyAndOrderFront(nil)
        guard webView.window === window, let page = webView.url, isSameOrigin(page) else {
            NSSound.beep()
            return
        }
        Task {
            let handled = try? await webView.evaluateJavaScript(DesktopShell.openSettingsScript) as? Bool
            if handled != true { NSSound.beep() }
        }
    }

    @objc private func reloadPage() {
        if webView.url == nil { webView.load(URLRequest(url: gateway)) }
        else { webView.reload() }
    }

    @objc private func zoomIn() { webView.pageZoom = min(2, webView.pageZoom + 0.1) }
    @objc private func zoomOut() { webView.pageZoom = max(0.5, webView.pageZoom - 0.1) }
    @objc private func actualSize() { webView.pageZoom = 1 }

    func isSameOrigin(_ url: URL) -> Bool {
        remote?.matches(url) ?? (url.scheme == gateway.scheme && url.host == gateway.host && url.port == gateway.port)
    }

    private func isLocalBlob(_ url: URL) -> Bool {
        guard url.scheme == "blob", let inner = URL(string: String(url.absoluteString.dropFirst(5))) else { return false }
        return isSameOrigin(inner)
    }

    func disposePopup(_ view: WKWebView) {
        guard popupViews.removeValue(forKey: ObjectIdentifier(view)) != nil else { return }
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
    }

    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        let popup = popupViews[ObjectIdentifier(view)] != nil
        let topLevel = action.targetFrame?.isMainFrame ?? true
        let clicked = action.navigationType == .linkActivated || action.navigationType == .formSubmitted
        if !popup && topLevel && clicked { userNavigation = true }
        if view === webView && action.targetFrame?.isMainFrame == true {
            mainLoad.asked(for: url, again: action.navigationType == .reload || action.navigationType == .backForward,
                           unprompted: action.navigationType == .other)
        }

        let blankPopup = url.absoluteString == "about:blank" && (popup || action.targetFrame == nil)
        let inlineDocument = !topLevel && ["about:blank", "about:srcdoc"].contains(url.absoluteString)
        if let remote, view === webView, topLevel, WebPolicy(origin: remote).isSignInPage(url) { signingIn = true }
        if view === webView && signingIn && url.scheme == "https" && !isSameOrigin(url) && action.targetFrame != nil {
            if action.targetFrame?.isMainFrame == true && !action.shouldPerformDownload { mainPageLeaves(for: url) }
            decisionHandler(.allow)
        } else if blankPopup || inlineDocument {
            decisionHandler(.allow)
        } else if isSameOrigin(url) || isLocalBlob(url) {
            // Same-site popup destinations reuse the visible app window.
            if (popup || action.targetFrame == nil) && !action.shouldPerformDownload {
                decisionHandler(.cancel)
                if url.path.hasPrefix("/t3/") {
                    // Files (PDFs, images) get their own closable window; the app page stays put.
                    openDocumentWindow(action.request)
                } else {
                    userNavigation = true
                    webView.load(action.request)
                }
                if popup { disposePopup(view) }
            } else {
                if view === webView && action.targetFrame?.isMainFrame == true && !action.shouldPerformDownload && isSameOrigin(url) {
                    mainPageLeaves(for: url)
                }
                decisionHandler(action.shouldPerformDownload ? .download : .allow)
            }
        } else if topLevel && (popup || clicked || userNavigation) && ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
            decisionHandler(.cancel)
            NSWorkspace.shared.open(url)
            if popup { disposePopup(view) }
            else { userNavigation = false }
        } else {
            decisionHandler(.cancel)
            if popup { disposePopup(view) }
        }
    }

    /// The main page is allowed to load `url`. Sign out has ended the session by now, so quick compose
    /// drops the account here: the load itself may stall or fail and never commit.
    private func mainPageLeaves(for url: URL) {
        let load = mainLoad.load(of: url, sameOrigin: isSameOrigin(url))
        if load == .leftAccount {
            menuBarLeft()
            quickCompose?.pageLoaded(load)
        }
    }

    func webView(_ view: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard action.targetFrame == nil, let url = action.request.url,
              url.absoluteString == "about:blank" else { return nil }
        let child = WKWebView(frame: .zero, configuration: configuration)
        child.navigationDelegate = self
        child.uiDelegate = self
        popupViews[ObjectIdentifier(child)] = child
        return child
    }

    func webViewDidClose(_ view: WKWebView) { disposePopup(view) }

    // Voice input and voice chat need the microphone; only the Threebot page gets it, and never the camera.
    func webView(_ view: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        let port = origin.port == 0 ? (origin.protocol == "https" ? 443 : 80) : origin.port
        let gatewayPort = gateway.port ?? (gateway.scheme == "https" ? 443 : 80)
        let sameOrigin = view === webView && origin.protocol == gateway.scheme
            && unbracketed(origin.host) == unbracketed(gateway.host ?? "") && port == gatewayPort
        decisionHandler(sameOrigin && type == .microphone ? .grant : .deny)
    }

    private func openDocumentWindow(_ request: URLRequest) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = webView.configuration.websiteDataStore
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = self
        view.uiDelegate = self
        let document = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 900, height: 1000),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        document.title = request.url?.lastPathComponent ?? "Threebot"
        document.isReleasedWhenClosed = false
        document.contentView = view
        document.delegate = self
        document.cascadeTopLeft(from: NSPoint(x: window.frame.minX + 40, y: window.frame.maxY - 40))
        documentWindows.append(document)
        view.load(request)
        document.makeKeyAndOrderFront(nil)
    }

    func windowWillClose(_ notification: Notification) {
        guard let closing = notification.object as? NSWindow else { return }
        (closing.contentView as? WKWebView)?.stopLoading()
        documentWindows.removeAll { $0 === closing }
    }

    // On reload or navigation (not an in-page route change), flush any remaining pending alerts
    // text-only so unrelated Bots' notices are preserved without waiting on the old page's loads.
    func webView(_ view: WKWebView, didCommit navigation: WKNavigation!) {
        guard view === webView else { return }
        flushPendingNotifications()
        // Again, for what an open quick compose took from the page while this load was on its way, and
        // for a plain reload, which counts only once it is there.
        mainLoad.arrived()
        menuBarPageArrived()
        quickCompose?.pageLoaded(mainLoad.load(of: view.url, sameOrigin: view.url.map { isSameOrigin($0) } ?? false))
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        guard view === webView else { return }
        userNavigation = false
        quickCompose?.pageReady()
    }

    func webView(_ view: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if response.isForMainFrame, view === webView, let url = response.response.url, isSameOrigin(url) { signingIn = false }
        if response.isForMainFrame, let url = response.response.url,
           !(view === webView && signingIn && url.scheme == "https"),
           !isSameOrigin(url), !isLocalBlob(url), url.absoluteString != "about:blank" {
            decisionHandler(.cancel)
            if userNavigation && ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
                NSWorkspace.shared.open(url)
            }
            userNavigation = false
            if view !== webView { disposePopup(view) }
            return
        }
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        let attachment = disposition.lowercased().hasPrefix("attachment")
        decisionHandler(response.isForMainFrame && (!response.canShowMIMEType || attachment) ? .download : .allow)
    }

    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { handleLoadError(view, error) }
    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { handleLoadError(view, error) }

    private func handleLoadError(_ view: WKWebView, _ error: Error) {
        if view !== webView { disposePopup(view); return }
        userNavigation = false
        let failure = error as NSError
        guard !(failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled),
              !(failure.domain == "WebKitErrorDomain" && failure.code == 102) else { return }
        // A load cancelled by the one that takes its place is not among these. A relaunch that failed
        // confirmed no sign-in, so quick compose drops the account.
        if let load = mainLoad.failed() {
            menuBarLeft()
            quickCompose?.pageLoaded(load)
        }
        guard !showingLoadError else { return }
        showingLoadError = true
        let alert = NSAlert()
        alert.messageText = "Threebot could not load"
        alert.informativeText = "Check the connection to \(gateway.absoluteString)."
        alert.addButton(withTitle: "Retry")
        alert.addButton(withTitle: "Choose Server…")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { [weak self] result in
            guard let self else { return }
            self.showingLoadError = false
            if result == .alertFirstButtonReturn { Task { await self.launch(self.remote) } }
            else if result == .alertSecondButtonReturn { self.chooseServer() }
        }
    }

    func webView(_ view: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
    }

    // Memory's Forget asks with confirm(); WebKit answers false when the app doesn't.
    func webView(_ view: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard view === webView, frame.isMainFrame else { completionHandler(false); return }
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { result in
            completionHandler(result == .alertFirstButtonReturn)
        }
    }

    // The existing sidebar uses prompt() when creating a section.
    func webView(_ view: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        guard view === webView, frame.isMainFrame else { completionHandler(nil); return }
        let alert = NSAlert()
        alert.messageText = prompt
        let field = NSTextField(string: defaultText ?? "")
        field.frame = NSRect(x: 0, y: 0, width: 280, height: 24)
        alert.accessoryView = field
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) { result in
            completionHandler(result == .alertFirstButtonReturn ? field.stringValue : nil)
        }
    }

    func webView(_ view: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { trackDownload(download) }
    func webView(_ view: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { trackDownload(download) }

    private func trackDownload(_ download: WKDownload) {
        downloads[ObjectIdentifier(download)] = download
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = URL(fileURLWithPath: suggestedFilename).lastPathComponent
        panel.beginSheetModal(for: window) { [weak self] result in
            guard let self, result == .OK, let chosen = panel.url else {
                completionHandler(nil)
                self?.downloads.removeValue(forKey: ObjectIdentifier(download))
                return
            }
            // WebKit needs a new file. Keep an existing destination intact until
            // the complete download can replace it after the user's Save choice.
            // The file is staged in a private (0700) folder on the same volume, so
            // nobody else can read it while it downloads or if saving fails.
            let staging = chosen.deletingLastPathComponent().appendingPathComponent(".threebot-download-\(UUID().uuidString)")
            do {
                try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            } catch {
                completionHandler(nil)
                self.downloads.removeValue(forKey: ObjectIdentifier(download))
                let alert = NSAlert()
                alert.messageText = "Could not save download"
                alert.informativeText = error.localizedDescription
                alert.beginSheetModal(for: self.window)
                return
            }
            let temporary = staging.appendingPathComponent(chosen.lastPathComponent)
            self.downloadDestinations[ObjectIdentifier(download)] = (temporary, chosen)
            completionHandler(temporary)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        let id = ObjectIdentifier(download)
        downloads.removeValue(forKey: id)
        guard let destination = downloadDestinations.removeValue(forKey: id) else { return }
        do {
            if FileManager.default.fileExists(atPath: destination.chosen.path) {
                _ = try FileManager.default.replaceItemAt(destination.chosen, withItemAt: destination.temporary)
            } else {
                try FileManager.default.moveItem(at: destination.temporary, to: destination.chosen)
            }
            try? FileManager.default.removeItem(at: destination.temporary.deletingLastPathComponent())
        } catch {
            let alert = NSAlert()
            alert.messageText = "Could not save download"
            alert.informativeText = "The complete download is at \(destination.temporary.path). \(error.localizedDescription)"
            alert.beginSheetModal(for: window)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let id = ObjectIdentifier(download)
        downloads.removeValue(forKey: id)
        if let destination = downloadDestinations.removeValue(forKey: id) {
            try? FileManager.default.removeItem(at: destination.temporary.deletingLastPathComponent())
        }
        let failure = error as NSError
        guard !(failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled) else { return }
        let alert = NSAlert()
        alert.messageText = "Download failed"
        alert.informativeText = error.localizedDescription
        alert.beginSheetModal(for: window)
    }
}

MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = AppDelegate()
    application.setActivationPolicy(.regular)
    application.delegate = delegate
    withExtendedLifetime(delegate) { application.run() }
}
