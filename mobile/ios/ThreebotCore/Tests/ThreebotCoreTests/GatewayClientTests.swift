import XCTest
@testable import ThreebotCore
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Answers requests from a table, and records what was asked.
final class StubProtocol: URLProtocol {
    struct Reply { var status: Int; var headers: [String: String] = [:]; var body: String = "" }

    /// What the stub answers and what it was asked, shared with the URL loading thread.
    final class Table: @unchecked Sendable {
        private let lock = NSLock()
        private var _replies: [String: Reply] = [:]
        private var _requests: [URLRequest] = []
        var replies: [String: Reply] {
            get { lock.lock(); defer { lock.unlock() }; return _replies }
            set { lock.lock(); _replies = newValue; lock.unlock() }
        }
        var requests: [URLRequest] {
            get { lock.lock(); defer { lock.unlock() }; return _requests }
            set { lock.lock(); _requests = newValue; lock.unlock() }
        }
    }
    static let table = Table()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        StubProtocol.table.requests.append(request)
        let url = request.url!
        guard let reply = StubProtocol.table.replies[url.path] else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: reply.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(reply.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class GatewayClientTests: XCTestCase {
    private let origin = try! GatewayOrigin.parse("https://bot.example.com", allowInsecureLoopback: false)

    private func client() -> GatewayClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        return GatewayClient(origin: origin, configuration: configuration)
    }

    override func setUp() {
        StubProtocol.table.replies = [:]
        StubProtocol.table.requests = []
    }

    func testProbeRecognizesAThreebotGateway() async throws {
        StubProtocol.table.replies["/api/session"] = .init(status: 200, body: #"{"authenticated":false,"passwordRequired":true,"accessLogin":false}"#)
        let result = try await client().probe()
        XCTAssertEqual(result, .threebot(authenticated: false))
        XCTAssertNil(StubProtocol.table.requests.first?.value(forHTTPHeaderField: "Cookie"))
    }

    func testProbeRecognizesCloudflareAccessInFront() async throws {
        StubProtocol.table.replies["/api/session"] = .init(status: 302, headers: ["Location": "https://team.cloudflareaccess.com/cdn-cgi/access/login/bot.example.com"])
        let result = try await client().probe()
        XCTAssertEqual(result, .accessProtected)
    }

    func testProbeRefusesOtherSites() async {
        StubProtocol.table.replies["/api/session"] = .init(status: 200, body: "<html>hello</html>")
        await assertFailure(.notThreebot) { _ = try await self.client().probe() }
        StubProtocol.table.replies["/api/session"] = .init(status: 302, headers: ["Location": "https://elsewhere.example/"])
        await assertFailure(.notThreebot) { _ = try await self.client().probe() }
        StubProtocol.table.replies["/api/session"] = .init(status: 200, body: #"{"status":"ok"}"#)
        await assertFailure(.notThreebot) { _ = try await self.client().probe() }
        for status in [401, 403, 404] {
            StubProtocol.table.replies["/api/session"] = .init(status: status, body: "<html>nope</html>")
            await assertFailure(.notThreebot) { _ = try await self.client().probe() }
        }
    }

    func testProbeReportsServerErrorsAsHTTP() async {
        // A proxy in front answers these while the gateway behind it is down or restarting.
        for status in [500, 502, 503, 504] {
            StubProtocol.table.replies["/api/session"] = .init(status: status, body: "<html>Bad Gateway</html>")
            await assertFailure(.http(status)) { _ = try await self.client().probe() }
        }
        XCTAssertEqual(GatewayClient.Failure.http(502).message, "The gateway answered with HTTP 502.")
    }

    func testProbeReportsAnUnreachableGateway() async {
        do {
            _ = try await client().probe()
            XCTFail("Expected a failure")
        } catch GatewayClient.Failure.unreachable {
        } catch {
            XCTFail("Unexpected \(error)")
        }
    }

    func testBotsSendsThePageCookiesAndDecodes() async throws {
        StubProtocol.table.replies["/api/bots"] = .init(status: 200, body: #"{"bots":[{"slug":"scout","name":"Scout","label":"","hidden":false}]}"#)
        let bots = try await client().bots(cookieHeader: "bot_session=abc")
        XCTAssertEqual(bots.map(\.slug), ["scout"])
        let request = try XCTUnwrap(StubProtocol.table.requests.first)
        XCTAssertEqual(request.url?.absoluteString, "https://bot.example.com/api/bots")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "bot_session=abc")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json")
    }

    func testSignedOutAnswers() async {
        StubProtocol.table.replies["/api/bots"] = .init(status: 401, body: #"{"error":"Unauthorized"}"#)
        await assertFailure(.signedOut) { _ = try await self.client().bots(cookieHeader: nil) }
        StubProtocol.table.replies["/api/bots"] = .init(status: 302, headers: ["Location": "https://team.cloudflareaccess.com/login"])
        await assertFailure(.signedOut) { _ = try await self.client().bots(cookieHeader: "bot_session=old") }
        // The refused redirect was never followed, so the cookie never went to the other host.
        XCTAssertTrue(StubProtocol.table.requests.allSatisfy { $0.url?.host == "bot.example.com" })
    }

    func testOtherFailures() async {
        StubProtocol.table.replies["/api/bots"] = .init(status: 500)
        await assertFailure(.http(500)) { _ = try await self.client().bots(cookieHeader: nil) }
        StubProtocol.table.replies["/api/bots"] = .init(status: 200, body: "<html>proxy page</html>")
        await assertFailure(.notThreebot) { _ = try await self.client().bots(cookieHeader: nil) }
    }

    func testAvatarPathIsEncodedAndChecked() async throws {
        StubProtocol.table.replies["/api/bots/scout-2/avatar.png"] = .init(status: 200, body: "PNG")
        let data = try await client().avatar(slug: "scout-2", cookieHeader: nil)
        XCTAssertEqual(String(decoding: data, as: UTF8.self), "PNG")
        await assertFailure(.http(404)) { _ = try await self.client().avatar(slug: "../settings", cookieHeader: nil) }
    }

    private func assertFailure(_ expected: GatewayClient.Failure, file: StaticString = #filePath, line: UInt = #line,
                               _ body: @escaping () async throws -> Void) async {
        do {
            try await body()
            XCTFail("Expected \(expected)", file: file, line: line)
        } catch {
            XCTAssertEqual(error as? GatewayClient.Failure, expected, file: file, line: line)
        }
    }
}
