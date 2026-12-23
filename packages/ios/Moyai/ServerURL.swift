import Foundation

/// URL rules shared with the desktop app (packages/desktop/src/urls.ts). Keep the two in step.
enum ServerURL {
  private static let loopbackHosts: Set<String> = ["localhost", "127.0.0.1", "::1", "[::1]"]

  /// Accepts what a person types for their Moyai address. Returns its origin, or nil.
  static func origin(_ input: String) -> String? {
    let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return nil }
    let hasScheme = text.range(of: #"^[a-z][a-z\d+.-]*://"#, options: [.regularExpression, .caseInsensitive]) != nil
    guard let url = URL(string: hasScheme ? text : "https://\(text)"),
          url.user == nil, url.password == nil, let origin = origin(of: url) else { return nil }
    let loopback = loopbackHosts.contains(url.host?.lowercased() ?? "")
    return url.scheme?.lowercased() == "https" || (url.scheme?.lowercased() == "http" && loopback) ? origin : nil
  }

  /// `scheme://host[:port]` for http and https URLs, with default ports left out.
  static func origin(of url: URL) -> String? {
    guard let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
          let rawHost = url.host?.lowercased(), !rawHost.isEmpty else { return nil }
    let host = rawHost.contains(":") && !rawHost.hasPrefix("[") ? "[\(rawHost)]" : rawHost
    let defaultPort = scheme == "https" ? 443 : 80
    guard let port = url.port, port != defaultPort else { return "\(scheme)://\(host)" }
    return "\(scheme)://\(host):\(port)"
  }

  static func hasOrigin(_ url: URL?, _ origin: String?) -> Bool {
    guard let url, let origin else { return false }
    return self.origin(of: url) == origin
  }

  /// The in-app path of a URL on this server, or nil when it points anywhere else.
  static func appPath(_ url: URL, origin: String) -> String? {
    guard hasOrigin(url, origin), let parts = URLComponents(url: url, resolvingAgainstBaseURL: true) else { return nil }
    let path = parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath
    return path + (parts.percentEncodedQuery.map { "?\($0)" } ?? "") + (parts.percentEncodedFragment.map { "#\($0)" } ?? "")
  }

  /// Resolves an in-app path, such as one from a notification, against the server. Nil when it leaves the server.
  static func appPath(_ path: String, origin: String) -> String? {
    guard let base = URL(string: origin), let url = URL(string: path, relativeTo: base) else { return nil }
    return appPath(url.absoluteURL, origin: origin)
  }

  /// Cloudflare Access sends signed-out requests here.
  static func isAccessLogin(_ url: URL) -> Bool {
    url.path.hasPrefix("/cdn-cgi/access/login")
  }

  static func opensInBrowser(_ url: URL) -> Bool {
    ["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "")
  }

  /// `moyai://sessions/<id>`
  static func deepLinkPath(_ url: URL) -> String? {
    let text = url.absoluteString
    guard let match = text.firstMatch(of: #/^moyai:\/\/sessions\/([A-Za-z0-9_-]+)\/?$/#) else { return nil }
    return "/sessions/\(match.1)"
  }
}
