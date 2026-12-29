import Foundation
import XCTest
@testable import ThreebotMacCore

/// Keys, clicks, scrolling, the newest message under the pointer, and the popover's height on its way.
private extension QuickComposeScrollSteps {
    /// `take` with the fingers' own way, up above 0.
    mutating func take(x: Double, up: Double, natural: Bool, precise: Bool, phase: Phase, place: Place, expanded: Bool, at now: Double) -> Step? {
        take(x: x, y: natural ? -up : up, inverted: natural, precise: precise, phase: phase, place: place, expanded: expanded, at: now)
    }
}

final class QuickComposeGestureTests: XCTestCase {
    // MARK: Keys

    func testTheKeysGoThroughTheRowsOrderAndAround() {
        let row = QuickComposeBot.ordered([
            QuickComposeBot(slug: "oss", name: "OSS"), QuickComposeBot(slug: "career", name: "Career", pinned: true),
            QuickComposeBot(slug: "threebot", name: "Threebot", primary: true), QuickComposeBot(slug: "bench", name: "Bench"),
        ]).map(\.slug)
        XCTAssertEqual(row, ["threebot", "career", "oss", "bench"])
        for (step, order) in [(QuickComposeCycle.Step.forward, row), (.backward, row.reversed())] {
            for (index, slug) in order.enumerated() {
                XCTAssertEqual(QuickComposeCycle.next(step, from: slug, in: row), order[(index + 1) % order.count], "\(step) from \(slug)")
            }
        }
    }

    func testWithNobodyElseTheKeysGoNowhere() {
        for step in [QuickComposeCycle.Step.forward, .backward] {
            XCTAssertNil(QuickComposeCycle.next(step, from: nil, in: []))
            XCTAssertNil(QuickComposeCycle.next(step, from: "gone", in: []))
            XCTAssertNil(QuickComposeCycle.next(step, from: "oss", in: ["oss"]))
            XCTAssertEqual(QuickComposeCycle.next(step, from: "a", in: ["a", "b"]), "b", "both ways to the only other one")
        }
        XCTAssertEqual(QuickComposeCycle.next(.forward, from: "gone", in: ["a", "b", "c"]), "a")
        XCTAssertEqual(QuickComposeCycle.next(.backward, from: nil, in: ["a", "b", "c"]), "c")
    }

    func testArrowsSwitchOnlyOverNothingTyped() {
        XCTAssertTrue(QuickComposeCycle.arrowsSwitch(draft: "", composing: false, modified: false))
        for draft in ["a", " ", "\n", "\u{200B}", "\u{E9}", "\u{65E5}\u{672C}"] {
            XCTAssertFalse(QuickComposeCycle.arrowsSwitch(draft: draft, composing: false, modified: false), "\(draft.unicodeScalars)")
        }
        XCTAssertFalse(QuickComposeCycle.arrowsSwitch(draft: "", composing: true, modified: false), "an input method has the key")
        XCTAssertFalse(QuickComposeCycle.arrowsSwitch(draft: "", composing: false, modified: true))
    }

    func testTheKeysAreMacOSs() {
        XCTAssertEqual([48, 123, 124].map(QuickComposeCycle.Key.init(rawValue:)), [.tab, .left, .right])
        for other in [36, 49, 53, 125, 126] as [UInt16] { XCTAssertNil(QuickComposeCycle.Key(rawValue: other)) }
    }

    /// Every key, open and closed, with and without something typed, a modifier, an input method and a held key.
    func testUpDownAndEscapeOpenAndCloseTheChat() {
        typealias Action = QuickComposeDrawerKey.Action
        func action(_ key: QuickComposeDrawerKey, expanded: Bool, draft: String = "", composing: Bool = false, modified: Bool = false, repeated: Bool = false) -> Action {
            key.action(expanded: expanded, draft: draft, composing: composing, modified: modified, repeated: repeated)
        }
        XCTAssertEqual(action(.up, expanded: false), .expand)
        XCTAssertEqual(action(.down, expanded: false), .expand)
        XCTAssertEqual(action(.escape, expanded: false), .close, "Escape still closes the small popover")
        XCTAssertEqual(action(.up, expanded: true), .collapse)
        XCTAssertEqual(action(.escape, expanded: true), .collapse, "the chat first, not the popover")
        XCTAssertEqual(action(.down, expanded: true), .nothing, "it is open already")
        for expanded in [true, false] {
            // Something typed, down to a space: the arrows are the text cursor's, held down or not.
            for draft in ["a", " ", "\n", "two\nlines", "\u{200B}"] {
                for repeated in [true, false] {
                    for key in [QuickComposeDrawerKey.up, .down] {
                        XCTAssertEqual(action(key, expanded: expanded, draft: draft, repeated: repeated), .text, "\(key) \(draft.unicodeScalars)")
                    }
                }
                XCTAssertEqual(action(.escape, expanded: expanded, draft: draft), .close, "the draft is kept")
            }
            for key in [QuickComposeDrawerKey.up, .down] {
                XCTAssertEqual(action(key, expanded: expanded, modified: true), .text, "selects, or goes to an end")
                for draft in ["", "ni"] { XCTAssertEqual(action(key, expanded: expanded, draft: draft, composing: true), .text, "through the input method's words") }
            }
            XCTAssertEqual(action(.escape, expanded: expanded, modified: true), .close)
            for draft in ["", "ni"] {
                for modified in [true, false] {
                    XCTAssertEqual(action(.escape, expanded: expanded, draft: draft, composing: true, modified: modified), .nothing, "nothing closes on letters still composed")
                }
            }
        }
    }

    /// The chat as the controller would have it: one press is one step, however long the key is held.
    func testAHeldKeyActsOnce() {
        for key in QuickComposeDrawerKey.allCases {
            for start in [true, false] {
                var expanded = start, open = true, steps = 0
                for press in 0..<20 where open {
                    switch key.action(expanded: expanded, draft: "", composing: false, modified: false, repeated: press > 0) {
                    case .expand: (expanded, steps) = (true, steps + 1)
                    case .collapse: (expanded, steps) = (false, steps + 1)
                    case .close: (open, steps) = (false, steps + 1)
                    case .nothing, .text: break
                    }
                }
                XCTAssertEqual(steps, key == .down && start ? 0 : 1, "\(key), open \(start)")
                XCTAssertEqual(open, key != .escape || start, "a held Escape closes the chat and stops there")
            }
        }
    }

    func testNoKeyIsBothTheRowsAndTheChats() {
        XCTAssertEqual([53, 125, 126].map(QuickComposeDrawerKey.init(rawValue:)), [.escape, .down, .up])
        for key in QuickComposeDrawerKey.allCases { XCTAssertNil(QuickComposeCycle.Key(rawValue: key.rawValue)) }
        for other in [36, 48, 49, 123, 124] as [UInt16] { XCTAssertNil(QuickComposeDrawerKey(rawValue: other)) }
    }

    /// The app's own files, which Linux cannot build, so what they do with these rules is read here.
    private func app(_ file: String) throws -> String {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let url = root.appendingPathComponent("Sources/ThreebotMac/" + file)
        try XCTSkipUnless(FileManager.default.fileExists(atPath: url.path), "runs in the repository")
        return try String(contentsOf: url, encoding: .utf8)
    }

    private func part(_ text: String, from start: String, to end: String) throws -> String {
        let tail = try XCTUnwrap(text.range(of: start).map { text[$0.upperBound...] }, start)
        return String(try XCTUnwrap(tail.range(of: end).map { tail[..<$0.lowerBound] }, end))
    }

    /// The text view hears a key first when it has the keyboard, the monitor only when it has not, and what the
    /// monitor takes goes no further.
    func testOnePressReachesTheChatOnce() throws {
        let popover = try app("QuickComposePopover.swift")
        let monitor = try part(popover, from: "private func keyPressed(", to: "\n    }\n")
        let first = try part(monitor, from: "{\n", to: "\n")
        XCTAssertEqual(first.trimmingCharacters(in: .whitespaces),
                       "guard showing, view.window?.firstResponder !== textView || !textView.isEditable else { return false }")
        XCTAssertTrue(popover.contains("self.onKey?(event) == true else { return event }\n            return nil"))
        let commands = try part(popover, from: "doCommandBy selector: Selector) -> Bool {", to: "\n    }\n")
        for (selector, key) in [("cancelOperation", "escape"), ("moveUp", "up"), ("moveDown", "down")] {
            XCTAssertTrue(commands.contains("case #selector(NSResponder.\(selector)(_:)):\n            return drawerKey(.\(key), NSApp.currentEvent)"), selector)
        }
        XCTAssertEqual(popover.components(separatedBy: "drawerKey(").count - 1, 5, "the rule, the monitor and the three commands")
    }

    // MARK: Clicks

    func testAClickOutsideTheComposerOpensAndClosesTheChat() {
        XCTAssertEqual(QuickComposePress.top.result(selected: "oss"), .toggleChat)
        XCTAssertEqual(QuickComposePress.margin.result(selected: "oss"), .toggleChat)
        XCTAssertEqual(QuickComposePress.bot("oss").result(selected: "oss"), .toggleChat, "the chosen Bot again")
        XCTAssertEqual(QuickComposePress.bot("bench").result(selected: "oss"), .pick("bench"))
        XCTAssertEqual(QuickComposePress.bot("bench").result(selected: nil), .pick("bench"))
        XCTAssertEqual(QuickComposePress.chat.result(selected: "oss"), .nothing, "selecting words never closes the chat")
    }

    /// Every point from the line under the Bots down to the popover's bottom edge, on any screen and with any draft.
    func testTheMarginsAroundTheComposerCloseTheOpenChatAndTheChatDoesNot() {
        for available in [300.0, 444, 1_000] {
            for draft in [QuickComposeComposer.row, 60, 120] {
                let open = QuickComposeLayout(expanded: true, available: available, composer: draft)
                let top = QuickComposeStage.rowHeight + QuickComposeLayout.barHeight, end = open.height - QuickComposeComposer.room(open.composer)
                func click(_ y: Double, expanded: Bool = true) -> QuickComposePress.Result {
                    QuickComposePress.below(y: y, expanded: expanded, chatHeight: open.chatHeight).result(selected: "oss")
                }
                for y in stride(from: top, to: end - 0.5, by: 1) { XCTAssertEqual(click(y), .nothing, "\(y) in the chat, on \(available)") }
                // The gap over the composer, both of its sides, and the edge under it.
                for y in stride(from: end + 0.5, through: open.height, by: 1) { XCTAssertEqual(click(y), .toggleChat, "\(y) beside the composer, on \(available)") }
                for y in [top, end - 1, end + 1, open.height] { XCTAssertEqual(click(y, expanded: false), .toggleChat, "there is no chat in the closed one") }
            }
        }
    }

    func testAClickWithNoBotOpensNothing() {
        var state = QuickComposeState()
        XCTAssertEqual(QuickComposePress.top.result(selected: state.selected), .toggleChat)
        XCTAssertFalse(state.setDrawer(expanded: true))
        XCTAssertFalse(state.drawer.expanded)
    }

    // MARK: Newest message

    private func history(_ messages: [(QuickComposeChatMessage.Role, String, Int)]) -> QuickComposeHistory {
        QuickComposeHistory(slug: "oss", version: "1", loaded: true, messages: messages.enumerated().map {
            QuickComposeChatMessage(id: "m\($0.offset)", role: $0.element.0, text: $0.element.1, attachments: $0.element.2)
        })
    }

    private func line(_ text: String, _ role: QuickComposeChatMessage.Role = .bot, attachments: Int = 0) -> String? {
        let peek = QuickComposePeek(of: history([(role == .bot ? .user : .bot, "Earlier", 0), (role, text, attachments)]))
        if let peek { XCTAssertEqual(peek.role, role, "in the bubble of whoever wrote it") }
        return peek?.words
    }

    func testTheNewestMessageIsOnePlainLine() {
        XCTAssertEqual(line("Done."), "Done.")
        XCTAssertEqual(line("Ship it", .user), "Ship it", "the bubble says whose it is")
        XCTAssertEqual(line("## All **set**\n\n- See [the PR](https://example.com/pull/1)\n> `ok`\n```swift\nlet a = 1\n```"), "All set See the PR ok let a = 1")
        XCTAssertEqual(line("a\tb\r\nc\u{2028}d\u{2029}e\u{0B}f\u{85}g"), "a b c d e f g")
        XCTAssertEqual(line("a\u{1B}b\0c"), "a b c")
        XCTAssertEqual(line("See the log.", attachments: 2), "See the log.")
        XCTAssertEqual(line("", attachments: 1), "1 attachment")
        XCTAssertEqual(line("", .user, attachments: 3), "3 attachments")
        XCTAssertEqual(line("![the new popover](/a/b.png)"), "the new popover")
        XCTAssertNil(line("![](/a/b.png)"))
        XCTAssertNil(QuickComposePeek(of: nil))
        XCTAssertNil(QuickComposePeek(of: history([])))
    }

    /// Such a chat still shows the messages it had (`phase` is ready), but the newest of them may be old news.
    func testAChatThatMayBeOutOfDateShowsNoNewestMessage() {
        let cached = history([(.user, "Earlier", 0), (.bot, "Done.", 0)]).messages
        func line(loaded: Bool = true, failed: Bool = false) -> String? {
            let history = QuickComposeHistory(slug: "oss", version: "1", loaded: loaded, failed: failed, messages: cached)
            XCTAssertEqual(history.phase, .ready)
            return QuickComposePeek(of: history)?.words
        }
        XCTAssertEqual(line(), "Done.")
        XCTAssertNil(line(loaded: false))
        XCTAssertNil(line(failed: true))
        XCTAssertNil(line(loaded: false, failed: true))
    }

    func testALongMessageIsCutBeforeItIsLaidOut() throws {
        let long = try XCTUnwrap(line(String(repeating: "\u{1F469}\u{200D}\u{1F680} word\n", count: 600)))
        XCTAssertLessThanOrEqual(long.count, QuickComposePeek.length)
        XCTAssertGreaterThan(long.count, QuickComposePeek.length - 10)
        XCTAssertFalse(long.contains("\n"))
        XCTAssertTrue(long.hasPrefix("\u{1F469}\u{200D}\u{1F680} word \u{1F469}\u{200D}\u{1F680}"))
    }

    func testTheNewestMessageShowsOnlyUnderThePointerOverAClosedChat() {
        func shows(over: Bool = true, expanded: Bool = false, ready: Bool = true, banner: Bool = false, problem: Bool = false) -> Bool {
            QuickComposePeek.shows(over: over, expanded: expanded, ready: ready, banner: banner, problem: problem)
        }
        XCTAssertTrue(shows())
        XCTAssertFalse(shows(over: false), "at rest there is nothing more on screen")
        XCTAssertFalse(shows(expanded: true))
        XCTAssertFalse(shows(ready: false), "signed out, reloading, failed")
        XCTAssertFalse(shows(banner: true), "a lost connection is said instead")
        XCTAssertFalse(shows(problem: true))
    }

    func testThePointerCountsOverTheBotsAndTheirLineOnly() {
        let end = QuickComposeStage.rowHeight + QuickComposeLayout.barHeight
        for y in [0, 60, QuickComposeStage.rowHeight, end - 0.5] { XCTAssertTrue(QuickComposePeek.isOver(y: y), "\(y)") }
        for y in [-1, end, end + 30, 600] { XCTAssertFalse(QuickComposePeek.isOver(y: y), "\(y)") }
        // The composer starts below it, also in the smallest popover.
        let closed = QuickComposeLayout(expanded: false, available: 1_000, composer: QuickComposeComposer.row)
        XCTAssertLessThanOrEqual(end, closed.height - QuickComposeComposer.room(QuickComposeComposer.row))
    }

    func testVoiceOverHearsWhoseMessageItIsAndWhatIsNew() throws {
        let bot = try XCTUnwrap(QuickComposePeek(of: history([(.bot, "Done.", 0)]))), mine = try XCTUnwrap(QuickComposePeek(of: history([(.user, "Ship it", 0)])))
        XCTAssertEqual(bot.accessibilityLabel(botName: "OSS", news: nil), "Newest message, from OSS: Done.")
        XCTAssertEqual(bot.accessibilityLabel(botName: "OSS", news: "2 new replies"), "Newest message, from OSS: Done., 2 new replies")
        XCTAssertEqual(mine.accessibilityLabel(botName: "OSS", news: nil), "Newest message, from you: Ship it")
    }

    /// The chat's own bubble at a line's height: round ends, and the tight corner at the speaker's side.
    func testTheNewestMessageIsInTheChatsBubble() throws {
        let view = try app("QuickComposeView.swift")
        XCTAssertEqual(view.components(separatedBy: "QuickComposeBubbleSurface(role:").count - 1, 3, "a Bot's row, the person's, and the newest message")
        for role in [QuickComposeChatMessage.Role.bot, .user] {
            let peek = try XCTUnwrap(QuickComposePeek(of: history([(role, "Done.", 0)])))
            let chat = QuickComposeBubble.layout([QuickComposeChatMessage(id: "m", role: role, text: "Done.")])[0].corners, small = peek.corners
            for (small, chat) in [(small.topLeading, chat.topLeading), (small.topTrailing, chat.topTrailing),
                                  (small.bottomLeading, chat.bottomLeading), (small.bottomTrailing, chat.bottomTrailing)] {
                XCTAssertEqual(small / QuickComposePeek.height * 2, chat / QuickComposeBubble.radius, accuracy: 0.001, "\(role)")
            }
            XCTAssertEqual([small.topLeading, small.topTrailing], [12, 12])
            XCTAssertEqual([small.bottomLeading, small.bottomTrailing], role == .bot ? [4, 12] : [12, 4])
        }
        // It and its shadow stay inside the slim line, which is as high as ever.
        XCTAssertEqual(QuickComposeLayout.barHeight, 26)
        XCTAssertLessThanOrEqual(QuickComposePeek.height + 2, QuickComposeLayout.barHeight)
    }

    /// On the bubble's own solid colors, so whatever is behind the popover makes no difference.
    func testTheNewestMessageReadsOnEverySurface() {
        for dark in [true, false] {
            for (liquidGlass, reduceTransparency) in [(true, false), (false, false), (false, true), (true, true)] {
                let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: reduceTransparency, liquidGlass: liquidGlass)
                let mode = "dark \(dark), glass \(liquidGlass), reduce transparency \(reduceTransparency)"
                let bot = theme.bubble(.bot), user = theme.bubble(.user)
                XCTAssertEqual([bot.top, bot.bottom], [theme.incoming, theme.incoming], mode)
                XCTAssertEqual([bot.edge, bot.shadow], [theme.incomingEdge, theme.incomingShadow], "raised, \(mode)")
                XCTAssertEqual([user.top, user.bottom], [theme.outgoingTop, theme.outgoingBottom], mode)
                XCTAssertEqual([user.edge, user.shadow], [nil, nil], mode)
                for (role, paint) in [(QuickComposeChatMessage.Role.bot, bot), (.user, user)] {
                    XCTAssertEqual([paint.top.alpha, paint.bottom.alpha], [1, 1], mode)
                    let dot = role == .user ? paint.ink : theme.send
                    for step in 0...20 {
                        let fill = QuickComposeTone(color: paint.top.color, alpha: 1 - Double(step) / 20).flattened(over: paint.bottom.color).color
                        for ink in [paint.ink, paint.quiet, dot] {
                            XCTAssertGreaterThanOrEqual(ink.flattened(over: fill).color.contrast(with: fill), 4.5, "step \(step), \(mode)")
                        }
                    }
                }
            }
        }
    }

    // MARK: Scroll steps

    private typealias Scroll = QuickComposeScrollSteps

    /// The popover as the controller drives it, on a clock of its own: each event is asked about first and
    /// scrolls the chat after that. Every way here is the fingers' own, up above 0, and becomes AppKit's delta
    /// for a `natural` scrolling or the other. The raw deltas have tests of their own below.
    private struct Stage {
        let natural: Bool
        var steps = Scroll()
        var state = QuickComposeState()
        var shown = true
        /// Every step taken, in order.
        var taken: [Scroll.Step] = []
        var now = 100.0
        /// The chat's messages: 400 points of 1000 in view, this far from the end that fingers going up scroll
        /// to. That is the bottom with natural scrolling, else the top.
        var away = 600.0
        var content = 1_000.0
        static let height = 400.0

        init(_ natural: Bool, expanded: Bool = false, away: Double = 600, content: Double = 1_000) {
            self.natural = natural
            state.bind(origin: "aaaaaaaaaaaaaaaa")
            state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS", primary: true)], ticket: state.beginLoad())
            state.opened()
            state.setDrawer(expanded: expanded)
            self.away = away
            self.content = content
        }

        var expanded: Bool { state.drawer.expanded }
        var chat: Scroll.Place { Self.chat(natural, away: away, content: content) }

        static func chat(_ natural: Bool, away: Double, content: Double = 1_000) -> Scroll.Place {
            .chat(QuickComposeViewport(top: natural ? max(content - height, 0) - away : away, height: height, content: content))
        }

        /// `over` nil is the chat, wherever it is scrolled to by then.
        mutating func send(_ x: Double, _ up: Double, _ phase: Scroll.Phase, over: Scroll.Place?, precise: Bool = true) {
            guard shown else { return }
            let step = steps.take(x: x, up: up, natural: natural, precise: precise, phase: phase, place: over ?? chat, expanded: expanded, at: now)
            if over == nil, !steps.consumed { away = min(max(away - up, 0), max(content - Self.height, 0)) }
            guard let step else { return }
            taken.append(step)
            switch step {
            case .expand: state.setDrawer(expanded: true, revealing: true)
            case .collapse: state.setDrawer(expanded: false)
            case .dismiss:
                state.close()
                shown = false
            }
        }

        /// One gesture of a trackpad: fingers down, `moves` 8 ms apart, fingers up, then `momentum`. Returns its steps.
        @discardableResult
        mutating func swipe(_ moves: [(x: Double, y: Double)], momentum: [Double] = [], over: Scroll.Place? = .chrome, after wait: Double = 1) -> [Scroll.Step] {
            let before = taken.count
            now += wait
            send(0, 0, .began, over: over)
            for move in moves {
                now += 0.008
                send(move.x, move.y, .moved, over: over)
            }
            now += 0.008
            send(0, 0, .ended, over: over)
            for y in momentum {
                now += 0.008
                send(0, y, .momentum, over: over)
            }
            return Array(taken[before...])
        }

        /// A wheel's notches, up above 0, `gap` seconds apart.
        @discardableResult
        mutating func wheel(_ notches: [Double], gap: Double = 0.05, over: Scroll.Place? = .chrome, after wait: Double = 1) -> [Scroll.Step] {
            let before = taken.count
            for (index, notch) in notches.enumerated() {
                now += index == 0 ? wait : gap
                send(0, notch, .wheel, over: over, precise: false)
            }
            return Array(taken[before...])
        }
    }

    private func run(_ y: Double, _ count: Int) -> [(x: Double, y: Double)] { Array(repeating: (0, y), count: count) }

    func testThreeStepsUpAndDown() {
        for natural in [true, false] {
            var stage = Stage(natural)
            XCTAssertEqual(stage.swipe([(0, -4), (1, -6)]), [.expand])
            XCTAssertEqual(stage.swipe([(0, 6), (1, 10)]), [.collapse])
            XCTAssertEqual(stage.swipe([(0, 10), (1, 14), (0, 16)]), [.dismiss])
            XCTAssertFalse(stage.shown)
            // Further down than open there is nothing, and less than its distance is no step.
            var open = Stage(natural, expanded: true)
            XCTAssertEqual(open.swipe(run(-20, 30)), [])
            XCTAssertEqual(open.swipe([(0, 15)]), [])
            var closed = Stage(natural)
            XCTAssertEqual(closed.swipe([(0, -9)]), [])
            XCTAssertEqual(closed.swipe([(0, 39)]), [], "a brush")
            XCTAssertEqual(closed.swipe([(0, -9)]), [], "and never the sum of two")
            XCTAssertEqual(closed.swipe([(0, 30), (0, -6), (0, -7)]), [.expand], "up and then down is down")
            XCTAssertGreaterThan(Scroll.dismissDistance, 2 * Scroll.collapseDistance)
        }
    }

    /// One trackpad gesture in AppKit's own numbers, `y` as `scrollingDeltaY`, over a chat that scrolls by them.
    /// Returns the steps, and leaves the chat where it got to.
    private func gesture(_ steps: inout Scroll, _ deltas: [Double], inverted: Bool, top: inout Double, content: Double = 1_000, expanded: inout Bool, at now: inout Double) -> [Scroll.Step] {
        var taken: [Scroll.Step] = []
        now += 1
        for (index, y) in deltas.enumerated() {
            now += 0.008
            let place: Scroll.Place = expanded ? .chat(QuickComposeViewport(top: top, height: 400, content: content)) : .chrome
            let step = steps.take(x: 0, y: y, inverted: inverted, precise: true, phase: index == 0 ? .began : .moved, place: place, expanded: expanded, at: now)
            if case .chat = place, !steps.consumed { top = min(max(top - y, 0), max(content - 400, 0)) }
            guard let step else { continue }
            taken.append(step)
            if step != .dismiss { expanded = step == .expand }
        }
        XCTAssertNil(steps.take(x: 0, y: 0, inverted: inverted, precise: true, phase: .ended, place: .chrome, expanded: expanded, at: now))
        return taken
    }

    private func pulls(_ y: Double, _ count: Int) -> [Double] { Array(repeating: y, count: count) }

    /// Fingers down move the content down with Natural Scrolling, and up without it.
    func testThePullIsTheFingersWay() {
        XCTAssertEqual(Scroll.pullDown(scrollingDeltaY: 7, inverted: true), 7)
        XCTAssertEqual(Scroll.pullDown(scrollingDeltaY: -7, inverted: true), -7)
        XCTAssertEqual(Scroll.pullDown(scrollingDeltaY: 7, inverted: false), -7)
        XCTAssertEqual(Scroll.pullDown(scrollingDeltaY: -7, inverted: false), 7)
    }

    /// Natural Scrolling on: above 0 is fingers down, and it opens. Below 0 closes the chat at its bottom.
    func testNaturalScrollingPullsTheShade() {
        var steps = Scroll(), expanded = false, now = 0.0
        // Where the chat opens: at its newest message, with the padding under it still below.
        var top = 600 - QuickComposeViewport.bottomPadding
        XCTAssertEqual(gesture(&steps, pulls(6, 40), inverted: true, top: &top, expanded: &expanded, at: &now), [.expand])
        XCTAssertEqual(top, 588, "the rest of the pull leaves the chat at its newest message")
        XCTAssertEqual(gesture(&steps, pulls(-6, 100), inverted: true, top: &top, expanded: &expanded, at: &now), [.collapse], "and never closes the popover too")
        XCTAssertFalse(expanded)
        XCTAssertEqual(gesture(&steps, pulls(-6, 10), inverted: true, top: &top, expanded: &expanded, at: &now), [.dismiss])

        // Reading older messages, and back down to the newest: the chat's own to the end of the gesture.
        expanded = true
        top = 600
        XCTAssertEqual(gesture(&steps, pulls(20, 20), inverted: true, top: &top, expanded: &expanded, at: &now), [])
        XCTAssertEqual(top, 200)
        XCTAssertEqual(gesture(&steps, pulls(-20, 10), inverted: true, top: &top, expanded: &expanded, at: &now), [])
        XCTAssertEqual(top, 400)
        XCTAssertEqual(gesture(&steps, pulls(-20, 60), inverted: true, top: &top, expanded: &expanded, at: &now), [], "past the bottom, fingers still down")
        XCTAssertEqual(top, 600)
        XCTAssertTrue(expanded)
        XCTAssertEqual(gesture(&steps, pulls(-20, 60), inverted: true, top: &top, expanded: &expanded, at: &now), [.collapse], "a fresh one from the bottom")

        // The top of a long chat is no place to close it from.
        expanded = true
        top = 0
        XCTAssertEqual(gesture(&steps, pulls(-4, 10), inverted: true, top: &top, expanded: &expanded, at: &now), [])
        XCTAssertEqual(gesture(&steps, pulls(20, 30), inverted: true, top: &top, expanded: &expanded, at: &now), [], "nor does pulling on there")
        // One all in view.
        top = 0
        XCTAssertEqual(gesture(&steps, pulls(-4, 10), inverted: true, top: &top, content: 250, expanded: &expanded, at: &now), [.collapse])
    }

    /// Natural Scrolling off: below 0 is fingers down, and it opens. Above 0 closes the chat at its top.
    func testClassicScrollingPullsTheShadeToo() {
        var steps = Scroll(), expanded = false, now = 0.0, top = 588.0
        XCTAssertEqual(gesture(&steps, pulls(-6, 40), inverted: false, top: &top, expanded: &expanded, at: &now), [.expand])
        XCTAssertEqual(top, 588)
        // From the newest message up through the older ones, past the top with fingers still on.
        XCTAssertEqual(gesture(&steps, pulls(20, 100), inverted: false, top: &top, expanded: &expanded, at: &now), [])
        XCTAssertEqual(top, 0)
        XCTAssertTrue(expanded)
        XCTAssertEqual(gesture(&steps, pulls(6, 100), inverted: false, top: &top, expanded: &expanded, at: &now), [.collapse], "and never closes the popover too")
        XCTAssertEqual(gesture(&steps, pulls(6, 10), inverted: false, top: &top, expanded: &expanded, at: &now), [.dismiss])
        // Down the chat is the chat's, at its end as well.
        expanded = true
        XCTAssertEqual(gesture(&steps, pulls(-20, 100), inverted: false, top: &top, expanded: &expanded, at: &now), [])
        XCTAssertEqual(top, 600)
        // One all in view.
        top = 0
        XCTAssertEqual(gesture(&steps, pulls(4, 10), inverted: false, top: &top, content: 250, expanded: &expanded, at: &now), [.collapse])
    }

    /// A long chat at its newest message, as it opens.
    private var newest: Scroll.Place { .chat(QuickComposeViewport(top: 588, height: 400, content: 1_000)) }

    /// Fingers down until the chat opened, and up to `now` 1.11. The event that did it goes to nobody.
    private func pulledOpen(natural: Bool, over place: Scroll.Place = .chrome) -> Scroll {
        var steps = Scroll()
        XCTAssertNil(steps.take(x: 0, up: 0, natural: natural, precise: true, phase: .touched, place: place, expanded: false, at: 1))
        XCTAssertFalse(steps.consumed)
        XCTAssertNil(steps.take(x: 0, up: -4, natural: natural, precise: true, phase: .began, place: place, expanded: false, at: 1.1))
        XCTAssertFalse(steps.consumed, "nothing opened yet")
        XCTAssertEqual(steps.take(x: 0, up: -8, natural: natural, precise: true, phase: .moved, place: place, expanded: false, at: 1.11), .expand)
        XCTAssertTrue(steps.consumed)
        // The controller tells of the change as well.
        steps.changed(expanded: true, at: 1.11)
        return steps
    }

    /// Whether an event over the open chat, or `place`, goes to no view.
    private func consumes(_ steps: inout Scroll, x: Double = 0, up: Double, natural: Bool, _ phase: Scroll.Phase, over place: Scroll.Place, at now: Double) -> Bool {
        XCTAssertNil(steps.take(x: x, up: up, natural: natural, precise: phase != .wheel, phase: phase, place: place, expanded: true, at: now))
        return steps.consumed
    }

    /// AppKit sends momentum to the view it began in, wherever the pointer is by then.
    func testTheRestOfAnOpeningPullGoesNowhereWhereverThePointerIs() {
        for natural in [true, false] {
            for start in [Scroll.Place.chrome, .bots(scrolls: true), .draft(scrolls: false)] {
                var steps = pulledOpen(natural: natural, over: start)
                // Every way it may go: on, back, sideways along the Bots, or not at all.
                for (x, up) in [(0.0, -30.0), (0, 30), (25, -1), (0, 0)] {
                    for place in [newest, .chat(nil), .bots(scrolls: true), .chrome, .draft(scrolls: true)] {
                        XCTAssertTrue(consumes(&steps, x: x, up: up, natural: natural, .moved, over: place, at: 1.2), "\(x), \(up) over \(place)")
                    }
                }
                XCTAssertTrue(consumes(&steps, up: 0, natural: natural, .ended, over: newest, at: 1.3))
                for (index, place) in [newest, .bots(scrolls: true), newest, .chrome].enumerated() {
                    XCTAssertTrue(consumes(&steps, up: index == 3 ? 0 : -40, natural: natural, .momentum, over: place, at: 1.31 + Double(index)), "\(place)")
                }
            }
        }
    }

    /// The chat was not there as the gesture started, so nobody tells it that one ended.
    func testNoEndOfAnOpeningPullIsLeftOver() {
        for natural in [true, false] {
            // At once, and after more of it.
            for more in [0, 3] {
                var steps = pulledOpen(natural: natural)
                for _ in 0..<more { XCTAssertTrue(consumes(&steps, up: -10, natural: natural, .moved, over: newest, at: 1.2)) }
                XCTAssertTrue(consumes(&steps, up: 0, natural: natural, .ended, over: newest, at: 1.3), "after \(more)")
            }
            // One that opened nothing is told whole.
            var other = Scroll()
            for (up, phase) in [(0.0, .touched), (3, .began), (3, .moved), (0, .ended), (3, .momentum)] as [(Double, Scroll.Phase)] {
                XCTAssertFalse(consumes(&other, up: up, natural: natural, phase, over: newest, at: 1), "\(phase)")
            }
        }
    }

    func testTheNextGestureAfterAnOpeningPullIsWhole() {
        for natural in [true, false] {
            for place in [newest, .bots(scrolls: true), .chrome] {
                for touches in [true, false] {
                    // From its momentum, or from one whose end was never told.
                    for ends in [true, false] {
                        var steps = pulledOpen(natural: natural)
                        if ends {
                            XCTAssertTrue(consumes(&steps, up: 0, natural: natural, .ended, over: newest, at: 1.2))
                            XCTAssertTrue(consumes(&steps, up: -40, natural: natural, .momentum, over: .bots(scrolls: true), at: 1.21))
                        }
                        if touches { XCTAssertFalse(consumes(&steps, up: 0, natural: natural, .touched, over: place, at: 2)) }
                        for (up, phase) in [(-3.0, .began), (-9, .moved), (0, .moved), (0, .ended), (-9, .momentum)] as [(Double, Scroll.Phase)] {
                            XCTAssertFalse(consumes(&steps, x: place == .bots(scrolls: true) ? 20 : 0, up: up, natural: natural, phase, over: place, at: 2.1), "\(phase) over \(place)")
                        }
                    }
                }
            }
            // A wheel after it is one of its own too, and may close the chat.
            var steps = pulledOpen(natural: natural)
            XCTAssertEqual(steps.take(x: 0, up: 1, natural: natural, precise: false, phase: .wheel, place: .chrome, expanded: true, at: 2), .collapse)
            XCTAssertFalse(steps.consumed)
        }
    }

    func testAWheelThatOpenedTheChatScrollsItAfterAPause() {
        for natural in [true, false] {
            func opened() -> Scroll {
                var steps = Scroll()
                XCTAssertEqual(steps.take(x: 0, up: -1, natural: natural, precise: false, phase: .wheel, place: .chrome, expanded: false, at: 5), .expand)
                XCTAssertTrue(steps.consumed)
                steps.changed(expanded: true, at: 5)
                return steps
            }
            // The chat has it at once after a usual pause: what was left of the turn was never the chat's.
            var wheel = opened()
            XCTAssertTrue(consumes(&wheel, up: -1, natural: natural, .wheel, over: newest, at: 5.1))
            XCTAssertFalse(consumes(&wheel, up: -1, natural: natural, .wheel, over: newest, at: 5.5))
            // Nor does Shift, which turns it sideways, make it the chat's.
            var shifted = opened()
            XCTAssertFalse(consumes(&shifted, x: 1, up: 0, natural: natural, .wheel, over: newest, at: 5.1))
            XCTAssertTrue(consumes(&shifted, up: -1, natural: natural, .wheel, over: newest, at: 5.2))
            XCTAssertFalse(consumes(&shifted, up: -1, natural: natural, .wheel, over: newest, at: 5.5))
            // Without a pause it is still the turn that opened it, over the Bots as well.
            var turning = opened()
            for step in 1...10 {
                XCTAssertTrue(consumes(&turning, up: -1, natural: natural, .wheel, over: step % 2 == 0 ? newest : .bots(scrolls: true), at: 5 + Double(step) * 0.2), "\(step)")
            }
            // Turned back it scrolls at once, and from there both ways.
            for up in [1.0, -1] { XCTAssertFalse(consumes(&turning, up: up, natural: natural, .wheel, over: newest, at: 7.1), "\(up)") }
        }
    }

    func testAnotherBotACloseOrACollapseEndsTheOpening() {
        for natural in [true, false] {
            for wheel in [false, true] {
                for end in [{ $0.endOpening() }, { $0.opened(at: 1.2) }, { $0.changed(expanded: false, at: 1.2) }] as [(inout Scroll) -> Void] {
                    var steps = Scroll(), phase = Scroll.Phase.wheel
                    if wheel {
                        XCTAssertEqual(steps.take(x: 0, up: -1, natural: natural, precise: false, phase: .wheel, place: .chrome, expanded: false, at: 1.1), .expand)
                    } else {
                        steps = pulledOpen(natural: natural)
                        phase = .moved
                    }
                    XCTAssertTrue(consumes(&steps, up: -5, natural: natural, phase, over: newest, at: 1.15))
                    end(&steps)
                    XCTAssertFalse(consumes(&steps, up: -5, natural: natural, phase, over: newest, at: 1.25))
                    if !wheel { XCTAssertFalse(consumes(&steps, up: -5, natural: natural, .momentum, over: newest, at: 1.3)) }
                }
            }
        }
    }

    func testCrossingBeforeThresholdPairsComposerEnd() {
        for natural in [true, false] {
            // Pull begins over composer, crosses onto bot rail before 10pt -> composer gets its .ended once.
            var fromDraft = Scroll()
            XCTAssertNil(fromDraft.take(x: 0, up: -4, natural: natural, precise: true, phase: .began, place: .draft(scrolls: false), expanded: false, at: 1))
            XCTAssertFalse(fromDraft.consumed)
            XCTAssertEqual(fromDraft.take(x: 0, up: -8, natural: natural, precise: true, phase: .moved, place: .bots(scrolls: false), expanded: false, at: 1.01), .expand)
            XCTAssertTrue(fromDraft.consumed)
            XCTAssertFalse(fromDraft.endDraft)
            XCTAssertNil(fromDraft.take(x: 0, up: 0, natural: natural, precise: true, phase: .ended, place: .bots(scrolls: false), expanded: true, at: 1.02))
            XCTAssertTrue(fromDraft.consumed)
            XCTAssertTrue(fromDraft.endDraft)
            XCTAssertNil(fromDraft.take(x: 0, up: -6, natural: natural, precise: true, phase: .momentum, place: .bots(scrolls: false), expanded: true, at: 1.03))
            XCTAssertTrue(fromDraft.consumed)
            XCTAssertFalse(fromDraft.endDraft)

            // Inverse: pull begins over bot rail, crosses onto composer to expand -> composer never heard start.
            var fromRail = Scroll()
            XCTAssertNil(fromRail.take(x: 0, up: -4, natural: natural, precise: true, phase: .began, place: .bots(scrolls: false), expanded: false, at: 1))
            XCTAssertEqual(fromRail.take(x: 0, up: -8, natural: natural, precise: true, phase: .moved, place: .draft(scrolls: false), expanded: false, at: 1.01), .expand)
            XCTAssertTrue(fromRail.consumed)
            XCTAssertNil(fromRail.take(x: 0, up: 0, natural: natural, precise: true, phase: .ended, place: .draft(scrolls: false), expanded: true, at: 1.02))
            XCTAssertTrue(fromRail.consumed)
            XCTAssertFalse(fromRail.endDraft)

            // Touched over composer, then .began over bot rail hits 10pt -> composer heard .touched, so gets .ended.
            var touchedDraft = Scroll()
            XCTAssertNil(touchedDraft.take(x: 0, up: 0, natural: natural, precise: true, phase: .touched, place: .draft(scrolls: false), expanded: false, at: 1))
            XCTAssertEqual(touchedDraft.take(x: 0, up: -12, natural: natural, precise: true, phase: .began, place: .bots(scrolls: false), expanded: false, at: 1.01), .expand)
            XCTAssertNil(touchedDraft.take(x: 0, up: 0, natural: natural, precise: true, phase: .ended, place: .bots(scrolls: false), expanded: true, at: 1.02))
            XCTAssertTrue(touchedDraft.consumed)
            XCTAssertTrue(touchedDraft.endDraft)

            // Direct .began over composer hits 10pt immediately -> consumed before composer hears .began, no .ended.
            var directDraft = Scroll()
            XCTAssertEqual(directDraft.take(x: 0, up: -12, natural: natural, precise: true, phase: .began, place: .draft(scrolls: false), expanded: false, at: 1), .expand)
            XCTAssertTrue(directDraft.consumed)
            XCTAssertNil(directDraft.take(x: 0, up: 0, natural: natural, precise: true, phase: .ended, place: .draft(scrolls: false), expanded: true, at: 1.01))
            XCTAssertTrue(directDraft.consumed)
            XCTAssertFalse(directDraft.endDraft)
        }
    }

    func testTheOpenChatClosesFromItsEndAndFromAroundIt() {
        for natural in [true, false] {
            for place in [Scroll.Place.chrome, .bots(scrolls: false), .bots(scrolls: true), .draft(scrolls: false)] {
                for away in [0.0, 600] {
                    var stage = Stage(natural, expanded: true, away: away)
                    XCTAssertEqual(stage.swipe(run(10, 8), over: place), [.collapse], "\(place), chat at \(away)")
                }
            }
            // At the end, near enough to it, and bouncing past it. The bottom has some padding as well.
            for away in [0.0, 1.5, -30] + (natural ? [QuickComposeViewport.bottomPadding] : []) {
                var stage = Stage(natural, expanded: true, away: away)
                XCTAssertEqual(stage.swipe(run(10, 8), over: nil), [.collapse], "at \(away)")
            }
            var short = Stage(natural, expanded: true, away: 0, content: 180)
            XCTAssertEqual(short.swipe(run(10, 8), over: nil), [.collapse], "all of it in view")
        }
    }

    func testAChatWithMoreToComeKeepsItsScrolls() {
        for natural in [true, false] {
            for away in [natural ? 14.0 : 3, 40, 600] {
                var stage = Stage(natural, expanded: true, away: away, content: 1_000)
                // To that end, and far past it, with the fingers down all along.
                XCTAssertEqual(stage.swipe(run(25, 60), momentum: [40, 30, 20, 10], over: nil), [], "from \(away)")
                XCTAssertEqual(stage.away, 0)
                XCTAssertTrue(stage.expanded)
                XCTAssertEqual(stage.swipe(run(10, 4), over: nil), [.collapse], "a new one from the end")
            }
            // Away from the end and back, all in one.
            var back = Stage(natural, expanded: true, away: 0)
            XCTAssertEqual(back.swipe(run(-20, 5) + run(20, 30), over: nil), [])
            XCTAssertEqual(back.away, 0)
            // Nobody knows where the chat is: it keeps the scroll.
            var unknown = Stage(natural, expanded: true)
            XCTAssertEqual(unknown.swipe(run(20, 30), over: .chat(nil)), [])
            // The pointer leaves the chat on the way (a Magic Mouse), or gets over it.
            for places in [[unknown.chat, .chrome], [.chrome, unknown.chat]] as [[Scroll.Place]] {
                var stage = Stage(natural, expanded: true)
                stage.send(0, 0, .began, over: places[0])
                for place in places { stage.send(0, 15, .moved, over: place) }
                for _ in 0..<20 { stage.send(0, 15, .moved, over: .chrome) }
                XCTAssertEqual(stage.taken, [])
            }
        }
    }

    func testMomentumNeverCounts() {
        for natural in [true, false] {
            let long = Array(repeating: 60.0, count: 80)
            for (expanded, sign) in [(false, -1.0), (false, 1), (true, 1), (true, -1)] {
                for place in [nil, Scroll.Place.chrome] {
                    var stage = Stage(natural, expanded: expanded, away: 0)
                    let over = expanded ? place : .chrome
                    XCTAssertEqual(stage.swipe([(0, 5 * sign)], momentum: long.map { $0 * sign }, over: over), [])
                    // Nor when nobody said that the fingers lifted.
                    stage.now += 1
                    stage.send(0, 0, .began, over: over)
                    for y in long { stage.send(0, y * sign, .momentum, over: over) }
                    // Nor does what comes after it without a new start.
                    stage.send(0, 60 * sign, .moved, over: over)
                    XCTAssertEqual(stage.taken, [])
                }
            }
            // It runs to the end of the chat, and bounces there.
            var stage = Stage(natural, expanded: true, away: 300)
            XCTAssertEqual(stage.swipe(run(20, 4), momentum: long, over: nil), [])
            XCTAssertEqual(stage.away, 0)
            XCTAssertTrue(stage.expanded)
        }
    }

    func testOneGestureTakesOneStep() {
        for natural in [true, false] {
            // One long way up, with fingers down for two seconds and momentum after them.
            var up = Stage(natural, expanded: true, away: 0)
            XCTAssertEqual(up.swipe(run(30, 250), momentum: Array(repeating: 80, count: 100), over: nil), [.collapse])
            XCTAssertTrue(up.shown)
            XCTAssertFalse(up.expanded)
            // One long way down, and up again in the same gesture.
            var down = Stage(natural)
            XCTAssertEqual(down.swipe(run(-20, 100) + run(20, 200)), [.expand])
            // Up and down again: it does not open what it closed.
            var turned = Stage(natural, expanded: true)
            XCTAssertEqual(turned.swipe(run(20, 60) + run(-20, 100)), [.collapse])
            XCTAssertEqual(turned.swipe(run(20, 5)), [.dismiss], "the next one goes on")
            // One whose end was never told does not add to the next.
            var lost = Stage(natural)
            for _ in 0..<2 {
                lost.now += 1
                lost.send(0, 0, .began, over: .chrome)
                lost.send(0, -8, .moved, over: .chrome)
            }
            XCTAssertEqual(lost.taken, [])
            // Fingers already scrolling as the popover opened: their gesture began elsewhere.
            var fresh = Stage(natural)
            fresh.send(0, -50, .moved, over: .chrome)
            XCTAssertEqual(fresh.taken, [])
        }
    }

    func testAfterEachChangeItRests() {
        for natural in [true, false] {
            func up(after wait: Double) -> [Scroll.Step] {
                var stage = Stage(natural, expanded: true)
                stage.now += 1
                stage.send(0, 0, .began, over: .chrome)
                stage.send(0, 20, .moved, over: .chrome)
                XCTAssertEqual(stage.taken, [.collapse])
                stage.send(0, 0, .ended, over: .chrome)
                return stage.swipe(run(20, 100), after: wait)
            }
            for wait in [0.01, 0.1, 0.25, 0.39] { XCTAssertEqual(up(after: wait), [], "\(wait) s after it closed, and to the end of that gesture") }
            for wait in [0.41, 1] { XCTAssertEqual(up(after: wait), [.dismiss], "\(wait)") }
            // Flick after flick, faster than it rests: only the first counts, then the next slower one.
            var flicks = Stage(natural, expanded: true)
            flicks.swipe(run(20, 5), momentum: [60, 40])
            for _ in 0..<2 { flicks.swipe(run(20, 5), momentum: [60, 40], after: 0.05) }
            XCTAssertEqual(flicks.taken, [.collapse])
            XCTAssertEqual(flicks.swipe(run(20, 5), after: 0.5), [.dismiss])
            // Opened by a click or a key, the popover or its chat, the same goes.
            for (rest, change) in [(Scroll.openedRest, nil), (Scroll.expandedRest, true), (Scroll.collapsedRest, false)] as [(Double, Bool?)] {
                for (wait, counts) in [(rest - 0.02, false), (rest + 0.02, true)] {
                    var steps = Scroll()
                    if let change { steps.changed(expanded: change, at: 50) } else { steps.opened(at: 50) }
                    let expanded = change == true
                    XCTAssertNil(steps.take(x: 0, up: 0, natural: natural, precise: true, phase: .began, place: .chrome, expanded: expanded, at: 50 + wait))
                    XCTAssertEqual(steps.take(x: 0, up: 50, natural: natural, precise: true, phase: .moved, place: .chrome, expanded: expanded, at: 51),
                                   !counts ? nil : expanded ? .collapse : .dismiss, "\(wait) of \(rest)")
                }
            }
            // A change that did not come from the scroll ends the gesture under way, however it is told.
            var clicked = Stage(natural, expanded: true)
            clicked.send(0, 0, .began, over: .chrome)
            clicked.state.setDrawer(expanded: false)
            for _ in 0..<50 { clicked.send(0, 20, .moved, over: .chrome) }
            XCTAssertEqual(clicked.taken, [])
        }
    }

    /// Fingers come down (`touched`) some time before they move (`began`).
    func testAGestureIsWhatItWasWhenTheFingersCameDown() {
        for natural in [true, false] {
            // They came down while it rested, and moved after that.
            for wait in [0.05, 0.35] {
                var stage = Stage(natural, expanded: true)
                stage.now += 1
                stage.send(0, 0, .began, over: .chrome)
                stage.send(0, 20, .moved, over: .chrome)
                XCTAssertEqual(stage.taken, [.collapse])
                stage.send(0, 0, .ended, over: .chrome)
                let closed = stage.now
                stage.now = closed + wait
                stage.send(0, 0, .touched, over: .chrome)
                stage.now = closed + 0.41
                stage.send(0, 0, .began, over: .chrome)
                for _ in 0..<50 {
                    stage.now += 0.008
                    stage.send(0, 20, .moved, over: .chrome)
                }
                XCTAssertEqual(stage.taken, [.collapse], "touched \(wait) s after it closed")
                XCTAssertTrue(stage.shown)
                stage.send(0, 0, .ended, over: .chrome)
                XCTAssertEqual(stage.swipe(run(20, 5)), [.dismiss], "the next one, told without a touch")
            }
            // Over a chat with more to come, or a long draft, that is not there any more as they move.
            let down = Stage.chat(natural, away: 40)
            for place in [down, .draft(scrolls: true)] {
                var stage = Stage(natural, expanded: true, away: 0)
                stage.send(0, 0, .touched, over: place)
                stage.now += 0.1
                stage.send(0, 0, .began, over: nil)
                for _ in 0..<50 { stage.send(0, 20, .moved, over: nil) }
                XCTAssertEqual(stage.taken, [], "\(place)")
                XCTAssertTrue(stage.expanded)
                stage.send(0, 0, .ended, over: nil)
                XCTAssertEqual(stage.swipe(run(20, 5), over: nil), [.collapse], "a new one from the end")
            }
            // Repeated mayBegin events keep the first touch's chat ownership and cooldown latch.
            var repeatedChat = Stage(natural, expanded: true, away: 0)
            repeatedChat.send(0, 0, .touched, over: down)
            repeatedChat.now += 0.05
            repeatedChat.send(0, 0, .touched, over: nil)
            repeatedChat.now += 0.05
            repeatedChat.send(0, 16, .began, over: nil)
            for _ in 0..<10 { repeatedChat.send(0, 16, .moved, over: nil) }
            XCTAssertEqual(repeatedChat.taken, [])
            XCTAssertTrue(repeatedChat.expanded)
            repeatedChat.send(0, 0, .ended, over: nil)
            XCTAssertEqual(repeatedChat.swipe(run(20, 5), over: nil), [.collapse])

            var repeatedCooldown = Stage(natural, expanded: true)
            repeatedCooldown.now += 1
            repeatedCooldown.send(0, 0, .began, over: .chrome)
            repeatedCooldown.send(0, 20, .moved, over: .chrome)
            XCTAssertEqual(repeatedCooldown.taken, [.collapse])
            repeatedCooldown.send(0, 0, .ended, over: .chrome)
            let closed = repeatedCooldown.now
            repeatedCooldown.now = closed + 0.35
            repeatedCooldown.send(0, 0, .touched, over: .chrome)
            repeatedCooldown.now = closed + 0.45
            repeatedCooldown.send(0, 0, .touched, over: .chrome)
            repeatedCooldown.now = closed + 0.46
            repeatedCooldown.send(0, 20, .began, over: .chrome)
            for _ in 0..<20 {
                repeatedCooldown.now += 0.008
                repeatedCooldown.send(0, 20, .moved, over: .chrome)
            }
            XCTAssertEqual(repeatedCooldown.taken, [.collapse])
            XCTAssertTrue(repeatedCooldown.shown)
            repeatedCooldown.send(0, 0, .ended, over: .chrome)
            XCTAssertEqual(repeatedCooldown.swipe(run(20, 5)), [.dismiss])
        }
    }

    func testATouchThatWasFreeGoesOnAsAnyGesture() {
        for natural in [true, false] {
            // Down at rest, then a move, even its first points in the event that starts it.
            for (expanded, y, step) in [(false, -10.0, Scroll.Step.expand), (true, 16, .collapse), (false, 40, .dismiss)] {
                var stage = Stage(natural, expanded: expanded)
                stage.send(0, 0, .touched, over: .chrome)
                stage.now += 0.5
                stage.send(0, y / 2, .began, over: .chrome)
                stage.send(0, y / 2, .moved, over: .chrome)
                XCTAssertEqual(stage.taken, [step])
                // The same from a device that never tells of a touch.
                var direct = Stage(natural, expanded: expanded)
                direct.send(0, y / 2, .began, over: .chrome)
                direct.send(0, y / 2, .moved, over: .chrome)
                XCTAssertEqual(direct.taken, [step])
            }
        }
    }

    func testATouchThatLiftsLeavesNothingBehind() {
        for natural in [true, false] {
            // In the rest after the chat closed, and over a chat with more to come; lifted, then a fresh gesture.
            for touches in [false, true] {
                var rested = Stage(natural)
                rested.steps.changed(expanded: false, at: rested.now)
                rested.now += 0.1
                rested.send(0, 0, .touched, over: .chrome)
                rested.send(0, 0, .ended, over: .chrome)
                var chat = Stage(natural, expanded: true, away: 300)
                chat.send(0, 0, .touched, over: nil)
                chat.send(0, 0, .ended, over: nil)
                chat.away = 0
                for (stage, step) in [(rested, Scroll.Step.dismiss), (chat, .collapse)] {
                    var stage = stage
                    stage.now += 0.5
                    if touches { stage.send(0, 0, .touched, over: .chrome) }
                    XCTAssertEqual(stage.swipe(run(20, 5), after: 0.01), [step], "touched \(touches)")
                }
            }
            // The popover closed under a touch, so nobody told that it lifted, and opened again.
            var steps = Scroll()
            XCTAssertNil(steps.take(x: 0, up: 0, natural: natural, precise: true, phase: .touched, place: .draft(scrolls: true), expanded: false, at: 10))
            steps.opened(at: 20)
            XCTAssertNil(steps.take(x: 0, up: 0, natural: natural, precise: true, phase: .began, place: .chrome, expanded: false, at: 21))
            XCTAssertEqual(steps.take(x: 0, up: -20, natural: natural, precise: true, phase: .moved, place: .chrome, expanded: false, at: 21.01), .expand)
        }
    }

    func testSidewaysScrollsTakeNoStep() {
        for natural in [true, false] {
            for sign in [-1.0, 1] {
                for expanded in [false, true] {
                    for place in [Scroll.Place.chrome, .bots(scrolls: true)] {
                        var stage = Stage(natural, expanded: expanded)
                        XCTAssertEqual(stage.swipe([(-30, 8 * sign), (-40, 9 * sign), (-20, 10 * sign)], over: place), [], "through the Bots")
                        XCTAssertEqual(stage.swipe([(30, 8 * sign), (-40, 9 * sign), (20, 10 * sign)], over: place), [], "and back")
                        XCTAssertEqual(stage.swipe([(12, 12 * sign)], over: place), [])
                        // Once sideways it stays so, however far up or down it goes then.
                        XCTAssertEqual(stage.swipe([(9, 2 * sign)] + run(20 * sign, 60), over: place), [])
                    }
                }
            }
            // Closing the popover, and any step over Bots that scroll, takes a steeper way.
            var closed = Stage(natural)
            XCTAssertEqual(closed.swipe(Array(repeating: (4, 6), count: 30)), [])
            XCTAssertEqual(closed.swipe(Array(repeating: (4, 6), count: 5) + run(-20, 1)), [], "nor has it gone down")
            XCTAssertEqual(closed.swipe(Array(repeating: (4, -6), count: 5), over: .bots(scrolls: true)), [])
            XCTAssertEqual(closed.swipe(Array(repeating: (4, -6), count: 5), over: .bots(scrolls: false)), [.expand])
            XCTAssertEqual(closed.swipe(Array(repeating: (4, 6), count: 5), over: .bots(scrolls: true)), [])
            XCTAssertEqual(closed.swipe(Array(repeating: (4, 6), count: 5)), [.collapse])
            XCTAssertEqual(closed.swipe(Array(repeating: (2, 6), count: 10), over: .bots(scrolls: true)), [.dismiss])
        }
    }

    func testAWheelGoesByItsNotches() {
        for natural in [true, false] {
            var stage = Stage(natural)
            XCTAssertEqual(stage.wheel([-0.1]), [.expand], "a slow notch barely moves")
            // The same turn goes on into the chat, and back.
            XCTAssertEqual(stage.wheel([-1, -1, -1, 1, 1, 1, 1], after: 0.05), [])
            XCTAssertEqual(stage.wheel([1]), [.collapse])
            XCTAssertEqual(stage.wheel(Array(repeating: 1, count: 100), after: 0.05), [], "the wheel spins on")
            XCTAssertTrue(stage.shown)
            XCTAssertEqual(stage.wheel([1, 1]), [], "two notches are no farewell")
            XCTAssertEqual(stage.wheel([1, 1, 1]), [.dismiss])
            // Notches with rests between them do not add up, and Shift turns them sideways.
            var slow = Stage(natural)
            XCTAssertEqual(slow.wheel(Array(repeating: 1, count: 10), gap: 0.3), [])
            slow.now += 1
            for _ in 0..<5 { slow.send(-1, 0, .wheel, over: .chrome, precise: false) }
            XCTAssertEqual(slow.taken, [])
            // A wheel that says points, without phases.
            for step in 0..<20 {
                slow.now += 0.3
                slow.send(0, -3, .wheel, over: .chrome)
                XCTAssertEqual(slow.taken, [], "\(step)")
            }
            slow.now += 1
            for _ in 0..<4 {
                XCTAssertEqual(slow.taken, [])
                slow.now += 0.02
                slow.send(0, -3, .wheel, over: .chrome)
            }
            XCTAssertEqual(slow.taken, [.expand])
        }
    }

    func testAWheelThatScrolledTheChatStopsAtItsEnd() {
        for natural in [true, false] {
            // Fast, and slower than a pause anywhere else.
            for gap in [0.05, 0.3, 0.5] {
                var stage = Stage(natural, expanded: true, away: 20)
                XCTAssertEqual(stage.wheel(Array(repeating: 1, count: 40), gap: gap, over: nil), [], "\(gap)")
                XCTAssertEqual(stage.away, 0)
                XCTAssertEqual(stage.wheel([1], over: nil), [.collapse], "rested, from the end")
            }
            // One still turning since the chat closed has to stop first.
            var spun = Scroll()
            spun.changed(expanded: false, at: 30)
            for step in 0...100 {
                XCTAssertNil(spun.take(x: 0, up: step % 2 == 0 ? -1 : 1, natural: natural, precise: false, phase: .wheel, place: .chrome, expanded: false, at: 30 + Double(step) * 0.05))
            }
            XCTAssertEqual(spun.take(x: 0, up: -1, natural: natural, precise: false, phase: .wheel, place: .chrome, expanded: false, at: 35.3), .expand)
        }
    }

    func testADraftLongerThanItsBoxKeepsItsScrolls() {
        for natural in [true, false] {
            let draft = Scroll.Place.draft(scrolls: true)
            for expanded in [false, true] {
                for y in [-20.0, 20] {
                    var stage = Stage(natural, expanded: expanded, away: 0)
                    XCTAssertEqual(stage.swipe(run(y, 60), momentum: [y, y], over: draft), [])
                    XCTAssertEqual(stage.wheel(Array(repeating: y, count: 10), over: draft), [])
                    // The pointer leaves it before the fingers do.
                    stage.now += 1
                    stage.send(0, y, .began, over: draft)
                    for _ in 0..<20 { stage.send(0, y, .moved, over: .chrome) }
                    XCTAssertEqual(stage.taken, [])
                }
            }
        }
    }

    func testScrollingAwayKeepsTheDraftAndReadsNothing() {
        for natural in [true, false] {
            var stage = Stage(natural)
            func chat(_ ids: [String]) {
                stage.state.apply(history: QuickComposeHistory(slug: "oss", version: ids.joined(), loaded: true, messages: ids.map { QuickComposeChatMessage(id: $0, role: .bot, text: $0) }),
                                  presence: ["oss": .unread], epoch: stage.state.epoch)
                stage.state.showed(QuickComposeEnd(slug: "oss", newest: ids.last, inView: true))
            }
            stage.state.draft = "half a thought"
            chat(["o1"])
            XCTAssertTrue(stage.state.selectedUnread)
            // Opened and closed again before the popover got all the way.
            XCTAssertEqual(stage.swipe(run(-10, 3)), [.expand])
            XCTAssertEqual(stage.swipe(run(10, 3)), [.collapse])
            XCTAssertTrue(stage.state.selectedUnread)
            XCTAssertEqual(stage.state.readHere.keys.sorted(), [])
            XCTAssertTrue(stage.state.scroll.following)
            chat(["o1", "o2"])
            XCTAssertEqual(stage.swipe(run(10, 6)), [.dismiss])
            XCTAssertEqual(stage.state.draft, "half a thought")
            XCTAssertTrue(stage.state.selectedUnread)
            XCTAssertEqual(stage.state.readHere.keys.sorted(), [])
            XCTAssertGreaterThan(stage.state.drawer.unseen, 0)
            // Opened again, all of it is still there.
            stage.state.opened()
            XCTAssertEqual(stage.state.draft, "half a thought")
            XCTAssertTrue(stage.state.selectedUnread)
            // A chat that was read stays so.
            stage.state.setDrawer(expanded: true)
            chat(["o1", "o2"])
            XCTAssertEqual(stage.state.readHere.keys.sorted(), ["oss"])
            stage.shown = true
            XCTAssertEqual(stage.swipe(run(10, 3)), [.collapse])
            XCTAssertEqual(stage.swipe(run(10, 6)), [.dismiss])
            XCTAssertEqual(stage.state.readHere.keys.sorted(), ["oss"])
        }
    }

    func testTheTopIsTheTopInEveryScrollView() {
        typealias View = QuickComposeViewport
        // 400 of 1000 points in view, `down` from the top, as a flipped content and any other tell it.
        func views(_ down: Double, content: Double = 1_000, top: Double = 0, bottom: Double = 0) -> [View] {
            let minY = down - top
            return [View(minY: minY, maxY: minY + 400, content: content, flipped: true, insetTop: top, insetBottom: bottom),
                    View(minY: content - minY - 400, maxY: content - minY, content: content, flipped: false, insetTop: top, insetBottom: bottom)]
        }
        for (top, bottom) in [(0.0, 0.0), (24, 0), (24, 10)] {
            for (index, view) in views(0, top: top, bottom: bottom).enumerated() {
                XCTAssertEqual(view, View(top: 0, height: 400, content: 1_000 + top + bottom), "\(index)")
                XCTAssertTrue(view.isAtTop)
                XCTAssertFalse(view.showsEnd)
            }
            for down in [-40.0, 0.4, 2] { XCTAssertTrue(views(down, top: top, bottom: bottom).allSatisfy(\.isAtTop), "\(down)") }
            for down in [2.5, 24, 600 + top + bottom] { XCTAssertFalse(views(down, top: top, bottom: bottom).contains(where: \.isAtTop), "\(down)") }
            XCTAssertTrue(views(600 + top + bottom, top: top, bottom: bottom).allSatisfy(\.showsEnd))
        }
        // Nothing to scroll, wherever it says it is.
        for down in [-20.0, 0, 5] { XCTAssertTrue(views(down, content: 300).allSatisfy { $0.isAtTop && $0.isAtBottom }) }
        XCTAssertTrue(views(0, content: 400).allSatisfy(\.isAtTop))
    }

    func testTheBottomIsWhereTheChatOpens() {
        func view(_ below: Double, _ content: Double = 1_000) -> QuickComposeViewport { QuickComposeViewport(top: content - 400 - below, height: 400, content: content) }
        // The app stops at the marker over the padding, a person at the very end, and a bounce past it.
        for below in [QuickComposeViewport.bottomPadding, 13, 1, 0, -40] { XCTAssertTrue(view(below).isAtBottom, "\(below)") }
        for below in [13.5, 40, 600] { XCTAssertFalse(view(below).isAtBottom, "\(below)") }
        // One all in view stays there while it bounces past its top, where its end is further away.
        for content in [200.0, 400, 413] { XCTAssertTrue(QuickComposeViewport(top: -60, height: 400, content: content).isAtBottom, "\(content)") }
    }

    /// Fingers going up at the bottom bounce the chat there before they close it, or when they stop short of that.
    func testABounceAtTheBottomKeepsFollowingAndReadsNothingNew() {
        for content in [1_000.0, 1_000.3] {
            for live in [true, false] {
                func view(_ top: Double) -> QuickComposeViewport { QuickComposeViewport(top: top, height: 400, content: content) }
                var stage = Stage(true, expanded: true, away: 0, content: content)
                func chat(_ ids: [String], inView: Bool) {
                    stage.state.apply(history: QuickComposeHistory(slug: "oss", version: ids.joined(), loaded: true, messages: ids.map { QuickComposeChatMessage(id: $0, role: .bot, text: $0) }),
                                      presence: ["oss": .unread], epoch: stage.state.epoch)
                    if inView { stage.state.showed(QuickComposeEnd(slug: "oss", newest: ids.last, inView: true)) }
                }
                chat(["o1"], inView: true)
                XCTAssertFalse(stage.state.selectedUnread)
                // A reply is there that the chat has not drawn yet: no bounce reads it.
                chat(["o1", "o2"], inView: false)
                XCTAssertTrue(stage.state.selectedUnread)
                var last = view(588)
                for top in [596.0, 604, 612, 608, 602, 600.4, 600] {
                    // The wheel monitor's part, for as long as the fingers go up.
                    if top > last.top { stage.state.scrolled(.userScrolled(towardOlder: false)) }
                    stage.state.moved(from: last, to: view(top), live: live)
                    last = view(top)
                    XCTAssertTrue(stage.state.scroll.following, "\(top) of \(content), live \(live)")
                    XCTAssertEqual(stage.state.scroll.unseen, 0)
                    XCTAssertTrue(stage.state.selectedUnread)
                }
                XCTAssertTrue(stage.expanded)
                chat(["o1", "o2"], inView: true)
                XCTAssertFalse(stage.state.selectedUnread, "drawn, it is read as ever")
            }
        }
        // A real scroll up is still one, a slow drag of the scroll bar too.
        var drag = Stage(false, expanded: true), last = QuickComposeViewport(top: 600, height: 400, content: 1_000)
        for top in [599.0, 598, 597, 596] {
            let now = QuickComposeViewport(top: top, height: 400, content: 1_000)
            drag.state.moved(from: last, to: now, live: true)
            last = now
        }
        XCTAssertFalse(drag.state.scroll.following)
    }

    /// Closing a short chat with a scroll must not leave it behind for good: it only bounces.
    func testAShortChatGoesOnFollowing() {
        func view(_ top: Double, _ content: Double) -> QuickComposeViewport { QuickComposeViewport(top: top, height: 400, content: content) }
        for content in [200.0, 400, 412] {
            XCTAssertTrue(view(0, content).alwaysShowsEnd)
            for live in [true, false] {
                XCTAssertNil(view(-20, content).scrolled(from: view(0, content), live: live, following: true), "\(content), live \(live)")
            }
        }
        // The chat that bounced is followed as before, so its next reply is seen.
        for live in [true, false] {
            var stage = Stage(true, expanded: true)
            stage.state.moved(from: view(0, 400), to: view(-20, 400), live: live)
            XCTAssertTrue(stage.state.scroll.following, "live \(live)")
        }
        XCTAssertEqual(view(50, 500).scrolled(from: view(100, 500), live: false, following: true), .userScrolled(towardOlder: true), "a longer one is left")
        XCTAssertFalse(view(0, 414).alwaysShowsEnd)
        XCTAssertEqual(view(50, 500).scrolled(from: view(100, 500), live: true, following: true), .userScrolled(towardOlder: true))
    }

    // MARK: Height

    /// How far along `QuickComposeGlide.curve` is after `time` (0 to 1) of its duration, as Core Animation reads it.
    private func progress(_ time: Double) -> Double {
        let curve = QuickComposeGlide.curve
        func along(_ t: Double, _ a: Double, _ b: Double) -> Double { 3 * a * t * (1 - t) * (1 - t) + 3 * b * t * t * (1 - t) + t * t * t }
        var low = 0.0, high = 1.0
        for _ in 0..<50 {
            let middle = (low + high) / 2
            if along(middle, curve.x1, curve.x2) < time { low = middle } else { high = middle }
        }
        return along((low + high) / 2, curve.y1, curve.y2)
    }

    func testTheCurveLandsSoftlyAndNeverPassesItsEnd() {
        var last = 0.0
        for step in 0...200 {
            let now = progress(Double(step) / 200)
            XCTAssertGreaterThanOrEqual(now, last - 1e-9)
            XCTAssertLessThanOrEqual(now, 1 + 1e-9)
            last = now
        }
        XCTAssertEqual(last, 1, accuracy: 1e-9)
        XCTAssertGreaterThan(progress(0.5), 0.9, "most of the way in the first half")
    }

    func testTheHeightSlidesJumpsOrStays() {
        var glide = QuickComposeGlide(at: 216)
        XCTAssertEqual(glide.move(to: 216, from: 216, animated: true, still: false), .none)
        XCTAssertEqual(glide.move(to: 640, from: 216, animated: true, still: false), .slide(QuickComposeGlide.duration))
        XCTAssertEqual(glide.move(to: 640, from: 300, animated: true, still: false), .none, "on its way: not started over")
        XCTAssertEqual(glide.move(to: 640, from: 300, animated: false, still: false), .none, "nor cut short by a keystroke")
        XCTAssertEqual(glide.move(to: 216, from: 500, animated: true, still: false), .slide(QuickComposeGlide.duration), "turned around")
        XCTAssertEqual(glide.move(to: 225, from: 400, duration: 0.12, animated: false, still: false), .slide(0.12), "a longer draft meanwhile")
        XCTAssertEqual(glide.move(to: 242, from: 225, animated: false, still: false), .jump, "at rest it grows with the draft at once")
        // Reduce Motion, or not on screen.
        XCTAssertEqual(glide.move(to: 640, from: 242, animated: true, still: true), .jump)
        XCTAssertEqual(glide.move(to: 640, from: 640, animated: true, still: true), .none)
        XCTAssertEqual(glide.move(to: 216, from: 640, animated: true, still: false), .slide(QuickComposeGlide.duration))
        XCTAssertEqual(glide.move(to: 216, from: 450, animated: true, still: true), .jump, "Reduce Motion turned on meanwhile")
        XCTAssertEqual(glide.target, 216)
    }

    func testAPopoverClosedOnItsWayStartsAfreshNextTime() {
        var glide = QuickComposeGlide(at: 216)
        _ = glide.move(to: 640, from: 216, animated: true, still: false)
        glide.hold(at: 431.5)
        XCTAssertFalse(glide.isUnderWay(at: 431.5))
        XCTAssertEqual(glide.move(to: 216, from: 431.5, animated: true, still: true), .jump)
        XCTAssertEqual(glide.target, 216)
    }

    /// Clicks faster than the slide, on every screen: each step fits it, and the last click's height is where it ends.
    func testClickingFasterThanItSlidesEndsAtTheLastHeight() {
        for available in [250.0, 300, 500, 664, 1_400] {
            func height(_ expanded: Bool) -> Double { QuickComposeLayout(expanded: expanded, available: available, composer: QuickComposeComposer.row).height }
            for clicks in 1...7 {
                for frames in [1, 2, 5, 9, 16, 40] {
                    var expanded = false, current = height(false), glide = QuickComposeGlide(at: current)
                    var from = current, to = current, began = 0
                    // 60 frames a second, a click every `frames` of them, then time to land.
                    for frame in 0..<(clicks * frames + 20) {
                        if frame % frames == 0, frame / frames < clicks {
                            expanded.toggle()
                            guard case .slide(let duration) = glide.move(to: height(expanded), from: current, animated: true, still: false) else {
                                XCTAssertEqual(current, height(expanded), accuracy: 0.01)
                                continue
                            }
                            XCTAssertEqual(duration, QuickComposeGlide.duration)
                            (from, to, began) = (current, height(expanded), frame)
                        }
                        current = from + (to - from) * progress(min(Double(frame - began) / 60 / QuickComposeGlide.duration, 1))
                        XCTAssertLessThanOrEqual(current, QuickComposeLayout.budget(available: available) + 0.001)
                    }
                    let mode = "\(available), \(clicks) clicks, every \(frames) frames"
                    XCTAssertEqual(expanded, clicks % 2 == 1)
                    XCTAssertEqual(current, height(expanded), accuracy: 0.001, mode)
                    XCTAssertFalse(glide.isUnderWay(at: current), mode)
                }
            }
        }
    }
}
