import Foundation

/// The Threebot gateway the app opens. It is an origin only (scheme, host and port), because
/// the web app is served at `/` and its links are absolute paths. The only way to make one is
/// `parse`, so every origin the app holds has been validated.
public struct GatewayOrigin: Hashable, Sendable, CustomStringConvertible {
    public private(set) var certificateHash: String?
    public let scheme: String
    /// Lowercased. An IPv6 address is stored without brackets.
    public let host: String
    /// `nil` means the scheme's default port.
    public let port: Int?

    private init(scheme: String, host: String, port: Int?) {
        self.scheme = scheme
        self.host = host
        self.port = port
    }

    public enum Problem: Error, Equatable, Sendable {
        case empty
        case invalid
        case unsupportedScheme(String)
        case credentials
        case missingHost
        /// Plain HTTP to a host that is not loopback, or to loopback in a release build.
        case insecure(String)

        public var message: String {
            switch self {
            case .empty: return "Enter your Threebot address."
            case .invalid: return "That is not a valid web address."
            case .unsupportedScheme(let scheme): return "\(scheme):// addresses are not supported. Use https://."
            case .credentials: return "Remove the user name and password from the address. Sign in on the Threebot page instead."
            case .missingHost: return "The address needs a host name, like bot.example.com."
            case .insecure(let host): return "\(host) must use https://. Plain http:// works only for this device's own loopback address in development builds."
            }
        }
    }

    /// Reads what someone typed or pasted. A full Threebot link is accepted and reduced to its origin.
    /// Without a scheme, https is assumed, except for loopback in development builds, where the
    /// gateway listens on plain http (the Simulator shares the Mac's loopback).
    public static func parse(_ input: String, allowInsecureLoopback: Bool) throws -> GatewayOrigin {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw Problem.empty }
        guard !text.contains(where: { $0.isWhitespace }) else { throw Problem.invalid }
        var candidate = text
        if !text.contains("://") {
            let bare = URLComponents(string: "https://" + text)?.host.map(unbracketed) ?? ""
            candidate = (allowInsecureLoopback && isLoopback(bare) ? "http://" : "https://") + text
        }
        guard let components = URLComponents(string: candidate), let rawScheme = components.scheme else { throw Problem.invalid }
        let scheme = rawScheme.lowercased()
        guard scheme == "https" || scheme == "http" else { throw Problem.unsupportedScheme(scheme) }
        guard components.user == nil, components.password == nil else { throw Problem.credentials }
        // The host as typed: a percent-encoded one would be decoded by `host` and slip past the checks.
        let host = unbracketed(components.percentEncodedHost ?? "").lowercased()
        guard !host.isEmpty else { throw Problem.missingHost }
        guard isValidHost(host) else { throw Problem.invalid }
        var port = components.port
        if let value = port {
            guard (1...65535).contains(value) else { throw Problem.invalid }
            if value == defaultPort(for: scheme) { port = nil }
        }
        if scheme == "http" && !(allowInsecureLoopback && isLoopback(host)) { throw Problem.insecure(host) }
        return GatewayOrigin(scheme: scheme, host: host, port: port)
    }

    /// `scheme://host[:port]/`, the page the app opens.
    public var url: URL {
        var components = URLComponents()
        components.scheme = scheme
        components.host = host.contains(":") ? "[\(host)]" : host
        components.port = port
        components.path = "/"
        return components.url!
    }

    /// `host` or `host:port`, for showing to people.
    public var displayName: String {
        let shownHost = host.contains(":") ? "[\(host)]" : host
        return port.map { "\(shownHost):\($0)" } ?? shownHost
    }

    public var description: String { url.absoluteString }

    public var effectivePort: Int { port ?? GatewayOrigin.defaultPort(for: scheme) }

    /// Whether `url` is on this exact origin.
    public func matches(_ url: URL) -> Bool {
        guard let urlScheme = url.scheme?.lowercased(), let urlHost = url.host else { return false }
        return matches(scheme: urlScheme, host: urlHost, port: url.port ?? 0)
    }

    /// Whether a security origin as WebKit reports it is this one. WebKit reports a default port as 0.
    public func matches(scheme otherScheme: String, host otherHost: String, port otherPort: Int) -> Bool {
        let otherScheme = otherScheme.lowercased()
        let resolvedPort = otherPort == 0 ? GatewayOrigin.defaultPort(for: otherScheme) : otherPort
        return otherScheme == scheme && GatewayOrigin.unbracketed(otherHost).lowercased() == host && resolvedPort == effectivePort
    }

    /// `localhost`, `::1` and 127.0.0.0/8.
    public static func isLoopback(_ host: String) -> Bool {
        let host = unbracketed(host).lowercased()
        if host == "localhost" || host == "::1" { return true }
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        return parts.count == 4 && parts[0] == "127" && parts.allSatisfy { UInt8($0) != nil }
    }

    static func defaultPort(for scheme: String) -> Int { scheme == "http" ? 80 : 443 }

    static func unbracketed(_ host: String) -> String {
        host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
    }

    /// A DNS name or IPv4 address, or an IPv6 address. Percent-encoded and other odd hosts are refused.
    static func isValidHost(_ host: String) -> Bool {
        if host.contains(":") { return host.allSatisfy { $0.isHexDigit || $0 == ":" || $0 == "." } }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        return host.count <= 253 && labels.allSatisfy { label in
            !label.isEmpty && label.count <= 63 && !label.hasPrefix("-") && !label.hasSuffix("-")
                && label.allSatisfy { ($0.isASCII && ($0.isLetter || $0.isNumber)) || $0 == "-" || $0 == "_" }
        }
    }
}

extension GatewayOrigin {
    /// Only addresses can be scanned. No login links, arbitrary paths or embedded passwords.
    public static func pairing(_ input: String) throws -> GatewayOrigin {
        guard input.utf8.count <= 512,
              let parts = URLComponents(string: input),
              parts.scheme?.lowercased() == "https",
              parts.path.isEmpty || parts.path == "/", parts.query == nil else { throw Problem.invalid }
        var result = try parse(input, allowInsecureLoopback: false)
        if let fragment = parts.fragment {
            let prefix = "threebot-pin="
            let pin = String(fragment.dropFirst(prefix.count))
            guard result.host.hasSuffix(".local"), result.port == 3788,
                  fragment.hasPrefix(prefix), pin.count == 64,
                  pin.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { throw Problem.invalid }
            result.certificateHash = pin.lowercased()
        }
        return result
    }

    public var pairingAddress: String {
        url.absoluteString + (certificateHash.map { "#threebot-pin=" + $0 } ?? "")
    }
}
