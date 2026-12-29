import Foundation

// MARK: Count

/// How many Bots wait for the person, for the menu bar icon.
///
/// The page says it itself: its title is `(3) Threebot` while three Bots have an unread reply or need an
/// answer (`useTitleBadge` in web/src/App.tsx), and WebKit tells the app when the title changes. So a closed
/// popover asks for nothing. The page leaves out the Bot it has open, which it marks as read once it is seen;
/// until then that Bot's notice says that it has news.
public struct QuickComposeUnread: Equatable, Sendable {
    /// The page on screen is the gateway's own, and nobody has signed out of it.
    private var trusted = false
    /// The page's own count.
    private var page = 0
    /// The Bot open in the window.
    public private(set) var windowBot: String?
    /// That Bot finished a reply nobody has seen.
    private var missed = false

    public init() {}

    public var count: Int { trusted ? page + (missed ? 1 : 0) : 0 }

    /// The count in the page's title: 0 for its plain name, and for any other page's.
    public static func count(inTitle title: String?) -> Int {
        guard let title, title.hasPrefix("("), title.hasSuffix(") Threebot") else { return 0 }
        let digits = title.dropFirst().dropLast(") Threebot".count)
        guard (1...6).contains(digits.count), digits.allSatisfy({ $0.isASCII && $0.isNumber }) else { return 0 }
        return Int(digits) ?? 0
    }

    /// Signed out, hosting stopped or another server: nothing of that account counts from now on, whatever
    /// the page still on screen says, until another page is there.
    public mutating func left() { self = QuickComposeUnread() }

    /// A page of the gateway is there, with nothing said yet.
    public mutating func arrived() {
        self = QuickComposeUnread()
        trusted = true
    }

    /// The page's title, whenever it changes.
    public mutating func titled(_ title: String?) { page = Self.count(inTitle: title) }

    /// The Bot open in the window, by the page's address. The page counts the one open before by itself.
    public mutating func windowShows(_ slug: String?) {
        guard slug != windowBot else { return }
        windowBot = slug
        missed = false
    }

    /// The window can be seen: the page marks the open Bot's reply as read.
    public mutating func windowSeen() { missed = false }

    /// The page posted a notice. A finished reply carries the Bot's slug as its tag; the page counts
    /// everything else itself, also for the open Bot.
    public mutating func noticed(tag: String, windowVisible: Bool) {
        guard let windowBot, !windowVisible else { return }
        if tag == windowBot { missed = true }
        if tag.hasPrefix("waiting:\(windowBot):") { missed = false }
    }

    /// The Bot's unread reply was read in the popover. The page hears that from T3, as every other device does.
    public mutating func popoverRead(_ slug: String) {
        if slug == windowBot { missed = false }
    }

    /// The gateway said that the page's sign-in ended, while the page stayed where it is.
    public mutating func signedOut() {
        page = 0
        missed = false
    }
}

// MARK: Icon

/// What the menu bar shows for a count. In points from the bottom left; drawn in `AppDelegate`.
///
/// With nothing unread it is `QuickComposeMenuBarIcon` as ever: a template, which macOS paints for the
/// menu bar. A template has no colors of its own, so with a badge the image is not one.
public struct QuickComposeMenuBarGlyph: Equatable, Sendable {
    public enum Expression: Equatable, Sendable {
        /// Upright, two tall eyes.
        case calm
        /// A small tilt, and eyes that smile. A drawing, not a movement: Reduce Motion has nothing to stop.
        case alert
    }

    /// An eye that smiles: an arch from `left` over `top` to `right`, drawn with a round pen.
    public struct Smile: Equatable, Sendable {
        public let left: QuickComposePoint
        public let top: QuickComposePoint
        public let right: QuickComposePoint
        public static let pen = 1.5
    }

    public let expression: Expression
    /// The badge's text, nil for none.
    public let label: String?
    public let accessibilityLabel: String

    public init(unread: Int) {
        label = Self.label(for: unread)
        expression = label == nil ? .calm : .alert
        accessibilityLabel = label.map { "Threebot, \($0) unread" } ?? "Threebot"
    }

    /// 1 to 9, then 9+.
    public static func label(for unread: Int) -> String? {
        unread <= 0 ? nil : unread > 9 ? "9+" : String(unread)
    }

    public var isTemplate: Bool { label == nil }

    /// Never higher than without a badge, so it fits the lowest menu bar (22) and the head stays put.
    public static let height = QuickComposeMenuBarIcon.size
    public var width: Double { badge.map { $0.x + $0.width } ?? QuickComposeMenuBarIcon.size }

    /// At the top right corner, clear of the eyes.
    public var badge: QuickComposeMenuBarIcon.Capsule? {
        label.map { .init(x: 15, y: Self.height - Self.badgeHeight, width: $0.count > 1 ? 15 : Self.badgeHeight, height: Self.badgeHeight, radius: Self.badgeHeight / 2) }
    }
    static let badgeHeight = 10.0
    /// The menu bar shows between the head and the badge.
    public static let gap = 1.0
    public static let fontSize = 8.5
    /// Under white words, at least 4.5 to 1.
    public static let badgeColor = QuickComposeTone(0x1769EAFF)

    /// Degrees, counterclockwise about `center`: the eye by the badge goes down, out of its way.
    public var tilt: Double { expression == .alert ? -7 : 0 }
    public static let center = QuickComposePoint(x: 9, y: 9)
    public static let smiles = [5.5, 11.5].map { middle in
        Smile(left: QuickComposePoint(x: middle - 1.5, y: 7.75), top: QuickComposePoint(x: middle, y: 10.25), right: QuickComposePoint(x: middle + 1.5, y: 7.75))
    }
}
