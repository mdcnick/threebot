import XCTest
@testable import ThreebotMacCore

/// What goes over the T3 connection and what its answers mean.
final class QuickComposeT3Tests: XCTestCase {
    private func json(_ value: Any) -> String { String(decoding: try! JSONSerialization.data(withJSONObject: value), as: UTF8.self) }

    private func object(_ text: String) -> NSDictionary? { (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? NSDictionary }

    private func chunk(_ request: String, _ values: [String: Any]...) -> [String: Any] { ["_tag": "Chunk", "requestId": request, "values": values] }

    private func item(_ id: String, _ ordinal: Int, _ text: String, bot: Bool = false, _ extra: [String: Any] = [:]) -> [String: Any] {
        ["id": id, "type": bot ? "assistant_message" : "user_message", "ordinal": ordinal, "runId": "r-\(id)", "text": text,
         "startedAt": NSNull(), "updatedAt": "2026-12-21T10:00:00.000Z"].merging(extra) { $1 }
    }

    private func threadSnapshot(_ request: String, _ items: [[String: Any]], runs: [[String: Any]] = [], more: Bool = false) -> [String: Any] {
        chunk(request, ["kind": "snapshot", "snapshotSequence": 4, "hasMoreHistory": more, "projection": ["turnItems": items, "runs": runs]])
    }

    private func feed(_ frames: [[String: Any]]) -> QuickComposeT3Feed {
        var feed = QuickComposeT3Feed()
        feed.follow(request: "2")
        for answer in QuickComposeT3Event.parse(json(frames)) { feed.apply(answer) }
        return feed
    }

    func testRequestsAreTheOnesThePageSends() {
        XCTAssertEqual(object(QuickComposeT3Request.shell(id: "1")),
                       ["_tag": "Request", "id": "1", "tag": "orchestration.subscribeShell", "payload": ["omitIdleSubagents": true], "headers": [Any]()])
        XCTAssertEqual(object(QuickComposeT3Request.thread(id: "2", threadId: "t/1")),
                       ["_tag": "Request", "id": "2", "tag": "orchestration.subscribeThread", "headers": [Any](),
                        "payload": ["threadId": "t/1", "acceptBoundedSnapshot": true, "acceptCompactTurnItems": true] as [String: Any]])
        XCTAssertEqual(object(QuickComposeT3Request.interrupt(id: "2")), ["_tag": "Interrupt", "requestId": "2"])
    }

    func testSendCarriesOneIdForTheMessageAndItsReceipt() {
        let id = "0c1f6a5e-0000-4000-8000-000000000001"
        let frame = object(QuickComposeT3Request.dispatch(threadId: "t1", text: "Line one\n\"two\" \u{1F916}", messageId: id))
        XCTAssertEqual(frame?["tag"] as? String, "orchestration.dispatchCommand")
        XCTAssertEqual(frame?["payload"] as? NSDictionary, [
            "type": "message.dispatch", "threadId": "t1", "messageId": id, "commandId": id, "text": "Line one\n\"two\" \u{1F916}", "attachments": [Any](),
            "createdBy": "user", "creationSource": "web", "deliveryIntent": "steer", "dispatchMode": ["type": "start_immediately"],
        ] as NSDictionary)
        XCTAssertEqual(QuickComposeT3Request.outgoing("hi", ultrathink: false), "hi")
        XCTAssertEqual(QuickComposeT3Request.outgoing("hi", ultrathink: true), "Ultrathink: hi")
        XCTAssertEqual(QuickComposeT3Request.outgoing("ULTRATHINK: hi", ultrathink: true), "ULTRATHINK: hi")
    }

    func testHistoryKeepsOnlyThePersonsAndTheBotsWords() {
        let shown = feed([threadSnapshot("2", [
            item("late", 9, "the answer", bot: true, ["streaming": true]),
            item("mine", 1, "  hello ![shot](t3-context://a/b) ", ["startedAt": "2026-12-21T09:00:00.000Z", "senderThreadId": NSNull(), "scheduledTaskId": NSNull()]),
            item("agent", 2, "from another Bot", ["createdBy": "agent"]),
            item("server", 3, "from the server", ["creationSource": "server"]),
            item("thread", 4, "from a thread", ["senderThreadId": "t9"]),
            item("linked", 5, "from a linked one", ["linkedSender": ["environmentId": "e"]]),
            item("routine", 6, "from a routine", ["scheduledTaskId": "task"]),
            item("compact", 7, "/compact", ["idleCompaction": "auto"]),
            item("think", 8, "Ultrathink: why?"),
            item("back", 10, "taken back"),
            item("blank", 11, "  \n"),
            item("files", 12, "", ["attachments": [["id": "a"], ["id": "b"]]]),
            ["id": "tool", "type": "command_execution", "ordinal": 13, "text": "ls"],
        ], runs: [["id": "r-back", "status": "rolled_back"], ["id": "r-mine", "status": "completed"]])]).history(slug: "oss", version: "s1")
        XCTAssertEqual(shown.messages.map(\.id), ["mine", "think", "late", "files"])
        XCTAssertEqual(shown.messages.map(\.text), ["hello", "why?", "the answer", ""])
        XCTAssertEqual(shown.messages.map(\.role), [.user, .user, .bot, .user])
        XCTAssertEqual(shown.messages.map(\.streaming), [false, false, true, false])
        XCTAssertEqual(shown.messages[3].attachments, 2)
        XCTAssertEqual(shown.messages[0].at, QuickComposeHistory.date("2026-12-21T09:00:00.000Z"), "when it started, else when it changed")
        XCTAssertNotNil(shown.messages[1].at)
        XCTAssertTrue(shown.loaded)
        XCTAssertFalse(shown.more)
    }

    func testHistoryReadsTheVisibleItemsAndTheNewestForty() {
        let rows = (1...45).map { ["item": item("m\($0)", $0, "text \($0)", bot: $0 % 2 == 0)] }
        let frame = chunk("2", ["kind": "snapshot", "projection": ["visibleTurnItems": rows, "turnItems": [item("hidden", 99, "not shown")], "runs": [Any]()]])
        let history = feed([frame]).history(slug: "oss", version: "s1")
        XCTAssertEqual(history.messages.count, QuickComposeHistory.maxMessages)
        XCTAssertEqual(history.messages.first?.id, "m6")
        XCTAssertEqual(history.messages.last?.id, "m45")
        XCTAssertTrue(history.more)
        XCTAssertTrue(feed([threadSnapshot("2", [item("a", 1, "x")], more: true)]).history(slug: "oss", version: "s1").more, "T3 holds older ones back")
    }

    func testAChatThatStreamsForLongHoldsNoMoreThanItsBounds() {
        var feed = feed([threadSnapshot("2", (1...200).map { item("m\($0)", $0, "text \($0)", bot: true) }, runs: (1...200).map { ["id": "r-m\($0)", "status": "completed"] })])
        XCTAssertEqual(feed.items.count, QuickComposeT3Feed.maxItems, "however much comes at once")
        func apply(_ event: [String: Any]) { for answer in QuickComposeT3Event.parse(json([chunk("2", ["kind": "event", "event": event])])) { feed.apply(answer) } }
        for n in 201...600 {
            apply(["type": "turn-item.updated", "payload": item("m\(n)", n, "", bot: true, ["streaming": true])])
            apply(["type": "turn-item.updated", "payload": item("m\(n)", n, "text \(n)", bot: true)])
            apply(["type": "run.updated", "payload": ["id": "r-m\(n)", "status": "completed"]])
            XCTAssertLessThanOrEqual(feed.items.count, QuickComposeT3Feed.maxItems)
            XCTAssertLessThanOrEqual(feed.ended.count, QuickComposeT3Feed.maxItems + 1)
        }
        for n in 601...700 { apply(["type": "turn-item.updated", "payload": item("t\(n)", n, " ", bot: true)]) }
        XCTAssertEqual(feed.messages.kept.map(\.id), (561...600).map { "m\($0)" }, "and still the newest forty")
        XCTAssertTrue(feed.history(slug: "oss", version: "s1").more)
        XCTAssertTrue(feed.finished.contains("r-m600"))
        // Turns taken back are filled up from what is held.
        for n in 591...600 { apply(["type": "run.updated", "payload": ["id": "r-m\(n)", "status": "rolled_back"]]) }
        XCTAssertEqual(feed.messages.kept.map(\.id), (551...590).map { "m\($0)" })
        // An old message changing late does not push a newer one out.
        apply(["type": "turn-item.updated", "payload": item("m3", 3, "edited", bot: true)])
        XCTAssertEqual(feed.items.count, QuickComposeT3Feed.maxItems)
        XCTAssertEqual(feed.messages.kept.map(\.id), (551...590).map { "m\($0)" })
    }

    func testARunIsHereToItsEndOnlyWithItsReply() {
        func finished(_ status: String, _ items: [[String: Any]]) -> Bool { feed([threadSnapshot("2", items, runs: [["id": "r1", "status": status]])]).finished == ["r1"] }
        let reply = item("a", 2, "Done.", bot: true, ["runId": "r1"]), ask = item("q", 1, "go", ["runId": "r1"])
        XCTAssertTrue(finished("completed", [ask, reply]))
        XCTAssertFalse(finished("completed", [ask]), "its reply is still on the way")
        XCTAssertFalse(finished("completed", [ask, item("a", 2, "Do", bot: true, ["runId": "r1", "streaming": true])]))
        XCTAssertFalse(finished("running", [ask, reply]), "that may not be its last word")
        XCTAssertTrue(finished("failed", [ask]), "none need come")
    }

    func testLongTextIsCutBetweenWholeCharacters() {
        // One unit before the limit sits in the middle of each of these.
        for (name, unit) in [("a surrogate pair", "\u{1F916}"), ("a joined emoji", "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}"), ("an accent", "e\u{301}")] {
            for lead in ["", "a", "ab"] {
                let clipped = QuickComposeHistory.clip(lead + String(repeating: unit, count: 4_000))
                XCTAssertLessThanOrEqual(clipped.utf16.count, QuickComposeHistory.maxText, name)
                XCTAssertGreaterThan(clipped.utf16.count, QuickComposeHistory.maxText - 12, name)
                XCTAssertTrue(clipped.hasSuffix("\u{2026}"), name)
                XCTAssertFalse(clipped.unicodeScalars.contains("\u{FFFD}"), name)
                XCTAssertEqual(Set(clipped.dropFirst(lead.count).dropLast()), [Character(unit)], "\(name): only whole ones")
            }
        }
        let endless = QuickComposeHistory.clip("e" + String(repeating: "\u{301}", count: 6_000))
        XCTAssertGreaterThan(endless.utf16.count, 3_000, "one endless character is still cut, between its marks")
        XCTAssertLessThanOrEqual(endless.utf16.count, QuickComposeHistory.maxText)
        XCTAssertEqual(QuickComposeHistory.clip(String(repeating: "a", count: 4_000)).count, 4_000)
    }

    func testFeedFollowsAReplyAsItStreamsAndATurnTakenBack() {
        var feed = feed([threadSnapshot("2", [item("q", 1, "why?")])])
        func apply(_ value: [String: Any], request: String = "2") {
            for answer in QuickComposeT3Event.parse(json([chunk(request, value)])) { feed.apply(answer) }
        }
        func texts() -> [String] { feed.messages.kept.map(\.text) }
        let changes = feed.changes
        apply(["kind": "event", "sequence": 5, "event": ["type": "turn-item.updated", "payload": item("a", 2, "Bec", bot: true, ["streaming": true])]])
        XCTAssertEqual(texts(), ["why?", "Bec"])
        apply(["kind": "event", "sequence": 6, "event": ["type": "turn-item.updated", "payload": item("a", 2, "Because.", bot: true)]])
        XCTAssertEqual(texts(), ["why?", "Because."])
        XCTAssertEqual(feed.messages.kept.last?.streaming, false)
        XCTAssertEqual(feed.changes, changes + 2)
        apply(["kind": "event", "sequence": 6, "event": ["type": "turn-item.updated", "payload": item("a", 2, "Because.", bot: true)]])
        apply(["kind": "event", "sequence": 7, "event": ["type": "turn-item.updated", "payload": item("x", 3, "old chat", bot: true)]], request: "7")
        XCTAssertEqual(feed.changes, changes + 2, "nothing new, and nothing from another subscription")
        apply(["kind": "event", "sequence": 8, "event": ["type": "run.updated", "payload": ["id": "r-a", "status": "rolled_back"]]])
        XCTAssertEqual(texts(), ["why?"])
        XCTAssertEqual(QuickComposeT3Event.parse("<html>"), [])
        XCTAssertEqual(QuickComposeT3Event.parse(#"[{"_tag":"Pong"},{"_tag":"Defect","defect":"x"},7]"#), [])
    }

    func testStatusMatchesThePagesBotStatus() {
        func status(_ body: [String: Any]) -> QuickComposeActivity { QuickComposeT3Shell.activity(["status": "completed", "latestRunCompletedAt": NSNull()].merging(body) { $1 }) }
        let reply: ([String: Any]) -> [String: Any] = { ["role": "assistant", "text": "Done.", "updatedAt": "2026-12-21T10:00:00.000Z"].merging($0) { $1 } }
        XCTAssertEqual(status(["pendingRuntimeRequest": ["id": "q"], "status": "running"]), .waiting)
        for run in ["preparing", "queued", "starting", "running", "waiting"] { XCTAssertEqual(status(["status": run]), .working, run) }
        XCTAssertEqual(status(["status": "running", "activityRunStatus": "completed"]), .idle, "the run that counts is over")
        XCTAssertEqual(status(["latestRunCompletedAt": "2026-12-21T10:00:00.000Z", "lastVisitedAt": "2026-12-21T09:00:00.000Z"]), .unread)
        XCTAssertEqual(status(["latestRunCompletedAt": "2026-12-21T10:00:00.000Z", "lastVisitedAt": NSNull()]), .unread)
        XCTAssertEqual(status(["latestRunCompletedAt": "2026-12-21T10:00:00.000Z", "lastVisitedAt": "2026-12-21T10:00:01.000Z"]), .idle)
        XCTAssertEqual(QuickComposeT3Shell.activity(["status": "completed", "latestVisibleMessage": reply([:])]), .unread, "an older T3 only has the message")
        XCTAssertEqual(QuickComposeT3Shell.activity(["status": "completed", "latestVisibleMessage": reply(["role": "user"])]), .idle)
        XCTAssertEqual(status(["settledOverride": "settled"]), .done)
        XCTAssertEqual(status(["settledAt": "2026-12-21T10:00:00.000Z"]), .done)
        XCTAssertEqual(status(["settledAt": "2026-12-21T10:00:00.000Z", "settledOverride": "active"]), .idle)
        XCTAssertEqual(status(["settledOverride": "settled", "status": "failed"]), .failed)
        XCTAssertEqual(status(["status": "failed"]), .failed)
        XCTAssertEqual(status(["lastErrorClass": "usage"]), .failed)
        // shared/routine-pass.mts
        for quiet in ["(pass)", "**(PASS)**", "Doesn't qualify. (pass)", "Long report.\n\n\"(pass)\".\n"] { XCTAssertTrue(QuickComposeT3Shell.isQuietPass(quiet), quiet) }
        for loud in ["", "- lint (pass)", "(pass)\nAnd one more thing", "all checks (pass)", "pass"] { XCTAssertFalse(QuickComposeT3Shell.isQuietPass(loud), loud) }
    }

    /// `quietRoutinePass` and `botStatus` in web/src/store/botsSlice.ts.
    func testQuietPassNeedsItsRoutineAndHidesNoFailure() {
        let bots = [QuickComposeT3Bot(slug: "oss", threadId: "t1")]
        let pass: [String: Any] = ["role": "assistant", "text": "Nothing new. (pass)", "updatedAt": "2026-12-21T10:00:00.000Z"]
        /// The dot of a Bot whose chat on screen has `messages`.
        func status(_ body: [String: Any], _ messages: [[String: Any]]) -> QuickComposeActivity? {
            let thread = ["id": "t1", "status": "completed", "latestRunId": "r2", "latestRunCompletedAt": "2026-12-21T10:00:00.000Z", "latestVisibleMessage": pass].merging(body) { $1 }
            return feed([chunk("1", ["kind": "snapshot", "snapshot": ["threads": [thread]]]), threadSnapshot("2", messages)]).presence(of: bots, on: nil)?["oss"]
        }
        let routine = item("sent", 1, "Check the feed", ["runId": "r2", "scheduledTaskId": "task"])
        XCTAssertEqual(status([:], [routine]), .idle, "the routine's own run ended quietly")
        XCTAssertEqual(status([:], [item("mine", 1, "say (pass)", ["runId": "r2"])]), .unread, "a person asked for it")
        XCTAssertEqual(status([:], []), .unread, "not known to be a routine's")
        XCTAssertEqual(status([:], [item("sent", 1, "Check", ["runId": "r1", "scheduledTaskId": "task"])]), .unread, "an earlier run was the routine's")
        XCTAssertEqual(status(["latestRunId": NSNull()], [routine]), .unread)
        XCTAssertEqual(status(["status": "running"], [routine]), .working)
        XCTAssertEqual(status(["pendingRuntimeRequest": ["id": "q"]], [routine]), .waiting)

        // The run after a quiet one failed before it said anything, so "(pass)" is still the last word.
        let seen = ["lastVisitedAt": "2026-12-21T11:00:00.000Z"]
        for failure in [["status": "failed"], ["lastErrorClass": "usage"]] {
            for messages in [[routine], []] {
                XCTAssertEqual(status(failure.merging(seen) { $1 }, messages), .failed, "\(failure)")
                XCTAssertEqual(status(failure, messages), .unread, "as the page shows a failure nobody has seen")
            }
        }
        XCTAssertEqual(status(["status": "failed", "settledOverride": "settled"].merging(seen) { $1 }, [routine]), .failed)
    }

    func testRoutineRunsAreKnownAsTheyStartAndStayKnown() {
        let bots = [QuickComposeT3Bot(slug: "oss", threadId: "t1")]
        var feed = feed([threadSnapshot("2", [])])
        func apply(_ request: String, _ value: [String: Any]) { for answer in QuickComposeT3Event.parse(json([chunk(request, value)])) { feed.apply(answer) } }
        apply("1", ["kind": "snapshot", "snapshot": ["threads": [["id": "t1", "status": "completed", "latestRunId": "r2", "latestRunCompletedAt": "2026-12-21T10:00:00.000Z",
                                                                    "latestVisibleMessage": ["role": "assistant", "text": "(pass)"]] as [String: Any]]]])
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"], .unread)
        let changes = feed.changes
        apply("2", ["kind": "event", "event": ["type": "turn-item.updated", "payload": item("sent", 1, "Check", ["runId": "r2", "scheduledTaskId": "task"])]])
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"], .idle)
        XCTAssertGreaterThan(feed.changes, changes, "the popover hears of it")
        feed.follow(request: "3")
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"], .idle, "another Bot on screen changes nothing")
    }

    func testInterruptEndsAStreamButConfirmsNoCommand() throws {
        func problem(_ exit: [String: Any]) -> QuickComposeT3Problem? { QuickComposeT3Problem(exit: exit) }
        XCTAssertNil(problem(["_tag": "Success", "value": [String: Any]()]))
        let interrupted = try XCTUnwrap(problem(["_tag": "Failure", "cause": [["_tag": "Interrupt", "fiberId": 3]]]), "never a success")
        XCTAssertTrue(interrupted.interrupted)
        let mixed = try XCTUnwrap(problem(["_tag": "Failure", "cause": [["_tag": "Interrupt"], ["_tag": "Fail", "error": ["message": "Busy"]]]]))
        XCTAssertFalse(mixed.interrupted)
        XCTAssertEqual(mixed.message, "Busy")
        // A stream T3 ends is connected again, not shown as a chat that failed.
        let ended = feed([threadSnapshot("2", [item("a", 1, "hi")]), ["_tag": "Exit", "requestId": "2", "exit": ["_tag": "Failure", "cause": [["_tag": "Interrupt"]]]]])
        XCTAssertEqual(ended.broken, .failed("Reconnecting"))
        XCTAssertFalse(ended.failed)
    }

    func testOnlyAMachineIdTheGatewayTakesIsRoutable() {
        for id in ["laptop", "Lap-Top_9", String(repeating: "x", count: 128)] { XCTAssertTrue(QuickComposeT3Bot(slug: "a", threadId: "t", environmentId: id).isRoutable, id) }
        for id in [nil, "", "local"] { XCTAssertTrue(QuickComposeT3Bot(slug: "a", threadId: "t", environmentId: id).isRoutable) }
        for id in ["lap/top", "..", "a?b", "a#b", "a%2Fb", "a b", "a\n", "\u{E9}", String(repeating: "x", count: 129)] {
            let bot = QuickComposeT3Bot(slug: "a", threadId: "t", environmentId: id)
            XCTAssertFalse(bot.isRoutable, id)
            XCTAssertNotNil(bot.environmentId, "never taken for the gateway's own machine")
        }
    }

    func testAVisitIsTheOneThePageSends() throws {
        let frame = object(QuickComposeT3Request.visit(id: "4", threadId: "t1", commandId: "c1", at: "2026-12-21T10:00:01.500Z"))
        XCTAssertEqual(frame?["tag"] as? String, "orchestration.dispatchCommand")
        // T3's own time for the run that was seen, not the clock's.
        XCTAssertEqual(frame?["payload"] as? NSDictionary, ["type": "thread.visit", "threadId": "t1", "commandId": "c1", "visitedAt": "2026-12-21T10:00:01.500Z"] as NSDictionary)
        let page = try repositoryFile("web/src/lib/messageDelivery.ts")
        for part in ["\"steer\"", "\"start_immediately\"", "30_000"] { XCTAssertTrue(page.contains(part), part) }
    }

    func testTheBotListTellsASignOutFromAFailure() {
        for answer in [["redirected": true, "status": 0, "body": ""], ["redirected": true, "status": 200, "body": "<html>Sign in</html>"]] as [[String: Any]] {
            XCTAssertEqual(QuickComposeBotList(answer), .signedOut)
        }
        for status in [302, 307, 401, 403] { XCTAssertEqual(QuickComposeBotList(["redirected": false, "status": status]), .signedOut, "\(status)") }
        XCTAssertEqual(QuickComposeBotList(["redirected": false, "status": 502, "body": ""]), .failed)
        XCTAssertEqual(QuickComposeBotList(["redirected": false, "status": 200, "body": "<html>"]), .failed)
        XCTAssertEqual(QuickComposeBotList(nil), .failed, "another page, or one still loading")
        XCTAssertEqual(QuickComposeBotList(["redirected": false, "status": 200, "body": #"{"bots":[]}"#]), .bots([]))
    }

    func testTheBotListKeepsWhatThePopoverNeeds() throws {
        let body = #"""
        {"bots":[
          {"slug":"oss","name":"OSS","pinned":true,"primary":true,"shape":"star","color":"green","mainThreadId":"t1","environmentId":"local","token":"x"},
          {"slug":"far","name":7,"hidden":true,"avatarImage":"a.png","mainThreadId":"t2","environmentId":"laptop","activeEnvironmentId":"desk"},
          {"slug":"archived:t9","name":"Old"}, {"slug":"../api","name":"Path"}, {"slug":"oss","name":"Twice"}, {"name":"No slug"}, 7
        ]}
        """#
        let bots = try XCTUnwrap(QuickComposeBotList.decode(Data(body.utf8)))
        XCTAssertEqual(bots.map(\.bot.slug), ["oss", "far"], "one bad entry does not lose the rest")
        XCTAssertEqual(bots[0].bot, QuickComposeBot(slug: "oss", name: "OSS", pinned: true, primary: true, look: QuickComposeLook(shape: "star", color: "green")))
        XCTAssertEqual(bots[0].place, QuickComposeT3Bot(slug: "oss", threadId: "t1"))
        XCTAssertEqual(bots[1].bot.name, "far")
        XCTAssertTrue(bots[1].hidden && bots[1].bot.look.usesImage)
        XCTAssertEqual(bots[1].place, QuickComposeT3Bot(slug: "far", threadId: "t2", environmentId: "desk"))
        XCTAssertNil(QuickComposeBotList.decode(Data("[]".utf8)))
    }

    func testPresenceCoversTheBotsOnThatMachineOnly() {
        let bots = [QuickComposeT3Bot(slug: "oss", threadId: "t1", environmentId: "local"), QuickComposeT3Bot(slug: "new", threadId: nil),
                    QuickComposeT3Bot(slug: "gone", threadId: "t9"), QuickComposeT3Bot(slug: "far", threadId: "t2", environmentId: "laptop")]
        var feed = feed([])
        XCTAssertNil(feed.presence(of: bots, on: nil), "not known yet")
        func apply(_ value: [String: Any]) { for answer in QuickComposeT3Event.parse(json([chunk("1", value)])) { feed.apply(answer) } }
        apply(["kind": "snapshot", "snapshot": ["threads": [["id": "t1", "status": "running"], ["id": "t2", "status": "failed"]]]])
        XCTAssertEqual(feed.presence(of: bots, on: nil), ["oss": .working, "new": .new, "gone": .new])
        XCTAssertEqual(feed.presence(of: bots, on: "laptop"), ["far": .failed])
        apply(["kind": "snapshot", "resolvedRepositoryIdentityRoots": [Any](), "snapshot": ["threads": [Any](), "projects": [Any]()]])
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"], .working, "a list of projects empties nothing")
        apply(["kind": "thread.updated", "thread": ["id": "t1", "status": "completed", "latestRunCompletedAt": NSNull()]])
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"], .idle)
        apply(["kind": "thread.removed", "threadId": "t1"])
        XCTAssertEqual(feed.presence(of: bots, on: nil)?["oss"], .new)
    }

    func testScriptChecksTheOriginBeforeItConnectsOrSends() throws {
        let source = QuickComposeT3Script.source
        let check = try XCTUnwrap(source.range(of: "if (location.origin !== origin) return"))
        for use in ["new WebSocket", "JSON.parse(frames)", "action === \"dispatch\""] {
            XCTAssertLessThan(check.lowerBound, try XCTUnwrap(source.range(of: use)).lowerBound, use)
        }
        XCTAssertFalse(source.contains("document.cookie"))
        XCTAssertFalse(source.contains("fetch("))
        let read = QuickComposeT3Script.arguments(.read, link: 3, environment: "laptop", frames: ["{}"], threads: ["t\"1"])
        XCTAssertEqual(read, ["action": "read", "link": "3", "environment": "laptop", "frames": #"["{}"]"#, "threads": #"["t\"1"]"#])
        XCTAssertEqual(QuickComposeT3Script.arguments(.close, link: 3)["frames"], "[]", "closing carries nothing")
        XCTAssertLessThan(QuickComposeT3Script.readMilliseconds, QuickComposeT3Script.leaseMilliseconds)
    }

    func testAReplacedSendIdIsWhatARetryUses() {
        var state = QuickComposeState()
        state.bind(origin: "a")
        XCTAssertEqual(state.messageId(slug: "oss", text: "hi") { "id-1" }, "id-1")
        state.replaceSend(messageId: "id-1", with: "id-2")
        XCTAssertEqual(state.messageId(slug: "oss", text: "hi") { "id-3" }, "id-2")
        state.replaceSend(messageId: "id-1", with: "id-4")
        XCTAssertEqual(state.pendingSends.last { $0.slug == "oss" }?.messageId, "id-2", "an id nobody waits for changes nothing")
        state.confirmSend(messageId: "id-2")
        XCTAssertTrue(state.pendingSends.isEmpty)
    }

    func testASnapshotWithoutStatusesKeepsTheLastOnes() {
        var state = QuickComposeState()
        state.bind(origin: "a")
        state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS")], ticket: state.beginLoad())
        let history = QuickComposeHistory(slug: "oss", version: "s1", loaded: true, messages: [])
        state.apply(history: history, presence: ["oss": .working], epoch: state.epoch)
        state.apply(history: history, presence: nil, epoch: state.epoch)
        XCTAssertEqual(state.presence["oss"], .working)
    }
}

/// The app's side of the T3 client: a Bot list and a page that answers its script, by hand.
@MainActor
private final class FakeT3Page: QuickComposeT3Page {
    var bots: QuickComposeBotList
    /// What was posted on an open link.
    var posted: [String] = []
    /// Answers for the next reads or sends, in order; with none left the ask waits for `answer`.
    var replies: [QuickComposeT3Reply?] = []
    var asked: [[String: String]] = []
    /// The links closed on their own.
    var closed: [String] = []
    /// Every close of everything, sends included.
    var ended: [String] = []
    /// What every further read brings, once `replies` are used up: T3 that never falls silent.
    var chatter: QuickComposeT3Reply?
    var listed = 0
    /// Runs while the Bot list is on its way.
    var whileListing: (() -> Void)?
    private var waiting: [(action: String?, reply: CheckedContinuation<QuickComposeT3Reply?, Never>)] = []

    init(_ bots: [QuickComposeT3Bot]) { self.bots = Self.list(bots) }

    static func list(_ bots: [QuickComposeT3Bot]) -> QuickComposeBotList {
        .bots(bots.map { QuickComposeListedBot(bot: QuickComposeBot(slug: $0.slug, name: $0.slug), hidden: false, place: $0) })
    }

    func quickComposeBots() async -> QuickComposeBotList {
        listed += 1
        await Task.yield()
        whileListing?()
        return bots
    }

    func runT3(_ arguments: [String: String]) async -> QuickComposeT3Reply? {
        asked.append(arguments)
        if !replies.isEmpty { return replies.removeFirst() }
        if let chatter {
            await Task.yield()
            return chatter
        }
        return await withCheckedContinuation { waiting.append((arguments["action"], $0)) }
    }

    func tellT3(_ arguments: [String: String]) {
        if arguments["action"] == "post" {
            posted.append("\(arguments["link"] ?? "") \(arguments["frames"] ?? "")")
            return
        }
        // As the script does: a read on a closed link answers so, and `end` takes the sends along.
        if arguments["action"] == "end" {
            ended.append(arguments["link"] ?? "")
            answer(QuickComposeT3Reply(ok: false, reason: endedReason), to: "dispatch")
        } else {
            XCTAssertEqual(arguments["action"], "close")
            closed.append(arguments["link"] ?? "")
        }
        answer(QuickComposeT3Reply(ok: false, reason: "closed"), to: "read")
    }

    /// What a send answers when it is ended: "closed" before it left, else "unconfirmed".
    var endedReason = "closed"

    func answer(_ reply: QuickComposeT3Reply?, to action: String? = nil) {
        let asks = waiting.filter { action == nil || $0.action == action }
        waiting.removeAll { action == nil || $0.action == action }
        for ask in asks { ask.reply.resume(returning: reply) }
    }

    /// Until the client waits on the page.
    func untilAsked(_ count: Int) async { while asked.count < count { await Task.yield() } }

    func tags(_ index: Int) -> [String] {
        let frames = (try? JSONDecoder().decode([String].self, from: Data((asked[index]["frames"] ?? "").utf8))) ?? []
        return frames.map { frame in
            let body = (try? JSONSerialization.jsonObject(with: Data(frame.utf8))) as? [String: Any]
            let payload = body?["payload"] as? [String: Any]
            let name = body?["tag"] as? String ?? "\(body?["_tag"] as? String ?? "") \(body?["requestId"] as? String ?? "")"
            return [name, payload?["threadId"] as? String].compactMap { $0 }.joined(separator: " ")
        }
    }
}

@MainActor
final class QuickComposeT3ClientTests: XCTestCase {
    private let fleet = [QuickComposeT3Bot(slug: "oss", threadId: "t-oss"), QuickComposeT3Bot(slug: "career", threadId: "t-career"),
                         QuickComposeT3Bot(slug: "far", threadId: "t-far", environmentId: "laptop"), QuickComposeT3Bot(slug: "new", threadId: nil)]

    private func thread(_ request: String, _ texts: [String]) -> String {
        let items = texts.enumerated().map { #"{"id":"m\#($0.offset)","type":"assistant_message","ordinal":\#($0.offset),"text":"\#($0.element)"}"# }
        return #"{"_tag":"Chunk","requestId":"\#(request)","values":[{"kind":"snapshot","projection":{"turnItems":[\#(items.joined(separator: ","))]}}]}"#
    }

    private let shell = #"{"_tag":"Chunk","requestId":"1","values":[{"kind":"snapshot","snapshot":{"threads":[{"id":"t-oss","status":"running"}]}}]}"#

    /// A conversation with these runs by status, and the whole replies of some.
    private func runs(_ request: String, _ runs: [String: String], replied: [String]) -> String {
        let items = replied.map { #"{"id":"m-\#($0)","type":"assistant_message","ordinal":1,"runId":"\#($0)","text":"done"}"# }
        let states = runs.map { #"{"id":"\#($0.key)","status":"\#($0.value)"}"# }
        return #"{"_tag":"Chunk","requestId":"\#(request)","values":[{"kind":"snapshot","projection":{"turnItems":[\#(items.joined(separator: ","))],"runs":[\#(states.joined(separator: ","))]}}]}"#
    }

    private func news(_ frames: String...) -> QuickComposeT3Reply { QuickComposeT3Reply(ok: true, frames: "[\(frames.joined(separator: ","))]") }

    private func exit(_ body: String) -> QuickComposeT3Reply { news(#"{"_tag":"Exit","requestId":"1","exit":\#(body)}"#) }

    /// The snapshot's words, or nil for any other answer.
    private func texts(_ reply: QuickComposeWatchReply) -> [String]? {
        guard case .snapshot(let history, _, _) = reply else { return nil }
        return history.messages.map(\.text)
    }

    private func version(_ reply: QuickComposeWatchReply) -> String {
        guard case .snapshot(let history, _, _) = reply else { return "" }
        return history.version
    }

    func testAWatchReadsTheBotsThenOneConversationOverOneSocket() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        // The statuses may come first: nothing is shown before the chat itself is here.
        page.replies = [news(shell), news(thread("2", ["hello"])), news()]
        let first = await client.watch(slug: "oss", since: "")
        XCTAssertEqual(texts(first), ["hello"])
        guard case .snapshot(let history, let presence, _) = first else { return XCTFail("\(first)") }
        XCTAssertEqual(history.slug, "oss")
        XCTAssertLessThanOrEqual(history.version.count, 16)
        XCTAssertEqual(presence?["oss"], .working)
        XCTAssertNil(presence?["far"], "another machine's status is not known here")
        XCTAssertEqual(page.tags(0), ["orchestration.subscribeShell", "orchestration.subscribeThread t-oss"])
        XCTAssertEqual(page.tags(1), [], "each subscription goes out once")
        XCTAssertEqual(page.asked[0]["threads"], #"["t-oss","t-career"]"#)
        XCTAssertEqual(page.asked[0]["environment"], "")
        let quiet = await client.watch(slug: "oss", since: history.version)
        XCTAssertEqual(quiet, .unchanged)
        XCTAssertEqual(page.listed, 1)
        XCTAssertEqual(Set(page.asked.map { $0["link"] }), ["1"])
        XCTAssertTrue(client.isOpen)
        XCTAssertEqual(page.closed, [])
    }

    func testSwitchingBotsMovesTheOneSubscription() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        page.replies = [news(shell, thread("2", ["hello"]))]
        let first = await client.watch(slug: "oss", since: "")
        // The old chat's ask is still waiting in the page when the person switches.
        let old = Task { await client.watch(slug: "oss", since: self.version(first)) }
        await page.untilAsked(2)
        old.cancel()
        let next = Task { await client.watch(slug: "career", since: "") }
        await page.untilAsked(3)
        XCTAssertEqual(page.tags(2), ["Interrupt 2", "orchestration.subscribeThread t-career"])
        page.answer(news(thread("2", ["late, for the old chat"]), thread("3", ["career"])))
        let (left, came) = (await old.value, await next.value)
        XCTAssertEqual(left, .closed)
        XCTAssertEqual(texts(came), ["career"])
        XCTAssertNotEqual(version(came), version(first))
        XCTAssertEqual(page.closed, [], "the same machine keeps its socket")

        // A Bot on another machine has its own, and the first one goes.
        page.replies = [news(thread("2", ["far away"]))]
        let far = await client.watch(slug: "far", since: "")
        XCTAssertEqual(texts(far), ["far away"])
        XCTAssertEqual(page.closed, ["1"])
        XCTAssertEqual(page.asked.last?["environment"], "laptop")
        XCTAssertEqual(page.asked.last?["link"], "2")

        page.replies = [news(shell)]
        let new = await client.watch(slug: "new", since: "")
        XCTAssertEqual(texts(new), [], "no conversation yet: an empty chat, with nothing to wait for")
        XCTAssertEqual(page.closed, ["1", "2"])
    }

    func testClosingEndsTheSocketAndWhatIsOnItsWay() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        client.close()
        XCTAssertEqual(page.closed + page.ended, [], "nothing was open")
        let watch = Task { await client.watch(slug: "oss", since: "") }
        await page.untilAsked(1)
        XCTAssertTrue(client.isOpen)
        client.close()
        XCTAssertFalse(client.isOpen)
        XCTAssertEqual(page.ended, ["1"])
        let ended = await watch.value
        XCTAssertEqual(ended, .closed)
        // Closed while the Bot list was still loading: no socket opens after it.
        page.whileListing = { client.close() }
        let late = await client.watch(slug: "oss", since: "")
        XCTAssertEqual(late, .closed)
        XCTAssertFalse(client.isOpen)
        XCTAssertEqual(page.asked.count, 1)
        // The next opening starts afresh, with a link the page has not closed.
        page.whileListing = nil
        page.replies = [news(shell, thread("2", ["again"]))]
        let again = await client.watch(slug: "oss", since: "")
        XCTAssertEqual(texts(again), ["again"])
        XCTAssertEqual(page.asked.last?["link"], "2")
    }

    func testASessionThatEndedIsNoticedAndLeavesNoSocket() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        page.replies = [news(shell, thread("2", ["hello"])), QuickComposeT3Reply(ok: false, reason: "failed")]
        let first = await client.watch(slug: "oss", since: "")
        // The gateway drops the sockets of a session that ended; the next connection asks for the Bots.
        let lost = await client.watch(slug: "oss", since: version(first))
        XCTAssertEqual(lost, .refused(.failed("Threebot did not answer.")))
        XCTAssertFalse(client.isOpen)
        page.bots = .signedOut
        let out = await client.watch(slug: "oss", since: "")
        XCTAssertEqual(out, .refused(.signedOut))
        let refused = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(refused, .signedOut)
        XCTAssertFalse(client.isOpen)
        XCTAssertEqual(page.asked.count, 2, "nothing was sent")
    }

    func testALostConnectionBringsTheChatBackUnderANewVersion() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        page.replies = [news(shell, thread("2", ["hello"])), nil, news(shell, thread("2", ["hello"]))]
        let first = await client.watch(slug: "oss", since: "")
        let left = await client.watch(slug: "oss", since: version(first))
        XCTAssertEqual(left, .closed, "the page was left")
        let back = await client.watch(slug: "oss", since: version(first))
        XCTAssertEqual(texts(back), ["hello"])
        XCTAssertNotEqual(version(back), version(first))
        page.bots = .failed
        client.close()
        let offline = await client.watch(slug: "oss", since: "")
        XCTAssertEqual(offline, .refused(.failed("Threebot did not answer.")))
        page.bots = .bots([])
        let unknown = await client.watch(slug: "oss", since: "")
        XCTAssertEqual(unknown, .refused(.unknownBot))
    }

    func testFailedChatSubscriptionAfterLoadingReconnectsWithBackoff() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        let failure = #"{"_tag":"Exit","requestId":"2","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"message":"Unavailable"}}]}}"#
        page.replies = [news(shell, thread("2", ["old"])), news(failure), news(shell, thread("2", ["new"]))]
        let first = await client.watch(slug: "oss", since: "")
        let lost = await client.watch(slug: "oss", since: version(first))
        XCTAssertEqual(lost, .refused(.failed("Reconnecting")))
        XCTAssertFalse(client.isOpen)
        var pace = QuickComposeWatchPace()
        XCTAssertTrue(pace.record(lost))
        XCTAssertEqual(pace.delay, 0.5)
        let back = await client.watch(slug: "oss", since: version(first))
        XCTAssertEqual(texts(back), ["new"])
        XCTAssertEqual(page.listed, 2)
    }

    func testAChatT3CannotShowFailsAloneAndAnOlderT3IsUnsupported() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        page.replies = [news(shell, #"{"_tag":"Exit","requestId":"2","exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"message":"Unknown thread"}}]}}"#)]
        let failed = await client.watch(slug: "oss", since: "")
        guard case .snapshot(let history, _, _) = failed else { return XCTFail("\(failed)") }
        XCTAssertEqual(history.phase, .failed)
        XCTAssertTrue(client.isOpen, "the other Bots' chats still work")
        client.close()
        page.replies = [news(#"{"_tag":"Exit","requestId":"1","exit":{"_tag":"Failure","cause":[{"_tag":"Die","defect":"Unknown request tag: orchestration.subscribeShell"}]}}"#)]
        let old = await client.watch(slug: "oss", since: "")
        XCTAssertEqual(old, .refused(.unsupported))
        XCTAssertFalse(client.isOpen)
    }

    /// The other Bots' statuses keep coming, but never the chat, and no read ever has to wait.
    func testStatusesWithoutTheChatEndInTime() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page, patience: .milliseconds(60))
        page.chatter = news(shell)
        let reply = await client.watch(slug: "oss", since: "")
        XCTAssertEqual(reply, .refused(.failed("Threebot did not answer.")))
        XCTAssertGreaterThan(page.asked.count, 1)
        XCTAssertEqual(page.closed, ["1"], "which ends the socket and its timers in the page")
        XCTAssertFalse(client.isOpen)
    }

    func testAReplyReadIsToldToT3OnceOnTheOpenLink() async throws {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        let read = QuickComposeNews(run: "r1", at: "2026-12-21T10:00:00.000Z")
        client.visit(slug: "oss", news: read)
        XCTAssertEqual(page.posted, [], "no link to say it on")
        page.replies = [news(shell, runs("2", ["r1": "completed", "r2": "completed"], replied: ["r1"]))]
        _ = await client.watch(slug: "oss", since: "")
        for _ in 0..<2 { client.visit(slug: "oss", news: read) }
        client.visit(slug: "career", news: read)
        client.visit(slug: "oss", news: QuickComposeNews(run: "r2", at: "2026-12-21T10:05:00.000Z"))
        client.visit(slug: "oss", news: QuickComposeNews(run: "from-before", at: "2026-12-21T09:00:00.000Z"))
        XCTAssertEqual(page.posted.count, 1)
        let post = try XCTUnwrap(page.posted.first)
        XCTAssertTrue(post.hasPrefix("1 ["))
        let frames = try JSONDecoder().decode([String].self, from: Data(post.dropFirst(2).utf8))
        let frame = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(frames[0].utf8)) as? [String: Any])
        XCTAssertEqual(frame["id"] as? String, "3", "after the two subscriptions")
        XCTAssertEqual((frame["payload"] as? [String: Any])?["threadId"] as? String, "t-oss")
        XCTAssertEqual((frame["payload"] as? [String: Any])?["visitedAt"] as? String, read.at)
        XCTAssertEqual(page.asked.count, 1, "and nothing waits for the answer")
        client.close()
        client.visit(slug: "oss", news: read)
        XCTAssertEqual(page.posted.count, 1)
    }

    /// T3 tells of a finished run on two subscriptions: the status may come before the reply.
    func testAReplyNobodySawIsNotMarkedReadByTheOneBeforeIt() async throws {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page), store = QuickComposeStore()
        store.onRead = { slug, news in client.visit(slug: slug, news: news) }
        store.state.bind(origin: "a")
        store.state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS", primary: true)], ticket: store.state.beginLoad())
        store.state.opened()
        func shell(_ run: String, _ at: String, visited: String) -> String {
            #"{"_tag":"Chunk","requestId":"1","values":[{"kind":"snapshot","snapshot":{"threads":[{"id":"t-oss","status":"completed","latestRunId":"\#(run)","latestRunCompletedAt":"\#(at)","lastVisitedAt":"\#(visited)"}]}}]}"#
        }
        func take(_ frames: String...) async {
            page.replies = [news(frames.joined(separator: ","))]
            guard case .snapshot(let history, let presence, let news) = await client.watch(slug: "oss", since: store.state.version(of: "oss")) else { return XCTFail("nothing new") }
            store.state.apply(history: history, presence: presence, news: news, epoch: store.state.epoch)
        }
        func draw() { store.state.showed(QuickComposeEnd(slug: "oss", newest: store.state.selectedHistory?.messages.last?.id, inView: true)) }
        func visits() -> [String] { page.posted.compactMap { post in post.range(of: #"2026-12-21T[0-9:.]+Z"#, options: .regularExpression).map { String(post[$0]) } } }
        let first = "2026-12-21T10:00:00.000Z", second = "2026-12-21T11:00:00.000Z", before = "2026-12-21T09:00:00.000Z"

        // The old reply is read, and T3 hears of exactly that one.
        await take(shell("r1", first, visited: before), runs("2", ["r1": "completed"], replied: ["r1"]))
        store.state.setDrawer(expanded: true)
        draw()
        XCTAssertEqual(visits(), [first])
        await take(shell("r1", first, visited: first))
        store.state.setDrawer(expanded: false)
        // The next run is over, and nothing of it is here.
        await take(shell("r2", second, visited: first))
        XCTAssertTrue(store.state.selectedUnread)
        XCTAssertEqual(visits(), [first], "nobody has seen it")
        // Not even an open chat has it: what is in view is the reply before.
        store.state.setDrawer(expanded: true)
        draw()
        XCTAssertTrue(store.state.selectedUnread)
        XCTAssertEqual(visits(), [first])
        store.state.setDrawer(expanded: false)
        // The run's own word comes, then its reply, behind the closed chat.
        await take(#"{"_tag":"Chunk","requestId":"2","values":[{"kind":"event","event":{"type":"run.updated","payload":{"id":"r2","status":"completed"}}}]}"#)
        await take(#"{"_tag":"Chunk","requestId":"2","values":[{"kind":"event","event":{"type":"turn-item.updated","payload":{"id":"m-r2","type":"assistant_message","ordinal":2,"runId":"r2","text":"new"}}}]}"#)
        draw()
        XCTAssertTrue(store.state.selectedUnread)
        XCTAssertEqual(visits(), [first])
        // Seen at last.
        store.state.setDrawer(expanded: true)
        XCTAssertFalse(store.state.selectedUnread)
        XCTAssertEqual(visits(), [first, second])
    }

    /// What a Bot says along the way is whole as well, and may be all there is of its run when T3 calls that over.
    func testAProgressMessageIsNotTheReplyItsRunEndsWith() async throws {
        let at = "2026-12-21T11:00:00.000Z"
        func shell(_ status: String, last: String, over: Bool) -> String {
            #"{"_tag":"Chunk","requestId":"1","values":[{"kind":"snapshot","snapshot":{"threads":[{"id":"t-oss","status":"\#(status)","latestRunId":"r1","latestRunCompletedAt":\#(over ? "\"\(at)\"" : "null"),"lastVisitedAt":"2026-12-21T09:00:00.000Z","latestVisibleMessage":{"id":"\#(last)","role":"assistant","text":"x","updatedAt":"\#(at)"}}]}}]}"#
        }
        func event(_ type: String, _ payload: String) -> String {
            #"{"_tag":"Chunk","requestId":"2","values":[{"kind":"event","event":{"type":"\#(type)","payload":\#(payload)}}]}"#
        }
        func says(_ id: String, _ ordinal: Int) -> String {
            #"{"id":"item-\#(id)","messageId":"\#(id)","type":"assistant_message","ordinal":\#(ordinal),"runId":"r1","text":"\#(id)","streaming":false}"#
        }
        let start = #"{"_tag":"Chunk","requestId":"2","values":[{"kind":"snapshot","projection":{"turnItems":[\#(says("progress", 1))],"runs":[{"id":"r1","status":"running"}]}}]}"#
        let over = event("run.updated", #"{"id":"r1","status":"completed"}"#)
        // The status names the final reply, or still the message before it. The chat closes before the run is
        // over, or after that with the reply still on its way.
        for (named, closesFirst) in [("final", true), ("progress", true), ("final", false)] {
            let way = "\(named) \(closesFirst)"
            let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page), store = QuickComposeStore()
            store.onRead = { slug, news in client.visit(slug: slug, news: news) }
            store.state.bind(origin: "a")
            store.state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS", primary: true)], ticket: store.state.beginLoad())
            store.state.opened()
            func take(_ frames: String...) async {
                page.replies = [news(frames.joined(separator: ","))]
                guard case .snapshot(let history, let presence, let news) = await client.watch(slug: "oss", since: store.state.version(of: "oss")) else { return XCTFail("nothing new") }
                store.state.apply(history: history, presence: presence, news: news, epoch: store.state.epoch)
                store.state.showed(QuickComposeEnd(slug: "oss", newest: store.state.selectedHistory?.messages.last?.id, inView: true))
            }
            store.state.setDrawer(expanded: true)
            await take(shell("running", last: "progress", over: false), start)
            XCTAssertEqual(store.state.selectedHistory?.messages.map(\.text), ["progress"], way)
            if closesFirst { store.state.setDrawer(expanded: false) }
            await take(shell("completed", last: named, over: true))
            await take(over)
            XCTAssertTrue(store.state.selectedUnread, way)
            XCTAssertEqual(page.posted, [], way)
            store.state.setDrawer(expanded: false)
            await take(event("turn-item.updated", says("final", 2)))
            XCTAssertTrue(store.state.selectedUnread, way)
            XCTAssertEqual(page.posted, [], "\(way): nobody has seen it")
            XCTAssertEqual(store.state.drawer.title(unread: store.state.selectedUnread), "1 new reply", way)
            store.state.setDrawer(expanded: true)
            XCTAssertFalse(store.state.selectedUnread, way)
            XCTAssertEqual(page.posted.count, 1, way)
            XCTAssertTrue(page.posted.first?.contains(at) == true, way)
        }
    }

    /// T3 names the final reply, and only that one will do: a progress message without an id of its own is not it.
    func testAProgressMessageWithoutAnIdDoesNotStandInForTheReplyT3Names() async throws {
        let at = "2026-12-21T11:00:00.000Z"
        func shell(_ status: String, last: String, over: Bool) -> String {
            #"{"_tag":"Chunk","requestId":"1","values":[{"kind":"snapshot","snapshot":{"threads":[{"id":"t-oss","status":"\#(status)","latestRunId":"r1","latestRunCompletedAt":\#(over ? "\"\(at)\"" : "null"),"lastVisitedAt":"2026-12-21T09:00:00.000Z","latestVisibleMessage":{"id":"\#(last)","role":"assistant","text":"x","updatedAt":"\#(at)"}}]}}]}"#
        }
        func event(_ type: String, _ payload: String) -> String {
            #"{"_tag":"Chunk","requestId":"2","values":[{"kind":"event","event":{"type":"\#(type)","payload":\#(payload)}}]}"#
        }
        let progress = #"{"id":"item-progress","type":"assistant_message","ordinal":1,"runId":"r1","text":"progress","streaming":false}"#
        let final = #"{"id":"item-final","messageId":"final","type":"assistant_message","ordinal":2,"runId":"r1","text":"final","streaming":false}"#
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page), store = QuickComposeStore()
        store.onRead = { slug, news in client.visit(slug: slug, news: news) }
        store.state.bind(origin: "a")
        store.state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS", primary: true)], ticket: store.state.beginLoad())
        store.state.opened()
        func draw() { store.state.showed(QuickComposeEnd(slug: "oss", newest: store.state.selectedHistory?.messages.last?.id, inView: true)) }
        func take(_ frames: String...) async {
            page.replies = [news(frames.joined(separator: ","))]
            guard case .snapshot(let history, let presence, let news) = await client.watch(slug: "oss", since: store.state.version(of: "oss")) else { return XCTFail("nothing new") }
            store.state.apply(history: history, presence: presence, news: news, epoch: store.state.epoch)
            draw()
        }
        // The progress message is read, and the chat closed.
        store.state.setDrawer(expanded: true)
        await take(shell("running", last: "progress", over: false),
                   #"{"_tag":"Chunk","requestId":"2","values":[{"kind":"snapshot","projection":{"turnItems":[\#(progress)],"runs":[{"id":"r1","status":"running"}]}}]}"#)
        store.state.setDrawer(expanded: false)
        await take(shell("completed", last: "final", over: true))
        await take(event("run.updated", #"{"id":"r1","status":"completed"}"#))
        // Open again before the final reply is here.
        store.state.setDrawer(expanded: true)
        draw()
        XCTAssertEqual(store.state.selectedHistory?.messages.map(\.text), ["progress"])
        XCTAssertTrue(store.state.selectedUnread)
        XCTAssertEqual(page.posted, [], "the final reply is not here yet")
        // Here at last, before the person's eyes.
        await take(event("turn-item.updated", final))
        XCTAssertEqual(store.state.selectedHistory?.messages.map(\.text), ["progress", "final"])
        XCTAssertFalse(store.state.selectedUnread)
        XCTAssertEqual(page.posted.count, 1)
        let post = try XCTUnwrap(page.posted.first)
        XCTAssertTrue(post.contains("thread.visit") && post.contains(at), post)
    }

    /// Read while the link was down, so T3 has not heard: what comes with the next link is not read by that.
    func testALaterReplyIsNotReadByTheOneBeforeItInTheSameRun() {
        var state = QuickComposeState()
        state.bind(origin: "a")
        state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS")], ticket: state.beginLoad())
        state.opened()
        state.setDrawer(expanded: true)
        let news = QuickComposeNews(run: "r1", at: "1")
        func take(_ ids: [String]) {
            state.apply(history: QuickComposeHistory(slug: "oss", version: "\(ids)", loaded: true, messages: ids.map { QuickComposeChatMessage(id: $0, role: .bot, text: $0, run: "r1") }, finished: ["r1"]),
                        presence: ["oss": .unread], news: ["oss": news], epoch: state.epoch)
        }
        func draw() { state.showed(QuickComposeEnd(slug: "oss", newest: state.selectedHistory?.messages.last?.id, inView: true)) }
        take(["m1"])
        draw()
        XCTAssertEqual(state.readHere, ["oss": news])
        state.setDrawer(expanded: false)
        take(["m1", "m2"])
        draw()
        XCTAssertEqual(state.readHere, [:])
        state.setDrawer(expanded: true)
        XCTAssertEqual(state.readHere, ["oss": news])
    }

    func testAReplyIsReadOnceItsRunIsOverBeforeAnOpenChatAndAFailureOnceSeen() {
        func state() -> QuickComposeState {
            var state = QuickComposeState()
            state.bind(origin: "a")
            state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS"), QuickComposeBot(slug: "far", name: "Far")], ticket: state.beginLoad())
            state.select("oss")
            state.opened()
            state.setDrawer(expanded: true)
            return state
        }
        let reply = QuickComposeChatMessage(id: "m1", role: .bot, text: "done", run: "r1"), ask = QuickComposeChatMessage(id: "q", role: .user, text: "go", run: "r2")
        let end = QuickComposeNews(run: "r1", at: "1"), failure = QuickComposeNews(run: "r2", at: "2")
        func apply(_ state: inout QuickComposeState, _ messages: [QuickComposeChatMessage], _ finished: Set<String>, _ news: QuickComposeNews?) {
            state.apply(history: QuickComposeHistory(slug: "oss", version: UUID().uuidString, loaded: true, messages: messages, finished: finished),
                        presence: ["oss": news == nil ? .working : .unread], news: news.map { ["oss": $0] } ?? [:], epoch: state.epoch)
        }
        // Its last words were in view, but nobody could know they were the last.
        var read = state()
        apply(&read, [reply], [], nil)
        read.showed(QuickComposeEnd(slug: "oss", newest: "m1", inView: true))
        read.setDrawer(expanded: false)
        apply(&read, [reply], ["r1"], end)
        XCTAssertEqual(read.readHere, [:])
        read.setDrawer(expanded: true)
        XCTAssertEqual(read.readHere, ["oss": end])
        read.setDrawer(expanded: false)
        // With the chat open as its run ends, they are read there and then.
        var open = state()
        apply(&open, [reply], [], nil)
        open.showed(QuickComposeEnd(slug: "oss", newest: "m1", inView: true))
        apply(&open, [reply], ["r1"], end)
        XCTAssertEqual(open.readHere, ["oss": end])
        // The next one fails without a word. Closed, nobody knows; open, the end of the chat is all there is.
        apply(&read, [reply, ask], ["r1", "r2"], failure)
        XCTAssertEqual(read.readHere, [:])
        read.setDrawer(expanded: true)
        read.showed(QuickComposeEnd(slug: "oss", newest: "q", inView: true))
        XCTAssertEqual(read.readHere, ["oss": failure])
        // News that came while another Bot was on screen is not in the copy kept of this one.
        var back = state()
        apply(&back, [reply], ["r1"], nil)
        back.showed(QuickComposeEnd(slug: "oss", newest: "m1", inView: true))
        back.select("far")
        back.apply(history: QuickComposeHistory(slug: "far", version: "f", loaded: true, messages: []), presence: ["oss": .unread], news: ["oss": failure], epoch: back.epoch)
        back.select("oss")
        back.showed(QuickComposeEnd(slug: "oss", newest: "m1", inView: true))
        XCTAssertTrue(back.selectedUnread)
    }

    func testAnAnswerToAnotherRequestConfirmsNothing() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        func success(_ id: String) -> String { #"{"_tag":"Exit","requestId":\#(id),"exit":{"_tag":"Success","value":{}}}"# }
        for (reply, expected) in [(news(success(#""3""#)), unsure), (news(success("3")), unsure), (news(#"{"_tag":"Exit","exit":{"_tag":"Success"}}"#), unsure),
                                  (news(success(#""3""#), success(#""1""#)), .done), (news(success("1")), .done)] {
            page.replies = [reply]
            let outcome = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("the id stays") }
            XCTAssertEqual(outcome, expected, "\(reply)")
        }
    }

    /// JSON's true and false are numbers to Foundation, which reads them as 1 and 0.
    func testTrueAndFalseAreNoRequestIds() async {
        func requests(_ id: String) -> [String] { QuickComposeT3Event.parse(#"[{"_tag":"Exit","requestId":\#(id),"exit":{"_tag":"Success"}}]"#).map(\.request) }
        XCTAssertEqual(requests("true"), [])
        XCTAssertEqual(requests("false"), [])
        XCTAssertEqual(requests("null"), [])
        XCTAssertEqual(requests("1"), ["1"])
        XCTAssertEqual(requests("0"), ["0"])
        XCTAssertEqual(requests(#""1""#), ["1"])
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        page.replies = [news(#"{"_tag":"Exit","requestId":true,"exit":{"_tag":"Success"}}"#)]
        let outcome = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("the id stays") }
        XCTAssertEqual(outcome, unsure)
    }

    /// Sends a draft to OSS as the popover does.
    private func send(_ state: inout QuickComposeState, _ client: QuickComposeT3Client, _ text: String = "hi") async -> QuickComposeOutcome {
        var id = state.messageId(slug: "oss", text: text)
        let first = id, target = state.pendingSend(slug: "oss", text: text)?.target
        var changed = state
        let outcome = await client.send(slug: "oss", text: text, messageId: id, target: target, session: client.session,
                                        track: { changed.trackSend(messageId: $0, to: $1) }, replace: { changed.replaceSend(messageId: first, with: $0); id = $0 })
        if outcome == .moved { changed.abandonSend(messageId: id) }
        if outcome == .done { changed.confirmSend(messageId: id) }
        state = changed
        return outcome
    }

    func testAnUnconfirmedSendNeverFollowsTheBotElsewhereByItself() async {
        let lost = QuickComposeT3Reply(ok: false, reason: "unconfirmed"), offline = QuickComposeT3Reply(ok: false, reason: "offline")
        let done = exit(#"{"_tag":"Success","value":{}}"#)
        for elsewhere in [QuickComposeT3Bot(slug: "oss", threadId: "t-far", environmentId: "laptop"), QuickComposeT3Bot(slug: "oss", threadId: "t-oss", environmentId: "laptop"),
                          QuickComposeT3Bot(slug: "oss", threadId: "t-next")] {
            let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
            var state = QuickComposeState()
            state.bind(origin: "a")
            state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS")], ticket: state.beginLoad(), sessionKey: Data([1]))
            page.replies = [lost, offline]
            let first = await send(&state, client)
            XCTAssertEqual(first, unsure)
            let id = state.pendingSends.last { $0.slug == "oss" }?.messageId ?? ""
            XCTAssertEqual(state.pendingSends.last { $0.slug == "oss" }?.target, QuickComposeT3Target(threadId: "t-oss"))
            // One more try that got nowhere does not undo that the first may have arrived. Nor does a reload.
            _ = await send(&state, client)
            XCTAssertEqual(state.pendingSends.last { $0.slug == "oss" }?.target, QuickComposeT3Target(threadId: "t-oss"))
            state.pageReloaded()
            state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS")], ticket: state.beginLoad(), sessionKey: Data([1]))

            page.bots = FakeT3Page.list([elsewhere])
            // Should it go out after all, that is a wrong count, not a test that hangs.
            page.replies = [done, done]
            let moved = await send(&state, client)
            XCTAssertEqual(moved, .moved)
            XCTAssertEqual(page.asked.count, 2, "nothing went to the other one")
            XCTAssertFalse(moved.sendStatus(botName: "OSS").contains("\u{2014}"))
            // Told so, they send it again: a message of its own.
            let again = await send(&state, client)
            XCTAssertEqual(again, .done)
            XCTAssertEqual(page.asked.count, 3)
            XCTAssertEqual(page.asked[2]["environment"], elsewhere.environmentId ?? "")
            XCTAssertTrue(page.asked[0]["frames"]?.contains(id) == true && page.asked[1]["frames"]?.contains(id) == true)
            XCTAssertFalse(page.asked[2]["frames"]?.contains(id) == true)
            XCTAssertTrue(state.pendingSends.isEmpty)
        }
    }

    /// The answer to one message is lost, another gets nowhere, and Undo brings the first one back.
    func testAnotherDraftThatGetsNowhereDoesNotForgetTheUnconfirmedOne() async {
        let lost = QuickComposeT3Reply(ok: false, reason: "unconfirmed"), done = exit(#"{"_tag":"Success","value":{}}"#)
        let laptop = QuickComposeT3Bot(slug: "oss", threadId: "t-far", environmentId: "laptop")
        for (way, reloads) in [("offline", false), ("offline", true), ("unlisted", false), ("unlisted", true), ("unconfirmed", false), ("unconfirmed", true)] {
            let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
            var state = QuickComposeState()
            state.bind(origin: "a")
            state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS")], ticket: state.beginLoad(), sessionKey: Data([1]))
            page.replies = [lost]
            _ = await send(&state, client, "A")
            let id = state.pendingSend(slug: "oss", text: "A")?.messageId ?? ""
            if way == "unlisted" { page.bots = .failed } else { page.replies = [QuickComposeT3Reply(ok: false, reason: way)] }
            _ = await send(&state, client, "B")
            XCTAssertEqual(state.pendingSend(slug: "oss", text: "A")?.messageId, id, way)
            XCTAssertEqual(state.pendingSend(slug: "oss", text: "A")?.target, QuickComposeT3Target(threadId: "t-oss"), way)
            XCTAssertEqual(state.pendingSend(slug: "oss", text: "B")?.target != nil, way == "unconfirmed", way)
            if reloads {
                state.pageReloaded()
                state.apply(bots: [QuickComposeBot(slug: "oss", name: "OSS")], ticket: state.beginLoad(), sessionKey: Data([1]))
            }
            let before = page.asked.count
            var still = state
            page.bots = FakeT3Page.list([laptop])
            page.replies = [done, done]
            let moved = await send(&state, client, "A")
            XCTAssertEqual(moved, .moved, way)
            XCTAssertEqual(page.asked.count, before, "\(way): nothing went to the laptop")
            let again = await send(&state, client, "A")
            XCTAssertEqual(again, .done, way)
            XCTAssertEqual(page.asked.last?["environment"], "laptop", way)
            XCTAssertFalse(page.asked.last?["frames"]?.contains(id) == true, way)
            XCTAssertTrue(state.pendingSends.isEmpty, "\(way): that was the last word to this Bot")
            // Where it was, the first one is still the same message to T3.
            page.bots = FakeT3Page.list(fleet)
            page.replies = [done]
            let same = await send(&still, client, "A")
            XCTAssertEqual(same, .done, way)
            XCTAssertTrue(page.asked.last?["frames"]?.contains(id) == true, way)
        }
    }

    func testDraftsThatNeverLeftDoNotPileUp() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        var state = QuickComposeState()
        state.bind(origin: "a")
        for n in 1...5 {
            page.replies = [QuickComposeT3Reply(ok: false, reason: "offline")]
            _ = await send(&state, client, "draft \(n)")
        }
        XCTAssertEqual(state.pendingSends.map(\.text), ["draft 5"])
    }

    func testARetryGoesBackWhereItWentAndOneThatNeverLeftGoesWhereTheBotIs() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        let done = exit(#"{"_tag":"Success","value":{}}"#)
        var state = QuickComposeState()
        state.bind(origin: "a")
        page.replies = [nil, done]
        _ = await send(&state, client)
        let id = state.pendingSends.last { $0.slug == "oss" }?.messageId ?? ""
        let retried = await send(&state, client)
        XCTAssertEqual(retried, .done)
        XCTAssertTrue(page.asked[1]["frames"]?.contains(id) == true, "the same message to the same T3")
        for reason in ["offline", "closed", "notReady"] {
            page.bots = FakeT3Page.list(fleet)
            page.replies = [QuickComposeT3Reply(ok: false, reason: reason), done]
            _ = await send(&state, client)
            XCTAssertNotNil(state.pendingSends.last { $0.slug == "oss" }, reason)
            XCTAssertNil(state.pendingSends.last { $0.slug == "oss" }?.target, reason)
            page.bots = FakeT3Page.list([QuickComposeT3Bot(slug: "oss", threadId: "t-far", environmentId: "laptop")])
            let sent = await send(&state, client)
            XCTAssertEqual(sent, .done, reason)
            XCTAssertEqual(page.asked.last?["environment"], "laptop", reason)
        }
    }

    func testASendGoesToTheBotsConversationUnderItsId() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        page.replies = [exit(#"{"_tag":"Success","value":{"sequence":9}}"#)]
        let sent = await client.send(slug: "far", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("no new id") }
        XCTAssertEqual(sent, .done)
        XCTAssertEqual(page.asked[0]["action"], "dispatch")
        XCTAssertEqual(page.asked[0]["environment"], "laptop")
        XCTAssertTrue(page.asked[0]["frames"]?.contains("id-1") == true)
        XCTAssertEqual(page.tags(0), ["orchestration.dispatchCommand t-far"])
        XCTAssertFalse(client.isOpen, "a send opens nothing that stays")
        let new = await client.send(slug: "new", text: "hi", messageId: "id-2", session: client.session) { _ in }
        XCTAssertEqual(new, .failed("This Bot has no conversation yet. Open Threebot to start one."))
        let gone = await client.send(slug: "gone", text: "hi", messageId: "id-3", session: client.session) { _ in }
        XCTAssertEqual(gone, .unknownBot)
        XCTAssertEqual(page.asked.count, 1)
    }

    func testASendThatIsNotConfirmedKeepsItsIdAndSaysSo() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        let unsure = QuickComposeOutcome.failed("Threebot did not confirm. Sending again will not send it twice.")
        let offline = QuickComposeOutcome.failed("Threebot is offline. Your message is still here.")
        let cases: [(QuickComposeT3Reply?, QuickComposeOutcome)] = [
            (QuickComposeT3Reply(ok: false, reason: "offline"), offline), (QuickComposeT3Reply(ok: false, reason: "unconfirmed"), unsure), (nil, unsure),
            (QuickComposeT3Reply(ok: false, reason: "notReady"), .notReady),
            (exit(#"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"message":"Thread is busy"}}]}"#), .failed("Thread is busy")),
        ]
        for (reply, expected) in cases {
            page.replies = [reply]
            let outcome = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("the id stays") }
            XCTAssertEqual(outcome, expected)
        }
        page.bots = .failed
        let unlisted = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(unlisted, offline)
        XCTAssertEqual(page.asked.count, cases.count)
    }

    func testARetryThatGetsThroughLeavesNoFailureBehind() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        page.replies = [QuickComposeT3Reply(ok: false, reason: "offline"), exit(#"{"_tag":"Success","value":{}}"#)]
        var notice: QuickComposeNotice?
        var shown: [QuickComposeNotice?] = []
        for _ in 0..<2 {
            notice = .withoutProblem(notice)
            shown.append(notice)
            let outcome = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
            notice = .after(outcome, botName: "OSS", showsInChat: true, current: notice)
            shown.append(notice)
        }
        XCTAssertEqual(shown, [nil, QuickComposeNotice(text: "Threebot is offline. Your message is still here."), nil, nil])
    }

    func testAnIdT3RefusedForGoodIsReplacedOnce() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        let refusal = exit(#"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"OrchestratorCommandPreviouslyRejectedError","message":"Rejected before"}}]}"#)
        page.replies = [refusal, exit(#"{"_tag":"Success","value":{}}"#)]
        var next: [String] = []
        let sent = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { id in
            XCTAssertEqual(page.asked.count, 1, "known before it is used")
            next.append(id)
        }
        XCTAssertEqual(sent, .done)
        XCTAssertEqual(next.count, 1)
        XCTAssertTrue(page.asked[1]["frames"]?.contains(next[0]) == true)
        XCTAssertFalse(page.asked[1]["frames"]?.contains("id-1") == true)
        page.replies = [refusal, refusal]
        let twice = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(twice, .failed("Rejected before"))
        XCTAssertEqual(page.asked.count, 4)
    }

    func testASendFollowsABotToItsNewConversation() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        page.replies = [news(shell, thread("2", ["old"]))]
        let first = await client.watch(slug: "oss", since: "")
        page.bots = FakeT3Page.list([QuickComposeT3Bot(slug: "oss", threadId: "t-next")])
        page.replies = [exit(#"{"_tag":"Success","value":{}}"#)]
        _ = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(page.tags(1), ["orchestration.dispatchCommand t-next"])
        XCTAssertEqual(page.closed, ["1"], "the chat on screen moves too")
        page.replies = [news(shell, thread("2", ["new"]))]
        let next = await client.watch(slug: "oss", since: version(first))
        XCTAssertEqual(texts(next), ["new"])
        XCTAssertEqual(page.tags(2), ["orchestration.subscribeShell", "orchestration.subscribeThread t-next"])
    }

    private let unsent = QuickComposeOutcome.failed("Not sent. Your message is still here.")
    private let unsure = QuickComposeOutcome.failed("Threebot did not confirm. Sending again will not send it twice.")

    func testAnInterruptedSendIsNotConfirmedAndKeepsItsId() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        var state = QuickComposeState()
        state.bind(origin: "a")
        let id = state.messageId(slug: "oss", text: "hi") { "id-1" }
        for cause in [#"[{"_tag":"Interrupt","fiberId":4}]"#, #"[{"_tag":"Interrupt"},{"_tag":"Interrupt"}]"#, #"{"_tag":"Interrupt"}"#] {
            page.replies = [exit(#"{"_tag":"Failure","cause":\#(cause)}"#)]
            let outcome = await client.send(slug: "oss", text: "hi", messageId: id, session: client.session) { _ in XCTFail("the id stays") }
            XCTAssertNotEqual(outcome, .done, cause)
            XCTAssertEqual(outcome, unsure, cause)
            XCTAssertEqual(state.messageId(slug: "oss", text: "hi") { "id-2" }, id, "a retry is the same message to T3")
        }
        XCTAssertEqual(page.asked.count, 3)
    }

    func testClosingDuringTheLookupSendsNothing() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        // The popover closed, or the account or server went, while the Bot list was on its way.
        page.whileListing = { client.close() }
        // Should a send reach the page after all, it is answered: a wrong count, not a test that hangs.
        page.replies = [exit(#"{"_tag":"Success","value":{}}"#)]
        let outcome = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("no new id") }
        XCTAssertEqual(outcome, unsent)
        XCTAssertEqual(page.listed, 1)
        XCTAssertEqual(page.asked.count, 0, "nothing reached the page")
        XCTAssertFalse(client.isOpen)
        // Opened again meanwhile: the old send still does not count as this opening's.
        page.replies = [news(shell, thread("2", ["hello"])), exit(#"{"_tag":"Success","value":{}}"#)]
        page.whileListing = nil
        let session = client.session
        client.close()
        _ = await client.watch(slug: "oss", since: "")
        let stale = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: session) { _ in XCTFail("no new id") }
        XCTAssertEqual(stale, unsent)
        XCTAssertEqual(page.listed, 2, "it does not even look the Bot up")
        XCTAssertEqual(page.asked.map { $0["action"] }, ["read"])
        page.replies = [nil, nil]
        // Even a list that says signed out was another session's to hear.
        page.bots = .signedOut
        page.whileListing = { client.close() }
        let late = await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(late, unsent)
    }

    func testClosingEndsASendOnItsWay() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        for (reason, expected) in [("closed", unsent), ("unconfirmed", unsure)] {
            page.endedReason = reason
            let before = page.asked.count
            let send = Task { await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("no new id") } }
            await page.untilAsked(before + 1)
            XCTAssertTrue(client.isOpen, "a send's socket counts")
            client.close()
            XCTAssertFalse(client.isOpen)
            XCTAssertEqual(page.ended.last, page.asked.last?["link"], "the page ends it by its number")
            // Already answered by the close; one that was forgotten would otherwise wait for ever.
            page.answer(exit(#"{"_tag":"Success","value":{}}"#))
            let outcome = await send.value
            XCTAssertEqual(outcome, expected)
        }
        XCTAssertEqual(page.ended.count, 2)
        client.close()
        XCTAssertEqual(page.ended.count, 2, "nothing is left to end")
    }

    func testNoReplacementIsSentAfterTheSessionEnded() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        let send = Task { await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in XCTFail("no new id") } }
        await page.untilAsked(1)
        page.replies = [exit(#"{"_tag":"Success","value":{}}"#)]
        // T3's refusal is already on its way as everything closes.
        page.answer(exit(#"{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"OrchestratorCommandPreviouslyRejectedError","message":"Rejected before"}}]}"#))
        client.close()
        let outcome = await send.value
        XCTAssertEqual(outcome, unsent)
        XCTAssertEqual(page.asked.count, 1)
    }

    func testAChatThatIsLostOrMovesLeavesASendAlone() async {
        let page = FakeT3Page(fleet), client = QuickComposeT3Client(page: page)
        page.replies = [news(shell, thread("2", ["hello"]))]
        let first = await client.watch(slug: "oss", since: "")
        let send = Task { await client.send(slug: "oss", text: "hi", messageId: "id-1", session: client.session) { _ in } }
        await page.untilAsked(2)
        page.replies = [QuickComposeT3Reply(ok: false, reason: "failed")]
        _ = await client.watch(slug: "oss", since: version(first))
        client.closeChat()
        XCTAssertTrue(client.isOpen)
        XCTAssertEqual(page.closed, ["1"])
        XCTAssertEqual(page.ended, [])
        page.answer(exit(#"{"_tag":"Success","value":{}}"#))
        let sent = await send.value
        XCTAssertEqual(sent, .done)
        XCTAssertFalse(client.isOpen)
    }

    func testABotWhoseMachineNameCannotBeRoutedIsNeverAskedFor() async {
        let page = FakeT3Page([QuickComposeT3Bot(slug: "far", threadId: "t-far", environmentId: "../api")]), client = QuickComposeT3Client(page: page)
        let refused = QuickComposeOutcome.failed("This Bot is on a computer Threebot cannot reach.")
        let watched = await client.watch(slug: "far", since: "")
        XCTAssertEqual(watched, .refused(refused))
        let sent = await client.send(slug: "far", text: "hi", messageId: "id-1", session: client.session) { _ in }
        XCTAssertEqual(sent, refused)
        XCTAssertEqual(page.asked.count, 0)
        XCTAssertFalse(client.isOpen)
    }
}
