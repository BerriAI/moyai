import SwiftUI
import WebKit

@main
struct MoyaiApp: App {
  @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
  @State private var model = AppModel()

  var body: some Scene {
    WindowGroup {
      RootView()
        .environment(model)
        .onOpenURL { model.openDeepLink($0) }
        .onAppear {
          QuickActions.handler = { model.perform($0) }
          if model.screen == .starting { model.load() }
        }
    }
    .commands { AppCommands(model: model) }
  }
}

// TEMPORARY: CI runs variants side by side to find a crash. Removed before merge.
enum Variant { static let name = ProcessInfo.processInfo.environment["MOYAI_VARIANT"] ?? "" }

struct RootView: View {
  @Environment(AppModel.self) private var model

  var body: some View {
    if Variant.name == "minimal" && model.screen == .web {
      WebView(webView: model.web.webView).ignoresSafeArea()
    } else {
      full
    }
  }

  @ViewBuilder private var full: some View {
    @Bindable var model = model
    ZStack {
      model.background.ignoresSafeArea()
      WebView(webView: model.web.webView).ignoresSafeArea()
      if model.screen != .web && model.screen != .starting {
        ShellView().transition(.opacity)
      }
    }
    .animation(.easeOut(duration: 0.2), value: model.screen)
    .preferredColorScheme(model.screen == .web ? model.background.colorScheme : nil)
    .sheet(item: $model.popup) { popup in PopupView(popup: popup).environment(model) }
  }
}

/// Hardware keyboard shortcuts on iPad, the same as the desktop app's menu.
struct AppCommands: Commands {
  let model: AppModel

  var body: some Commands {
    CommandGroup(replacing: .newItem) {
      Button("New Session") { model.send(.newSession) }.keyboardShortcut("n")
      Button("Search Sessions") { model.send(.search) }.keyboardShortcut("k")
    }
    CommandMenu("Go") {
      Button("Back") { model.web.goBack() }.keyboardShortcut("[")
      Button("Forward") { model.web.goForward() }.keyboardShortcut("]")
      Button("Reload") { model.load() }.keyboardShortcut("r")
      Divider()
      ForEach(1..<10) { number in
        Button("Session \(number)") { model.send(.session(index: number - 1)) }
          .keyboardShortcut(KeyEquivalent(Character(String(number))))
      }
      Divider()
      Button("Change Server…") { Task { await model.changeServer() } }
    }
  }
}

/// Hosts the app's one web view. SwiftUI owns the container, so the web view keeps its state and its own gestures
/// when SwiftUI rebuilds the hierarchy. Handing the web view itself to SwiftUI crashed in UIKit's gesture graph on iOS 18.
struct WebView: UIViewControllerRepresentable {
  let webView: WKWebView

  func makeUIViewController(context: Context) -> UIViewController {
    let controller = UIViewController()
    controller.view.backgroundColor = .clear
    webView.removeFromSuperview()
    webView.translatesAutoresizingMaskIntoConstraints = false
    controller.view.addSubview(webView)
    NSLayoutConstraint.activate([
      webView.leadingAnchor.constraint(equalTo: controller.view.leadingAnchor),
      webView.trailingAnchor.constraint(equalTo: controller.view.trailingAnchor),
      webView.topAnchor.constraint(equalTo: controller.view.safeAreaLayoutGuide.topAnchor),
      webView.bottomAnchor.constraint(equalTo: controller.view.keyboardLayoutGuide.topAnchor),
    ])
    return controller
  }

  func updateUIViewController(_ controller: UIViewController, context: Context) {}
}

/// A server page over the app. Connect flows close it once they land back on the server.
struct PopupView: View {
  @Environment(AppModel.self) private var model
  @Environment(\.dismiss) private var dismiss
  let popup: Popup

  var body: some View {
    NavigationStack {
      PopupWebView(popup: popup) { model.popupReturned(to: $0) }
        .ignoresSafeArea(edges: .bottom)
        .navigationTitle(popup.url.host() ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
    }
  }
}

struct PopupWebView: UIViewRepresentable {
  let popup: Popup
  let onReturn: (URL) -> Void
  @Environment(AppModel.self) private var model

  func makeCoordinator() -> Coordinator { Coordinator(origin: model.origin, popup: popup, onReturn: onReturn) }

  func makeUIView(context: Context) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .default()
    let view = WKWebView(frame: .zero, configuration: configuration)
    view.navigationDelegate = context.coordinator
    view.uiDelegate = context.coordinator
    view.load(URLRequest(url: popup.url))
    return view
  }

  func updateUIView(_ view: WKWebView, context: Context) {}

  final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
    let origin: String?
    let popup: Popup
    let onReturn: (URL) -> Void
    init(origin: String?, popup: Popup, onReturn: @escaping (URL) -> Void) {
      self.origin = origin; self.popup = popup; self.onReturn = onReturn
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
      if popup.returnsToApp, let url = webView.url, ServerURL.hasOrigin(url, origin) { onReturn(url) }
    }

    func webView(
      _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
      windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
      if let url = action.request.url { webView.load(URLRequest(url: url)) }
      return nil
    }
  }
}

extension AppModel {
  func perform(_ action: QuickActions.Action) {
    switch action {
    case .newSession: send(.newSession)
    case .search: send(.search)
    case .changeServer: Task { await changeServer() }
    }
  }
}

extension Color {
  /// Which status bar text reads on this background.
  var colorScheme: ColorScheme {
    var (red, green, blue, alpha): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
    UIColor(self).getRed(&red, green: &green, blue: &blue, alpha: &alpha)
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue > 0.5 ? .light : .dark
  }
}
