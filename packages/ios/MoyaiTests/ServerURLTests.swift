import XCTest
@testable import Moyai

/// The same cases as packages/desktop/test/urls.test.ts.
final class ServerURLTests: XCTestCase {
  func testServerAddressesNeedHTTPSUnlessOnThisDevice() {
    XCTAssertEqual(ServerURL.origin(" moyai.example.com/sessions/1 "), "https://moyai.example.com")
    XCTAssertEqual(ServerURL.origin("http://localhost:8787"), "http://localhost:8787")
    XCTAssertEqual(ServerURL.origin("HTTPS://Moyai.Example.com:443/"), "https://moyai.example.com")
    for input in ["http://moyai.example.com", "file:///etc/passwd", "javascript:alert(1)", "https://user:pw@moyai.example.com", ""] {
      XCTAssertNil(ServerURL.origin(input), input)
    }
  }

  func testPathsAndLinksNeverLeaveTheServer() {
    let origin = "https://moyai.example.com"
    XCTAssertEqual(ServerURL.appPath("/sessions/1?q=a#b", origin: origin), "/sessions/1?q=a#b")
    for url in ["//evil.example", "https://evil.example/", "https://moyai.example.com.evil.example/", "javascript:alert(1)"] {
      XCTAssertNil(ServerURL.appPath(url, origin: origin), url)
    }
    XCTAssertEqual(ServerURL.deepLinkPath(URL(string: "moyai://sessions/sess-1")!), "/sessions/sess-1")
    for url in ["moyai://sessions/../settings", "moyai://settings", "https://moyai.example.com"] {
      XCTAssertNil(ServerURL.deepLinkPath(URL(string: url)!), url)
    }
    XCTAssertFalse(ServerURL.opensInBrowser(URL(string: "file:///Applications/Calculator.app")!))
    XCTAssertTrue(ServerURL.isAccessLogin(URL(string: "https://team.cloudflareaccess.com/cdn-cgi/access/login/moyai.example.com?kid=1")!))
    XCTAssertFalse(ServerURL.isAccessLogin(URL(string: "https://github.com/login")!))
  }

  func testBridgeMessagesAreValidated() {
    XCTAssertEqual(BridgeMessage(["type": "badge", "count": 3]), .badge(3))
    XCTAssertEqual(BridgeMessage(["type": "badge", "count": -1]), .badge(0))
    XCTAssertNil(BridgeMessage(["type": "badge", "count": "3"]))
    XCTAssertNil(BridgeMessage(["type": "notify", "title": "Done"]))
    XCTAssertEqual(BridgeMessage(["type": "notify", "title": "T", "body": "B", "path": "/sessions/1"]),
                   .notify(title: "T", body: "B", path: "/sessions/1"))
    XCTAssertNil(BridgeMessage(["type": "eval"]))
  }
}
