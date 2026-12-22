import CryptoKit
import XCTest
@testable import Moyai

final class SignInTests: XCTestCase {
  private struct Fixture: Decodable {
    let privateKey: String
    let state: String
    let cookies: [SignInCookie]
    let sealed: String
  }

  /// Sealed by the server's own code (scripts/sign-in-fixture.ts). CI seals a fresh one on every run.
  func testOpensWhatTheServerSeals() throws {
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "sign-in-fixture", withExtension: "json"))
    let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    let keys = SignInKeys(privateKey: try .init(rawRepresentation: XCTUnwrap(Data(base64URL: fixture.privateKey))))
    XCTAssertEqual(try keys.open(fixture.sealed, state: fixture.state), fixture.cookies)
    XCTAssertThrowsError(try keys.open(fixture.sealed, state: "another-state"))
    XCTAssertThrowsError(try SignInKeys().open(fixture.sealed, state: fixture.state))
    XCTAssertEqual(fixture.cookies[1].expiry, Date(timeIntervalSince1970: 1_900_000_000))
  }

  func testPublicKeyIsTheShapeTheServerAccepts() {
    XCTAssertNotNil(SignInKeys().publicKey.wholeMatch(of: #/[A-Za-z0-9_-]{43}/#))
  }

  func testLoopbackAcceptsOnlyItsOwnReply() async throws {
    let attempt = try await LoopbackSignIn.start()
    XCTAssertGreaterThanOrEqual(attempt.port, 1024)
    let query = attempt.url(origin: "https://moyai.example.com").query ?? ""
    XCTAssertTrue(query.contains("port=\(attempt.port)") && query.contains("state=\(attempt.state)"))

    let cookies = [SignInCookie(name: "moyai_session", value: "abc"), SignInCookie(name: "other", value: "dropped")]
    let wrongState = try await get(attempt, state: "wrong", session: seal(cookies, to: attempt.keys.publicKey, state: attempt.state))
    XCTAssertEqual(wrongState, 404)
    let tampered = try await get(attempt, state: attempt.state, session: "x.y")
    XCTAssertEqual(tampered, 400)
    let accepted = try await get(attempt, state: attempt.state, session: seal(cookies, to: attempt.keys.publicKey, state: attempt.state))
    XCTAssertEqual(accepted, 200)
    let received = await attempt.cookies()
    XCTAssertEqual(received, [cookies[0]])
  }

  func testClosingEndsTheAttempt() async throws {
    let attempt = try await LoopbackSignIn.start()
    attempt.close()
    let received = await attempt.cookies()
    XCTAssertNil(received)
  }

  private func get(_ attempt: LoopbackSignIn, state: String, session: String) async throws -> Int {
    var parts = URLComponents(string: "http://127.0.0.1:\(attempt.port)/signed-in")!
    parts.queryItems = [.init(name: "state", value: state), .init(name: "session", value: session)]
    let (_, response) = try await URLSession.shared.data(from: parts.url!)
    return (response as? HTTPURLResponse)?.statusCode ?? 0
  }
}

/// The server's `sealSignIn`, for tests.
func seal(_ cookies: [SignInCookie], to recipient: String, state: String) throws -> String {
  let sender = Curve25519.KeyAgreement.PrivateKey()
  let senderKey = sender.publicKey.rawRepresentation.base64URL
  let peer = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: Data(base64URL: recipient)!)
  let key = try SignInKeys.secret(sender, peer: peer, recipient: recipient, sender: senderKey)
  let box = try AES.GCM.seal(JSONEncoder().encode(cookies), using: key, authenticating: Data(state.utf8))
  return senderKey + "." + (Data(box.nonce) + box.tag + box.ciphertext).base64URL
}
