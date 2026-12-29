import XCTest
@testable import ThreebotMacCore

/// The menu bar icon: how many Bots wait, where that comes from, when it goes, and what is drawn.
final class MenuBarUnreadTests: XCTestCase {
    /// A page of the gateway with this title.
    private func page(_ title: String? = nil, window: String? = nil) -> QuickComposeUnread {
        var unread = QuickComposeUnread()
        unread.arrived()
        unread.windowShows(window)
        unread.titled(title)
        return unread
    }

    // MARK: The page's title

    func testTheTitleSaysHowManyBotsWait() {
        for (title, count) in [("Threebot", 0), ("(1) Threebot", 1), ("(3) Threebot", 3), ("(12) Threebot", 12)] {
            XCTAssertEqual(QuickComposeUnread.count(inTitle: title), count, title)
            XCTAssertEqual(page(title).count, count, title)
        }
        for other in ["", "()", "() Threebot", "(-2) Threebot", "(2)Threebot", "(2) Threebot ", "(x) Threebot", "(1234567) Threebot", "(\u{0663}) Threebot",
                      "(2) Sign in", "Sign in \u{00B7} Cloudflare Access", ") Threebot", "( ) Threebot"] {
            XCTAssertEqual(QuickComposeUnread.count(inTitle: other), 0, other)
        }
        XCTAssertEqual(QuickComposeUnread.count(inTitle: nil), 0)
    }

    /// The page's side: which Bots its title counts, and how it writes that.
    func testThePageStillWritesThatTitle() throws {
        let page = try repositoryFile("web/src/App.tsx")
        XCTAssertTrue(page.contains("document.title = n ? `(${n}) Threebot` : \"Threebot\";"))
        XCTAssertTrue(page.contains("!b.hidden && [\"unread\", \"waiting\"].includes(botStatus(b))"))
    }

    func testAClosedPopoverFollowsTheTitle() {
        var unread = page("Threebot")
        for (title, count) in [("(1) Threebot", 1), ("(2) Threebot", 2), ("(1) Threebot", 1), ("Threebot", 0)] {
            unread.titled(title)
            XCTAssertEqual(unread.count, count)
        }
    }

    // MARK: Leaving

    func testNothingStaysOfAnAccountThatWasLeft() {
        var unread = page("(2) Threebot", window: "oss")
        unread.noticed(tag: "oss", windowVisible: false)
        XCTAssertEqual(unread.count, 3)
        unread.left()
        XCTAssertEqual(unread.count, 0)
        // The old page is still on screen, and still talks.
        unread.titled("(4) Threebot")
        unread.windowShows("oss")
        unread.noticed(tag: "oss", windowVisible: false)
        XCTAssertEqual(unread.count, 0)
        unread.arrived()
        XCTAssertEqual(unread.count, 0, "the next page starts afresh")
        unread.titled("(1) Threebot")
        XCTAssertEqual(unread.count, 1)
    }

    func testASignInThatEndedClearsTheCountUntilThePageCountsAgain() {
        var unread = page("(2) Threebot", window: "oss")
        unread.noticed(tag: "oss", windowVisible: false)
        unread.signedOut()
        XCTAssertEqual(unread.count, 0)
        unread.titled("(1) Threebot")
        XCTAssertEqual(unread.count, 1, "signed in again in place")
    }

    /// `launch` returns early when the server does not come up, so the badge goes before it asks.
    func testARelaunchClearsTheBadgeBeforeItCanFail() throws {
        let file = try repositoryFile("macos/Sources/ThreebotMac/Pairing.swift")
        let launch = try XCTUnwrap(file.components(separatedBy: "func launch(").last)
        let before = try XCTUnwrap(launch.components(separatedBy: "try await").first)
        XCTAssertNotEqual(before, launch)
        XCTAssertTrue(before.contains("\n        menuBarLeft()"))
    }

    // MARK: The Bot open in the window

    func testTheWindowsBotCountsOnceItFinishesUnseen() {
        var unread = page("(1) Threebot", window: "oss")
        unread.noticed(tag: "oss", windowVisible: true)
        XCTAssertEqual(unread.count, 1, "seen as it came")
        unread.noticed(tag: "career", windowVisible: false)
        XCTAssertEqual(unread.count, 1, "the page counts the others itself")
        for _ in 0..<2 { unread.noticed(tag: "oss", windowVisible: false) }
        XCTAssertEqual(unread.count, 2, "one Bot, however many replies")
        var seen = unread, moved = unread, read = unread, asks = unread
        seen.windowSeen()
        XCTAssertEqual(seen.count, 1)
        moved.windowShows("oss")
        XCTAssertEqual(moved.count, 2, "still that Bot")
        moved.windowShows("career")
        XCTAssertEqual(moved.count, 1)
        read.popoverRead("career")
        XCTAssertEqual(read.count, 2)
        read.popoverRead("oss")
        XCTAssertEqual(read.count, 1)
        // The page counts a Bot that asks for an answer, also the open one.
        asks.noticed(tag: "waiting:career:1", windowVisible: false)
        XCTAssertEqual(asks.count, 2)
        asks.noticed(tag: "waiting:oss:1", windowVisible: false)
        asks.titled("(2) Threebot")
        XCTAssertEqual(asks.count, 2)
    }

    // MARK: Read in the popover

    private func chat(_ state: inout QuickComposeState, _ slug: String, _ replies: [String], _ activities: [String: QuickComposeActivity], streaming: Bool = false) {
        let messages = replies.map { QuickComposeChatMessage(id: $0, role: .bot, text: $0, streaming: streaming && $0 == replies.last) }
        state.apply(history: QuickComposeHistory(slug: slug, version: "\(replies) \(streaming)", loaded: true, messages: messages), presence: activities, epoch: state.epoch)
    }

    private func draw(_ state: inout QuickComposeState) {
        guard let slug = state.selected else { return }
        state.showed(QuickComposeEnd(slug: slug, newest: state.histories[slug]?.messages.last?.id, inView: true))
    }

    /// The popover just opened on OSS, and what it says was read, as `slug:reply`.
    private func popover() -> (store: QuickComposeStore, said: Said) {
        let store = QuickComposeStore(), said = Said()
        store.state.bind(origin: "aaaaaaaaaaaaaaaa")
        store.state.apply(bots: ["oss", "bench", "career"].map { QuickComposeBot(slug: $0, name: $0, primary: $0 == "oss") }, ticket: store.state.beginLoad())
        store.state.select("oss")
        store.state.opened()
        store.onRead = { said.list.append("\($0):\($1.run)") }
        return (store, said)
    }

    private final class Said { var list: [String] = [] }

    func testAReplyIsReadOnceItsChatIsRevealed() {
        let (store, said) = popover()
        chat(&store.state, "oss", ["o1"], ["oss": .unread, "bench": .unread])
        draw(&store.state)
        for _ in 0..<3 {
            store.state.setDrawer(expanded: true, revealing: true)
            draw(&store.state)
            store.state.setDrawer(expanded: false)
            store.state.revealed()
        }
        XCTAssertEqual(said.list, [], "turned around before anyone saw it")
        XCTAssertEqual(store.state.statuses["oss"], .unread)
        store.state.setDrawer(expanded: true, revealing: true)
        store.state.revealed()
        XCTAssertEqual(said.list, ["oss:o1"])
        XCTAssertEqual(store.state.statuses["oss"], .idle)
        XCTAssertEqual(store.state.presence["oss"], .unread, "T3's word stays what it was")
        chat(&store.state, "oss", ["o1"], ["oss": .unread])
        XCTAssertEqual(said.list, ["oss:o1"], "said once")
    }

    func testAReplyStillBeingWrittenIsReadWhenItIsWhole() {
        for closes in [false, true] {
            let (store, said) = popover()
            store.state.setDrawer(expanded: true)
            chat(&store.state, "oss", ["o1"], ["oss": .working], streaming: true)
            draw(&store.state)
            if closes { store.state.close() }
            chat(&store.state, "oss", ["o1"], ["oss": .unread])
            XCTAssertEqual(said.list, closes ? [] : ["oss:o1"], "closes: \(closes)")
        }
    }

    func testTheNextReplyIsUnreadUntilItIsDrawn() {
        let (store, said) = popover()
        store.state.setDrawer(expanded: true)
        chat(&store.state, "oss", ["o1"], ["oss": .unread])
        draw(&store.state)
        chat(&store.state, "oss", ["o1", "o2"], ["oss": .unread])
        XCTAssertTrue(store.state.selectedUnread)
        draw(&store.state)
        XCTAssertFalse(store.state.selectedUnread)
        XCTAssertEqual(said.list, ["oss:o1", "oss:o2"])
    }

    func testABotLeftBehindStaysReadUntilT3HasNews() {
        let (store, said) = popover(), both: [String: QuickComposeActivity] = ["oss": .unread, "bench": .unread]
        store.state.setDrawer(expanded: true)
        chat(&store.state, "oss", ["o1"], both)
        draw(&store.state)
        store.state.select("bench")
        XCTAssertEqual(store.state.statuses["oss"], .idle)
        XCTAssertEqual(store.state.statuses["bench"], .unread)
        // T3 has yet to hear of it, or only speaks for another machine.
        chat(&store.state, "bench", ["b1"], both)
        chat(&store.state, "bench", ["b1"], ["bench": .unread])
        XCTAssertEqual(store.state.statuses["oss"], .idle)
        chat(&store.state, "bench", ["b1"], ["oss": .working])
        chat(&store.state, "bench", ["b1"], ["oss": .unread])
        XCTAssertEqual(store.state.statuses["oss"], .unread, "worked, and answered again")
        XCTAssertEqual(said.list, ["oss:o1"])
        // Back there, the reply read before is not taken for the new one.
        store.state.select("oss")
        chat(&store.state, "oss", ["o1", "o2"], ["oss": .unread])
        XCTAssertTrue(store.state.selectedUnread)
    }

    func testTheNextOpeningAsksT3Again() {
        let (store, said) = popover()
        store.state.setDrawer(expanded: true)
        chat(&store.state, "oss", ["o1"], ["oss": .unread])
        draw(&store.state)
        store.state.close()
        store.state.opened()
        XCTAssertTrue(store.state.selectedUnread, "T3 never said that it heard")
        store.state.setDrawer(expanded: true)
        XCTAssertEqual(said.list, ["oss:o1", "oss:o1"])
    }

    func testWhatWasReadGoesWithTheAccountAndTheBot() {
        let (store, _) = popover()
        store.state.setDrawer(expanded: true)
        chat(&store.state, "oss", ["o1"], ["oss": .unread])
        draw(&store.state)
        var out = store.state, unlisted = store.state
        out.signOut()
        XCTAssertEqual(out.readHere, [:])
        unlisted.apply(bots: [QuickComposeBot(slug: "bench", name: "bench")], ticket: unlisted.beginLoad())
        XCTAssertEqual(unlisted.readHere, [:])
    }

    func testThePopoverHangsFromTheWholeIcon() throws {
        let file = try repositoryFile("macos/Sources/ThreebotMac/QuickComposePopover.swift")
        // An empty rectangle follows the icon's width; a copy of its bounds would not.
        XCTAssertTrue(file.contains("popover.show(relativeTo: .zero, of: anchor"))
        XCTAssertFalse(file.contains("anchor.bounds"))
    }

    // MARK: The icon

    func testTheBadgeCountsToNine() {
        XCTAssertNil(QuickComposeMenuBarGlyph.label(for: 0))
        XCTAssertNil(QuickComposeMenuBarGlyph.label(for: -1))
        for count in 1...9 { XCTAssertEqual(QuickComposeMenuBarGlyph.label(for: count), String(count)) }
        for count in [10, 11, 99, 1_000] { XCTAssertEqual(QuickComposeMenuBarGlyph.label(for: count), "9+") }
    }

    func testWithNothingUnreadTheIconIsTheCalmTemplate() {
        let glyph = QuickComposeMenuBarGlyph(unread: 0)
        XCTAssertTrue(glyph.isTemplate)
        XCTAssertEqual(glyph.expression, .calm)
        XCTAssertNil(glyph.badge)
        XCTAssertEqual([glyph.width, QuickComposeMenuBarGlyph.height], [18, 18])
        XCTAssertEqual(glyph.tilt, 0)
        XCTAssertEqual(glyph.accessibilityLabel, "Threebot")
    }

    func testUnreadTheIconSmilesUnderItsBadge() {
        for (count, width, label) in [(1, 25.0, "Threebot, 1 unread"), (3, 25, "Threebot, 3 unread"), (9, 25, "Threebot, 9 unread"), (10, 30, "Threebot, 9+ unread")] {
            let glyph = QuickComposeMenuBarGlyph(unread: count)
            XCTAssertFalse(glyph.isTemplate, "a template would lose the blue")
            XCTAssertEqual(glyph.expression, .alert)
            XCTAssertNotEqual(glyph.tilt, 0)
            XCTAssertLessThanOrEqual(abs(glyph.tilt), 10, "a small tilt")
            XCTAssertEqual(glyph.width, width)
            XCTAssertEqual(glyph.accessibilityLabel, label)
        }
        XCTAssertGreaterThanOrEqual(QuickComposeMenuBarGlyph.badgeColor.color.contrast(with: QuickComposeColor(hex: 0xFFFFFF)), 4.5)
        XCTAssertEqual(QuickComposeMenuBarGlyph.badgeColor.alpha, 1)
    }

    /// How far a point is outside a capsule or rounded rectangle; negative inside.
    private func outside(_ point: QuickComposePoint, _ part: QuickComposeMenuBarIcon.Capsule) -> Double {
        let x = abs(point.x - part.x - part.width / 2) - (part.width / 2 - part.radius)
        let y = abs(point.y - part.y - part.height / 2) - (part.height / 2 - part.radius)
        return hypot(max(x, 0), max(y, 0)) + min(max(x, y), 0) - part.radius
    }

    func testNothingOfTheIconIsCutOffOrRunsIntoTheBadge() throws {
        let head = QuickComposeMenuBarIcon.head, center = QuickComposeMenuBarGlyph.center
        for count in [1, 9, 10] {
            let glyph = QuickComposeMenuBarGlyph(unread: count), badge = try XCTUnwrap(glyph.badge)
            XCTAssertEqual(badge.radius, badge.height / 2)
            XCTAssertGreaterThanOrEqual(badge.y, 0)
            XCTAssertLessThanOrEqual(badge.y + badge.height, QuickComposeMenuBarGlyph.height)
            XCTAssertLessThanOrEqual(badge.x + badge.width, glyph.width)
            for side in [badge.x, badge.y, badge.width, badge.height, glyph.width] { XCTAssertEqual(side, side.rounded(), "sharp on a plain display") }
            let angle = glyph.tilt * .pi / 180
            func turned(_ point: QuickComposePoint) -> QuickComposePoint {
                let x = point.x - center.x, y = point.y - center.y
                return QuickComposePoint(x: center.x + x * cos(angle) - y * sin(angle), y: center.y + x * sin(angle) + y * cos(angle))
            }
            for corner in [(head.x + head.radius, head.y + head.radius), (head.x + head.width - head.radius, head.y + head.radius),
                           (head.x + head.radius, head.y + head.height - head.radius), (head.x + head.width - head.radius, head.y + head.height - head.radius)] {
                let point = turned(QuickComposePoint(x: corner.0, y: corner.1))
                for room in [point.x, point.y, QuickComposeMenuBarGlyph.height - point.y, glyph.width - point.x] { XCTAssertGreaterThanOrEqual(room, head.radius) }
            }
            for smile in QuickComposeMenuBarGlyph.smiles {
                XCTAssertGreaterThan(smile.top.y, smile.left.y)
                for step in stride(from: 0.0, through: 1, by: 0.05) {
                    // The curve through the top, as it is drawn.
                    let bend = QuickComposePoint(x: 2 * smile.top.x - (smile.left.x + smile.right.x) / 2, y: 2 * smile.top.y - (smile.left.y + smile.right.y) / 2)
                    func along(_ a: Double, _ b: Double, _ c: Double) -> Double { (1 - step) * (1 - step) * a + 2 * step * (1 - step) * b + step * step * c }
                    let point = QuickComposePoint(x: along(smile.left.x, bend.x, smile.right.x), y: along(smile.left.y, bend.y, smile.right.y))
                    let pen = QuickComposeMenuBarGlyph.Smile.pen / 2
                    XCTAssertLessThan(outside(point, head) + pen, -1, "inside the head")
                    XCTAssertGreaterThan(outside(turned(point), badge) - pen, QuickComposeMenuBarGlyph.gap, "clear of the badge and its gap")
                }
            }
            XCTAssertGreaterThan(QuickComposeMenuBarGlyph.smiles[1].left.x - QuickComposeMenuBarGlyph.smiles[0].right.x - QuickComposeMenuBarGlyph.Smile.pen, 1.25, "two eyes, not one line, on a plain display")
        }
    }
}
