import SwiftUI
import ThreebotCore

@main
struct ThreebotApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @State private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .onOpenURL { model.handle(appURL: $0) }
        }
    }
}

/// The gateway the app opens and the page showing it. One web view lives as long as its gateway
/// does, so changing server and cancelling returns to the page as it was.
@MainActor @Observable
final class AppModel {
    #if DEBUG
    /// Development builds may open the gateway over plain http on loopback (the Simulator shares the Mac's).
    static let allowInsecureLoopback = true
    #else
    static let allowInsecureLoopback = false
    #endif

    private let store = OriginStore(allowInsecureLoopback: AppModel.allowInsecureLoopback)
    private(set) var web: WebController? {
        didSet { PushController.shared.attach(web) }
    }
    private(set) var saved: [GatewayOrigin] = []
    var isChangingServer = false {
        didSet { PushController.shared.isPageVisible = !isChangingServer }
    }
    /// True while Sign Out waits on the gateway and removes its data: changing, connecting to or
    /// forgetting a server does nothing meanwhile, and the controls for them are disabled.
    private(set) var isSigningOut = false

    init() {
        if let origin = store.load() {
            web = WebController(origin: origin)
            store.save(origin)
        }
        saved = store.saved
        // Before attaching: a tap that launched the app opens as soon as there is a page.
        PushController.shared.openPage = { [weak self] target, web in self?.open(target, in: web) }
        // didSet doesn't run during init.
        PushController.shared.attach(web)
    }

    var origin: GatewayOrigin? { web?.origin }
    var lastEnteredAddress: String { origin?.displayName ?? store.lastEntered ?? "" }

    /// Opens this gateway. Leaving another one first tells it to stop sending to this iPhone (after
    /// any registration still in flight), as Sign Out does: when it can't be told, nothing changes
    /// unless `anyway`, and the reason is returned, since its cookies are what a later attempt needs.
    /// Cancelling the calling task (Cancel in Change Server) while that runs changes nothing either.
    func connect(_ origin: GatewayOrigin, anyway: Bool = false) async -> String? {
        guard !isSigningOut else { return nil }
        if let web, web.origin == origin {
            store.save(origin)
            saved = store.saved
            web.retry()
            isChangingServer = false
            return nil
        }
        if let old = web {
            switch await leave(old, anyway: anyway) {
            case .failed(let problem): return problem
            case .cancelled: return nil
            case .left: break
            }
        }
        store.save(origin)
        saved = store.saved
        web?.detach()
        web = WebController(origin: origin)
        isChangingServer = false
        return nil
    }

    /// Forgets a saved gateway. Forgetting the open one first tells it to stop sending here, with
    /// the same rule as `connect`.
    func forget(_ item: GatewayOrigin, anyway: Bool = false) async -> String? {
        guard !isSigningOut else { return nil }
        if let old = web, old.origin == item {
            switch await leave(old, anyway: anyway) {
            case .failed(let problem): return problem
            case .cancelled: return nil
            case .left: break
            }
            old.detach()
            web = nil
        }
        store.forget(item)
        saved = store.saved
        return nil
    }

    private enum Leaving {
        case left
        case failed(String)
        /// The person cancelled while the old gateway was being told: the app stays on it.
        case cancelled
    }

    /// The open gateway stops sending to this iPhone, then its cached avatars and delivered notices
    /// go: tapping one would open its route on the next gateway. Checked for cancellation before
    /// anything is committed, so a cancelled change keeps the old gateway as it was.
    private func leave(_ old: WebController, anyway: Bool) async -> Leaving {
        do {
            try await PushController.shared.unregister(from: old, pause: false)
        } catch {
            if Task.isCancelled || error is CancellationError {
                PushController.shared.stayed(on: old)
                return .cancelled
            }
            guard anyway else { return .failed((error as? GatewayClient.Failure)?.message ?? error.localizedDescription) }
        }
        if Task.isCancelled {
            // The gateway may have just forgotten this iPhone: register with it again.
            PushController.shared.stayed(on: old)
            return .cancelled
        }
        old.bots.clearAvatarCache()
        PushController.shared.removeDeliveredNotifications()
        return .left
    }

    /// Settings › Sign Out: this gateway stops sending here, then everything the page kept for it is
    /// removed (its session and Cloudflare Access's cookies, the web app's offline copy, the cached Bot
    /// avatars and delivered notices) and the page loads its sign-in. When the gateway can't be told
    /// to stop, nothing is removed unless `anyway`, and the reason is returned: its cookies are what a
    /// later attempt needs.
    func signOut(anyway: Bool = false) async -> String? {
        guard let web, !isSigningOut else { return nil }
        isSigningOut = true
        defer { isSigningOut = false }
        // Until the gateway's data is gone, nothing turns its notifications back on or registers.
        PushController.shared.beginSignOut(for: web)
        defer { PushController.shared.endSignOut(for: web) }
        do {
            try await PushController.shared.unregister(from: web, pause: true)
        } catch {
            guard anyway else {
                PushController.shared.undoPause(for: web)
                return (error as? GatewayClient.Failure)?.message ?? error.localizedDescription
            }
        }
        // Each wait could have outlasted this gateway: never wipe what belongs to the next one.
        guard self.web === web else { return nil }
        // No Bot list or avatar fetched with the outgoing cookies may be cached once they are gone.
        web.bots.beginSignOut()
        defer { web.bots.endSignOut() }
        await web.removeGatewayData()
        guard self.web === web else { return nil }
        // As when leaving a gateway: no private preview or Bot face stays on the device once signed out.
        // The Bot list goes too, so the page loading after sign-in fetches it again.
        web.bots.clearAvatarCache()
        web.bots.clearDirectory()
        PushController.shared.removeDeliveredNotifications()
        web.bots.endSignOut()
        web.reload()
        return nil
    }

    func changeServer() {
        guard !isSigningOut else { return }
        isChangingServer = true
    }
    func cancelChangingServer() { isChangingServer = false }

    /// `threebot://open?bot=<slug>`: opens that Bot on the gateway already set up, nothing else.
    func handle(appURL: URL) {
        guard let web, let target = BotLink.target(forAppURL: appURL, on: web.origin) else { return }
        open(target, in: web)
    }

    /// Opens a page asked for from outside it (a tapped notification, `threebot://`) and brings it in
    /// front of Change Server. A gateway being left or signed out of opens nothing.
    private func open(_ target: URL, in web: WebController) {
        guard !isSigningOut, !PushController.shared.isLeaving(web) else { return }
        isChangingServer = false
        web.load(target)
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let web = model.web, !model.isChangingServer {
            ShellView(web: web)
                // The status bar and the app's sheets follow the Threebot theme, not only the system's.
                .preferredColorScheme(web.pageIsDark.map { $0 ? ColorScheme.dark : ColorScheme.light })
        } else {
            SetupView(initialAddress: model.lastEnteredAddress)
        }
    }
}
