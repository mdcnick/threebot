import Foundation
import XCTest
@testable import ThreebotCore

final class PairingTests: XCTestCase {
    let mac = "https://studio.local:3788/"
    let fingerprint = String(repeating: "fa", count: 32)

    func testPinNeverLeavesTheDeviceInARequestOrBotLink() throws {
        let address = mac + "#threebot-pin=" + fingerprint
        let origin = try GatewayOrigin.pairing(address)
        XCTAssertEqual(origin.certificateHash, fingerprint)
        XCTAssertEqual(origin.pairingAddress, address)
        XCTAssertEqual(origin.url.absoluteString, mac)
        XCTAssertEqual(BotLink.url(for: "desk", on: origin)?.absoluteString, mac + "?bot=desk")
        XCTAssertNil(try GatewayOrigin.pairing("https://mac.example.ts.net").certificateHash)
    }

    func testRejectsSecretsAndUnrelatedCodes() {
        for input in ["http://studio.local", "threebot://open", "https://a:b@mac.local",
                      mac + "?token=abc", mac + "login", mac + "#threebot-pin=a",
                      "https://other.example/#threebot-pin=" + fingerprint,
                      mac + "#threebot-pin=" + String(repeating: "z", count: 64)] {
            XCTAssertThrowsError(try GatewayOrigin.pairing(input), input)
        }
    }

    func testSwitchAndForget() throws {
        let name = "threebot-pairing-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let store = OriginStore(defaults: defaults, allowInsecureLoopback: false)
        let local = try GatewayOrigin.pairing(mac + "#threebot-pin=" + fingerprint)
        let other = try GatewayOrigin.pairing("https://second.example.ts.net/")
        store.save(local)
        store.save(other)
        store.save(local)
        XCTAssertEqual(store.saved, [local, other])
        XCTAssertEqual(store.load(), local)
        store.forget(other)
        XCTAssertEqual(store.saved, [local])
        store.forget(local)
        XCTAssertNil(store.load())
        XCTAssertTrue(store.saved.isEmpty)
    }
}
