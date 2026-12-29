import AppKit
import Carbon
import XCTest
@testable import ThreebotMacCore
@testable import ThreebotMac

/// Stands in for the signed-in page: a Bot list, and what T3 answers to each send.
@MainActor
private final class StandInPage: QuickComposeT3Page {
    var bots: [QuickComposeT3Bot] = []
    var replies: [QuickComposeT3Reply?] = []
    var asked: [[String: String]] = []

    func quickComposeBots() async -> QuickComposeBotList {
        .bots(bots.map { QuickComposeListedBot(bot: QuickComposeBot(slug: $0.slug, name: $0.slug), hidden: false, place: $0) })
    }

    func runT3(_ arguments: [String: String]) async -> QuickComposeT3Reply? {
        asked.append(arguments)
        return replies.isEmpty ? nil : replies.removeFirst()
    }

    func tellT3(_ arguments: [String: String]) {}
}

/// The popover's own views, in a window that is never on screen.
@MainActor
private final class Composer {
    let app: AppDelegate
    let page = StandInPage()
    let controller: QuickComposeController
    let window: NSWindow
    let text: ComposerTextView

    init() throws {
        _ = NSApplication.shared
        app = AppDelegate()
        page.bots = [QuickComposeT3Bot(slug: "a", threadId: "t-a"), QuickComposeT3Bot(slug: "b", threadId: "t-b")]
        controller = QuickComposeController(app: app, page: page)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 400), styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        window.contentView = controller.view
        func find(in view: NSView) -> ComposerTextView? { (view as? ComposerTextView) ?? view.subviews.lazy.compactMap(find).first }
        text = try XCTUnwrap(find(in: controller.view))
        load()
        XCTAssertTrue(window.makeFirstResponder(text))
    }

    func load() {
        controller.store.state.bind(origin: "one")
        controller.store.state.apply(bots: ["a", "b"].map { QuickComposeBot(slug: $0, name: $0) }, ticket: controller.store.state.beginLoad())
        controller.store.state.select("a")
    }

    /// Undo takes back what one event did, so each step here is one.
    private func event(_ action: () -> Void) {
        action()
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.01))
        // In an async test the run loop does not end the event's group by itself.
        while let edits = text.undoManager, edits.groupingLevel > 0, !edits.isUndoing, !edits.isRedoing { edits.endUndoGrouping() }
    }

    func type(_ words: String) { event { text.insertText(words, replacementRange: NSRange(location: NSNotFound, length: 0)) } }

    func deleteAll() {
        event {
            text.selectAll(nil)
            text.deleteBackward(nil)
        }
    }

    /// Command-1 or Command-2.
    func pick(_ digit: Int) { event { XCTAssertEqual((controller.view as? QuickComposeRootView)?.onNumber?(digit), true) } }

    /// Command-Z and Shift-Command-Z, as the Edit menu sends them: to the view with the keyboard and on from
    /// there, the window included.
    func undo() { event { window.firstResponder?.tryToPerform(#selector(ComposerTextView.undo(_:)), with: nil) } }
    func redo() { event { window.firstResponder?.tryToPerform(#selector(ComposerTextView.redo(_:)), with: nil) } }

    /// The Edit menu's own word on an item, which decides whether its key does anything.
    func offers(_ action: String) -> Bool { text.validateUserInterfaceItem(NSMenuItem(title: "", action: Selector((action)), keyEquivalent: "")) }

    var canSend: Bool {
        func find(in view: NSView) -> NSButton? {
            if let button = view as? NSButton, button.accessibilityLabel() == "Send (Return)" { return button }
            return view.subviews.lazy.compactMap(find).first
        }
        return find(in: controller.view)?.isEnabled == true
    }

    /// Return, then until the send is over.
    func send() async {
        XCTAssertTrue(controller.textView(text, doCommandBy: #selector(NSResponder.insertNewline(_:))))
        for _ in 0..<1_000 where !text.isEditable { await Task.yield() }
        XCTAssertTrue(text.isEditable, "the send came to an end")
    }
}

@MainActor
final class QuickComposeUndoTests: XCTestCase {
    func testUndoWorksInADraft() throws {
        let composer = try Composer()
        composer.type("secret")
        composer.deleteAll()
        XCTAssertEqual(composer.text.string, "")
        composer.undo()
        XCTAssertEqual(composer.text.string, "secret")
        XCTAssertEqual(composer.controller.state.drafts["a"], "secret")
        XCTAssertTrue(composer.offers("redo:"))
        composer.redo()
        XCTAssertEqual(composer.text.string, "")
        XCTAssertTrue(composer.offers("undo:"))
        composer.pick(2)
        XCTAssertFalse(composer.offers("undo:") || composer.offers("redo:"))
    }

    func testUndoNeverBringsAnotherBotsWordsBack() throws {
        let composer = try Composer()
        composer.type("secret of a")
        composer.deleteAll()
        composer.pick(2)
        for again in [composer.undo, composer.undo, composer.redo] {
            again()
            XCTAssertEqual(composer.text.string, "")
            XCTAssertEqual(composer.controller.state.drafts, [:])
            XCTAssertFalse(composer.canSend)
        }
        // What is typed there can be undone, down to nothing and no further, also with a draft that waited.
        composer.type("for b")
        composer.undo()
        composer.undo()
        XCTAssertEqual(composer.text.string, "")
        composer.type("b again")
        composer.pick(1)
        composer.undo()
        XCTAssertEqual(composer.text.string, "")
        composer.pick(2)
        composer.undo()
        XCTAssertEqual(composer.text.string, "b again")
        XCTAssertNil(composer.controller.state.drafts["a"])
    }

    func testUndoBringsNothingBackOnceTheAccountOrTheServerIsLeft() throws {
        let ways: [(String, (Composer) -> Void)] = [
            ("signed out", { $0.controller.signedOut() }),
            ("the page signed out", { $0.controller.pageLoaded(.leftAccount) }),
            ("reloaded", { $0.controller.pageLoaded(.reloaded) }),
            ("stopped or moved", { $0.controller.reset() }),
        ]
        for (way, leave) in ways {
            for deleted in [true, false] {
                let composer = try Composer()
                composer.type("secret")
                if deleted { composer.deleteAll() }
                leave(composer)
                for again in [composer.undo, composer.undo, composer.redo] {
                    again()
                    XCTAssertEqual(composer.text.string, "", way)
                    XCTAssertFalse(composer.canSend, way)
                }
                // Nor for whoever comes next.
                if way != "reloaded" {
                    composer.load()
                    composer.undo()
                    XCTAssertEqual(composer.text.string, "", way)
                    XCTAssertEqual(composer.controller.state.drafts, [:], way)
                }
            }
        }
    }

    func testUndoDoesNotBringASentMessageBack() async throws {
        let composer = try Composer()
        composer.type("hello")
        composer.page.replies = [QuickComposeT3Reply([
            "ok": true, "frames": #"[{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success"}}]"#,
        ])]
        await composer.send()
        XCTAssertEqual(composer.page.asked.count, 1)
        XCTAssertEqual(composer.text.string, "")
        composer.undo()
        XCTAssertEqual(composer.text.string, "")
        XCTAssertFalse(composer.canSend)
    }
}

@MainActor
final class QuickComposeSendTests: XCTestCase {
    func testAnAnswerToAnotherRequestLeavesTheDraft() async throws {
        let composer = try Composer()
        composer.type("hello")
        composer.page.replies = [QuickComposeT3Reply(["ok": true, "frames": #"[{"_tag":"Exit","requestId":"3","exit":{"_tag":"Success"}}]"#])]
        await composer.send()
        XCTAssertEqual(composer.text.string, "hello")
        XCTAssertEqual(composer.controller.state.drafts["a"], "hello")
        XCTAssertNotNil(composer.controller.state.pendingSends.last { $0.slug == "a" })
    }

    func testARetryAsksBeforeItGoesToAnotherMachine() async throws {
        let composer = try Composer()
        composer.type("hello")
        composer.page.replies = [QuickComposeT3Reply(ok: false, reason: "unconfirmed")]
        await composer.send()
        let first = try XCTUnwrap(composer.controller.state.pendingSends.last { $0.slug == "a" }?.messageId)
        composer.page.bots[0] = QuickComposeT3Bot(slug: "a", threadId: "t-far", environmentId: "laptop")
        await composer.send()
        XCTAssertEqual(composer.page.asked.map { $0["environment"] }, [""], "nothing went to the laptop")
        XCTAssertEqual(composer.text.string, "hello", "the draft waits for them")
        composer.page.replies = [QuickComposeT3Reply(["ok": true, "frames": #"[{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success"}}]"#])]
        await composer.send()
        XCTAssertEqual(composer.page.asked.map { $0["environment"] }, ["", "laptop"])
        XCTAssertFalse(composer.page.asked[1]["frames"]?.contains(first) == true, "a message of its own")
        XCTAssertEqual(composer.text.string, "")
    }

    func testUndoBackToAnUnconfirmedDraftStillAsksBeforeItGoesToAnotherMachine() async throws {
        let composer = try Composer()
        composer.type("first")
        composer.page.replies = [QuickComposeT3Reply(ok: false, reason: "unconfirmed")]
        await composer.send()
        composer.deleteAll()
        composer.type("second")
        composer.page.replies = [QuickComposeT3Reply(ok: false, reason: "offline")]
        await composer.send()
        composer.undo()
        XCTAssertEqual(composer.text.string, "first")
        composer.page.bots[0] = QuickComposeT3Bot(slug: "a", threadId: "t-far", environmentId: "laptop")
        composer.page.replies = [QuickComposeT3Reply(["ok": true, "frames": #"[{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success"}}]"#])]
        await composer.send()
        XCTAssertEqual(composer.page.asked.map { $0["environment"] }, ["", ""], "nothing went to the laptop")
        XCTAssertEqual(composer.text.string, "first", "the draft waits for them")
        await composer.send()
        XCTAssertEqual(composer.page.asked.map { $0["environment"] }, ["", "", "laptop"])
    }
}

/// With macOS itself, on key combinations nobody uses, held for a moment.
@MainActor
final class QuickComposeShortcutTests: XCTestCase {
    private let all = UInt32(controlKey | optionKey | shiftKey | cmdKey)

    private func shortcut(_ key: Int) throws -> QuickComposeHotKey { try XCTUnwrap(QuickComposeHotKey(keyCode: UInt32(key), modifiers: all)) }

    /// Whether the combination is taken in this process, by trying to take it.
    private func isTaken(_ shortcut: QuickComposeHotKey) -> Bool { !GlobalHotKey().register(keyCode: shortcut.keyCode, modifiers: shortcut.modifiers) }

    func testShortcutMenuReflectsRegistration() {
        _ = NSApplication.shared
        let app = AppDelegate()
        let item = NSMenuItem(title: "", action: #selector(AppDelegate.chooseShortcut(_:)), keyEquivalent: "")
        item.representedObject = QuickComposeHotKey.standard.storageValue
        XCTAssertTrue(app.validateMenuItem(item))
        XCTAssertEqual(item.state, .off)
        item.representedObject = QuickComposeShortcutSetting.off
        XCTAssertTrue(app.validateMenuItem(item))
        XCTAssertEqual(item.state, .on)
    }

    func testARefusedShortcutIsNotKeptAndTheOneBeforeStays() throws {
        _ = NSApplication.shared
        let suite = "quick-compose-shortcut-tests", defaults = try XCTUnwrap(UserDefaults(suiteName: suite)), key = QuickComposeShortcutSetting.defaultsKey
        defaults.removePersistentDomain(forName: suite)
        defer { defaults.removePersistentDomain(forName: suite) }
        let works = try shortcut(kVK_ANSI_J), used = try shortcut(kVK_ANSI_Y), next = try shortcut(kVK_ANSI_U)
        let app = AppDelegate(), other = GlobalHotKey()
        try XCTSkipUnless(app.changeShortcut(to: works.storageValue, in: defaults), "someone uses it after all")
        XCTAssertEqual(defaults.string(forKey: key), works.storageValue)
        XCTAssertTrue(other.register(keyCode: used.keyCode, modifiers: used.modifiers))

        XCTAssertFalse(app.changeShortcut(to: used.storageValue, in: defaults))
        XCTAssertEqual(defaults.string(forKey: key), works.storageValue, "the next launch takes the one that works")
        XCTAssertEqual(app.activeShortcut, works)
        XCTAssertTrue(isTaken(works), "still registered")

        // The same one again is no conflict with itself, and a free one takes its place.
        XCTAssertTrue(app.changeShortcut(to: works.storageValue, in: defaults))
        XCTAssertTrue(app.changeShortcut(to: next.storageValue, in: defaults))
        XCTAssertEqual(defaults.string(forKey: key), next.storageValue)
        XCTAssertEqual(app.activeShortcut, next)
        XCTAssertTrue(isTaken(next))
        XCTAssertFalse(isTaken(works), "let go")
        XCTAssertTrue(app.changeShortcut(to: QuickComposeShortcutSetting.off, in: defaults))
        XCTAssertEqual(defaults.string(forKey: key), QuickComposeShortcutSetting.off)
        XCTAssertNil(app.activeShortcut)
        XCTAssertFalse(isTaken(next))
    }
}
