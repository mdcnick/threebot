import Foundation
#if canImport(CoreFoundation)
import CoreFoundation
#endif

/// Which APNs host a device token belongs to. It follows the app's `aps-environment` entitlement:
/// a development-signed build gets sandbox tokens, which `api.push.apple.com` refuses.
public enum APNsEnvironment: String, Sendable, Equatable {
    case production
    case sandbox

    /// From the entitlement's value (`development` or `production`), as the app's Info.plist copies it.
    public init?(apsEnvironment value: String?) {
        switch value?.trimmingCharacters(in: .whitespaces).lowercased() {
        case "production": self = .production
        case "development": self = .sandbox
        default: return nil
        }
    }

    /// From the app's embedded provisioning profile (`embedded.mobileprovision`), the signature the
    /// token actually follows: a Release build signed with a development profile still gets sandbox
    /// tokens. The profile is a signed CMS envelope around a plain XML property list, so the value is
    /// read from the `aps-environment` key's `<string>` without decoding the signature. nil when the
    /// data is not a profile or names no environment (the Simulator and tests have none).
    public init?(provisioningProfile data: Data) {
        // ISO Latin 1 maps every byte to one character, so the binary envelope never stops the search.
        guard let text = String(data: data, encoding: .isoLatin1),
              let key = text.range(of: "<key>aps-environment</key>") else { return nil }
        let rest = text[key.upperBound...]
        guard let open = rest.range(of: "<string>"),
              rest[rest.startIndex..<open.lowerBound].allSatisfy(\.isWhitespace),
              let close = rest.range(of: "</string>", range: open.upperBound..<rest.endIndex) else { return nil }
        self.init(apsEnvironment: String(rest[open.upperBound..<close.lowerBound]))
    }
}

/// The device token as the gateway stores it: lowercase hex, two characters per byte.
public enum DeviceToken {
    public static func hex(_ token: Data) -> String {
        token.map { String(format: "%02x", $0) }.joined()
    }
}

/// What a notification is about, and where tapping it goes. The gateway sends `url` (an app route
/// such as `/?bot=<slug>&thread=<id>`) and the parts it was built from (`bot`, `room`, `thread`),
/// plus `tag` and `kind`. A notification is external input: every field is checked, and the app
/// only ever opens a page on the gateway it already has.
public enum NotificationLink {
    // The same patterns as shared/deep-link.mts and server/push.mts.
    private static let room = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{1,64}$")
    private static let thread = try! NSRegularExpression(pattern: "^[\\w:.-]{1,256}$")

    /// The page a tapped notification opens: its `url` when that is a path on this gateway, else
    /// the route its `room`, or `bot` and `thread`, name. nil when nothing valid is left.
    public static func target(for userInfo: [AnyHashable: Any], on origin: GatewayOrigin) -> URL? {
        if let path = userInfo["url"] as? String, let url = sameOriginPath(path, on: origin) { return url }
        return route(bot: userInfo["bot"] as? String, room: userInfo["room"] as? String, thread: userInfo["thread"] as? String, on: origin)
    }

    /// `/?room=<id>` or `/?bot=<reference>[&thread=<id>]`, built as `appRouteUrl` builds it.
    public static func route(bot: String?, room: String?, thread: String?, on origin: GatewayOrigin) -> URL? {
        var components = URLComponents(url: origin.url, resolvingAgainstBaseURL: false)!
        if let room, matches(room, Self.room) {
            components.queryItems = [URLQueryItem(name: "room", value: room)]
        } else if let bot, BotLink.isValidReference(bot) {
            var items = [URLQueryItem(name: "bot", value: bot)]
            if let thread, matches(thread, Self.thread) { items.append(URLQueryItem(name: "thread", value: thread)) }
            components.queryItems = items
        } else {
            return nil
        }
        return components.url
    }

    /// The notification's tag, which a later "resolved" push names to take it back.
    public static func tag(in userInfo: [AnyHashable: Any]) -> String? {
        guard let tag = userInfo["tag"] as? String, !tag.isEmpty, tag.count <= 512 else { return nil }
        return tag
    }

    /// The gateway address a notification came from (`originHash`: 16 lowercase hex characters, the
    /// app's own key for a gateway), or nil when it carries none or a malformed one.
    public static func originHash(in userInfo: [AnyHashable: Any]) -> String? {
        guard let value = userInfo["originHash"] as? String, isOriginHash(value) else { return nil }
        return value
    }

    /// Whether a notification may act on the gateway the app shows (whose key is `originHash`): open
    /// its route, or take back a notice. With a gateway open, only a notice carrying that same
    /// `originHash` may: one without it can't be tied to this gateway, so it never falls through to
    /// it. With none open (`originHash` nil), only a notice that names no gateway may. One that
    /// carries a malformed value never may.
    public static func belongs(_ userInfo: [AnyHashable: Any], toOriginHash originHash: String?) -> Bool {
        guard let originHash else { return userInfo["originHash"] == nil }
        return self.originHash(in: userInfo) == originHash
    }

    /// 16 lowercase hex characters, as the gateway checks it.
    public static func isOriginHash(_ value: String) -> Bool {
        value.utf8.count == 16 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    /// A background push that says a waiting request was answered: remove the notice with its tag.
    public static func isResolution(_ userInfo: [AnyHashable: Any]) -> Bool {
        userInfo["kind"] as? String == "resolved" && tag(in: userInfo) != nil
    }

    private enum ParsedTimestamp: Equatable {
        case absent
        case valid(Date)
        case malformed
    }

    private static func parseSentAt(in userInfo: [AnyHashable: Any]) -> ParsedTimestamp {
        guard let raw = userInfo["sentAt"] else { return .absent }
        if raw is Bool { return .malformed }
        #if canImport(CoreFoundation)
        if let number = raw as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() { return .malformed }
        #endif
        let ms: Double
        if let value = raw as? Double { ms = value }
        else if let value = raw as? Int { ms = Double(value) }
        else if let value = raw as? Int64 { ms = Double(value) }
        else if let value = raw as? Float { ms = Double(value) }
        else if let value = raw as? NSNumber { ms = value.doubleValue }
        else { return .malformed }
        guard ms.isFinite && ms > 0 else { return .malformed }
        return .valid(Date(timeIntervalSince1970: ms / 1_000))
    }

    /// When the gateway sent a notice or a resolution (`sentAt`, milliseconds since 1970 on the
    /// gateway's clock), or nil when absent or malformed.
    public static func sentAt(in userInfo: [AnyHashable: Any]) -> Date? {
        if case .valid(let date) = parseSentAt(in: userInfo) { return date }
        return nil
    }

    /// Whether a resolution takes back this delivered notice: the same tag from the same gateway,
    /// sent before the resolution was. iOS may hold a background push for a while, so a late one must
    /// not remove a newer request in the same conversation (same tag, sent after it). Both carry the
    /// gateway's `sentAt`, so they are compared on one clock however far the phone's is off; only a
    /// notice genuinely missing `sentAt` (from an older gateway) falls back to when this phone
    /// received it. A resolution without `sentAt` removes only a notice without one too. A malformed
    /// `sentAt` on either payload never removes a notice.
    public static func resolution(_ resolution: [AnyHashable: Any], removes delivered: [AnyHashable: Any], deliveredAt: Date) -> Bool {
        guard isResolution(resolution), let tag = tag(in: resolution), self.tag(in: delivered) == tag else { return false }
        guard originHash(in: resolution) == originHash(in: delivered) else { return false }
        let deliveredStamp = parseSentAt(in: delivered)
        if case .malformed = deliveredStamp { return false }
        switch parseSentAt(in: resolution) {
        case .malformed:
            return false
        case .absent:
            // An older gateway's unstamped resolution only takes back an unstamped notice: a stamped
            // one came from a newer gateway, which stamps its resolutions too.
            if case .absent = deliveredStamp { return true }
            return false
        case .valid(let resolutionSentAt):
            switch deliveredStamp {
            case .malformed:
                return false
            case .valid(let deliveredSentAt):
                return deliveredSentAt <= resolutionSentAt
            case .absent:
                return deliveredAt <= resolutionSentAt
            }
        }
    }

    /// A gateway path (`/...`, never `//host`) resolved on the origin, or nil.
    static func sameOriginPath(_ path: String, on origin: GatewayOrigin) -> URL? {
        guard path.hasPrefix("/"), !path.hasPrefix("//"), !path.contains("\\"), path.count <= 2_048,
              let url = URL(string: path, relativeTo: origin.url)?.absoluteURL, origin.matches(url) else { return nil }
        return url
    }

    static func matches(_ value: String, _ pattern: NSRegularExpression) -> Bool {
        pattern.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)) != nil
    }
}

/// A notification's routing fields, read once from its `userInfo`. A `[AnyHashable: Any]` can't
/// cross from the notification center's callbacks to the main actor under Swift 6; this can. Fields
/// that are not strings are left out, as `NotificationLink` would ignore them, except `originHash`:
/// one that is present but not a string stays present (as "") so it still reads as malformed.
public struct PushNotice: Equatable, Sendable {
    public var url: String?
    public var bot: String?
    public var room: String?
    public var thread: String?
    public var tag: String?
    public var kind: String?
    public var originHash: String?
    public var sentAt: Double?
    public var hasMalformedSentAt: Bool

    public init(userInfo: [AnyHashable: Any]) {
        url = userInfo["url"] as? String
        bot = userInfo["bot"] as? String
        room = userInfo["room"] as? String
        thread = userInfo["thread"] as? String
        tag = userInfo["tag"] as? String
        kind = userInfo["kind"] as? String
        originHash = userInfo["originHash"].map { $0 as? String ?? "" }
        if userInfo["sentAt"] != nil {
            if let date = NotificationLink.sentAt(in: userInfo) {
                sentAt = date.timeIntervalSince1970 * 1_000
                hasMalformedSentAt = false
            } else {
                sentAt = nil
                hasMalformedSentAt = true
            }
        } else {
            sentAt = nil
            hasMalformedSentAt = false
        }
    }

    /// The same fields as a `userInfo`, for `NotificationLink` and `PushView`.
    public var userInfo: [AnyHashable: Any] {
        var info: [AnyHashable: Any] = [:]
        let strings: [(String, String?)] = [("url", url), ("bot", bot), ("room", room), ("thread", thread), ("tag", tag), ("kind", kind), ("originHash", originHash)]
        for (key, value) in strings { if let value { info[key] = value } }
        if hasMalformedSentAt { info["sentAt"] = "" }
        else if let sentAt { info["sentAt"] = NSNumber(value: sentAt) }
        return info
    }
}

/// What the app has on screen, in the gateway's presence terms: a room, a conversation, or a Bot's
/// chat. The gateway holds back a push about what this iPhone is showing; the app also uses it to
/// keep a notice for the open conversation from showing while the app is in front.
public struct PushView: Equatable, Sendable {
    // ROOM_VIEW and THREAD_VIEW in server/push.mts: what a presence report may name.
    private static let roomView = try! NSRegularExpression(pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
    private static let threadView = try! NSRegularExpression(pattern: "^[A-Za-z0-9][A-Za-z0-9:_.%-]{0,299}$")

    public var bot: String?
    public var room: String?
    public var thread: String?

    public init(bot: String? = nil, room: String? = nil, thread: String? = nil) {
        self.bot = bot
        self.room = room
        self.thread = thread
    }

    /// From the page's address: its `room`, `bot` and `thread` parameters, when valid. The page
    /// keeps them in the address while a room or Bot is open (shared/deep-link.mts).
    public static func current(page url: URL?, on origin: GatewayOrigin) -> PushView? {
        guard let url, origin.matches(url) else { return nil }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let value = { (name: String) in items.first { $0.name == name }?.value }
        let room = value("room").flatMap { NotificationLink.matches($0, roomView) ? $0 : nil }
        let bot = value("bot").flatMap { BotLink.isValidReference($0) ? $0 : nil }
        let thread = value("thread").flatMap { NotificationLink.matches($0, threadView) ? $0 : nil }
        if room == nil && bot == nil { return nil }
        return PushView(bot: room == nil ? bot : nil, room: room, thread: room == nil && bot != nil ? thread : nil)
    }

    /// The gateway's key for this view: a room wins over a thread, and a thread over the Bot.
    public var key: String? {
        if let room { return "room:\(room)" }
        if let thread { return "thread:\(thread)" }
        if let bot { return "bot:\(bot)" }
        return nil
    }

    /// Whether a notification is about exactly what this view shows, by the gateway's own rule.
    public func shows(_ userInfo: [AnyHashable: Any]) -> Bool {
        let room = userInfo["room"] as? String, thread = userInfo["thread"] as? String, bot = userInfo["bot"] as? String
        let target: String? = room.map { "room:\($0)" } ?? thread.map { "thread:\($0)" } ?? bot.map { "bot:\($0)" }
        return target != nil && target == key && userInfo["kind"] as? String != "resolved"
    }

    /// Whether a notification is about what this view shows on the gateway whose key is `originHash`.
    /// Two gateways can each have a Bot with the same slug, so the notice must belong to this one.
    public func shows(_ userInfo: [AnyHashable: Any], forOriginHash originHash: String?) -> Bool {
        NotificationLink.belongs(userInfo, toOriginHash: originHash) && shows(userInfo)
    }
}

/// The Notifications section's state, gathered from iOS, the gateway and the last request.
public struct PushStatus: Equatable, Sendable {
    public enum Permission: Equatable, Sendable { case notDetermined, denied, allowed }
    public enum Gateway: Equatable, Sendable {
        case unknown
        /// A gateway from before native push (`apnsConfigured` absent): it never held an APNs token.
        case legacy
        /// A modern gateway currently without an APNs key (`apnsConfigured: false`): can't send now,
        /// but may still hold previously registered iPhones for when the key returns.
        case unsupported
        case supported
    }

    public var permission: Permission
    public var gateway: Gateway
    /// This iPhone's APNs token, once iOS has handed it over.
    public var token: String?
    /// Whether the gateway holds that token.
    public var registered: Bool
    /// The last thing that went wrong, in words for Settings.
    public var failure: String?
    /// The person signed out of this gateway (or turned its notifications off): the app registers
    /// again only when they turn notifications back on, not because a page loaded signed in.
    public var paused: Bool

    public init(permission: Permission = .notDetermined, gateway: Gateway = .unknown, token: String? = nil, registered: Bool = false,
                failure: String? = nil, paused: Bool = false) {
        self.permission = permission
        self.gateway = gateway
        self.token = token
        self.registered = registered
        self.failure = failure
        self.paused = paused
    }

    /// The app should send its token to the gateway: allowed, supported, a token, not yet held there.
    public var needsRegistration: Bool { !paused && permission == .allowed && gateway == .supported && token != nil && !registered }
    /// The app may ask iOS for permission: only for a gateway that can send to it, and only once.
    public var shouldAskPermission: Bool { !paused && permission == .notDetermined && gateway == .supported }
    public var canSendTest: Bool { permission == .allowed && registered }
    /// With no token to name, whether the gateway may still hold this iPhone: it said so, or
    /// notifications are allowed and iOS hasn't handed the token over yet (a cold launch), so the app
    /// can't tell. Leaving the gateway then must not pass for done. Only a confirmed legacy gateway
    /// (one from before native push, where `apnsConfigured` was absent) is known to hold nothing.
    public var mayHoldRegistrationWithoutToken: Bool { registered || (gateway != .legacy && permission == .allowed && token == nil) }

    /// Whether leaving this gateway can skip telling it to forget this iPhone: it is a confirmed
    /// legacy gateway (`apnsConfigured` absent), it never accepted a token from this app, and it
    /// doesn't say it holds this one. A modern gateway with `apnsConfigured: false` still unregisters
    /// because it may retain an earlier token until its APNs key returns.
    public func canSkipUnregister(recordedToken: String?) -> Bool {
        recordedToken == nil && gateway == .legacy && !registered
    }
    /// Settings points to the Home Screen web app only when the gateway can't send to this app.
    public var showsWebAppFallback: Bool { gateway == .legacy || gateway == .unsupported }

    /// One line for Settings.
    public var summary: String {
        if let failure { return failure }
        switch (gateway, permission) {
        case (.legacy, _), (.unsupported, _): return "This server isn’t set up to send to the iPhone app."
        case (_, _) where paused && !registered: return "Off for this server since you signed out. Turn them on to get notifications again."
        case (_, .denied): return "Notifications are off for Threebot in iOS Settings."
        case (.unknown, _): return "Checking the server…"
        case (.supported, .notDetermined): return "Turn on notifications to hear when a Bot finishes or needs you."
        case (.supported, .allowed): return registered ? "On. This iPhone gets notifications from this server." : "Registering this iPhone…"
        }
    }
}

/// Gateways the person signed out of, kept between launches: the app does not register with them
/// again on its own (a Tailscale gateway is signed in again as soon as the page loads).
public struct PushPauses {
    static let key = "pushPausedOrigins"
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func isPaused(_ origin: GatewayOrigin) -> Bool {
        stored.contains(origin.url.absoluteString)
    }

    public func pause(_ origin: GatewayOrigin) {
        defaults.set(Array(Set(stored).union([origin.url.absoluteString])).sorted(), forKey: PushPauses.key)
    }

    public func resume(_ origin: GatewayOrigin) {
        defaults.set(stored.filter { $0 != origin.url.absoluteString }, forKey: PushPauses.key)
    }

    private var stored: [String] { defaults.stringArray(forKey: PushPauses.key) ?? [] }
}

/// The device token each gateway last accepted, kept between launches: Change Server, Forget or Sign
/// Out can then tell a gateway to forget this iPhone even before iOS hands the app its token again.
public struct PushRegistrations {
    static let key = "pushRegisteredTokens"
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func token(for origin: GatewayOrigin) -> String? {
        stored[origin.url.absoluteString]
    }

    public func remember(_ token: String, for origin: GatewayOrigin) {
        var tokens = stored
        tokens[origin.url.absoluteString] = token
        defaults.set(tokens, forKey: PushRegistrations.key)
    }

    public func forget(_ origin: GatewayOrigin) {
        var tokens = stored
        tokens.removeValue(forKey: origin.url.absoluteString)
        defaults.set(tokens, forKey: PushRegistrations.key)
    }

    private var stored: [String: String] { defaults.dictionary(forKey: PushRegistrations.key) as? [String: String] ?? [:] }
}
