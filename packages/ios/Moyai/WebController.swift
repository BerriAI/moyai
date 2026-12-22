import SwiftUI
import WebKit

/// Owns the web view that shows the Moyai UI and applies the desktop app's navigation rules to it:
/// the server's pages load in the app, sign-in and connect flows that leave it open in a sheet, and the rest go to the browser.
@MainActor
final class WebController: NSObject {
  let webView: WKWebView
  private(set) var commandsReady = false
  weak var model: AppModel?
  private var themeObservation: NSKeyValueObservation?

  override init() {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .default()
    configuration.allowsInlineMediaPlayback = true
    configuration.userContentController.addUserScript(Bridge.script)
    configuration.userContentController.addUserScript(Bridge.viewport)
    webView = WKWebView(frame: .zero, configuration: configuration)
    super.init()
    configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: Bridge.handlerName)
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.allowsBackForwardNavigationGestures = true
    webView.allowsLinkPreview = false
    webView.isOpaque = false
    webView.backgroundColor = .clear
    webView.scrollView.bounces = false
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    webView.accessibilityIdentifier = "moyai-web"
    #if DEBUG
    webView.isInspectable = true
    #endif
    themeObservation = webView.observe(\.themeColor, options: [.new]) { [weak self] webView, _ in
      MainActor.assumeIsolated {
        guard let self, let color = webView.themeColor, ServerURL.hasOrigin(webView.url, self.model?.origin) else { return }
        self.model?.themeChanged(color)
      }
    }
  }

  func load(_ url: URL) {
    commandsReady = false
    webView.load(URLRequest(url: url))
  }

  func send(_ command: AppCommand) {
    webView.callAsyncJavaScript(
      "window.\(Bridge.commandFunction)?.(command)", arguments: ["command": command.json], in: nil, in: .page, completionHandler: nil)
  }

  func goBack() { webView.goBack() }
  func goForward() { webView.goForward() }

  /// Only the main frame of a page on the current server may talk to the app.
  private func isTrusted(_ frame: WKFrameInfo) -> Bool {
    guard frame.isMainFrame, let origin = model?.origin else { return false }
    let source = frame.securityOrigin
    let port = source.port == 0 || source.port == (source.protocol == "https" ? 443 : 80) ? "" : ":\(source.port)"
    return "\(source.protocol)://\(source.host)\(port)" == origin
  }
}

extension WebController: WKScriptMessageHandlerWithReply {
  func userContentController(
    _ controller: WKUserContentController, didReceive message: WKScriptMessage
  ) async -> (Any?, String?) {
    guard isTrusted(message.frameInfo), let model, let parsed = BridgeMessage(message.body) else { return (nil, nil) }
    switch parsed {
    // Like the desktop app, resolve once the browser opens. The app reloads itself when sign-in completes.
    case .signIn: Task { await model.signIn() }
    case .commandsReady(let ready):
      commandsReady = ready
      if ready { model.webAppReady() }
    case .badge(let count): Notifier.shared.setBadge(count)
    case .notify(let title, let body, let path):
      if let path = ServerURL.appPath(path, origin: model.origin ?? "") { Notifier.shared.notify(title: title, body: body, path: path) }
    }
    return (nil, nil)
  }
}

extension WebController: WKNavigationDelegate {
  func webView(
    _ webView: WKWebView, decidePolicyFor action: WKNavigationAction, preferences: WKWebpagePreferences
  ) async -> (WKNavigationActionPolicy, WKWebpagePreferences) {
    // Subframes load as the page asks. New windows go through `createWebViewWith` below.
    guard let model, let url = action.request.url, action.targetFrame?.isMainFrame == true else { return (.allow, preferences) }
    if ServerURL.hasOrigin(url, model.origin) || url.scheme == "about" { return (.allow, preferences) }
    model.leaveApp(to: url)
    return (.cancel, preferences)
  }

  func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
    if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 500,
       ServerURL.hasOrigin(http.url, model?.origin) {
      model?.showOffline()
      return .cancel
    }
    return .allow
  }

  /// Not called for in-page navigation. The page that registered for commands is going away.
  func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) { commandsReady = false }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    Notifier.shared.setBadge(0)
    model?.remember(webView.url)
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { model?.remember(webView.url) }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    failed(error)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { model?.load() }

  private func failed(_ error: Error) {
    let error = error as NSError
    // A navigation we or the page cancelled, or one handed to the app by the policy above.
    if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
    if error.domain == "WebKitErrorDomain" && error.code == 102 { return }
    model?.showOffline()
  }
}

extension WebController: WKUIDelegate {
  /// Links that open a new tab: our own pages get a sheet, the rest go to the browser.
  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    guard let model, let url = action.request.url else { return nil }
    if ServerURL.hasOrigin(url, model.origin) { model.popup = Popup(url: url, returnsToApp: false) }
    else if ServerURL.opensInBrowser(url) { UIApplication.shared.open(url) }
    return nil
  }
}
