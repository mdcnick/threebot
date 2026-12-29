import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The `Cookie` header the web view would send to a gateway URL, built from its cookie store, so a
/// native request is signed in exactly as the page is. Only cookies for that URL go: host or domain
/// match, path match, Secure only over https, and not expired.
public enum GatewayCookies {
    public static func header(for url: URL, from cookies: [HTTPCookie], now: Date = Date()) -> String? {
        guard let host = url.host?.lowercased() else { return nil }
        let secure = url.scheme?.lowercased() == "https"
        let path = url.path.isEmpty ? "/" : url.path
        let matching = cookies.filter { cookie in
            if let expires = cookie.expiresDate, expires <= now { return false }
            if cookie.isSecure && !secure { return false }
            return domainMatches(host: host, domain: cookie.domain) && pathMatches(path: path, cookiePath: cookie.path)
        }
        guard !matching.isEmpty else { return nil }
        // Longer paths first, as browsers send them.
        return matching.sorted { $0.path.count > $1.path.count }
            .map { "\($0.name)=\($0.value)" }
            .joined(separator: "; ")
    }

    /// Whether the web view would send this cookie to the gateway's host: the cookies Sign Out removes.
    public static func belongs(_ cookie: HTTPCookie, to url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        return domainMatches(host: host, domain: cookie.domain)
    }

    /// Whether a website data record (WebKit names it by site, such as `example.com`) holds data for
    /// the gateway's host: the storage Sign Out clears along with the cookies.
    public static func siteRecord(named site: String, matches url: URL) -> Bool {
        guard let host = url.host?.lowercased(), !site.isEmpty else { return false }
        let site = site.lowercased()
        return host == site || host.hasSuffix("." + site)
    }

    static func domainMatches(host: String, domain rawDomain: String) -> Bool {
        let domain = rawDomain.lowercased()
        guard domain.hasPrefix(".") else { return host == domain }
        let bare = String(domain.dropFirst())
        return host == bare || host.hasSuffix(domain)
    }

    static func pathMatches(path: String, cookiePath rawPath: String) -> Bool {
        let cookiePath = rawPath.isEmpty ? "/" : rawPath
        if path == cookiePath || cookiePath == "/" { return true }
        guard path.hasPrefix(cookiePath) else { return false }
        return cookiePath.hasSuffix("/") || path.dropFirst(cookiePath.count).hasPrefix("/")
    }
}
