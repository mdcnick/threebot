import Foundation

/// Quick compose's layout and surfaces with no UI: where each Bot stands on the ground line, where
/// the chat's caret points, how its bubbles stack, and the popover's colors.

// MARK: Ground line

/// The row of Bots in the popover's top part, in the order of Threebot's sidebar: the main Bot first,
/// largest and with a star, then the pinned Bots, then a thin line and the rest. Everyone's
/// feet touch one line. Each slot is as wide as its Bot's face or name needs, so a name is never
/// squeezed: a row that does not fit scrolls. The main Bot stays where it is then, with the line right
/// after it, and only the others scroll beside it.
public struct QuickComposeStage: Equatable, Sendable {
    public struct Slot: Equatable, Sendable {
        public let slug: String
        /// The slot's middle in the row's own space, before any scrolling.
        public let center: Double
        public let width: Double
        /// The round avatar's diameter; other shapes keep their proportion to it.
        public let face: Double
        /// A thin line before this Bot: the first one neither main nor pinned, after at least one that is,
        /// or the first one that scrolls beside a main Bot that does not.
        public let hasDivider: Bool
        /// The main Bot, with its star.
        public let isFeatured: Bool

        /// The selected Bot's capsule: snug around the face and the name, centered on the slot, its
        /// top just over the face, so a hop, a thought bubble or a dot rises out of it. The one under the
        /// pointer has the same shape.
        public var pillWidth: Double { width - QuickComposeStage.slotGap }
        public var pillTop: Double { QuickComposeStage.ground - face - QuickComposeStage.pillPadding }
        public var pillHeight: Double { QuickComposeStage.labelBottom + QuickComposeStage.pillPadding - pillTop }

        /// How high a hop lifts the Bot: a fifth of its size, or less when its stretched head would come too
        /// near the popover's edge. `head` is where the head starts below the face's top, negative for a tall
        /// shape.
        public func hop(head: Double = 0) -> Double {
            let room = QuickComposeStage.ground - QuickComposeStage.clearance - (face - head) * (1 + QuickComposeStage.hopStretch)
            return max(min(face * 0.2, room), 0)
        }

        /// How far below the popover's edge the Bot's head stays when it is highest without a hop: chosen, under
        /// the pointer, and at the top of its breath or bounce, all at once.
        public func headroom(head: Double = 0) -> Double {
            QuickComposeStage.ground - (face - head) * QuickComposeStage.raise * (1 + QuickComposeLiving.fullStretch) - QuickComposeStage.hoverLift
        }
    }

    public static let mainFace = 70.0
    public static let pinnedFace = 64.0
    public static let regularFace = 46.0
    public static let dividerWidth = 13.0
    /// The room kept free at each end of the row.
    public static let margin = 7.0
    /// The caret keeps this far from the ends of the row.
    public static let caretMargin = 30.0
    /// The caret's own half, which it keeps clear of a main Bot that stays.
    public static let caretHalfWidth = 14.0

    /// The line every Bot stands on, from the popover's top. The main Bot's face starts 22 points down and its
    /// capsule 16, clear of the popover's rounded edge.
    public static let ground = 92.0
    /// No Bot's head comes nearer to the popover's edge than this, whatever it does.
    static let clearance = 6.0
    public static let labelGap = 4.0
    public static let labelHeight = 15.0
    static var labelBottom: Double { ground + labelGap + labelHeight }
    /// The caret stands in the row's last points, below every capsule.
    public static let caretHeight = 8.0
    public static let rowHeight = 126.0
    /// The capsule's room above the face and below the name, and beside the wider of the two.
    static let pillPadding = 6.0
    static let pillSide = 6.0
    /// Between two neighbors' capsules.
    static let slotGap = 4.0
    /// The widest a name gets before it is cut, for a very long one.
    public static let longestLabel = 120.0
    /// How much a hop stretches the body at its highest.
    public static let hopStretch = 0.08
    /// How much larger the chosen Bot is, and the one under the pointer, which also stands this much higher.
    public static let raise = 1.04
    public static let hoverLift = 2.0

    /// The buttons in the popover's top right corner, one over the other.
    public static let cornerButton = 26.0
    public static let cornerInset = 8.0
    /// The row's part of the popover: it ends before the corner buttons, so no Bot is ever under them.
    public static let railWidth = popoverWidth - cornerButton - cornerInset - 2

    public let slots: [Slot]
    /// The row's full width: the part in view, or more when it scrolls.
    public let contentWidth: Double
    /// The part of the row in view.
    public let width: Double
    /// Where the part that scrolls begins: after the main Bot and its line when that Bot stays, else 0.
    public let railStart: Double

    /// `labels` is how wide each Bot's name is drawn when selected, its widest. A row that fits is
    /// centered in the popover as far as the corner buttons allow.
    public init(bots: [QuickComposeBot], labels: [String: Double], width: Double = railWidth) {
        self.width = width
        let divided = bots.firstIndex { $0.tier == .regular }.flatMap { $0 > 0 ? $0 : nil }
        let faces = bots.map { Self.face(of: $0.tier) }
        let widths = zip(bots, faces).map { bot, face in
            max(face, min((labels[bot.slug] ?? 0).rounded(.up), Self.longestLabel)) + 2 * Self.pillSide + Self.slotGap
        }
        let used = widths.reduce(divided == nil ? 0 : Self.dividerWidth, +)
        // With the main Bot kept in place the one line is after it, whoever comes next.
        let keepsMain = used + 2 * Self.margin > width && bots.count > 1 && bots[0].tier == .main
        let line = keepsMain ? 1 : divided
        let room = keepsMain ? widths.reduce(Self.dividerWidth, +) : used
        railStart = keepsMain ? Self.margin + widths[0] + Self.dividerWidth : 0
        contentWidth = max(width, room + 2 * Self.margin)
        var x = max(min((Self.popoverWidth - room) / 2, contentWidth - Self.margin - room), Self.margin)
        var slots: [Slot] = []
        for (index, bot) in bots.enumerated() {
            let hasDivider = index == line
            if hasDivider { x += Self.dividerWidth }
            slots.append(Slot(slug: bot.slug, center: x + widths[index] / 2, width: widths[index], face: faces[index], hasDivider: hasDivider,
                              isFeatured: bot.tier == .main))
            x += widths[index]
        }
        self.slots = slots
    }

    static func face(of tier: QuickComposeBot.Tier) -> Double {
        switch tier {
        case .main: return mainFace
        case .pinned: return pinnedFace
        case .regular: return regularFace
        }
    }

    /// The free room before the first slot.
    public var leading: Double {
        guard let first = slots.first else { return 0 }
        return first.center - first.width / 2
    }

    public var scrolls: Bool { contentWidth > width }

    /// The main Bot stays while the others scroll.
    public var keepsMain: Bool { railStart > 0 }
    /// The Bots that scroll, or all of them in a row that fits.
    public var rail: ArraySlice<Slot> { slots.dropFirst(keepsMain ? 1 : 0) }
    /// How wide those are together, with the free room at their ends.
    public var railContentWidth: Double { contentWidth - railStart }

    /// Which ends of the part that scrolls fade out, with it moved by `scroll` (0 at rest, negative once
    /// scrolled): those with more Bots beyond them.
    public func fades(scroll: Double) -> (leading: Bool, trailing: Bool) {
        (scrolls && scroll < -1, scrolls && scroll + contentWidth > width + 1)
    }

    public func center(of slug: String?) -> Double? {
        guard let slug else { return nil }
        return slots.first { $0.slug == slug }?.center
    }

    /// How much the caret for a Bot follows the scrolling: not at all for a main Bot that stays.
    public func follow(_ slug: String?) -> Double { keepsMain && slug == slots[0].slug ? 0 : 1 }

    /// Where the caret's tip stands for a Bot of this row, nil for none.
    public func caret(of slug: String?, scroll: Double) -> Double? {
        center(of: slug).map { Self.caret(center: $0, scroll: scroll, follow: follow(slug), railStart: railStart, width: width) }
    }

    /// Where the caret's tip stands in the popover for a Bot at `center`, with what scrolls moved by
    /// `scroll` (0 at rest, negative once scrolled). It follows the Bot and stops at the edge when the Bot
    /// is scrolled out of view, before it would come under a main Bot that stays. `follow` is between 0 and
    /// 1 only on the way from that one to another Bot or back.
    public static func caret(center: Double, scroll: Double, follow: Double = 1, railStart: Double = 0, width: Double = railWidth) -> Double {
        let first = caretMargin + follow * (max(railStart + caretHalfWidth, caretMargin) - caretMargin)
        return min(max(center + follow * scroll, first), max(width - caretMargin, first))
    }

    /// Which way the chat moves on a switch: 1 to a Bot further right, -1 to one further left.
    public func travel(from old: String?, to new: String?) -> Double {
        guard let from = center(of: old), let to = center(of: new), from != to else { return 0 }
        return to > from ? 1 : -1
    }

    // MARK: Popover size

    public static let popoverWidth = 480.0
}

// MARK: Popover height

/// How high the popover and its chat are. Closed, the popover is as high as the Bots, the slim line
/// under them, a notice if there is one, and the composer, so it grows with a wrapped draft. Open, it
/// is as high as the screen allows, and the chat gives way to the composer. It never outgrows the
/// screen: on a very short one the composer stops growing sooner, and its draft scrolls, and a notice
/// gets less room. Nothing in it ever lies on the composer.
public struct QuickComposeLayout: Equatable, Sendable {
    /// The slim line under the Bots, with the button that opens the chat.
    public static let barHeight = 26.0
    /// The most it ever is. The Bots and the chat are laid out this high once and for all, from the popover's
    /// top, so a change of its height only shows more or less of them.
    public static let openHeight = 640.0
    /// What the composer leaves of an open chat, enough for a notice over it.
    static let minimumChatHeight = 60.0
    /// Kept free below the popover, and the least of it on a screen too short for `smallest` otherwise.
    static let screenMargin = 24.0
    static let leastScreenMargin = 16.0
    /// The closed popover with one line in the composer and one of a notice.
    static var smallest: Double { QuickComposeStage.rowHeight + barHeight + lineHeight + QuickComposeComposer.room(QuickComposeComposer.row) }

    /// The most the popover may be on a screen this high.
    static func budget(available: Double) -> Double {
        max(available - screenMargin, min(available - leastScreenMargin, smallest), 0)
    }

    public let height: Double
    /// The composer's text box: as high as the draft wants, or as the screen has room for.
    public let composer: Double
    /// The closed popover's room for its notice, between the slim line and the composer: `noticeHeight`,
    /// or as much of it as fits.
    public let notice: Double
    /// The chat's height once open. The same while closed, so a chat laid out unseen is ready to show.
    public let chatHeight: Double

    /// `available` is the screen's visible height, `composer` what the draft wants for its text box, and
    /// `notice` how high what the closed popover says above the composer wants to be, 0 for nothing. The
    /// open one floats it over the chat.
    public init(expanded: Bool, available: Double, composer wanted: Double, notice asked: Double = 0) {
        let budget = Self.budget(available: available), open = min(Self.openHeight, budget)
        let top = QuickComposeStage.rowHeight + Self.barHeight
        func box(above: Double) -> Double {
            min(wanted, max(budget - top - above - QuickComposeComposer.room(0), QuickComposeComposer.row))
        }
        // Beside a composer one line high.
        let room = max(budget - top - QuickComposeComposer.room(QuickComposeComposer.row), 0)
        let notice = expanded ? 0 : asked <= room ? asked : room >= Self.pillHeight ? Self.pillHeight : min(room, Self.lineHeight)
        self.notice = notice
        let opened = box(above: Self.minimumChatHeight), closed = box(above: notice)
        composer = expanded ? opened : closed
        height = expanded ? open : min(top + notice + QuickComposeComposer.room(closed), open)
        chatHeight = max(open - top - QuickComposeComposer.room(opened), 0)
    }

    /// A notice in its pill, with one line or two, and on a very short screen a bare line without one.
    static let pillHeight = 38.0
    static let tallPillHeight = 52.0
    static let lineHeight = 18.0

    /// The room a notice wants whose words are `text` wide where one line holds `room`.
    public static func noticeHeight(text: Double, room: Double) -> Double { text <= room ? pillHeight : tallPillHeight }

    /// How a notice is drawn in the room it got: its lines, and whether its pill fits around them.
    public static func noticeStyle(height: Double) -> (lines: Int, pill: Bool) { (height >= tallPillHeight ? 2 : 1, height >= pillHeight) }

    /// The room for a notice or the jump button over the end of an open chat this high.
    public static func floatingRoom(chat: Double) -> Double { chat >= minimumChatHeight ? tallPillHeight : min(chat, lineHeight) }
}

// MARK: Upkeep

/// What runs beside the watch while the popover is open. Each part ends as soon as its reason does, so
/// none is left behind by a close, a sign-out, another server, or Reduce Motion turned on meanwhile.
public struct QuickComposeUpkeep: Equatable, Sendable {
    /// Bots are on screen: they may move as far as Reduce Motion lets them.
    public let faces: Bool
    /// The monitor of the person's own scrolling, over the chat and the rest of the popover.
    public let scrollMonitor: Bool
    /// The timed blinks and glances.
    public let blinks: Bool

    /// `shown` ends as the popover starts to close. A signed-out popover, or one still loading, has no Bots.
    public init(shown: Bool, hasBots: Bool, reduceMotion: Bool) {
        faces = shown && hasBots
        scrollMonitor = faces
        blinks = faces && !reduceMotion
    }
}

// MARK: Chat drawer

/// Whether the chat is open under the Bots. Every opening of the popover starts with it closed.
public struct QuickComposeDrawer: Equatable, Sendable {
    public private(set) var expanded = false
    /// The chosen Bot's replies that have not been in view: they came while the chat was closed, or
    /// while its reader was further up.
    public private(set) var unseen = 0
    /// Open, but the popover is still on its way to the height that shows it. The chat is laid out in full
    /// behind the popover's edge all along, so what it says is in view then nobody has seen yet.
    public private(set) var revealing = false

    public init() {}

    mutating func set(expanded: Bool, revealing: Bool = false) {
        self.expanded = expanded
        self.revealing = expanded && revealing
    }

    mutating func revealed() { revealing = false }

    mutating func arrived(replies: Int) { unseen += replies }

    /// The newest message is in view.
    mutating func caughtUp() { unseen = 0 }

    mutating func switched(unseen: Int) { self.unseen = unseen }

    /// The words on the button. `unread` is what T3 says about the chosen Bot, for a reply from
    /// before the popover opened.
    public func title(unread: Bool) -> String {
        if expanded { return "Hide chat" }
        if unseen > 0 { return unseen == 1 ? "1 new reply" : "\(unseen) new replies" }
        return unread ? "New reply" : "Recent chat"
    }

    /// The button says there is something new.
    public func hasNews(unread: Bool) -> Bool { !expanded && (unseen > 0 || unread) }

    /// The button for VoiceOver, which also hears whose chat it is.
    public func accessibilityLabel(botName: String, unread: Bool) -> String {
        if expanded { return "Hide chat with \(botName)" }
        return "Show recent chat with \(botName)" + (hasNews(unread: unread) ? ", \(title(unread: unread).lowercased())" : "")
    }

    public var accessibilityHint: String {
        expanded ? "Leaves only the Bots and the message field" : "Opens the chat above the message field"
    }

    /// Whether the chat's report that its end came into view counts. A closed chat is still laid out, and
    /// what it reports must not end the place its reader left.
    public func hears(bottomVisible visible: Bool, following: Bool) -> Bool { expanded || !visible || following }
}

// MARK: Composer

/// The composer's row: the attach button, the draft and the send button. The buttons are squares as
/// high as one line's text box, so all three share one middle, and they keep to the last line when
/// the draft wraps.
public enum QuickComposeComposer {
    /// The buttons' sides, and the text box's height with one line in it.
    public static let row = 28.0
    static let maximumHeight = 120.0
    /// Around the row inside the pill, the pill's distance from the popover's edges, and from what is
    /// above it.
    public static let padding = 8.0
    public static let margin = 12.0
    public static let gap = 8.0

    /// The pill around a text box `height` points high: a capsule with one line in it, and with more of them
    /// the same corners further apart.
    public static func pill(_ height: Double) -> Double { height + 2 * padding }
    public static let radius = 22.0

    /// All the room at the popover's bottom for a text box `height` points high.
    public static func room(_ height: Double) -> Double { pill(height) + margin + gap }

    /// The free room above and below the text that puts one line in the middle of the row.
    public static func inset(line: Double) -> Double { max((row - line) / 2, 0) }

    /// The text box's height for text `used` points high.
    public static func height(used: Double, line: Double) -> Double {
        min(max(max(used, line) + 2 * inset(line: line), row).rounded(.up), maximumHeight)
    }
}

/// What the composer's pill is painted with. Its fill and its edge lie on the very same outline, the pill's
/// own bounds with `QuickComposeComposer.radius`, and on Liquid Glass there is no fill at all: a second
/// shape inside the glass would have to match its rim to the pixel, so the glass itself is tinted instead.
public struct QuickComposePill: Equatable, Sendable {
    public static let clear = QuickComposeTone(0)

    /// For the glass, clear where there is none.
    public let tint: QuickComposeTone
    public let fill: QuickComposeTone
    /// The focus ring while the composer has the keyboard, else a hairline. Glass has its own bright rim,
    /// which a hairline would only dull.
    public let edge: QuickComposeTone
    public static func edgeWidth(focused: Bool) -> Double { focused ? 1.5 : 1 }

    public init(surface: QuickComposeSurface, focused: Bool, theme: QuickComposeTheme) {
        tint = surface == .glass ? theme.editor : Self.clear
        fill = surface == .glass ? Self.clear : theme.editor
        edge = focused ? theme.focus : surface == .glass ? Self.clear : theme.hairline
    }
}

// MARK: Menu bar icon

/// The menu bar's Threebot: a round head with two tall eyes cut out of it, in one color that macOS
/// picks for the menu bar. In points from the bottom left of a `size` square.
public enum QuickComposeMenuBarIcon {
    public struct Capsule: Equatable, Sendable {
        public let x: Double
        public let y: Double
        public let width: Double
        public let height: Double
        public let radius: Double
    }

    public static let size = 18.0
    public static let head = Capsule(x: 1.5, y: 2, width: 15, height: 14, radius: 6.5)
    /// A little above the middle, on whole and half points so they stay sharp.
    public static let eyes = [Capsule(x: 5.5, y: 7, width: 2, height: 5, radius: 1), Capsule(x: 10.5, y: 7, width: 2, height: 5, radius: 1)]
}

// MARK: Bubbles

/// How one bubble in the chat is drawn. Messages in a row from the same side form a stack; its last
/// bubble has a tighter corner at the speaker's side (bottom left for a Bot, bottom right for the
/// person), and a Bot's small face stands beside that corner.
public struct QuickComposeBubble: Equatable, Sendable {
    public struct Corners: Equatable, Sendable {
        public let topLeading: Double
        public let bottomLeading: Double
        public let bottomTrailing: Double
        public let topTrailing: Double
    }

    public static let radius = 18.0
    public static let tailRadius = 6.0

    public let role: QuickComposeChatMessage.Role
    public let isFirstInGroup: Bool
    public let isLastInGroup: Bool

    public var showsMiniAvatar: Bool { role == .bot && isLastInGroup }

    public var corners: Corners { corners(height: .infinity) }

    /// One too low for the full corners is round at its ends, and its tighter corner keeps its proportion.
    public func corners(height: Double) -> Corners {
        let radius = min(Self.radius, height / 2), tail = radius * Self.tailRadius / Self.radius
        return Corners(topLeading: radius,
                       bottomLeading: role == .bot && isLastInGroup ? tail : radius,
                       bottomTrailing: role == .user && isLastInGroup ? tail : radius,
                       topTrailing: radius)
    }

    /// One bubble per message, in order. `typing` adds one more at the end for the dots: they are the
    /// Bot's next bubble, so they close its stack and carry its face.
    public static func layout(_ messages: [QuickComposeChatMessage], typing: Bool = false) -> [QuickComposeBubble] {
        let roles = messages.map(\.role) + (typing ? [.bot] : [])
        return roles.indices.map { index in
            QuickComposeBubble(role: roles[index],
                               isFirstInGroup: index == 0 || roles[index - 1] != roles[index],
                               isLastInGroup: index == roles.count - 1 || roles[index + 1] != roles[index])
        }
    }
}

/// What one side's bubbles are painted with, in the chat and in the newest message under the pointer alike.
public struct QuickComposeBubblePaint: Equatable, Sendable {
    /// The fill, top to bottom.
    public let top: QuickComposeTone
    public let bottom: QuickComposeTone
    /// A Bot's bubble is a raised card with a hairline edge; the person's has neither.
    public let edge: QuickComposeTone?
    public let shadow: QuickComposeTone?
    public let ink: QuickComposeTone
    /// The attachment line, and the arrow in the newest message.
    public let quiet: QuickComposeTone
}

// MARK: Colors

/// An sRGB color with its alpha, written RRGGBBAA as the design names it.
public struct QuickComposeTone: Hashable, Sendable {
    public let color: QuickComposeColor
    public let alpha: Double

    public init(_ rgba: UInt32) {
        color = QuickComposeColor(hex: rgba >> 8)
        alpha = Double(rgba & 0xFF) / 255
    }

    init(color: QuickComposeColor, alpha: Double) {
        self.color = color
        self.alpha = alpha
    }

    /// The same color as it shows over `base`, with no transparency left.
    public func flattened(over base: QuickComposeColor) -> QuickComposeTone {
        func blend(_ top: Double, _ under: Double) -> Double { top * alpha + under * (1 - alpha) }
        return QuickComposeTone(color: QuickComposeColor(red: blend(color.red, base.red), green: blend(color.green, base.green), blue: blend(color.blue, base.blue)), alpha: 1)
    }
}

/// What the popover is made of.
public enum QuickComposeSurface: Equatable, Sendable {
    /// macOS 14 and 15: a frosted material under thin tints.
    case material
    /// macOS 26 and later: the popover's own Liquid Glass, with next to nothing painted over it.
    case glass
    /// Reduce Transparency, on every macOS: solid colors.
    case solid

    public init(liquidGlass: Bool, reduceTransparency: Bool) {
        self = reduceTransparency ? .solid : liquidGlass ? .glass : .material
    }
}

/// The popover's surfaces and accents for one appearance. On macOS 14 and 15 (`dark`, `light`)
/// the header and body are thin tints over the popover's material, which does the rest, so what is
/// behind the window shows through; on Liquid Glass (`darkGlass`, `lightGlass`) they all but go. The
/// words are strong enough for either at its brightest in dark mode and its darkest in light mode.
/// `opaque` is what Reduce Transparency gets: the same colors with nothing showing through.
public struct QuickComposeTheme: Equatable, Sendable {
    /// Behind the Bots, and behind everything while the chat is closed.
    public let header: QuickComposeTone
    /// Behind the chat.
    public let body: QuickComposeTone
    public let text: QuickComposeTone
    public let secondary: QuickComposeTone
    public let hairline: QuickComposeTone
    public let selection: QuickComposeTone
    public let selectedLabel: QuickComposeTone
    /// The person's bubbles, top to bottom, dark enough for `outgoingText` and `outgoingSecondary`
    /// all the way down.
    public let outgoingTop: QuickComposeTone
    public let outgoingBottom: QuickComposeTone
    /// A Bot's bubbles, solid even over the popover's material, so `text` and `secondary` always read.
    public let incoming: QuickComposeTone
    public let incomingEdge: QuickComposeTone
    public let incomingShadow: QuickComposeTone
    /// Over the composer's material, and what its glass is tinted with.
    public let editor: QuickComposeTone
    /// The Send button once there is something to send.
    public let send: QuickComposeTone
    /// The ring around the composer while it has the keyboard, at least 3 to 1 on both its sides.
    public let focus: QuickComposeTone
    /// The capsule of the Bot under the pointer, and the chat button's.
    public let hover: QuickComposeTone

    /// The words in the person's bubbles, and the attachment line under them.
    public static let outgoingText = QuickComposeTone(0xFFFFFFFF)
    public static let outgoingSecondary = QuickComposeTone(0xFFFFFFEB)
    public static let available = QuickComposeTone(0x48D99DFF)
    public static let working = QuickComposeTone(0x40D4ADFF)
    public static let unread = QuickComposeTone(0x4B9FFFFF)

    /// The main Bot's star and the disc under it: the page's `--pill-fg` on `--pill`.
    public static func star(dark: Bool) -> (disc: QuickComposeTone, ink: QuickComposeTone) {
        dark ? (.init(0xF2F0FBFF), .init(0x121020FF)) : (.init(0x1B1830FF), .init(0xFFFFFFFF))
    }

    public static let dark = QuickComposeTheme(
        header: .init(0x282E432E), body: .init(0x1A203242), text: .init(0xF5F6FCFF), secondary: .init(0xC9CFDEFF),
        hairline: .init(0xFFFFFF1A), selection: .init(0x699FFF24), selectedLabel: .init(0xC2DBFFFF),
        outgoingTop: .init(0x1F66E0FF), outgoingBottom: .init(0x1259D0FF),
        incoming: .init(0x262D42FF), incomingEdge: .init(0xFFFFFF1A), incomingShadow: .init(0x0000002E),
        editor: .init(0x10152480), send: .init(0x6BA5FFFF),
        focus: .init(0x9CC6FFFF), hover: .init(0xFFFFFF0F))

    public static let light = QuickComposeTheme(
        header: .init(0xF4F7FF24), body: .init(0xF7F9FF42), text: .init(0x1B2030FF), secondary: .init(0x464E62FF),
        hairline: .init(0x1520441C), selection: .init(0x3080FF1C), selectedLabel: .init(0x0A47A3FF),
        outgoingTop: .init(0x1A66DEFF), outgoingBottom: .init(0x0B5CD3FF),
        incoming: .init(0xFFFFFFFF), incomingEdge: .init(0x1520441A), incomingShadow: .init(0x0000000F),
        editor: .init(0xFFFFFF99), send: .init(0x1861D6FF),
        focus: .init(0x1250B8FF), hover: .init(0x1520440A))

    /// Over Liquid Glass: nothing behind the Bots, a whisper behind the chat and a light touch in the
    /// composer. The glass does the rest, so the quiet words, the chosen name, Send and the hairline
    /// are stronger instead.
    static let darkGlass = dark.onGlass(
        body: .init(0x1A20320D), secondary: .init(0xDEE3F0FF), hairline: .init(0xFFFFFF2E),
        selectedLabel: .init(0xD6E6FFFF), editor: .init(0x1015241F), send: .init(0xB8D5FFFF))
    static let lightGlass = light.onGlass(
        body: .init(0xF7F9FF0D), secondary: .init(0x3A4155FF), hairline: .init(0x1520442E),
        selectedLabel: .init(0x083E90FF), editor: .init(0xFFFFFF1F), send: .init(0x0E459FFF))

    /// What is painted around a Bot.
    public struct Capsule: Equatable, Sendable {
        public let fill: QuickComposeTone
        public let edge: QuickComposeTone?
    }

    /// Around the chosen Bot, or more quietly the one under the pointer, and nothing around any other: the main
    /// Bot is told by its size, its star and its place alone. The selection takes the quiet one's place rather
    /// than lying on it: the two together are too bright for the chosen name.
    public func capsule(selected: Bool, hovered: Bool) -> Capsule? {
        if selected { return Capsule(fill: selection, edge: hairline) }
        return hovered ? Capsule(fill: hover, edge: nil) : nil
    }

    /// A Bot's name.
    public func label(featured: Bool, selected: Bool, hovered: Bool) -> QuickComposeTone {
        selected ? selectedLabel : featured || hovered ? text : secondary
    }

    public func bubble(_ role: QuickComposeChatMessage.Role) -> QuickComposeBubblePaint {
        switch role {
        case .user: return QuickComposeBubblePaint(top: outgoingTop, bottom: outgoingBottom, edge: nil, shadow: nil, ink: Self.outgoingText, quiet: Self.outgoingSecondary)
        case .bot: return QuickComposeBubblePaint(top: incoming, bottom: incoming, edge: incomingEdge, shadow: incomingShadow, ink: text, quiet: secondary)
        }
    }

    public static func theme(dark: Bool, reduceTransparency: Bool, liquidGlass: Bool = false) -> QuickComposeTheme {
        let theme = dark ? Self.dark : Self.light
        switch QuickComposeSurface(liquidGlass: liquidGlass, reduceTransparency: reduceTransparency) {
        case .material: return theme
        case .glass: return dark ? Self.darkGlass : Self.lightGlass
        case .solid: return theme.opaque
        }
    }

    private func onGlass(body: QuickComposeTone, secondary: QuickComposeTone, hairline: QuickComposeTone,
                         selectedLabel: QuickComposeTone, editor: QuickComposeTone, send: QuickComposeTone) -> QuickComposeTheme {
        QuickComposeTheme(
            header: QuickComposeTone(color: header.color, alpha: 0), body: body, text: text, secondary: secondary, hairline: hairline,
            selection: selection, selectedLabel: selectedLabel, outgoingTop: outgoingTop, outgoingBottom: outgoingBottom,
            incoming: incoming, incomingEdge: incomingEdge, incomingShadow: incomingShadow, editor: editor, send: send,
            focus: focus, hover: hover)
    }

    public var opaque: QuickComposeTheme {
        let header = QuickComposeTone(color: header.color, alpha: 1), body = QuickComposeTone(color: body.color, alpha: 1)
        return QuickComposeTheme(
            header: header, body: body, text: text, secondary: secondary, hairline: hairline.flattened(over: body.color),
            selection: selection.flattened(over: header.color), selectedLabel: selectedLabel,
            outgoingTop: outgoingTop, outgoingBottom: outgoingBottom,
            incoming: incoming, incomingEdge: incomingEdge.flattened(over: incoming.color), incomingShadow: incomingShadow,
            editor: editor.flattened(over: body.color), send: send,
            focus: focus, hover: hover.flattened(over: header.color))
    }
}

// MARK: Reading place

/// Where a person was reading in a Bot's chat: a message, and the point of it (0 top, 1 bottom) that
/// lines up with the same point of the chat's visible height. That is what SwiftUI's
/// `scrollTo(_:anchor:)` takes, so coming back lands on the same line.
public struct QuickComposePlace: Equatable, Sendable {
    public struct Row: Equatable, Sendable {
        public let id: String
        /// From the top of the visible chat, negative when it starts above.
        public let top: Double
        public let height: Double

        public init(id: String, top: Double, height: Double) {
            self.id = id
            self.top = top
            self.height = height
        }
    }

    public let messageId: String
    public let anchor: Double

    public init(messageId: String, anchor: Double) {
        self.messageId = messageId
        self.anchor = anchor
    }

    /// The place `rows` show in a chat `viewport` points high. A message that is wholly in view, or
    /// that fills the view, can be put back exactly; otherwise the first one in view comes close.
    /// Nil when no message is in view.
    public static func capture(rows: [Row], viewport: Double) -> QuickComposePlace? {
        guard viewport > 0 else { return nil }
        let visible = rows.filter { $0.top < viewport && $0.top + $0.height > 0 }.sorted { ($0.top, $0.id) < ($1.top, $1.id) }
        let whole = visible.first { $0.top >= 0 && $0.top + $0.height <= viewport }
        let filling = visible.first { $0.top <= 0 && $0.top + $0.height >= viewport }
        guard let row = whole ?? filling ?? visible.first else { return nil }
        let spare = viewport - row.height
        let anchor = abs(spare) < 0.5 ? 0 : row.top / spare
        return QuickComposePlace(messageId: row.id, anchor: min(max(anchor, 0), 1))
    }
}
