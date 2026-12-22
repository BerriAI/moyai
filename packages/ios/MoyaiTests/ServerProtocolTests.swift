import XCTest
@testable import Moyai

/// Runs the sign-in against a real Moyai server when `MOYAI_TEST_SERVER` is set, as CI does.
final class ServerProtocolTests: XCTestCase {
  func testServerSendsTheSignInToTheApp() async throws {
    guard let server = ProcessInfo.processInfo.environment["MOYAI_TEST_SERVER"], !server.isEmpty else {
      throw XCTSkip("Set MOYAI_TEST_SERVER to a Moyai server in dev mode.")
    }
    let attempt = try await LoopbackSignIn.start()
    // What the web UI posts once the person approves the request in the browser.
    let query = Dictionary(uniqueKeysWithValues: (URLComponents(url: attempt.url(origin: server), resolvingAgainstBaseURL: false)?
      .queryItems ?? []).map { ($0.name, $0.value ?? "") })
    var request = URLRequest(url: URL(string: "\(server)/api/auth/desktop")!)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "content-type")
    request.httpBody = try JSONSerialization.data(withJSONObject: query)
    let (body, _) = try await URLSession.shared.data(for: request)
    let reply = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: String])
    let redirect = try XCTUnwrap(reply["url"].flatMap(URL.init(string:)))
    XCTAssertEqual(redirect.port.map(UInt16.init), attempt.port)

    let (_, response) = try await URLSession.shared.data(from: redirect)
    XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    // Dev mode has no session cookies to pass on. What matters is that the reply opened.
    let cookies = await attempt.cookies()
    XCTAssertEqual(cookies, [])
  }
}
