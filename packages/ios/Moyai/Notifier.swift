import UserNotifications

/// Shows the web UI's session alerts (finished, failed, needs approval) as notifications, and keeps the icon badge.
/// They arrive while the app runs, as on the desktop. iOS suspends apps soon after they leave the screen.
@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
  static let shared = Notifier()
  private let center = UNUserNotificationCenter.current()
  private static let pathKey = "path"
  /// Opens a notification's session.
  var onOpen: ((String) -> Void)?

  func start() { center.delegate = self }

  /// Asked once the person has signed in, so the prompt comes with context.
  func requestPermission() {
    center.getNotificationSettings { settings in
      guard settings.authorizationStatus == .notDetermined else { return }
      UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { _, _ in }
    }
  }

  func notify(title: String, body: String, path: String) {
    let content = UNMutableNotificationContent()
    content.title = title
    content.body = body
    content.sound = .default
    content.userInfo = [Self.pathKey: path]
    content.threadIdentifier = path
    center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil), withCompletionHandler: nil)
  }

  func setBadge(_ count: Int) { center.setBadgeCount(count) { _ in } }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification
  ) async -> UNNotificationPresentationOptions {
    [.banner, .list, .sound]
  }

  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
    guard let path = response.notification.request.content.userInfo[Self.pathKey] as? String else { return }
    await MainActor.run { onOpen?(path) }
  }
}
