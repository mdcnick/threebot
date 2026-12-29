import CoreGraphics
import Foundation
import ImageIO
import XCTest
@testable import ThreebotMacCore

final class NotificationParityTests: XCTestCase {
    private let local = URL(string: "http://127.0.0.1:3780/")!
    private let remote = URL(string: "https://bot.example.com/")!

    /// The app's own check: exact scheme, host and port.
    private func sameOrigin(as gateway: URL) -> (URL) -> Bool {
        { url in url.scheme == gateway.scheme && url.host == gateway.host && url.port == gateway.port }
    }

    // MARK: Title and subtitle

    func testRoutineTitleSplitsIntoBotAndRoutine() {
        let shown = NotificationParity.splitTitle("Bambi · Print Watchdog")
        XCTAssertEqual(shown.title, "Bambi")
        XCTAssertEqual(shown.subtitle, "Print Watchdog")
    }

    func testOnlyTheFirstSeparatorSplits() {
        let shown = NotificationParity.splitTitle("Career · Weekly · Digest")
        XCTAssertEqual(shown.title, "Career")
        XCTAssertEqual(shown.subtitle, "Weekly · Digest")
    }

    func testPlainBotTitleStaysClean() {
        let shown = NotificationParity.splitTitle("  Threebot  ")
        XCTAssertEqual(shown.title, "Threebot")
        XCTAssertEqual(shown.subtitle, "")
    }

    func testRoomTitleNeverSplits() {
        let shown = NotificationParity.splitTitle("Launch · Planning", isRoom: true)
        XCTAssertEqual(shown.title, "Launch · Planning")
        XCTAssertEqual(shown.subtitle, "")
    }

    func testEmptySideKeepsTheWholeTitle() {
        XCTAssertEqual(NotificationParity.splitTitle(" · Print Watchdog").title, "· Print Watchdog")
        XCTAssertEqual(NotificationParity.splitTitle("Bambi · ").subtitle, "")
        XCTAssertEqual(NotificationParity.splitTitle("Bambi·Watchdog").title, "Bambi·Watchdog")
    }

    // MARK: Grouping

    func testThreadIdentifierFollowsTheBotLink() {
        XCTAssertEqual(NotificationParity.threadIdentifier(url: "/?bot=bambi", tag: "bambi", avatarSlug: "bambi"), "bot:bambi")
        XCTAssertEqual(NotificationParity.threadIdentifier(url: "/?bot=bambi&thread=t-1&request=r1", tag: "waiting:bambi:t-1", avatarSlug: nil), "bot:bambi")
        // A routine's tag names the routine, but its link names the Bot.
        XCTAssertEqual(NotificationParity.threadIdentifier(url: "/?bot=bambi&thread=abc", tag: "routine:task-9", avatarSlug: nil), "bot:bambi")
    }

    func testThreadIdentifierForARoom() {
        XCTAssertEqual(NotificationParity.threadIdentifier(url: "/?room=launch_1", tag: "x", avatarSlug: "bambi"), "room:launch_1")
        XCTAssertEqual(NotificationParity.route(fromURL: "/?room=launch_1&bot=bambi"), NotificationParity.Route(room: "launch_1"))
    }

    func testDifferentBotsNeverShareAGroup() {
        let one = NotificationParity.threadIdentifier(url: "/?bot=bambi", tag: "bambi", avatarSlug: "bambi")
        let two = NotificationParity.threadIdentifier(url: "/?bot=career", tag: "career", avatarSlug: "career")
        XCTAssertNotEqual(one, two)
    }

    func testThreadIdentifierFallsBackToTagThenIcon() {
        XCTAssertEqual(NotificationParity.threadIdentifier(url: "./", tag: "waiting:oss:environment:mac:t1", avatarSlug: nil), "bot:oss")
        XCTAssertEqual(NotificationParity.threadIdentifier(url: "./", tag: "routine:task-1", avatarSlug: "bench"), "bot:bench")
        XCTAssertEqual(NotificationParity.threadIdentifier(url: "./", tag: "threebot", avatarSlug: nil), "")
        XCTAssertEqual(NotificationParity.threadIdentifier(url: "", tag: "", avatarSlug: nil), "")
    }

    func testMalformedLinkPartsAreDropped() {
        XCTAssertEqual(NotificationParity.route(fromURL: "/?room=bad%20room"), NotificationParity.Route())
        XCTAssertEqual(NotificationParity.route(fromURL: "/?bot=-lead"), NotificationParity.Route())
        XCTAssertEqual(NotificationParity.route(fromURL: "/?bot=a%2Fb"), NotificationParity.Route())
        XCTAssertEqual(NotificationParity.route(fromURL: "/?bot=archived:thread-1"), NotificationParity.Route(bot: "archived:thread-1"))
        XCTAssertEqual(NotificationParity.route(fromURL: "/?bot=" + String(repeating: "a", count: 201)), NotificationParity.Route())
        XCTAssertEqual(NotificationParity.threadIdentifier(url: "./", tag: "waiting:Bad Slug:t", avatarSlug: "UPPER"), "")
    }

    func testRequestIdentifierReusesTags() throws {
        XCTAssertEqual(NotificationParity.requestIdentifier(id: "p-1", tag: ""), "threebot-p-1")
        XCTAssertEqual(NotificationParity.requestIdentifier(id: "p-1", tag: "bambi"), "threebot-tag-bambi")
        XCTAssertEqual(NotificationParity.requestIdentifier(id: "p-2", tag: "bambi"), NotificationParity.requestIdentifier(id: "p-1", tag: "bambi"))
        let localHash = try XCTUnwrap(NotificationParity.originHash(for: local))
        let remoteHash = try XCTUnwrap(NotificationParity.originHash(for: remote))
        XCTAssertEqual(NotificationParity.requestIdentifier(id: "p-1", tag: "", originHash: localHash), "threebot-\(localHash)-p-1")
        XCTAssertEqual(NotificationParity.requestIdentifier(id: "p-1", tag: "bambi", originHash: localHash), "threebot-\(localHash)-tag-bambi")
        XCTAssertEqual(
            NotificationParity.requestIdentifier(id: "p-2", tag: "bambi", originHash: localHash),
            NotificationParity.requestIdentifier(id: "p-1", tag: "bambi", originHash: localHash)
        )
        // Two servers sharing a Bot slug/tag never collide on OS request identifiers.
        XCTAssertNotEqual(
            NotificationParity.requestIdentifier(id: "p-1", tag: "waiting:bambi:t1", originHash: localHash),
            NotificationParity.requestIdentifier(id: "p-1", tag: "waiting:bambi:t1", originHash: remoteHash)
        )
        // Malformed originHash is ignored rather than injected into the identifier.
        XCTAssertEqual(NotificationParity.requestIdentifier(id: "p-1", tag: "bambi", originHash: "../bad"), "threebot-tag-bambi")
    }

    // MARK: Avatar source

    func testAcceptsTheGatewaysAvatarPath() {
        XCTAssertEqual(NotificationParity.avatarSlug(icon: "/api/bots/bambi/avatar.png", gateway: local, isSameOrigin: sameOrigin(as: local)), "bambi")
        XCTAssertEqual(NotificationParity.avatarSlug(icon: "/api/bots/oss-2/avatar.png?v=Ab_9-xY", gateway: local, isSameOrigin: sameOrigin(as: local)), "oss-2")
        XCTAssertEqual(NotificationParity.avatarSlug(icon: "https://bot.example.com/api/bots/career/avatar.png", gateway: remote, isSameOrigin: sameOrigin(as: remote)), "career")
        XCTAssertEqual(
            NotificationParity.avatarTarget(icon: "/api/bots/bambi/avatar.png", gateway: local, isSameOrigin: sameOrigin(as: local)),
            NotificationParity.AvatarTarget(slug: "bambi", version: nil)
        )
        XCTAssertEqual(
            NotificationParity.avatarTarget(icon: "/api/bots/oss-2/avatar.png?v=Ab_9-xY", gateway: local, isSameOrigin: sameOrigin(as: local)),
            NotificationParity.AvatarTarget(slug: "oss-2", version: "Ab_9-xY")
        )
    }

    func testRejectsOtherOrigins() {
        let check = sameOrigin(as: local)
        XCTAssertNil(NotificationParity.avatarSlug(icon: "https://evil.example/api/bots/bambi/avatar.png", gateway: local, isSameOrigin: check))
        XCTAssertNil(NotificationParity.avatarSlug(icon: "//evil.example/api/bots/bambi/avatar.png", gateway: local, isSameOrigin: check))
        XCTAssertNil(NotificationParity.avatarSlug(icon: "http://127.0.0.1:9999/api/bots/bambi/avatar.png", gateway: local, isSameOrigin: check))
        XCTAssertNil(NotificationParity.avatarSlug(icon: "https://127.0.0.1:3780/api/bots/bambi/avatar.png", gateway: local, isSameOrigin: check))
        XCTAssertNil(NotificationParity.avatarSlug(icon: "http://169.254.169.254/latest/meta-data", gateway: local, isSameOrigin: check))
        XCTAssertNil(NotificationParity.avatarSlug(icon: "file:///etc/passwd", gateway: local, isSameOrigin: check))
        XCTAssertNil(NotificationParity.avatarSlug(icon: "data:image/png;base64,iVBORw0KGgo=", gateway: local, isSameOrigin: check))
    }

    func testRejectsTraversalAndOtherPaths() {
        let check = sameOrigin(as: local)
        for icon in [
            "/api/bots/../../etc/avatar.png",
            "/api/bots/%2e%2e/avatar.png",
            "/api/bots/a%2Fb/avatar.png",
            "/api/bots/bambi/../career/avatar.png",
            "/api/bots/bambi/avatar.png/",
            "/api/bots//avatar.png",
            "/api/bots/Bambi/avatar.png",
            "/api/bots/archived%3Athread/avatar.png",
            "/api/bots/bambi/badge.png",
            "/api/push/badge.png",
            "/icon-192.png",
            "/api/bots/bambi/avatar.png?v=1&x=2",
            "/api/bots/bambi/avatar.png?x=1",
            "/api/bots/bambi/avatar.png?v=",
            "/api/bots/bambi/avatar.png?",
            "/api/bots/bambi/avatar.png#frag",
            "http://user:pass@127.0.0.1:3780/api/bots/bambi/avatar.png",
            "/api/bots/bambi\\avatar.png",
            "/api/bots/bam bi/avatar.png",
            "",
            "   ",
        ] {
            XCTAssertNil(NotificationParity.avatarSlug(icon: icon, gateway: local, isSameOrigin: check), icon)
        }
        let long = "/api/bots/" + String(repeating: "a", count: 64) + "/avatar.png"
        XCTAssertNil(NotificationParity.avatarSlug(icon: long, gateway: local, isSameOrigin: check))
    }

    func testSlugMatchesTheGatewaysAvatarRoute() {
        // server/routes/bots.mts: ^[a-z0-9][a-z0-9-]{0,62}$
        for slug in ["a", "0", "bambi", "oss-2", "9lives", String(repeating: "a", count: 63)] {
            XCTAssertTrue(NotificationParity.isSlug(slug), slug)
        }
        for slug in ["", "-lead", "a_b", "_a", "Bambi", "a.b", "a:b", String(repeating: "a", count: 64), "\u{e9}t\u{e9}"] {
            XCTAssertFalse(NotificationParity.isSlug(slug), slug)
        }
        XCTAssertEqual(NotificationParity.avatarSlug(icon: "/api/bots/" + String(repeating: "b", count: 63) + "/avatar.png", gateway: local,
                                                     isSameOrigin: sameOrigin(as: local)), String(repeating: "b", count: 63))
        XCTAssertNil(NotificationParity.avatarSlug(icon: "/api/bots/-x/avatar.png", gateway: local, isSameOrigin: sameOrigin(as: local)))
    }

    func testAvatarURLIsBuiltFromTheSlugOnly() {
        XCTAssertEqual(NotificationParity.avatarURL(slug: "bambi", gateway: local)?.absoluteString, "http://127.0.0.1:3780/api/bots/bambi/avatar.png")
        XCTAssertEqual(NotificationParity.avatarURL(slug: "bambi", version: "Ab_9-xY", gateway: local)?.absoluteString,
                       "http://127.0.0.1:3780/api/bots/bambi/avatar.png?v=Ab_9-xY")
        XCTAssertEqual(NotificationParity.avatarURL(slug: "bambi", gateway: URL(string: "https://bot.example.com/some/path?q=1")!)?.absoluteString,
                       "https://bot.example.com/api/bots/bambi/avatar.png")
        XCTAssertEqual(NotificationParity.avatarURL(slug: "bambi", gateway: URL(string: "http://[::1]:3780/")!)?.absoluteString,
                       "http://[::1]:3780/api/bots/bambi/avatar.png")
        XCTAssertNil(NotificationParity.avatarURL(slug: "../x", gateway: local))
        XCTAssertNil(NotificationParity.avatarURL(slug: "bambi", version: "bad&x=1", gateway: local))
        XCTAssertNil(NotificationParity.avatarURL(slug: "bambi", version: "", gateway: local))
        XCTAssertNil(NotificationParity.avatarURL(slug: "bambi", gateway: URL(string: "file:///tmp/")!))
    }

    // MARK: Cache scoping

    func testOriginHashIsStableAndScopedByOrigin() throws {
        let hash = try XCTUnwrap(NotificationParity.originHash(for: local))
        XCTAssertTrue(NotificationParity.isOriginHash(hash))
        XCTAssertEqual(NotificationParity.originHash(for: URL(string: "http://127.0.0.1:3780/api/bots/x/avatar.png")!), hash)
        XCTAssertNotEqual(NotificationParity.originHash(for: URL(string: "http://127.0.0.1:3781/")!), hash)
        XCTAssertNotEqual(NotificationParity.originHash(for: URL(string: "https://127.0.0.1:3780/")!), hash)
        XCTAssertNotEqual(NotificationParity.originHash(for: remote), hash)
        // The default port and case don't make a second gateway.
        XCTAssertEqual(NotificationParity.originHash(for: URL(string: "https://BOT.example.com:443/")!), NotificationParity.originHash(for: remote))
        XCTAssertNil(NotificationParity.originHash(for: URL(string: "file:///tmp/")!))
    }

    func testCachePathsStayInsideTheGatewaysFolder() throws {
        let root = URL(fileURLWithPath: "/tmp/caches", isDirectory: true)
        let hash = try XCTUnwrap(NotificationParity.originHash(for: local))
        let directory = try XCTUnwrap(NotificationParity.cacheDirectory(cachesRoot: root, originHash: hash))
        XCTAssertEqual(directory.path, "/tmp/caches/ThreebotMac/NotificationAvatars/\(hash)")
        XCTAssertEqual(NotificationParity.cacheFile(directory: directory, slug: "bambi")?.path, "/tmp/caches/ThreebotMac/NotificationAvatars/\(hash)/bambi.png")
        let key = try XCTUnwrap(NotificationParity.versionCacheKey("v1_A-2"))
        XCTAssertEqual(NotificationParity.cacheFile(directory: directory, slug: "bambi", version: "v1_A-2")?.path,
                       "/tmp/caches/ThreebotMac/NotificationAvatars/\(hash)/bambi.\(key).png")
        // Case-sensitive base64url tokens must remain distinct even on case-insensitive APFS volumes.
        let upper = try XCTUnwrap(NotificationParity.cacheFile(directory: directory, slug: "bambi", version: "Ab"))
        let lower = try XCTUnwrap(NotificationParity.cacheFile(directory: directory, slug: "bambi", version: "ab"))
        XCTAssertNotEqual(upper.path.lowercased(), lower.path.lowercased())
        // Hyphenated slugs never collide with versioned keys because `.` cannot appear in slugs or hex keys.
        XCTAssertNotEqual(NotificationParity.cacheFile(directory: directory, slug: "my-bot", version: nil),
                          NotificationParity.cacheFile(directory: directory, slug: "my", version: "bot"))
        XCTAssertNil(NotificationParity.cacheFile(directory: directory, slug: "bambi", version: "../v1"))
        XCTAssertNil(NotificationParity.cacheFile(directory: directory, slug: "bambi", version: "a.b"))
        XCTAssertNil(NotificationParity.cacheFile(directory: directory, slug: "bambi", version: ""))
        XCTAssertNil(NotificationParity.cacheFile(directory: directory, slug: "../bambi"))
        XCTAssertNil(NotificationParity.cacheFile(directory: directory, slug: ""))
        XCTAssertNil(NotificationParity.cacheDirectory(cachesRoot: root, originHash: "../../etc"))
        XCTAssertNil(NotificationParity.cacheDirectory(cachesRoot: root, originHash: "ABCDEF0123456789"))
        let other = try XCTUnwrap(NotificationParity.originHash(for: remote))
        XCTAssertNotEqual(NotificationParity.cacheDirectory(cachesRoot: root, originHash: other), directory)
    }

    func testObsoleteCacheFilesPruneOnlySameSlugRegularFiles() throws {
        let dir = URL(fileURLWithPath: "/tmp/caches/ThreebotMac/NotificationAvatars/0123456789abcdef", isDirectory: true)
        let unversioned = try XCTUnwrap(NotificationParity.cacheFile(directory: dir, slug: "bambi"))
        let oldVer = try XCTUnwrap(NotificationParity.cacheFile(directory: dir, slug: "bambi", version: "Ab"))
        let newVer = try XCTUnwrap(NotificationParity.cacheFile(directory: dir, slug: "bambi", version: "ab"))
        let otherBot = try XCTUnwrap(NotificationParity.cacheFile(directory: dir, slug: "bambi-2", version: "Ab"))
        let symlink = dir.appendingPathComponent("bambi.deadbeef.png")
        let stray = dir.appendingPathComponent("bambi.nothex.png")
        let entries: [(url: URL, isRegularFile: Bool, isSymbolicLink: Bool)] = [
            (unversioned, true, false),
            (oldVer, true, false),
            (newVer, true, false),
            (otherBot, true, false),
            (symlink, true, true),
            (stray, true, false),
        ]
        XCTAssertEqual(NotificationParity.obsoleteCacheFiles(entries, slug: "bambi", keeping: newVer), [unversioned, oldVer])
        XCTAssertEqual(NotificationParity.obsoleteCacheFiles(entries, slug: "bambi", keeping: nil), [unversioned, oldVer, newVer])
        XCTAssertEqual(NotificationParity.obsoleteCacheFiles(entries, slug: "../bambi", keeping: nil), [])
    }

    func testCacheGenerationTrackerRejectsStaleCommitAfterFreshHit() {
        var tracker = NotificationParity.CacheGenerationTracker()
        let key = "0123456789abcdef/bambi"
        let olderFetch = tracker.advance(for: key)
        XCTAssertTrue(tracker.isCurrent(olderFetch, for: key))
        // A newer request hits a fresh cached version and advances the generation.
        let newerHit = tracker.advance(for: key)
        XCTAssertTrue(tracker.isCurrent(newerHit, for: key))
        // When the older in-flight fetch later finishes, it must not overwrite or prune the newer cache.
        XCTAssertFalse(tracker.isCurrent(olderFetch, for: key))
        // Other Bots remain independent.
        let other = tracker.advance(for: "0123456789abcdef/career")
        XCTAssertTrue(tracker.isCurrent(other, for: "0123456789abcdef/career"))
        XCTAssertTrue(tracker.isCurrent(newerHit, for: key))
    }

    func testNotificationClickRequiresMatchingGateway() throws {
        let localHash = try XCTUnwrap(NotificationParity.originHash(for: local))
        let remoteHash = try XCTUnwrap(NotificationParity.originHash(for: remote))
        XCTAssertTrue(NotificationParity.canOpenNotification(noticeOriginHash: localHash, currentGateway: local, startGateway: local))
        XCTAssertFalse(NotificationParity.canOpenNotification(noticeOriginHash: localHash, currentGateway: remote, startGateway: remote))
        XCTAssertFalse(NotificationParity.canOpenNotification(noticeOriginHash: localHash, currentGateway: remote, startGateway: local))
        XCTAssertFalse(NotificationParity.canOpenNotification(noticeOriginHash: remoteHash, currentGateway: local, startGateway: local))
        XCTAssertFalse(NotificationParity.canOpenNotification(noticeOriginHash: "not-a-hash", currentGateway: local, startGateway: local))
        XCTAssertTrue(NotificationParity.canOpenNotification(noticeOriginHash: nil, currentGateway: local, startGateway: local))
        XCTAssertFalse(NotificationParity.canOpenNotification(noticeOriginHash: nil, currentGateway: remote, startGateway: local))
    }

    func testRefreshAge() {
        let now = Date(timeIntervalSince1970: 10_000)
        XCTAssertTrue(NotificationParity.needsRefresh(cachedAt: nil, now: now, maxAge: 3600))
        XCTAssertFalse(NotificationParity.needsRefresh(cachedAt: now.addingTimeInterval(-60), now: now, maxAge: 3600))
        XCTAssertTrue(NotificationParity.needsRefresh(cachedAt: now.addingTimeInterval(-3600), now: now, maxAge: 3600))
        // A clock that went backwards refreshes rather than trusting a future date.
        XCTAssertTrue(NotificationParity.needsRefresh(cachedAt: now.addingTimeInterval(60), now: now, maxAge: 3600))
    }

    func testStaleAttachmentCopies() {
        let now = Date(timeIntervalSince1970: 10_000)
        let old = URL(fileURLWithPath: "/tmp/a/old.png"), fresh = URL(fileURLWithPath: "/tmp/a/fresh.png"), future = URL(fileURLWithPath: "/tmp/a/future.png")
        let stale = NotificationParity.staleFiles([
            (old, now.addingTimeInterval(-601)),
            (fresh, now.addingTimeInterval(-30)),
            (future, now.addingTimeInterval(120)),
        ], now: now, maxAge: 600)
        XCTAssertEqual(stale, [old])
    }

    func testOnlyOwnedAttachmentNamesAreSwept() {
        let uuid = UUID().uuidString
        XCTAssertTrue(NotificationParity.isOwnedAttachmentName("\(uuid).png"))
        XCTAssertTrue(NotificationParity.isOwnedAttachmentName("\(uuid.lowercased()).png"))
        for name in ["avatar.png", "\(uuid).PNG", "\(uuid).png.png", "x\(uuid).png", uuid, "\(uuid).jpg", ".png", "../\(uuid).png"] {
            XCTAssertFalse(NotificationParity.isOwnedAttachmentName(name), name)
        }
    }

    // MARK: Avatar bytes

    private func bigEndian(_ value: UInt32) -> [UInt8] {
        [UInt8(value >> 24), UInt8((value >> 16) & 0xFF), UInt8((value >> 8) & 0xFF), UInt8(value & 0xFF)]
    }

    /// Only a PNG's signature and IHDR, with no image data.
    private func pngHeader(width: UInt32, height: UInt32, padding: Int = 0) -> Data {
        var data = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13])
        data.append(contentsOf: Array("IHDR".utf8))
        for value in [width, height] { data.append(contentsOf: bigEndian(value)) }
        data.append(contentsOf: [8, 6, 0, 0, 0, 0, 0, 0, 0])
        data.append(Data(count: padding))
        return data
    }

    /// An image as ImageIO writes it, optionally Adam7 interlaced.
    private func encodedImage(width: Int, height: Int, type: String = "public.png", interlaced: Bool = false, alpha: Bool = true) throws -> Data {
        let space = CGColorSpaceCreateDeviceRGB()
        let info = alpha ? CGImageAlphaInfo.premultipliedLast.rawValue : CGImageAlphaInfo.noneSkipLast.rawValue
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: space, bitmapInfo: info))
        context.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.9, alpha: alpha ? 0.6 : 1))
        context.fillEllipse(in: CGRect(x: 0, y: 0, width: width, height: height))
        let image = try XCTUnwrap(context.makeImage())
        let output = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(output, type as CFString, 1, nil))
        let properties = [kCGImagePropertyPNGDictionary: [kCGImagePropertyPNGInterlaceType: interlaced ? 1 : 0]] as CFDictionary
        CGImageDestinationAddImage(destination, image, properties)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return output as Data
    }

    func testReadsPNGDimensions() throws {
        let size = try XCTUnwrap(NotificationParity.pngDimensions(pngHeader(width: 192, height: 96)))
        XCTAssertEqual(size.width, 192)
        XCTAssertEqual(size.height, 96)
        XCTAssertNil(NotificationParity.pngDimensions(Data(pngHeader(width: 10, height: 10).prefix(20))))
    }

    func testAcceptsBoundedPNGs() throws {
        for (width, height) in [(192, 192), (37, 5), (1, 1), (512, 3)] {
            for interlaced in [false, true] {
                for alpha in [false, true] {
                    let data = try encodedImage(width: width, height: height, interlaced: interlaced, alpha: alpha)
                    XCTAssertTrue(NotificationParity.isValidAvatarPNG(data), "\(width)x\(height) interlaced \(interlaced) alpha \(alpha)")
                }
            }
        }
    }

    func testRejectsOversizedOrNonPNGData() throws {
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(Data()))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(try encodedImage(width: 513, height: 4)))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(try encodedImage(width: 4, height: 513)))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(pngHeader(width: 192, height: 0)))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(pngHeader(width: 192, height: 192, padding: NotificationParity.maxAvatarBytes)))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(Data("<html>signed out</html>".utf8)))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(try encodedImage(width: 16, height: 16, type: "public.jpeg", alpha: false)))
        var wrongChunk = try encodedImage(width: 10, height: 10)
        wrongChunk.replaceSubrange(12..<16, with: Array("tEXt".utf8))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(wrongChunk))
    }

    func testRejectsTruncatedOrCorruptPNG() throws {
        let whole = try encodedImage(width: 64, height: 64)
        XCTAssertTrue(NotificationParity.isValidAvatarPNG(whole))
        // A header alone has no image to show.
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(pngHeader(width: 64, height: 64)))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(whole.prefix(whole.count / 2)))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(whole.prefix(whole.count - 20)))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(whole.prefix(40)))
        // The header claims a size the image data does not have.
        var resized = whole
        resized.replaceSubrange(16..<20, with: bigEndian(32))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(resized))

        // Single-frame PNG built via CGImageDestination passes, while a 2-frame APNG is rejected.
        let space = CGColorSpaceCreateDeviceRGB()
        let ctx = try XCTUnwrap(CGContext(data: nil, width: 16, height: 16, bitsPerComponent: 8, bytesPerRow: 0,
                                          space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let frame = try XCTUnwrap(ctx.makeImage())
        let singleData = NSMutableData()
        let singleDest = try XCTUnwrap(CGImageDestinationCreateWithData(singleData, "public.png" as CFString, 1, nil))
        CGImageDestinationAddImage(singleDest, frame, nil)
        XCTAssertTrue(CGImageDestinationFinalize(singleDest))
        XCTAssertTrue(NotificationParity.isValidAvatarPNG(singleData as Data))
        let apngData = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(apngData, "public.png" as CFString, 2, nil))
        CGImageDestinationAddImage(dest, frame, nil)
        CGImageDestinationAddImage(dest, frame, nil)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        XCTAssertFalse(NotificationParity.isValidAvatarPNG(apngData as Data))
    }

    // MARK: Deadline

    func testDeadlineReturnsTheResultInTime() async {
        let value = await NotificationParity.withDeadline(1) { 42 }
        XCTAssertEqual(value, 42)
    }

    func testDeadlineGivesUpOnWorkThatIgnoresCancellation() async {
        let started = Date()
        // Slow and deaf to cancellation, like WebKit's cookie lookup at worst.
        let value: Int? = await NotificationParity.withDeadline(0.05) {
            await withCheckedContinuation { continuation in
                DispatchQueue.global().asyncAfter(deadline: .now() + 1) { continuation.resume(returning: 1) }
            }
        }
        XCTAssertNil(value)
        XCTAssertLessThan(Date().timeIntervalSince(started), 0.8)
    }

    func testDeadlineEndsWhenTheCallerIsCancelled() async {
        let task = Task { await NotificationParity.withDeadline(30) { () async -> Int? in
            try? await Task.sleep(nanoseconds: 30_000_000_000)
            return 1
        } }
        task.cancel()
        let started = Date()
        let value = await task.value
        XCTAssertNil(value)
        XCTAssertLessThan(Date().timeIntervalSince(started), 1)
    }

    func testLateCookieResultDoesNotInvokeFetchAfterDeadline() async {
        final class Counter: @unchecked Sendable {
            private let lock = NSLock()
            private var value = 0
            func increment() { lock.lock(); value += 1; lock.unlock() }
            func read() -> Int { lock.lock(); defer { lock.unlock() }; return value }
        }
        let counter = Counter()
        let cookieFinished = expectation(description: "late cookie finished")
        let value: Int? = await NotificationParity.loadAfterCookie(
            0.03,
            cookieHeader: {
                await withCheckedContinuation { continuation in
                    DispatchQueue.global().asyncAfter(deadline: .now() + 0.12) {
                        continuation.resume(returning: "session=1")
                        cookieFinished.fulfill()
                    }
                }
            },
            fetch: { _ in
                counter.increment()
                return 42
            }
        )
        XCTAssertNil(value)
        await fulfillment(of: [cookieFinished], timeout: 1)
        try? await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertEqual(counter.read(), 0)
    }

    // MARK: Tag replacement

    private let tag = "threebot-tag-waiting:bambi:t1"

    func testEarlierNoticeStaysCloseableWhileItsReplacementLoads() {
        var tracker = NotificationTracker()
        let first = tracker.show(id: "p-1", identifier: tag)
        XCTAssertEqual(tracker.beginAdd(first.ticket), NotificationTracker.BeginAdd(replacedOwner: nil))
        XCTAssertEqual(tracker.finishAdd(first.ticket, identifier: tag, succeeded: true), nil)
        let second = tracker.show(id: "p-2", identifier: tag)
        XCTAssertEqual(second.cancelled, [])
        // While p-2's avatar loads, macOS still shows p-1, and the page can still close it.
        XCTAssertEqual(tracker.owner(of: tag), "p-1")
        XCTAssertEqual(tracker.pending(of: tag), "p-2")
        XCTAssertEqual(tracker.close(id: "p-1"), NotificationTracker.Closed(cancelled: nil, remove: tag, dropped: []))
        XCTAssertEqual(tracker.pending(of: tag), "p-2")
        XCTAssertEqual(tracker.beginAdd(second.ticket), NotificationTracker.BeginAdd(replacedOwner: nil))
        XCTAssertEqual(tracker.owner(of: tag), "p-2")
    }

    func testReplacementTakesOverWhenHandedToMacOS() {
        var tracker = NotificationTracker()
        let first = tracker.show(id: "p-1", identifier: tag)
        XCTAssertEqual(tracker.beginAdd(first.ticket), NotificationTracker.BeginAdd(replacedOwner: nil))
        let second = tracker.show(id: "p-2", identifier: tag)
        XCTAssertEqual(tracker.beginAdd(second.ticket), NotificationTracker.BeginAdd(replacedOwner: "p-1"))
        XCTAssertFalse(tracker.tracks(id: "p-1"))
        // p-1's notice was replaced by macOS; closing it now must not remove p-2's.
        XCTAssertEqual(tracker.close(id: "p-1"), .none)
        XCTAssertEqual(tracker.finishAdd(first.ticket, identifier: tag, succeeded: true), nil)
        XCTAssertEqual(tracker.owner(of: tag), "p-2")
    }

    func testReplacementClosedWhileLoadingTakesTheEarlierNoticeToo() {
        var tracker = NotificationTracker()
        let first = tracker.show(id: "p-1", identifier: tag)
        XCTAssertNotNil(tracker.beginAdd(first.ticket))
        let second = tracker.show(id: "p-2", identifier: tag)
        XCTAssertEqual(tracker.close(id: "p-2"), NotificationTracker.Closed(cancelled: "p-2", remove: tag, dropped: ["p-1"]))
        XCTAssertNil(tracker.beginAdd(second.ticket))
        XCTAssertFalse(tracker.tracks(id: "p-1"))
        XCTAssertNil(tracker.owner(of: tag))
        XCTAssertNil(tracker.pending(of: tag))
    }

    func testReplacementThenCloseAfterItShows() {
        var tracker = NotificationTracker()
        let first = tracker.show(id: "p-1", identifier: tag)
        XCTAssertNotNil(tracker.beginAdd(first.ticket))
        let second = tracker.show(id: "p-2", identifier: tag)
        XCTAssertEqual(tracker.beginAdd(second.ticket), NotificationTracker.BeginAdd(replacedOwner: "p-1"))
        XCTAssertNil(tracker.finishAdd(second.ticket, identifier: tag, succeeded: true))
        XCTAssertEqual(tracker.close(id: "p-2"), NotificationTracker.Closed(cancelled: nil, remove: tag, dropped: []))
        XCTAssertNil(tracker.owner(of: tag))
        XCTAssertEqual(tracker.close(id: "p-2"), .none)
    }

    func testSupersededPendingNoticeIsCancelledAndNeverShown() {
        var tracker = NotificationTracker()
        let first = tracker.show(id: "p-1", identifier: tag)
        let second = tracker.show(id: "p-2", identifier: tag)
        XCTAssertEqual(second.cancelled, ["p-1"])
        XCTAssertNil(tracker.beginAdd(first.ticket))
        XCTAssertEqual(tracker.close(id: "p-1"), .none)
        XCTAssertNotNil(tracker.beginAdd(second.ticket))
        XCTAssertEqual(tracker.owner(of: tag), "p-2")
    }

    func testFailedSchedulingRemovesTheNoticeItReplaced() {
        var tracker = NotificationTracker()
        let first = tracker.show(id: "p-1", identifier: tag)
        XCTAssertNotNil(tracker.beginAdd(first.ticket))
        let second = tracker.show(id: "p-2", identifier: tag)
        XCTAssertEqual(tracker.beginAdd(second.ticket), NotificationTracker.BeginAdd(replacedOwner: "p-1"))
        // Retried without the avatar while still the owner, then refused again.
        XCTAssertTrue(tracker.isOwner(second.ticket))
        XCTAssertEqual(tracker.finishAdd(second.ticket, identifier: tag, succeeded: false), tag)
        XCTAssertNil(tracker.owner(of: tag))
        XCTAssertFalse(tracker.tracks(id: "p-2"))
        XCTAssertFalse(tracker.isOwner(second.ticket))
    }

    func testFailedSchedulingAfterACloseRemovesNothing() {
        var tracker = NotificationTracker()
        let first = tracker.show(id: "p-1", identifier: tag)
        XCTAssertNotNil(tracker.beginAdd(first.ticket))
        XCTAssertEqual(tracker.close(id: "p-1").remove, tag)
        // No retry for a closed notice.
        XCTAssertFalse(tracker.isOwner(first.ticket))
        XCTAssertNil(tracker.finishAdd(first.ticket, identifier: tag, succeeded: false))
    }

    func testNoticeAddedAfterItsCloseIsRemovedAgain() {
        var tracker = NotificationTracker()
        let first = tracker.show(id: "p-1", identifier: tag)
        XCTAssertNotNil(tracker.beginAdd(first.ticket))
        XCTAssertEqual(tracker.close(id: "p-1").remove, tag)
        XCTAssertEqual(tracker.finishAdd(first.ticket, identifier: tag, succeeded: true), tag)
        // Unless a newer notice already owns the identifier.
        let second = tracker.show(id: "p-2", identifier: tag)
        XCTAssertNotNil(tracker.beginAdd(second.ticket))
        let third = tracker.show(id: "p-3", identifier: tag)
        XCTAssertEqual(tracker.beginAdd(third.ticket), NotificationTracker.BeginAdd(replacedOwner: "p-2"))
        XCTAssertNil(tracker.finishAdd(second.ticket, identifier: tag, succeeded: true))
        XCTAssertNil(tracker.finishAdd(second.ticket, identifier: tag, succeeded: false))
    }

    func testUntaggedNoticesAreIndependent() {
        var tracker = NotificationTracker()
        let one = tracker.show(id: "p-1", identifier: "threebot-p-1")
        let two = tracker.show(id: "p-2", identifier: "threebot-p-2")
        XCTAssertEqual(two.cancelled, [])
        XCTAssertNotNil(tracker.beginAdd(one.ticket))
        XCTAssertNotNil(tracker.beginAdd(two.ticket))
        XCTAssertEqual(tracker.close(id: "p-1").remove, "threebot-p-1")
        XCTAssertEqual(tracker.owner(of: "threebot-p-2"), "p-2")
    }

    func testClickedNoticeCancelsPendingReplacementBeforeJSReplies() {
        var tracker = NotificationTracker()
        let first = tracker.show(id: "a-1", identifier: tag)
        XCTAssertNotNil(tracker.beginAdd(first.ticket))
        XCTAssertNil(tracker.finishAdd(first.ticket, identifier: tag, succeeded: true))
        let second = tracker.show(id: "a-2", identifier: tag)
        // Clicking a-1 cancels its pending replacement synchronously before JS runs.
        XCTAssertEqual(tracker.clicked(id: "a-1"), ["a-2"])
        // Even if a-2's avatar finishes before JS returns false, it cannot promote to owner.
        XCTAssertNil(tracker.beginAdd(second.ticket))
        XCTAssertFalse(tracker.tracks(id: "a-2"))
        XCTAssertNil(tracker.owner(of: tag))
        XCTAssertNil(tracker.pending(of: tag))
        // The new page's notice with the same tag shows normally.
        let next = tracker.show(id: "b-1", identifier: tag)
        XCTAssertEqual(next.cancelled, [])
        XCTAssertNotNil(tracker.beginAdd(next.ticket))
        XCTAssertEqual(tracker.owner(of: tag), "b-1")
    }

    func testStaleCacheFallbackRespectsMaxAgeAndAuthErrors() {
        let now = Date(timeIntervalSince1970: 100_000)
        let maxStale: TimeInterval = 24 * 60 * 60
        XCTAssertTrue(NotificationParity.canUseStaleCache(cachedAt: now.addingTimeInterval(-3600), now: now, maxStaleAge: maxStale, failure: .transient))
        XCTAssertFalse(NotificationParity.canUseStaleCache(cachedAt: now.addingTimeInterval(-maxStale - 1), now: now, maxStaleAge: maxStale, failure: .transient))
        XCTAssertFalse(NotificationParity.canUseStaleCache(cachedAt: now.addingTimeInterval(10), now: now, maxStaleAge: maxStale, failure: .transient))
        XCTAssertFalse(NotificationParity.canUseStaleCache(cachedAt: now.addingTimeInterval(-60), now: now, maxStaleAge: maxStale, failure: .unauthorized))
        XCTAssertFalse(NotificationParity.canUseStaleCache(cachedAt: now.addingTimeInterval(-60), now: now, maxStaleAge: maxStale, failure: .notFound))
    }

    func testClickedNoticePreservesUnrelatedPendingBotAlert() {
        var tracker = NotificationTracker()
        let school = tracker.show(id: "s-1", identifier: tag)
        XCTAssertNotNil(tracker.beginAdd(school.ticket))
        let schoolReplacement = tracker.show(id: "s-2", identifier: tag)
        let bench = tracker.show(id: "b-1", identifier: "threebot-tag-waiting:x500-bench:t2")
        // Clicking School cancels School's pending replacement, but never drops Bench's alert.
        XCTAssertEqual(tracker.clicked(id: "s-1"), ["s-2"])
        XCTAssertNil(tracker.beginAdd(schoolReplacement.ticket))
        XCTAssertEqual(tracker.pending(of: "threebot-tag-waiting:x500-bench:t2"), "b-1")
        XCTAssertNotNil(tracker.beginAdd(bench.ticket))
        XCTAssertEqual(tracker.owner(of: "threebot-tag-waiting:x500-bench:t2"), "b-1")
    }

    func testServerSwitchDropsEverythingAndOldTicketsStayDead() {
        var tracker = NotificationTracker()
        let owned = tracker.show(id: "p-1", identifier: tag)
        XCTAssertNotNil(tracker.beginAdd(owned.ticket))
        let loading = tracker.show(id: "p-2", identifier: "threebot-tag-other")
        XCTAssertEqual(tracker.removeAll(), ["p-2"])
        XCTAssertNil(tracker.beginAdd(loading.ticket))
        XCTAssertFalse(tracker.isOwner(owned.ticket))
        // The same page id on the new server gets a newer generation, so the old load can't claim it.
        let again = tracker.show(id: "p-2", identifier: "threebot-tag-other")
        XCTAssertGreaterThan(again.ticket.generation, loading.ticket.generation)
        XCTAssertNil(tracker.beginAdd(loading.ticket))
        XCTAssertNotNil(tracker.beginAdd(again.ticket))
    }
}
