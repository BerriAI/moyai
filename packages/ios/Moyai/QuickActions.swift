import UIKit

/// Home Screen quick actions (Info.plist `UIApplicationShortcutItems`). They arrive through the scene delegate.
@MainActor
enum QuickActions {
  enum Action: String {
    case newSession = "ai.litellm.moyai.new-session"
    case search = "ai.litellm.moyai.search"
    case changeServer = "ai.litellm.moyai.change-server"
  }

  /// Set once the UI is up. Actions that arrive first wait for it.
  static var handler: ((Action) -> Void)? {
    didSet { if let handler, let pending { self.pending = nil; handler(pending) } }
  }
  private static var pending: Action?

  static func perform(_ item: UIApplicationShortcutItem) {
    guard let action = Action(rawValue: item.type) else { return }
    if let handler { handler(action) } else { pending = action }
  }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
  func application(
    _ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    if let item = options.shortcutItem { MainActor.assumeIsolated { QuickActions.perform(item) } }
    let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
    configuration.delegateClass = SceneDelegate.self
    return configuration
  }
}

final class SceneDelegate: NSObject, UIWindowSceneDelegate {
  func windowScene(_ scene: UIWindowScene, performActionFor item: UIApplicationShortcutItem) async -> Bool {
    await MainActor.run { QuickActions.perform(item) }
    return true
  }
}
