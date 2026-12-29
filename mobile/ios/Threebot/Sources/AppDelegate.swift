import ThreebotCore
import UIKit
import UserNotifications

/// The UIKit callbacks SwiftUI doesn't offer: the APNs device token, background pushes, and the
/// notification center's foreground and tap events. Each one is handed to `PushController`. A
/// notification's `userInfo` (`[AnyHashable: Any]`, not Sendable) is read into a `PushNotice` where
/// it arrives, and only that crosses to the main actor.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        // Set before launch ends, so a tap that launched the app still reaches didReceive.
        UNUserNotificationCenter.current().delegate = self
        PushController.shared.launch()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        PushController.shared.deviceTokenArrived(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        PushController.shared.registrationFailed(error)
    }

    /// A background push (`content-available`): the gateway says a waiting request was answered.
    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any]) async -> UIBackgroundFetchResult {
        let notice = PushNotice(userInfo: userInfo)
        return await PushController.shared.resolve(notice) ? .newData : .noData
    }

    // MARK: UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let notice = PushNotice(userInfo: notification.request.content.userInfo)
        return await MainActor.run { PushController.shared.presentation(for: notice) }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
        let notice = PushNotice(userInfo: response.notification.request.content.userInfo)
        await MainActor.run { PushController.shared.open(notice) }
    }
}
