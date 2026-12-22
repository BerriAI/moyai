import Foundation
import WebKit

/// The commands the app sends to the web UI. Matches `DesktopCommand` in packages/shared/src/desktop.ts.
enum AppCommand: Equatable {
  case newSession
  case search
  case session(index: Int)
  case open(path: String)

  var json: [String: Any] {
    switch self {
    case .newSession: ["type": "new-session"]
    case .search: ["type": "search"]
    case .session(let index): ["type": "session", "index": index]
    case .open(let path): ["type": "open", "path": path]
    }
  }
}

/// What the web UI asked the app to do, already validated.
enum BridgeMessage: Equatable {
  case signIn
  case commandsReady(Bool)
  case badge(Int)
  case notify(title: String, body: String, path: String)

  init?(_ body: Any) {
    guard let body = body as? [String: Any], let type = body["type"] as? String else { return nil }
    switch type {
    case "sign-in": self = .signIn
    case "commands-ready": self = .commandsReady(body["ready"] as? Bool == true)
    case "badge":
      guard let count = body["count"] as? Int else { return nil }
      self = .badge(max(0, count))
    case "notify":
      guard let title = body["title"] as? String, let text = body["body"] as? String, let path = body["path"] as? String else { return nil }
      self = .notify(title: String(title.prefix(200)), body: String(text.prefix(500)), path: path)
    default: return nil
    }
  }
}

/// Exposes `window.moyaiDesktop` (the `DesktopBridge` in packages/shared/src/desktop.ts) with platform "ios",
/// so the web UI's desktop features work unchanged. The app checks the sender of every message again.
@MainActor
enum Bridge {
  static let handlerName = "moyai"
  static let commandFunction = "__moyaiCommand"

  static let script = WKUserScript(source: """
    (() => {
      if (window.moyaiDesktop) return
      const post = message => window.webkit.messageHandlers.\(handlerName).postMessage(message)
      let listener = null
      Object.defineProperty(window, "\(commandFunction)", { value: command => listener?.(command) })
      window.moyaiDesktop = Object.freeze({
        platform: "ios",
        signIn: () => post({ type: "sign-in" }).then(() => {}),
        notify: ({ title, body, path }) => void post({ type: "notify", title, body, path }),
        setBadge: count => void post({ type: "badge", count }),
        onCommand: next => {
          listener = next
          void post({ type: "commands-ready", ready: true })
          return () => {
            if (listener !== next) return
            listener = null
            void post({ type: "commands-ready", ready: false })
          }
        },
      })
    })()
    """, injectionTime: .atDocumentStart, forMainFrameOnly: true)

  /// iOS zooms into inputs with small text. An app should keep its layout, so stop that; pinch zoom still works.
  static let viewport = WKUserScript(source: """
    document.querySelector('meta[name="viewport"]')?.setAttribute("content", "width=device-width, initial-scale=1, maximum-scale=1")
    """, injectionTime: .atDocumentEnd, forMainFrameOnly: true)
}
