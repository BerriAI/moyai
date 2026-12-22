import AuthenticationServices
import CryptoKit
import Foundation
import Network
import UIKit

/// The browser sign-in the desktop app uses (packages/desktop/src/browser-sign-in.ts, packages/shared/src/desktop-sign-in.ts).
/// The app listens on loopback with a one-time key. Safari, already signed in to Moyai, approves the request and the
/// server sends this browser's session back to that port, encrypted to the key. The server needs no iOS-specific code.
struct SignInCookie: Codable, Equatable, Sendable {
  let name: String
  let value: String

  static let accessCookie = "CF_Authorization"
  static let names: [String] = ["moyai_account", "moyai_session"].flatMap { [$0, "__Host-\($0)"] } + [accessCookie]

  /// Cloudflare's session length is set by its admin, so read it from the token. Moyai checks its own expiry.
  var expiry: Date {
    if name == Self.accessCookie, value.split(separator: ".").count > 1,
       let payload = Data(base64URL: String(value.split(separator: ".")[1])),
       let exp = (try? JSONSerialization.jsonObject(with: payload) as? [String: Any])?["exp"] as? Double {
      return Date(timeIntervalSince1970: exp)
    }
    return Date().addingTimeInterval(7 * 86_400)
  }
}

enum SignInError: Error { case malformed }

struct SignInKeys: Sendable {
  let privateKey: Curve25519.KeyAgreement.PrivateKey
  init(privateKey: Curve25519.KeyAgreement.PrivateKey = .init()) { self.privateKey = privateKey }
  var publicKey: String { privateKey.publicKey.rawRepresentation.base64URL }

  /// Decrypts what the server sealed with `sealSignIn`: `<sender key>.<iv | tag | ciphertext>`, AES-256-GCM with the state as AAD.
  func open(_ sealed: String, state: String) throws -> [SignInCookie] {
    let parts = sealed.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 2, let senderRaw = Data(base64URL: String(parts[0])), let bytes = Data(base64URL: String(parts[1])),
          bytes.count >= 28 else { throw SignInError.malformed }
    let sender = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: senderRaw)
    let key = try Self.secret(privateKey, peer: sender, recipient: publicKey, sender: String(parts[0]))
    let box = try AES.GCM.SealedBox(
      nonce: AES.GCM.Nonce(data: bytes.prefix(12)), ciphertext: bytes.dropFirst(28), tag: bytes.dropFirst(12).prefix(16))
    let json = try AES.GCM.open(box, using: key, authenticating: Data(state.utf8))
    return try JSONDecoder().decode([SignInCookie].self, from: json)
  }

  static func secret(
    _ privateKey: Curve25519.KeyAgreement.PrivateKey, peer: Curve25519.KeyAgreement.PublicKey, recipient: String, sender: String
  ) throws -> SymmetricKey {
    try privateKey.sharedSecretFromKeyAgreement(with: peer).hkdfDerivedSymmetricKey(
      using: SHA256.self, salt: Data((recipient + sender).utf8), sharedInfo: Data("moyai-desktop-sign-in-v1".utf8), outputByteCount: 32)
  }
}

/// Waits on a loopback port for the browser to come back with a session encrypted to this attempt.
final class LoopbackSignIn: @unchecked Sendable {
  static let signInPath = "/desktop/sign-in"
  private static let attemptSeconds: TimeInterval = 10 * 60
  private static let maxRequestBytes = 128 * 1024

  let keys = SignInKeys()
  let state: String
  private(set) var port: UInt16 = 0
  private let listener: NWListener
  private let queue = DispatchQueue(label: "ai.litellm.moyai.sign-in")
  // Touched only on `queue`.
  private var result: [SignInCookie]??
  private var waiters: [CheckedContinuation<[SignInCookie]?, Never>] = []
  private var starting: CheckedContinuation<Void, Error>?

  private init(listener: NWListener) {
    var bytes = [UInt8](repeating: 0, count: 32)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    state = Data(bytes).base64URL
    self.listener = listener
  }

  static func start() async throws -> LoopbackSignIn {
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
    let attempt = LoopbackSignIn(listener: try NWListener(using: parameters))
    try await attempt.listen()
    attempt.queue.asyncAfter(deadline: .now() + attemptSeconds) { attempt.finish(nil) }
    return attempt
  }

  /// Open this in the browser.
  func url(origin: String) -> URL {
    var parts = URLComponents(string: origin + Self.signInPath)!
    parts.queryItems = [.init(name: "key", value: keys.publicKey), .init(name: "port", value: String(port)), .init(name: "state", value: state)]
    return parts.url!
  }

  /// Resolves to nil when the attempt is closed or times out.
  func cookies() async -> [SignInCookie]? {
    await withCheckedContinuation { continuation in
      queue.async {
        if let result = self.result { continuation.resume(returning: result) } else { self.waiters.append(continuation) }
      }
    }
  }

  func close() { queue.async { self.finish(nil) } }

  private func listen() async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      // Set before the listener starts, then only touched on `queue`.
      starting = continuation
      listener.stateUpdateHandler = { [weak self] state in
        guard let self, let starting else { return }
        switch state {
        case .ready:
          port = listener.port?.rawValue ?? 0
          self.starting = nil
          starting.resume()
        case .failed(let error):
          self.starting = nil
          listener.cancel()
          starting.resume(throwing: error)
        case .cancelled:
          self.starting = nil
          starting.resume(throwing: CancellationError())
        default: break
        }
      }
      listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
      listener.start(queue: queue)
    }
  }

  private func accept(_ connection: NWConnection) {
    connection.stateUpdateHandler = { state in print("[sign-in] connection", state) }
    connection.start(queue: queue)
    read(connection, buffer: Data())
  }

  private func read(_ connection: NWConnection, buffer: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, done, error in
      guard let self else { return connection.cancel() }
      let buffer = buffer + (data ?? Data())
      print("[sign-in] received", data?.count ?? -1, "done", done, "error", String(describing: error))
      if buffer.range(of: Data("\r\n\r\n".utf8)) != nil { return respond(connection, to: buffer) }
      if done || error != nil || buffer.count > Self.maxRequestBytes { return connection.cancel() }
      read(connection, buffer: buffer)
    }
  }

  private func respond(_ connection: NWConnection, to request: Data) {
    let line = String(decoding: request.prefix(while: { $0 != 13 }), as: UTF8.self).split(separator: " ")
    let target = line.count >= 2 && line[0] == "GET" ? URLComponents(string: "http://127.0.0.1" + line[1]) : nil
    let query = Dictionary((target?.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first })
    guard result == nil, target?.path == "/signed-in", query["state"] == state else {
      return reply(connection, 404, "Start signing in from the Moyai app.")
    }
    do {
      let cookies = try keys.open(query["session"] ?? "", state: state).filter { SignInCookie.names.contains($0.name) }
      reply(connection, 200, "You’re signed in. Return to Moyai.")
      finish(cookies)
    } catch {
      reply(connection, 400, "Sign-in failed. Start again from the Moyai app.")
    }
  }

  private func reply(_ connection: NWConnection, _ status: Int, _ message: String) {
    let body = """
      <!doctype html><title>Moyai</title><meta name="color-scheme" content="light dark">\
      <meta name="viewport" content="width=device-width, initial-scale=1">\
      <body style="font:17px system-ui;display:grid;place-items:center;height:90vh;text-align:center"><p>\(message)</p></body>
      """
    let head = [
      "HTTP/1.1 \(status) \(status == 200 ? "OK" : "Error")", "Content-Type: text/html; charset=utf-8", "Cache-Control: no-store",
      "Referrer-Policy: no-referrer", "Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'",
      "Content-Length: \(Data(body.utf8).count)", "Connection: close",
    ].joined(separator: "\r\n")
    // End our side, then wait for the browser to close its side. Cancelling now would reset the reply before it's read.
    connection.send(
      content: Data((head + "\r\n\r\n" + body).utf8), contentContext: .finalMessage, isComplete: true,
      completion: .contentProcessed { [weak self] error in print("[sign-in] sent", status, String(describing: error)); self?.drain(connection) })
    queue.asyncAfter(deadline: .now() + 5) { connection.cancel() }
  }

  private func drain(_ connection: NWConnection) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] _, _, done, error in
      if done || error != nil { connection.cancel() } else { self?.drain(connection) }
    }
  }

  /// Call on `queue`.
  private func finish(_ cookies: [SignInCookie]?) {
    guard result == nil else { return }
    result = .some(cookies)
    listener.cancel()
    waiters.forEach { $0.resume(returning: cookies) }
    waiters = []
  }
}

/// Presents the sign-in in Safari's sheet, which shares the person's Safari sign-in, and waits for the loopback reply.
@MainActor
final class BrowserSignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
  private var attempt: LoopbackSignIn?
  private var session: ASWebAuthenticationSession?

  func run(origin: String) async throws -> [SignInCookie]? {
    cancel()
    let current = try await LoopbackSignIn.start()
    attempt = current
    // Nothing redirects to this scheme: the reply arrives on loopback, then we close the sheet ourselves.
    let session = ASWebAuthenticationSession(url: current.url(origin: origin), callbackURLScheme: "moyai") { _, _ in current.close() }
    session.presentationContextProvider = self
    self.session = session
    // Fails when another sheet is up or the app isn't active.
    guard session.start() else {
      current.close()
      self.session = nil
      attempt = nil
      return nil
    }
    let cookies = await current.cookies()
    if attempt === current { self.session?.cancel(); self.session = nil; attempt = nil }
    return cookies
  }

  func cancel() {
    attempt?.close()
    session?.cancel()
    attempt = nil
    session = nil
  }

  nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    MainActor.assumeIsolated {
      UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first(where: \.isKeyWindow)
        ?? ASPresentationAnchor()
    }
  }
}

extension Data {
  init?(base64URL text: String) {
    var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
    self.init(base64Encoded: base64)
  }

  var base64URL: String {
    base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
}
