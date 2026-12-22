import XCTest

/// Drives the app end to end against a Moyai server in dev mode (`MOYAI_TEST_SERVER_ADDRESS`, for example http://localhost:8787).
/// CI records the simulator while this runs, so the steps pause long enough to follow.
@MainActor
final class DemoTests: XCTestCase {
  private var app: XCUIApplication!
  private var web: XCUIElement { app.webViews.firstMatch }
  private let variant = ProcessInfo.processInfo.environment["MOYAI_VARIANT"] ?? ""

  override func setUp() async throws {
    continueAfterFailure = false
    app = XCUIApplication()
    app.launchArguments = ["-reset"]
    app.launchEnvironment["MOYAI_VARIANT"] = variant
  }

  func testConnectAndUseMoyai() throws {
    let address = ProcessInfo.processInfo.environment["MOYAI_TEST_SERVER_ADDRESS"] ?? "http://localhost:8787"
    app.launch()

    // Connect, as a person would the first time.
    let field = app.textFields["address"]
    XCTAssertTrue(field.waitForExistence(timeout: 15))
    pause(1.5)
    field.tap()
    type(address, into: field)
    pause(0.6)
    app.buttons["Connect"].tap()

    // The Moyai UI loads in the app, which asks to send notifications.
    XCTAssertTrue(web.staticTexts["What are we building?"].waitForExistence(timeout: 30))
    let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Allow"]
    if allow.waitForExistence(timeout: 5) {
      pause(1.5)
      allow.tap()
    }
    pause(1.5)

    if variant == "buttons-first" {
      for destination in ["Board", "All Bots"] {
        openSidebar()
        element(destination, types: [.button]).tap()
        pause(2.2)
      }
    }

    // Write a task in the composer.
    let message = element("Message", types: [.textView, .textField])
    message.tap()
    pause(0.5)
    type("Add offline mode to the iOS app", into: message)
    pause(1.5)
    web.staticTexts["What are we building?"].tap()
    pause(1)

    // Move around the app from the sidebar.
    for destination in ["Board", "All Bots", "Integrations"] {
      openSidebar()
      element(destination, types: [.button]).tap()
      pause(2.2)
    }

    // The app's chrome follows the UI's theme.
    openSidebar()
    element("Light mode", types: [.button]).tap()
    pause(2)
    element("Home", types: [.button]).tap()
    pause(2.5)
    openSidebar()
    element("Dark mode", types: [.button]).tap()
    pause(1.5)
    element("Home", types: [.button]).tap()
    pause(2)

    try quickActionSearch()
  }

  /// Home Screen quick action: Search Sessions opens the app with the search box focused.
  private func quickActionSearch() throws {
    XCUIDevice.shared.press(.home)
    pause(1.2)
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let icon = springboard.icons["Moyai"]
    guard icon.waitForExistence(timeout: 5) else { throw XCTSkip("Moyai isn't on the first Home Screen page.") }
    icon.press(forDuration: 1.3)
    let search = springboard.buttons["Search Sessions"]
    XCTAssertTrue(search.waitForExistence(timeout: 5))
    pause(1.2)
    search.tap()
    XCTAssertTrue(element("Search sessions", types: [.searchField, .textField]).waitForExistence(timeout: 10))
    pause(1)
    type("ios", into: nil)
    pause(2.5)
  }

  private func openSidebar() {
    let toggle = web.buttons["Open sidebar"]
    if toggle.waitForExistence(timeout: 5) { toggle.tap() }
    pause(0.9)
  }

  /// A web element by its accessible name, whichever role WebKit reports for it.
  private func element(_ label: String, types: [XCUIElement.ElementType]) -> XCUIElement {
    for type in types {
      let match = web.descendants(matching: type)[label]
      if match.waitForExistence(timeout: 3) { return match.firstMatch }
    }
    XCTFail("No \(label) in the page")
    return web.descendants(matching: types[0])[label]
  }

  /// Types at a readable pace for the recording.
  private func type(_ text: String, into element: XCUIElement?) {
    for character in text {
      (element ?? app).typeText(String(character))
      Thread.sleep(forTimeInterval: 0.07)
    }
  }

  private func pause(_ seconds: TimeInterval) { Thread.sleep(forTimeInterval: seconds) }
}
