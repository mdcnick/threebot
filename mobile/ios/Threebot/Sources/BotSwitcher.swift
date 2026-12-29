import CryptoKit
import SwiftUI
import ThreebotCore
import UIKit
import WebKit

/// The Bot list for the native switcher: `GET /api/bots`, signed in with the page's own cookies.
@MainActor @Observable
final class BotSwitcher {
    enum State: Equatable {
        case idle, loading, loaded
        case signedOut
        case failed(String)
    }

    private(set) var bots: [BotSummary] = []
    private(set) var state: State = .idle
    private(set) var avatars: [String: UIImage] = [:]
    @ObservationIgnored private(set) var lastSignedOutAt: Date?

    private let client: GatewayClient
    private let cookieStore: WKHTTPCookieStore
    private let originKey: String
    @ObservationIgnored private var avatarRequests: [String: Int] = [:]
    @ObservationIgnored private var cacheGeneration = 0
    @ObservationIgnored private var prefetchTask: Task<Void, Never>?
    /// Set while Sign Out removes the gateway's cookies: nothing fetched with the outgoing session may
    /// land in the shared App Group cache after it is cleared.
    @ObservationIgnored private var signingOut = false

    init(origin: GatewayOrigin, cookieStore: WKHTTPCookieStore) {
        client = GatewayClient(origin: origin)
        self.cookieStore = cookieStore
        originKey = Self.originHash(for: origin.url)
    }

    func refresh() async {
        guard !signingOut else { return }
        prefetchTask?.cancel()
        prefetchTask = nil
        let generation = cacheGeneration
        if bots.isEmpty { state = .loading }
        do {
            let fetched = try await client.bots(cookieHeader: await cookieHeader(for: "/api/bots"))
            guard generation == cacheGeneration, !signingOut else { return }
            bots = fetched
            state = .loaded
            lastSignedOutAt = nil

            let slugs = fetched.map(\.slug)
            let validSlugs = Set(slugs.filter(Self.isValidSlug))
            // Drop avatars of deleted Bots from memory and from the shared App Group cache.
            for existing in Array(avatars.keys) where !validSlugs.contains(existing) {
                avatars.removeValue(forKey: existing)
            }
            Self.syncAppGroupOriginAndPrune(originKey: originKey, keepSlugs: validSlugs)

            // Clear stale in-flight tokens from the cancelled prefetch so the new pass never skips a slug.
            avatarRequests.removeAll()
            prefetchTask = Task { [weak self] in
                for slug in slugs {
                    guard let self, !Task.isCancelled, generation == self.cacheGeneration else { return }
                    await self.loadAvatar(for: slug, force: true)
                }
            }
        } catch let failure as GatewayClient.Failure {
            guard generation == cacheGeneration else { return }
            if failure == .signedOut {
                bots = []
                lastSignedOutAt = Date()
                clearAvatarCache()
            }
            state = failure == .signedOut ? .signedOut : .failed(failure.message)
        } catch {
            guard generation == cacheGeneration else { return }
            state = .failed(error.localizedDescription)
        }
    }

    func loadAvatar(for slug: String, force: Bool = false) async {
        guard Self.isValidSlug(slug), !signingOut else { return }
        if !force && avatars[slug] != nil { return }
        let generation = cacheGeneration
        if !force && avatarRequests[slug] == generation { return }
        avatarRequests[slug] = generation
        defer {
            if avatarRequests[slug] == generation {
                avatarRequests.removeValue(forKey: slug)
            }
        }
        guard let data = try? await client.avatar(slug: slug, cookieHeader: await cookieHeader(for: "/api/bots/")),
              !Task.isCancelled,
              generation == cacheGeneration,
              !signingOut,
              state != .signedOut,
              let image = UIImage(data: data) else { return }
        avatars[slug] = image
        Self.cacheAvatarInAppGroup(data: data, slug: slug, originKey: originKey)
    }

    /// Sign Out starts: in-flight Bot list and avatar fetches are dropped, and new ones are refused
    /// until `endSignOut`, so none can write avatars back after the cache is cleared.
    func beginSignOut() {
        signingOut = true
        cacheGeneration &+= 1
        prefetchTask?.cancel()
        prefetchTask = nil
        avatarRequests.removeAll()
        if state == .loading { state = .idle }
    }

    /// Sign Out finished or stopped: fetches may run again (with whatever session the page has now).
    func endSignOut() {
        signingOut = false
    }

    /// Signed out: forget the Bot list, so the next page load on this gateway fetches it again.
    func clearDirectory() {
        bots = []
        state = .idle
        lastSignedOutAt = nil
    }

    func resetSignOutCooldown() {
        lastSignedOutAt = nil
    }

    /// Cancels in-flight avatar fetches and removes all cached avatars from the shared App Group so
    /// switching gateways or signing out can never leak an old Bot icon onto a new notification.
    func clearAvatarCache() {
        cacheGeneration &+= 1
        prefetchTask?.cancel()
        prefetchTask = nil
        avatars.removeAll()
        avatarRequests.removeAll()
        guard let root = Self.appGroupAvatarsRoot() else { return }
        try? FileManager.default.removeItem(at: root)
    }

    func name(of slug: String) -> String? { bots.first { $0.slug == slug }?.name }

    private func cookieHeader(for path: String) async -> String? {
        guard let url = URL(string: path, relativeTo: client.origin.url)?.absoluteURL else { return nil }
        return GatewayCookies.header(for: url, from: await cookieStore.allCookies())
    }

    private static func appGroupAvatarsRoot() -> URL? {
        guard let bundleId = Bundle.main.bundleIdentifier,
              let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.\(bundleId)") else {
            return nil
        }
        return container.appendingPathComponent("avatars", isDirectory: true)
    }

    private static func syncAppGroupOriginAndPrune(originKey: String, keepSlugs: Set<String>) {
        guard let root = appGroupAvatarsRoot() else { return }
        let fm = FileManager.default
        let originDir = root.appendingPathComponent(originKey, isDirectory: true)
        do {
            try fm.createDirectory(at: originDir, withIntermediateDirectories: true)
            let activeFile = root.appendingPathComponent("active-origin.txt")
            try Data(originKey.utf8).write(to: activeFile, options: .atomic)
            // Remove other gateways' cached directories and any legacy flat PNGs.
            if let rootEntries = try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) {
                for entry in rootEntries {
                    let name = entry.lastPathComponent
                    if name != originKey && name != "active-origin.txt" {
                        try? fm.removeItem(at: entry)
                    }
                }
            }
            // Remove avatars for Bots that no longer exist on this gateway.
            if let cachedFiles = try? fm.contentsOfDirectory(at: originDir, includingPropertiesForKeys: nil) {
                for file in cachedFiles {
                    let stem = file.deletingPathExtension().lastPathComponent
                    if file.pathExtension != "png" || !keepSlugs.contains(stem) {
                        try? fm.removeItem(at: file)
                    }
                }
            }
        } catch {
            // Non-fatal: the Notification Service Extension falls back to the payload's embedded iconData.
        }
    }

    private static func cacheAvatarInAppGroup(data: Data, slug: String, originKey: String) {
        guard isValidSlug(slug), let root = appGroupAvatarsRoot() else { return }
        let dir = root.appendingPathComponent(originKey, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let file = dir.appendingPathComponent("\(slug).png")
            try data.write(to: file, options: .atomic)
        } catch {
            // Non-fatal: the Notification Service Extension falls back to the payload's embedded iconData.
        }
    }

    /// A gateway's key: the first 8 bytes of the SHA-256 of its address, as hex. Names its avatar
    /// folder and `active-origin.txt` in the App Group, and goes to the gateway on registration so
    /// its pushes say which gateway they came from.
    static func originHash(for url: URL) -> String {
        let digest = SHA256.hash(data: Data(url.absoluteString.lowercased().utf8))
        return digest.prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    private static func isValidSlug(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 64 else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9") || scalar == "-"
        }
    }
}
