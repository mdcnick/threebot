import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// How a page notification looks in macOS Notification Center, with the iPhone notification
/// service's rules: one group per Bot or room, a routine's name as the subtitle, and a Bot's avatar
/// only from the gateway the app shows. No UI here, so `swift test` checks every rule.
public enum NotificationParity {
    /// The largest avatar file read from the gateway or the cache.
    public static let maxAvatarBytes = 512 * 1024
    /// The widest and tallest avatar accepted, in pixels. The gateway serves 192.
    public static let maxAvatarDimension = 512
    /// The separator the page puts between a Bot's name and a routine's title.
    public static let routineSeparator = " · "

    // MARK: Title and subtitle

    /// "Bambi · Print Watchdog" shows as "Bambi" with "Print Watchdog" below it, as on the iPhone.
    /// A room's title, a title without the separator, or one with an empty side stays as it is.
    public static func splitTitle(_ raw: String, isRoom: Bool = false) -> (title: String, subtitle: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isRoom, let separator = trimmed.range(of: routineSeparator) else { return (trimmed, "") }
        let name = trimmed[..<separator.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        let routine = trimmed[separator.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !routine.isEmpty else { return (trimmed, "") }
        return (name, routine)
    }

    // MARK: Grouping

    /// The Bot or room a notification's link opens (`/?bot=<slug>` or `/?room=<id>`, as
    /// shared/deep-link.mts writes them). A malformed part is dropped, never half used.
    public struct Route: Equatable, Sendable {
        public var bot: String?
        public var room: String?
        public init(bot: String? = nil, room: String? = nil) {
            self.bot = bot
            self.room = room
        }
    }

    public static func route(fromURL url: String) -> Route {
        guard url.count <= 4096, let components = URLComponents(string: url) else { return Route() }
        let items = components.queryItems ?? []
        func value(_ name: String) -> String? {
            items.first { $0.name == name }?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let room = value("room"), isRoomId(room) { return Route(room: room) }
        if let bot = value("bot"), isBotReference(bot) { return Route(bot: bot) }
        return Route()
    }

    /// `room:<id>` or `bot:<slug>`, the iPhone's thread-id for the same notice, so each Bot or room
    /// gets its own stack and unrelated Bots never share one. Empty when nothing names either.
    public static func threadIdentifier(url: String, tag: String, avatarSlug: String?) -> String {
        let route = route(fromURL: url)
        if let room = route.room { return "room:\(room)" }
        if let bot = route.bot { return "bot:\(bot)" }
        // A waiting notice's tag is `waiting:<slug>:<thread>`; a slug has no colon.
        let parts = tag.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
        if parts.count == 3, parts[0] == "waiting", isSlug(String(parts[1])) { return "bot:\(parts[1])" }
        if let avatarSlug, isSlug(avatarSlug) { return "bot:\(avatarSlug)" }
        return ""
    }

    /// The macOS request a page notice becomes. A reused tag replaces the earlier notice, and an
    /// `originHash` scopes the identifier to one gateway so server switches never collide on shared tags.
    public static func requestIdentifier(id: String, tag: String, originHash: String? = nil) -> String {
        let scope = originHash.flatMap { isOriginHash($0) ? "\($0)-" : nil } ?? ""
        return tag.isEmpty ? "threebot-\(scope)\(id)" : "threebot-\(scope)tag-\(tag)"
    }

    // MARK: Avatar source

    /// A validated Bot avatar request on the gateway: its slug and optional `?v=<version>` token.
    public struct AvatarTarget: Equatable, Sendable {
        public let slug: String
        public let version: String?
        public init(slug: String, version: String? = nil) {
            self.slug = slug
            self.version = version
        }
    }

    /// The Bot slug and optional `?v=` version of a notice icon the app may load: only
    /// `/api/bots/<slug>/avatar.png` (with an optional `?v=<version>`) on the gateway the app shows.
    /// Anything else, another origin, a traversal, credentials or extra query, gets no avatar.
    public static func avatarTarget(icon: String, gateway: URL, isSameOrigin: (URL) -> Bool) -> AvatarTarget? {
        let icon = icon.trimmingCharacters(in: .whitespacesAndNewlines)
        // No dot segments or escapes at all: the gateway's path has neither, so nothing is decoded
        // or normalized into a different path than the one checked.
        guard !icon.isEmpty, icon.count <= 2048, !icon.contains(".."), !icon.contains("%"),
              !icon.unicodeScalars.contains(where: { $0 == "\\" || $0.properties.isWhitespace || $0.value < 0x20 || $0.value == 0x7f }),
              let resolved = URL(string: icon, relativeTo: gateway)?.absoluteURL,
              isSameOrigin(resolved),
              let components = URLComponents(url: resolved, resolvingAgainstBaseURL: false),
              components.user == nil, components.password == nil, components.fragment == nil else { return nil }
        let prefix = "/api/bots/", suffix = "/avatar.png"
        let path = components.percentEncodedPath
        guard path.hasPrefix(prefix), path.hasSuffix(suffix), path.count > prefix.count + suffix.count else { return nil }
        let slug = String(path.dropFirst(prefix.count).dropLast(suffix.count))
        guard isSlug(slug) else { return nil }
        var version: String? = nil
        if let query = components.percentEncodedQuery {
            let items = components.queryItems ?? []
            guard !query.isEmpty, items.count == 1, items[0].name == "v",
                  let value = items[0].value, isVersion(value) else { return nil }
            version = value
        }
        return AvatarTarget(slug: slug, version: version)
    }

    /// Convenience accessor returning just the validated Bot slug for a notice icon.
    public static func avatarSlug(icon: String, gateway: URL, isSameOrigin: (URL) -> Bool) -> String? {
        avatarTarget(icon: icon, gateway: gateway, isSameOrigin: isSameOrigin)?.slug
    }

    /// The one URL the app fetches for a Bot's avatar, built from the validated slug (and optional
    /// validated `?v=` version) on the gateway's origin, never from the page's raw string.
    public static func avatarURL(slug: String, version: String? = nil, gateway: URL) -> URL? {
        guard isSlug(slug), let scheme = gateway.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = gateway.host, !host.isEmpty else { return nil }
        if let version, !isVersion(version) { return nil }
        var components = URLComponents()
        components.scheme = scheme
        components.host = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        components.port = gateway.port
        components.percentEncodedPath = "/api/bots/\(slug)/avatar.png"
        if let version {
            components.queryItems = [URLQueryItem(name: "v", value: version)]
        }
        return components.url
    }

    // MARK: Avatar cache

    /// A gateway's key: the first 8 bytes of the SHA-256 of its origin (`scheme://host:port`), as
    /// 16 hex characters. Names the gateway's cache folder, so another server never shows its avatars.
    public static func originHash(for url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(), let rawHost = url.host?.lowercased(), !rawHost.isEmpty else { return nil }
        let host = rawHost.hasPrefix("[") && rawHost.hasSuffix("]") ? String(rawHost.dropFirst().dropLast()) : rawHost
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        let digest = SHA256.hash(data: Data("\(scheme)://\(host):\(port)".utf8))
        return digest.prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    /// `<Caches>/ThreebotMac/NotificationAvatars/<originHash>/`.
    public static func cacheDirectory(cachesRoot: URL, originHash: String) -> URL? {
        guard isOriginHash(originHash) else { return nil }
        return cachesRoot
            .appendingPathComponent("ThreebotMac", isDirectory: true)
            .appendingPathComponent("NotificationAvatars", isDirectory: true)
            .appendingPathComponent(originHash, isDirectory: true)
    }

    /// Encodes a validated `?v=` token's UTF-8 bytes as lowercase hex so distinct case-sensitive
    /// base64url versions (such as `Ab` vs `ab`) never collide on case-insensitive APFS volumes.
    public static func versionCacheKey(_ version: String) -> String? {
        guard isVersion(version) else { return nil }
        return Data(version.utf8).map { String(format: "%02x", $0) }.joined()
    }

    static func isVersionCacheKey(_ value: String) -> Bool {
        guard value.count >= 2, value.count <= 64, value.count % 2 == 0 else { return false }
        return value.unicodeScalars.allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
    }

    /// `<slug>.png` when unversioned, or `<slug>.<hexVersion>.png` when `?v=<version>` is present.
    /// Lowercase hex encoding prevents collisions on case-insensitive APFS, and neither slugs nor
    /// hex keys contain `.`.
    public static func cacheFile(directory: URL, slug: String, version: String? = nil) -> URL? {
        guard isSlug(slug) else { return nil }
        if let version {
            guard let key = versionCacheKey(version) else { return nil }
            return directory.appendingPathComponent("\(slug).\(key).png", isDirectory: false)
        }
        return directory.appendingPathComponent("\(slug).png", isDirectory: false)
    }

    /// Whether `name` is a cached avatar filename owned by `slug` (`<slug>.png` or `<slug>.<hexVersion>.png`).
    public static func isCacheFile(_ name: String, forSlug slug: String) -> Bool {
        guard isSlug(slug) else { return false }
        if name == "\(slug).png" { return true }
        let prefix = "\(slug).", suffix = ".png"
        guard name.hasPrefix(prefix), name.hasSuffix(suffix), name.count > prefix.count + suffix.count else { return false }
        let key = String(name.dropFirst(prefix.count).dropLast(suffix.count))
        return isVersionCacheKey(key)
    }

    /// Older cached avatar files for `slug` in the same gateway cache directory, excluding `keeping`
    /// (when set) and never matching symlinks or other Bots' files.
    public static func obsoleteCacheFiles(
        _ entries: [(url: URL, isRegularFile: Bool, isSymbolicLink: Bool)],
        slug: String,
        keeping: URL?
    ) -> [URL] {
        guard isSlug(slug) else { return [] }
        let keepName = keeping?.lastPathComponent.lowercased()
        return entries.compactMap { entry in
            guard entry.isRegularFile, !entry.isSymbolicLink,
                  isCacheFile(entry.url.lastPathComponent, forSlug: slug) else { return nil }
            if let keepName, entry.url.lastPathComponent.lowercased() == keepName { return nil }
            return entry.url
        }
    }

    /// Tracks monotonic per-key cache generations so an older in-flight avatar fetch cannot overwrite
    /// or prune a newer version (even when the newer request was served from a fresh cache hit).
    public struct CacheGenerationTracker: Sendable {
        private var generations: [String: UInt64] = [:]
        public init() {}

        public mutating func advance(for key: String) -> UInt64 {
            let next = (generations[key] ?? 0) &+ 1
            generations[key] = next
            return next
        }

        public func isCurrent(_ generation: UInt64, for key: String) -> Bool {
            generations[key] == generation
        }
    }

    /// Whether a clicked notification may route in the currently active gateway.
    /// Rejects notices tagged with another server's originHash and any click whose active gateway
    /// changed while waiting on the page's async click handler.
    public static func canOpenNotification(noticeOriginHash: String?, currentGateway: URL, startGateway: URL) -> Bool {
        guard let currentHash = originHash(for: currentGateway),
              let startHash = originHash(for: startGateway),
              currentHash == startHash else { return false }
        if let noticeOriginHash {
            return isOriginHash(noticeOriginHash) && noticeOriginHash == currentHash
        }
        return true
    }

    /// Why an avatar refresh did not return an image.
    public enum AvatarFetchFailure: Equatable, Sendable {
        case transient
        case unauthorized
        case notFound
    }

    /// Whether a cached avatar is old enough to ask the gateway again (a Bot's look may change).
    public static func needsRefresh(cachedAt: Date?, now: Date, maxAge: TimeInterval) -> Bool {
        guard let cachedAt else { return true }
        let age = now.timeIntervalSince(cachedAt)
        return age < 0 || age >= maxAge
    }

    /// Whether a stale cached avatar may still be used after a failed refresh.
    /// Never reuses a cached image after auth/missing errors, future mtimes, or past `maxStaleAge`.
    public static func canUseStaleCache(cachedAt: Date, now: Date, maxStaleAge: TimeInterval, failure: AvatarFetchFailure) -> Bool {
        guard failure == .transient else { return false }
        let age = now.timeIntervalSince(cachedAt)
        return age >= 0 && age <= maxStaleAge
    }

    /// An attachment copy the app wrote itself: `<UUID>.png`, the only names the temp sweep and
    /// `discard` may remove from the attachments folder.
    public static func isOwnedAttachmentName(_ name: String) -> Bool {
        let suffix = ".png"
        guard name.hasSuffix(suffix), name.count == 36 + suffix.count else { return false }
        return UUID(uuidString: String(name.dropLast(suffix.count))) != nil
    }

    /// Leftover attachment copies older than `maxAge` (macOS moves each one it accepts, so these are
    /// only from requests it refused). Files whose date is in the future are left alone.
    public static func staleFiles(_ entries: [(url: URL, modified: Date)], now: Date, maxAge: TimeInterval) -> [URL] {
        entries.filter { now.timeIntervalSince($0.modified) >= maxAge }.map(\.url)
    }

    // MARK: Avatar bytes

    private static let pngSignature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]

    /// Width and height from a PNG's header, or nil when it is not a PNG whose first chunk is IHDR.
    public static func pngDimensions(_ data: Data) -> (width: Int, height: Int)? {
        guard data.count >= 24 else { return nil }
        let head = [UInt8](data.prefix(24))
        guard Array(head[0..<8]) == pngSignature,
              head[8] == 0, head[9] == 0, head[10] == 0, head[11] == 13,
              Array(head[12..<16]) == Array("IHDR".utf8) else { return nil }
        func bigEndian(_ start: Int) -> Int {
            head[start..<(start + 4)].reduce(0) { ($0 << 8) | Int($1) }
        }
        return (bigEndian(16), bigEndian(20))
    }

    /// The IEND chunk every whole PNG ends with.
    private static let pngEnd: [UInt8] = [0, 0, 0, 0, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]

    /// A PNG of at most `maxAvatarBytes` and `maxAvatarDimension` on each side, the bounds the iPhone
    /// uses, that ends with IEND and that ImageIO decodes at its header's size. The header check turns
    /// away other files and oversized images before ImageIO sees them. ImageIO pads a cut short file
    /// instead of failing, so the IEND check is what keeps a truncated download from being cached or
    /// attached. If macOS still refuses an attachment, the notice is added again without it.
    public static func isValidAvatarPNG(_ data: Data) -> Bool {
        guard !data.isEmpty, data.count <= maxAvatarBytes, let size = pngDimensions(data),
              (1...maxAvatarDimension).contains(size.width), (1...maxAvatarDimension).contains(size.height),
              data.suffix(pngEnd.count).elementsEqual(pngEnd) else { return false }
        let options = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, options),
              CGImageSourceGetType(source) as String? == UTType.png.identifier,
              CGImageSourceGetCount(source) == 1,
              CGImageSourceGetStatus(source) == .statusComplete,
              let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) else { return false }
        return image.width == size.width && image.height == size.height
    }

    // MARK: Deadline

    /// The result of `work`, or nil once `seconds` pass or the caller is cancelled. `work` is
    /// cancelled then, and a step that ignores cancellation (WebKit's cookie lookup) can no longer
    /// hold the caller back.
    public static func withDeadline<T: Sendable>(_ seconds: TimeInterval, _ work: @escaping @Sendable () async -> T?) async -> T? {
        let race = DeadlineRace<T>()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                race.start(continuation, work: work, seconds: seconds)
            }
        } onCancel: {
            race.finish(nil)
        }
    }

    /// Runs `cookieHeader` then `fetch` under one `seconds` deadline.
    /// If the deadline passes or the caller cancels before `cookieHeader` finishes, `fetch` is skipped.
    public static func loadAfterCookie<T: Sendable>(
        _ seconds: TimeInterval,
        cookieHeader: @escaping @Sendable () async -> String?,
        fetch: @escaping @Sendable (String?) async -> T?
    ) async -> T? {
        await withDeadline(seconds) {
            let header = await cookieHeader()
            guard !Task.isCancelled else { return nil }
            return await fetch(header)
        }
    }

    // MARK: Validation

    /// A Bot slug as the gateway's avatar route accepts it (server/routes/bots.mts):
    /// `^[a-z0-9][a-z0-9-]{0,62}$`, so a lowercase letter or digit first and at most 63 in all.
    public static func isSlug(_ value: String) -> Bool {
        let scalars = value.unicodeScalars
        func allowed(_ scalar: Unicode.Scalar) -> Bool { ("a"..."z").contains(scalar) || ("0"..."9").contains(scalar) }
        guard let first = scalars.first, scalars.count <= 63, allowed(first) else { return false }
        return scalars.allSatisfy { allowed($0) || $0 == "-" }
    }

    public static func isOriginHash(_ value: String) -> Bool {
        value.count == 16 && value.unicodeScalars.allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
    }

    /// shared/deep-link.mts ROOM: `^[A-Za-z0-9_-]{1,64}$`.
    static func isRoomId(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 64 else { return false }
        return value.unicodeScalars.allSatisfy { isWordScalar($0) || $0 == "-" }
    }

    /// shared/deep-link.mts BOT: `^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$` (a slug, or `archived:<thread>`).
    static func isBotReference(_ value: String) -> Bool {
        guard let first = value.unicodeScalars.first, value.unicodeScalars.count <= 200,
              isWordScalar(first), first != "_" else { return false }
        return value.unicodeScalars.allSatisfy { isWordScalar($0) || $0 == "-" || $0 == ":" }
    }

    /// The gateway's `?v=` icon version: base64url, at most 32 characters.
    static func isVersion(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 32 else { return false }
        return value.unicodeScalars.allSatisfy { isWordScalar($0) || $0 == "-" }
    }

    private static func isWordScalar(_ scalar: Unicode.Scalar) -> Bool {
        ("a"..."z").contains(scalar) || ("A"..."Z").contains(scalar) || ("0"..."9").contains(scalar) || scalar == "_"
    }
}

/// Resumes its caller once, with whichever comes first: the work's result, the deadline or a cancel.
private final class DeadlineRace<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T?, Never>?
    private var result: T??
    private var tasks: [Task<Void, Never>] = []

    func start(_ continuation: CheckedContinuation<T?, Never>, work: @escaping @Sendable () async -> T?, seconds: TimeInterval) {
        lock.lock()
        // Cancelled before it started.
        if let result {
            lock.unlock()
            continuation.resume(returning: result)
            return
        }
        self.continuation = continuation
        tasks = [
            Task { self.finish(await work()) },
            Task {
                try? await Task.sleep(nanoseconds: UInt64(max(seconds, 0) * 1_000_000_000))
                self.finish(nil)
            },
        ]
        lock.unlock()
    }

    func finish(_ value: T?) {
        lock.lock()
        guard result == nil else { lock.unlock(); return }
        result = .some(value)
        let waiting = continuation, running = tasks
        continuation = nil
        tasks = []
        lock.unlock()
        running.forEach { $0.cancel() }
        waiting?.resume(returning: value)
    }
}
