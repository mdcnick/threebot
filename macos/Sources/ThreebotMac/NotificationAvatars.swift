import Foundation
import UserNotifications
#if SWIFT_PACKAGE
import ThreebotMacCore
#endif

/// A Bot's avatar for its macOS notifications, shown as the notice's image attachment.
///
/// The PNG comes from the gateway the app shows, signed in with the web view's cookies (a remote
/// gateway behind Cloudflare Access or a Threebot password needs them), and is cached per gateway
/// under Caches. A fresh cached copy answers at once. Otherwise the cookie lookup and the fetch share
/// one two second deadline, so a slow, failed or invalid fetch never holds a notice back: it is shown
/// without the image. macOS moves an attachment's file when it accepts the request, so each
/// notice gets its own fresh copy and the cache file is never handed over.
final class NotificationAvatars: @unchecked Sendable {
    static let fetchTimeout: TimeInterval = 2
    /// How long a cached avatar is used before the gateway is asked again.
    static let refreshAge: TimeInterval = 60 * 60
    /// Upper bound for reusing a cached avatar during transient refresh failures.
    static let maxStaleAge: TimeInterval = 24 * 60 * 60
    /// Attachment copies macOS did not take are removed after this long.
    static let attachmentMaxAge: TimeInterval = 10 * 60

    private enum FetchOutcome: Sendable {
        case image(Data)
        case failed(NotificationParity.AvatarFetchFailure)
    }

    private let session: URLSession
    private let cachesRoot: URL
    private let attachmentsDirectory: URL
    /// Serializes cache reads, writes, and obsolete-version pruning so concurrent fetches never delete each other's files.
    private let cacheQueue = DispatchQueue(label: "tools.swk.threebot.notification-avatars.cache")
    /// Monotonic per-(originHash, slug) generation so a slower older fetch never overwrites or prunes a newer one (hits included).
    private var cacheGenerations = NotificationParity.CacheGenerationTracker()

    init() {
        let configuration = URLSessionConfiguration.ephemeral
        // The page's cookies are passed in for each request; the session keeps none of its own.
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = Self.fetchTimeout
        configuration.timeoutIntervalForResource = Self.fetchTimeout
        session = URLSession(configuration: configuration, delegate: AvatarRedirectRefuser(), delegateQueue: nil)
        let fileManager = FileManager.default
        cachesRoot = fileManager.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? fileManager.temporaryDirectory
        attachmentsDirectory = fileManager.temporaryDirectory
            .appendingPathComponent("ThreebotMac-NotificationAttachments", isDirectory: true)
    }

    deinit { session.invalidateAndCancel() }

    /// The avatar PNG: the cached copy while fresh, else the gateway's, else a bounded stale copy
    /// on transient errors only (never after 401/403/404 or past `maxStaleAge`). When `version`
    /// changes (`?v=<look>`), its distinct cache file misses immediately without waiting for `refreshAge`.
    func png(slug: String, version: String? = nil, url: URL, originHash: String, cookieHeader: @escaping @Sendable () async -> String?) async -> Data? {
        guard let directory = NotificationParity.cacheDirectory(cachesRoot: cachesRoot, originHash: originHash),
              let file = NotificationParity.cacheFile(directory: directory, slug: slug, version: version) else { return nil }
        let now = Date()
        let key = "\(originHash)/\(slug)"
        // Advance generation atomically with cache lookup so even a fresh cache hit invalidates any
        // older in-flight fetch for the same (originHash, slug).
        let (generation, cached): (UInt64, (data: Data, modified: Date)?) = cacheQueue.sync {
            let next = cacheGenerations.advance(for: key)
            return (next, readCached(file))
        }
        if let cached, !NotificationParity.needsRefresh(cachedAt: cached.modified, now: now, maxAge: Self.refreshAge) {
            return cached.data
        }
        let outcome = await NotificationParity.loadAfterCookie(Self.fetchTimeout, cookieHeader: cookieHeader) { [self] header in
            await fetch(url, cookieHeader: header)
        } ?? .failed(.transient)
        switch outcome {
        case .image(let fresh):
            cacheQueue.sync {
                guard cacheGenerations.isCurrent(generation, for: key) else { return }
                if store(fresh, at: file, in: directory) {
                    pruneCache(in: directory, slug: slug, keeping: file)
                }
            }
            return fresh
        case .failed(let reason):
            if reason == .notFound || reason == .unauthorized {
                cacheQueue.sync {
                    guard cacheGenerations.isCurrent(generation, for: key) else { return }
                    try? FileManager.default.removeItem(at: file)
                    pruneCache(in: directory, slug: slug, keeping: nil)
                }
                return nil
            }
            guard let cached else { return nil }
            let checkTime = Date()
            if NotificationParity.canUseStaleCache(cachedAt: cached.modified, now: checkTime, maxStaleAge: Self.maxStaleAge, failure: reason) {
                return cached.data
            }
            if checkTime.timeIntervalSince(cached.modified) > Self.maxStaleAge {
                cacheQueue.sync {
                    guard cacheGenerations.isCurrent(generation, for: key) else { return }
                    try? FileManager.default.removeItem(at: file)
                }
            }
            return nil
        }
    }

    /// A fresh copy of `png` for one notice, or nil if it can't be written.
    func attachment(png: Data) -> UNNotificationAttachment? {
        let fileManager = FileManager.default
        do {
            try fileManager.createDirectory(at: attachmentsDirectory, withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
        } catch { return nil }
        removeStaleAttachments()
        let file = attachmentsDirectory.appendingPathComponent("\(UUID().uuidString).png", isDirectory: false)
        do {
            try png.write(to: file, options: [.atomic])
            return try UNNotificationAttachment(identifier: "avatar", url: file,
                                                options: [UNNotificationAttachmentOptionsTypeHintKey: "public.png"])
        } catch {
            try? fileManager.removeItem(at: file)
            return nil
        }
    }

    /// Removes a copy macOS did not take (it moves the ones it accepts).
    func discard(_ attachment: UNNotificationAttachment) {
        let url = attachment.url
        let parent = url.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL
        let expected = attachmentsDirectory.resolvingSymlinksInPath().standardizedFileURL
        guard url.isFileURL, parent == expected,
              NotificationParity.isOwnedAttachmentName(url.lastPathComponent) else { return }
        try? FileManager.default.removeItem(at: url)
    }

    /// Sweeps only the app's own `<UUID>.png` copies that are regular files, never a link or
    /// anything else that turns up in the folder.
    func removeStaleAttachments() {
        let fileManager = FileManager.default
        let keys: [URLResourceKey] = [.contentModificationDateKey, .isRegularFileKey, .isSymbolicLinkKey]
        guard let names = try? fileManager.contentsOfDirectory(at: attachmentsDirectory, includingPropertiesForKeys: keys,
                                                               options: [.skipsHiddenFiles]) else { return }
        let entries = names.compactMap { url -> (url: URL, modified: Date)? in
            guard NotificationParity.isOwnedAttachmentName(url.lastPathComponent),
                  let values = try? url.resourceValues(forKeys: Set(keys)),
                  values.isRegularFile == true, values.isSymbolicLink != true,
                  let modified = values.contentModificationDate else { return nil }
            return (url, modified)
        }
        for url in NotificationParity.staleFiles(entries, now: Date(), maxAge: Self.attachmentMaxAge) {
            try? fileManager.removeItem(at: url)
        }
    }

    private func readCached(_ file: URL) -> (data: Data, modified: Date)? {
        guard let values = try? file.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]),
              values.isRegularFile == true,
              let size = values.fileSize, size > 0, size <= NotificationParity.maxAvatarBytes,
              let modified = values.contentModificationDate,
              let data = try? Data(contentsOf: file),
              NotificationParity.isValidAvatarPNG(data) else { return nil }
        return (data, modified)
    }

    /// An atomic write: a failure leaves whatever file was there, a valid stale copy or another
    /// writer's, untouched. Returns whether the write succeeded so callers only prune old versions after.
    @discardableResult
    private func store(_ data: Data, at file: URL, in directory: URL) -> Bool {
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            try data.write(to: file, options: [.atomic])
            return true
        } catch {
            return false
        }
    }

    /// Removes older cached versions for `slug` in `directory` (for example after `?v=` changes or 404).
    private func pruneCache(in directory: URL, slug: String, keeping: URL?) {
        let fileManager = FileManager.default
        let keys: [URLResourceKey] = [.isRegularFileKey, .isSymbolicLinkKey]
        guard let urls = try? fileManager.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys,
                                                              options: [.skipsHiddenFiles]) else { return }
        let entries = urls.compactMap { url -> (url: URL, isRegularFile: Bool, isSymbolicLink: Bool)? in
            guard let values = try? url.resourceValues(forKeys: Set(keys)) else { return nil }
            return (url, values.isRegularFile == true, values.isSymbolicLink == true)
        }
        for obsolete in NotificationParity.obsoleteCacheFiles(entries, slug: slug, keeping: keeping) {
            try? fileManager.removeItem(at: obsolete)
        }
    }

    /// GET the avatar with a hard size cap, no redirects and the request's own timeout.
    private func fetch(_ url: URL, cookieHeader: String?) async -> FetchOutcome {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.fetchTimeout)
        request.setValue("image/png", forHTTPHeaderField: "Accept")
        if let cookieHeader { request.setValue(cookieHeader, forHTTPHeaderField: "Cookie") }
        do {
            let (bytes, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse else { return .failed(.transient) }
            if http.statusCode == 401 || http.statusCode == 403 || (300...399).contains(http.statusCode) {
                return .failed(.unauthorized)
            }
            if http.statusCode == 404 { return .failed(.notFound) }
            guard http.statusCode == 200, http.url.map({ $0 == url }) ?? true else { return .failed(.transient) }
            if let type = http.value(forHTTPHeaderField: "Content-Type"), !type.lowercased().hasPrefix("image/png") { return .failed(.transient) }
            if http.expectedContentLength > Int64(NotificationParity.maxAvatarBytes) { return .failed(.transient) }
            var data = Data()
            data.reserveCapacity(min(Int(max(http.expectedContentLength, 0)), NotificationParity.maxAvatarBytes))
            for try await byte in bytes {
                data.append(byte)
                if data.count > NotificationParity.maxAvatarBytes { return .failed(.transient) }
            }
            return NotificationParity.isValidAvatarPNG(data) ? .image(data) : .failed(.transient)
        } catch {
            return .failed(.transient)
        }
    }
}

/// A redirect would carry the page's cookies elsewhere, and from a signed-in route it means the
/// session is gone; either way the notice is shown without the avatar.
private final class AvatarRedirectRefuser: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
