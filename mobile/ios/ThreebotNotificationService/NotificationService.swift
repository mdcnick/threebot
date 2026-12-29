import Intents
import UIKit
import UserNotifications

/// Turns Threebot APNs alerts into iOS Communication Notifications so each Bot's own avatar
/// appears as the circular sender icon on the lock screen and notification banner.
final class NotificationService: UNNotificationServiceExtension {
    private static let maxCachedAvatarBytes = 512 * 1024
    private static let maxEmbeddedIconChars = 64 * 1024
    private static let maxAvatarDimension: CGFloat = 512

    private let lock = NSLock()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    /// What iOS delivers if time runs out: the notice as it arrived. It is immutable, so the expiry
    /// callback never reads content that `didReceive` is still changing on its own thread.
    private var fallbackContent: UNNotificationContent?

    override func didReceive(_ request: UNNotificationRequest,
                             withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        lock.lock()
        self.contentHandler = contentHandler
        self.fallbackContent = request.content
        lock.unlock()
        guard let bestAttempt = request.content.mutableCopy() as? UNMutableNotificationContent else {
            deliver(request.content)
            return
        }

        let userInfo = bestAttempt.userInfo
        let botSlug = Self.trimmed(userInfo["bot"])
        let roomId = Self.trimmed(userInfo["room"])
        let speakerSlug = Self.trimmed(userInfo["speaker"])
        let speakerName = Self.trimmed(userInfo["speakerName"])
        let rawTitle = bestAttempt.title.trimmingCharacters(in: .whitespacesAndNewlines)

        let avatarSlug = speakerSlug ?? botSlug
        // The App Group cache holds the avatars of the gateway the app last showed. Only a push that
        // names that gateway (originHash) reads it, so one gateway's notice, or one tied to none, can't
        // wear another's avatar; it uses the icon it carries, or shows as a plain notice.
        let pngData = loadCachedAvatarPNG(slug: avatarSlug, payloadOriginHash: userInfo["originHash"])
            ?? decodeEmbeddedIconData(userInfo["iconData"] as? String)

        guard let pngData, !pngData.isEmpty else {
            deliver(bestAttempt)
            return
        }

        let senderId: String
        let senderName: String
        let speakableGroupName: INSpeakableString?
        let recipients: [INPerson]?

        if let roomId {
            // Room pushes carry the speaking Bot separately so each speaker keeps its own identity.
            senderId = avatarSlug ?? "room:\(roomId)"
            senderName = speakerName ?? avatarSlug ?? (rawTitle.isEmpty ? "Threebot" : rawTitle)
            speakableGroupName = rawTitle.isEmpty ? nil : INSpeakableString(spokenPhrase: rawTitle)
            let me = INPerson(
                personHandle: INPersonHandle(value: "threebot-user", type: .unknown),
                nameComponents: nil,
                displayName: "You",
                image: nil,
                contactIdentifier: nil,
                customIdentifier: "threebot-user",
                isMe: true
            )
            recipients = [me]
        } else {
            senderId = avatarSlug ?? (rawTitle.isEmpty ? "threebot" : rawTitle.lowercased())
            speakableGroupName = nil
            recipients = nil
            // For routine notifications titled "Bambi · Print Watchdog", show "Bambi" as the sender name
            // and keep the routine name as the notification subtitle.
            if let sepRange = rawTitle.range(of: " · ") {
                senderName = String(rawTitle[..<sepRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                let routineSubtitle = String(rawTitle[sepRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if bestAttempt.subtitle.isEmpty && !routineSubtitle.isEmpty {
                    bestAttempt.subtitle = routineSubtitle
                }
            } else {
                senderName = rawTitle.isEmpty ? (avatarSlug ?? "Threebot") : rawTitle
            }
        }

        let avatar = INImage(imageData: pngData)
        let handle = INPersonHandle(value: senderId, type: .unknown)
        let sender = INPerson(
            personHandle: handle,
            nameComponents: nil,
            displayName: senderName,
            image: avatar,
            contactIdentifier: nil,
            customIdentifier: senderId
        )

        let conversationId = bestAttempt.threadIdentifier.isEmpty ? "bot:\(senderId)" : bestAttempt.threadIdentifier
        let intent = INSendMessageIntent(
            recipients: recipients,
            outgoingMessageType: .outgoingMessageText,
            content: bestAttempt.body,
            speakableGroupName: speakableGroupName,
            conversationIdentifier: conversationId,
            serviceName: "Threebot",
            sender: sender,
            attachments: nil
        )
        intent.setImage(avatar, forParameterNamed: \.sender)

        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .incoming
        interaction.donate(completion: nil)

        do {
            let updated = try bestAttempt.updating(from: intent)
            deliver(updated)
        } catch {
            deliver(bestAttempt)
        }
    }

    override func serviceExtensionTimeWillExpire() {
        lock.lock()
        let fallback = fallbackContent
        lock.unlock()
        if let fallback {
            deliver(fallback)
        }
    }

    private func deliver(_ content: UNNotificationContent) {
        lock.lock()
        let handler = contentHandler
        contentHandler = nil
        fallbackContent = nil
        lock.unlock()
        handler?(content)
    }

    /// The cached avatar for `slug`, only from the gateway named in `active-origin.txt`, and only
    /// when the push carries that same `originHash`. A push without one can't be tied to that
    /// gateway, so it never falls through to its cache.
    private func loadCachedAvatarPNG(slug: String?, payloadOriginHash: Any?) -> Data? {
        guard let slug, Self.isValidSlug(slug),
              let extensionBundleId = Bundle.main.bundleIdentifier else { return nil }
        let mainBundleId: String
        if extensionBundleId.hasSuffix(".NotificationService") {
            mainBundleId = String(extensionBundleId.dropLast(".NotificationService".count))
        } else {
            mainBundleId = extensionBundleId
        }
        guard let container = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: "group.\(mainBundleId)"
        ) else { return nil }

        let avatarsRoot = container.appendingPathComponent("avatars", isDirectory: true)
        let activeOriginFile = avatarsRoot.appendingPathComponent("active-origin.txt")
        guard let originKey = (try? String(contentsOf: activeOriginFile, encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              Self.isValidOriginKey(originKey) else { return nil }
        // Checked before any avatar file is opened.
        guard let pushOrigin = payloadOriginHash as? String, pushOrigin == originKey else { return nil }

        let file = avatarsRoot
            .appendingPathComponent(originKey, isDirectory: true)
            .appendingPathComponent("\(slug).png")
        guard let values = try? file.resourceValues(forKeys: [.fileSizeKey]),
              let size = values.fileSize,
              size > 0,
              size <= Self.maxCachedAvatarBytes,
              let data = try? Data(contentsOf: file),
              data.count <= Self.maxCachedAvatarBytes,
              let image = UIImage(data: data),
              Self.isBoundedImage(image) else { return nil }
        return data
    }

    private func decodeEmbeddedIconData(_ dataUrl: String?) -> Data? {
        guard let dataUrl, let comma = dataUrl.firstIndex(of: ",") else { return nil }
        let b64 = String(dataUrl[dataUrl.index(after: comma)...])
        guard !b64.isEmpty, b64.count <= Self.maxEmbeddedIconChars,
              let raw = Data(base64Encoded: b64, options: .ignoreUnknownCharacters),
              raw.count <= Self.maxCachedAvatarBytes,
              let image = UIImage(data: raw),
              Self.isBoundedImage(image) else { return nil }
        return image.pngData()
    }

    private static func trimmed(_ raw: Any?) -> String? {
        guard let text = (raw as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else {
            return nil
        }
        return text
    }

    private static func isValidSlug(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 64 else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9") || scalar == "-"
        }
    }

    private static func isValidOriginKey(_ value: String) -> Bool {
        guard value.count == 16 else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar >= "0" && scalar <= "9") || (scalar >= "a" && scalar <= "f")
        }
    }

    private static func isBoundedImage(_ image: UIImage) -> Bool {
        let pxWidth = image.size.width * image.scale
        let pxHeight = image.size.height * image.scale
        return pxWidth > 0 && pxHeight > 0 && pxWidth <= maxAvatarDimension && pxHeight <= maxAvatarDimension
    }
}
