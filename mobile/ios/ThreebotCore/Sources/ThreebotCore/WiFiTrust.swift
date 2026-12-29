#if canImport(Security) && canImport(CryptoKit)
import Foundation
import Security
import CryptoKit

extension GatewayOrigin {
    /// A pin only applies to this host. Other hosts, including login pages, use system trust.
    public func answer(_ challenge: URLAuthenticationChallenge,
                       completion: (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let remote = challenge.protectionSpace
        guard let certificateHash, remote.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              matches(scheme: remote.protocol ?? "", host: remote.host, port: remote.port) else {
            completion(.performDefaultHandling, nil)
            return
        }
        guard let trust = remote.serverTrust,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
              SHA256.hash(data: SecCertificateCopyData(leaf) as Data).map({ String(format: "%02x", $0) }).joined() == certificateHash else {
            completion(.cancelAuthenticationChallenge, nil)
            return
        }
        completion(.useCredential, URLCredential(trust: trust))
    }
}
#endif
