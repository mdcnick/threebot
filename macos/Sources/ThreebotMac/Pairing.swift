import UserNotifications
import AppKit
import CoreImage.CIFilterBuiltins
import ServiceManagement
import WebKit
#if SWIFT_PACKAGE
import ThreebotCore
import ThreebotMacCore
#endif

extension AppDelegate {
    func addHostMenu(to menu: NSMenu) {
        for (title, action) in [
            ("Open Threebot", #selector(openApp)),
            ("Pair iPhone…", #selector(pairPhone)),
            ("Choose Server…", #selector(chooseServer)),
            ("Stop Hosting on This Mac…", #selector(stopHosting)),
            ("Stop Local Wi-Fi Sharing", #selector(stopSharing)),
            ("Open at Login", #selector(toggleLogin)),
            ("Show Host Log", #selector(showLog))
        ] {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
            item.target = self
        }
        menu.addItem(.separator())
    }

    func installStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        // No menu on the item itself: a left click opens quick compose, a right click this menu.
        item.button?.target = self
        item.button?.action = #selector(statusItemClicked(_:))
        item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
        let menu = NSMenu()
        installQuickCompose(menu: menu)
        addHostMenu(to: menu)
        menu.addItem(withTitle: "Quit Threebot", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        statusMenu = menu
        statusItem = item
        showUnread(0)
    }

    @objc func openApp() {
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    @objc func showLog() { NSWorkspace.shared.activateFileViewerSelecting([host.log]) }

    @objc func toggleLogin() {
        Task {
            do {
                let app = SMAppService.mainApp
                if app.status == .enabled { try await app.unregister() }
                else if app.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
                else { try app.register() }
            } catch { NSAlert(error: error).runModal() }
        }
    }

    @objc func stopHosting() {
        let prompt = NSAlert()
        prompt.messageText = "Stop the local Threebot host?"
        prompt.informativeText = "Phones will disconnect and local routines will pause. You can resume hosting from Choose Server."
        prompt.addButton(withTitle: "Cancel")
        prompt.addButton(withTitle: "Stop Hosting")
        if prompt.runModal() == .alertSecondButtonReturn {
            if remote == nil {
                // First, while the page can still be asked: lets go of its chat watch, drops the
                // drafts and Bots, and frees the controller; the next open makes a new one.
                quickCompose?.tearDown()
                quickCompose = nil
            }
            host.stop()
            if remote == nil {
                hostingStopped = true
                menuBarLeft()
                webView.stopLoading()
                let label = NSTextField(labelWithString: "Hosting stopped. Choose Threebot → Choose Server to start again.")
                label.alignment = .center
                show(label)
                UserDefaults.standard.removeObject(forKey: "serverChoice")
            }
        }
    }

    @objc func stopSharing() { host.disableWiFi() }

    @objc func chooseServer() {
        guard !busy else { return }
        openApp()
        let dialog = NSAlert()
        dialog.messageText = "Where should Threebot run?"
        dialog.informativeText = "This Mac can host your bots and install T3 Code if needed. Or enter the HTTPS address of an existing server."
        let address = NSTextField(string: remote?.displayName ?? "")
        address.frame.size = NSSize(width: 320, height: 26)
        address.placeholderString = "https://my-mac.example.ts.net"
        dialog.accessoryView = address
        dialog.addButton(withTitle: "Run on This Mac")
        dialog.addButton(withTitle: "Connect to Server")
        dialog.addButton(withTitle: "Cancel")
        switch dialog.runModal() {
        case .alertFirstButtonReturn:
            Task { await launch(nil) }
        case .alertSecondButtonReturn:
            do {
                let origin = try GatewayOrigin.parse(address.stringValue, allowInsecureLoopback: false)
                Task { await launch(origin) }
            } catch let problem as GatewayOrigin.Problem {
                NSAlert(error: HostError(problem.message)).runModal()
                chooseServer()
            } catch { NSAlert(error: error).runModal() }
        default:
            if webView.url == nil { NSApp.terminate(nil) }
        }
    }

    func startup() async {
        host.onExit = { [weak self] in
            guard let self, self.remote == nil else { return }
            self.showProblem("The Mac host stopped unexpectedly.")
        }
        if let saved = UserDefaults.standard.string(forKey: "serverChoice") {
            if saved == "local" { await launch(nil); return }
            if let origin = try? GatewayOrigin.parse(saved, allowInsecureLoopback: false) { await launch(origin); return }
        }
        let existing = try? await host.ready(gatewayURL())
        if !host.available || existing == true { await launch(nil) }
        else { chooseServer() }
    }

    func launch(_ server: GatewayOrigin?) async {
        guard !busy else { return }
        busy = true
        // Before anything can fail: a server that does not come up leaves the old page on screen, and its
        // count is nobody's from here on.
        menuBarLeft()
        let target = server?.url ?? gatewayURL()
        let label = NSTextField(labelWithString: server == nil ? "Starting Threebot and checking T3 Code…" : "Connecting to \(target.host ?? "server")…")
        label.translatesAutoresizingMaskIntoConstraints = false
        let loading = NSView()
        loading.addSubview(label)
        NSLayoutConstraint.activate([label.centerXAnchor.constraint(equalTo: loading.centerXAnchor), label.centerYAnchor.constraint(equalTo: loading.centerYAnchor)])
        show(loading)
        do {
            if let server {
                _ = try await GatewayClient(origin: server).probe()
            } else {
                try await host.start(url: target)
            }
        } catch {
            show(webView)
            busy = false
            showProblem((error as? GatewayClient.Failure)?.message ?? error.localizedDescription, retry: server)
            return
        }
        if server != nil && host.running {
            let question = NSAlert()
            question.messageText = "Keep hosting on this Mac?"
            question.informativeText = "Stopping the local host disconnects phones and interrupts local routines. You can start it again from Choose Server."
            question.addButton(withTitle: "Keep Running")
            question.addButton(withTitle: "Stop Hosting")
            if question.runModal() == .alertSecondButtonReturn {
                // As in stopHosting: quick compose lets go of the local page's chat watch while
                // that page can still be asked, then the host stops.
                if remote == nil {
                    quickCompose?.tearDown()
                    quickCompose = nil
                }
                host.stop()
            }
        }
        if gatewayReady && target != gateway {
            webView.stopLoading()
            for doc in documentWindows { doc.close() }
            for popup in Array(popupViews.values) { disposePopup(popup) }
            pendingNotificationClick = nil
            cancelAvatarLoads(notificationTracker.removeAll())
            if Bundle.main.bundleIdentifier != nil {
                let center = UNUserNotificationCenter.current()
                center.removeAllPendingNotificationRequests()
                center.removeAllDeliveredNotifications()
            }
        }
        // Before the address changes: only the page of the app's own gateway can be asked to let go of
        // quick compose's chat watch.
        quickCompose?.gatewayWillChange(to: target)
        // Again, should the old page have loaded afresh meanwhile.
        menuBarLeft()
        let sameServer = gatewayReady && !hostingStopped && NotificationParity.originHash(for: gateway) == NotificationParity.originHash(for: target)
        remote = server
        gateway = target
        gatewayReady = true
        hostingStopped = false
        signingIn = false
        // The desktop flag names the gateway's origin, so it follows a server switch before the load.
        installUserScripts()
        // A different server dropped quick compose's Bots, avatars and draft above; it takes the new one.
        quickCompose?.gatewayChanged()
        UserDefaults.standard.set(server?.url.absoluteString ?? "local", forKey: "serverChoice")
        show(webView)
        busy = false
        let initialURL: URL
        if let pending = pendingNotificationClick {
            pendingNotificationClick = nil
            if NotificationParity.canOpenNotification(noticeOriginHash: pending.originHash, currentGateway: target, startGateway: target),
               !pending.path.isEmpty,
               let resolved = URL(string: pending.path, relativeTo: target)?.absoluteURL,
               isSameOrigin(resolved) {
                initialURL = resolved
            } else {
                initialURL = target
            }
        } else {
            initialURL = target
        }
        // The same server again is a reload to quick compose, which keeps unsent drafts, not a sign-out.
        mainLoad.launching(initialURL, sameServer: sameServer)
        webView.load(URLRequest(url: initialURL))
    }

    func showProblem(_ detail: String, retry: GatewayOrigin? = nil) {
        let alert = NSAlert()
        alert.messageText = "Threebot could not start"
        alert.informativeText = detail
        alert.addButton(withTitle: "Retry")
        alert.addButton(withTitle: "Choose Server…")
        alert.addButton(withTitle: "Show Host Log")
        switch alert.runModal() {
        case .alertFirstButtonReturn: Task { await launch(retry) }
        case .alertSecondButtonReturn: chooseServer()
        default: showLog()
        }
    }

    private func accessStatus() async -> [String: Any]? {
        await withCheckedContinuation { reply in
            webView.callAsyncJavaScript(
                "const r = await fetch('/api/access',{cache:'no-store'}); return r.ok ? await r.json() : {};",
                arguments: [:], in: nil, in: .defaultClient) { result in
                reply.resume(returning: (try? result.get()) as? [String: Any])
            }
        }
    }

    @objc func pairPhone() {
        guard !busy else { return }
        openApp()
        if let remote { displayQR(remote, note: "Sign in on your iPhone using this server."); return }
        Task {
            busy = true
            defer { busy = false }
            var options: [(String, GatewayOrigin)] = []
            if let page = webView.url, isSameOrigin(page),
               let status = await accessStatus() {
                for (key, name) in [("tailscale","Tailscale"), ("tunnel","Cloudflare Link"), ("cloudflareAccess","Cloudflare Access")] {
                    guard let info = status[key] as? [String: Any], (key == "cloudflareAccess" || info["enabled"] as? Bool == true),
                          info["serving"] as? Bool != false, let url = info["url"] as? String,
                          let destination = try? GatewayOrigin.pairing(url) else { continue }
                    options.append((name, destination))
                }
            }
            let alert = NSAlert()
            alert.messageText = "Pair iPhone"
            alert.informativeText = "Choose how your iPhone will reach this Mac. Enable Tailscale or Cloudflare in Settings → Remote access. Local Wi-Fi requires a Threebot password and shares with your private network until stopped or you quit."
            for (name, _) in options { alert.addButton(withTitle: name) }
            let wifi = host.running
            if wifi { alert.addButton(withTitle: "Local Wi-Fi") }
            alert.addButton(withTitle: "Open Remote Access")
            alert.addButton(withTitle: "Cancel")
            let index = alert.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
            if options.indices.contains(index) {
                let (name, origin) = options[index]
                displayQR(origin, note: name == "Tailscale" ? "Connect both devices to the same Tailscale network." : "Sign in on your iPhone. A temporary tunnel address changes when restarted.")
            } else if wifi && index == options.count {
                do {
                    let origin = try await host.enableWiFi()
                    displayQR(origin, note: "Use the same Wi-Fi and sign in with your Threebot password.")
                } catch { NSAlert(error: error).runModal() }
            } else if index == options.count + (wifi ? 1 : 0) {
                let handled = try? await webView.evaluateJavaScript("!window.dispatchEvent(new Event('threebot:remote-access', {cancelable:true}))") as? Bool
                if handled != true { NSAlert(error: HostError("Open Settings → Remote access in Threebot.")).runModal() }
            }
        }
    }

    private func displayQR(_ origin: GatewayOrigin, note: String) {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(origin.pairingAddress.utf8)
        filter.correctionLevel = "M"
        guard let qr = filter.outputImage else { return }
        let padded = qr.composited(over: CIImage(color: .white)).cropped(to: qr.extent.insetBy(dx: -4, dy: -4))
        let scaled = padded.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        guard let image = CIContext().createCGImage(scaled, from: scaled.extent) else { return }
        let alert = NSAlert()
        alert.messageText = "Scan with Threebot on iPhone"
        alert.informativeText = note + "\n\n" + origin.displayName + (origin.certificateHash.map { "\nCheck code: " + $0.prefix(12).uppercased() } ?? "")
        let view = NSImageView(frame: NSRect(x: 0, y: 0, width: 270, height: 270))
        view.image = NSImage(cgImage: image, size: NSSize(width: 270, height: 270))
        alert.accessoryView = view
        alert.addButton(withTitle: "Done")
        alert.runModal()
    }
}

extension AppDelegate: NSMenuItemValidation {
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(toggleLogin): item.state = SMAppService.mainApp.status == .enabled ? .on : .off
        case #selector(stopHosting): return host.running && !busy
        case #selector(stopSharing): return host.sharing && !busy
        case #selector(pairPhone), #selector(chooseServer): return !busy
        case #selector(openSettings): return gatewayReady && !busy
        case #selector(showLog): return FileManager.default.fileExists(atPath: host.log.path)
        case #selector(chooseShortcut(_:)):
            let active = QuickComposeShortcutSetting.storedValue(for: activeShortcut)
            item.state = item.representedObject as? String == active ? .on : .off
        default: break
        }
        return true
    }
}
