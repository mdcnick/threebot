import JavaScriptCore
import XCTest
@testable import ThreebotMacCore

/// Runs the scripts quick compose puts into the page, in a page made of stand-ins: a socket that records what
/// goes over it, and a clock the test turns.
private final class ScriptPage {
    private let context = JSContext()!
    private(set) var errors: [String] = []

    init(at location: String = "https://bot.example.com") {
        context.exceptionHandler = { [weak self] _, error in self?.errors.append(error?.toString() ?? "") }
        context.evaluateScript("""
        const scheme = "\(location)".split("://")[0], host = "\(location)".split("://")[1];
        globalThis.location = { origin: "\(location)", protocol: scheme + ":", host };
        const sockets = [], timers = new Map(), results = {}, listeners = {}, asked = [];
        let now = 0, ids = 0;
        globalThis.setTimeout = (run, ms) => { timers.set(++ids, { run, at: now + ms }); return ids; };
        globalThis.setInterval = (run, ms) => { timers.set(++ids, { run, at: now + ms, every: ms }); return ids; };
        globalThis.clearTimeout = globalThis.clearInterval = (id) => { timers.delete(id); };
        globalThis.addEventListener = (name, run) => { listeners[name] = run; };
        globalThis.WebSocket = class {
          static OPEN = 1;
          constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
          send(text) { this.sent.push(text); }
          close() { this.readyState = 3; }
          open() { this.readyState = 1; this.onopen?.(); }
          drop() { this.readyState = 3; this.onclose?.(); }
          hear(frames) { this.onmessage?.({ data: JSON.stringify(frames) }); }
        };
        globalThis.AbortController = class { signal = {}; abort() {} };
        globalThis.URL = class { constructor(url) { this.origin = url.split("/").slice(0, 3).join("/"); } };
        const pass = (ms) => {
          const end = now + ms;
          for (;;) {
            const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) break;
            now = next[1].at;
            if (next[1].every) next[1].at += next[1].every; else timers.delete(next[0]);
            next[1].run();
            return end - now;
          }
          now = end;
          return -1;
        };
        const t3 = async function (action, origin, link, environment, frames, threads) { \(QuickComposeT3Script.source) };
        const bots = async function (origin) { \(QuickComposeBotList.script) };
        """)
    }

    @discardableResult
    func js(_ code: String) -> JSValue { context.evaluateScript(code) }

    /// Runs the script and keeps its answer as `name`.
    func run(_ name: String, _ arguments: [String: String], origin: String = "https://bot.example.com") {
        let values = ["action", "origin", "link", "environment", "frames", "threads"].map { $0 == "origin" ? origin : arguments[$0]! }
        let json = String(decoding: try! JSONEncoder().encode(values), as: UTF8.self)
        js("t3(...\(json)).then((value) => { results.\(name) = value; }, (error) => { results.\(name) = String(error); }); 0")
    }

    func result(_ name: String) -> QuickComposeT3Reply? { QuickComposeT3Reply(js("results.\(name)").toObject()) }

    /// Lets time go by, with every promise settled between two timers.
    func pass(_ milliseconds: Int) {
        var left = Double(milliseconds)
        while left >= 0 { left = js("pass(\(left))").toDouble() }
    }

    var sockets: Int { Int(js("sockets.length").toInt32()) }
    var live: Int { Int(js("sockets.filter((socket) => socket.readyState < 2).length").toInt32()) }
    var timers: Int { Int(js("timers.size").toInt32()) }
    func sent(_ socket: Int) -> [String] { js("sockets[\(socket)].sent").toArray() as? [String] ?? [] }
}

final class QuickComposeScriptTests: XCTestCase {
    private func read(_ link: Int, environment: String? = nil, frames: [String] = [], threads: [String] = ["t1"]) -> [String: String] {
        QuickComposeT3Script.arguments(.read, link: link, environment: environment, frames: frames, threads: threads)
    }
    private func dispatch(_ link: Int) -> [String: String] { QuickComposeT3Script.arguments(.dispatch, link: link, frames: [QuickComposeT3Request.dispatch(threadId: "t1", text: "hi", messageId: "id-1")]) }
    private let reply = #"[{ _tag: "Chunk", requestId: "2", values: [{ kind: "event", event: { type: "turn-item.updated", payload: { id: "a", type: "assistant_message", text: "Hi", secret: "x" } } }] }]"#

    /// WebKit forgets a script world nobody holds, and the open links in it: each read would then wait on a
    /// socket of its own that was never asked for anything.
    func testTheAppHoldsOnToTheScriptWorld() throws {
        let file = try repositoryFile("macos/Sources/ThreebotMac/QuickComposePopover.swift")
        XCTAssertEqual(file.components(separatedBy: ".world(name:").count, 2)
        XCTAssertTrue(file.contains("static let quickComposeWorld = WKContentWorld.world(name:"))
    }

    func testAnotherPageIsNeverConnectedNorTold() {
        let page = ScriptPage(at: "https://login.example.com")
        for (index, arguments) in [read(1, frames: ["{}"]), dispatch(2), QuickComposeT3Script.arguments(.post, link: 1, frames: ["{}"])].enumerated() {
            page.run("a\(index)", arguments)
            XCTAssertEqual(page.result("a\(index)"), QuickComposeT3Reply(ok: false, reason: "notReady"))
        }
        page.run("close", QuickComposeT3Script.arguments(.end, link: 2), origin: "")
        XCTAssertEqual(page.result("close")?.ok, true)
        XCTAssertEqual([page.sockets, page.timers], [0, 0])
        page.js(#"globalThis.fetch = () => { asked.push(1); }; bots("https://bot.example.com").then((value) => { results.bots = value; }); 0"#)
        XCTAssertTrue(page.js("results.bots === null && asked.length === 0").toBool())
        XCTAssertEqual(page.errors, [])
    }

    func testTheSocketGoesToTheGatewayAndOnlyToAMachineItKnows() {
        let page = ScriptPage()
        page.run("own", read(1))
        page.run("far", read(2, environment: "Lap-top_9"))
        XCTAssertEqual(page.js("sockets.map((socket) => socket.url).join(' ')").toString(),
                       "wss://bot.example.com/t3/ws wss://bot.example.com/t3/environments/Lap-top_9/ws")
        for (index, name) in ["../api", "a/b", "a?b", "a%2Fb", "a\n", String(repeating: "x", count: 129)].enumerated() {
            page.run("bad\(index)", read(3 + index, environment: name))
            XCTAssertEqual(page.result("bad\(index)"), QuickComposeT3Reply(ok: false, reason: "failed"), name)
        }
        XCTAssertEqual(page.sockets, 2)
        let local = ScriptPage(at: "http://127.0.0.1:3780")
        local.run("own", read(1), origin: "http://127.0.0.1:3780")
        XCTAssertEqual(local.js("sockets[0].url").toString(), "ws://127.0.0.1:3780/t3/ws")
    }

    func testAReadGathersNewsAndTakesOutOnlyWhatIsShown() {
        let page = ScriptPage()
        page.run("first", read(1, frames: ["one", "two"]))
        XCTAssertEqual(page.sent(0), [], "not open yet")
        page.js("sockets[0].open()")
        XCTAssertEqual(page.sent(0), ["one", "two"])
        page.js("sockets[0].hear(\(reply))")
        XCTAssertEqual(page.sent(0).last, #"{"_tag":"Ack","requestId":"2"}"#)
        XCTAssertNil(page.result("first"), "more may follow at once")
        page.pass(QuickComposeT3Script.settleMilliseconds)
        XCTAssertEqual(page.result("first")?.ok, true)
        XCTAssertTrue(page.result("first")?.frames.contains(#""text":"Hi""#) == true)
        XCTAssertFalse(page.result("first")?.frames.contains("secret") == true)
        // Nothing new: an empty answer after a while, on the same socket.
        page.run("quiet", read(1))
        page.js(#"sockets[0].hear([{ _tag: "Chunk", requestId: "1", values: [{ kind: "thread.updated", thread: { id: "somebody-elses" } }] }])"#)
        page.pass(QuickComposeT3Script.readMilliseconds)
        XCTAssertEqual(page.result("quiet"), QuickComposeT3Reply(ok: true))
        XCTAssertEqual(page.sockets, 1)
        XCTAssertEqual(page.errors, [])
    }

    func testClosingLeavesNoSocketAndNoTimer() {
        for way in ["close", "end", "pagehide", "lease", "lost", "silent"] {
            let page = ScriptPage()
            page.run("read", read(1))
            page.js("sockets[0].open()")
            switch way {
            case "close": page.run("way", QuickComposeT3Script.arguments(.close, link: 1), origin: "")
            case "end": page.run("way", QuickComposeT3Script.arguments(.end, link: 1), origin: "")
            case "pagehide": page.js("listeners.pagehide()")
            case "lease": page.js("setInterval(() => { if (sockets[0].readyState === 1) sockets[0].hear([{ _tag: 'Pong' }]); }, 5000); 0")
            case "lost": page.js("sockets[0].drop()")
            default: break
            }
            let left = way == "lease" ? 1 : 0
            page.pass(100_000)
            XCTAssertEqual([page.live, page.timers], [0, left], way)
            let answer = page.result("read")
            XCTAssertNotNil(answer, way)
            if ["close", "end", "pagehide"].contains(way) { XCTAssertEqual(answer, QuickComposeT3Reply(ok: false, reason: "closed"), way) }
            // A read still on its way when its link was closed opens nothing.
            page.run("late", read(1))
            XCTAssertEqual(page.result("late")?.ok, false, way)
            XCTAssertEqual(page.sockets, 1, way)
            XCTAssertEqual(page.errors, [], way)
        }
    }

    /// The status names a conversation's last message by the id its item carries beside its own.
    func testWhatNamesTheLastMessageLeavesThePage() {
        let page = ScriptPage()
        page.run("read", read(1))
        page.js(#"""
        sockets[0].open(); sockets[0].hear([
          { _tag: "Chunk", requestId: "1", values: [{ kind: "thread.updated", thread: { id: "t1", latestVisibleMessage: { id: "m1", role: "assistant", text: "Hi", updatedAt: "1" } } }] },
          { _tag: "Chunk", requestId: "2", values: [{ kind: "event", event: { type: "turn-item.updated", payload: { id: "i1", messageId: "m1", type: "assistant_message", text: "Hi" } } }] }]); 0
        """#)
        page.pass(QuickComposeT3Script.settleMilliseconds)
        let events = QuickComposeT3Event.parse(page.result("read")?.frames ?? "").map(\.event)
        guard events.count == 2, case .shell(let shell) = events[0], case .item(let item) = events[1] else { return XCTFail("\(events)") }
        XCTAssertEqual([shell.reply, item.messageId], ["m1", "m1"])
        XCTAssertEqual(page.errors, [])
    }

    func testAPostGoesOverTheOpenLinkOrNowhere() {
        let page = ScriptPage()
        let post = QuickComposeT3Script.arguments(.post, link: 1, frames: ["seen"])
        page.run("none", post)
        XCTAssertEqual(page.sockets, 0)
        page.run("read", read(1))
        page.run("early", post)
        page.js("sockets[0].open()")
        XCTAssertEqual(page.sent(0), [])
        page.run("post", post)
        XCTAssertEqual(page.sent(0), ["seen"])
        XCTAssertNil(page.result("read"), "the read goes on waiting")
        XCTAssertEqual(page.sockets, 1)
    }

    func testASendSaysWhetherItMayHaveArrived() {
        let page = ScriptPage()
        page.run("offline", dispatch(1))
        page.js("sockets[0].drop()")
        XCTAssertEqual(page.result("offline")?.reason, "offline", "nothing left yet")
        page.run("unsure", dispatch(2))
        page.js("sockets[1].open(); sockets[1].drop()")
        XCTAssertEqual(page.result("unsure")?.reason, "unconfirmed")
        page.run("slow", dispatch(3))
        page.js("sockets[2].open()")
        page.pass(QuickComposeT3Script.dispatchMilliseconds)
        XCTAssertEqual(page.result("slow")?.reason, "unconfirmed")
        page.run("sent", dispatch(4))
        page.js(#"sockets[3].open(); sockets[3].hear([{ _tag: "Exit", requestId: "1", exit: { _tag: "Success" } }])"#)
        XCTAssertEqual(page.result("sent")?.ok, true)
        // The chat's socket alone may close under a send; closing everything takes it along.
        page.run("early", dispatch(5))
        page.run("close", QuickComposeT3Script.arguments(.close, link: 5), origin: "")
        XCTAssertNil(page.result("early"))
        page.run("end", QuickComposeT3Script.arguments(.end, link: 5), origin: "")
        XCTAssertEqual(page.result("early")?.reason, "closed")
        page.run("late", dispatch(5))
        XCTAssertEqual(page.result("late")?.reason, "closed")
        XCTAssertEqual([page.sockets, page.live, page.timers], [5, 0, 0])
        XCTAssertEqual(page.errors, [])
    }

    func testOnlyTheAnswerToTheSendItselfConfirmsIt() {
        for other in [#""3""#, "3", "null", "undefined", "[1]", "true"] {
            let page = ScriptPage()
            page.run("sent", dispatch(1))
            page.js("sockets[0].open()")
            page.js(#"sockets[0].hear([{ _tag: "Exit", requestId: \#(other), exit: { _tag: "Success" } }, null])"#)
            XCTAssertNil(page.result("sent"), "\(other): still waiting")
            XCTAssertEqual(page.live, 1, other)
            var lost = false
            if other == "3" {
                // Nothing else comes: it may have arrived, and says no more than that.
                page.pass(QuickComposeT3Script.dispatchMilliseconds)
                lost = true
            } else {
                page.js(#"sockets[0].hear([{ _tag: "Exit", requestId: "1", exit: { _tag: "Success" } }])"#)
            }
            XCTAssertEqual(page.result("sent")?.ok, !lost, other)
            if lost { XCTAssertEqual(page.result("sent")?.reason, "unconfirmed") }
            XCTAssertEqual([page.live, page.timers], [0, 0], other)
            XCTAssertEqual(page.errors, [], other)
        }
    }

    func testAMalformedChunkIsNotAcknowledgedAndEndsTheLink() {
        let good = #"{ _tag: "Chunk", requestId: "2", values: [{ kind: "event", event: { type: "turn-item.updated", payload: { id: "a", type: "assistant_message", text: "Hi" } } }] }"#
        for bad in [#"{ _tag: "Chunk", requestId: "2" }"#, #"{ _tag: "Chunk", requestId: "2", values: null }"#, #"{ _tag: "Chunk", requestId: "2", values: {} }"#,
                    #"{ _tag: "Chunk", values: [] }"#, #"{ _tag: "Chunk", requestId: "2", values: [{ kind: "snapshot", projection: { visibleTurnItems: [null] } }] }"#] {
            let page = ScriptPage()
            page.run("read", read(1))
            page.js("sockets[0].open()")
            page.js("sockets[0].hear([\(good), \(bad), \(good)])")
            page.pass(0)
            XCTAssertEqual(page.sent(0).filter { $0.contains("Ack") }.count, 1, "\(bad): only the good one before it")
            XCTAssertEqual(page.errors, [], bad)
            XCTAssertEqual(page.live, 0, bad)
            // What came before it is not lost; then the app hears that the link is, and starts over.
            XCTAssertTrue(page.result("read")?.frames.contains("Hi") == true, bad)
            page.run("next", read(1))
            XCTAssertEqual(page.result("next"), QuickComposeT3Reply(ok: false, reason: "failed"), bad)
            page.pass(100_000)
            XCTAssertEqual(page.timers, 0, bad)
        }
        // A frame that is no JSON, or nothing at all, throws nothing at the page either.
        let page = ScriptPage()
        page.run("read", read(1))
        page.js("sockets[0].open(); sockets[0].hear([null, 7]); 0")
        XCTAssertEqual(page.live, 1)
        page.js(#"sockets[0].onmessage({ data: "<html>" }); 0"#)
        XCTAssertEqual(page.result("read"), QuickComposeT3Reply(ok: false, reason: "failed"))
        XCTAssertEqual(page.errors, [])
    }

    func testAValueMalformedInsideIsNotAcknowledgedAndOthersAreLeftAlone() {
        func chunk(_ value: String) -> String { #"[{ _tag: "Chunk", requestId: "2", values: [\#(value)] }]"# }
        func event(_ type: String, _ payload: String) -> String { #"{ kind: "event", event: { type: "\#(type)", payload: \#(payload) } }"# }
        func acknowledges(_ value: String) -> (acks: Int, live: Int, errors: [String]) {
            let page = ScriptPage()
            page.run("read", read(1))
            page.js("sockets[0].open(); sockets[0].hear(\(chunk(value))); 0")
            return (page.sent(0).filter { $0.contains("Ack") }.count, page.live, page.errors)
        }
        let item = #"{ id: "a", type: "assistant_message", text: "Hi" }"#
        let bad = ["null", "7", "{}", "[]", #"{ kind: "event" }"#, #"{ kind: "event", event: null }"#, #"{ kind: "event", event: {} }"#,
                   event("turn-item.updated", "null"), event("turn-item.updated", "[]"), event("turn-item.updated", #""x""#), event("turn-item.updated", #"{ type: "assistant_message" }"#),
                   event("turn-item.updated", #"{ id: "a" }"#), #"{ kind: "event", event: { type: "turn-item.updated" } }"#,
                   event("run.updated", "null"), event("run.updated", #"{ id: "r1" }"#), event("run.created", #"{ status: "running" }"#),
                   #"{ kind: "thread.updated" }"#, #"{ kind: "thread.updated", thread: null }"#, #"{ kind: "thread.updated", thread: {} }"#, #"{ kind: "thread.removed" }"#,
                   #"{ kind: "snapshot" }"#, #"{ kind: "snapshot", projection: null }"#, #"{ kind: "snapshot", snapshot: {} }"#, #"{ kind: "snapshot", snapshot: { threads: [null] } }"#,
                   #"{ kind: "snapshot", projection: { turnItems: [null] } }"#, #"{ kind: "snapshot", projection: { turnItems: null } }"#, #"{ kind: "snapshot", projection: { visibleTurnItems: [{}] } }"#,
                   #"{ kind: "snapshot", projection: { turnItems: [\#(item)], runs: [null] } }"#, #"{ kind: "snapshot", projection: { runs: {} } }"#]
        for value in bad {
            let (acks, live, errors) = acknowledges(value)
            XCTAssertEqual([acks, live], [0, 0], value)
            XCTAssertEqual(errors, [], value)
        }
        // What the popover has no use for says nothing about the link.
        let fine = [event("turn-item.updated", item), event("turn-item.updated", #"{ id: "a", type: "command_execution" }"#), event("run.updated", #"{ id: "r1", status: "completed" }"#),
                    event("plan.updated", "null"), #"{ kind: "synchronized" }"#, #"{ kind: "project.updated", project: null }"#, #"{ kind: "thread.updated", thread: { id: "other" } }"#,
                    #"{ kind: "thread.removed", threadId: "t1" }"#, #"{ kind: "snapshot", projection: {} }"#, #"{ kind: "snapshot", snapshot: { threads: [] }, resolvedRepositoryIdentityRoots: ["/a"] }"#]
        for value in fine {
            let (acks, live, errors) = acknowledges(value)
            XCTAssertEqual([acks, live], [1, 1], value)
            XCTAssertEqual(errors, [], value)
        }
    }

    func testTheBotListNeverFollowsARedirect() {
        let cases: [(answer: String, list: QuickComposeBotList)] = [
            (#"{ type: "opaqueredirect", status: 0, url: "", ok: false }"#, .signedOut),
            (#"{ type: "basic", status: 200, url: "https://login.example.com/x", ok: true, text: async () => "{\"bots\":[]}" }"#, .signedOut),
            (#"{ type: "basic", status: 401, url: "https://bot.example.com/api/bots", ok: false }"#, .signedOut),
            (#"{ type: "basic", status: 503, url: "https://bot.example.com/api/bots", ok: false }"#, .failed),
            (#"{ type: "basic", status: 200, url: "https://bot.example.com/api/bots", ok: true, text: async () => "{\"bots\":[]}" }"#, .bots([])),
        ]
        for (answer, list) in cases {
            let page = ScriptPage()
            page.js("globalThis.fetch = async (url, options) => { asked.push(url + ' ' + options.redirect); return \(answer); }; bots('https://bot.example.com').then((value) => { results.bots = value; }); 0")
            XCTAssertEqual(QuickComposeBotList(page.js("results.bots").toObject()), list, answer)
            XCTAssertEqual(page.js("asked.join()").toString(), "/api/bots manual")
            XCTAssertEqual(page.timers, 0)
            XCTAssertEqual(page.errors, [])
        }
    }
}
