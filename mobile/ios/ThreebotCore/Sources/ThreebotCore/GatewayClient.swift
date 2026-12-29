import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The few gateway requests the app makes itself. Everything else is the web page's job.
///
/// The session keeps no cookies and follows no redirects: the page's `Cookie` header is passed in for
/// each request, and a redirect must never carry it to another host. A redirect from a signed-in route
/// means the session is gone (Cloudflare Access sends one to its sign-in page).
public final class GatewayClient: @unchecked Sendable {
    public enum Failure: Error, Equatable, Sendable {
        /// The gateway wants the page to sign in first.
        case signedOut
        /// Something answered, but not a Threebot gateway.
        case notThreebot
        case http(Int)
        /// No answer: offline, wrong address, TLS failure, timeout.
        case unreachable(String)
        /// The gateway refused the request and said why (a 400 with `{"error": ...}`).
        case refused(String)

        public var message: String {
            switch self {
            case .signedOut: return "Sign in on the Threebot page first."
            case .notThreebot: return "That address answered, but it is not a Threebot gateway."
            case .http(let status): return "The gateway answered with HTTP \(status)."
            case .refused(let reason): return reason
            case .unreachable(let reason): return "Could not reach the gateway. \(reason)"
            }
        }
    }

    /// What `/api/session` (the gateway's public sign-in check) says.
    public enum Probe: Equatable, Sendable {
        case threebot(authenticated: Bool)
        /// Cloudflare Access stands in front; the page signs in through it.
        case accessProtected
    }

    public let origin: GatewayOrigin
    private let session: URLSession

    public init(origin: GatewayOrigin, configuration: URLSessionConfiguration = .ephemeral) {
        self.origin = origin
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 15
        // The request above is an inactivity limit; this one bounds the whole exchange.
        configuration.timeoutIntervalForResource = 30
        session = URLSession(configuration: configuration, delegate: RedirectRefuser(origin: origin), delegateQueue: nil)
    }

    deinit { session.finishTasksAndInvalidate() }

    /// Checks that the origin is a Threebot gateway before the app saves it.
    public func probe() async throws -> Probe {
        let (data, response) = try await get("/api/session", cookieHeader: nil, accept: "application/json")
        if (300..<400).contains(response.statusCode),
           let location = response.value(forHTTPHeaderField: "Location"),
           let target = URL(string: location, relativeTo: origin.url)?.absoluteURL,
           WebPolicy(origin: origin).isSignInPage(target) {
            return .accessProtected
        }
        // A server error is not proof of another site: a proxy in front (Tailscale Serve, Cloudflare
        // Tunnel, Caddy) answers 502, 503 or 504 while the gateway behind it is down or restarting.
        if (500..<600).contains(response.statusCode) { throw Failure.http(response.statusCode) }
        struct Session: Decodable { let authenticated: Bool }
        guard response.statusCode == 200, let body = try? JSONDecoder().decode(Session.self, from: data) else {
            throw Failure.notThreebot
        }
        return .threebot(authenticated: body.authenticated)
    }

    /// `GET /api/bots`, signed in as the page is.
    public func bots(cookieHeader: String?) async throws -> [BotSummary] {
        let (data, response) = try await get("/api/bots", cookieHeader: cookieHeader, accept: "application/json")
        try check(response)
        do { return try BotDirectory.decode(data) } catch { throw Failure.notThreebot }
    }

    /// A Bot's avatar PNG (`/api/bots/<slug>/avatar.png`).
    public func avatar(slug: String, cookieHeader: String?) async throws -> Data {
        guard BotLink.isShareable(slug), let encoded = slug.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_"))) else {
            throw Failure.http(404)
        }
        let (data, response) = try await get("/api/bots/\(encoded)/avatar.png", cookieHeader: cookieHeader, accept: "image/png")
        try check(response)
        return data
    }

    /// What `GET /api/push` says about native push: whether the gateway knows about APNs at all
    /// (`apnsConfigured` key present), whether it has an APNs key, and whether it holds this
    /// iPhone's token (with `originHash`, only a record that also names this address, so a record
    /// from before the app sent one reads as not registered).
    public struct PushSupport: Equatable, Sendable {
        public let apnsKnown: Bool
        public let apnsConfigured: Bool
        public let apnsRegistered: Bool

        public init(apnsKnown: Bool = true, apnsConfigured: Bool, apnsRegistered: Bool) {
            self.apnsKnown = apnsKnown
            self.apnsConfigured = apnsConfigured
            self.apnsRegistered = apnsRegistered
        }
    }

    public func pushSupport(token: String?, originHash: String? = nil, cookieHeader: String?) async throws -> PushSupport {
        var path = "/api/push"
        if let token, !token.isEmpty, token.allSatisfy(\.isHexDigit) {
            path += "?apnsToken=\(token)"
            if let originHash, NotificationLink.isOriginHash(originHash) { path += "&apnsOriginHash=\(originHash)" }
        }
        let (data, response) = try await get(path, cookieHeader: cookieHeader, accept: "application/json")
        try check(response)
        struct Body: Decodable { let apnsConfigured: Bool?; let apnsRegistered: Bool? }
        guard let body = try? JSONDecoder().decode(Body.self, from: data) else { throw Failure.notThreebot }
        // A gateway from before native push omits apnsConfigured entirely; a modern gateway without
        // an APNs key sends explicit false and may still hold previously saved iPhones.
        return PushSupport(apnsKnown: body.apnsConfigured != nil, apnsConfigured: body.apnsConfigured ?? false, apnsRegistered: body.apnsRegistered ?? false)
    }

    public enum PushRegistration: Equatable, Sendable {
        case registered
        /// The gateway has no APNs key (409): only the Home Screen web app can get notices from it.
        case unsupported
    }

    /// `POST /api/push/apns/register`. The gateway refuses a bundle ID it doesn't send for.
    public func registerPush(token: String, environment: APNsEnvironment, bundleId: String?, originHash: String? = nil,
                             cookieHeader: String?) async throws -> PushRegistration {
        var body: [String: String] = ["token": token, "environment": environment.rawValue]
        if let bundleId { body["bundleId"] = bundleId }
        // The gateway puts it on every push, so the app can tell this gateway's notices from another's.
        if let originHash, NotificationLink.isOriginHash(originHash) { body["originHash"] = originHash }
        let (data, response) = try await post("/api/push/apns/register", body: body, cookieHeader: cookieHeader)
        if response.statusCode == 409 { return .unsupported }
        try check(response, data: data)
        return .registered
    }

    /// `POST /api/push/apns/unregister`: this iPhone stops getting this gateway's notices. A gateway
    /// from before native push has no such route and answers 404: it never held this iPhone, so that
    /// counts as done rather than as a failure that would keep Change Server, Forget or Sign Out
    /// warning that notifications may continue.
    public func unregisterPush(token: String, cookieHeader: String?) async throws {
        let (data, response) = try await post("/api/push/apns/unregister", body: ["token": token], cookieHeader: cookieHeader)
        if response.statusCode == 404 { return }
        try check(response, data: data)
    }

    /// `POST /api/push/apns/presence`: what this iPhone shows, or nil when the app is not in front.
    public func reportPresence(token: String, view: PushView?, cookieHeader: String?) async throws {
        let body: [String: String?] = ["token": token, "bot": view?.bot, "room": view?.room, "thread": view?.thread]
        let (data, response) = try await post("/api/push/apns/presence", body: body.compactMapValues { $0 }, cookieHeader: cookieHeader)
        try check(response, data: data)
    }

    /// `POST /api/push/apns/test`. Returns how many notices went out and Apple's reason when none did.
    public func sendTestPush(token: String, cookieHeader: String?) async throws -> (sent: Int, error: String?) {
        let (data, response) = try await post("/api/push/apns/test", body: ["token": token], cookieHeader: cookieHeader)
        try check(response, data: data)
        struct Body: Decodable { let sent: Int; let error: String? }
        guard let body = try? JSONDecoder().decode(Body.self, from: data) else { throw Failure.notThreebot }
        return (body.sent, body.error)
    }

    /// Like `check`, but a 400 carries the gateway's own reason (`{"error": "..."}`).
    private func check(_ response: HTTPURLResponse, data: Data) throws {
        if response.statusCode == 400 || response.statusCode == 415,
           let reason = (try? JSONDecoder().decode([String: String].self, from: data))?["error"] {
            throw Failure.refused(reason)
        }
        try check(response)
    }

    private func check(_ response: HTTPURLResponse) throws {
        switch response.statusCode {
        case 200..<300: return
        case 300..<400, 401, 403: throw Failure.signedOut
        default: throw Failure.http(response.statusCode)
        }
    }

    private func get(_ path: String, cookieHeader: String?, accept: String) async throws -> (Data, HTTPURLResponse) {
        guard let url = URL(string: path, relativeTo: origin.url)?.absoluteURL, origin.matches(url) else { throw Failure.notThreebot }
        var request = URLRequest(url: url)
        request.setValue(accept, forHTTPHeaderField: "Accept")
        if let cookieHeader, !cookieHeader.isEmpty { request.setValue(cookieHeader, forHTTPHeaderField: "Cookie") }
        return try await perform(request)
    }

    /// A JSON POST, signed in as the page is. No Origin header: the gateway's cross-site check lets a
    /// request without one through, and it still needs the session cookie.
    private func post(_ path: String, body: [String: String], cookieHeader: String?) async throws -> (Data, HTTPURLResponse) {
        guard let url = URL(string: path, relativeTo: origin.url)?.absoluteURL, origin.matches(url) else { throw Failure.notThreebot }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let cookieHeader, !cookieHeader.isEmpty { request.setValue(cookieHeader, forHTTPHeaderField: "Cookie") }
        request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        return try await perform(request)
    }

    /// Runs the request. Cancelling the calling task cancels the request itself and throws
    /// `CancellationError`, so a caller with a deadline never waits on a gateway that stopped answering.
    private func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let call = DataTaskCall()
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(Data, URLResponse), Error>) in
                    let task = session.dataTask(with: request) { data, response, error in
                        if let error { call.finish(.failure(error)) }
                        else if let response { call.finish(.success((data ?? Data(), response))) }
                        else { call.finish(.failure(URLError(.badServerResponse))) }
                    }
                    call.start(task, continuation: continuation)
                }
            } onCancel: {
                call.cancel()
            }
        } catch {
            if Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled { throw CancellationError() }
            throw Failure.unreachable(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else { throw Failure.notThreebot }
        return (data, http)
    }
}

/// One request's task and continuation, shared by URLSession's completion handler and the task
/// cancellation handler, which may run on any thread. The continuation is resumed exactly once, and
/// a cancel that comes before the task starts means it never starts.
final class DataTaskCall: @unchecked Sendable {
    private let lock = NSLock()
    private var task: URLSessionDataTask?
    private var continuation: CheckedContinuation<(Data, URLResponse), Error>?
    private var cancelled = false

    func start(_ task: URLSessionDataTask, continuation: CheckedContinuation<(Data, URLResponse), Error>) {
        lock.lock()
        if cancelled {
            lock.unlock()
            continuation.resume(throwing: CancellationError())
            return
        }
        self.task = task
        self.continuation = continuation
        lock.unlock()
        task.resume()
    }

    func finish(_ result: Result<(Data, URLResponse), Error>) {
        lock.lock()
        let continuation = self.continuation
        self.continuation = nil
        task = nil
        lock.unlock()
        continuation?.resume(with: result)
    }

    func cancel() {
        lock.lock()
        cancelled = true
        let task = self.task
        lock.unlock()
        task?.cancel()
        // Not left to URLSession's own completion (NSURLErrorCancelled), which a later finish ignores.
        finish(.failure(CancellationError()))
    }
}

/// Hands every redirect back as the response itself.
private final class RedirectRefuser: NSObject, URLSessionTaskDelegate {
    let origin: GatewayOrigin
    init(origin: GatewayOrigin) { self.origin = origin }

    #if canImport(Security) && canImport(CryptoKit)
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        origin.answer(challenge, completion: completionHandler)
    }
    #endif

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
