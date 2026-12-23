import SwiftUI
import WebKit

/// A server page shown over the app: a connect flow that leaves Moyai and comes back, or a page the UI opened in a new tab.
struct Popup: Identifiable {
  let id = UUID()
  let url: URL
  /// Close the sheet and continue in the app once it lands back on the server.
  let returnsToApp: Bool
}

/// The app's state, mirroring the desktop app's main process (packages/desktop/src/main.ts).
@MainActor
@Observable
final class AppModel {
  enum Screen: Equatable { case starting, connect, signIn, offline, web }

  private(set) var screen: Screen = .starting
  private(set) var origin: String?
  var popup: Popup?
  var connectError: String?
  private(set) var connecting = false
  /// The sign-in sheet opened. Shown under it so a dismissed sheet can be reopened.
  private(set) var waitingForSignIn = false
  private(set) var background: Color

  @ObservationIgnored let web = WebController()
  @ObservationIgnored private let settings: AppSettings
  @ObservationIgnored private let browserSignIn = BrowserSignIn()
  /// Where to go once the server is reachable and signed in.
  @ObservationIgnored private var resumePath = "/"
  @ObservationIgnored private var retryTask: Task<Void, Never>?
  @ObservationIgnored private var pendingCommand: AppCommand?
  @ObservationIgnored private var signInAttempt = 0
  @ObservationIgnored private var connectAttempt = 0
  private static let retrySeconds: UInt64 = 5

  var host: String { origin.flatMap { URL(string: $0)?.host(percentEncoded: false) } ?? "" }

  init(settings: AppSettings = AppSettings()) {
    self.settings = settings
    let environment = ProcessInfo.processInfo.environment["MOYAI_IOS_URL"] ?? ""
    origin = ServerURL.origin(environment.isEmpty ? settings.origin ?? "" : environment)
    background = settings.background.map(Color.init(uiColor:)) ?? Color(uiColor: .systemBackground)
    web.model = self
    Notifier.shared.onOpen = { [weak self] path in self?.open(path: path) }
  }

  // MARK: Navigation

  func load(_ path: String? = nil) {
    retryTask?.cancel()
    if let path { resumePath = path }
    guard let origin, let url = URL(string: origin + resumePath) else { return screen = .connect }
    screen = .web
    web.load(url)
  }

  func remember(_ url: URL?) {
    guard let url, let origin, let path = ServerURL.appPath(url, origin: origin) else { return }
    resumePath = path
  }

  func open(path: String) {
    guard let origin, let path = ServerURL.appPath(path, origin: origin) else { return }
    send(.open(path: path))
  }

  func openDeepLink(_ url: URL) {
    guard let path = ServerURL.deepLinkPath(url) else { return }
    if origin == nil { resumePath = path } else { open(path: path) }
  }

  func send(_ command: AppCommand) {
    if screen == .web && web.commandsReady { return web.send(command) }
    switch command {
    case .open(let path): load(path)
    case .newSession where ServerURL.hasOrigin(web.webView.url, origin): load("/")
    // A quick action can arrive before the UI has loaded. Run it once the UI is ready.
    default: pendingCommand = command
    }
  }

  /// A page navigated off the server. Connect flows (GitHub, Slack and similar) run in a sheet and come back.
  func leaveApp(to url: URL) {
    if ServerURL.isAccessLogin(url) { show(.signIn) }
    else if ["http", "https"].contains(url.scheme?.lowercased() ?? "") { popup = Popup(url: url, returnsToApp: true) }
    else if ServerURL.opensInBrowser(url) { UIApplication.shared.open(url) }
  }

  func popupReturned(to url: URL) {
    popup = nil
    if let origin, let path = ServerURL.appPath(url, origin: origin) { load(path) }
  }

  func webAppReady() {
    if let pendingCommand { web.send(pendingCommand) }
    pendingCommand = nil
    Notifier.shared.requestPermission()
  }

  func themeChanged(_ color: UIColor) {
    background = Color(uiColor: color)
    settings.background = color
  }

  // MARK: Shell screens

  func show(_ next: Screen) {
    retryTask?.cancel()
    screen = next
    if next == .offline { retryTask = Task { await retryUntilReachable() } }
  }

  func showOffline() { show(.offline) }

  private func retryUntilReachable() async {
    while !Task.isCancelled {
      try? await Task.sleep(nanoseconds: Self.retrySeconds * 1_000_000_000)
      guard !Task.isCancelled, let origin, let url = URL(string: "\(origin)/api/health") else { return }
      var request = URLRequest(url: url)
      request.timeoutInterval = Double(Self.retrySeconds) - 0.5
      if let reply = try? await URLSession.shared.data(for: request), let http = reply.1 as? HTTPURLResponse, http.statusCode < 500 {
        return load()
      }
    }
  }

  /// Checks the address is a Moyai server, then opens it. Returns nothing; failures set `connectError`.
  func connect(_ address: String) async {
    connectError = nil
    guard let next = ServerURL.origin(address) else {
      connectError = "Enter your Moyai address, for example moyai.example.com."
      return
    }
    connectAttempt += 1
    let attempt = connectAttempt
    connecting = true
    defer { if attempt == connectAttempt { connecting = false } }
    var reply: (Data, URLResponse)?
    if let configURL = URL(string: "\(next)/api/auth/config") { reply = await fetch(configURL) }
    // Change Server, or a newer connect, makes this reply stale.
    guard attempt == connectAttempt else { return }
    guard let reply else {
      connectError = "Couldn’t reach that address. Check it and your connection."
      return
    }
    let (data, response) = reply
    let isMoyai = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["mode"] is String
    // Off this address, only Moyai itself or an access proxy's sign-in page can have answered.
    if !isMoyai && ServerURL.hasOrigin(response.url, next) {
      connectError = "That address isn’t a Moyai server."
      return
    }
    // An address can redirect to the deployment's main one. Everything after this compares origins, so keep that one.
    // ServerURL.origin(_:) keeps the HTTPS rule, so a redirect can't downgrade to plain HTTP.
    origin = (isMoyai ? response.url.flatMap { ServerURL.origin($0.absoluteString) } : nil) ?? next
    settings.origin = origin
    load()
  }

  private func fetch(_ url: URL) async -> (Data, URLResponse)? {
    try? await URLSession.shared.data(from: url)
  }

  func changeServer() async {
    connectAttempt += 1
    connecting = false
    browserSignIn.cancel()
    waitingForSignIn = false
    if let origin { await SignInStore.clear(origin: origin) }
    origin = nil
    resumePath = "/"
    settings.origin = nil
    web.webView.stopLoading()
    show(.connect)
  }

  func signIn() async {
    guard let origin else { return }
    signInAttempt += 1
    let attempt = signInAttempt
    waitingForSignIn = true
    // A newer attempt cancels this one and keeps waiting.
    defer { if attempt == signInAttempt { waitingForSignIn = false } }
    do {
      guard let cookies = try await browserSignIn.run(origin: origin), origin == self.origin else { return }
      await SignInStore.save(cookies, origin: origin)
      load()
    } catch {
      print("Could not sign in:", error)
    }
  }
}

/// Saves the browser's sign-in where the web view reads cookies.
enum SignInStore {
  @MainActor
  static func save(_ cookies: [SignInCookie], origin: String) async {
    await clear(origin: origin)
    guard let url = URL(string: origin) else { return }
    let store = WKWebsiteDataStore.default().httpCookieStore
    for cookie in cookies {
      // originURL makes a host-only cookie with no Domain attribute, which `__Host-` cookies require.
      var properties: [HTTPCookiePropertyKey: Any] = [
        .originURL: url, .path: "/", .name: cookie.name, .value: cookie.value, .expires: cookie.expiry,
        .sameSitePolicy: HTTPCookieStringPolicy.sameSiteLax, HTTPCookiePropertyKey("HttpOnly"): "TRUE",
      ]
      if url.scheme == "https" { properties[.secure] = "TRUE" }
      if let cookie = HTTPCookie(properties: properties) { await store.setCookie(cookie) }
    }
  }

  @MainActor
  static func clear(origin: String) async {
    guard let host = URL(string: origin)?.host() else { return }
    let store = WKWebsiteDataStore.default().httpCookieStore
    for cookie in await store.allCookies() where SignInCookie.names.contains(cookie.name) && cookie.domain == host {
      await store.deleteCookie(cookie)
    }
  }
}

/// What the app remembers between launches.
final class AppSettings {
  private let defaults: UserDefaults
  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    if ProcessInfo.processInfo.arguments.contains("-reset") {
      defaults.removeObject(forKey: "origin")
      defaults.removeObject(forKey: "background")
    }
  }

  var origin: String? {
    get { defaults.string(forKey: "origin") }
    set { defaults.set(newValue, forKey: "origin") }
  }

  var background: UIColor? {
    get { defaults.data(forKey: "background").flatMap { try? NSKeyedUnarchiver.unarchivedObject(ofClass: UIColor.self, from: $0) } }
    set { defaults.set(newValue.flatMap { try? NSKeyedArchiver.archivedData(withRootObject: $0, requiringSecureCoding: true) }, forKey: "background") }
  }
}
