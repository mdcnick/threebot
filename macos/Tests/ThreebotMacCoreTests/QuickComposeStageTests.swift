import Foundation
import XCTest
@testable import ThreebotMacCore

/// The Blend's rules: what Bots look like, where they stand, what they do, and where a chat reopens.
final class QuickComposeStageTests: XCTestCase {
    private func bot(_ slug: String, pinned: Bool = false, primary: Bool = false) -> QuickComposeBot {
        QuickComposeBot(slug: slug, name: slug, pinned: pinned, primary: primary)
    }

    private lazy var fleet = QuickComposeBot.ordered([
        bot("oss"), bot("threebot", primary: true), bot("career", pinned: true), bot("bambi"), bot("bench"), bot("school"),
    ])
    private let width = QuickComposeStage.railWidth
    /// About how wide the system font draws Collin's Bots' names, semibold at 12 points (the main Bot's 13).
    private let labels = ["threebot": 58.0, "career": 40, "school": 41, "bench": 38, "bambi": 38, "oss": 26]

    private func stage(_ bots: [QuickComposeBot], labels: [String: Double] = [:]) -> QuickComposeStage {
        QuickComposeStage(bots: bots, labels: labels)
    }

    // MARK: Look

    /// shared/avatar-config.json, the page's own list of shapes, aliases and colors.
    private func avatarConfig() throws -> [String: Any] {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let file = root.appendingPathComponent("shared/avatar-config.json")
        try XCTSkipUnless(FileManager.default.fileExists(atPath: file.path), "runs in the repository")
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    }

    func testShapesAliasesAndColorsMatchThePage() throws {
        let config = try avatarConfig()
        XCTAssertEqual(Set(try XCTUnwrap(config["shapes"] as? [String])), Set(QuickComposeShape.allCases.map(\.rawValue)))
        XCTAssertEqual(try XCTUnwrap(config["shapeAliases"] as? [String: String]), QuickComposeShape.aliases.mapValues(\.rawValue))
        var colors = try XCTUnwrap(config["colors"] as? [String: String])
        for entry in try XCTUnwrap(config["pickerColors"] as? [[String: String]]) { colors[try XCTUnwrap(entry["id"])] = entry["value"] }
        colors["black"] = nil
        XCTAssertEqual(colors.mapValues(QuickComposeColor.parse), QuickComposeColor.named.mapValues { Optional($0) })
    }

    func testLookReadsTheBotsShapeAndColor() {
        let star = QuickComposeLook(shape: "star", color: "green")
        XCTAssertEqual(star.form, .drawn(.star))
        XCTAssertEqual(star.fill(dark: true, seed: "oss"), QuickComposeColor(hex: 0x00C972))
        XCTAssertFalse(star.usesImage)
        XCTAssertEqual(QuickComposeLook(shape: "sparkle", color: "#3fa7d6").form, .drawn(.spark))
        XCTAssertEqual(QuickComposeLook(shape: "sparkle", color: "#3fa7d6").color, QuickComposeColor(hex: 0x3FA7D6))
        XCTAssertEqual(QuickComposeLook(shape: "sphere").form, .drawn(.ball))
        // As the page does it: an unknown shape is a blob, an unknown color teal.
        XCTAssertEqual(QuickComposeLook(shape: "dodecahedron", color: "plaid").form, .drawn(.blob))
        XCTAssertEqual(QuickComposeLook(shape: "dodecahedron", color: "plaid").color, QuickComposeColor.named["teal"])
        XCTAssertEqual(QuickComposeLook().form, .drawn(.blob))
        XCTAssertEqual(QuickComposeLook().fill(dark: true, seed: "oss"), QuickComposeColor.placeholder(seed: "oss"))
    }

    func testThreebotPicturesAndObjectsHaveTheirOwnForms() {
        let threebot = QuickComposeLook(shape: "t3", color: "violet")
        XCTAssertEqual(threebot.form, .nightSky)
        XCTAssertFalse(threebot.usesImage, "drawn here, no fetch")
        XCTAssertEqual(threebot.eyes(on: QuickComposeColor(hex: 0), dark: true), QuickComposeColor(hex: 0xFFFFFF))
        let picture = QuickComposeLook(shape: "star", color: "green", picture: "/api/bots/a/avatar/x.png")
        XCTAssertEqual(picture.form, .picture)
        XCTAssertTrue(picture.usesImage)
        XCTAssertEqual(picture.standIn, .star, "its own shape stands in until the picture is here")
        let object = QuickComposeLook(shape: "object:teapot", color: "blue")
        XCTAssertEqual(object.form, .object)
        XCTAssertTrue(object.usesImage)
        XCTAssertEqual(object.standIn, .ball)
    }

    func testBlackFollowsTheAppearanceAndALiveColorWins() {
        let black = QuickComposeLook(shape: "ball", color: "black")
        XCTAssertEqual(black.fill(dark: false, seed: "x"), QuickComposeColor(hex: 0x000000))
        XCTAssertEqual(black.fill(dark: true, seed: "x"), QuickComposeColor(hex: 0xFFFFFF))
    }

    func testEyesNeverVanishIntoTheBody() {
        var fills = Array(QuickComposeColor.named.values)
        fills += [QuickComposeColor(hex: 0x000000), QuickComposeColor(hex: 0xFFFFFF), QuickComposeColor(hex: 0x29263A), QuickComposeColor(hex: 0xECEAF5)]
        for dark in [true, false] {
            for fill in fills {
                let eyes = QuickComposeLook(shape: "ball").eyes(on: fill, dark: dark)
                XCTAssertGreaterThanOrEqual(eyes.contrast(with: fill), QuickComposeLook.readableEyes, "\(fill) dark \(dark)")
            }
        }
        XCTAssertEqual(QuickComposeLook(shape: "star").eyes(on: QuickComposeColor(hex: 0x00C972), dark: true), QuickComposeLook.darkEyes)
        XCTAssertTrue(QuickComposeLook.needsEdge(QuickComposeColor(hex: 0xF2F2F0), on: QuickComposeTheme.light.header.color))
        XCTAssertFalse(QuickComposeLook.needsEdge(QuickComposeColor(hex: 0x1084FE), on: QuickComposeTheme.light.header.color))
    }

    func testOutlinesMatchThePagesEngine() {
        // Radius at 0, 45 and 270 degrees, from server/character.mts.
        let expected: [QuickComposeShape: (Double, Double, Double)] = [
            .ball: (1.000000000, 1.000000000, 1.000000000),
            .blob: (0.997795616, 0.963967783, 0.916866891),
            .pebble: (1.000000000, 0.948220674, 0.820000000),
            .squircle: (0.900000000, 1.087280500, 0.900000000),
            .tablet: (0.720000000, 0.965244422, 1.000000000),
            .capsule: (0.620000000, 0.811876040, 1.000000000),
            .hex: (1.000000000, 0.911054906, 0.884781847),
            .gem: (1.000000000, 0.742253967, 1.000000000),
            .wedge: (0.644974226, 0.753969696, 1.000000000),
            .drop: (0.880947211, 0.952720617, 1.180000000),
            .cloud: (0.992893525, 0.972640565, 0.872609241),
            .flower: (0.740000000, 0.870000000, 1.000000000),
            .clover: (1.000000000, 0.700000000, 1.000000000),
            .star: (0.762450479, 0.925581628, 1.000000000),
            .spark: (1.000000000, 0.540000000, 1.000000000),
            .heart: (0.773616410, 0.744012710, 0.600000000),
            .dome: (0.980000000, 1.100944301, 0.980000000),
        ]
        XCTAssertEqual(expected.count, QuickComposeShape.allCases.count)
        for (shape, radius) in expected {
            XCTAssertEqual(shape.radius(at: 0), radius.0, accuracy: 1e-6, shape.rawValue)
            XCTAssertEqual(shape.radius(at: Double.pi / 4), radius.1, accuracy: 1e-6, shape.rawValue)
            XCTAssertEqual(shape.radius(at: 1.5 * Double.pi), radius.2, accuracy: 1e-6, shape.rawValue)
            XCTAssertEqual(shape.outline.count, 96)
            XCTAssertTrue(shape.outline.allSatisfy { $0.x.isFinite && $0.y.isFinite }, shape.rawValue)
            XCTAssertGreaterThan(shape.foot, 0.3, shape.rawValue)
            XCTAssertLessThan(shape.head, -0.3, shape.rawValue)
        }
    }

    // MARK: Ground line

    func testTheMainBotLeadsThenThePinnedThenTheRest() {
        let stage = stage(fleet, labels: labels)
        XCTAssertEqual(stage.slots.map(\.slug), ["threebot", "career", "oss", "bambi", "bench", "school"])
        XCTAssertEqual(stage.slots.map(\.face), [70, 64, 46, 46, 46, 46])
        XCTAssertEqual(stage.slots.map(\.isFeatured), [true, false, false, false, false, false])
        XCTAssertEqual(stage.slots.map(\.hasDivider), [false, false, true, false, false, false], "after the main and pinned Bots")
        XCTAssertFalse(stage.scrolls, "Collin's six fit without scrolling")
        XCTAssertGreaterThanOrEqual(stage.leading, QuickComposeStage.margin)
        for (left, right) in zip(stage.slots, stage.slots.dropFirst()) {
            XCTAssertGreaterThanOrEqual(right.center - left.center, (left.width + right.width) / 2 - 0.001)
        }
    }

    func testEveryBotIsLargerThanBefore() {
        // v2.3 drew pinned Bots 62 points wide and the rest, the main one included, 40.
        XCTAssertGreaterThan(QuickComposeStage.pinnedFace, 62)
        XCTAssertGreaterThan(QuickComposeStage.regularFace, 40)
        XCTAssertGreaterThan(QuickComposeStage.mainFace, QuickComposeStage.pinnedFace)
        XCTAssertGreaterThan(QuickComposeStage.pinnedFace, QuickComposeStage.regularFace)
    }

    func testNoBotIsEverUnderTheCornerButtons() {
        let corner = QuickComposeStage.popoverWidth - QuickComposeStage.cornerInset - QuickComposeStage.cornerButton
        XCTAssertLessThan(QuickComposeStage.railWidth, corner, "the row ends before them")
        for count in 1...14 {
            let bots = QuickComposeBot.ordered((0..<count).map { bot("b\($0)", pinned: $0 % 3 == 1, primary: $0 == 0) })
            let stage = stage(bots), last = stage.slots[count - 1]
            XCTAssertLessThanOrEqual(last.center + last.width / 2, stage.contentWidth - QuickComposeStage.margin + 0.001, "\(count) Bots")
            XCTAssertGreaterThanOrEqual(stage.leading, QuickComposeStage.margin - 0.001)
            if !stage.scrolls { XCTAssertLessThanOrEqual(last.center + last.pillWidth / 2, corner) }
        }
        // The two buttons fit beside the Bots.
        XCTAssertLessThan(QuickComposeStage.cornerInset + 2 * QuickComposeStage.cornerButton + 2, QuickComposeStage.rowHeight)
    }

    func testAFewBotsStandInThePopoversMiddle() {
        let stage = stage([bot("a", primary: true), bot("b")])
        let last = stage.slots[1]
        XCTAssertEqual(stage.leading, QuickComposeStage.popoverWidth - (last.center + last.width / 2), accuracy: 0.001)
    }

    func testARowThatScrollsFadesWhereThereAreMoreBots() {
        let many = stage((0..<14).map { bot("b\($0)") }), few = stage([bot("a"), bot("b")])
        let end = many.width - many.contentWidth
        XCTAssertTrue(many.fades(scroll: 0) == (false, true))
        XCTAssertTrue(many.fades(scroll: end / 2) == (true, true))
        XCTAssertTrue(many.fades(scroll: end) == (true, false))
        XCTAssertTrue(few.fades(scroll: 0) == (false, false), "nothing beyond a row that fits")
    }

    func testEveryNameFitsItsSlotHoweverManyBotsThereAre() {
        let names = ["threebot", "career", "school", "bench", "bambi", "oss"]
        let crowd = names.map { bot($0, pinned: true) } + (0..<8).map { bot("b\($0)") }
        for bots in [fleet, names.map { bot($0, pinned: true) }, QuickComposeBot.ordered(crowd)] {
            for slot in stage(bots, labels: labels).slots {
                // The view gives the name the capsule less 6 points.
                XCTAssertGreaterThanOrEqual(slot.pillWidth - 6, labels[slot.slug] ?? 0, slot.slug)
            }
        }
        let long = stage([bot("a"), bot("long")], labels: ["a": 10, "long": 400]).slots
        XCTAssertEqual(long.map(\.pillWidth), [58, QuickComposeStage.longestLabel + 12], "only a very long name is ever cut")
    }

    func testTheSelectedCapsuleIsSnugAndLeavesRoomForHops() {
        for slot in stage(fleet, labels: labels).slots {
            let label = labels[slot.slug]!
            XCTAssertEqual(slot.pillWidth, max(slot.face, label) + 12, "6 points beside the wider of face and name")
            XCTAssertEqual(slot.pillTop, QuickComposeStage.ground - slot.face - 6, "6 points over the face, whatever its size")
            XCTAssertEqual(slot.pillTop + slot.pillHeight, 117, "and 6 under the name, the same line for every Bot")
            XCTAssertLessThan(slot.pillTop + slot.pillHeight, QuickComposeStage.rowHeight - QuickComposeStage.caretHeight, "clear of the chat's caret")
            XCTAssertGreaterThan(slot.width, slot.pillWidth, "neighbors' capsules never touch")
        }
    }

    func testTheMainBotHasRoomUnderThePopoversEdge() {
        let main = stage(fleet, labels: labels).slots[0]
        XCTAssertEqual(main.face, 70, "as large as ever")
        XCTAssertEqual(QuickComposeStage.ground - main.face, 22, "its face at rest, 14 in v2.6")
        XCTAssertEqual(main.pillTop, 16, "the capsule around it, 8 in v2.6")
        XCTAssertGreaterThanOrEqual(main.headroom(), 14, "chosen, under the pointer and working, all at once")
        // The numbers are the view's: 4 percent larger, 2 points up, and the largest rhythm there is.
        XCTAssertEqual(main.headroom(), 92 - 70 * 1.04 * 1.03 - 2, accuracy: 0.001)
        for activity in QuickComposeActivity.allCases {
            XCTAssertLessThanOrEqual(living(activity).rhythm?.stretch ?? 0, QuickComposeLiving.fullStretch, "\(activity)")
        }
    }

    /// Whatever shape it has, wherever it stands, and whatever it does.
    func testNoHeadIsCutOffAtTheTop() {
        for shape in QuickComposeShape.allCases {
            for slot in stage(fleet, labels: labels).slots {
                let head = (1 + shape.head) * slot.face / 2 + (1 - shape.foot) * slot.face / 2
                XCTAssertGreaterThanOrEqual(slot.headroom(head: head), QuickComposeStage.clearance, "\(shape) \(slot.slug)")
                XCTAssertGreaterThanOrEqual(slot.pillTop, QuickComposeStage.clearance, slot.slug)
            }
        }
    }

    func testAHopNeverLeavesThePopover() {
        for shape in QuickComposeShape.allCases {
            for slot in stage(fleet, labels: labels).slots {
                // As the view has it: a tall shape's head starts above the face's frame.
                let head = (1 + shape.head) * slot.face / 2 + (1 - shape.foot) * slot.face / 2
                let hop = slot.hop(head: head), top = QuickComposeStage.ground - (slot.face - head) * 1.08 - hop
                XCTAssertGreaterThanOrEqual(hop, 0, shape.rawValue)
                XCTAssertGreaterThanOrEqual(top, QuickComposeStage.clearance - 0.001, "\(shape) \(slot.slug)")
            }
        }
        let slots = stage(fleet, labels: labels).slots
        XCTAssertGreaterThan(slots[0].hop(), 8.4, "the largest Bot hops higher than it did against the edge")
        XCTAssertEqual(slots[5].hop(), 46 * 0.2, accuracy: 0.001)
    }

    func testTheDividerNeedsBotsOnBothSides() {
        func dividers(_ bots: [QuickComposeBot]) -> [String] {
            stage(QuickComposeBot.ordered(bots)).slots.filter(\.hasDivider).map(\.slug)
        }
        XCTAssertEqual(dividers([bot("a"), bot("main", primary: true), bot("b")]), ["a"], "the main Bot counts as the front, pinned or not")
        XCTAssertEqual(dividers([bot("a"), bot("main", pinned: true, primary: true)]), ["a"])
        XCTAssertEqual(dividers([bot("a", pinned: true), bot("main", primary: true)]), [], "nobody after the pinned ones")
        XCTAssertEqual(dividers([bot("main", primary: true)]), [], "only the main Bot")
        XCTAssertEqual(dividers([bot("a"), bot("b")]), [], "nobody before the rest")
        XCTAssertEqual(dividers([bot("a"), bot("b", pinned: true), bot("c", pinned: true), bot("d")]), ["a"], "one line, however many Bots")
        // Without one, its room goes too.
        let plain = stage([bot("a"), bot("b")]).slots
        XCTAssertEqual(plain[1].center - plain[0].center, plain[0].width, accuracy: 0.001)
        let parted = stage([bot("a", pinned: true), bot("b")]).slots
        XCTAssertEqual(parted[1].center - parted[0].center, (parted[0].width + parted[1].width) / 2 + QuickComposeStage.dividerWidth, accuracy: 0.001)
    }

    func testOnlyTheMainBotIsFeatured() {
        let stage = stage(QuickComposeBot.ordered([bot("a", pinned: true), bot("main", primary: true), bot("b")]))
        XCTAssertEqual(stage.slots.filter(\.isFeatured).map(\.slug), ["main"])
        XCTAssertEqual(stage.slots.first?.slug, "main")
        XCTAssertFalse(self.stage([bot("a", pinned: true), bot("b")]).slots.contains { $0.isFeatured }, "an older server names no main Bot")
        XCTAssertEqual([bot("m", pinned: true, primary: true), bot("p", pinned: true), bot("r")].map(\.tier), [.main, .pinned, .regular])
    }

    func testWhereThePopoverOpensIsAsBefore() {
        let unpinned = QuickComposeBot.ordered([bot("a"), bot("main", primary: true), bot("b")])
        XCTAssertEqual(QuickComposeSelection.preferred(unpinned), "main")
        XCTAssertEqual(QuickComposeSelection.preferred(fleet), "career", "a pinned Bot comes before a main one that is not pinned")
        XCTAssertEqual(QuickComposeSelection.preferred([bot("a"), bot("b")]), "a")
    }

    func testARowThatDoesNotFitScrollsAndNeverShrinks() {
        let six = stage((0..<7).map { bot("p\($0)", pinned: true) })
        XCTAssertGreaterThan(six.contentWidth, width)
        XCTAssertEqual(six.leading, QuickComposeStage.margin, accuracy: 0.001)
        XCTAssertEqual(Set(six.slots.map(\.face)), [QuickComposeStage.pinnedFace])
        XCTAssertFalse(six.slots.contains { $0.hasDivider }, "nothing to divide")
        let many = stage((0..<14).map { bot("b\($0)", pinned: $0 < 3) }), last = many.slots[13]
        XCTAssertEqual(many.contentWidth - (last.center + last.width / 2), QuickComposeStage.margin, accuracy: 0.001)
        XCTAssertFalse(stage([bot("a"), bot("b")]).slots.contains { $0.hasDivider })
        XCTAssertTrue(stage([]).slots.isEmpty)
    }

    func testCaretPointsAtTheSelectedBotThroughSwitchesAndScrolling() {
        let stage = stage((0..<14).map { bot("b\($0)") }, labels: ["b1": 60, "b2": 12])
        let first = stage.center(of: "b1")!, second = stage.center(of: "b4")!
        XCTAssertEqual(QuickComposeStage.caret(center: first, scroll: 0, width: width), first)
        XCTAssertEqual(QuickComposeStage.caret(center: second, scroll: -40, width: width), second - 40, "a scrolled row carries the caret along")
        XCTAssertEqual(QuickComposeStage.caret(center: first, scroll: -300, width: width), QuickComposeStage.caretMargin, "it waits at the edge")
        XCTAssertEqual(QuickComposeStage.caret(center: stage.center(of: "b13")!, scroll: 0, width: width), width - QuickComposeStage.caretMargin)
        XCTAssertNil(stage.center(of: nil))
        XCTAssertNil(stage.center(of: "stranger"), "no Bot, no caret")
        XCTAssertEqual(stage.travel(from: "b1", to: "b4"), 1)
        XCTAssertEqual(stage.travel(from: "b4", to: "b1"), -1)
        XCTAssertEqual(stage.travel(from: "b1", to: "b1"), 0)
        XCTAssertEqual(stage.travel(from: nil, to: "b1"), 0)
    }

    func testTheCaretStandsUnderTheMiddleOfTheCapsule() {
        let stage = stage(fleet, labels: labels)
        for slot in stage.slots {
            let left = slot.center - slot.width / 2 + (slot.width - slot.pillWidth) / 2
            XCTAssertEqual(QuickComposeStage.caret(center: stage.center(of: slot.slug)!, scroll: 0, width: width), left + slot.pillWidth / 2, accuracy: 0.001)
        }
    }

    // MARK: From one Bot to a dozen

    /// A main Bot, `pinned` pinned ones and regular ones up to `count`, with names of several widths.
    private func crew(_ count: Int, pinned: Int = 0) -> QuickComposeStage {
        let bots = QuickComposeBot.ordered((0..<count).map { bot("b\($0)", pinned: (1...max(pinned, 1)).contains($0) && pinned > 0, primary: $0 == 0) })
        return stage(bots, labels: Dictionary(uniqueKeysWithValues: bots.enumerated().map { ($1.slug, [58.0, 40, 33, 71, 26, 48][$0 % 6]) }))
    }

    func testOneMainBotStandsAloneInThePopoversMiddle() {
        for name in [20.0, 58, 400] {
            let alone = stage([bot("main", primary: true)], labels: ["main": name])
            XCTAssertEqual(alone.slots.count, 1)
            XCTAssertEqual(alone.slots[0].center, QuickComposeStage.popoverWidth / 2, accuracy: 0.001)
            XCTAssertEqual(alone.caret(of: "main", scroll: 0)!, QuickComposeStage.popoverWidth / 2, accuracy: 0.001)
            XCTAssertTrue(alone.slots[0].isFeatured)
            XCTAssertFalse(alone.slots[0].hasDivider)
            XCTAssertFalse(alone.scrolls)
            XCTAssertFalse(alone.keepsMain, "nobody to keep it from")
            XCTAssertEqual(alone.rail.count, 1)
            XCTAssertTrue(alone.fades(scroll: 0) == (false, false))
        }
        // Not even in a row too short for it is it kept from nobody.
        let tight = QuickComposeStage(bots: [bot("main", primary: true)], labels: [:], width: 60)
        XCTAssertFalse(tight.keepsMain || tight.slots[0].hasDivider)
        XCTAssertEqual(tight.rail.count, 1)
    }

    func testTwoToSixBotsAreOneCenteredRow() {
        for (count, pinned) in [(2, 0), (3, 0), (4, 0), (5, 0), (2, 1), (4, 1), (5, 1), (4, 2)] {
            let mode = "\(count) Bots, \(pinned) pinned", few = crew(count, pinned: pinned)
            XCTAssertFalse(few.scrolls || few.keepsMain, mode)
            XCTAssertEqual([few.railStart, few.contentWidth, few.railContentWidth], [0, width, width], mode)
            XCTAssertEqual(few.rail, few.slots[...], mode)
            XCTAssertEqual(few.slots.filter(\.hasDivider).map(\.slug), count > pinned + 1 ? ["b\(pinned + 1)"] : [], mode)
            // Side by side, with the line's room before its Bot, and in the popover's middle as far as the corner allows.
            var x = few.leading
            for slot in few.slots {
                x += slot.hasDivider ? QuickComposeStage.dividerWidth : 0
                XCTAssertEqual(slot.center, x + slot.width / 2, accuracy: 0.001, mode)
                XCTAssertEqual(few.caret(of: slot.slug, scroll: 0)!, slot.center, accuracy: 0.001, mode)
                x += slot.width
            }
            let used = x - few.leading
            XCTAssertEqual(few.leading, min((QuickComposeStage.popoverWidth - used) / 2, width - QuickComposeStage.margin - used), accuracy: 0.001, mode)
        }
        // Collin's six, to the point.
        let six = stage(fleet, labels: labels)
        XCTAssertFalse(six.scrolls || six.keepsMain)
        XCTAssertEqual(six.leading, width - QuickComposeStage.margin - 427, accuracy: 0.001)
        XCTAssertEqual(six.slots.filter(\.hasDivider).map(\.slug), ["oss"])
    }

    func testWithMoreBotsTheMainOneStaysAndTheOthersScroll() {
        for count in 7...12 {
            for pinned in [0, 1, 3, count - 1] {
                let mode = "\(count) Bots, \(pinned) pinned", many = crew(count, pinned: pinned), main = many.slots[0]
                XCTAssertTrue(many.scrolls && many.keepsMain, mode)
                XCTAssertEqual(main.slug, "b0", mode)
                XCTAssertEqual(main.center - main.width / 2, QuickComposeStage.margin, accuracy: 0.001, mode)
                XCTAssertEqual(many.railStart, QuickComposeStage.margin + main.width + QuickComposeStage.dividerWidth, accuracy: 0.001, mode)
                XCTAssertEqual(many.rail.map(\.slug), many.slots.dropFirst().map(\.slug), mode)
                XCTAssertEqual(many.slots.filter(\.hasDivider).map(\.slug), ["b1"], "one line, never a second one after the pinned Bots: \(mode)")
                // The others follow each other from the line on, at their full width.
                var x = many.railStart
                for slot in many.rail {
                    XCTAssertEqual(slot.center, x + slot.width / 2, accuracy: 0.001, mode)
                    XCTAssertGreaterThanOrEqual(slot.width, slot.face + 16, mode)
                    x += slot.width
                }
                XCTAssertEqual(many.railStart + many.railContentWidth, x + QuickComposeStage.margin, accuracy: 0.001, mode)
                let view = many.width - many.railStart, end = view - many.railContentWidth
                XCTAssertGreaterThan(view, 200, "room for a few of them beside it: \(mode)")
                XCTAssertLessThan(end, 0, "there is something to scroll: \(mode)")
                XCTAssertTrue(many.fades(scroll: 0) == (false, true), mode)
                XCTAssertTrue(many.fades(scroll: end / 2) == (true, true), mode)
                XCTAssertTrue(many.fades(scroll: end) == (true, false), mode)
            }
        }
    }

    func testOnlyAMainBotStaysAndOnlyWhereTheRowIsTooLong() {
        let nobody = stage((0..<9).map { bot("b\($0)", pinned: $0 < 2) })
        XCTAssertTrue(nobody.scrolls)
        XCTAssertFalse(nobody.keepsMain, "an older server names no main Bot")
        XCTAssertEqual(nobody.railContentWidth, nobody.contentWidth)
        XCTAssertEqual(nobody.slots.filter(\.hasDivider).map(\.slug), ["b2"])
        // It is the room that decides, not the number: few long names scroll as well, at the very point they stop fitting.
        func five(_ name: Double) -> QuickComposeStage {
            stage([bot("m", primary: true)] + (0..<4).map { bot("b\($0)") }, labels: Dictionary(uniqueKeysWithValues: (0..<4).map { ("b\($0)", name) }))
        }
        XCTAssertFalse(five(66).keepsMain)
        XCTAssertTrue(five(67).keepsMain)
        XCTAssertEqual(five(67).slots.map(\.width), [86, 83, 83, 83, 83], "never squeezed")
    }

    func testTheCaretStaysUnderAMainBotThatStays() {
        for count in 7...12 {
            let many = crew(count, pinned: 2), main = many.slots[0], end = many.width - many.contentWidth
            for step in 0...20 {
                let scroll = end * Double(step) / 20
                XCTAssertEqual(many.caret(of: "b0", scroll: scroll)!, main.center, accuracy: 0.001, "\(count) Bots at \(scroll)")
                for slot in many.rail {
                    let mode = "\(slot.slug) of \(count) at \(scroll)", caret = many.caret(of: slot.slug, scroll: scroll)!
                    // Its whole width between the line and the corner buttons.
                    XCTAssertGreaterThanOrEqual(caret - QuickComposeStage.caretHalfWidth, many.railStart - 0.001, mode)
                    XCTAssertLessThanOrEqual(caret + QuickComposeStage.caretHalfWidth, many.width, mode)
                    let x = slot.center + scroll
                    if x - 14 >= many.railStart, x <= many.width - QuickComposeStage.caretMargin { XCTAssertEqual(caret, x, accuracy: 0.001, mode) }
                }
            }
            // Out of view on either side it waits there.
            XCTAssertEqual(many.caret(of: "b1", scroll: end)!, many.railStart + 14, accuracy: 0.001)
            XCTAssertEqual(many.caret(of: "b\(count - 1)", scroll: 0)!, many.width - QuickComposeStage.caretMargin, accuracy: 0.001)
            // At rest the first and at the end the last of them has it right under itself.
            XCTAssertEqual(many.caret(of: "b1", scroll: 0)!, many.slots[1].center, accuracy: 0.001)
            XCTAssertEqual(many.caret(of: "b\(count - 1)", scroll: end)!, many.slots[count - 1].center + end, accuracy: 0.001)
            XCTAssertNil(many.caret(of: nil, scroll: 0))
            XCTAssertNil(many.caret(of: "stranger", scroll: 0))
        }
    }

    /// The view animates `center` and `follow` together, with the scrolling as it is.
    func testTheCaretGlidesBetweenTheMainBotAndTheOthersWithoutAJump() {
        let many = crew(10), main = many.slots[0], other = many.slots[6], scroll = many.width - many.contentWidth
        XCTAssertEqual([many.follow("b0"), many.follow("b6"), many.follow(nil), crew(4).follow("b0")], [0, 1, 1, 1])
        let steps = (0...100).map { step -> Double in
            let way = Double(step) / 100
            return QuickComposeStage.caret(center: main.center + (other.center - main.center) * way, scroll: scroll, follow: way, railStart: many.railStart)
        }
        XCTAssertEqual(steps[0], many.caret(of: "b0", scroll: scroll)!, accuracy: 0.001)
        XCTAssertEqual(steps[100], many.caret(of: "b6", scroll: scroll)!, accuracy: 0.001)
        for (from, to) in zip(steps, steps.dropFirst()) {
            XCTAssertGreaterThanOrEqual(to, from - 0.001)
            XCTAssertLessThan(to - from, 8)
        }
    }

    // MARK: Composer and menu bar icon

    /// The fill, the ring and the glass all take the pill's bounds and this radius.
    func testThePillIsACapsuleAroundOneLineAndKeepsItsCorners() {
        let one = QuickComposeComposer.pill(QuickComposeComposer.row)
        XCTAssertEqual(one, 44)
        XCTAssertEqual(QuickComposeComposer.radius, one / 2, "half circles at its ends, with no flat part above or below them")
        for lines in 1...8 {
            let box = QuickComposeComposer.height(used: 17 * Double(lines), line: 17), pill = QuickComposeComposer.pill(box)
            XCTAssertGreaterThanOrEqual(pill, 2 * QuickComposeComposer.radius, "the corners never run into each other")
            // The buttons stand `padding` over the pill's bottom, the first line as far under its top.
            let button = pill - QuickComposeComposer.padding - QuickComposeComposer.row / 2
            XCTAssertEqual(pill - button, 22, accuracy: 0.001)
            XCTAssertEqual(QuickComposeComposer.padding + QuickComposeComposer.inset(line: 17) + 17.0 / 2, 22, accuracy: 0.001)
            if lines == 1 { XCTAssertEqual(button, 22, accuracy: 0.001) }
            XCTAssertEqual(QuickComposeComposer.room(box), pill + QuickComposeComposer.margin + QuickComposeComposer.gap)
        }
    }

    func testOnlyTheGlassIsTintedAndNothingIsPaintedInIt() {
        for dark in [true, false] {
            for surface in [QuickComposeSurface.glass, .material, .solid] {
                let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: surface == .solid, liquidGlass: surface == .glass)
                let rest = QuickComposePill(surface: surface, focused: false, theme: theme), typing = QuickComposePill(surface: surface, focused: true, theme: theme)
                XCTAssertEqual(typing.edge, theme.focus)
                for pill in [rest, typing] {
                    XCTAssertEqual(pill.tint, surface == .glass ? theme.editor : QuickComposePill.clear)
                    XCTAssertEqual(pill.fill, surface == .glass ? QuickComposePill.clear : theme.editor, "one body, never two that have to match")
                }
                XCTAssertEqual(rest.edge, surface == .glass ? QuickComposePill.clear : theme.hairline)
                if surface == .solid { XCTAssertEqual([rest.fill.alpha, rest.edge.alpha], [1, 1]) }
            }
            XCTAssertEqual(QuickComposePill.clear.alpha, 0)
        }
        XCTAssertEqual([true, false].map(QuickComposePill.edgeWidth), [1.5, 1])
    }

    /// How strongly macOS tints its glass is its own affair, so the words, Send and the ring read without it too.
    func testTheComposerReadsOnGlassWithNoTintAtAll() {
        for dark in [true, false] {
            let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: false, liquidGlass: true)
            for surface in backdrops(dark: dark).flatMap({ [$0, theme.body.flattened(over: $0).color] }) {
                for ink in [theme.text, theme.secondary, theme.send] { XCTAssertGreaterThanOrEqual(ink.color.contrast(with: surface), 4.5, "dark \(dark)") }
                XCTAssertGreaterThanOrEqual(theme.focus.color.contrast(with: surface), 3, "dark \(dark)")
                XCTAssertGreaterThanOrEqual(theme.send.color.contrast(with: theme.editor.flattened(over: surface).color), 5.2, "dark \(dark)")
            }
        }
    }

    /// The Bots and the chat are laid out once at the height nothing outgrows, so no slide ever resizes them.
    func testThePopoverIsNeverHigherThanWhatIsLaidOutInIt() {
        for available in [0.0, 200, 300, 444, 664, 900, 4_000, .infinity] {
            for expanded in [true, false] {
                for lines in [1.0, 3, 40] {
                    for notice in [0.0, 38, 52] {
                        let fit = layout(expanded: expanded, available: available, lines: lines, notice: notice)
                        XCTAssertLessThanOrEqual(fit.height, QuickComposeLayout.openHeight)
                        XCTAssertLessThanOrEqual(QuickComposeStage.rowHeight + QuickComposeLayout.barHeight + fit.chatHeight, QuickComposeLayout.openHeight)
                    }
                }
            }
        }
    }

    func testTheComposersButtonsAndFirstLineShareOneMiddle() {
        for line in [16.0, 17, 18.5] {
            let inset = QuickComposeComposer.inset(line: line)
            XCTAssertEqual(inset + line / 2, QuickComposeComposer.row / 2, "the line's middle is the buttons' middle")
            XCTAssertEqual(QuickComposeComposer.height(used: line, line: line), QuickComposeComposer.row)
            XCTAssertEqual(QuickComposeComposer.height(used: 0, line: line), QuickComposeComposer.row, "an empty draft is one line high")
            // Wrapped, the row grows upward and its last line stays beside the buttons.
            let three = QuickComposeComposer.height(used: 3 * line, line: line)
            XCTAssertEqual(three - inset - line / 2, three - QuickComposeComposer.row / 2)
            XCTAssertGreaterThanOrEqual(three, 3 * line + 2 * inset)
            XCTAssertEqual(QuickComposeComposer.height(used: 40 * line, line: line), 120)
        }
    }

    func testTheMenuBarIconIsAHeadWithTwoEyesCutOut() {
        let head = QuickComposeMenuBarIcon.head, eyes = QuickComposeMenuBarIcon.eyes, size = QuickComposeMenuBarIcon.size
        XCTAssertEqual(size, 18)
        XCTAssertEqual([head.width, head.height], [15, 14])
        XCTAssertEqual([head.x + head.width / 2, head.y + head.height / 2], [size / 2, size / 2], "centered")
        XCTAssertEqual(eyes.count, 2)
        for eye in eyes {
            XCTAssertGreaterThan(eye.height, eye.width)
            XCTAssertEqual(eye.radius, eye.width / 2, "a capsule")
            // Well inside the head: even-odd turns it into a hole.
            XCTAssertGreaterThan(eye.x, head.x + 2)
            XCTAssertLessThan(eye.x + eye.width, head.x + head.width - 2)
            XCTAssertGreaterThan(eye.y, head.y + 2)
            XCTAssertLessThan(eye.y + eye.height, head.y + head.height - 2)
        }
        XCTAssertEqual(eyes[0].x + eyes[0].width - size / 2, size / 2 - eyes[1].x, "alike on both sides")
        XCTAssertGreaterThan(eyes[1].x - (eyes[0].x + eyes[0].width), 2, "apart enough to tell on a plain display")
    }

    // MARK: Popover height and chat drawer

    private func layout(expanded: Bool, available: Double = 1_000, lines: Double = 1, notice: Double = 0) -> QuickComposeLayout {
        QuickComposeLayout(expanded: expanded, available: available, composer: QuickComposeComposer.height(used: 17 * lines, line: 17), notice: notice)
    }

    func testClosedThePopoverIsOnlyTheBotsAndTheComposer() {
        let closed = layout(expanded: false)
        XCTAssertEqual(closed.height, 216)
        XCTAssertEqual(closed.height, QuickComposeStage.rowHeight + QuickComposeLayout.barHeight + QuickComposeComposer.room(QuickComposeComposer.row))
        XCTAssertLessThan(QuickComposeLayout.barHeight, 44 * 0.6, "a slim line where v2.3 had a 44 point one")
    }

    func testClosedThePopoverGrowsWithTheDraft() {
        var last = layout(expanded: false).height
        for lines in 2...6 {
            let next = layout(expanded: false, lines: Double(lines)).height
            XCTAssertEqual(next - last, 17, "\(lines) lines")
            last = next
        }
        XCTAssertEqual(layout(expanded: false, lines: 40).height, 216 - 28 + 120, "up to the composer's own limit, where it scrolls")
    }

    func testClosedThePopoverMakesRoomForANotice() {
        let notice = QuickComposeLayout.noticeHeight(text: 200, room: 300)
        XCTAssertEqual(layout(expanded: false, notice: notice).height, 216 + notice)
        XCTAssertGreaterThan(QuickComposeLayout.noticeHeight(text: 301, room: 300), notice, "two lines")
        XCTAssertEqual(layout(expanded: false, lines: 40, notice: 52).height, 360, "the tallest it gets")
        // The open chat has the notice float over it instead.
        XCTAssertEqual(layout(expanded: true, notice: notice), layout(expanded: true))
    }

    func testOpenThePopoverGivesWayOnShortScreens() {
        XCTAssertEqual(layout(expanded: true).height, 640)
        XCTAssertEqual(layout(expanded: true, available: 600).height, 576)
        XCTAssertEqual(layout(expanded: true, available: 444).height, 420, "at least that wherever it fits")
        XCTAssertEqual(layout(expanded: true, available: .infinity).height, 640)
        for available in [500.0, 700, 1_400] {
            XCTAssertLessThanOrEqual(layout(expanded: true, available: available).height, available - 24)
            XCTAssertLessThan(layout(expanded: false, available: available).height, available - 24)
        }
    }

    func testNothingInThePopoverOverlapsOnAnyScreen() {
        let top = QuickComposeStage.rowHeight + QuickComposeLayout.barHeight
        for available in stride(from: 250.0, through: 1_200, by: 1) {
            for lines in [1.0, 2, 3, 40] {
                for wanted in [0.0, 38, 52] {
                    for expanded in [true, false] {
                        let fit = layout(expanded: expanded, available: available, lines: lines, notice: wanted)
                        let mode = "\(available), \(lines) lines, notice \(wanted), open \(expanded)"
                        // 24 points free below it, less only where the smallest popover needs them, and never under 16.
                        XCTAssertLessThanOrEqual(fit.height, available >= 258 ? available - 24 : min(available - 16, 234), mode)
                        // From the top the Bots, the line under them, then the notice or the chat; the composer stands on the bottom.
                        let composerTop = fit.height - QuickComposeComposer.room(fit.composer)
                        XCTAssertEqual(top + (expanded ? fit.chatHeight : fit.notice), composerTop, accuracy: 0.001, mode)
                        XCTAssertGreaterThanOrEqual(fit.composer, QuickComposeComposer.row, mode)
                        XCTAssertLessThanOrEqual(fit.notice, wanted, mode)
                        // One that is said has at least a line to be read on.
                        if !expanded, wanted > 0 { XCTAssertGreaterThanOrEqual(fit.notice, 18, mode) }
                        // Over the end of an open chat it stays inside that chat.
                        if expanded { XCTAssertLessThanOrEqual(QuickComposeLayout.floatingRoom(chat: fit.chatHeight), fit.chatHeight, mode) }
                    }
                }
            }
        }
    }

    func testOnlyTheShortestScreensLeaveLessRoomBelowThePopover() {
        XCTAssertEqual([0.0, 10, 232, 250, 258, 259, 300, 1_000].map(QuickComposeLayout.budget), [0, 0, 216, 234, 234, 235, 276, 976])
        XCTAssertEqual(QuickComposeLayout.budget(available: .infinity), .infinity)
        var last = 0.0
        for available in stride(from: 0.0, through: 400, by: 0.5) {
            let budget = QuickComposeLayout.budget(available: available)
            XCTAssertGreaterThanOrEqual(budget, last, "\(available)")
            XCTAssertLessThanOrEqual(budget, max(available - 16, 0), "\(available)")
            last = budget
        }
    }

    func testANoticeIsDrawnToFitTheRoomItGot() {
        // On 250 points: 234 for the popover, 216 without a notice.
        let shortest = layout(expanded: false, available: 250, lines: 40, notice: 52)
        XCTAssertEqual([shortest.height, shortest.notice, shortest.composer], [234, 18, 28])
        XCTAssertEqual(layout(expanded: false, available: 278, notice: 52).notice, 38, "one line of the two, in its pill")
        XCTAssertEqual(layout(expanded: false, available: 292, notice: 52).notice, 52)
        XCTAssertEqual(layout(expanded: true, notice: 52).notice, 0)
        for (height, lines, pill) in [(18.0, 1, false), (37, 1, false), (38, 1, true), (51, 1, true), (52, 2, true)] {
            let style = QuickComposeLayout.noticeStyle(height: height)
            XCTAssertEqual(style.lines, lines, "\(height)")
            XCTAssertEqual(style.pill, pill, "\(height)")
        }
        // Even shorter, it shrinks to nothing before it would lie on the composer.
        for available in stride(from: 232.0, through: 250, by: 1) {
            let fit = layout(expanded: false, available: available, notice: 52)
            XCTAssertEqual(216 + fit.notice, fit.height, "\(available)")
        }
    }

    func testAVeryShortScreenLimitsTheComposerInstead() {
        let open = layout(expanded: true, available: 300, lines: 40), closed = layout(expanded: false, available: 300, lines: 40, notice: 52)
        XCTAssertEqual([open.height, open.chatHeight, open.composer], [276, 60, 28])
        XCTAssertEqual([closed.height, closed.composer], [276, 36])
        XCTAssertEqual(layout(expanded: false, available: 300).height, 216, "a short draft is as small as ever")
        XCTAssertEqual(layout(expanded: true, available: 0).height, 0)
        // With room for it the draft gets all it asks for.
        for expanded in [true, false] { XCTAssertEqual(layout(expanded: expanded, available: 444, lines: 40, notice: 52).composer, 120) }
    }

    func testTheChatGivesWayToTheComposerAndIsLaidOutBeforeItOpens() {
        for lines in [1.0, 3, 40] {
            for available in [300.0, 600, 1_000] {
                let open = layout(expanded: true, available: available, lines: lines), closed = layout(expanded: false, available: available, lines: lines, notice: 38)
                XCTAssertEqual(open.chatHeight, closed.chatHeight, "opening moves nothing in the chat")
                let composer = QuickComposeComposer.room(open.composer)
                XCTAssertEqual(QuickComposeStage.rowHeight + QuickComposeLayout.barHeight + open.chatHeight + composer, open.height)
                XCTAssertGreaterThanOrEqual(open.chatHeight, available == 300 ? 60 : 100)
            }
        }
    }

    func testTheDrawersButtonSaysWhatIsBehindIt() {
        var drawer = QuickComposeDrawer()
        XCTAssertFalse(drawer.expanded, "closed to begin with")
        XCTAssertEqual(drawer.title(unread: false), "Recent chat")
        XCTAssertFalse(drawer.hasNews(unread: false))
        XCTAssertEqual(drawer.title(unread: true), "New reply")
        XCTAssertTrue(drawer.hasNews(unread: true))
        drawer.arrived(replies: 1)
        XCTAssertEqual(drawer.title(unread: true), "1 new reply")
        drawer.arrived(replies: 2)
        XCTAssertEqual(drawer.title(unread: false), "3 new replies")
        XCTAssertEqual(drawer.accessibilityLabel(botName: "OSS", unread: false), "Show recent chat with OSS, 3 new replies")
        let closedHint = drawer.accessibilityHint
        drawer.set(expanded: true)
        XCTAssertEqual(drawer.title(unread: true), "Hide chat")
        XCTAssertFalse(drawer.hasNews(unread: true))
        XCTAssertEqual(drawer.accessibilityLabel(botName: "OSS", unread: true), "Hide chat with OSS")
        XCTAssertNotEqual(drawer.accessibilityHint, closedHint)
        XCTAssertEqual(drawer.unseen, 3, "opening alone shows none of them")
        drawer.arrived(replies: 1)
        drawer.set(expanded: false)
        XCTAssertEqual(drawer.title(unread: false), "4 new replies")
        drawer.caughtUp()
        XCTAssertEqual(drawer.title(unread: false), "Recent chat")
    }

    func testAClosedChatCannotEndTheReadersPlace() {
        var drawer = QuickComposeDrawer()
        XCTAssertFalse(drawer.hears(bottomVisible: true, following: false))
        XCTAssertTrue(drawer.hears(bottomVisible: true, following: true))
        XCTAssertTrue(drawer.hears(bottomVisible: false, following: false))
        drawer.set(expanded: true)
        XCTAssertTrue(drawer.hears(bottomVisible: true, following: false))
    }

    // MARK: Scrolling without a wheel

    private func view(_ top: Double, height: Double = 400, content: Double = 1_000) -> QuickComposeViewport {
        QuickComposeViewport(top: top, height: height, content: content)
    }

    func testAPersonsScrollingIsToldFromTheApps() {
        let older = QuickComposeScroll.Event.userScrolled(towardOlder: true), newer = QuickComposeScroll.Event.userScrolled(towardOlder: false)
        let bottom = view(600)
        // A held scroll bar: every step counts, also while rows above get their real heights.
        XCTAssertEqual(view(599.8).scrolled(from: bottom, live: true, following: true), older)
        XCTAssertEqual(view(300, content: 1_100).scrolled(from: bottom, live: true, following: true), older)
        XCTAssertEqual(view(500).scrolled(from: view(300), live: true, following: false), newer)
        XCTAssertNil(view(600).scrolled(from: view(630), live: true, following: true), "back from a bounce past the end")
        // A click in the bar's track or a key moves it up at once, which the app never does to a chat that follows.
        XCTAssertEqual(view(250).scrolled(from: bottom, live: false, following: true), older)
        XCTAssertNil(view(588).scrolled(from: bottom, live: false, following: true), "the end is still in view")
        // The app's own: to the newest message, growing, getting less room, putting back a place.
        XCTAssertNil(view(600).scrolled(from: view(250), live: false, following: true))
        XCTAssertNil(view(600, content: 1_300).scrolled(from: bottom, live: false, following: true))
        XCTAssertNil(view(500, content: 1_200).scrolled(from: bottom, live: false, following: true))
        XCTAssertNil(view(550, height: 300).scrolled(from: bottom, live: false, following: true))
        XCTAssertNil(view(100).scrolled(from: view(250), live: false, following: false))
        XCTAssertNil(view(100).scrolled(from: nil, live: true, following: true), "nothing to compare with yet")
        XCTAssertNil(bottom.scrolled(from: bottom, live: true, following: true))
    }

    // MARK: Upkeep

    func testNothingRunsWithoutBotsOnScreen() {
        for reduceMotion in [true, false] {
            // Closing, closed or torn down; then signed out, stopped or on its way to another server.
            for (shown, hasBots) in [(false, true), (false, false), (true, false)] {
                let upkeep = QuickComposeUpkeep(shown: shown, hasBots: hasBots, reduceMotion: reduceMotion)
                XCTAssertFalse(upkeep.scrollMonitor || upkeep.blinks || upkeep.faces, "shown \(shown), Bots \(hasBots)")
            }
        }
    }

    func testReduceMotionStopsTheTimedBlinksAndNothingElse() {
        let moving = QuickComposeUpkeep(shown: true, hasBots: true, reduceMotion: false), still = QuickComposeUpkeep(shown: true, hasBots: true, reduceMotion: true)
        XCTAssertTrue(moving.blinks && moving.scrollMonitor && moving.faces)
        XCTAssertFalse(still.blinks)
        XCTAssertTrue(still.scrollMonitor && still.faces, "the chat still scrolls")
    }

    // MARK: Living status

    private func living(_ activity: QuickComposeActivity?, selected: Bool = false, hovered: Bool = false, open: Bool = true, reduceMotion: Bool = false) -> QuickComposeLiving {
        QuickComposeLiving(activity: activity, selected: selected, hovered: hovered, open: open, reduceMotion: reduceMotion)
    }

    func testStatusBecomesBehavior() {
        XCTAssertEqual(living(.working), QuickComposeLiving(eyes: .glancing, badge: .thought, moves: true))
        XCTAssertTrue(living(.working).pulsesThought)
        XCTAssertTrue(living(.working).looksAround)
        XCTAssertEqual(living(.unread), QuickComposeLiving(eyes: .open, badge: .unread, moves: true))
        XCTAssertEqual(living(.waiting).badge, .needsYou)
        XCTAssertEqual(living(.failed).badge, .failed)
        for quiet in [QuickComposeActivity.idle, .done] {
            XCTAssertTrue(living(quiet).napping)
            XCTAssertEqual(living(quiet).badge, .none)
            XCTAssertFalse(living(quiet).blinks, "a napping Bot is still")
        }
        XCTAssertFalse(living(.new).napping, "a Bot nobody has talked to yet is awake")
        XCTAssertFalse(living(nil).napping, "nothing is known yet")
    }

    func testTheSelectedBotMakesEyeContact() {
        for activity in QuickComposeActivity.allCases {
            XCTAssertEqual(living(activity, selected: true).eyes, .contact)
            XCTAssertTrue(living(activity, selected: true).tracksPointer)
        }
        XCTAssertEqual(living(.unread, selected: true).badge, .none, "its chat is being read")
        XCTAssertEqual(living(.working, selected: true).badge, .thought)
        XCTAssertEqual(living(.idle, hovered: true).eyes, .contact, "the pointer wakes a napping Bot")
    }

    func testNothingMovesUnderReduceMotionOrWhileClosed() {
        for activity in QuickComposeActivity.allCases {
            for selected in [true, false] {
                for still in [living(activity, selected: selected, reduceMotion: true), living(activity, selected: selected, open: false)] {
                    XCTAssertFalse(still.moves || still.tracksPointer || still.looksAround || still.blinks || still.pulsesThought, "\(activity)")
                    XCTAssertEqual(still.badge, living(activity, selected: selected).badge, "the badge still says it")
                    XCTAssertEqual(still.napping, living(activity, selected: selected).napping)
                }
            }
        }
    }

    func testNappingBotsBreatheAndWorkingOnesBounce() throws {
        let nap = living(.idle), work = living(.working)
        let breath = try XCTUnwrap(nap.rhythm), bounce = try XCTUnwrap(work.rhythm)
        XCTAssertGreaterThan(breath.period, 2 * bounce.period, "told apart at a glance")
        XCTAssertNotNil(living(.working, selected: true).rhythm)
        for awake in [living(.unread), living(.waiting), living(.failed), living(.new), living(nil), living(.idle, selected: true), living(.idle, hovered: true)] {
            XCTAssertNil(awake.rhythm, "awake and attentive")
            XCTAssertEqual(awake.stretch(at: 1.7), 1)
        }
        for step in 0..<60 {
            let time = 8e8 + Double(step) * 0.1
            XCTAssertTrue((1...1.03).contains(nap.stretch(at: time, seed: "oss")))
            XCTAssertTrue((1...1.03).contains(work.stretch(at: time, seed: "oss")))
        }
        XCTAssertEqual(nap.stretch(at: 0), 1)
        XCTAssertEqual(nap.stretch(at: breath.period / 2), 1 + breath.stretch, accuracy: 1e-9)
        XCTAssertNotEqual(nap.stretch(at: 1, seed: "oss"), nap.stretch(at: 1, seed: "bench"), "not all in step")
        for still in [living(.idle, reduceMotion: true), living(.working, reduceMotion: true), living(.idle, open: false), living(.working, open: false)] {
            XCTAssertNil(still.rhythm)
            XCTAssertEqual(still.stretch(at: 1.7, seed: "oss"), 1)
        }
    }

    func testABotHopsOnceForANewReply() {
        func presence(_ states: [String: QuickComposeActivity]) -> [String: QuickComposeActivity] { states }
        let before = presence(["oss": .working, "bench": .unread, "career": .working])
        let after = presence(["oss": .unread, "bench": .unread, "career": .unread, "new": .unread])
        func hops(_ selected: String?, reduceMotion: Bool = false) -> Set<String> {
            QuickComposeLiving.hops(from: before, to: after, selected: selected, reduceMotion: reduceMotion)
        }
        XCTAssertEqual(hops(nil), ["oss", "career"], "not one unread before, nor one never seen")
        XCTAssertEqual(hops("oss"), ["career"], "the chat on screen is being read")
        XCTAssertEqual(hops(nil, reduceMotion: true), [])
        XCTAssertEqual(QuickComposeLiving.hops(from: after, to: after, selected: nil, reduceMotion: false), [], "once")
        XCTAssertEqual(QuickComposeLiving.hops(from: [:], to: after, selected: nil, reduceMotion: false), [], "the first answer is not news")
    }

    func testEyesReachTowardAPointAndStayInTheFace() {
        let center = QuickComposePoint(x: 100, y: 50)
        XCTAssertEqual(QuickComposeGaze.offset(from: center, to: nil), .zero)
        XCTAssertEqual(QuickComposeGaze.offset(from: center, to: center), .zero)
        let right = QuickComposeGaze.offset(from: center, to: QuickComposePoint(x: 160, y: 50))
        XCTAssertEqual(right.x, QuickComposeGaze.reachX / 2, accuracy: 0.001)
        XCTAssertEqual(right.y, 0)
        let far = QuickComposeGaze.offset(from: center, to: QuickComposePoint(x: -9_000, y: 9_000))
        XCTAssertLessThan(far.x, 0)
        XCTAssertGreaterThan(far.y, 0)
        XCTAssertLessThanOrEqual(abs(far.x), QuickComposeGaze.reachX)
        XCTAssertLessThanOrEqual(abs(far.y), QuickComposeGaze.reachY)
        let narrow = QuickComposeGaze.offset(from: center, to: QuickComposePoint(x: 160, y: 50), reach: QuickComposeShape.wedge.gazeReach)
        XCTAssertEqual(narrow.x, right.x * 0.6, accuracy: 0.001)
        XCTAssertEqual(QuickComposeGaze.offset(from: center, to: QuickComposePoint(x: .infinity, y: 0)), .zero)
    }

    // MARK: Colors

    func testThemeTokensAreTheDesigns() {
        func hex(_ tone: QuickComposeTone) -> String {
            [tone.color.red, tone.color.green, tone.color.blue, tone.alpha].map { String(format: "%02X", Int(($0 * 255).rounded())) }.joined()
        }
        func all(_ theme: QuickComposeTheme) -> [String] {
            [theme.header, theme.body, theme.text, theme.secondary, theme.hairline, theme.selection, theme.selectedLabel, theme.outgoingTop, theme.outgoingBottom,
             theme.incoming, theme.incomingEdge, theme.incomingShadow, theme.editor, theme.send, theme.focus, theme.hover].map(hex)
        }
        XCTAssertEqual(all(.dark), ["282E432E", "1A203242", "F5F6FCFF", "C9CFDEFF", "FFFFFF1A", "699FFF24", "C2DBFFFF", "1F66E0FF", "1259D0FF", "262D42FF", "FFFFFF1A", "0000002E", "10152480", "6BA5FFFF", "9CC6FFFF", "FFFFFF0F"])
        XCTAssertEqual(all(.light), ["F4F7FF24", "F7F9FF42", "1B2030FF", "464E62FF", "1520441C", "3080FF1C", "0A47A3FF", "1A66DEFF", "0B5CD3FF", "FFFFFFFF", "1520441A", "0000000F", "FFFFFF99", "1861D6FF", "1250B8FF", "1520440A"])
        XCTAssertEqual([QuickComposeTheme.available, QuickComposeTheme.working, QuickComposeTheme.unread].map(hex), ["48D99DFF", "40D4ADFF", "4B9FFFFF"])
    }

    func testTheStarIsTheSidebars() {
        // web/src/styles/tokens.css: --pill and --pill-fg.
        let light = QuickComposeTheme.star(dark: false), dark = QuickComposeTheme.star(dark: true)
        XCTAssertEqual([light.disc, light.ink], [QuickComposeTone(0x1B1830FF), QuickComposeTone(0xFFFFFFFF)])
        XCTAssertEqual([dark.disc, dark.ink], [QuickComposeTone(0xF2F0FBFF), QuickComposeTone(0x121020FF)])
        for star in [light, dark] { XCTAssertGreaterThan(star.disc.color.contrast(with: star.ink.color), 7) }
    }

    /// Every surface the composer's edge can lie on: bare glass or material, the Bots' tint (all there
    /// is while the chat is closed), the chat's, and the composer's own fill over each.
    private func composerSurfaces(_ theme: QuickComposeTheme, over backdrop: QuickComposeColor) -> (around: [QuickComposeColor], inside: [QuickComposeColor]) {
        let around = [theme.header, theme.body].map { $0.flattened(over: backdrop).color }
        return (around, around.map { theme.editor.flattened(over: $0).color } + [theme.editor.flattened(over: backdrop).color])
    }

    func testTheFocusRingAndSendStandOutOnEverySurface() {
        for dark in [true, false] {
            for (liquidGlass, reduceTransparency) in [(true, false), (false, false), (false, true)] {
                let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: reduceTransparency, liquidGlass: liquidGlass)
                XCTAssertEqual(theme.focus.alpha, 1, "nothing behind the ring weakens it")
                for backdrop in backdrops(dark: dark) {
                    let mode = "dark \(dark), glass \(liquidGlass), reduce transparency \(reduceTransparency), over \(backdrop)"
                    let surfaces = composerSurfaces(theme, over: backdrop)
                    for surface in surfaces.around + surfaces.inside {
                        XCTAssertGreaterThanOrEqual(theme.focus.color.contrast(with: surface), 3, mode)
                    }
                    for surface in surfaces.inside {
                        // 4.54 and 4.61 on glass in v2.3.
                        XCTAssertGreaterThanOrEqual(theme.send.color.contrast(with: surface), liquidGlass ? 5 : 4.5, mode)
                    }
                    // The words on the chat button.
                    let button = theme.hover.flattened(over: surfaces.around[0]).color
                    for ink in [theme.text, theme.selectedLabel] { XCTAssertGreaterThanOrEqual(ink.color.contrast(with: button), 4.5, mode) }
                    XCTAssertGreaterThanOrEqual(theme.secondary.color.contrast(with: button), 3, "its arrow, \(mode)")
                }
            }
        }
    }

    /// Every layer as the view paints it: the capsule of the chosen Bot or the one under the pointer, then the name.
    func testEveryBotsNameReadsOnWhatIsReallyPaintedUnderIt() {
        for dark in [true, false] {
            for (liquidGlass, reduceTransparency) in [(true, false), (false, false), (false, true), (true, true)] {
                let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: reduceTransparency, liquidGlass: liquidGlass)
                for backdrop in backdrops(dark: dark) {
                    for featured in [true, false] {
                        for (selected, hovered) in [(true, true), (true, false), (false, true), (false, false)] {
                            let layers = [theme.header, theme.capsule(selected: selected, hovered: hovered)?.fill].compactMap { $0 }
                            let surface = layers.reduce(backdrop) { $1.flattened(over: $0).color }
                            XCTAssertGreaterThanOrEqual(theme.label(featured: featured, selected: selected, hovered: hovered).color.contrast(with: surface), 4.5,
                                                        "featured \(featured), selected \(selected), hovered \(hovered), dark \(dark), glass \(liquidGlass), reduce transparency \(reduceTransparency), over \(backdrop)")
                        }
                    }
                }
            }
        }
    }

    /// The main Bot included: which Bot it is does not even come into it.
    func testOnlyTheChosenBotAndTheOneUnderThePointerHaveAnythingAroundThem() throws {
        // The view, which Linux cannot build, paints that capsule and nothing else.
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/ThreebotMac/QuickComposeView.swift")
        try XCTSkipUnless(FileManager.default.fileExists(atPath: file.path), "runs in the repository")
        let view = try String(contentsOf: file, encoding: .utf8)
        let button = try XCTUnwrap(view.components(separatedBy: "struct QuickComposeBotButton: View {").last?.components(separatedBy: "\n}\n").first)
        XCTAssertEqual(button.components(separatedBy: "theme.capsule(selected: selected, hovered: hovering)").count - 1, 1)
        XCTAssertEqual(button.components(separatedBy: "strokeBorder(").count - 1, 1, "the capsule's own edge")
        for tone in ["theme.selection", "theme.hover", "theme.hairline"] { XCTAssertFalse(button.contains(tone), tone) }
        for dark in [true, false] {
            for (liquidGlass, reduceTransparency) in [(true, false), (false, false), (false, true), (true, true)] {
                let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: reduceTransparency, liquidGlass: liquidGlass)
                XCTAssertNil(theme.capsule(selected: false, hovered: false), "no fill and no edge at rest")
                let chosen = try XCTUnwrap(theme.capsule(selected: true, hovered: false)), pointed = try XCTUnwrap(theme.capsule(selected: false, hovered: true))
                XCTAssertEqual([chosen.fill, chosen.edge], [theme.selection, theme.hairline])
                XCTAssertEqual(theme.capsule(selected: true, hovered: true), chosen, "one capsule, never two on each other")
                XCTAssertEqual(pointed.fill, theme.hover)
                XCTAssertNil(pointed.edge, "quieter than the chosen one's")
                XCTAssertNotEqual(pointed.fill, chosen.fill)
            }
        }
    }

    func testOutgoingWordsReadOnEveryPartOfTheBubble() {
        for dark in [true, false] {
            for reduceTransparency in [true, false] {
                let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: reduceTransparency)
                let top = theme.outgoingTop, bottom = theme.outgoingBottom
                XCTAssertEqual([top.alpha, bottom.alpha], [1, 1], "nothing behind the bubble changes the sum")
                // Every step of the gradient, not only its ends.
                for step in 0...20 {
                    let fill = QuickComposeTone(color: top.color, alpha: 1 - Double(step) / 20).flattened(over: bottom.color).color
                    for (name, ink) in [("text", QuickComposeTheme.outgoingText), ("attachments", QuickComposeTheme.outgoingSecondary)] {
                        XCTAssertGreaterThanOrEqual(ink.flattened(over: fill).color.contrast(with: fill), 4.5,
                                                    "\(name), step \(step), dark \(dark), reduce transparency \(reduceTransparency)")
                    }
                }
            }
        }
    }

    /// What the glass may look like behind the tints: the popover material over a dark, a middling and
    /// the least helpful window. Assumed, not measured: past what macOS draws over pure white in dark
    /// mode and over pure black in light mode.
    private func backdrops(dark: Bool) -> [QuickComposeColor] {
        (dark ? [0x1E1E22, 0x2A2A2E, 0x5A5A5E] : [0xFFFFFF, 0xF2F2F4, 0xC4C4C8]).map(QuickComposeColor.init(hex:))
    }

    func testTheTintsLetTheGlassThrough() {
        for dark in [true, false] {
            let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: false)
            for tone in [theme.header, theme.body] {
                XCTAssertGreaterThanOrEqual(tone.alpha, 0.14)
                XCTAssertLessThanOrEqual(tone.alpha, 0.26)
            }
            XCTAssertLessThanOrEqual(theme.editor.alpha, 0.6, "the composer's own material shows too")
        }
    }

    func testWordsReadOnGlassAndWithoutIt() {
        for dark in [true, false] {
            for reduceTransparency in [true, false] {
                let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: reduceTransparency)
                for backdrop in backdrops(dark: dark) {
                    let mode = "dark \(dark), reduce transparency \(reduceTransparency), over \(backdrop)"
                    let header = theme.header.flattened(over: backdrop).color, body = theme.body.flattened(over: backdrop).color
                    let capsule = theme.selection.flattened(over: header).color, editor = theme.editor.flattened(over: body).color
                    for surface in [header, body, editor] {
                        XCTAssertGreaterThanOrEqual(theme.text.color.contrast(with: surface), 7, mode)
                        XCTAssertGreaterThanOrEqual(theme.secondary.color.contrast(with: surface), 4.5, mode)
                    }
                    XCTAssertGreaterThanOrEqual(theme.selectedLabel.color.contrast(with: capsule), 4.5, mode)
                    XCTAssertGreaterThanOrEqual(theme.send.color.contrast(with: editor), 4.5, mode)
                }
            }
        }
    }

    func testTheSurfaceFollowsTheMacAndReduceTransparency() {
        XCTAssertEqual(QuickComposeSurface(liquidGlass: true, reduceTransparency: false), .glass)
        XCTAssertEqual(QuickComposeSurface(liquidGlass: false, reduceTransparency: false), .material)
        for liquidGlass in [true, false] {
            XCTAssertEqual(QuickComposeSurface(liquidGlass: liquidGlass, reduceTransparency: true), .solid)
            for dark in [true, false] {
                let base = dark ? QuickComposeTheme.dark : .light
                XCTAssertEqual(QuickComposeTheme.theme(dark: dark, reduceTransparency: true, liquidGlass: liquidGlass), base.opaque)
            }
        }
        for dark in [true, false] {
            XCTAssertEqual(QuickComposeTheme.theme(dark: dark, reduceTransparency: false), dark ? .dark : .light, "macOS 14 and 15 keep theirs")
        }
    }

    func testNothingHeavyIsPaintedOverLiquidGlass() {
        for dark in [true, false] {
            let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: false, liquidGlass: true)
            XCTAssertEqual(theme.header.alpha, 0, "the Bots stand on bare glass")
            XCTAssertGreaterThan(theme.body.alpha, 0)
            XCTAssertLessThanOrEqual(theme.body.alpha, 0.06)
            XCTAssertLessThanOrEqual(theme.editor.alpha, 0.15)
            let material = QuickComposeTheme.theme(dark: dark, reduceTransparency: false)
            XCTAssertGreaterThan(theme.hairline.alpha, material.hairline.alpha, "the caret's edge stands without a tint under it")
            XCTAssertEqual([theme.incoming, theme.outgoingTop, theme.outgoingBottom], [material.incoming, material.outgoingTop, material.outgoingBottom])
        }
    }

    /// The same assumed backdrops as above, now with nothing but the glass between them and the words.
    func testWordsReadOnLiquidGlass() {
        for dark in [true, false] {
            let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: false, liquidGlass: true)
            for backdrop in backdrops(dark: dark) {
                let mode = "dark \(dark), over \(backdrop)"
                let body = theme.body.flattened(over: backdrop).color
                let capsule = theme.selection.flattened(over: backdrop).color, editor = theme.editor.flattened(over: backdrop).color
                for surface in [backdrop, body, editor] {
                    XCTAssertGreaterThanOrEqual(theme.text.color.contrast(with: surface), 4.5, mode)
                    XCTAssertGreaterThanOrEqual(theme.secondary.color.contrast(with: surface), 4.5, mode)
                }
                XCTAssertGreaterThanOrEqual(theme.selectedLabel.color.contrast(with: capsule), 4.5, mode)
                XCTAssertGreaterThanOrEqual(theme.send.color.contrast(with: editor), 4.5, mode)
            }
            XCTAssertEqual(theme.incoming.alpha, 1)
            XCTAssertGreaterThanOrEqual(theme.text.color.contrast(with: theme.incoming.color), 7)
            for ink in [theme.secondary, theme.selectedLabel] { XCTAssertGreaterThanOrEqual(ink.color.contrast(with: theme.incoming.color), 4.5) }
        }
    }

    func testIncomingWordsReadOnTheBubble() {
        for dark in [true, false] {
            for reduceTransparency in [true, false] {
                let theme = QuickComposeTheme.theme(dark: dark, reduceTransparency: reduceTransparency)
                let fill = theme.incoming, mode = "dark \(dark), reduce transparency \(reduceTransparency)"
                XCTAssertEqual([fill.alpha, theme.text.alpha, theme.secondary.alpha, theme.selectedLabel.alpha], [1, 1, 1, 1], "nothing behind the bubble changes the sum")
                let text = theme.text.color.contrast(with: fill.color), attachments = theme.secondary.color.contrast(with: fill.color)
                let links = theme.selectedLabel.color.contrast(with: fill.color)
                XCTAssertGreaterThanOrEqual(text, 7, mode)
                XCTAssertGreaterThanOrEqual(attachments, 4.5, mode)
                XCTAssertGreaterThanOrEqual(links, 4.5, mode)
                XCTAssertNotEqual(fill.color, theme.body.color, "it stands off the chat behind it")
                XCTAssertEqual(theme.incomingEdge.alpha == 1, reduceTransparency)
            }
        }
    }

    func testAnImageIsVersionedByWhatItShows() {
        let first = QuickComposeLook(shape: "ball", picture: "/api/bots/a/avatar/aa.png"), second = QuickComposeLook(shape: "ball", picture: "/api/bots/a/avatar/bb.png")
        XCTAssertNotEqual(first.imageVersion, second.imageVersion)
        XCTAssertEqual(first.imageVersion, QuickComposeLook(shape: "star", picture: "/api/bots/a/avatar/aa.png").imageVersion)
        let object = QuickComposeLook(shape: "object:rocket", color: "teal")
        XCTAssertNotEqual(object.imageVersion, QuickComposeLook(shape: "object:rocket", color: "red").imageVersion)
        XCTAssertNil(QuickComposeLook(shape: "star", color: "teal").imageVersion)
        XCTAssertNil(QuickComposeLook(shape: "t3").imageVersion)
        // The gateway's `?v=`: a short word (NotificationParity.isVersion).
        for look in [first, second, object] { XCTAssertNotNil(look.imageVersion?.range(of: "^[0-9a-f]{16}$", options: .regularExpression)) }
    }

    func testReduceTransparencyLeavesNothingShowingThrough() {
        for dark in [true, false] {
            let glass = QuickComposeTheme.theme(dark: dark, reduceTransparency: false), opaque = QuickComposeTheme.theme(dark: dark, reduceTransparency: true)
            for tone in [opaque.header, opaque.body, opaque.hairline, opaque.selection, opaque.hover, opaque.incoming, opaque.incomingEdge, opaque.editor] { XCTAssertEqual(tone.alpha, 1) }
            XCTAssertEqual(opaque.header.color, glass.header.color)
            XCTAssertEqual(opaque.text, glass.text)
            XCTAssertGreaterThan(opaque.text.color.contrast(with: opaque.body.color), 7)
            XCTAssertGreaterThan(opaque.secondary.color.contrast(with: opaque.body.color), 4.5)
        }
        let half = QuickComposeTone(0xFFFFFF80).flattened(over: QuickComposeColor(hex: 0x000000))
        XCTAssertEqual(half.color.red, 128.0 / 255, accuracy: 0.001)
    }

    // MARK: Reading place

    private typealias Row = QuickComposePlace.Row

    /// Where `place` puts its message's top in a chat `viewport` high, as `scrollTo(_:anchor:)` does.
    private func restoredTop(_ place: QuickComposePlace, height: Double, viewport: Double) -> Double { place.anchor * (viewport - height) }

    func testAPlaceIsPutBackOnTheSameLine() throws {
        // "a" is cut off at the top, "b" is the first whole message.
        let rows = [Row(id: "c", top: 150, height: 60), Row(id: "a", top: -30, height: 50), Row(id: "b", top: 26, height: 118)]
        let place = try XCTUnwrap(QuickComposePlace.capture(rows: rows, viewport: 300))
        XCTAssertEqual(place.messageId, "b")
        XCTAssertEqual(restoredTop(place, height: 118, viewport: 300), 26, accuracy: 0.001)
        // One long message fills the chat.
        let long = try XCTUnwrap(QuickComposePlace.capture(rows: [Row(id: "x", top: -500, height: 1_400)], viewport: 300))
        XCTAssertEqual(restoredTop(long, height: 1_400, viewport: 300), -500, accuracy: 0.001)
    }

    func testAPlaceIsAlwaysAnAnchorSwiftUITakes() {
        let cases: [[Row]] = [
            [Row(id: "a", top: -400, height: 500), Row(id: "b", top: 105, height: 900)],
            [Row(id: "a", top: 0, height: 300)], [Row(id: "a", top: 0.2, height: 299.9)],
        ]
        for rows in cases {
            let place = QuickComposePlace.capture(rows: rows, viewport: 300)
            XCTAssertNotNil(place)
            XCTAssertTrue((0...1).contains(place?.anchor ?? -1))
        }
        XCTAssertNil(QuickComposePlace.capture(rows: [], viewport: 300))
        XCTAssertNil(QuickComposePlace.capture(rows: [Row(id: "a", top: 301, height: 40), Row(id: "b", top: -80, height: 80)], viewport: 300), "nothing in view")
        XCTAssertNil(QuickComposePlace.capture(rows: [Row(id: "a", top: 0, height: 40)], viewport: 0))
    }

    // MARK: Bubbles

    private func bubbles(_ roles: [QuickComposeChatMessage.Role], typing: Bool = false) -> [QuickComposeBubble] {
        let messages = roles.enumerated().map { QuickComposeChatMessage(id: "m\($0.offset)", role: $0.element, text: "x") }
        return QuickComposeBubble.layout(messages, typing: typing)
    }

    private func corners(_ bubble: QuickComposeBubble) -> [Double] {
        [bubble.corners.topLeading, bubble.corners.bottomLeading, bubble.corners.bottomTrailing, bubble.corners.topTrailing]
    }

    func testBubblesStackByWhoSpeaks() {
        let stack = bubbles([.bot, .user, .user, .bot, .bot, .bot, .user])
        XCTAssertEqual(stack.map(\.isFirstInGroup), [true, true, false, true, false, false, true])
        XCTAssertEqual(stack.map(\.isLastInGroup), [true, false, true, false, false, true, true])
        XCTAssertEqual(stack.map(\.showsMiniAvatar), [true, false, false, false, false, true, false], "once per stack of replies, at its foot")
        XCTAssertEqual(bubbles([]), [])
    }

    func testOnlyTheLastBubbleOfAStackHasATail() {
        let round: [Double] = [18, 18, 18, 18], incoming: [Double] = [18, 6, 18, 18], outgoing: [Double] = [18, 18, 6, 18]
        XCTAssertEqual(bubbles([.bot, .bot, .bot]).map(corners), [round, round, incoming])
        XCTAssertEqual(bubbles([.user, .user]).map(corners), [round, outgoing])
        XCTAssertEqual(bubbles([.bot, .user, .bot]).map(corners), [incoming, outgoing, incoming], "a stack of one is its own last")
    }

    func testTypingDotsAreTheBotsNextBubble() {
        let afterReply = bubbles([.user, .bot], typing: true)
        XCTAssertEqual(afterReply.count, 3)
        XCTAssertEqual(afterReply.map(\.showsMiniAvatar), [false, false, true], "the face moves down to the dots")
        XCTAssertEqual(corners(afterReply[1]), [18, 18, 18, 18])
        XCTAssertEqual(corners(afterReply[2]), [18, 6, 18, 18])
        XCTAssertFalse(afterReply[2].isFirstInGroup)
        let afterPerson = bubbles([.bot, .user], typing: true)
        XCTAssertEqual(afterPerson.map(\.showsMiniAvatar), [true, false, true])
        XCTAssertEqual(corners(afterPerson[1]), [18, 18, 6, 18])
        XCTAssertTrue(afterPerson[2].isFirstInGroup)
        XCTAssertEqual(bubbles([], typing: true).map(\.showsMiniAvatar), [true])
    }
}
