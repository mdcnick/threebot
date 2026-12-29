import SwiftUI
import ThreebotCore
import UIKit
import UserNotifications

/// Native notifications through APNs. iOS hands the app a device token; the app sends it to the
/// gateway (`POST /api/push/apns/register`) signed in with the page's own cookies, so Cloudflare
/// Access, Tailscale and password sign-in all work with no extra credential. The rules (what a
/// notification opens, what is on screen, when to register) live in `ThreebotCore`.
@MainActor @Observable
final class PushController {
    static let shared = PushController()

    private(set) var status = PushStatus()
    /// The last test notification's outcome, for Settings.
    private(set) var testResult: String?
    private(set) var isTesting = false

    /// The gateway the app shows. Changing it re-checks support and registers again.
    @ObservationIgnored private weak var web: WebController?
    @ObservationIgnored private var client: GatewayClient?
    /// The running check-and-register pass. Unregistering waits for it, so a registration still in
    /// flight can't land after the gateway was told to forget this iPhone.
    @ObservationIgnored private var syncTask: Task<Void, Never>?
    /// Monotonic id for the active `syncTask`, so a timed-out pass retired early can't overwrite a newer one.
    @ObservationIgnored private var syncGeneration: UInt64 = 0
    /// Something changed while a pass ran (a token arrived, a page loaded): run once more after it.
    @ObservationIgnored private var syncAgain = false
    /// Gateways being left (Change Server, Forget, Sign Out): no pass registers with them meanwhile.
    /// Counted, so one leave finishing never lifts the guard of another still running.
    @ObservationIgnored private var leaving: [ObjectIdentifier: Int] = [:]
    /// Gateways being signed out of, from before they are told to stop until their data is gone:
    /// nothing turns notifications back on or registers with them meanwhile. Counted like `leaving`.
    @ObservationIgnored private var signingOut: [ObjectIdentifier: Int] = [:]
    /// A tapped notification that arrived before the web view existed (a cold launch).
    @ObservationIgnored private var pendingOpen: PushNotice?
    /// Opens a tapped notification's page on the gateway it belongs to (`AppModel` sets it).
    @ObservationIgnored var openPage: ((URL, WebController) -> Void)?
    /// Whether the app shows the page, rather than Change Server in front of it (`AppModel` keeps it).
    @ObservationIgnored var isPageVisible = true {
        didSet {
            guard isPageVisible != oldValue else { return }
            sendPresence(force: false)
        }
    }
    @ObservationIgnored private var presenceTask: Task<Void, Never>?
    @ObservationIgnored private var presenceSendTask: Task<Void, Never>?
    @ObservationIgnored private var presenceGeneration: UInt64 = 0
    @ObservationIgnored private var presenceSendAgain = false
    @ObservationIgnored private var presenceForce = false
    /// True once a non-nil view claim has been dispatched, until a `nil` clear succeeds.
    @ObservationIgnored private var presenceClaimMayBeActive = false
    @ObservationIgnored private var reportedView: String??
    @ObservationIgnored private var isActive = false
    @ObservationIgnored private let pauses = PushPauses()
    @ObservationIgnored private let registrations = PushRegistrations()

    /// Which APNs host this build's tokens belong to, so the token and the host the gateway picks
    /// always agree. The embedded provisioning profile's `aps-environment` decides, since that is
    /// what the signature grants (a Release build signed with a development profile still gets
    /// sandbox tokens). Without a profile (the Simulator, tests) the entitlement the build asked for
    /// (Info.plist `ThreebotAPSEnvironment`), then the build configuration.
    let environment: APNsEnvironment = {
        if let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
           let data = try? Data(contentsOf: url),
           let value = APNsEnvironment(provisioningProfile: data) { return value }
        if let value = APNsEnvironment(apsEnvironment: Bundle.main.object(forInfoDictionaryKey: "ThreebotAPSEnvironment") as? String) { return value }
        #if DEBUG
        return .sandbox
        #else
        return .production
        #endif
    }()

    /// The open gateway's key, as the avatar cache and the gateway's pushes name it.
    private var originHash: String? { web.map { BotSwitcher.originHash(for: $0.origin.url) } }

    private init() {}

    // MARK: Lifecycle

    /// At launch: read the permission, and get a fresh token if notifications are already allowed.
    func launch() {
        Task { await refreshPermission(registerIfAllowed: true) }
    }

    /// The app now shows this gateway (or none). Registration starts over for it.
    func attach(_ web: WebController?) {
        guard self.web !== web else { return }
        self.web = web
        client = web.map { GatewayClient(origin: $0.origin) }
        status.gateway = .unknown
        status.registered = false
        status.failure = nil
        status.paused = web.map { pauses.isPaused($0.origin) } ?? false
        testResult = nil
        cancelPresenceSend()
        presenceClaimMayBeActive = false
        reportedView = nil
        requestSync()
        if let pendingOpen, let web { self.pendingOpen = nil; open(pendingOpen, in: web) }
    }

    /// The page finished loading on the gateway, perhaps right after signing in: register if not yet.
    func pageLoaded() {
        if status.gateway == .unknown || status.needsRegistration || status.failure != nil { requestSync() }
        sendPresence(force: false)
    }

    /// The page moved to another Bot, conversation or room (the web app changes its address in place).
    func pageChanged() {
        sendPresence(force: false)
    }

    /// The app came to the front or left it. Presence is reported only while in front.
    func sceneActive(_ active: Bool) {
        isActive = active
        presenceTask?.cancel()
        presenceTask = nil
        if active {
            Task { await refreshPermission(registerIfAllowed: status.token == nil) }
            // The gateway drops a claim after 30 seconds of silence; repeat it while in front.
            presenceTask = Task { [weak self] in
                while !Task.isCancelled {
                    self?.sendPresence(force: true)
                    try? await Task.sleep(for: .seconds(15))
                }
            }
        } else {
            sendPresence(force: true)
        }
    }

    // MARK: Token

    func deviceTokenArrived(_ token: Data) {
        let hex = DeviceToken.hex(token)
        if status.token != hex { status.registered = false }
        status.token = hex
        requestSync()
    }

    func registrationFailed(_ error: Error) {
        status.failure = "iOS couldn’t register for notifications. \(error.localizedDescription)"
    }

    // MARK: Settings actions

    /// Settings › Turn On Notifications: iOS's one-time prompt, then a token. Also lifts the pause
    /// a sign-out left on this gateway.
    func enable() async {
        // Signing out of this gateway: lifting its pause now would undo that.
        if let web, isSigningOut(web) { return }
        if let web, status.paused {
            pauses.resume(web.origin)
            status.paused = false
        }
        do {
            _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        } catch {
            status.failure = error.localizedDescription
        }
        await refreshPermission(registerIfAllowed: true)
        requestSync()
    }

    func sendTest() async {
        guard let token = status.token, let client, let web, !isSigningOut(web) else { return }
        isTesting = true
        defer { isTesting = false }
        do {
            let result = try await client.sendTestPush(token: token, cookieHeader: await web.cookieHeader(for: "/api/push/apns/test"))
            testResult = result.sent > 0 ? "Sent. It should arrive in a few seconds." : "Not sent. \(result.error ?? "The server sent nothing.")"
        } catch let failure as GatewayClient.Failure {
            testResult = failure.message
        } catch {
            testResult = error.localizedDescription
        }
        // Apple may have just called the token gone (and the gateway forgot it): show what is true now.
        requestSync()
    }

    /// Before Change Server, Forget or Sign Out: this gateway stops sending to this iPhone. Uses that
    /// gateway's own cookies, so it must run before they go. `pause` (Sign Out) also keeps the app
    /// from registering with it again on its own. Throws when the gateway could not be told, or
    /// when it holds this iPhone and the app no longer knows the token to name.
    func unregister(from web: WebController, pause: Bool) async throws {
        if pause {
            pauses.pause(web.origin)
            if self.web === web { status.paused = true }
        }
        // No pass registers with this gateway from here on, and one in flight stops before it
        // registers; it gets 20 seconds, then it is cancelled and no longer waited on, so leaving a
        // gateway that stopped answering can't hang.
        let id = ObjectIdentifier(web)
        pendingOpen = nil
        if self.web === web { cancelPresenceSend() }
        Self.enterGuard(id, &leaving)
        defer { Self.exitGuard(id, &leaving) }
        await finishSync(within: .seconds(20))
        // A gateway that can't send to the app and never took a token from it holds nothing here.
        if self.web === web && status.canSkipUnregister(recordedToken: registrations.token(for: web.origin)) { return }
        // The token this gateway last accepted, kept between launches: iOS may not have handed the
        // app its token again yet. Also the current one, if iOS has rotated it since.
        var tokens = tokensToUnregister(from: web)
        if tokens.isEmpty && self.web === web {
            // A cold launch: the permission may not be read yet and iOS may not have handed the token
            // over. Give it a moment before deciding there is nothing to name.
            await refreshPermission(registerIfAllowed: status.token == nil)
            if status.permission == .allowed { await waitForToken(within: .seconds(3)) }
            tokens = tokensToUnregister(from: web)
        }
        guard !tokens.isEmpty else {
            if self.web === web && status.mayHoldRegistrationWithoutToken { throw UnregisterProblem.noToken }
            return
        }
        let client = GatewayClient(origin: web.origin)
        for token in tokens {
            try await client.unregisterPush(token: token, cookieHeader: await web.cookieHeader(for: "/api/push/apns/unregister"))
        }
        registrations.forget(web.origin)
        if self.web === web { status.registered = false }
    }

    enum UnregisterProblem: LocalizedError {
        case noToken
        var errorDescription: String? {
            "This iPhone doesn’t have its notification token yet, so the server couldn’t be told to stop. Try again in a moment."
        }
    }

    /// Sign Out of this gateway starts. Pair each call with `endSignOut(for:)`.
    func beginSignOut(for web: WebController) {
        pendingOpen = nil
        if self.web === web { cancelPresenceSend() }
        Self.enterGuard(ObjectIdentifier(web), &signingOut)
    }

    /// Sign Out of this gateway finished or stopped.
    func endSignOut(for web: WebController) {
        Self.exitGuard(ObjectIdentifier(web), &signingOut)
    }

    /// The sign-out was called off: register with this gateway as before.
    func undoPause(for web: WebController) {
        pauses.resume(web.origin)
        if self.web === web { status.paused = false }
    }

    /// Change Server or Forget was cancelled while this gateway was being told to stop: the app stays
    /// on it, which may have just forgotten this iPhone, so check and register again.
    func stayed(on web: WebController) {
        guard self.web === web else { return }
        status.registered = false
        requestSync()
    }

    /// After Change Server: notices from the old gateway would open their routes on the new one.
    func removeDeliveredNotifications() {
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    }

    // MARK: Delivered notifications

    /// While the app is in front, a notice from this gateway about what the page already shows stays
    /// quiet, unless Change Server covers the page or the gateway is being left or signed out of.
    func presentation(for notice: PushNotice) -> UNNotificationPresentationOptions {
        if isPageVisible, let web, !isLeaving(web), !isSigningOut(web),
           let view = PushView.current(page: web.pageURL, on: web.origin),
           view.shows(notice.userInfo, forOriginHash: originHash) { return [] }
        return [.banner, .list, .sound]
    }

    /// A tapped notification opens its conversation on the gateway the app shows, never one that
    /// came from another gateway.
    func open(_ notice: PushNotice) {
        guard let web else { pendingOpen = notice; return }
        open(notice, in: web)
    }

    /// A "resolved" background push: the request was answered, so its notice goes away. Only notices
    /// delivered before the gateway sent it, so a late one keeps a newer request's notice, and only
    /// when it came from the gateway the app shows.
    func resolve(_ notice: PushNotice) async -> Bool {
        let userInfo = notice.userInfo
        guard NotificationLink.isResolution(userInfo), NotificationLink.belongs(userInfo, toOriginHash: originHash) else { return false }
        let center = UNUserNotificationCenter.current()
        let ids = await center.deliveredNotifications()
            .filter { NotificationLink.resolution(userInfo, removes: $0.request.content.userInfo, deliveredAt: $0.date) }
            .map(\.request.identifier)
        center.removeDeliveredNotifications(withIdentifiers: ids)
        return !ids.isEmpty
    }

    // MARK: Private

    private func open(_ notice: PushNotice, in web: WebController) {
        let userInfo = notice.userInfo
        guard NotificationLink.belongs(userInfo, toOriginHash: BotSwitcher.originHash(for: web.origin.url)) else { return }
        if let target = NotificationLink.target(for: userInfo, on: web.origin) { openPage?(target, web) }
    }

    /// Whether this gateway is being told to stop (Change Server, Forget, Sign Out).
    func isLeaving(_ web: WebController) -> Bool { leaving[ObjectIdentifier(web)] != nil }
    private func isSigningOut(_ web: WebController) -> Bool { signingOut[ObjectIdentifier(web)] != nil }

    private static func enterGuard(_ id: ObjectIdentifier, _ counts: inout [ObjectIdentifier: Int]) {
        counts[id, default: 0] += 1
    }

    private static func exitGuard(_ id: ObjectIdentifier, _ counts: inout [ObjectIdentifier: Int]) {
        guard let count = counts[id] else { return }
        if count > 1 { counts[id] = count - 1 } else { counts.removeValue(forKey: id) }
    }

    private func tokensToUnregister(from web: WebController) -> [String] {
        let stored = registrations.token(for: web.origin)
        let current = self.web === web ? status.token : nil
        return [stored, current].compactMap { $0 }.reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
    }

    /// Waits for the running check-and-register pass for at most `limit`. Past it the pass is
    /// cancelled (its request with it) and retired immediately so a later sync starts fresh.
    private func finishSync(within limit: Duration) async {
        guard let task = syncTask else { return }
        let generation = syncGeneration
        let once = FinishOnce()
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            Task { @MainActor in
                await task.value
                if once.claim() { continuation.resume() }
            }
            Task { @MainActor in
                try? await Task.sleep(for: limit)
                guard once.claim() else { return }
                task.cancel()
                if self.syncGeneration == generation {
                    self.syncGeneration &+= 1
                    self.syncTask = nil
                    self.syncAgain = false
                }
                continuation.resume()
            }
        }
    }

    /// Waits up to `limit` for iOS to hand over the device token.
    private func waitForToken(within limit: Duration) async {
        let clock = ContinuousClock()
        let end = clock.now.advanced(by: limit)
        while status.token == nil && clock.now < end && !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(100))
        }
    }

    private func refreshPermission(registerIfAllowed: Bool) async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral: status.permission = .allowed
        case .denied: status.permission = .denied
        case .notDetermined: status.permission = .notDetermined
        @unknown default: status.permission = .denied
        }
        if registerIfAllowed && status.permission == .allowed { UIApplication.shared.registerForRemoteNotifications() }
        if status.needsRegistration { requestSync() }
    }

    /// Starts a check-and-register pass, or asks the running one to go round once more.
    private func requestSync() {
        // Leaving or signing out of this gateway: registering with it now would undo that.
        if let web, isLeaving(web) || isSigningOut(web) { return }
        guard syncTask == nil else { syncAgain = true; return }
        syncGeneration &+= 1
        let generation = syncGeneration
        syncTask = Task {
            repeat {
                guard self.syncGeneration == generation else { return }
                syncAgain = false
                await syncOnce()
            } while self.syncGeneration == generation && syncAgain && !Task.isCancelled
            if self.syncGeneration == generation {
                syncTask = nil
            }
        }
    }

    /// Asks the gateway whether it can send to the app and whether it holds this token under this
    /// address, then asks for permission or registers as `PushStatus` says. A record without the
    /// address (from before the app sent one, or from another address of the same gateway) reads as
    /// not registered, so the app registers again and the record gains it.
    private func syncOnce() async {
        guard let client, let web, !isLeaving(web) else { return }
        let originHash = BotSwitcher.originHash(for: web.origin.url)
        do {
            let token = status.token
            let supportCookies = await web.cookieHeader(for: "/api/push")
            guard self.client === client, self.web === web, !Task.isCancelled, !isLeaving(web) else { return }
            let support = try await client.pushSupport(token: token, originHash: originHash, cookieHeader: supportCookies)
            // What the gateway supports is recorded even when leaving started meanwhile: leaving a
            // legacy gateway then knows it is one, instead of warning that notifications may continue.
            guard self.client === client, self.web === web, !Task.isCancelled else { return }
            status.gateway = support.apnsConfigured ? .supported : (support.apnsKnown ? .unsupported : .legacy)
            status.registered = support.apnsRegistered && token != nil && token == status.token
            // The gateway holds this token: keep it, so leaving can name it even before iOS hands
            // the token over again on a later launch.
            if status.registered, let token, registrations.token(for: web.origin) != token { registrations.remember(token, for: web.origin) }
            status.failure = nil
            // Leaving or signing out: never ask for permission or register again.
            guard !isLeaving(web), !isSigningOut(web) else { return }
            if status.shouldAskPermission {
                // enable() asks iOS once and requests a token; the token's arrival runs another pass.
                await enable()
                return
            }
            guard status.needsRegistration, status.token != nil, !isLeaving(web) else { return }
            let registerCookies = await web.cookieHeader(for: "/api/push/apns/register")
            // Recheck cancellation, client/web identity, token and leaving state right before the
            // network call so leaving started during the async cookie lookup cannot race past.
            guard self.client === client, self.web === web, !Task.isCancelled, !isLeaving(web), !isSigningOut(web),
                  status.needsRegistration, let token = status.token else { return }
            let result = try await client.registerPush(token: token, environment: environment, bundleId: Bundle.main.bundleIdentifier,
                                                       originHash: originHash, cookieHeader: registerCookies)
            // Kept before anything else: even if the app moved on meanwhile, this gateway now holds the token.
            if case .registered = result { registrations.remember(token, for: web.origin) }
            guard self.client === client else { return }
            switch result {
            case .registered:
                status.registered = true
                sendPresence(force: true)
            case .unsupported:
                status.gateway = .unsupported
            }
        } catch let failure as GatewayClient.Failure {
            if self.client === client, !Task.isCancelled { status.failure = failure.message }
        } catch is CancellationError {
            // Cancelled by an unregister that stopped waiting: not a failure to show.
        } catch {
            if self.client === client, !Task.isCancelled { status.failure = error.localizedDescription }
        }
    }

    private func cancelPresenceSend() {
        presenceGeneration &+= 1
        presenceSendAgain = false
        presenceForce = false
        presenceSendTask?.cancel()
        presenceSendTask = nil
    }

    /// Tells the gateway what is on screen, when it changed or `force` (the 15-second repeat).
    /// Serialized like `requestSync()`: a newer view waits for an in-flight write to finish rather
    /// than cancelling it, so an older claim can never land after its clear.
    private func sendPresence(force: Bool) {
        guard status.registered, let client, let web,
              !isLeaving(web), !isSigningOut(web) else {
            cancelPresenceSend()
            return
        }
        presenceForce = presenceForce || force
        if presenceSendTask != nil {
            presenceSendAgain = true
            return
        }
        presenceGeneration &+= 1
        let generation = presenceGeneration
        presenceSendTask = Task {
            defer { if self.presenceGeneration == generation { self.presenceSendTask = nil } }
            repeat {
                guard self.presenceGeneration == generation, !Task.isCancelled else { return }
                presenceSendAgain = false
                let forcePass = presenceForce
                presenceForce = false
                guard status.registered, status.token != nil,
                      self.client === client, self.web === web,
                      !isLeaving(web), !isSigningOut(web) else { return }
                let view = isActive && isPageVisible ? PushView.current(page: web.pageURL, on: web.origin) : nil
                if view == nil && !presenceClaimMayBeActive { continue }
                if !forcePass, view != nil, reportedView == .some(view?.key) { continue }
                let cookies = await web.cookieHeader(for: "/api/push/apns/presence")
                guard self.presenceGeneration == generation, !Task.isCancelled,
                      status.registered, let liveToken = status.token,
                      self.client === client, self.web === web,
                      !isLeaving(web), !isSigningOut(web) else { return }
                let currentView = isActive && isPageVisible ? PushView.current(page: web.pageURL, on: web.origin) : nil
                if currentView != view {
                    presenceSendAgain = true
                    presenceForce = presenceForce || forcePass
                    continue
                }
                if view != nil { presenceClaimMayBeActive = true }
                // Clear before dispatch so a dropped response cannot make a return to the prior view skip its update.
                reportedView = nil
                do {
                    try await client.reportPresence(token: liveToken, view: view, cookieHeader: cookies)
                    if self.presenceGeneration == generation, self.client === client, self.web === web {
                        reportedView = .some(view?.key)
                        if view == nil { presenceClaimMayBeActive = false }
                    }
                } catch {
                    // Keep reportedView and presenceClaimMayBeActive so the next heartbeat or transition retries.
                }
            } while self.presenceGeneration == generation && presenceSendAgain && !Task.isCancelled
        }
    }
}

/// Lets exactly one of two racing tasks finish a wait. Both run on the main actor.
@MainActor
private final class FinishOnce {
    private var done = false
    func claim() -> Bool {
        if done { return false }
        done = true
        return true
    }
}
