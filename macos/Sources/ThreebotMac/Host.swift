import Foundation
#if SWIFT_PACKAGE
import ThreebotCore
#endif

struct HostError: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

/// A process owned by this app is stopped on Quit. An existing gateway is only ever a client connection.
@MainActor
final class LocalHost {
    let home = URL(fileURLWithPath: ProcessInfo.processInfo.environment["THREEBOT_HOME"]
                   ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".threebot").path)
    private let contents: URL
    private var child: Process?
    private var control: Pipe?
    private var service: NetService?
    private var sharedOrigin: GatewayOrigin?
    var onExit: (() -> Void)?
    var running: Bool { child?.isRunning == true && control != nil }
    var available: Bool { FileManager.default.isExecutableFile(atPath: contents.appendingPathComponent("Helpers/node").path) }
    var log: URL { home.appendingPathComponent("logs/mac-host.log") }
    var sharing: Bool { service != nil }

    init(contents: URL = Bundle.main.bundleURL.appendingPathComponent("Contents")) { self.contents = contents }

    private func process(_ args: [String]) throws -> Process {
        let p = Process()
        let node = contents.appendingPathComponent("Helpers/node")
        let cli = contents.appendingPathComponent("Resources/Gateway/server/cli.mjs")
        p.executableURL = node
        p.arguments = [cli.path] + args
        var env = ProcessInfo.processInfo.environment
        let user = FileManager.default.homeDirectoryForCurrentUser.path
        env["PATH"] = [node.deletingLastPathComponent().path, env["PATH"] ?? "/usr/bin:/bin",
                       "/opt/homebrew/bin", "/usr/local/bin", user + "/.local/bin", user + "/.t3/bin"].joined(separator: ":")
        env["THREEBOT_HOME"] = home.path
        env["THREEBOT_MAC_HOST"] = "1"
        env["HOST"] = "127.0.0.1"
        env["PORT"] = String(gatewayURL().port ?? 3780)
        p.environment = env
        try FileManager.default.createDirectory(at: log.deletingLastPathComponent(), withIntermediateDirectories: true)
        if !FileManager.default.fileExists(atPath: log.path) {
            FileManager.default.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        let output = try FileHandle(forWritingTo: log)
        try output.seekToEnd()
        p.standardOutput = output
        p.standardError = output
        p.standardInput = FileHandle.nullDevice
        p.currentDirectoryURL = home
        return p
    }

    /// Probe before setup so an existing service or unrelated port is never taken over.
    func ready(_ url: URL) async throws -> Bool {
        var request = URLRequest(url: url.appendingPathComponent("api/health"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 3)
        request.httpShouldHandleCookies = false
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let health = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            guard response.url == request.url, health?["ok"] as? Bool == true, health?["version"] is String,
                  health?["profile"] == nil else {
                throw HostError("Another service is using \(url.absoluteString). Check the port in your Threebot settings.")
            }
            return true
        } catch let error as URLError where error.code == .cannotConnectToHost { return false }
    }

    func start(url: URL) async throws {
        if try await ready(url) { return }
        guard available, GatewayOrigin.isLoopback(url.host ?? "") else {
            throw HostError("The configured gateway is unavailable. Check your server address.")
        }
        if !running {
            let setup = try process(["up", "--no-open", "--no-service"])
            child = setup
            try setup.run()
            while setup.isRunning { try await Task.sleep(for: .milliseconds(200)) }
            guard setup.terminationStatus == 0 else {
                throw HostError("Threebot could not finish setting up T3 Code. Check your internet connection and the host log.")
            }
            if try await ready(url) { child = nil; return }
            let gateway = try process(["serve"])
            let input = Pipe()
            control = input
            gateway.standardInput = input
            child = gateway
            try gateway.run()
        }
        for _ in 0..<160 {
            guard running else { break }
            if try await ready(url), let process = child {
                process.terminationHandler = { [weak self] ended in
                    Task { @MainActor in
                        guard let self, self.child === ended else { return }
                        self.stop()
                        self.onExit?()
                    }
                }
                return
            }
            try await Task.sleep(for: .milliseconds(250))
        }
        stop()
        throw HostError("Threebot did not start. Open the host log for details.")
    }

    private var reply: URL { home.appendingPathComponent("wifi-\(child?.processIdentifier ?? 0).json") }

    func enableWiFi() async throws -> GatewayOrigin {
        guard running, let control else { throw HostError("Local Wi-Fi requires the bundled Mac host.") }
        try? FileManager.default.removeItem(at: reply)
        try control.fileHandleForWriting.write(contentsOf: Data("wifi-on\n".utf8))
        for _ in 0..<80 {
            try await Task.sleep(for: .milliseconds(125))
            guard let data = try? Data(contentsOf: reply), let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
            if let message = result["error"] as? String {
                stopAdvertising()
                throw HostError(message)
            }
            guard let address = result["url"] as? String, let origin = try? GatewayOrigin.pairing(address),
                  origin.certificateHash != nil else { continue }
            if sharedOrigin == origin { return origin }
            stopAdvertising()
            let ad = NetService(domain: "local.", type: "_threebot._tcp.", name: "Threebot · " + origin.host, port: Int32(origin.effectivePort))
            ad.setTXTRecord(NetService.data(fromTXTRecord: ["url": Data(address.utf8)]))
            ad.publish()
            sharedOrigin = origin
            service = ad
            return origin
        }
        disableWiFi()
        throw HostError("Could not start Wi-Fi sharing. Check your network and try again.")
    }

    private func stopAdvertising() {
        service?.stop()
        sharedOrigin = nil
        service = nil
    }

    func disableWiFi() {
        stopAdvertising()
        try? control?.fileHandleForWriting.write(contentsOf: Data("wifi-off\n".utf8))
    }

    func stop() {
        stopAdvertising()
        if let child, child.isRunning { child.terminate() }
        try? control?.fileHandleForWriting.close()
        if child != nil { try? FileManager.default.removeItem(at: reply) }
        child = nil
        control = nil
    }
}
