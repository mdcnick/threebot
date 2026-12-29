import SwiftUI
import ThreebotCore
import UIKit

/// The native panel: switch Bot, share the open Bot, and settings. The page stays the app.
@MainActor
struct ControlPanel: View {
    let web: WebController
    let bots: BotSwitcher
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    var body: some View {
        NavigationStack {
            List {
                if let share = web.shareURL {
                    let name = web.currentBot.flatMap(bots.name(of:)) ?? "this Bot"
                    Section {
                        ShareLink(item: share, subject: Text(name)) {
                            Label("Share \(name)", systemImage: "square.and.arrow.up")
                        }
                        CopyLinkButton(url: share)
                    }
                }
                Section("Bots") { botRows }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search Bots")
            .refreshable { await bots.refresh() }
            .navigationTitle("Threebot")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    NavigationLink { SettingsView(web: web, closePanel: { dismiss() }) } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("Settings")
                }
                // Sign Out closes the panel itself once it finishes.
                ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() }.disabled(model.isSigningOut) }
            }
            .task { await bots.refresh() }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(model.isSigningOut)
    }

    @ViewBuilder private var botRows: some View {
        let shown = BotDirectory.search(bots.bots, query: query)
        switch bots.state {
        case .idle where bots.bots.isEmpty, .loading where bots.bots.isEmpty:
            HStack { Spacer(); ProgressView(); Spacer() }
        case .signedOut:
            Text("Sign in on the Threebot page, then come back to switch Bots here.")
                .foregroundStyle(.secondary)
        case .failed(let message) where bots.bots.isEmpty:
            VStack(alignment: .leading, spacing: 8) {
                Text(message).foregroundStyle(.secondary)
                Button("Try Again") { Task { await bots.refresh() } }
            }
        default:
            if shown.isEmpty {
                Text(query.isEmpty ? "No Bots yet." : "No Bots match “\(query)”.").foregroundStyle(.secondary)
            }
            ForEach(shown) { bot in
                Button {
                    web.open(bot: bot.slug)
                    dismiss()
                } label: {
                    BotRow(bot: bot, avatar: bots.avatars[bot.slug], isCurrent: bot.slug == web.currentBot)
                }
                .disabled(model.isSigningOut)
                .task { await bots.loadAvatar(for: bot.slug) }
                .contextMenu {
                    if let link = BotLink.url(for: bot.slug, on: web.origin) {
                        ShareLink(item: link, subject: Text(bot.name)) { Label("Share", systemImage: "square.and.arrow.up") }
                        CopyLinkButton(url: link)
                    }
                }
            }
        }
    }
}

struct BotRow: View {
    let bot: BotSummary
    let avatar: UIImage?
    let isCurrent: Bool

    var body: some View {
        HStack(spacing: 12) {
            Group {
                if let avatar {
                    Image(uiImage: avatar).resizable().scaledToFit()
                } else {
                    Text(bot.initial).font(.headline).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Color(uiColor: .secondarySystemFill), in: Circle())
                }
            }
            .frame(width: 36, height: 36)
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(bot.name).foregroundStyle(.primary)
                if !bot.label.isEmpty {
                    Text(bot.label).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            Spacer()
            if bot.hidden {
                Image(systemName: "eye.slash").foregroundStyle(.tertiary).accessibilityLabel("Hidden")
            }
            if isCurrent {
                Image(systemName: "checkmark").foregroundStyle(.tint).accessibilityLabel("Open")
            }
        }
        .contentShape(Rectangle())
    }
}

struct CopyLinkButton: View {
    let url: URL
    var body: some View {
        Button {
            UIPasteboard.general.url = url
        } label: {
            Label("Copy Link", systemImage: "link")
        }
    }
}

@MainActor
struct SettingsView: View {
    let web: WebController
    /// Closes the whole panel; this view's own `dismiss` would only go back to the Bot list.
    let closePanel: () -> Void
    @Environment(AppModel.self) private var model
    @State private var confirmingSignOut = false
    /// Why the gateway couldn't be told to stop notifications, while asking whether to sign out anyway.
    @State private var signOutProblem: String?

    private func signOut(anyway: Bool) async {
        if let problem = await model.signOut(anyway: anyway) {
            signOutProblem = problem
        } else {
            closePanel()
        }
    }

    private var version: String {
        let info = Bundle.main.infoDictionary
        return "\(info?["CFBundleShortVersionString"] as? String ?? "?") (\(info?["CFBundleVersion"] as? String ?? "?"))"
    }

    var body: some View {
        Form {
            Section("Server") {
                LabeledContent("Address", value: web.origin.displayName)
                Button("Reload Page") {
                    web.reload()
                    closePanel()
                }
                .disabled(model.isSigningOut)
                Button("Change Server…") { model.changeServer() }
                    .disabled(model.isSigningOut)
            }
            // Turning notifications on or sending a test would undo or race the sign-out.
            NotificationsSection(web: web, push: PushController.shared)
                .disabled(model.isSigningOut)
            Section {
                Button("Sign Out", role: .destructive) { confirmingSignOut = true }
                    .disabled(model.isSigningOut)
            } footer: {
                Text("Signs this app out of \(web.origin.displayName) and stops its notifications on this iPhone.")
            }
            Section("About") {
                LabeledContent("Version", value: version)
            }
        }
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Sign out of Threebot?", isPresented: $confirmingSignOut, titleVisibility: .visible) {
            Button("Sign Out", role: .destructive) { Task { await signOut(anyway: false) } }
        }
        .alert("Notifications may continue", isPresented: Binding(get: { signOutProblem != nil }, set: { if !$0 { signOutProblem = nil } })) {
            Button("Sign Out Anyway", role: .destructive) { Task { await signOut(anyway: true) } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The server couldn’t be told to stop sending notifications to this iPhone. \(signOutProblem ?? "") If you sign out now, it may keep sending them until it is reachable and you sign in and out again.")
        }
    }
}

/// Settings › Notifications: native notifications when the gateway has an APNs key, else the Home
/// Screen web app, which gets Web Push.
@MainActor
struct NotificationsSection: View {
    let web: WebController
    let push: PushController
    @Environment(\.openURL) private var openURL

    var body: some View {
        let status = push.status
        Section {
            if status.showsWebAppFallback {
                Link(destination: web.origin.url) { Label("Open in Safari", systemImage: "safari") }
            } else {
                LabeledContent("Permission", value: permission(status.permission))
                LabeledContent("Server", value: gateway(status.gateway))
                LabeledContent("This iPhone", value: status.registered ? "Registered" : "Not registered")
                switch status.permission {
                case .notDetermined:
                    Button("Turn On Notifications") { Task { await push.enable() } }
                case .denied:
                    Button("Open iOS Settings") {
                        if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                    }
                case .allowed where status.paused && !status.registered:
                    Button("Turn On Notifications") { Task { await push.enable() } }
                case .allowed:
                    Button {
                        Task { await push.sendTest() }
                    } label: {
                        HStack {
                            Text("Send Test Notification")
                            if push.isTesting { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(!status.canSendTest || push.isTesting)
                }
                if let result = push.testResult {
                    Text(result).font(.footnote).foregroundStyle(.secondary)
                }
            }
        } header: {
            Text("Notifications")
        } footer: {
            if status.showsWebAppFallback {
                Text("""
                This server isn’t set up to send notifications to the iPhone app. Its Home Screen web app can still \
                get them: open Threebot in Safari, tap Share › Add to Home Screen, open it from the Home Screen, sign in \
                and turn on notifications in its settings. Both show the same Bots.
                """)
            } else {
                Text(status.summary)
            }
        }
    }

    private func permission(_ value: PushStatus.Permission) -> String {
        switch value {
        case .notDetermined: return "Not asked"
        case .denied: return "Denied"
        case .allowed: return "Allowed"
        }
    }

    private func gateway(_ value: PushStatus.Gateway) -> String {
        switch value {
        case .unknown: return "Checking…"
        case .legacy, .unsupported: return "Not set up"
        case .supported: return "Ready"
        }
    }
}
