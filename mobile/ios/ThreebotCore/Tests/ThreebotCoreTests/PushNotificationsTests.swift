import XCTest
@testable import ThreebotCore
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

final class PushNotificationsTests: XCTestCase {
    private let origin = try! GatewayOrigin.parse("https://bot.example.com", allowInsecureLoopback: false)

    // MARK: Token and environment

    func testDeviceTokenIsLowercaseHex() {
        XCTAssertEqual(DeviceToken.hex(Data([0x00, 0x0f, 0xa0, 0xff])), "000fa0ff")
        let token = Data((0..<32).map { UInt8($0 * 7 & 0xff) })
        let hex = DeviceToken.hex(token)
        XCTAssertEqual(hex.count, 64)
        XCTAssertEqual(hex, hex.lowercased())
        XCTAssertTrue(hex.allSatisfy(\.isHexDigit))
        XCTAssertEqual(DeviceToken.hex(Data()), "")
    }

    func testEnvironmentFollowsTheEntitlement() {
        XCTAssertEqual(APNsEnvironment(apsEnvironment: "development"), .sandbox)
        XCTAssertEqual(APNsEnvironment(apsEnvironment: "production"), .production)
        XCTAssertEqual(APNsEnvironment(apsEnvironment: " Production "), .production)
        XCTAssertNil(APNsEnvironment(apsEnvironment: ""))
        XCTAssertNil(APNsEnvironment(apsEnvironment: "$(APS_ENVIRONMENT)"), "an unexpanded build setting is not an environment")
        XCTAssertNil(APNsEnvironment(apsEnvironment: nil))
        XCTAssertEqual(APNsEnvironment.sandbox.rawValue, "sandbox")
    }

    func testEnvironmentComesFromTheProvisioningProfile() {
        // A profile is binary CMS around an XML plist; the bytes around it must not matter.
        let profile = { (plist: String) in Data([0x30, 0x82, 0x0b, 0x00, 0xff, 0x00]) + Data(plist.utf8) + Data([0x00, 0xa0, 0xff]) }
        let entitlements = { (value: String) in
            "<?xml version=\"1.0\"?><plist><dict><key>Entitlements</key><dict>\n\t\t<key>aps-environment</key>\n\t\t<string>\(value)</string>\n</dict></dict></plist>"
        }
        XCTAssertEqual(APNsEnvironment(provisioningProfile: profile(entitlements("development"))), .sandbox)
        XCTAssertEqual(APNsEnvironment(provisioningProfile: profile(entitlements("production"))), .production)
        XCTAssertNil(APNsEnvironment(provisioningProfile: profile(entitlements("staging"))))
        XCTAssertNil(APNsEnvironment(provisioningProfile: profile("<plist><dict><key>get-task-allow</key><true/></dict></plist>")), "no push entitlement")
        XCTAssertNil(APNsEnvironment(provisioningProfile: profile("<key>aps-environment</key><true/><string>production</string>")), "the value must follow its key")
        XCTAssertNil(APNsEnvironment(provisioningProfile: profile("<key>aps-environment</key><string>production")), "an unclosed value")
        XCTAssertNil(APNsEnvironment(provisioningProfile: Data()))
    }

    // MARK: Which gateway a notification came from

    func testANotificationActsOnlyOnTheGatewayItCameFrom() {
        let own = "0123456789abcdef"
        XCTAssertTrue(NotificationLink.belongs(["originHash": own, "bot": "ada"], toOriginHash: own))
        XCTAssertFalse(NotificationLink.belongs(["originHash": "fedcba9876543210"], toOriginHash: own), "another gateway's notice")
        XCTAssertFalse(NotificationLink.belongs(["originHash": own], toOriginHash: nil), "no gateway open")
        XCTAssertFalse(NotificationLink.belongs(["originHash": "0123456789ABCDEF"], toOriginHash: own), "a malformed value")
        XCTAssertFalse(NotificationLink.belongs(["originHash": 42], toOriginHash: own))
        // A notice that names no gateway can't be tied to the open one, so it never falls through to it.
        XCTAssertFalse(NotificationLink.belongs(["bot": "ada"], toOriginHash: own), "no hashless fallback while a gateway is open")
        XCTAssertFalse(NotificationLink.belongs(["kind": "resolved", "tag": "abc"], toOriginHash: own), "nor for a resolution")
        XCTAssertTrue(NotificationLink.belongs(["bot": "ada"], toOriginHash: nil), "with none open, only a notice naming none")
        XCTAssertEqual(NotificationLink.originHash(in: ["originHash": own]), own)
        XCTAssertNil(NotificationLink.originHash(in: ["originHash": "0123"]))

        // A resolution takes back only its own gateway's notice.
        let resolution: [AnyHashable: Any] = ["kind": "resolved", "tag": "abc", "originHash": own]
        XCTAssertTrue(NotificationLink.resolution(resolution, removes: ["tag": "abc", "originHash": own], deliveredAt: .distantPast))
        XCTAssertFalse(NotificationLink.resolution(resolution, removes: ["tag": "abc", "originHash": "fedcba9876543210"], deliveredAt: .distantPast))
        XCTAssertFalse(NotificationLink.resolution(resolution, removes: ["tag": "abc"], deliveredAt: .distantPast))
    }

    // MARK: Tapping a notification

    func testATapOpensTheGatewayPathItCarries() {
        let info: [AnyHashable: Any] = ["url": "/?bot=ada&thread=t-1&request=r-9", "bot": "ada", "thread": "t-1", "tag": "waiting:ada:t-1"]
        XCTAssertEqual(NotificationLink.target(for: info, on: origin)?.absoluteString, "https://bot.example.com/?bot=ada&thread=t-1&request=r-9")
    }

    func testATapNeverLeavesTheGateway() {
        for url in ["https://evil.example/?bot=ada", "//evil.example/x", "javascript:alert(1)", "\\\\evil.example", "?bot=ada", ""] {
            let info: [AnyHashable: Any] = ["url": url]
            XCTAssertNil(NotificationLink.target(for: info, on: origin), url)
        }
        // A bad url falls back to the validated parts.
        let info: [AnyHashable: Any] = ["url": "https://evil.example/", "bot": "ada"]
        XCTAssertEqual(NotificationLink.target(for: info, on: origin)?.absoluteString, "https://bot.example.com/?bot=ada")
    }

    func testATapWithoutAURLBuildsTheRouteFromItsParts() {
        XCTAssertEqual(NotificationLink.target(for: ["bot": "ada", "thread": "t-1"], on: origin)?.absoluteString, "https://bot.example.com/?bot=ada&thread=t-1")
        XCTAssertEqual(NotificationLink.target(for: ["room": "r_1", "bot": "ada"], on: origin)?.absoluteString, "https://bot.example.com/?room=r_1", "a room wins")
        XCTAssertEqual(NotificationLink.target(for: ["bot": "archived:t-9"], on: origin)?.absoluteString, "https://bot.example.com/?bot=archived:t-9")
        XCTAssertEqual(NotificationLink.target(for: ["bot": "ada", "thread": "bad thread"], on: origin)?.absoluteString, "https://bot.example.com/?bot=ada", "a malformed thread is dropped")
        XCTAssertNil(NotificationLink.target(for: ["bot": "../x"], on: origin))
        XCTAssertNil(NotificationLink.target(for: ["room": "a b"], on: origin))
        XCTAssertNil(NotificationLink.target(for: [:], on: origin))
        XCTAssertNil(NotificationLink.target(for: ["bot": 42], on: origin), "a field of the wrong type is ignored")
    }

    func testAResolutionNamesTheTagToTakeBack() {
        XCTAssertTrue(NotificationLink.isResolution(["kind": "resolved", "tag": "waiting:ada:t"]))
        XCTAssertFalse(NotificationLink.isResolution(["kind": "resolved"]))
        XCTAssertFalse(NotificationLink.isResolution(["kind": "finished", "tag": "ada"]))
        XCTAssertEqual(NotificationLink.tag(in: ["tag": "ada"]), "ada")
        XCTAssertNil(NotificationLink.tag(in: ["tag": ""]))
        XCTAssertNil(NotificationLink.tag(in: ["tag": String(repeating: "x", count: 513)]))
    }

    func testALateResolutionNeverTakesBackANewerRequestInTheSameConversation() {
        let sentAt = Date(timeIntervalSince1970: 1_800_000_000)
        let resolution: [AnyHashable: Any] = ["kind": "resolved", "tag": "waiting:ada:t", "sentAt": NSNumber(value: sentAt.timeIntervalSince1970 * 1_000)]
        let waiting: [AnyHashable: Any] = ["kind": "waiting", "tag": "waiting:ada:t"]
        XCTAssertEqual(NotificationLink.sentAt(in: resolution), sentAt)
        XCTAssertTrue(NotificationLink.resolution(resolution, removes: waiting, deliveredAt: sentAt.addingTimeInterval(-30)), "the request it answers")
        XCTAssertFalse(NotificationLink.resolution(resolution, removes: waiting, deliveredAt: sentAt.addingTimeInterval(5)), "a newer request, delivered after it was sent")
        XCTAssertFalse(NotificationLink.resolution(resolution, removes: ["tag": "waiting:ada:other"], deliveredAt: .distantPast), "another conversation")
        XCTAssertFalse(NotificationLink.resolution(waiting, removes: waiting, deliveredAt: .distantPast), "only a resolution removes")
        // An older gateway's resolution has no sentAt: it removes by tag alone.
        XCTAssertTrue(NotificationLink.resolution(["kind": "resolved", "tag": "waiting:ada:t"], removes: waiting, deliveredAt: .distantFuture))
        XCTAssertNil(NotificationLink.sentAt(in: ["sentAt": "soon"]))
    }

    func testAnUnstampedResolutionRemovesOnlyAnUnstampedNotice() {
        let own = "0123456789abcdef"
        let unstampedResolution: [AnyHashable: Any] = ["kind": "resolved", "tag": "waiting:ada:t", "originHash": own]
        let unstampedNotice: [AnyHashable: Any] = ["kind": "waiting", "tag": "waiting:ada:t", "originHash": own]
        let stampedNotice: [AnyHashable: Any] = ["kind": "waiting", "tag": "waiting:ada:t", "originHash": own, "sentAt": NSNumber(value: 1_800_000_000_000.0)]
        XCTAssertTrue(NotificationLink.resolution(unstampedResolution, removes: unstampedNotice, deliveredAt: .distantPast), "an older gateway's notice")
        XCTAssertFalse(NotificationLink.resolution(unstampedResolution, removes: stampedNotice, deliveredAt: .distantPast), "a stamped notice needs a stamped resolution")
        XCTAssertFalse(NotificationLink.resolution(PushNotice(userInfo: unstampedResolution).userInfo, removes: PushNotice(userInfo: stampedNotice).userInfo, deliveredAt: .distantPast))
    }

    func testAResolutionComparesTheGatewaysClocksNotThePhones() {
        // The gateway's clock: the notice went out at T, the resolution at T + 2 s, a newer notice at T + 4 s.
        let t = 1_800_000_000_000.0
        let ms = { (value: Double) in NSNumber(value: value) }
        let resolution: [AnyHashable: Any] = ["kind": "resolved", "tag": "waiting:ada:t", "originHash": "0123456789abcdef", "sentAt": ms(t + 2_000)]
        let older: [AnyHashable: Any] = ["kind": "waiting", "tag": "waiting:ada:t", "originHash": "0123456789abcdef", "sentAt": ms(t)]
        let newer: [AnyHashable: Any] = ["kind": "waiting", "tag": "waiting:ada:t", "originHash": "0123456789abcdef", "sentAt": ms(t + 4_000)]
        let gatewayTime = Date(timeIntervalSince1970: t / 1_000)
        // This phone's clock is hours ahead of or behind the gateway's: what it stamps on delivery
        // (deliveredAt) is far from either sentAt, and must not decide.
        for skew in [-6.0 * 3_600, -90, 0, 90, 6.0 * 3_600] {
            let phone = gatewayTime.addingTimeInterval(skew)
            XCTAssertTrue(NotificationLink.resolution(resolution, removes: older, deliveredAt: phone), "the older notice goes, skew \(skew) s")
            XCTAssertFalse(NotificationLink.resolution(resolution, removes: newer, deliveredAt: phone.addingTimeInterval(4)), "the newer one stays, skew \(skew) s")
        }
        // Sent in the same millisecond: the notice came first, so it goes.
        XCTAssertTrue(NotificationLink.resolution(resolution, removes: ["tag": "waiting:ada:t", "originHash": "0123456789abcdef", "sentAt": ms(t + 2_000)], deliveredAt: .distantFuture))
        // A notice without sentAt (an older gateway's) falls back to when this phone received it.
        var unstamped = older
        unstamped["sentAt"] = nil
        XCTAssertTrue(NotificationLink.resolution(resolution, removes: unstamped, deliveredAt: gatewayTime))
        XCTAssertFalse(NotificationLink.resolution(resolution, removes: unstamped, deliveredAt: gatewayTime.addingTimeInterval(5)))
        // PushNotice carries both through to the main actor.
        XCTAssertTrue(NotificationLink.resolution(PushNotice(userInfo: resolution).userInfo, removes: PushNotice(userInfo: older).userInfo, deliveredAt: .distantFuture))
    }

    // MARK: What is on screen

    func testThePageAddressNamesTheView() {
        let view = { (path: String) in PushView.current(page: URL(string: "https://bot.example.com\(path)"), on: self.origin) }
        XCTAssertEqual(view("/?bot=ada"), PushView(bot: "ada"))
        XCTAssertEqual(view("/?bot=ada&thread=t-1"), PushView(bot: "ada", thread: "t-1"))
        XCTAssertEqual(view("/?room=r1&bot=ada&thread=t-1"), PushView(room: "r1"))
        XCTAssertNil(view("/"))
        XCTAssertNil(view("/?bot=bad%20bot"))
        XCTAssertNil(PushView.current(page: URL(string: "https://other.example/?bot=ada"), on: origin), "another site shows nothing")
        XCTAssertNil(PushView.current(page: nil, on: origin))
        XCTAssertEqual(view("/?bot=ada&thread=t-1")?.key, "thread:t-1")
        XCTAssertEqual(view("/?bot=ada")?.key, "bot:ada")
        XCTAssertEqual(view("/?room=r1")?.key, "room:r1")
    }

    func testANoticeForTheOpenViewIsRecognizedByTheGatewaysRule() {
        let chat = PushView(bot: "ada")
        XCTAssertTrue(chat.shows(["bot": "ada", "kind": "finished"]))
        XCTAssertFalse(chat.shows(["bot": "ada", "thread": "side-1", "kind": "waiting"]), "another conversation of the same Bot still shows")
        XCTAssertFalse(chat.shows(["bot": "bob"]))
        XCTAssertFalse(chat.shows(["bot": "ada", "kind": "resolved"]))
        XCTAssertFalse(chat.shows([:]))
        XCTAssertTrue(PushView(bot: "ada", thread: "side-1").shows(["bot": "ada", "thread": "side-1"]))
        XCTAssertTrue(PushView(room: "r1").shows(["room": "r1"]))
    }

    func testOnlyTheOpenGatewaysNoticeCountsAsOnScreen() {
        let own = "0123456789abcdef"
        let chat = PushView(bot: "ada")
        XCTAssertTrue(chat.shows(["bot": "ada", "kind": "finished", "originHash": own], forOriginHash: own))
        XCTAssertFalse(chat.shows(["bot": "ada", "originHash": "fedcba9876543210"], forOriginHash: own), "another gateway's Bot with the same slug")
        XCTAssertFalse(chat.shows(["bot": "ada"], forOriginHash: own), "a notice naming no gateway")
        XCTAssertFalse(chat.shows(["bot": "bob", "originHash": own], forOriginHash: own), "another Bot on this gateway")
    }

    // MARK: Registration state

    func testRegistrationWaitsForPermissionGatewaySupportAndAToken() {
        var status = PushStatus()
        XCTAssertFalse(status.needsRegistration)
        XCTAssertFalse(status.shouldAskPermission, "don't ask before the gateway says it can send")
        status.gateway = .supported
        XCTAssertTrue(status.shouldAskPermission)
        status.permission = .allowed
        XCTAssertFalse(status.needsRegistration, "no token yet")
        status.token = String(repeating: "a", count: 64)
        XCTAssertTrue(status.needsRegistration)
        XCTAssertFalse(status.canSendTest)
        status.registered = true
        XCTAssertFalse(status.needsRegistration)
        XCTAssertTrue(status.canSendTest)
        XCTAssertEqual(status.summary, "On. This iPhone gets notifications from this server.")
    }

    func testAGatewayWithoutAPNsFallsBackToTheWebApp() {
        let status = PushStatus(permission: .allowed, gateway: .unsupported, token: "ab")
        XCTAssertFalse(status.needsRegistration)
        XCTAssertFalse(status.shouldAskPermission)
        XCTAssertTrue(status.showsWebAppFallback)
        XCTAssertFalse(PushStatus(gateway: .supported).showsWebAppFallback)
        XCTAssertFalse(PushStatus(gateway: .unknown).showsWebAppFallback)
    }

    func testSigningOutPausesRegistrationUntilTurnedBackOn() throws {
        var status = PushStatus(permission: .allowed, gateway: .supported, token: "ab", paused: true)
        XCTAssertFalse(status.needsRegistration, "a page that loads signed in does not register again")
        XCTAssertFalse(PushStatus(gateway: .supported, paused: true).shouldAskPermission)
        XCTAssertEqual(status.summary, "Off for this server since you signed out. Turn them on to get notifications again.")
        status.paused = false
        XCTAssertTrue(status.needsRegistration)

        let defaults = try XCTUnwrap(UserDefaults(suiteName: "threebot-tests-\(UUID().uuidString)"))
        let pauses = PushPauses(defaults: defaults)
        let origin = try GatewayOrigin.parse("https://bot.example.com", allowInsecureLoopback: false)
        let other = try GatewayOrigin.parse("https://other.example.com", allowInsecureLoopback: false)
        XCTAssertFalse(pauses.isPaused(origin))
        pauses.pause(origin)
        pauses.pause(origin)
        XCTAssertTrue(PushPauses(defaults: defaults).isPaused(origin), "kept between launches")
        XCTAssertFalse(pauses.isPaused(other))
        pauses.resume(origin)
        XCTAssertFalse(pauses.isPaused(origin))
    }

    func testTheLastAcceptedTokenIsKeptPerGatewayUntilForgotten() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "threebot-tests-\(UUID().uuidString)"))
        let registrations = PushRegistrations(defaults: defaults)
        let origin = try GatewayOrigin.parse("https://bot.example.com", allowInsecureLoopback: false)
        let other = try GatewayOrigin.parse("https://other.example.com", allowInsecureLoopback: false)
        XCTAssertNil(registrations.token(for: origin))
        registrations.remember("aa", for: origin)
        registrations.remember("bb", for: other)
        registrations.remember("cc", for: origin)
        XCTAssertEqual(PushRegistrations(defaults: defaults).token(for: origin), "cc", "kept between launches, newest wins")
        registrations.forget(origin)
        XCTAssertNil(registrations.token(for: origin))
        XCTAssertEqual(registrations.token(for: other), "bb")
    }

    func testSignOutClearsOnlyTheGatewaysSiteData() throws {
        let gateway = try XCTUnwrap(URL(string: "https://bot.example.com/"))
        XCTAssertTrue(GatewayCookies.siteRecord(named: "example.com", matches: gateway))
        XCTAssertTrue(GatewayCookies.siteRecord(named: "bot.example.com", matches: gateway))
        XCTAssertTrue(GatewayCookies.siteRecord(named: "EXAMPLE.com", matches: gateway))
        XCTAssertFalse(GatewayCookies.siteRecord(named: "ample.com", matches: gateway))
        XCTAssertFalse(GatewayCookies.siteRecord(named: "other.example", matches: gateway))
        XCTAssertFalse(GatewayCookies.siteRecord(named: "", matches: gateway))
    }

    // MARK: Compacted pushes and the Sendable notice

    func testACompactedNoticeOpensItsBotOrRoomInsteadOfTheHomePage() {
        // server/push.mts drops url (and thread) when compacting under 4 KB; the app rebuilds the route.
        let own = "0123456789abcdef"
        let bot: [AnyHashable: Any] = ["aps": ["alert": ["title": "T", "body": "B"]], "bot": "ada", "tag": "abc", "originHash": own]
        XCTAssertEqual(NotificationLink.target(for: bot, on: origin)?.absoluteString, "https://bot.example.com/?bot=ada")
        XCTAssertTrue(NotificationLink.belongs(bot, toOriginHash: own))
        let room: [AnyHashable: Any] = ["room": "standup", "bot": "ada", "tag": "abc", "originHash": own]
        XCTAssertEqual(NotificationLink.target(for: room, on: origin)?.absoluteString, "https://bot.example.com/?room=standup")
        // Through PushNotice, as the app delegate hands it over.
        XCTAssertEqual(NotificationLink.target(for: PushNotice(userInfo: bot).userInfo, on: origin)?.absoluteString, "https://bot.example.com/?bot=ada")
        XCTAssertEqual(NotificationLink.target(for: PushNotice(userInfo: room).userInfo, on: origin)?.absoluteString, "https://bot.example.com/?room=standup")
    }

    func testPushNoticeKeepsWhatTheRulesReadAndAMalformedOriginHash() {
        let own = "0123456789abcdef"
        let info: [AnyHashable: Any] = ["url": "/?bot=ada&thread=t-1", "bot": "ada", "thread": "t-1", "tag": "waiting:ada:t-1", "kind": "resolved",
                                        "originHash": own, "sentAt": 1_700_000_000_000, "aps": ["content-available": 1], "iconData": "data:x"]
        let notice = PushNotice(userInfo: info)
        XCTAssertEqual(notice, PushNotice(userInfo: notice.userInfo), "round-trips")
        XCTAssertEqual(notice.url, "/?bot=ada&thread=t-1")
        XCTAssertEqual(notice.originHash, own)
        XCTAssertEqual(notice.sentAt, 1_700_000_000_000)
        XCTAssertTrue(NotificationLink.isResolution(notice.userInfo))
        XCTAssertEqual(NotificationLink.sentAt(in: notice.userInfo), NotificationLink.sentAt(in: info))
        XCTAssertTrue(NotificationLink.resolution(notice.userInfo, removes: ["tag": "waiting:ada:t-1", "originHash": own], deliveredAt: Date(timeIntervalSince1970: 1_000)))
        XCTAssertEqual(NotificationLink.target(for: notice.userInfo, on: origin), NotificationLink.target(for: info, on: origin))

        // An originHash that is there but not a string stays malformed, never absent.
        let odd = PushNotice(userInfo: ["bot": "ada", "originHash": 42, "thread": 7])
        XCTAssertEqual(odd.originHash, "")
        XCTAssertNil(odd.thread)
        XCTAssertFalse(NotificationLink.belongs(odd.userInfo, toOriginHash: own))
        XCTAssertNil(PushNotice(userInfo: ["bot": "ada"]).originHash)
        XCTAssertFalse(NotificationLink.belongs(PushNotice(userInfo: ["bot": "ada"]).userInfo, toOriginHash: own), "a hashless notice never falls through")
        // A malformed sentAt on either payload (directly or via PushNotice) never removes a notice.
        let malformedValues: [Any] = ["1700000000000", true, false, NSNumber(value: true), Double.nan, Double.infinity, NSNull(), 0, -1_000]
        let validDelivered: [AnyHashable: Any] = ["tag": "waiting:ada:t-1", "originHash": own, "sentAt": 1_700_000_000_000]
        let validResolution: [AnyHashable: Any] = ["kind": "resolved", "tag": "waiting:ada:t-1", "originHash": own, "sentAt": 1_700_000_010_000]
        let unstampedResolution: [AnyHashable: Any] = ["kind": "resolved", "tag": "waiting:ada:t-1", "originHash": own]
        for bad in malformedValues {
            let badResolution: [AnyHashable: Any] = ["kind": "resolved", "tag": "waiting:ada:t-1", "originHash": own, "sentAt": bad]
            XCTAssertNil(NotificationLink.sentAt(in: badResolution))
            XCTAssertFalse(NotificationLink.resolution(badResolution, removes: validDelivered, deliveredAt: Date(timeIntervalSince1970: 1_000)))
            let wrappedResolution = PushNotice(userInfo: badResolution)
            XCTAssertTrue(wrappedResolution.hasMalformedSentAt)
            XCTAssertNil(wrappedResolution.sentAt)
            XCTAssertFalse(NotificationLink.resolution(wrappedResolution.userInfo, removes: validDelivered, deliveredAt: Date(timeIntervalSince1970: 1_000)))

            let badDelivered: [AnyHashable: Any] = ["tag": "waiting:ada:t-1", "originHash": own, "sentAt": bad]
            XCTAssertNil(NotificationLink.sentAt(in: badDelivered))
            XCTAssertFalse(NotificationLink.resolution(validResolution, removes: badDelivered, deliveredAt: Date(timeIntervalSince1970: 1_000)))
            XCTAssertFalse(NotificationLink.resolution(unstampedResolution, removes: badDelivered, deliveredAt: Date(timeIntervalSince1970: 1_000)))
            let wrappedDelivered = PushNotice(userInfo: badDelivered)
            XCTAssertTrue(wrappedDelivered.hasMalformedSentAt)
            XCTAssertFalse(NotificationLink.resolution(validResolution, removes: wrappedDelivered.userInfo, deliveredAt: Date(timeIntervalSince1970: 1_000)))
            XCTAssertFalse(NotificationLink.resolution(unstampedResolution, removes: wrappedDelivered.userInfo, deliveredAt: Date(timeIntervalSince1970: 1_000)))
        }
        // Only a genuinely absent sentAt on a delivered notice falls back to deliveredAt.
        let absentDelivered = PushNotice(userInfo: ["tag": "waiting:ada:t-1", "originHash": own])
        XCTAssertFalse(absentDelivered.hasMalformedSentAt)
        XCTAssertTrue(NotificationLink.resolution(validResolution, removes: absentDelivered.userInfo, deliveredAt: Date(timeIntervalSince1970: 1_000)))
    }

    func testLeavingWithoutATokenIsNotDoneWhenTheGatewayMayHoldThisIPhone() {
        XCTAssertTrue(PushStatus(permission: .allowed, gateway: .supported, token: "ab", registered: true).mayHoldRegistrationWithoutToken)
        XCTAssertTrue(PushStatus(permission: .allowed, gateway: .unknown).mayHoldRegistrationWithoutToken, "a cold launch before iOS hands the token over")
        XCTAssertTrue(PushStatus(permission: .allowed, gateway: .unsupported).mayHoldRegistrationWithoutToken, "a modern gateway without an APNs key may still hold an earlier token")
        XCTAssertTrue(PushStatus(permission: .denied, registered: true).mayHoldRegistrationWithoutToken)
        XCTAssertFalse(PushStatus(permission: .notDetermined).mayHoldRegistrationWithoutToken, "never allowed, so never registered")
        XCTAssertFalse(PushStatus(permission: .denied).mayHoldRegistrationWithoutToken)
        XCTAssertFalse(PushStatus(permission: .allowed, gateway: .supported, token: "ab").mayHoldRegistrationWithoutToken, "the gateway said it holds none")
        XCTAssertFalse(PushStatus(permission: .allowed, gateway: .legacy).mayHoldRegistrationWithoutToken, "a confirmed legacy gateway holds nothing")
        XCTAssertTrue(PushStatus(permission: .allowed, gateway: .legacy, registered: true).mayHoldRegistrationWithoutToken, "unless it says so")
    }

    func testLeavingAGatewayFromBeforeNativePushNeedsNoUnregister() {
        // GET /api/push answered with apnsConfigured absent (confirmed legacy), and no token was ever accepted.
        XCTAssertTrue(PushStatus(permission: .allowed, gateway: .legacy).canSkipUnregister(recordedToken: nil))
        XCTAssertTrue(PushStatus(permission: .allowed, gateway: .legacy, token: "ab").canSkipUnregister(recordedToken: nil), "a token iOS handed over, never sent there")
        XCTAssertTrue(PushStatus(permission: .denied, gateway: .legacy).canSkipUnregister(recordedToken: nil))
        XCTAssertTrue(PushStatus(permission: .allowed, gateway: .legacy).showsWebAppFallback)
        XCTAssertTrue(PushStatus(permission: .allowed, gateway: .unsupported).showsWebAppFallback)
        // A modern gateway with apnsConfigured: false still unregisters so a retained token is cleared.
        XCTAssertFalse(PushStatus(permission: .allowed, gateway: .unsupported).canSkipUnregister(recordedToken: nil))
        XCTAssertFalse(PushStatus(permission: .allowed, gateway: .legacy).canSkipUnregister(recordedToken: "ab"), "it once accepted a token")
        XCTAssertFalse(PushStatus(permission: .allowed, gateway: .legacy, token: "ab", registered: true).canSkipUnregister(recordedToken: nil), "it says it holds this one")
        XCTAssertFalse(PushStatus(permission: .allowed, gateway: .supported).canSkipUnregister(recordedToken: nil))
        XCTAssertFalse(PushStatus(permission: .allowed, gateway: .unknown).canSkipUnregister(recordedToken: nil), "not checked yet")
    }

    func testARecordWithoutThisAddressNeedsRegisteringAgain() {
        // GET /api/push with apnsOriginHash answers apnsRegistered: false for a record without it.
        var status = PushStatus(permission: .allowed, gateway: .supported, token: "ab", registered: true)
        XCTAssertFalse(status.needsRegistration)
        status.registered = false
        XCTAssertTrue(status.needsRegistration)
    }

    func testDeniedPermissionAndFailuresReadPlainly() {
        XCTAssertEqual(PushStatus(permission: .denied, gateway: .supported).summary, "Notifications are off for Threebot in iOS Settings.")
        XCTAssertFalse(PushStatus(permission: .denied, gateway: .supported, token: "ab").needsRegistration)
        XCTAssertEqual(PushStatus(permission: .allowed, gateway: .supported, failure: "Sign in on the Threebot page first.").summary, "Sign in on the Threebot page first.")
    }
}

/// The native push requests, against the same stub as GatewayClientTests.
final class GatewayClientPushTests: XCTestCase {
    private let origin = try! GatewayOrigin.parse("https://bot.example.com", allowInsecureLoopback: false)
    private let token = String(repeating: "ab", count: 32)

    private func client() -> GatewayClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        return GatewayClient(origin: origin, configuration: configuration)
    }

    override func setUp() {
        StubProtocol.table.replies = [:]
        StubProtocol.table.requests = []
    }

    /// The JSON a stubbed POST carried. URLProtocol sees the body as a stream.
    private func body(of request: URLRequest) -> [String: String] {
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4_096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                data.append(buffer, count: count)
            }
        }
        return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }

    func testPushSupportReadsTheGatewaysAnswerWithTheTokenAndCookies() async throws {
        StubProtocol.table.replies["/api/push"] = .init(status: 200, body: #"{"publicKey":"k","devices":0,"apnsConfigured":true,"apnsDevices":1,"apnsRegistered":true}"#)
        let support = try await client().pushSupport(token: token, cookieHeader: "threebot_session=abc")
        XCTAssertEqual(support, .init(apnsConfigured: true, apnsRegistered: true))
        let request = try XCTUnwrap(StubProtocol.table.requests.first)
        XCTAssertEqual(request.url?.query, "apnsToken=\(token)")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "threebot_session=abc")
    }

    func testPushSupportNamesTheAddressWithTheToken() async throws {
        StubProtocol.table.replies["/api/push"] = .init(status: 200, body: #"{"apnsConfigured":true,"apnsRegistered":false}"#)
        let support = try await client().pushSupport(token: token, originHash: "0123456789abcdef", cookieHeader: nil)
        XCTAssertEqual(support, .init(apnsConfigured: true, apnsRegistered: false))
        _ = try await client().pushSupport(token: token, originHash: "../etc", cookieHeader: nil)
        _ = try await client().pushSupport(token: nil, originHash: "0123456789abcdef", cookieHeader: nil)
        let requests = StubProtocol.table.requests
        XCTAssertEqual(requests[0].url?.query, "apnsToken=\(token)&apnsOriginHash=0123456789abcdef")
        XCTAssertEqual(requests[1].url?.query, "apnsToken=\(token)", "a malformed address is not sent")
        XCTAssertNil(requests[2].url?.query, "no token, nothing to ask about")
    }

    func testAnOlderGatewayHasNoNativePush() async throws {
        StubProtocol.table.replies["/api/push"] = .init(status: 200, body: #"{"publicKey":"k","devices":2}"#)
        let legacy = try await client().pushSupport(token: nil, cookieHeader: nil)
        XCTAssertEqual(legacy, .init(apnsKnown: false, apnsConfigured: false, apnsRegistered: false))
        XCTAssertNil(StubProtocol.table.requests.first?.url?.query)

        StubProtocol.table.replies["/api/push"] = .init(status: 200, body: #"{"publicKey":"k","devices":2,"apnsConfigured":false,"apnsRegistered":false}"#)
        let modernUnconfigured = try await client().pushSupport(token: nil, cookieHeader: nil)
        XCTAssertEqual(modernUnconfigured, .init(apnsKnown: true, apnsConfigured: false, apnsRegistered: false))
    }

    func testRegisterPostsTokenEnvironmentAndBundleAsJSON() async throws {
        StubProtocol.table.replies["/api/push/apns/register"] = .init(status: 200, body: #"{"ok":true,"devices":1}"#)
        let result = try await client().registerPush(token: token, environment: .sandbox, bundleId: "dev.threebot.mobile", cookieHeader: "s=1")
        XCTAssertEqual(result, .registered)
        let request = try XCTUnwrap(StubProtocol.table.requests.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "s=1")
        XCTAssertNil(request.value(forHTTPHeaderField: "Origin"))
        XCTAssertEqual(body(of: request), ["token": token, "environment": "sandbox", "bundleId": "dev.threebot.mobile"])
    }

    func testRegisterSendsTheGatewaysOriginHashWhenWellFormed() async throws {
        StubProtocol.table.replies["/api/push/apns/register"] = .init(status: 200, body: #"{"ok":true,"devices":1}"#)
        _ = try await client().registerPush(token: token, environment: .production, bundleId: nil, originHash: "0123456789abcdef", cookieHeader: nil)
        _ = try await client().registerPush(token: token, environment: .production, bundleId: nil, originHash: "not-a-hash", cookieHeader: nil)
        let requests = StubProtocol.table.requests
        XCTAssertEqual(body(of: requests[0]), ["token": token, "environment": "production", "originHash": "0123456789abcdef"])
        XCTAssertEqual(body(of: requests[1]), ["token": token, "environment": "production"])
    }

    func testRegisterReportsAGatewayWithoutAPNsAndTheGatewaysReasons() async throws {
        StubProtocol.table.replies["/api/push/apns/register"] = .init(status: 409, body: #"{"error":"not set up","apnsConfigured":false}"#)
        let unsupported = try await client().registerPush(token: token, environment: .production, bundleId: nil, cookieHeader: nil)
        XCTAssertEqual(unsupported, .unsupported)

        StubProtocol.table.replies["/api/push/apns/register"] = .init(status: 400, body: #"{"error":"This gateway sends notifications for the app dev.example.app."}"#)
        do {
            _ = try await client().registerPush(token: token, environment: .production, bundleId: "dev.threebot.mobile", cookieHeader: nil)
            XCTFail("expected a refusal")
        } catch let failure as GatewayClient.Failure {
            XCTAssertEqual(failure, .refused("This gateway sends notifications for the app dev.example.app."))
            XCTAssertEqual(failure.message, "This gateway sends notifications for the app dev.example.app.")
        }

        StubProtocol.table.replies["/api/push/apns/register"] = .init(status: 401, body: #"{"error":"login required"}"#)
        do {
            _ = try await client().registerPush(token: token, environment: .production, bundleId: nil, cookieHeader: nil)
            XCTFail("expected signed out")
        } catch let failure as GatewayClient.Failure {
            XCTAssertEqual(failure, .signedOut)
        }
    }

    func testTestPushReturnsTheCountAndApplesReason() async throws {
        StubProtocol.table.replies["/api/push/apns/test"] = .init(status: 200, body: #"{"sent":0,"removed":0,"watching":0,"error":"DeviceTokenNotForTopic"}"#)
        let result = try await client().sendTestPush(token: token, cookieHeader: nil)
        XCTAssertEqual(result.sent, 0)
        XCTAssertEqual(result.error, "DeviceTokenNotForTopic")
    }

    func testPresenceSendsOnlyTheViewsParts() async throws {
        StubProtocol.table.replies["/api/push/apns/presence"] = .init(status: 200, body: #"{"ok":true,"watching":true}"#)
        try await client().reportPresence(token: token, view: PushView(bot: "ada", thread: "t-1"), cookieHeader: nil)
        try await client().reportPresence(token: token, view: nil, cookieHeader: nil)
        let requests = StubProtocol.table.requests
        XCTAssertEqual(body(of: requests[0]), ["token": token, "bot": "ada", "thread": "t-1"])
        XCTAssertEqual(body(of: requests[1]), ["token": token], "looking away names nothing")
    }

    func testUnregisterPostsTheToken() async throws {
        StubProtocol.table.replies["/api/push/apns/unregister"] = .init(status: 200, body: #"{"ok":true,"devices":0}"#)
        try await client().unregisterPush(token: token, cookieHeader: "s=1")
        XCTAssertEqual(body(of: try XCTUnwrap(StubProtocol.table.requests.first)), ["token": token])
    }

    func testUnregisterFromAGatewayWithoutTheRouteCountsAsDone() async throws {
        // A gateway from before native push answers 404 {"error":"not found"} to any /api route it lacks.
        StubProtocol.table.replies["/api/push/apns/unregister"] = .init(status: 404, body: #"{"error":"not found"}"#)
        try await client().unregisterPush(token: token, cookieHeader: "s=1")
        XCTAssertEqual(StubProtocol.table.requests.count, 1)

        // Other failures still throw, so leaving warns when this iPhone may really still be held.
        for (status, expected) in [(401, GatewayClient.Failure.signedOut), (500, .http(500)), (502, .http(502))] {
            StubProtocol.table.replies["/api/push/apns/unregister"] = .init(status: status, body: #"{"error":"nope"}"#)
            do {
                try await client().unregisterPush(token: token, cookieHeader: nil)
                XCTFail("expected HTTP \(status) to throw")
            } catch let failure as GatewayClient.Failure {
                XCTAssertEqual(failure, expected)
            }
        }
        StubProtocol.table.replies["/api/push/apns/unregister"] = .init(status: 400, body: #"{"error":"bad token"}"#)
        do {
            try await client().unregisterPush(token: token, cookieHeader: nil)
            XCTFail("expected a refusal")
        } catch let failure as GatewayClient.Failure {
            XCTAssertEqual(failure, .refused("bad token"))
        }
    }
}

/// Starts every request and never answers, and records when the request is stopped.
final class HangingProtocol: URLProtocol {
    final class Events: @unchecked Sendable {
        private let lock = NSLock()
        private var _started = 0
        private var _stopped = 0
        var started: Int { lock.lock(); defer { lock.unlock() }; return _started }
        var stopped: Int { lock.lock(); defer { lock.unlock() }; return _stopped }
        func start() { lock.lock(); _started += 1; lock.unlock() }
        func stop() { lock.lock(); _stopped += 1; lock.unlock() }
        func reset() { lock.lock(); _started = 0; _stopped = 0; lock.unlock() }
    }
    static let events = Events()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { HangingProtocol.events.start() }
    override func stopLoading() { HangingProtocol.events.stop() }
}

/// A caller with a deadline (leaving a gateway) cancels its task: the request must stop with it.
final class GatewayClientCancellationTests: XCTestCase {
    private let origin = try! GatewayOrigin.parse("https://bot.example.com", allowInsecureLoopback: false)
    private let token = String(repeating: "ab", count: 32)

    private func client() -> GatewayClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HangingProtocol.self]
        return GatewayClient(origin: origin, configuration: configuration)
    }

    override func setUp() {
        HangingProtocol.events.reset()
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        for _ in 0..<500 where !condition() { try await Task.sleep(nanoseconds: 10_000_000) }
    }

    func testCancellingTheCallingTaskCancelsTheRequestInFlight() async throws {
        let client = client(), token = token
        let call = Task { try await client.registerPush(token: token, environment: .production, bundleId: nil, cookieHeader: nil) }
        try await waitUntil { HangingProtocol.events.started > 0 }
        XCTAssertEqual(HangingProtocol.events.started, 1, "the request went out and hangs")
        let began = Date()
        call.cancel()
        do {
            _ = try await call.value
            XCTFail("expected cancellation")
        } catch {
            XCTAssertTrue(error is CancellationError, "\(error)")
        }
        XCTAssertLessThan(Date().timeIntervalSince(began), 2, "returns at once, not after a timeout")
        try await waitUntil { HangingProtocol.events.stopped > 0 }
        XCTAssertEqual(HangingProtocol.events.stopped, 1, "the URLSession task itself was cancelled")
    }

    func testACallCancelledBeforeItStartsNeverReachesTheGateway() async throws {
        let client = client(), token = token
        let call = Task { () async throws -> GatewayClient.PushSupport in
            while !Task.isCancelled { await Task.yield() }
            return try await client.pushSupport(token: token, cookieHeader: nil)
        }
        call.cancel()
        do {
            _ = try await call.value
            XCTFail("expected cancellation")
        } catch {
            XCTAssertTrue(error is CancellationError, "\(error)")
        }
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(HangingProtocol.events.started, 0)
    }

    func testDataTaskCallResumesOnceWhateverFinishesFirst() async throws {
        // The completion handler arriving after a cancel (NSURLErrorCancelled) is ignored.
        let call = DataTaskCall()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HangingProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let request = URLRequest(url: URL(string: "https://bot.example.com/")!)
        do {
            _ = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(Data, URLResponse), Error>) in
                call.start(session.dataTask(with: request), continuation: continuation)
                call.cancel()
                call.finish(.failure(URLError(.cancelled)))
                call.finish(.success((Data(), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)))
            }
            XCTFail("expected cancellation")
        } catch {
            XCTAssertTrue(error is CancellationError, "\(error)")
        }
    }
}
