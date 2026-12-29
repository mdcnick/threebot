import SwiftUI
import ThreebotCore
import UIKit
import WebKit

/// The Threebot page, edge to edge with no native bar: the page draws its own header and safe areas.
/// A small handle on the right edge opens the native panel (Bots, share, settings).
@MainActor
struct ShellView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @Bindable var web: WebController
    @State private var showingPanel = false
    @State private var keyboardVisible = false

    var body: some View {
        ZStack(alignment: .trailing) {
            WebViewHost(webView: web.webView)
                .ignoresSafeArea()
            if let failure = web.failure {
                FailureView(origin: web.origin, message: failure, retry: web.retry, changeServer: model.changeServer,
                            changeServerDisabled: model.isSigningOut)
            } else if !keyboardVisible {
                PanelHandle { showingPanel = true }
            }
        }
        .sheet(isPresented: $showingPanel) {
            ControlPanel(web: web, bots: web.bots)
        }
        .sheet(item: $web.document) { document in
            DocumentView(request: document.request, policy: web.policy)
        }
        .sheet(item: $web.savedFile) { file in
            ShareSheet(file: file.url)
                .presentationDetents([.medium, .large])
                .ignoresSafeArea()
        }
        .alert(web.notice ?? "", isPresented: Binding(get: { web.notice != nil }, set: { if !$0 { web.notice = nil } })) {
            Button("OK", role: .cancel) {}
        }
        // Back from turning on Wi-Fi or Tailscale: try the page again rather than wait for a tap.
        .onChange(of: scenePhase, initial: true) { _, phase in
            if phase == .active && web.failure != nil { web.retry() }
            PushController.shared.sceneActive(phase == .active)
        }
        // The web app changes its address in place when another Bot, thread or room opens.
        .onChange(of: web.pageURL) { PushController.shared.pageChanged() }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboardVisible = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardVisible = false }
    }
}

/// Puts the controller's web view in the SwiftUI tree. The view outlives this wrapper.
@MainActor
struct WebViewHost: UIViewRepresentable {
    let webView: WKWebView
    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ view: WKWebView, context: Context) {}
}

/// A slim tab on the right edge, clear of the page's own left-edge back swipe. Tap it or swipe it in.
struct PanelHandle: View {
    let open: () -> Void

    var body: some View {
        Capsule()
            .fill(.secondary.opacity(0.45))
            .frame(width: 5, height: 40)
            .padding(.trailing, 3)
            .frame(width: 24, height: 84, alignment: .trailing)
            .contentShape(Rectangle())
            .onTapGesture(perform: open)
            .gesture(DragGesture(minimumDistance: 6).onEnded { if $0.translation.width < -10 { open() } })
            .offset(y: -90)
            .accessibilityElement()
            .accessibilityLabel("Bots and settings")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction(.default) { open() }
    }
}

struct FailureView: View {
    let origin: GatewayOrigin
    let message: String
    let retry: () -> Void
    let changeServer: () -> Void
    /// Sign Out is still running: the server can't change until it finishes.
    var changeServerDisabled = false

    var body: some View {
        VStack(spacing: 16) {
            ContentUnavailableView {
                Label("Can’t reach Threebot", systemImage: "wifi.exclamationmark")
            } description: {
                Text("\(message)\n\nThreebot must be running and reachable at \(origin.displayName).")
            } actions: {
                Button("Try Again", action: retry).buttonStyle(.borderedProminent)
                Button("Change Server", action: changeServer).disabled(changeServerDisabled)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(uiColor: .systemBackground))
    }
}
