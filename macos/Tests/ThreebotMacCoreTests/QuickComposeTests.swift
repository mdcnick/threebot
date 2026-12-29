import Foundation
import XCTest
@testable import ThreebotMacCore

final class QuickComposeTests: XCTestCase {
    private let control = QuickComposeHotKey.control
    private let option = QuickComposeHotKey.option
    private let shift = QuickComposeHotKey.shift
    private let command = QuickComposeHotKey.command

    // MARK: Shortcut

    func testStandardShortcutIsControlShiftSpace() {
        let standard = QuickComposeHotKey.standard
        XCTAssertEqual(standard.keyCode, 49)
        XCTAssertEqual(standard.modifiers, control | shift)
        XCTAssertEqual(standard.storageValue, "control+shift+space")
        XCTAssertEqual(standard.displayName, "\u{2303}\u{21E7}Space")
        XCTAssertTrue(standard.isAllowedGlobally)
    }

    func testEveryPresetRoundTripsAndIsAllowed() {
        XCTAssertEqual(Set(QuickComposeHotKey.presets).count, QuickComposeHotKey.presets.count)
        for preset in QuickComposeHotKey.presets {
            XCTAssertEqual(QuickComposeHotKey.parse(preset.storageValue), preset, preset.storageValue)
            XCTAssertTrue(preset.isAllowedGlobally, preset.storageValue)
            // macOS's next input source, and VoiceOver's key pair.
            XCTAssertNotEqual(preset.modifiers & (control | option), control | option, preset.storageValue)
        }
    }

    func testDisplayUsesAppleModifierOrder() {
        let all = QuickComposeHotKey(keyCode: 17, modifiers: command | shift | option | control)
        XCTAssertEqual(all?.displayName, "\u{2303}\u{2325}\u{21E7}\u{2318}T")
        XCTAssertEqual(all?.storageValue, "control+option+shift+command+t")
    }

    func testParseIgnoresCaseSpacesAndModifierOrder() {
        XCTAssertEqual(QuickComposeHotKey.parse(" Shift + CONTROL + Space "), .standard)
        XCTAssertEqual(QuickComposeHotKey.parse("command+period")?.keyCode, 47)
    }

    func testParseRefusesMalformedValues() {
        for value in ["", "space", "control+", "+space", "control+control+space", "hyper+space",
                      "control+option+f13", "control+option+space+shift", "control++space"] {
            XCTAssertNil(QuickComposeHotKey.parse(value), value)
        }
    }

    func testInitRefusesUnknownKeysAndBits() {
        XCTAssertNil(QuickComposeHotKey(keyCode: 999, modifiers: control))
        XCTAssertNil(QuickComposeHotKey(keyCode: 49, modifiers: 0))
        XCTAssertNil(QuickComposeHotKey(keyCode: 49, modifiers: control | 0x0001))
    }

    func testOptionOnlyShortcutsAreNotGlobal() {
        XCTAssertFalse(QuickComposeHotKey(keyCode: 49, modifiers: option)!.isAllowedGlobally)
        XCTAssertFalse(QuickComposeHotKey(keyCode: 49, modifiers: option | shift)!.isAllowedGlobally)
        XCTAssertTrue(QuickComposeHotKey(keyCode: 49, modifiers: option | command)!.isAllowedGlobally)
    }

    // MARK: Shortcut setting

    func testNothingStoredMeansStandard() {
        XCTAssertEqual(QuickComposeShortcutSetting.resolve(stored: nil), .standard)
    }

    func testOffIsRemembered() {
        XCTAssertNil(QuickComposeShortcutSetting.resolve(stored: "off"))
        XCTAssertEqual(QuickComposeShortcutSetting.storedValue(for: nil), "off")
    }

    func testUnreadableOrDisallowedValueFallsBackToStandard() {
        XCTAssertEqual(QuickComposeShortcutSetting.resolve(stored: "garbage"), .standard)
        XCTAssertEqual(QuickComposeShortcutSetting.resolve(stored: "option+space"), .standard)
    }

    func testStoredPresetComesBack() {
        let preset = QuickComposeHotKey.presets[2]
        let stored = QuickComposeShortcutSetting.storedValue(for: preset)
        XCTAssertEqual(QuickComposeShortcutSetting.resolve(stored: stored), preset)
    }

    func testHintNamesTheShortcut() {
        XCTAssertEqual(QuickComposeShortcutSetting.hintText(displayName: QuickComposeHotKey.standard.displayName), "\u{2303}\u{21E7}Space opens this from anywhere")
    }

    // MARK: Draft

    func testDraftIsTrimmedAndLineEndingsNormalized() {
        XCTAssertEqual(QuickComposeMessage.check("  hi there \r\n\r\nsecond\rthird \n"), .ready("hi there \n\nsecond\nthird"))
    }

    func testBlankDraftIsEmpty() {
        XCTAssertEqual(QuickComposeMessage.check(""), .empty)
        XCTAssertEqual(QuickComposeMessage.check(" \n\t\r\n "), .empty)
    }

    func testOverlongDraftIsRefusedNotClipped() {
        let limit = QuickComposeMessage.maxCharacters
        XCTAssertEqual(QuickComposeMessage.check(String(repeating: "a", count: limit)), .ready(String(repeating: "a", count: limit)))
        XCTAssertEqual(QuickComposeMessage.check(String(repeating: "a", count: limit + 1)), .tooLong(limit + 1))
    }

    func testLengthCountsUTF16LikeThePage() {
        // One emoji is two UTF-16 units, as JavaScript's text.length counts it.
        let limit = QuickComposeMessage.maxCharacters
        let half = String(repeating: "\u{1F600}", count: limit / 2)
        XCTAssertEqual(QuickComposeMessage.check(half), .ready(half))
        XCTAssertEqual(QuickComposeMessage.check(half + "\u{1F600}"), .tooLong(limit + 2))
        XCTAssertEqual(QuickComposeMessage.check(half + "a"), .tooLong(limit + 1))
    }

    // MARK: Bots and selection

    func testBotNameFallsBackToSlug() {
        XCTAssertEqual(QuickComposeBot(slug: "oss", name: "  ").name, "oss")
        XCTAssertEqual(QuickComposeBot(slug: "oss", name: " OSS ").name, "OSS")
    }

    func testMenuTitlesTellApartBotsWithTheSameName() {
        let bots = [
            QuickComposeBot(slug: "oss", name: "Helper"),
            QuickComposeBot(slug: "threebot", name: "Threebot"),
            QuickComposeBot(slug: "helper-2", name: "helper"),
            QuickComposeBot(slug: "career", name: "Career"),
        ]
        let titles = QuickComposeBot.menuTitles(bots)
        XCTAssertEqual(titles, ["Helper (oss)", "Threebot", "helper (helper-2)", "Career"])
        XCTAssertEqual(Set(titles).count, titles.count, "every title distinct, so no item is dropped")
        XCTAssertEqual(QuickComposeBot.menuTitles([]), [])
    }

    func testStripPutsMainThenPinnedThenTheRest() {
        let bots = [
            QuickComposeBot(slug: "career", name: "Career"),
            QuickComposeBot(slug: "threebot", name: "Threebot", primary: true),
            QuickComposeBot(slug: "oss", name: "OSS", pinned: true),
            QuickComposeBot(slug: "school", name: "School"),
            QuickComposeBot(slug: "bench", name: "Bench", pinned: true),
            QuickComposeBot(slug: "oss", name: "OSS again"),
        ]
        let ordered = QuickComposeBot.ordered(bots)
        XCTAssertEqual(ordered.map(\.slug), ["threebot", "oss", "bench", "career", "school"])
        XCTAssertEqual(ordered[1].name, "OSS", "a repeated slug keeps its first entry")
        XCTAssertEqual(ordered.map(\.pinned), [false, true, true, false, false], "the main Bot leads whether it is pinned or not, as in the sidebar")
        let pinnedMain = QuickComposeBot.ordered([QuickComposeBot(slug: "a", name: "A", pinned: true), QuickComposeBot(slug: "m", name: "M", pinned: true, primary: true)])
        XCTAssertEqual(pinnedMain.map(\.slug), ["m", "a"])
        XCTAssertEqual(QuickComposeBot.ordered([]), [])
    }

    func testPopoverOpensOnPinnedThenMainThenFirst() {
        let plain = [QuickComposeBot(slug: "career", name: "Career"), QuickComposeBot(slug: "school", name: "School")]
        XCTAssertEqual(QuickComposeSelection.preferred(plain), "career")
        let withMain = plain + [QuickComposeBot(slug: "threebot", name: "Threebot", primary: true)]
        XCTAssertEqual(QuickComposeSelection.preferred(withMain), "threebot")
        let withPinned = withMain + [QuickComposeBot(slug: "oss", name: "OSS", pinned: true)]
        XCTAssertEqual(QuickComposeSelection.preferred(withPinned), "oss")
        XCTAssertNil(QuickComposeSelection.preferred([]))
    }

    func testOnlyAnExplicitPickOutlivesTheDefault() {
        let bots = [QuickComposeBot(slug: "oss", name: "OSS", pinned: true), QuickComposeBot(slug: "career", name: "Career")]
        XCTAssertEqual(QuickComposeSelection.resolve(current: "career", explicit: true, bots: bots), "career")
        XCTAssertEqual(QuickComposeSelection.resolve(current: "career", explicit: false, bots: bots), "oss",
                       "a selection nobody chose follows the pinned Bot")
        XCTAssertEqual(QuickComposeSelection.resolve(current: "gone", explicit: true, bots: bots), "oss")
        XCTAssertNil(QuickComposeSelection.resolve(current: "oss", explicit: true, bots: []))
    }

    // MARK: Page answer

    func testStatusTextAndOpenButton() {
        XCTAssertEqual(QuickComposeOutcome.done.sendStatus(botName: "OSS"), "Sent to OSS")
        XCTAssertFalse(QuickComposeOutcome.done.needsApp)
        XCTAssertEqual(QuickComposeOutcome.signedOut.sendStatus(botName: "OSS"), "Sign in to send")
        XCTAssertTrue(QuickComposeOutcome.signedOut.needsApp)
        XCTAssertTrue(QuickComposeOutcome.unsupported.needsApp)
        XCTAssertFalse(QuickComposeOutcome.failed("Offline").needsApp)
        XCTAssertEqual(QuickComposeOutcome.refused(" Thread is busy "), .failed("Thread is busy"))
        XCTAssertEqual(QuickComposeOutcome.refused(" "), .failed("Could not send."))
        XCTAssertEqual(QuickComposeOutcome.refused(String(repeating: "x", count: 1_000)), .failed(String(repeating: "x", count: QuickComposeOutcome.maxReasonLength)))
    }

    func testNoStatusTextUsesADash() {
        let outcomes: [QuickComposeOutcome] = [.done, .signedOut, .unknownBot, .unsupported, .notReady, .failed("x")]
        for outcome in outcomes {
            let text = outcome.sendStatus(botName: "OSS")
            XCTAssertFalse(text.contains("\u{2014}") || text.contains("\u{2013}"), text)
        }
    }

    // MARK: State

    private let bots = [QuickComposeBot(slug: "threebot", name: "Threebot", primary: true), QuickComposeBot(slug: "oss", name: "OSS", pinned: true)]

    private func loaded(origin: String = "aaaaaaaaaaaaaaaa", key: Data? = nil) -> QuickComposeState {
        var state = QuickComposeState()
        state.bind(origin: origin)
        let ticket = state.beginLoad()
        XCTAssertTrue(state.apply(bots: bots, ticket: ticket, sessionKey: key))
        state.draft = "half written"
        return state
    }

    func testLoadOrdersTheStripAndOpensOnThePinnedBot() {
        let state = loaded()
        XCTAssertEqual(state.bots.map(\.slug), ["threebot", "oss"])
        XCTAssertEqual(state.selectedBot?.slug, "oss")
        XCTAssertFalse(state.explicitSelection)
    }

    // MARK: More Bots than fit

    private static let crowdList = ["quiet1", "new1", "main", "pin1", "quiet2", "asks", "new2", "pin2", "quiet3"].map {
        QuickComposeBot(slug: $0, name: $0, pinned: $0.hasPrefix("pin"), primary: $0 == "main")
    }
    private static let plainRow = ["main", "pin1", "pin2", "quiet1", "new1", "quiet2", "asks", "new2", "quiet3"]
    private static let frontRow = ["main", "pin1", "pin2", "new1", "asks", "new2", "quiet1", "quiet2", "quiet3"]
    private let waiting = ["new1": QuickComposeActivity.unread, "asks": .waiting, "new2": .unread, "quiet1": .idle, "quiet2": .working, "quiet3": .failed,
                           "main": .idle, "pin1": .idle, "pin2": .unread]

    /// The popover just opened on a list that just came.
    private func crowd(at now: ContinuousClock.Instant) -> QuickComposeState {
        var state = QuickComposeState()
        state.bind(origin: "aaaaaaaaaaaaaaaa")
        state.opened(now: now)
        XCTAssertTrue(state.apply(bots: Self.crowdList, ticket: state.beginLoad(), now: now))
        state.arrange(crowded: true, now: now)
        return state
    }

    private func answer(_ state: inout QuickComposeState, _ activities: [String: QuickComposeActivity], at now: ContinuousClock.Instant) {
        state.apply(history: history("pin1", [message("p1", .bot)]), presence: activities, epoch: state.epoch, now: now)
    }

    private func row(_ state: QuickComposeState) -> [String] { state.bots.map(\.slug) }

    func testTheFirstAnswerPutsWhoWaitsBeforeTheQuietOnes() {
        let now = ContinuousClock.now
        var state = crowd(at: now)
        XCTAssertEqual(row(state), Self.plainRow, "nobody has said yet who waits")
        XCTAssertEqual(state.selected, "pin1")
        answer(&state, waiting, at: now + .milliseconds(300))
        XCTAssertEqual(row(state), Self.frontRow, "pinned Bots keep their order, unread or not")
        XCTAssertEqual(state.selected, "pin1")
        // A row that fits is in the sidebar's order, whoever waits.
        var roomy = state
        roomy.arrange(crowded: false, now: now + .milliseconds(300))
        XCTAssertEqual(row(roomy), Self.plainRow)
        roomy.arrange(crowded: true, now: now + .milliseconds(300))
        XCTAssertEqual(row(roomy), Self.frontRow)
    }

    func testTheRowKeepsItsOrderWhileThePopoverIsOpen() {
        let now = ContinuousClock.now
        var state = crowd(at: now)
        answer(&state, waiting, at: now + .milliseconds(300))
        // Through the whole row with Tab, reading as it goes; others get news; the list is read again, with one Bot gone and one new.
        for step in 0..<9 {
            let next = QuickComposeCycle.next(.forward, from: state.selected, in: row(state))!
            XCTAssertEqual(next, Self.frontRow[(step + 2) % 9])
            XCTAssertTrue(state.select(next))
            answer(&state, waiting.merging(["quiet3": .unread, "new1": .idle]) { $1 }.merging([next: .idle]) { $1 }, at: now + .seconds(1))
            state.arrange(crowded: true, now: now + .seconds(1))
            XCTAssertEqual(row(state), Self.frontRow, next)
        }
        let list = Self.crowdList.filter { $0.slug != "asks" } + [QuickComposeBot(slug: "late", name: "late")]
        XCTAssertTrue(state.apply(bots: list, ticket: state.beginLoad(), now: now + .seconds(1)))
        XCTAssertEqual(row(state), Self.frontRow.filter { $0 != "asks" } + ["late"])
        // Closing changes nothing; the next opening does.
        state.close()
        answer(&state, ["quiet3": .unread, "new2": .idle, "new1": .idle], at: now + .seconds(2))
        XCTAssertEqual(row(state).firstIndex(of: "quiet3"), 7)
        state.opened(now: now + .seconds(9))
        XCTAssertEqual(row(state), ["main", "pin1", "pin2", "quiet3", "quiet1", "new1", "quiet2", "new2", "late"])
    }

    func testALateAnswerOrAPickLeavesTheRowAlone() {
        let now = ContinuousClock.now
        var late = crowd(at: now), picked = late, second = late
        answer(&late, waiting, at: now + QuickComposeState.arrangeGrace)
        XCTAssertEqual(row(late), Self.plainRow, "somebody may be reaching for a Bot by now")
        late.arrange(crowded: true, now: now + .seconds(3))
        XCTAssertEqual(row(late), Self.plainRow)
        XCTAssertTrue(picked.select("quiet2"))
        answer(&picked, waiting, at: now + .milliseconds(100))
        picked.arrange(crowded: true, now: now + .milliseconds(100))
        XCTAssertEqual(row(picked), Self.plainRow, "the person is on their way through it")
        // Only the first answer, and one that says nothing of any Bot is none.
        answer(&second, [:], at: now + .milliseconds(50))
        answer(&second, ["new2": .unread], at: now + .milliseconds(100))
        let once = row(second)
        XCTAssertEqual(once[3], "new2")
        answer(&second, waiting, at: now + .milliseconds(200))
        second.arrange(crowded: true, now: now + .milliseconds(200))
        XCTAssertEqual(row(second), once)
        // One that comes after a close waits for the next opening as well.
        var shut = crowd(at: now)
        shut.close()
        answer(&shut, waiting, at: now + .milliseconds(100))
        XCTAssertEqual(row(shut), Self.plainRow)
        shut.opened(now: now + .seconds(5))
        XCTAssertEqual(row(shut), Self.frontRow)
    }

    func testTheOpeningBotDoesNotDependOnWhoWaits() {
        let now = ContinuousClock.now, list = (0..<9).map { QuickComposeBot(slug: "b\($0)", name: "b\($0)") }
        var state = QuickComposeState()
        state.bind(origin: "aaaaaaaaaaaaaaaa")
        XCTAssertTrue(state.apply(bots: list, ticket: state.beginLoad(), now: now))
        state.arrange(crowded: true, now: now)
        state.apply(history: history("b0", [message("p1", .bot)]), presence: ["b5": .unread], epoch: state.epoch, now: now)
        XCTAssertEqual(row(state).first, "b5")
        XCTAssertEqual(state.selected, "b0")
        XCTAssertTrue(state.apply(bots: list, ticket: state.beginLoad(), now: now))
        XCTAssertEqual(state.selected, "b0")
        XCTAssertEqual(row(state).first, "b5")
        // Nothing of it outlives the account.
        state.signOut()
        XCTAssertTrue(state.apply(bots: list, ticket: state.beginLoad(), now: now))
        state.arrange(crowded: true, now: now)
        XCTAssertEqual(row(state), list.map(\.slug))
    }

    func testSameGatewayKeepsEverything() {
        var state = loaded()
        let before = state
        XCTAssertFalse(state.bind(origin: "aaaaaaaaaaaaaaaa"))
        XCTAssertEqual(state, before)
    }

    func testServerSwitchClearsListSelectionDraftsAndChats() {
        var state = loaded()
        state.apply(history: history("oss", [message("u1", .user)]), presence: ["oss": .working], epoch: state.epoch)
        let epoch = state.epoch
        XCTAssertTrue(state.bind(origin: "bbbbbbbbbbbbbbbb"))
        XCTAssertEqual(state.origin, "bbbbbbbbbbbbbbbb")
        XCTAssertTrue(state.bots.isEmpty)
        XCTAssertNil(state.selected)
        XCTAssertFalse(state.explicitSelection)
        XCTAssertEqual(state.draft, "")
        XCTAssertTrue(state.drafts.isEmpty)
        XCTAssertTrue(state.histories.isEmpty)
        XCTAssertTrue(state.presence.isEmpty)
        XCTAssertGreaterThan(state.epoch, epoch)
        XCTAssertFalse(state.isCurrent(epoch: epoch))
    }

    func testStopHostingClearsEvenWithoutAGateway() {
        var state = QuickComposeState()
        state.draft = "note"
        let epoch = state.epoch
        state.reset()
        XCTAssertEqual(state.draft, "")
        XCTAssertNil(state.origin)
        XCTAssertNotEqual(state.epoch, epoch)

        var hosted = loaded()
        hosted.apply(history: history("oss", [message("u1", .user)]), presence: [:], epoch: hosted.epoch)
        hosted.reset()
        XCTAssertTrue(hosted.bots.isEmpty)
        XCTAssertTrue(hosted.drafts.isEmpty)
        XCTAssertTrue(hosted.histories.isEmpty)
        XCTAssertNil(hosted.origin)
    }

    func testALateAvatarNeverComesBackForABotTheListDropped() {
        var state = loaded()
        let epoch = state.epoch
        XCTAssertTrue(state.acceptsAvatar(slug: "oss", version: nil, epoch: epoch))
        // The fetch for OSS is still out when a refresh drops OSS.
        XCTAssertTrue(state.apply(bots: [bots[0]], ticket: state.beginLoad()))
        XCTAssertFalse(state.acceptsAvatar(slug: "oss", version: nil, epoch: epoch), "the dropped Bot's avatar is refused")
        XCTAssertTrue(state.acceptsAvatar(slug: "threebot", version: nil, epoch: epoch))
        XCTAssertFalse(state.acceptsAvatar(slug: "unknown", version: nil, epoch: epoch))
        state.signOut()
        XCTAssertFalse(state.acceptsAvatar(slug: "threebot", version: nil, epoch: epoch), "another account's fetch is refused")
        var other = loaded()
        let before = other.epoch
        other.bind(origin: "bbbbbbbbbbbbbbbb")
        XCTAssertTrue(other.apply(bots: bots, ticket: other.beginLoad()))
        XCTAssertFalse(other.acceptsAvatar(slug: "oss", version: nil, epoch: before), "another gateway's fetch is refused")
    }

    func testListFromOldGatewayIsRefused() {
        var state = QuickComposeState()
        state.bind(origin: "aaaaaaaaaaaaaaaa")
        let ticket = state.beginLoad()
        state.bind(origin: "bbbbbbbbbbbbbbbb")
        XCTAssertFalse(state.apply(bots: bots, ticket: ticket))
        XCTAssertTrue(state.bots.isEmpty)
    }

    func testOlderLoadOnSameGatewayIsRefused() {
        var state = QuickComposeState()
        state.bind(origin: "aaaaaaaaaaaaaaaa")
        let older = state.beginLoad()
        let newer = state.beginLoad()
        XCTAssertTrue(state.apply(bots: [bots[1]], ticket: newer))
        XCTAssertFalse(state.apply(bots: bots, ticket: older))
        XCTAssertEqual(state.bots, [bots[1]])
    }

    func testRefreshKeepsAnExplicitPickAndDropsDuplicates() {
        var state = loaded()
        XCTAssertTrue(state.select("threebot"))
        XCTAssertTrue(state.explicitSelection)
        let ticket = state.beginLoad()
        XCTAssertTrue(state.apply(bots: bots + [bots[0]], ticket: ticket))
        XCTAssertEqual(state.selected, "threebot")
        XCTAssertEqual(state.bots.count, 2)
        XCTAssertEqual(state.draft, "", "Threebot has no draft of its own")
        XCTAssertEqual(state.drafts["oss"], "half written", "OSS keeps its draft while another Bot is picked")
    }

    func testRefreshFollowsANewlyPinnedBotUntilThePersonPicks() {
        var state = loaded()
        let pinnedNow = [QuickComposeBot(slug: "threebot", name: "Threebot", pinned: true, primary: true), QuickComposeBot(slug: "oss", name: "OSS")]
        XCTAssertTrue(state.apply(bots: pinnedNow, ticket: state.beginLoad()))
        XCTAssertEqual(state.selected, "threebot", "nobody chose OSS, so the default moves")
        XCTAssertTrue(state.select("oss"))
        XCTAssertTrue(state.apply(bots: pinnedNow, ticket: state.beginLoad()))
        XCTAssertEqual(state.selected, "oss", "a pick this session stays")
    }

    func testRefreshMovesOffADeletedBotAndDropsItsDraft() {
        var state = loaded()
        XCTAssertTrue(state.select("oss"))
        let ticket = state.beginLoad()
        XCTAssertTrue(state.apply(bots: [bots[0]], ticket: ticket))
        XCTAssertEqual(state.selected, "threebot")
        XCTAssertFalse(state.explicitSelection, "the pick went with the Bot")
        XCTAssertNil(state.drafts["oss"])
    }

    func testDraftsArePerBot() {
        var state = loaded()
        XCTAssertTrue(state.select("threebot"))
        state.draft = "for threebot"
        XCTAssertTrue(state.select("oss"))
        XCTAssertEqual(state.draft, "half written")
        state.draft = ""
        XCTAssertNil(state.drafts["oss"], "an emptied draft is forgotten")
        XCTAssertEqual(state.drafts["threebot"], "for threebot")
    }

    func testWatchAnswersAreKeptPerBotAndOnlyForThisGateway() {
        var state = loaded()
        let epoch = state.epoch
        XCTAssertEqual(state.apply(history: history("oss", [message("u1", .user)]), presence: [:], epoch: epoch), .reset)
        XCTAssertEqual(state.selectedHistory?.messages.map(\.id), ["u1"])
        XCTAssertNil(state.apply(history: history("stranger", []), presence: [:], epoch: epoch), "an unlisted Bot is refused")
        XCTAssertNil(state.apply(history: history("oss", []), presence: [:], epoch: epoch &+ 1), "another gateway's answer is refused")
        let change = state.apply(history: history("oss", [message("u1", .user), message("b1", .bot)], version: "v2"),
                                 presence: ["threebot": .unread], epoch: epoch)
        XCTAssertEqual(change, .appended(count: 1))
        XCTAssertEqual(state.presence["threebot"], .unread)
        XCTAssertTrue(state.select("threebot"))
        XCTAssertNil(state.selectedHistory, "Threebot's chat has not been asked for yet")
        XCTAssertEqual(state.histories["oss"]?.version, "v2", "OSS's chat stays for a quick switch back")
    }

    func testRetryOfTheSameDraftKeepsItsMessageId() {
        var state = loaded()
        var made = 0
        let next = { () -> String in made += 1; return "id-\(made)" }
        let first = state.messageId(slug: "oss", text: "hello", makeID: next)
        // No answer came (the send timed out): the retry is the same message.
        XCTAssertEqual(state.messageId(slug: "oss", text: "hello", makeID: next), first)
        XCTAssertEqual(made, 1, "an ambiguous retry never mints a second id")
    }

    func testChangedDraftOrBotGetsANewMessageId() {
        var state = loaded()
        var made = 0
        let next = { () -> String in made += 1; return "id-\(made)" }
        let first = state.messageId(slug: "oss", text: "hello", makeID: next)
        let edited = state.messageId(slug: "oss", text: "hello there", makeID: next)
        XCTAssertNotEqual(edited, first)
        let otherBot = state.messageId(slug: "threebot", text: "hello there", makeID: next)
        XCTAssertNotEqual(otherBot, edited)
    }

    func testConfirmedSendRetiresTheMessageId() {
        var state = loaded()
        var made = 0
        let next = { () -> String in made += 1; return "id-\(made)" }
        let first = state.messageId(slug: "oss", text: "hello", makeID: next)
        state.confirmSend(messageId: "someone-else")
        XCTAssertEqual(state.pendingSends.last { $0.slug == "oss" }?.messageId, first, "a late answer for another id changes nothing")
        state.confirmSend(messageId: first)
        XCTAssertTrue(state.pendingSends.isEmpty)
        // Sending the same words again on purpose is a new message.
        XCTAssertNotEqual(state.messageId(slug: "oss", text: "hello", makeID: next), first)
    }

    func testGatewayChangeDropsThePendingMessageId() {
        var state = loaded()
        _ = state.messageId(slug: "oss", text: "hello", makeID: { "id-1" })
        state.bind(origin: "bbbbbbbbbbbbbbbb")
        XCTAssertTrue(state.pendingSends.isEmpty)
        var stopped = loaded()
        _ = stopped.messageId(slug: "oss", text: "hello", makeID: { "id-1" })
        stopped.reset()
        XCTAssertTrue(stopped.pendingSends.isEmpty)
    }

    func testASendToAnotherBotInBetweenKeepsTheRetryIdempotent() {
        var state = loaded()
        var made = 0
        let next = { () -> String in made += 1; return "id-\(made)" }
        let toOSS = state.messageId(slug: "oss", text: "hello", makeID: next)
        // No answer for OSS (ambiguous), then a confirmed send to Threebot.
        let toThreebot = state.messageId(slug: "threebot", text: "other", makeID: next)
        state.confirmSend(messageId: toThreebot)
        XCTAssertEqual(state.messageId(slug: "oss", text: "hello", makeID: next), toOSS, "the retry to OSS is still the same message")
        XCTAssertEqual(made, 2)
        XCTAssertNil(state.pendingSends.last { $0.slug == "threebot" })
    }

    func testDefaultMessageIdIsALowercaseUUID() {
        var state = loaded()
        let id = state.messageId(slug: "oss", text: "hello")
        XCTAssertNotNil(UUID(uuidString: id))
        XCTAssertEqual(id, id.lowercased())
    }

    func testSigningOutWipesEverythingOfTheAccountAndRefusesWhatIsInFlight() {
        var state = loaded()
        XCTAssertTrue(state.select("threebot"))
        state.draft = "for threebot"
        state.apply(history: history("oss", [message("u1", .user)]), presence: ["oss": .working], epoch: state.epoch)
        _ = state.messageId(slug: "oss", text: "hello", makeID: { "id-1" })
        let inFlight = state.beginLoad()
        let epoch = state.epoch
        state.signOut()
        XCTAssertEqual(state.origin, "aaaaaaaaaaaaaaaa", "the gateway stays bound")
        XCTAssertTrue(state.bots.isEmpty)
        XCTAssertNil(state.selected)
        XCTAssertFalse(state.explicitSelection)
        XCTAssertTrue(state.drafts.isEmpty)
        XCTAssertTrue(state.histories.isEmpty)
        XCTAssertTrue(state.presence.isEmpty)
        XCTAssertTrue(state.pendingSends.isEmpty)
        XCTAssertFalse(state.isCurrent(epoch: epoch), "answers still on their way are refused")
        XCTAssertFalse(state.apply(bots: bots, ticket: inFlight), "a list fetched before the sign-out is refused")
        XCTAssertNil(state.apply(history: history("oss", []), presence: [:], epoch: epoch))
    }

    // MARK: Page loads

    private func load(_ address: String, sameOrigin: Bool = true, again: Bool = false) -> QuickComposePageLoad {
        QuickComposePageLoad(url: URL(string: address), sameOrigin: sameOrigin, again: again)
    }

    func testTheWaysThePageSignsOutLeaveTheAccount() {
        // web/src/lib/api.ts signOutTarget: `/`, or Access's own page, loaded afresh.
        XCTAssertEqual(load("http://127.0.0.1:3780/"), .leftAccount)
        XCTAssertEqual(load("https://bot.example.com"), .leftAccount)
        XCTAssertEqual(load("https://bot.example.com/cdn-cgi/access/logout"), .leftAccount)
        XCTAssertEqual(load("https://bot.example.com/cdn-cgi/access/logout", again: true), .leftAccount)
        // An ended Access session goes through /login, then to the team's sign-in and the identity provider.
        XCTAssertEqual(load("https://bot.example.com/login?next=%2F"), .leftAccount)
        XCTAssertEqual(load("https://team.cloudflareaccess.com/cdn-cgi/access/login/bot", sameOrigin: false), .leftAccount)
        XCTAssertEqual(load("https://github.com/login", sameOrigin: false), .leftAccount)
        XCTAssertEqual(QuickComposePageLoad(url: nil, sameOrigin: false, again: false), .leftAccount)
    }

    func testAReloadOrALinkIntoTheAppIsTheSamePage() {
        XCTAssertEqual(load("http://127.0.0.1:3780/", again: true), .reloaded)
        XCTAssertEqual(load("http://127.0.0.1:3780/?bot=oss", again: true), .reloaded)
        XCTAssertEqual(load("http://127.0.0.1:3780/?bot=oss"), .reloaded)
        XCTAssertEqual(load("http://127.0.0.1:3780/#notes"), .reloaded, "a move within the page")
    }

    private let home = URL(string: "http://127.0.0.1:3780")!
    /// As WebKit names it when asked.
    private let homeAsked = URL(string: "http://127.0.0.1:3780/")!

    /// What the app does with each page load of its own server.
    private func take(_ load: QuickComposePageLoad, _ state: inout QuickComposeState) {
        switch load {
        case .leftAccount: state.signOut()
        case .reloaded: state.pageReloaded()
        }
    }

    func testLaunchingTheSameServerAgainKeepsDrafts() {
        var state = loaded(key: Data([1])), page = QuickComposeMainLoad()
        state.select("threebot")
        state.draft = "unsent"
        XCTAssertFalse(state.leaves(for: state.origin))
        page.launching(home, sameServer: true)
        page.asked(for: homeAsked, again: false, unprompted: true)
        XCTAssertEqual(page.load(of: homeAsked, sameOrigin: true), .reloaded, "asked, so nothing is wiped")
        page.arrived()
        XCTAssertEqual(page.load(of: homeAsked, sameOrigin: true), .reloaded, "and there")
        take(page.load(of: homeAsked, sameOrigin: true), &state)
        XCTAssertTrue(state.bots.isEmpty, "out of sight until the gateway answers for this sign-in")
        XCTAssertEqual(state.draft, "")
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: Data([1])))
        XCTAssertEqual(state.selected, "threebot")
        XCTAssertEqual(state.draft, "unsent")
        // The next bare load is a sign-out again.
        page.asked(for: homeAsked, again: false, unprompted: true)
        take(page.load(of: homeAsked, sameOrigin: true), &state)
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: Data([1])))
        XCTAssertEqual(state.drafts, [:])
    }

    func testARelaunchNeverHidesASignOut() {
        func asked(_ page: QuickComposeMainLoad, _ address: URL, unprompted: Bool = true, sameOrigin: Bool = true) -> (QuickComposePageLoad, QuickComposeMainLoad) {
            var page = page
            page.asked(for: address, again: false, unprompted: unprompted)
            return (page.load(of: address, sameOrigin: sameOrigin), page)
        }
        // Signing out, with no relaunch.
        XCTAssertEqual(asked(QuickComposeMainLoad(), homeAsked).0, .leftAccount)
        var page = QuickComposeMainLoad()
        page.launching(home, sameServer: true)
        XCTAssertEqual(asked(page, homeAsked, unprompted: false).0, .leftAccount, "a link to / is the person's")
        // One word, one load: whichever takes it, the other wipes.
        XCTAssertEqual(asked(asked(page, homeAsked).1, homeAsked).0, .leftAccount)
        XCTAssertEqual(asked(asked(page, URL(string: "http://127.0.0.1:3780/?bot=oss")!).1, homeAsked).0, .leftAccount)
        // The relaunched server wants a sign-in.
        XCTAssertEqual(asked(page, URL(string: "https://team.cloudflareaccess.com/")!, sameOrigin: false).0, .leftAccount)
        XCTAssertEqual(asked(asked(page, homeAsked).1, URL(string: "http://127.0.0.1:3780/login")!).0, .leftAccount)
        // It failed, or another page came: nothing is left for a later load.
        var ended = page
        XCTAssertEqual(ended.failed(), .leftAccount)
        XCTAssertEqual(asked(ended, homeAsked).0, .leftAccount)
        // Another server is no relaunch, and takes back one that was announced.
        page.launching(home, sameServer: false)
        XCTAssertEqual(asked(page, homeAsked).0, .leftAccount)
        // Reloads are as before.
        page.asked(for: homeAsked, again: true, unprompted: false)
        XCTAssertEqual(page.load(of: homeAsked, sameOrigin: true), .reloaded)
    }

    func testARelaunchThatFailsLeavesNothingBehind() {
        let elsewhere = URL(string: "http://127.0.0.1:3780/?bot=oss")!
        // Failed on its way, after a redirect, or before it was even asked about.
        var onItsWay = QuickComposeMainLoad()
        onItsWay.launching(home, sameServer: true)
        let unasked = onItsWay
        onItsWay.asked(for: homeAsked, again: false, unprompted: true)
        var redirected = onItsWay
        redirected.asked(for: elsewhere, again: false, unprompted: true)
        for page in [onItsWay, redirected, unasked] {
            var page = page, state = loaded()
            state.draft = "unsent"
            let epoch = state.epoch
            let load = page.failed()
            XCTAssertEqual(load, .leftAccount)
            if let load { take(load, &state) }
            XCTAssertTrue(state.bots.isEmpty)
            XCTAssertFalse(state.isCurrent(epoch: epoch))
            XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
            XCTAssertEqual(state.draft, "", "a sign-in that nobody confirmed brings nothing back")
            XCTAssertNil(page.failed(), "said once")
        }
        // The page was there already: it is hidden, and drafts wait for the list.
        onItsWay.arrived()
        XCTAssertNil(onItsWay.failed())
        // A reload that fails leaves the page, and its account, as they were.
        var reload = QuickComposeMainLoad()
        reload.asked(for: homeAsked, again: true, unprompted: false)
        XCTAssertNil(reload.failed())
        var link = redirected
        link.asked(for: elsewhere, again: false, unprompted: false)
        XCTAssertNil(link.failed())
    }

    func testFirstListAndRefusalDuringReload() {
        var state = QuickComposeState()
        state.bind(origin: "aaaaaaaaaaaaaaaa")
        state.pageReloaded()
        let key = Data([1])
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: key))
        state.draft = "waiting"
        state.pageReloaded()
        let stale = state.beginLoad()
        _ = state.beginLoad()
        XCTAssertTrue(state.isCurrent(epoch: stale.epoch))
        XCTAssertFalse(state.isCurrent(stale))
        XCTAssertTrue(state.beginSessionCheck())
        XCTAssertFalse(state.isCurrent(epoch: stale.epoch))
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: key))
        XCTAssertEqual(state.draft, "waiting")
        state.signOut()
        state.pageReloaded()
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: Data([2])))
        XCTAssertTrue(state.drafts.isEmpty)
        var unknown = loaded()
        unknown.pageReloaded()
        XCTAssertTrue(unknown.apply(bots: bots, ticket: unknown.beginLoad()))
        XCTAssertTrue(unknown.drafts.isEmpty)
    }

    func testPasswordlessReopenKeepsDraftsOnlyWithinAnUninterruptedPage() {
        var state = loaded()
        var empty = state
        empty.draft = ""
        empty.holdDrafts()
        XCTAssertFalse(empty.awaitingDrafts)
        state.select("threebot")
        state.draft = "second"
        state.close()
        state.holdDrafts()
        state.opened()
        XCTAssertTrue(state.drafts.isEmpty)
        let ticket = state.beginLoad()
        XCTAssertEqual(state.listAction(for: .bots([]), ticket: ticket, before: nil, after: nil), .update)
        var refused = state
        XCTAssertFalse(refused.beginSessionCheck(), "a refusal without a known session signs out")
        refused.signOut()
        XCTAssertTrue(refused.apply(bots: bots, ticket: refused.beginLoad()))
        XCTAssertTrue(refused.drafts.isEmpty)
        var reloaded = state
        reloaded.pageReloaded()
        XCTAssertTrue(reloaded.apply(bots: bots, ticket: reloaded.beginLoad()))
        XCTAssertTrue(reloaded.drafts.isEmpty)
        XCTAssertTrue(state.apply(bots: bots, ticket: ticket))
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
        XCTAssertEqual(state.drafts, ["oss": "half written", "threebot": "second"])
    }

    func testChangedSessionUsesTheNewListWithoutRestoringOldDrafts() {
        let old = Data([1]), new = Data([2])
        var state = loaded(key: old)
        _ = state.messageId(slug: "oss", text: state.draft)
        state.holdDrafts()
        let ticket = state.beginLoad()
        XCTAssertEqual(state.listAction(for: .bots([]), ticket: ticket, before: old, after: new), .retry)
        XCTAssertEqual(state.listAction(for: .bots([]), ticket: ticket, before: new, after: new), .replace)
        state.signOut()
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: new))
        XCTAssertEqual(state.selected, "oss")
        XCTAssertTrue(state.drafts.isEmpty && state.pendingSends.isEmpty)
        XCTAssertFalse(state.isCurrent(ticket))
    }

    func testEmptyListAndOfflineRefreshCannotChangeTheOwnerOfPendingSends() {
        let old = Data([1]), new = Data([2])
        var state = loaded(key: old)
        let id = state.messageId(slug: "oss", text: state.draft)
        let refresh = state.beginLoad()
        XCTAssertEqual(state.listAction(for: .failed, ticket: refresh, before: new, after: nil), .retry)
        XCTAssertEqual(state.listAction(for: .failed, ticket: refresh, before: old, after: new), .retry)
        XCTAssertTrue(state.apply(bots: [], ticket: refresh, sessionKey: old))
        XCTAssertEqual(state.pendingSends.first?.messageId, id)
        let next = state.beginLoad()
        XCTAssertEqual(state.listAction(for: .bots([]), ticket: next, before: new, after: new), .replace)
        XCTAssertFalse(state.apply(bots: bots, ticket: next, sessionKey: new))
        state.signOut()
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: new))
        XCTAssertTrue(state.pendingSends.isEmpty)
    }

    func testOfflineRecheckKeepsDraftsHiddenAndIgnoresSupersededRefusals() {
        let key = Data([1])
        var state = loaded(key: key)
        let id = state.messageId(slug: "oss", text: state.draft)
        let first = state.beginLoad()
        XCTAssertEqual(state.listAction(for: .signedOut, ticket: first, before: key, after: nil), .checkSignIn)
        XCTAssertTrue(state.beginSessionCheck())
        let check = state.beginLoad()
        XCTAssertEqual(state.listAction(for: .failed, ticket: check, before: key, after: nil), .unavailable)
        XCTAssertTrue(state.awaitingDrafts && state.drafts.isEmpty && state.bots.isEmpty)
        state.close()
        state.opened()
        let newest = state.beginLoad()
        for late in [QuickComposeBotList.signedOut, .failed, .bots([])] {
            XCTAssertEqual(state.listAction(for: late, ticket: check, before: key, after: key), .ignore)
        }
        XCTAssertFalse(state.beginSessionCheck(), "a second refusal still signs out")
        XCTAssertEqual(state.listAction(for: .bots([]), ticket: newest, before: key, after: key), .update)
        XCTAssertTrue(state.apply(bots: bots, ticket: newest, sessionKey: key))
        XCTAssertEqual(state.draft, "half written")
        XCTAssertEqual(state.messageId(slug: "oss", text: state.draft), id)
        XCTAssertFalse(state.awaitingDrafts)
    }

    func testOneRefusalHidesBothDraftsUntilTheSameSessionAnswers() {
        var state = QuickComposeState()
        state.bind(origin: "aaaaaaaaaaaaaaaa")
        let key = Data([1])
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: key))
        state.draft = "first"
        state.select("threebot")
        state.draft = "second"
        let id = state.messageId(slug: "threebot", text: "second")
        let stale = state.beginLoad()
        XCTAssertTrue(state.beginSessionCheck())
        XCTAssertTrue(state.bots.isEmpty && state.drafts.isEmpty && state.pendingSends.isEmpty)
        XCTAssertFalse(state.apply(bots: bots, ticket: stale, sessionKey: key))
        XCTAssertFalse(state.beginSessionCheck(), "a second refusal ends the check")
        for changed in [nil, Data([2])] {
            var other = state
            other.pageReloaded()
            XCTAssertFalse(other.apply(bots: bots, ticket: other.beginLoad(), sessionKey: changed))
            other.signOut()
            XCTAssertTrue(other.apply(bots: bots, ticket: other.beginLoad(), sessionKey: changed))
            XCTAssertTrue(other.drafts.isEmpty && other.pendingSends.isEmpty)
        }
        var moved = state
        moved.bind(origin: "bbbbbbbbbbbbbbbb")
        XCTAssertTrue(moved.apply(bots: bots, ticket: moved.beginLoad(), sessionKey: key))
        XCTAssertTrue(moved.drafts.isEmpty && moved.pendingSends.isEmpty)
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: key))
        XCTAssertFalse(state.checkingSession)
        XCTAssertEqual(state.drafts, ["oss": "first", "threebot": "second"])
        XCTAssertEqual(state.draft, "second")
        XCTAssertEqual(state.messageId(slug: "threebot", text: "second"), id)
        XCTAssertFalse(state.acceptsSession(Data([2])))
        XCTAssertFalse(state.beginSessionCheck(), "a list alone cannot trigger a watch retry loop")
        state.apply(history: history("threebot", threeMessages), presence: nil, epoch: state.epoch)
        XCTAssertTrue(state.beginSessionCheck(), "a working chat ends recovery")
        var unknown = loaded()
        XCTAssertFalse(unknown.beginSessionCheck())
    }

    func testAReloadWhileOpenHidesTheChatUntilTheListConfirms() {
        var state = chatting(key: Data([1]))
        state.setDrawer(expanded: true)
        let epoch = state.epoch
        // As the controller does it: what is in the composer first.
        state.draft = "typed so far"
        state.pageReloaded()
        XCTAssertNil(state.selectedHistory, "the chat is gone from the screen at once")
        XCTAssertFalse(state.drawer.expanded)
        XCTAssertTrue(state.bots.isEmpty)
        XCTAssertTrue(state.presence.isEmpty)
        XCTAssertEqual(state.draft, "")
        XCTAssertNil(state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: epoch), "a late answer brings nothing back")
        var other = state
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: Data([1])))
        XCTAssertEqual(state.selected, "oss")
        XCTAssertEqual(state.draft, "typed so far")
        XCTAssertNil(state.selectedHistory, "asked for afresh")
        // Signed out after all.
        other.signOut()
        XCTAssertTrue(other.apply(bots: bots, ticket: other.beginLoad()))
        XCTAssertEqual(other.drafts, [:])
    }

    func testAReloadShowsNothingUntilTheGatewayAnswersThenBringsDraftsBack() {
        var state = loaded(key: Data([1]))
        state.apply(history: history("oss", [message("u1", .user)]), presence: ["oss": .working], epoch: state.epoch)
        state.select("threebot")
        state.draft = "for threebot"
        let retry = state.messageId(slug: "threebot", text: "for threebot", makeID: { "id-1" })
        let inFlight = state.beginLoad()
        let epoch = state.epoch
        state.pageReloaded()
        XCTAssertEqual(state.origin, "aaaaaaaaaaaaaaaa")
        XCTAssertTrue(state.bots.isEmpty)
        XCTAssertNil(state.selected)
        XCTAssertEqual(state.draft, "")
        XCTAssertTrue(state.drafts.isEmpty)
        XCTAssertTrue(state.histories.isEmpty)
        XCTAssertTrue(state.presence.isEmpty)
        XCTAssertFalse(state.isCurrent(epoch: epoch))
        XCTAssertFalse(state.apply(bots: bots, ticket: inFlight), "a list asked for before the reload is refused")
        // Reloading twice before an answer loses nothing.
        state.pageReloaded()
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: Data([1])))
        XCTAssertEqual(state.selected, "threebot", "the person's own pick")
        XCTAssertTrue(state.explicitSelection)
        XCTAssertEqual(state.draft, "for threebot")
        XCTAssertEqual(state.drafts["oss"], "half written")
        XCTAssertTrue(state.histories.isEmpty, "chats come from the page again, never from before")
        XCTAssertEqual(state.messageId(slug: "threebot", text: "for threebot", makeID: { "id-2" }), retry, "a retry is still the same message")
    }

    func testNothingHeldAcrossAReloadOutlivesASignOut() {
        let wipes: [(String, (inout QuickComposeState) -> Void)] = [
            ("sign out", { $0.signOut() }), ("another gateway", { _ = $0.bind(origin: "bbbbbbbbbbbbbbbb") }), ("stop hosting", { $0.reset() }),
        ]
        for (name, wipe) in wipes {
            var state = loaded(key: Data([1]))
            state.select("threebot")
            state.draft = "secret"
            _ = state.messageId(slug: "threebot", text: "secret", makeID: { "id-1" })
            state.pageReloaded()
            wipe(&state)
            XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad(), sessionKey: Data([1])), name)
            XCTAssertTrue(state.drafts.isEmpty, name)
            XCTAssertTrue(state.pendingSends.isEmpty, name)
            XCTAssertEqual(state.selected, "oss", name)
            XCTAssertFalse(state.explicitSelection, name)
        }
    }

    func testAReloadDropsDraftsOfBotsThatLeftMeanwhile() {
        var state = loaded(key: Data([1]))
        state.pageReloaded()
        XCTAssertTrue(state.apply(bots: [bots[0]], ticket: state.beginLoad(), sessionKey: Data([1])))
        XCTAssertTrue(state.drafts.isEmpty)
        XCTAssertEqual(state.selected, "threebot")
    }

    func testAReplacedPictureRefusesTheOldOne() {
        func listed(_ picture: String) -> [QuickComposeBot] {
            [QuickComposeBot(slug: "oss", name: "OSS", look: QuickComposeLook(shape: "ball", picture: picture))]
        }
        var state = loaded()
        XCTAssertTrue(state.apply(bots: listed("/api/bots/oss/avatar/aa.png"), ticket: state.beginLoad()))
        let old = state.imageVersions["oss"]
        XCTAssertNotNil(old)
        XCTAssertTrue(state.acceptsAvatar(slug: "oss", version: old, epoch: state.epoch))
        XCTAssertTrue(state.apply(bots: listed("/api/bots/oss/avatar/bb.png"), ticket: state.beginLoad()))
        XCTAssertNotEqual(state.imageVersions["oss"], old)
        XCTAssertFalse(state.acceptsAvatar(slug: "oss", version: old, epoch: state.epoch), "the old picture lands after the new one is listed")
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
        XCTAssertTrue(state.imageVersions.isEmpty, "drawn Bots fetch nothing")
    }

    func testConfirmedSendClearsThatBotsDraftEvenAfterASwitch() {
        var state = loaded()
        XCTAssertTrue(state.select("threebot"))
        state.draft = "keep me"
        state.clearDraft(for: "oss")
        XCTAssertNil(state.drafts["oss"])
        XCTAssertEqual(state.draft, "keep me")
    }

    func testSelectRefusesUnlistedBot() {
        var state = loaded()
        XCTAssertFalse(state.select("stranger"))
        XCTAssertEqual(state.selected, "oss")
        XCTAssertFalse(state.explicitSelection)
    }

    // MARK: Reading places

    /// OSS (pinned, selected) with a chat, and Threebot with one of its own.
    private func reading() -> QuickComposeState {
        var state = loaded()
        state.apply(history: history("oss", [message("o1", .user), message("o2", .bot), message("o3", .bot)]), presence: [:], epoch: state.epoch)
        XCTAssertTrue(state.select("threebot"))
        state.apply(history: history("threebot", [message("t1", .user), message("t2", .bot)]), presence: [:], epoch: state.epoch)
        XCTAssertTrue(state.select("oss"))
        state.scrolled(.userScrolled(towardOlder: true))
        state.scrolled(.bottom(visible: false))
        return state
    }
    private let place = QuickComposePlace(messageId: "o1", anchor: 0.25)

    func testABotLeftScrolledUpOpensWhereItWasLeft() {
        var state = reading()
        XCTAssertTrue(state.select("threebot", leaving: place))
        XCTAssertNil(state.arrival, "Threebot was at its newest message")
        XCTAssertTrue(state.scroll.following)
        XCTAssertTrue(state.select("oss"))
        XCTAssertEqual(state.arrival, place)
        XCTAssertFalse(state.scroll.following)
        // What came meanwhile is counted, and does not move the reader.
        let change = state.apply(history: history("oss", [message("o1", .user), message("o2", .bot), message("o3", .bot), message("o4", .bot)]), presence: [:], epoch: state.epoch)
        XCTAssertEqual(change, .appended(count: 1))
        XCTAssertFalse(state.scrolled(.history(change!)))
        XCTAssertEqual(state.scroll.unseen, 1)
        XCTAssertEqual(state.arrival, place)
        // The "1 new" pill goes to the newest message and forgets the place.
        XCTAssertTrue(state.scrolled(.opened))
        XCTAssertNil(state.arrival)
        XCTAssertEqual(state.scroll.unseen, 0)
    }

    func testAPlaceNotScrolledSinceItOpenedIsKept() {
        var state = reading()
        state.select("threebot", leaving: place)
        state.select("oss")
        state.select("threebot", leaving: nil)
        state.select("oss")
        XCTAssertEqual(state.arrival, place)
        XCTAssertFalse(state.scroll.following)
    }

    /// Messages `range` of a long chat, as the page's window of 40 sends them.
    private func window(_ range: ClosedRange<Int>) -> QuickComposeHistory {
        history("oss", range.map { message("m\($0)", $0 % 2 == 0 ? .bot : .user) }, version: "w\(range.lowerBound)")
    }

    /// OSS read at message 1 of 1 to 40, left for Threebot, and back on it.
    private func returned(anchor: Double = 0.25) -> QuickComposeState {
        var state = loaded()
        state.apply(history: window(1...40), presence: [:], epoch: state.epoch)
        state.scrolled(.userScrolled(towardOlder: true))
        state.scrolled(.bottom(visible: false))
        state.select("threebot", leaving: QuickComposePlace(messageId: "m1", anchor: anchor))
        state.select("oss")
        return state
    }

    func testAPlaceWhoseMessageLeftTheWindowMovesToTheNextOneStillHere() {
        var state = returned()
        XCTAssertEqual(state.arrival?.messageId, "m1")
        let before = state.replacements
        let change = state.apply(history: window(2...41), presence: [:], epoch: state.epoch)
        XCTAssertEqual(change, .appended(count: 1))
        XCTAssertEqual(state.arrival, QuickComposePlace(messageId: "m2", anchor: 0), "the oldest message still here")
        XCTAssertTrue(state.selectedHistory!.messages.contains { $0.id == state.arrival?.messageId })
        XCTAssertEqual(state.replacements, before + 1, "the chat is asked to scroll there")
        // The rest of what the controller does with the answer. Message 41 is the person's own, from
        // another device: it counts as new and moves nobody.
        XCTAssertEqual(state.selectedHistory?.messages.last?.role, .user)
        XCTAssertFalse(state.scrolled(.history(change!)), "no jump to the newest message")
        XCTAssertFalse(state.scrolled(.bottom(visible: false)))
        XCTAssertEqual(state.arrival, QuickComposePlace(messageId: "m2", anchor: 0))
        XCTAssertFalse(state.scroll.following)
        XCTAssertEqual(state.scroll.unseen, 1)
        // A send from the popover is what goes to the bottom.
        XCTAssertTrue(state.scrolled(.sent))
        XCTAssertNil(state.arrival)
        XCTAssertTrue(state.scroll.following)

        var reply = returned()
        let answered = reply.apply(history: window(3...42), presence: [:], epoch: reply.epoch)
        XCTAssertEqual(answered, .appended(count: 2))
        XCTAssertFalse(reply.scrolled(.history(answered!)))
        XCTAssertEqual(reply.scroll.unseen, 2)
        XCTAssertEqual(reply.arrival?.messageId, "m3")
        // Everything read is gone: still a message that exists.
        reply.apply(history: window(80...119), presence: [:], epoch: reply.epoch)
        XCTAssertEqual(reply.arrival?.messageId, "m80")
    }

    func testAReaderFurtherDownStaysOnTheirMessageAsOldOnesLeave() {
        var state = returned()
        state.scrolled(.userScrolled(towardOlder: false))
        XCTAssertNil(state.arrival, "they moved on from where it opened")
        let reading = QuickComposePlace(messageId: "m20", anchor: 0.5)
        state.apply(history: window(2...41), presence: [:], epoch: state.epoch, reading: reading)
        XCTAssertEqual(state.arrival, reading)
        XCTAssertEqual(state.replacements, 1)
        // The same window with new text, as a reply streams in, moves nobody.
        state.apply(history: history("oss", window(2...41).messages.dropLast() + [message("m41", .user, "more")]), presence: [:], epoch: state.epoch, reading: reading)
        XCTAssertEqual(state.replacements, 1)
        // A reverted turn takes the message they were at: the next one still here.
        state.apply(history: history("oss", window(2...41).messages.filter { !["m20", "m21"].contains($0.id) }), presence: [:], epoch: state.epoch, reading: reading)
        XCTAssertEqual(state.arrival, QuickComposePlace(messageId: "m22", anchor: 0))
    }

    func testAWindowThatMovesOnLeavesAFollowingOrEmptiedChatAtTheBottom() {
        var following = loaded()
        following.apply(history: window(1...40), presence: [:], epoch: following.epoch)
        following.apply(history: window(2...41), presence: [:], epoch: following.epoch, reading: QuickComposePlace(messageId: "m30", anchor: 0))
        XCTAssertNil(following.arrival)
        XCTAssertEqual(following.replacements, 0)
        var emptied = returned()
        emptied.apply(history: history("oss", []), presence: [:], epoch: emptied.epoch)
        XCTAssertNil(emptied.arrival)
        XCTAssertTrue(emptied.scroll.following)
        XCTAssertEqual(emptied.scroll.unseen, 0)
    }

    func testUnseenRepliesStayCountedAcrossASwitch() {
        var state = reading()
        state.scrolled(.history(.appended(count: 2)))
        state.select("threebot", leaving: place)
        XCTAssertEqual(state.scroll.unseen, 0, "Threebot has none")
        state.select("oss")
        XCTAssertEqual(state.scroll.unseen, 2)
    }

    func testABotLeftAtTheBottomOpensAtTheBottom() {
        var state = reading()
        state.scrolled(.bottom(visible: true))
        state.select("threebot", leaving: place)
        state.select("oss")
        XCTAssertNil(state.arrival)
        XCTAssertTrue(state.scroll.following)
    }

    func testTypingAppearingScrollsToBottomOnlyWhileFollowing() {
        var following = QuickComposeScroll()
        XCTAssertTrue(following.handle(.typingAppeared), "typing dots below a followed reply scroll into view")
        XCTAssertTrue(following.following)
        XCTAssertEqual(following.unseen, 0)

        var readingUp = QuickComposeScroll()
        XCTAssertFalse(readingUp.handle(.userScrolled(towardOlder: true)))
        XCTAssertFalse(readingUp.handle(.history(.appended(count: 2))))
        XCTAssertFalse(readingUp.handle(.typingAppeared), "typing dots never yank a scrolled-up reader to the bottom")
        XCTAssertFalse(readingUp.following)
        XCTAssertEqual(readingUp.unseen, 2)
    }

    func testAPlaceWhoseMessageIsGoneOpensAtTheBottom() {
        var state = reading()
        state.select("threebot", leaving: QuickComposePlace(messageId: "gone", anchor: 0))
        state.select("oss")
        XCTAssertNil(state.arrival)
        XCTAssertTrue(state.scroll.following)
        // Nothing measured on screen: nothing to come back to either.
        state.scrolled(.userScrolled(towardOlder: true))
        state.select("threebot", leaving: nil)
        state.select("oss")
        XCTAssertTrue(state.scroll.following)
    }

    func testOpeningAndSendingForgetPlaces() {
        var reopened = reading()
        reopened.select("threebot", leaving: place)
        reopened.draft = "kept"
        reopened.opened()
        reopened.select("oss")
        XCTAssertNil(reopened.arrival, "a fresh opening starts every chat at its newest message")
        XCTAssertEqual(reopened.drafts["threebot"], "kept", "drafts outlive it")
        // A send to OSS confirmed after the person moved on to Threebot.
        var sent = reading()
        sent.select("threebot", leaving: place)
        sent.forgetPlace(of: "oss")
        sent.select("oss")
        XCTAssertTrue(sent.scroll.following)
        // Picking the Bot already on screen changes nothing.
        var same = reading()
        same.select("oss", leaving: place)
        XCTAssertFalse(same.scroll.following)
        XCTAssertNil(same.arrival)
    }

    func testPlacesGoWithTheAccountTheGatewayAndTheBot() {
        let wipes: [(String, (inout QuickComposeState) -> Void)] = [
            ("sign out", { $0.signOut() }), ("another gateway", { _ = $0.bind(origin: "bbbbbbbbbbbbbbbb") }), ("stop hosting", { $0.reset() }),
        ]
        for (name, wipe) in wipes {
            var state = reading()
            state.select("threebot", leaving: place)
            state.select("oss")
            XCTAssertEqual(state.arrival, place)
            state.select("threebot", leaving: place)
            wipe(&state)
            XCTAssertEqual(state.scroll, QuickComposeScroll(), name)
            XCTAssertNil(state.arrival, name)
            // The same Bots and messages again, on the new account: nothing is remembered.
            state.bind(origin: "aaaaaaaaaaaaaaaa")
            XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
            state.apply(history: history("oss", [message("o1", .user)]), presence: [:], epoch: state.epoch)
            state.select("threebot")
            state.select("oss")
            XCTAssertNil(state.arrival, name)
            XCTAssertTrue(state.scroll.following, name)
        }
        // A Bot that left the list and came back starts afresh.
        var state = reading()
        state.select("threebot", leaving: place)
        XCTAssertTrue(state.apply(bots: [bots[0]], ticket: state.beginLoad()))
        XCTAssertTrue(state.apply(bots: bots, ticket: state.beginLoad()))
        state.apply(history: history("oss", [message("o1", .user)]), presence: [:], epoch: state.epoch)
        state.select("oss")
        XCTAssertNil(state.arrival)
    }

    func testARefreshThatMovesTheSelectionKeepsThePlaceLeft() {
        var state = loaded()
        state.apply(history: history("oss", [message("o1", .user)]), presence: [:], epoch: state.epoch)
        state.scrolled(.userScrolled(towardOlder: true))
        // Threebot is pinned instead, and nobody had picked OSS.
        let pinned = [QuickComposeBot(slug: "threebot", name: "Threebot", pinned: true, primary: true), QuickComposeBot(slug: "oss", name: "OSS")]
        XCTAssertTrue(state.apply(bots: pinned, ticket: state.beginLoad(), leaving: place))
        XCTAssertEqual(state.selected, "threebot")
        XCTAssertTrue(state.scroll.following)
        state.select("oss")
        XCTAssertEqual(state.arrival, place)
    }

    // MARK: Chat drawer

    /// OSS selected, with a chat of one question and one reply.
    private func chatting(key: Data? = nil) -> QuickComposeState {
        var state = loaded(key: key)
        state.apply(history: history("oss", [message("o1", .user), message("o2", .bot)]), presence: ["oss": .idle], epoch: state.epoch)
        draw(&state)
        return state
    }

    /// The chat on screen has laid out all it knows, with its end in view or not.
    private func draw(_ state: inout QuickComposeState, inView: Bool = true) { Self.draw(&state, inView: inView) }

    private static func draw(_ state: inout QuickComposeState, inView: Bool = true) {
        guard let history = state.selectedHistory else { return }
        state.showed(QuickComposeEnd(slug: history.slug, newest: history.messages.last?.id, inView: inView))
    }

    func testEveryOpeningStartsWithTheChatClosed() {
        var state = chatting()
        XCTAssertFalse(state.drawer.expanded)
        XCTAssertTrue(state.setDrawer(expanded: true))
        XCTAssertTrue(state.drawer.expanded)
        XCTAssertFalse(state.setDrawer(expanded: true), "nothing to change")
        state.opened()
        XCTAssertFalse(state.drawer.expanded, "closed again on the next opening")
        XCTAssertEqual(state.histories["oss"]?.messages.count, 2, "its chat is still there to open")
        XCTAssertTrue(state.setDrawer(expanded: true))
        XCTAssertTrue(state.setDrawer(expanded: false))
        XCTAssertFalse(state.drawer.expanded)
    }

    func testASendOpensTheChatAtItsNewestMessage() {
        var state = chatting()
        // As the controller does it: the chat opens as the message leaves, and follows once it is there.
        XCTAssertTrue(state.setDrawer(expanded: true))
        XCTAssertTrue(state.scrolled(.sent))
        XCTAssertTrue(state.scroll.following)
        XCTAssertNil(state.arrival)
        state.apply(history: history("oss", [message("o1", .user), message("o2", .bot), message("o3", .user), message("o4", .bot, streaming: true)]),
                    presence: nil, epoch: state.epoch)
        draw(&state)
        XCTAssertEqual(state.drawer.unseen, 0, "the reply streams into view")
        XCTAssertFalse(state.setDrawer(expanded: true), "a second send finds it open")
        XCTAssertTrue(state.drawer.expanded)
    }

    func testASwitchKeepsTheDrawerAsItIs() {
        var state = chatting()
        XCTAssertTrue(state.setDrawer(expanded: true))
        state.select("threebot")
        XCTAssertTrue(state.drawer.expanded)
        state.setDrawer(expanded: false)
        state.select("oss")
        XCTAssertFalse(state.drawer.expanded)
    }

    /// As the controller does it: each key asks the drawer and the chosen Bot's own draft, and turns the drawer around.
    func testTheKeysOpenAndCloseTheChosenBotsChat() {
        var state = chatting()
        state.draft = ""
        func press(_ key: QuickComposeDrawerKey) -> QuickComposeDrawerKey.Action {
            let action = key.action(expanded: state.drawer.expanded, draft: state.draft, composing: false, modified: false)
            if action == .expand || action == .collapse { XCTAssertTrue(state.setDrawer(expanded: !state.drawer.expanded)) }
            return action
        }
        for (open, close) in [(QuickComposeDrawerKey.up, QuickComposeDrawerKey.up), (.down, .up), (.down, .escape), (.up, .escape)] {
            XCTAssertEqual(press(open), .expand)
            XCTAssertTrue(state.drawer.expanded)
            XCTAssertEqual(press(close), .collapse)
            XCTAssertFalse(state.drawer.expanded)
        }
        XCTAssertEqual(press(.escape), .close, "once more and the popover goes")
        // A draft belongs to its Bot: beside another one's the keys are free again.
        state.draft = "half a thought"
        for key in [QuickComposeDrawerKey.up, .down] { XCTAssertEqual(press(key), .text) }
        XCTAssertFalse(state.drawer.expanded)
        state.select("threebot")
        XCTAssertEqual(press(.down), .expand)
        state.select("oss")
        XCTAssertEqual(state.draft, "half a thought")
        XCTAssertEqual(press(.up), .text)
        XCTAssertTrue(state.drawer.expanded)
    }

    func testTheDrawerClosesWithTheAccountTheGatewayAndTheLastBot() {
        var open = chatting()
        open.setDrawer(expanded: true)
        var signedOut = open, stopped = open, moved = open, reloaded = open, emptied = open
        signedOut.signOut()
        stopped.reset()
        moved.bind(origin: "bbbbbbbbbbbbbbbb")
        reloaded.pageReloaded()
        XCTAssertTrue(emptied.apply(bots: [], ticket: emptied.beginLoad()))
        for state in [signedOut, stopped, moved, reloaded, emptied] {
            XCTAssertEqual(state.drawer, QuickComposeDrawer())
            XCTAssertFalse(state.selectedUnread)
        }
        XCTAssertFalse(emptied.setDrawer(expanded: true), "no Bot, no chat to open")
        XCTAssertFalse(emptied.drawer.expanded)
    }

    func testRepliesWhileTheChatIsClosedAreCounted() {
        var state = chatting()
        let first = [message("o1", .user), message("o2", .bot)]
        // Their own words from the phone do not count; the reply does, once however long it streams.
        state.apply(history: history("oss", first + [message("o3", .user), message("o4", .bot, "a", streaming: true)]), presence: nil, epoch: state.epoch)
        state.apply(history: history("oss", first + [message("o3", .user), message("o4", .bot, "a b")]), presence: nil, epoch: state.epoch)
        // Drawn out of sight, it is not read before the chat opens.
        draw(&state)
        XCTAssertEqual(state.drawer.unseen, 1)
        state.setDrawer(expanded: true)
        XCTAssertEqual(state.drawer.unseen, 0)
        state.setDrawer(expanded: false)
        state.apply(history: history("threebot", [message("t1", .bot)]), presence: nil, epoch: state.epoch)
        XCTAssertEqual(state.drawer.unseen, 0, "another Bot's reply is its own dot's to tell")
        state.apply(history: history("oss", [message("n1", .bot), message("n2", .bot)]), presence: nil, epoch: state.epoch)
        XCTAssertEqual(state.drawer.unseen, 0, "another conversation is not news")
        state.apply(history: history("oss", [message("n1", .bot), message("n2", .bot), message("n3", .bot)]), presence: nil, epoch: state.epoch)
        XCTAssertEqual(state.drawer.unseen, 1)
        state.select("threebot")
        XCTAssertEqual(state.drawer.unseen, 0, "the count was OSS's")
        state.select("oss")
        XCTAssertEqual(state.drawer.unseen, 1, "still unread on the way back")
        state.setDrawer(expanded: true)
        XCTAssertEqual(state.drawer.unseen, 1, "until its chat is drawn")
        draw(&state)
        state.select("threebot")
        state.select("oss")
        XCTAssertEqual(state.drawer.unseen, 0, "read, and not counted again")
    }

    func testAChatComingInIsNotNews() {
        var state = loaded()
        state.apply(history: QuickComposeHistory(slug: "oss", version: "v0", loaded: false, messages: []), presence: nil, epoch: state.epoch)
        state.apply(history: history("oss", [message("o1", .bot), message("o2", .bot)]), presence: nil, epoch: state.epoch)
        XCTAssertEqual(state.drawer.unseen, 0)
        var empty = loaded()
        empty.apply(history: history("oss", []), presence: nil, epoch: empty.epoch)
        empty.apply(history: history("oss", [message("o1", .bot)]), presence: nil, epoch: empty.epoch)
        XCTAssertEqual(empty.drawer.unseen, 1, "the first reply of a chat that was empty is")
    }

    func testAReplyReadHereIsNotNewAgainOnceTheChatCloses() {
        var state = chatting()
        let unread = ["oss": QuickComposeActivity.unread], chat = [message("o1", .user), message("o2", .bot)]
        state.apply(history: history("oss", chat), presence: unread, epoch: state.epoch)
        XCTAssertTrue(state.selectedUnread, "from before the popover opened")
        state.setDrawer(expanded: true)
        state.setDrawer(expanded: false)
        XCTAssertFalse(state.selectedUnread, "read here, whatever the page still says")
        state.apply(history: history("oss", chat + [message("o3", .bot)]), presence: unread, epoch: state.epoch)
        XCTAssertTrue(state.selectedUnread)
        state.opened()
        XCTAssertTrue(state.selectedUnread, "still unread at the next opening")
    }

    /// The chat is laid out behind the closed popover, so its end is "in view" before anyone can see it.
    func testAChatClosedBeforeItWasRevealedReadsNothing() {
        var state = chatting()
        let chat = [message("o1", .user), message("o2", .bot), message("o3", .bot)]
        state.apply(history: history("oss", chat), presence: unreadOSS, epoch: state.epoch)
        draw(&state)
        let before = state
        for way in ["at once", "after the chat drew again", "after another answer", "after a jump to the latest"] {
            state = before
            XCTAssertTrue(state.setDrawer(expanded: true, revealing: true), way)
            XCTAssertTrue(state.drawer.expanded && state.drawer.revealing, way)
            var unseen = 1
            switch way {
            case "after the chat drew again": draw(&state)
            case "after another answer":
                state.apply(history: history("oss", chat + [message("o4", .bot)]), presence: unreadOSS, epoch: state.epoch)
                draw(&state)
                unseen = 2
            case "after a jump to the latest": state.scrolled(.opened)
            default: break
            }
            var closed = state
            XCTAssertTrue(closed.setDrawer(expanded: false), way)
            XCTAssertFalse(closed.drawer.revealing, way)
            // The end of the slide that was turned around may still be told.
            closed.revealed()
            XCTAssertTrue(closed.selectedUnread, way)
            XCTAssertEqual(closed.readHere.keys.sorted(), [], way)
            XCTAssertEqual(closed.drawer.title(unread: closed.selectedUnread), unseen == 1 ? "1 new reply" : "2 new replies", way)
            // Opened all the way instead.
            XCTAssertTrue(state.selectedUnread, way)
            state.revealed()
            XCTAssertFalse(state.selectedUnread, way)
            XCTAssertEqual(state.readHere.keys.sorted(), ["oss"], way)
            XCTAssertEqual(state.drawer.unseen, 0, way)
            XCTAssertTrue(state.setDrawer(expanded: false), way)
            XCTAssertEqual(state.drawer.title(unread: state.selectedUnread), "Recent chat", way)
        }
    }

    func testOnlyAnEndInViewIsReadAsTheChatIsRevealed() {
        var state = chatting()
        state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch)
        state.setDrawer(expanded: true, revealing: true)
        state.revealed()
        XCTAssertTrue(state.selectedUnread, "not drawn yet")
        draw(&state)
        XCTAssertFalse(state.selectedUnread)
        // The popover closed on its way open: nobody saw the rest, and the next opening starts closed.
        var left = chatting()
        left.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: left.epoch)
        draw(&left)
        left.setDrawer(expanded: true, revealing: true)
        left.close()
        left.revealed()
        XCTAssertTrue(left.selectedUnread)
        left.opened()
        XCTAssertEqual(left.drawer, QuickComposeDrawer())
        XCTAssertTrue(left.selectedUnread)
    }

    private let unreadOSS = ["oss": QuickComposeActivity.unread]
    private var threeMessages: [QuickComposeChatMessage] { [message("o1", .user), message("o2", .bot), message("o3", .bot)] }

    /// Every way the newest message comes into view.
    private let waysDown: [(String, (inout QuickComposeState) -> Void)] = [
        ("scrolled to the bottom", { draw(&$0) }),
        ("jumped to the latest", { $0.scrolled(.opened); draw(&$0) }),
        ("sent", { $0.scrolled(.sent); draw(&$0) }),
    ]

    func testOpeningAScrolledUpChatDoesNotReadTheReplyBelow() {
        var state = chatting()
        state.setDrawer(expanded: true)
        draw(&state, inView: false)
        state.scrolled(.userScrolled(towardOlder: true))
        let place = QuickComposePlace(messageId: "o1", anchor: 0.25)
        state.setDrawer(expanded: false, leaving: place)
        state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch)
        XCTAssertEqual(state.drawer.unseen, 1)
        XCTAssertTrue(state.selectedUnread)
        // Opened where they were reading, the reply is still below.
        state.setDrawer(expanded: true)
        XCTAssertEqual(state.arrival, place)
        XCTAssertEqual(state.drawer.unseen, 1)
        XCTAssertTrue(state.selectedUnread)
        var closed = state
        closed.setDrawer(expanded: false, leaving: place)
        XCTAssertEqual(closed.drawer.title(unread: closed.selectedUnread), "1 new reply")
        // The same after a look at another Bot, whose chat is at its bottom.
        var back = state
        back.select("threebot", leaving: place)
        back.select("oss")
        XCTAssertEqual(back.arrival, place)
        XCTAssertEqual(back.drawer.unseen, 1)
        XCTAssertTrue(back.selectedUnread)
        for (way, comeDown) in waysDown {
            for start in [state, back] {
                var read = start
                comeDown(&read)
                XCTAssertTrue(read.scroll.following, way)
                XCTAssertEqual(read.drawer.unseen, 0, way)
                XCTAssertFalse(read.selectedUnread, way)
                read.setDrawer(expanded: false)
                XCTAssertEqual(read.drawer.title(unread: read.selectedUnread), "Recent chat", way)
            }
        }
    }

    func testAReplyThatComesWhileScrolledUpStaysUnread() {
        var state = chatting()
        state.setDrawer(expanded: true)
        draw(&state, inView: false)
        state.scrolled(.userScrolled(towardOlder: true))
        let place = QuickComposePlace(messageId: "o1", anchor: 0.25)
        state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch, reading: place)
        XCTAssertTrue(state.selectedUnread)
        XCTAssertEqual(state.drawer.unseen, 1)
        var closed = state
        closed.setDrawer(expanded: false, leaving: place)
        XCTAssertTrue(closed.drawer.hasNews(unread: closed.selectedUnread))
        XCTAssertEqual(closed.drawer.title(unread: closed.selectedUnread), "1 new reply")
        closed.opened()
        XCTAssertEqual(closed.drawer.title(unread: closed.selectedUnread), "New reply", "the next opening still says so")
        for (way, comeDown) in waysDown {
            var read = state
            comeDown(&read)
            XCTAssertEqual(read.drawer.unseen, 0, way)
            XCTAssertFalse(read.selectedUnread, way)
        }
        // While it follows, the reply is read as it comes.
        var following = chatting()
        following.setDrawer(expanded: true)
        following.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: following.epoch)
        draw(&following)
        XCTAssertEqual(following.drawer.unseen, 0)
        XCTAssertFalse(following.selectedUnread)
    }

    func testAReplyAfterTheScrollBarWasDraggedUpStaysUnread() throws {
        // Dragged with the button held, or moved by a click in its track or a key.
        for live in [true, false] {
            var state = chatting()
            state.setDrawer(expanded: true)
            XCTAssertTrue(state.scroll.following)
            let bottom = QuickComposeViewport(top: 600, height: 400, content: 1_000), up = QuickComposeViewport(top: 200, height: 400, content: 1_000)
            // Before the chat itself says a word about it.
            state.moved(from: bottom, to: up, live: live)
            XCTAssertFalse(state.scroll.following)
            let place = QuickComposePlace(messageId: "o1", anchor: 0.25)
            let change = try XCTUnwrap(state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch, reading: place))
            XCTAssertFalse(state.scrolled(.history(change)), "they are left where they are")
            XCTAssertTrue(state.selectedUnread)
            XCTAssertEqual(state.drawer.unseen, 1)
            XCTAssertEqual(state.scroll.unseen, 1)
            draw(&state, inView: false)
            XCTAssertTrue(state.selectedUnread)
            // Closed there, the button says so; dragged back down, it is read.
            var closed = state
            closed.setDrawer(expanded: false, leaving: place)
            XCTAssertEqual(closed.drawer.title(unread: closed.selectedUnread), "1 new reply")
            state.moved(from: up, to: bottom, live: true)
            XCTAssertTrue(state.scroll.following)
            XCTAssertFalse(state.selectedUnread)
            XCTAssertEqual(state.drawer.unseen, 0)
        }
    }

    func testNothingIsReadWhileTheEndIsOutOfView() throws {
        // However it got out of view: nobody was seen scrolling, so the chat still follows.
        var state = chatting()
        state.setDrawer(expanded: true)
        draw(&state, inView: false)
        XCTAssertTrue(state.scroll.following)
        let change = try XCTUnwrap(state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch))
        XCTAssertTrue(state.selectedUnread)
        XCTAssertEqual(state.drawer.unseen, 1)
        XCTAssertTrue(state.scrolled(.history(change)), "the app scrolls to it")
        XCTAssertTrue(state.selectedUnread, "on its way there")
        for event in [QuickComposeScroll.Event.opened, .sent] {
            var jumping = state
            XCTAssertTrue(jumping.scrolled(event))
            XCTAssertTrue(jumping.selectedUnread, "\(event)")
        }
        draw(&state)
        XCTAssertFalse(state.selectedUnread)
        XCTAssertEqual(state.drawer.unseen, 0)
    }

    func testAClosedChatThatFollowsReadsNothing() {
        var state = chatting()
        state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch)
        draw(&state)
        XCTAssertTrue(state.scroll.following)
        XCTAssertEqual(state.drawer.unseen, 1)
        XCTAssertTrue(state.selectedUnread)
    }

    func testAReplyIsReadOnlyOnceItIsDrawnInView() throws {
        let rest = QuickComposeViewport(top: 600, height: 400, content: 1_000)
        func arrived() throws -> QuickComposeState {
            var state = chatting()
            state.setDrawer(expanded: true)
            let change = try XCTUnwrap(state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch))
            XCTAssertTrue(state.scrolled(.history(change)))
            XCTAssertTrue(state.selectedUnread, "known, not drawn")
            XCTAssertEqual(state.drawer.unseen, 1)
            // The chat still speaks of the message before it.
            state.showed(QuickComposeEnd(slug: "oss", newest: "o2", inView: true))
            XCTAssertTrue(state.selectedUnread)
            // Nor does a move of the chat's make it drawn.
            state.moved(from: rest, to: QuickComposeViewport(top: 599, height: 400, content: 1_000), live: false)
            XCTAssertTrue(state.selectedUnread)
            return state
        }
        // Drawn with the end in view at once, as in a short chat, or below it and then scrolled to.
        var short = try arrived()
        draw(&short)
        XCTAssertFalse(short.selectedUnread)
        XCTAssertEqual(short.drawer.unseen, 0)
        var long = try arrived()
        draw(&long, inView: false)
        XCTAssertTrue(long.selectedUnread)
        let grown = QuickComposeViewport(top: 600, height: 400, content: 1_200), down = QuickComposeViewport(top: 800, height: 400, content: 1_200)
        long.moved(from: grown, to: down, live: false)
        XCTAssertFalse(long.selectedUnread, "the app's own scroll brought it into view")
        // The person scrolled away before it was drawn.
        for live in [true, false] {
            var away = try arrived()
            away.moved(from: rest, to: QuickComposeViewport(top: 200, height: 400, content: 1_000), live: live)
            draw(&away, inView: false)
            XCTAssertFalse(away.scroll.following)
            XCTAssertTrue(away.selectedUnread)
            XCTAssertEqual(away.drawer.unseen, 1)
            draw(&away)
            XCTAssertFalse(away.selectedUnread, "back down")
        }
    }

    func testTheEndOfOlderMessagesIsNotTheBottom() {
        // Scrolled up, a reply comes, and they reach the end of what is drawn just before it is.
        var state = chatting()
        state.setDrawer(expanded: true)
        state.scrolled(.userScrolled(towardOlder: true))
        draw(&state, inView: false)
        let change = state.apply(history: history("oss", threeMessages), presence: unreadOSS, epoch: state.epoch)
        state.scrolled(.history(change!))
        state.showed(QuickComposeEnd(slug: "oss", newest: "o2", inView: true))
        XCTAssertFalse(state.scroll.following)
        XCTAssertEqual(state.scroll.unseen, 1, "the button to the newest message stays")
        // Another Bot's chat, on its way out, says nothing.
        state.showed(QuickComposeEnd(slug: "threebot", newest: "o3", inView: true))
        XCTAssertTrue(state.selectedUnread)
        // Jumping to a reply already in view reads it.
        var closed = state
        closed.setDrawer(expanded: false)
        draw(&closed)
        XCTAssertFalse(closed.scroll.following, "a closed chat does not end their place")
        closed.setDrawer(expanded: true)
        XCTAssertTrue(closed.selectedUnread)
        closed.scrolled(.opened)
        XCTAssertFalse(closed.selectedUnread)
    }

    // MARK: Leaving a gateway

    func testOnlyAnotherGatewayIsLeftBeforeItsAddressChanges() {
        var state = chatting()
        state.draft = "unsent"
        let old = state.origin, epoch = state.epoch, next = "bbbbbbbbbbbbbbbb"
        XCTAssertFalse(state.leaves(for: old), "the same server again keeps the draft")
        XCTAssertTrue(state.leaves(for: next))
        XCTAssertTrue(state.leaves(for: nil))
        // As the app does it: let go under the old address, then bind to the new one.
        state.reset()
        XCTAssertFalse(state.isCurrent(epoch: epoch), "answers of the old gateway are refused already")
        XCTAssertTrue(state.bots.isEmpty)
        XCTAssertFalse(state.leaves(for: next), "nothing left to let go of")
        XCTAssertTrue(state.bind(origin: next))
        XCTAssertEqual(state.draft, "")
        XCTAssertFalse(QuickComposeState().leaves(for: next), "no gateway yet")
    }

    // MARK: Notice

    func testARetryEndsTheFailureBeforeIt() {
        let failure = QuickComposeNotice.after(.failed("Offline"), botName: "OSS", showsInChat: true, current: nil)
        XCTAssertEqual(failure, QuickComposeNotice(text: "Offline"))
        XCTAssertEqual(failure?.tone, .problem)
        XCTAssertNil(QuickComposeNotice.withoutProblem(failure), "gone as the retry goes out")
        XCTAssertNil(QuickComposeNotice.after(.done, botName: "OSS", showsInChat: true, current: failure), "and once it is delivered")
        XCTAssertEqual(QuickComposeNotice.after(.done, botName: "OSS", showsInChat: false, current: failure), QuickComposeNotice(text: "Sent to OSS", tone: .success))
        XCTAssertEqual(QuickComposeNotice.after(.failed("Again"), botName: "OSS", showsInChat: true, current: failure)?.text, "Again")
        XCTAssertEqual(QuickComposeNotice.after(.signedOut, botName: "OSS", showsInChat: true, current: nil)?.action, .openApp)
        XCTAssertNil(failure?.action)
        let sent = QuickComposeNotice(text: "Sent to OSS", tone: .success)
        XCTAssertEqual(QuickComposeNotice.withoutProblem(sent), sent)
        XCTAssertNil(QuickComposeNotice.withoutProblem(nil))
    }

    func testAChatClosedWhileScrolledUpOpensThereAgain() {
        var state = chatting()
        let place = QuickComposePlace(messageId: "o1", anchor: 0.25)
        state.setDrawer(expanded: true)
        state.scrolled(.userScrolled(towardOlder: true))
        let before = state.replacements
        state.setDrawer(expanded: false, leaving: place)
        XCTAssertEqual(state.arrival, place)
        // A reply in between neither moves it nor follows.
        state.apply(history: history("oss", [message("o1", .user), message("o2", .bot), message("o3", .bot)]), presence: nil, epoch: state.epoch)
        XCTAssertFalse(state.scroll.following)
        state.setDrawer(expanded: true)
        XCTAssertEqual(state.arrival, place)
        XCTAssertGreaterThan(state.replacements, before, "the list is told to go there")
        // Closed, then left for another Bot and back.
        state.setDrawer(expanded: false, leaving: place)
        state.select("threebot")
        state.select("oss")
        XCTAssertEqual(state.arrival, place)
        // One that followed opens at the newest message.
        var following = chatting()
        following.setDrawer(expanded: true)
        following.setDrawer(expanded: false, leaving: place)
        XCTAssertNil(following.arrival)
        XCTAssertTrue(following.scroll.following)
    }

    // MARK: Helpers

    func message(_ id: String, _ role: QuickComposeChatMessage.Role, _ text: String = "text", streaming: Bool = false) -> QuickComposeChatMessage {
        QuickComposeChatMessage(id: id, role: role, text: text, streaming: streaming)
    }

    func history(_ slug: String, _ messages: [QuickComposeChatMessage], version: String = "v1", loaded: Bool = true) -> QuickComposeHistory {
        QuickComposeHistory(slug: slug, version: version, loaded: loaded, messages: messages)
    }
}

final class QuickComposeHistoryTests: XCTestCase {
    private func message(_ id: String, _ role: QuickComposeChatMessage.Role, _ text: String = "text", streaming: Bool = false) -> QuickComposeChatMessage {
        QuickComposeChatMessage(id: id, role: role, text: text, streaming: streaming)
    }

    private func history(_ messages: [QuickComposeChatMessage], slug: String = "oss", loaded: Bool = true, failed: Bool = false) -> QuickComposeHistory {
        QuickComposeHistory(slug: slug, version: "v", loaded: loaded, failed: failed, messages: messages)
    }

    // MARK: States

    func testPhaseForLoadingEmptyReadyAndFailed() {
        XCTAssertEqual(history([], loaded: false).phase, .loading)
        XCTAssertEqual(history([], loaded: true).phase, .empty)
        XCTAssertEqual(history([], loaded: true, failed: true).phase, .failed)
        XCTAssertEqual(history([message("a", .user)], loaded: false, failed: true).phase, .ready, "what is here stays shown")
    }

    func testChangeBetweenHistories() {
        let one = history([message("u1", .user)])
        XCTAssertEqual(one.change(from: nil), .reset)
        XCTAssertEqual(one.change(from: history([message("u1", .user)], slug: "career")), .reset)
        XCTAssertEqual(one.change(from: one), .none)
        let replying = history([message("u1", .user), message("b1", .bot, "On", streaming: true)])
        XCTAssertEqual(replying.change(from: one), .appended(count: 1))
        let streamed = history([message("u1", .user), message("b1", .bot, "On it", streaming: true)])
        XCTAssertEqual(streamed.change(from: replying), .updated)
        let sent = history([message("u1", .user), message("b1", .bot, "On it"), message("u2", .user), message("u3", .user)])
        XCTAssertEqual(sent.change(from: streamed), .appended(count: 2))
    }

    // MARK: Scrolling

    func testScrollFollowsUntilThePersonScrollsUp() {
        var scroll = QuickComposeScroll()
        XCTAssertTrue(scroll.handle(.opened))
        XCTAssertTrue(scroll.handle(.history(.reset)))
        XCTAssertTrue(scroll.handle(.history(.appended(count: 1))))
        XCTAssertTrue(scroll.handle(.history(.updated)), "a streaming reply keeps the bottom in view")
        XCTAssertFalse(scroll.handle(.history(.none)))

        XCTAssertFalse(scroll.handle(.userScrolled(towardOlder: true)))
        XCTAssertFalse(scroll.following)
        XCTAssertFalse(scroll.handle(.bottom(visible: false)))
        XCTAssertFalse(scroll.handle(.history(.appended(count: 2))), "reading older messages is never yanked away")
        XCTAssertFalse(scroll.handle(.history(.updated)))
        XCTAssertFalse(scroll.handle(.history(.appended(count: 1))))
        XCTAssertEqual(scroll.unseen, 3)

        XCTAssertFalse(scroll.handle(.bottom(visible: true)))
        XCTAssertTrue(scroll.following)
        XCTAssertEqual(scroll.unseen, 0)
    }

    func testStreamingNeverOutrunsAnUpwardScroll() {
        var scroll = QuickComposeScroll()
        scroll.handle(.opened)
        // A reply streams: each step scrolls, and growing content hides the bottom between steps.
        for _ in 0..<5 {
            XCTAssertTrue(scroll.handle(.history(.updated)))
            scroll.handle(.bottom(visible: false))
            scroll.handle(.bottom(visible: true))
        }
        // The person scrolls up mid-stream: following stops at once, however fast steps come.
        scroll.handle(.userScrolled(towardOlder: true))
        for _ in 0..<20 {
            XCTAssertFalse(scroll.handle(.history(.updated)), "no step pulls them back down")
            scroll.handle(.bottom(visible: false))
        }
        XCTAssertFalse(scroll.following)
        XCTAssertFalse(scroll.handle(.history(.appended(count: 1))))
        XCTAssertEqual(scroll.unseen, 1, "the pill counts what arrived")
    }

    func testBottomLeavingViewAloneNeverStopsFollowing() {
        var scroll = QuickComposeScroll()
        scroll.handle(.opened)
        scroll.handle(.bottom(visible: false))
        XCTAssertTrue(scroll.following, "content growing under the bottom is not the person scrolling")
        XCTAssertTrue(scroll.handle(.history(.appended(count: 1))))
    }

    func testScrollingDownWhileTheBottomShowsFollowsAgain() {
        var scroll = QuickComposeScroll()
        scroll.handle(.opened)
        // A nudge up that keeps the bottom in view, then back down.
        scroll.handle(.userScrolled(towardOlder: true))
        XCTAssertFalse(scroll.following)
        scroll.handle(.userScrolled(towardOlder: false))
        XCTAssertTrue(scroll.following)
        // Scrolling down far from the bottom does not follow yet.
        scroll.handle(.userScrolled(towardOlder: true))
        scroll.handle(.bottom(visible: false))
        scroll.handle(.userScrolled(towardOlder: false))
        XCTAssertFalse(scroll.following)
    }

    func testSendingAndOpeningAlwaysGoToTheBottom() {
        for event in [QuickComposeScroll.Event.sent, .opened, .history(.reset)] {
            var scroll = QuickComposeScroll()
            scroll.handle(.userScrolled(towardOlder: true))
            scroll.handle(.bottom(visible: false))
            scroll.handle(.history(.appended(count: 4)))
            XCTAssertTrue(scroll.handle(event), "\(event)")
            XCTAssertTrue(scroll.following)
            XCTAssertEqual(scroll.unseen, 0)
        }
    }

    // MARK: Presence

    func testWhatAStatusAsksOfThePopover() {
        XCTAssertTrue(QuickComposeActivity.working.isBusy)
        XCTAssertTrue(QuickComposeActivity.waiting.needsYou)
        XCTAssertTrue(QuickComposeActivity.unread.isUnread)
        XCTAssertFalse(QuickComposeActivity.done.isBusy)
        for activity in QuickComposeActivity.allCases {
            let text = activity.caption ?? ""
            XCTAssertFalse(text.contains("\u{2014}") || text.contains("\u{2013}"), text)
        }
    }

    func testColorParsesHexOnly() {
        XCTAssertEqual(QuickComposeColor.parse("#ffffff"), QuickComposeColor(red: 1, green: 1, blue: 1))
        XCTAssertEqual(QuickComposeColor.parse(" #F00 "), QuickComposeColor(red: 1, green: 0, blue: 0))
        XCTAssertNil(QuickComposeColor.parse("teal"))
        XCTAssertNil(QuickComposeColor.parse("#12345"))
        XCTAssertNil(QuickComposeColor.parse("#gggggg"))
        XCTAssertEqual(QuickComposeColor.placeholder(seed: "oss"), QuickComposeColor.placeholder(seed: "oss"))
    }

    // MARK: Watch loop

    func testTheWatchBacksOffAndStopsWhenItShould() {
        var pace = QuickComposeWatchPace()
        XCTAssertEqual(pace.delay, 0)
        var waits: [TimeInterval] = []
        for reply in [QuickComposeWatchReply.refused(.notReady), .closed, .refused(.failed("x")), .closed, .closed, .closed] {
            XCTAssertTrue(pace.record(reply), "tried again")
            waits.append(pace.delay)
        }
        XCTAssertEqual(waits, [0.5, 1, 2, 4, 8, 8], "less and less, at most every 8 s")
        XCTAssertTrue(pace.record(.unchanged))
        XCTAssertEqual(pace.delay, 0)
        XCTAssertFalse(pace.record(.refused(.unsupported)), "asking again helps nobody")
        XCTAssertFalse(pace.record(.refused(.signedOut)))
        XCTAssertEqual(pace.delay, 0)
    }

    func testABotOnlyTheListKnowsIsAskedForLessAndLess() {
        var pace = QuickComposeWatchPace()
        var waits: [TimeInterval] = []
        for _ in 0..<6 {
            // The loop stops, the list still has the Bot, and the next loop starts with `delay`.
            XCTAssertFalse(pace.record(.refused(.unknownBot)))
            waits.append(pace.delay)
        }
        XCTAssertEqual(waits, [0.5, 1, 2, 4, 8, 8])
        XCTAssertTrue(pace.record(.snapshot(history([]), presence: [:])))
        XCTAssertEqual(pace.delay, 0)
    }

    func testBannersAreCalmAndDashFree() {
        XCTAssertNil(QuickComposeWatchPace.banner(for: .unchanged))
        XCTAssertNil(QuickComposeWatchPace.banner(for: .snapshot(history([]), presence: nil)))
        for reply in [QuickComposeWatchReply.closed, .refused(.notReady), .refused(.failed("x"))] {
            XCTAssertEqual(QuickComposeWatchPace.banner(for: reply), "Reconnecting")
        }
        XCTAssertEqual(QuickComposeWatchPace.banner(for: .refused(.signedOut)), "Sign in to see this chat")
        for reply in [QuickComposeWatchReply.refused(.signedOut), .refused(.unsupported), .refused(.unknownBot)] {
            let text = QuickComposeWatchPace.banner(for: reply) ?? ""
            XCTAssertFalse(text.isEmpty || text.contains("\u{2014}") || text.contains("\u{2013}"), text)
        }
    }

    // MARK: Message text

    /// The main window hands only these schemes to macOS (`decidePolicyFor` in main.swift).
    func testOnlyWebAndMailLinksInAMessageCanBeOpened() {
        func links(_ text: String) -> [String] { QuickComposePreview.rendered(text).runs.compactMap { $0.link?.absoluteString } }
        XCTAssertEqual(links("[a](https://example.com/x) [b](HTTP://example.com) [c](mailto:a@example.com)"), ["https://example.com/x", "HTTP://example.com", "mailto:a@example.com"])
        for target in ["file:///System/Applications/Calculator.app", "ssh://host", "x-apple.systempreferences:com.apple.preference.security", "javascript:alert(1)", "/etc/passwd", "vscode://file/x"] {
            let shown = QuickComposePreview.rendered("before [**words**](\(target)) after")
            XCTAssertTrue(shown.runs.allSatisfy { $0.link == nil }, target)
            XCTAssertEqual(String(shown.characters), "before words after", target)
        }
        XCTAssertEqual(String(QuickComposePreview.rendered("one\n\ntwo  `x`").characters), "one\n\ntwo  x")
    }
}

final class QuickComposePageTests: XCTestCase {
    func testOriginMatchesBrowserSpelling() {
        for (url, origin) in [("http://127.0.0.1:3780/", "http://127.0.0.1:3780"), ("https://Bot.Example.com:443/", "https://bot.example.com"), ("http://localhost:80/", "http://localhost"),
                              ("https://bot.example.com:8443/", "https://bot.example.com:8443"), ("http://[::1]:3780/", "http://[::1]:3780")] {
            XCTAssertEqual(QuickComposePage.origin(for: URL(string: url)!), origin)
        }
        for url in ["file:///tmp/x", "ftp://bot.example.com/"] { XCTAssertNil(QuickComposePage.origin(for: URL(string: url)!)) }
    }

    /// Opening a Bot in place leans on what the page does for its service worker.
    func testThePageStillOpensALinkItsServiceWorkerSends() throws {
        let page = try repositoryFile("web/src/main.tsx")
        XCTAssertTrue(page.contains("navigator.serviceWorker") && page.contains("message.type !== \"threebot:open-link\""))
        XCTAssertTrue(page.contains("event.ports[0]?.postMessage(openAppLink(message.url))"))
        XCTAssertTrue(QuickComposePage.openScript.hasPrefix("if (location.origin !== origin"))
    }
}

/// One of the repository's files, for what only its text can show here.
extension QuickComposeState {
    /// An answer from a T3 that is done with every whole reply in it, each in a run named like the reply. What
    /// it calls unread is each chat's newest reply.
    @discardableResult
    mutating func apply(history: QuickComposeHistory, presence: [String: QuickComposeActivity]?, epoch: UInt64, reading: QuickComposePlace? = nil,
                        now: ContinuousClock.Instant = .now) -> QuickComposeHistory.Change? {
        let messages = history.messages.map {
            QuickComposeChatMessage(id: $0.id, role: $0.role, text: $0.text, at: $0.at, streaming: $0.streaming, attachments: $0.attachments, run: $0.role == .bot ? $0.id : nil)
        }
        let done = QuickComposeHistory(slug: history.slug, version: history.version, loaded: history.loaded, failed: history.failed, more: history.more,
                                       messages: messages, finished: Set(messages.filter { !$0.streaming }.compactMap(\.run)))
        var news: [String: QuickComposeNews] = [:]
        for (slug, activity) in presence ?? [:] where activity.isUnread {
            let newest = (slug == history.slug ? done : histories[slug])?.messages.last { $0.role == .bot }?.id
            news[slug] = QuickComposeNews(run: newest ?? "unknown", at: "2026-12-21T10:00:00.000Z")
        }
        return apply(history: done, presence: presence, news: news, epoch: epoch, reading: reading, now: now)
    }
}

func repositoryFile(_ path: String) throws -> String {
    let root = (0..<4).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
    let file = root.appendingPathComponent(path)
    try XCTSkipUnless(FileManager.default.fileExists(atPath: file.path), "runs in the repository")
    return try String(contentsOf: file, encoding: .utf8)
}
