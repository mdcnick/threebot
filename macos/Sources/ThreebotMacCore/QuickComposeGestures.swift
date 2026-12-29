import Foundation

/// How a person moves around quick compose, with no UI: the keys that go from Bot to Bot, where a click
/// opens or closes the chat, the scrolls that open it, close it and close the popover, the newest message
/// shown under the pointer, and how the popover's height gets from one to the other.

// MARK: Keys

/// Going through the Bots in the row's order, around its ends.
public enum QuickComposeCycle {
    public enum Step: Equatable, Sendable { case backward, forward }

    /// The keys that do it, by their virtual key codes (HIToolbox kVK_*).
    public enum Key: UInt16, Sendable {
        case tab = 48
        case left = 123
        case right = 124
    }

    /// The Bot one step from `selected`. Nil when there is no other one to go to.
    public static func next(_ step: Step, from selected: String?, in slugs: [String]) -> String? {
        guard !slugs.isEmpty else { return nil }
        guard let selected, let index = slugs.firstIndex(of: selected) else { return step == .forward ? slugs.first : slugs.last }
        guard slugs.count > 1 else { return nil }
        return slugs[(index + (step == .forward ? 1 : slugs.count - 1)) % slugs.count]
    }

    /// Whether an arrow key is quick compose's rather than the text cursor's: only with nothing at
    /// all in the composer, not even a space or a letter an input method is still composing, and with none
    /// of Shift, Control, Option and Command held.
    public static func arrowsSwitch(draft: String, composing: Bool, modified: Bool) -> Bool {
        draft.isEmpty && !composing && !modified
    }
}

/// The keys that open and close the chat, by their virtual key codes (HIToolbox kVK_*).
public enum QuickComposeDrawerKey: UInt16, CaseIterable, Sendable {
    case escape = 53
    case down = 125
    case up = 126

    public enum Action: Equatable, Sendable {
        case expand
        case collapse
        /// Closes the popover.
        case close
        /// The key is taken and does nothing.
        case nothing
        /// The key is the text cursor's.
        case text
    }

    /// What one press does. Up and Down open the closed chat, Up and Escape close the open one, but only where
    /// the arrows are not the text cursor's (`arrowsSwitch`). Any other Escape closes the popover, unless an
    /// input method is composing: its letters stay. `repeated` is for a key held down, which acts once: Up would
    /// open and close the chat over and over, and Escape would go on to close the popover.
    public func action(expanded: Bool, draft: String, composing: Bool, modified: Bool, repeated: Bool = false) -> Action {
        let free = QuickComposeCycle.arrowsSwitch(draft: draft, composing: composing, modified: modified)
        switch self {
        case .escape:
            if composing || repeated { return .nothing }
            return expanded && free ? .collapse : .close
        case .up, .down:
            guard free else { return .text }
            if repeated { return .nothing }
            return !expanded ? .expand : self == .up ? .collapse : .nothing
        }
    }
}

// MARK: Clicks

/// A click outside the composer and the buttons with a job of their own.
public enum QuickComposePress: Equatable, Sendable {
    /// A Bot in the row.
    case bot(String)
    /// The free room around the Bots and in the slim line under them, the newest message there included.
    case top
    /// In the open chat, between its words too.
    case chat
    /// The free room around the composer, and the notice over it while the chat is closed.
    case margin

    public enum Result: Equatable, Sendable {
        case toggleChat
        case pick(String)
        case nothing
    }

    /// What is under the line below the Bots, `y` points from the popover's top. The open chat fills the
    /// popover's width for `chatHeight` points, and what is left under it is the composer's.
    public static func below(y: Double, expanded: Bool, chatHeight: Double) -> QuickComposePress {
        expanded && y < QuickComposeStage.rowHeight + QuickComposeLayout.barHeight + chatHeight ? .chat : .margin
    }

    /// The chat opens and closes from everywhere but the open chat: there a click selects words, follows a
    /// link or holds the scroll bar.
    public func result(selected: String?) -> Result {
        switch self {
        case .bot(let slug): return slug == selected ? .toggleChat : .pick(slug)
        case .top, .margin: return .toggleChat
        case .chat: return .nothing
        }
    }
}

// MARK: Newest message

/// The newest message in a small bubble of its own, painted as in the chat, which the closed popover shows in
/// place of the whole slim line under the Bots while the pointer is over them or that line. It takes the
/// line's room, so nothing moves.
public struct QuickComposePeek: Equatable, Sendable {
    /// Whose bubble it is.
    public let role: QuickComposeChatMessage.Role
    public let words: String

    /// More than one line holds.
    static let length = 200
    /// The bubble's height, inside the slim line with a point to spare on both sides for its shadow.
    public static let height = 24.0

    /// The last bubble of a stack in the chat, no higher than one line.
    public var corners: QuickComposeBubble.Corners {
        QuickComposeBubble(role: role, isFirstInGroup: true, isLastInGroup: true).corners(height: Self.height)
    }

    /// For VoiceOver, which cannot tell by the bubble's side and color whose it is. `news` is what the chat
    /// button says of new replies, whose place the bubble takes.
    public func accessibilityLabel(botName: String, news: String?) -> String {
        "Newest message, from \(role == .user ? "you" : botName): \(words)" + (news.map { ", \($0.lowercased())" } ?? "")
    }

    /// The newest message on one line, without its Markdown. Nil with no message, or one with no words, and
    /// for a chat that may have a newer one by now: messages from before stay in it while it loads again and
    /// after it failed to.
    public init?(of history: QuickComposeHistory?) {
        guard let history, history.loaded, !history.failed, let message = history.messages.last else { return nil }
        var words = Self.plain(message.text)
        if words.isEmpty {
            // Only a picture: its description.
            words = Self.plain(message.text.replacingOccurrences(of: #"!\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression))
        }
        if words.isEmpty, message.attachments > 0 { words = message.attachments == 1 ? "1 attachment" : "\(message.attachments) attachments" }
        guard !words.isEmpty else { return nil }
        role = message.role
        self.words = words
    }

    private static func plain(_ text: String) -> String {
        // The page's own preview, then the line breaks it does not know as such.
        let line = QuickComposePreview.line(of: text).replacingOccurrences(of: #"[\p{Cc}\s]+"#, with: " ", options: .regularExpression)
        return String(line.prefix(length)).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Whether the pointer, `y` points under the popover's top, is over the Bots or the line under them.
    public static func isOver(y: Double) -> Bool { y >= 0 && y < QuickComposeStage.rowHeight + QuickComposeLayout.barHeight }

    /// `ready` is whether the chosen Bot's chat is there, which it is not while signed out, reloading or
    /// failed. A lost connection (`banner`) and a send that failed (`problem`) are said instead.
    public static func shows(over: Bool, expanded: Bool, ready: Bool, banner: Bool, problem: Bool) -> Bool {
        over && !expanded && ready && !banner && !problem
    }
}

// MARK: Scroll steps

/// Tells the scrolls that take the popover one step up or down from everything else a wheel or trackpad
/// sends. The popover hangs from the menu bar like a shade: fingers (or a wheel) going down pull it open to
/// the chat, going up they close the chat, and from the closed one the popover itself.
///
/// The steps go by the fingers, whichever way the person has scrolling set. AppKit's deltas go by the content
/// instead (above 0 it moves down, toward the chat's older messages), so `inverted`, the event's
/// `isDirectionInvertedFromDevice`, says which way the fingers went (`pullDown`):
///
///     Natural Scrolling on  (inverted):  fingers down, y > 0, older messages;  fingers up, y < 0, newer ones
///     Natural Scrolling off:             fingers down, y < 0, newer messages;  fingers up, y > 0, older ones
///
/// So the end of the chat at which going up closes it is its bottom with Natural Scrolling, else its top.
///
/// One gesture does one step at most, and only one that was free to from its start, which is when the fingers
/// came down if that was told: a gesture that began in a chat with more to come that way, or in a draft
/// longer than its box, belongs to that to its end. Momentum never counts.
/// The time is given with every call, in seconds of one clock.
public struct QuickComposeScrollSteps: Equatable, Sendable {
    public enum Phase: Equatable, Sendable {
        /// Fingers lie on a trackpad, before they move or lift again. Not every device says so.
        case touched
        /// Fingers on a trackpad or Magic Mouse: they start, go on and lift.
        case began, moved, ended
        /// The scrolling goes on by itself after they lifted.
        case momentum
        /// A wheel, which has no phases. Its turns without a pause between them are one gesture.
        case wheel
    }

    /// What is under the pointer.
    public enum Place: Equatable, Sendable {
        /// Nothing that scrolls: the line under the Bots, the corner, the room around the composer, a short
        /// draft, or a chat with no messages in it.
        case chrome
        /// The Bots, `scrolls` when there are more than fit.
        case bots(scrolls: Bool)
        /// The open chat's messages. Nil when how far they are scrolled is not known.
        case chat(QuickComposeViewport?)
        /// The composer's text box, `scrolls` with a draft longer than it.
        case draft(scrolls: Bool)

        /// The scroll is for what is there, so it takes no step. A chat keeps it while fingers going up still
        /// have messages to scroll to: newer ones when `inverted`, else older ones.
        func keepsScroll(inverted: Bool) -> Bool {
            switch self {
            case .chrome, .bots: return false
            case .chat(let viewport): return (inverted ? viewport?.isAtBottom : viewport?.isAtTop) != true
            case .draft(let scrolls): return scrolls
            }
        }

        /// How many times further up or down than sideways a scroll goes here at the least.
        var dominance: Double { self == .bots(scrolls: true) ? QuickComposeScrollSteps.firm : 1 }
    }

    public enum Step: Equatable, Sendable {
        case expand
        case collapse
        /// Closes the popover, as Escape and a click outside do.
        case dismiss
    }

    /// How far a gesture goes before it counts, in points. Losing the popover takes the most.
    static let expandDistance = 10.0
    static let collapseDistance = 16.0
    static let dismissDistance = 40.0
    /// What a wheel's notch counts as: one opens or closes the chat, three close the popover.
    static let notch = 16.0
    /// The dominance for closing the popover, and over Bots that scroll.
    static let firm = 2.0
    /// A gesture that went this far sideways, and no further up or down, is a sideways one to its end.
    static let sideways = 8.0
    /// For this long after the popover opened, or its chat did or closed, no gesture that starts counts.
    static let openedRest = 0.4
    static let expandedRest = 0.25
    static let collapsedRest = 0.4
    /// A wheel at rest this long has stopped: what comes next is a new gesture. One that was scrolling the
    /// chat or a draft rests longer, so slow notches do not close the chat as they get to its end.
    static let pause = 0.25
    static let longPause = 0.6

    /// The fingers' way so far: down and up less the way back, all of it, and to either side.
    private var down = 0.0
    private var up = 0.0
    private var along = 0.0
    private var across = 0.0
    /// The gesture under way may still take a step.
    private var counts = false
    /// The fingers came down for it and have not moved yet.
    private var touching = false
    /// It scrolls the chat or the draft.
    private var kept = false
    /// The chat was open as it started.
    private var expanded = false
    /// What opened the chat, for as long as the rest of it may still come: up to the next gesture, so for its
    /// momentum too.
    private var opening: Opening?
    /// The composer received the start (`.touched` or unconsumed `.began`) of this gesture.
    private var draftHeardStart = false
    private var readyAt = -Double.infinity
    private var lastTurn = -Double.infinity

    private enum Opening: Equatable, Sendable { case fingers, wheel }

    /// The event just taken opened the chat, or is what is left of the gesture that did: no view may get it.
    /// The chat was not there as that gesture started, so it must not hear the middle or the end of it either,
    /// wherever the pointer is by then: AppKit sends momentum to the view it began in. And with Natural
    /// Scrolling it would scroll the chat away from its newest message at once.
    public private(set) var consumed = false
    /// When `consumed` is true on `.ended`, true iff the composer heard this gesture begin and needs its end.
    public private(set) var endDraft = false

    public init() {}

    /// The popover opened, at `now`. A gesture under way began before that.
    public mutating func opened(at now: Double) {
        // Nobody told how a touch from the last time ended.
        touching = false
        opening = nil
        draftHeardStart = false
        rest(until: now + Self.openedRest)
    }

    /// The chat opened or closed, in whatever way.
    public mutating func changed(expanded: Bool, at now: Double) {
        if !expanded {
            opening = nil
            draftHeardStart = false
        }
        rest(until: now + (expanded ? Self.expandedRest : Self.collapsedRest))
    }

    /// How far down the fingers (or the wheel) went for AppKit's `scrollingDeltaY`, below 0 when up. `inverted`
    /// is the event's `isDirectionInvertedFromDevice`: true with Natural Scrolling.
    public static func pullDown(scrollingDeltaY y: Double, inverted: Bool) -> Double { inverted ? y : -y }

    /// The person picked another Bot, or the popover closed: what comes now is not for the chat that opened.
    public mutating func endOpening() {
        opening = nil
        draftHeardStart = false
    }

    /// Takes a scroll event over the popover, before anything in it scrolled by it. `x` and `y` are AppKit's
    /// scrolling deltas and `inverted` its `isDirectionInvertedFromDevice`; `precise` deltas are points, others
    /// a wheel's notches. Returns the step to take now; `consumed` says whether the event ends here.
    public mutating func take(x: Double, y: Double, inverted: Bool, precise: Bool, phase: Phase, place: Place, expanded: Bool, at now: Double) -> Step? {
        let keeps = place.keepsScroll(inverted: inverted)
        let isDraft: Bool = { if case .draft = place { return true }; return false }()
        // A notch is meant, however little a slow one says it moved.
        let pull = Self.pullDown(scrollingDeltaY: precise ? y : Self.notch(y), inverted: inverted), x = precise ? x : Self.notch(x)
        consumed = false
        endDraft = false
        defer { if phase == .began, isDraft, !consumed { draftHeardStart = true } }
        switch phase {
        case .ended:
            counts = false
            touching = false
            consumed = opening == .fingers
            endDraft = consumed && draftHeardStart
            draftHeardStart = false
            return nil
        case .momentum:
            counts = false
            touching = false
            consumed = opening == .fingers
            return nil
        case .touched:
            if !touching {
                begin(keeps: keeps, expanded: expanded, at: now)
                touching = true
            } else if keeps {
                kept = true
                counts = false
            }
            if isDraft { draftHeardStart = true }
            return nil
        case .began:
            // One that was touched first goes on as it was then, whatever has rested or scrolled since.
            if !touching { begin(keeps: keeps, expanded: expanded, at: now) }
            touching = false
        case .moved:
            // All of it, also where it turns around: a view hears of a whole gesture or of none.
            if opening == .fingers {
                consumed = true
                return nil
            }
        case .wheel:
            if opening == .fingers || now - lastTurn > (kept ? Self.longPause : Self.pause) { begin(keeps: keeps, expanded: expanded, at: now) }
            lastTurn = now
            // What is left of the turn is not the chat's, so it does not rest as long as one that is. A wheel
            // has no phases to break: turned back, it scrolls.
            if opening == .wheel {
                guard pull < 0 else {
                    consumed = pull > 0
                    return nil
                }
                opening = nil
            }
        }
        if keeps { kept = true }
        guard counts, !kept, self.expanded == expanded else {
            counts = false
            return nil
        }
        down = max(down + pull, 0)
        up = max(up - pull, 0)
        along += abs(pull)
        across += abs(x)
        if across >= Self.sideways, across >= along {
            counts = false
            return nil
        }
        guard let step = step(over: place) else { return nil }
        counts = false
        if step != .dismiss { changed(expanded: step == .expand, at: now) }
        if step == .expand {
            opening = phase == .wheel ? .wheel : .fingers
            consumed = true
        }
        return step
    }

    private func step(over place: Place) -> Step? {
        func far(_ way: Double, _ distance: Double, _ dominance: Double) -> Bool { way >= distance && way > across * dominance }
        if expanded { return far(up, Self.collapseDistance, place.dominance) ? .collapse : nil }
        if far(down, Self.expandDistance, place.dominance) { return .expand }
        return far(up, Self.dismissDistance, Self.firm) ? .dismiss : nil
    }

    private mutating func begin(keeps: Bool, expanded: Bool, at now: Double) {
        down = 0
        up = 0
        along = 0
        across = 0
        touching = false
        opening = nil
        draftHeardStart = false
        self.expanded = expanded
        kept = keeps
        counts = !kept && now >= readyAt
    }

    /// Ends the gesture under way: the rest of it does nothing.
    private mutating func rest(until time: Double) {
        counts = false
        readyAt = max(readyAt, time)
    }

    private static func notch(_ delta: Double) -> Double { delta == 0 ? 0 : delta > 0 ? notch : -notch }
}

// MARK: Height

/// The popover's way from one height to another. It slides, on one curve with the chat fading in or out,
/// and a change on the way turns it around from where it is. The curve never passes its end, so every step
/// is between two heights that fit the screen.
public struct QuickComposeGlide: Equatable, Sendable {
    public static let duration = 0.28
    /// The curve's control points: quick to start, with a long soft landing.
    public static let curve = (x1: 0.22, y1: 1.0, x2: 0.36, y2: 1.0)

    public enum Move: Equatable, Sendable {
        /// Already there, or on the way.
        case none
        case jump
        case slide(Double)
    }

    /// Where the popover stands, or is headed for.
    public private(set) var target: Double

    public init(at height: Double) { target = height }

    /// Whether the popover, now `height` points high, is still on its way.
    public func isUnderWay(at height: Double) -> Bool { abs(height - target) > 0.01 }

    /// How to get to `height` from `current`. `still` is for a popover that is not on screen, or one under
    /// Reduce Motion: nothing slides then, and a slide under way ends at once. Something not `animated`,
    /// such as a line more in the draft, still turns a slide rather than cutting it short.
    public mutating func move(to height: Double, from current: Double, duration: Double = Self.duration, animated: Bool, still: Bool) -> Move {
        let underWay = isUnderWay(at: current)
        guard height != target || (still && underWay) else { return .none }
        target = height
        return !still && (animated || underWay) ? .slide(duration) : .jump
    }

    /// The popover starts to close: it stays as high as it is.
    public mutating func hold(at current: Double) { target = current }
}
