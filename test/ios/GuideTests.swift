import XCTest

// Run against the installed simulator app. There is no live navigation in
// this suite. Keep the actual Pi handoff a separate, attended spot check.
@MainActor
final class GuideTests: XCTestCase {
    let app = XCUIApplication(bundleIdentifier: "ai.saypi.ios")

    func testHelp() throws {
        app.launch()
        XCTAssertTrue(app.buttons["Open Pi"].waitForExistence(timeout: 6))
        if #unavailable(iOS 26.2) {
            XCTAssertTrue(text(containing: "Manage Extensions").exists)
            XCTAssertFalse(app.buttons["Open Safari settings"].exists)
        }
        let help = app.buttons["Need help?"]
        XCTAssertGreaterThanOrEqual(help.frame.height, 44)
        help.tap()
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 5))
        XCTAssertTrue(text(containing: "pi.ai/talk").exists)
        XCTAssertTrue(text(containing: "api.saypi.ai").exists)
        if #available(iOS 26.2, *) {
            XCTAssertTrue(app.buttons["Open Safari settings"].exists)
        }
        app.buttons["Done"].tap()
        XCTAssertTrue(help.waitForExistence(timeout: 5))
    }

    func testLargeText() throws {
        app.launchArguments = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        app.launch()
        let help = app.buttons["Need help?"]
        XCTAssertTrue(help.waitForExistence(timeout: 6))
        for _ in 0..<8 where !help.isHittable { app.swipeUp() }
        XCTAssertTrue(help.isHittable)
        help.tap()
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 5))
        app.buttons["Done"].tap()
        XCTAssertTrue(help.waitForExistence(timeout: 5))
    }

    private func text(containing fragment: String) -> XCUIElement {
        app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", fragment)).firstMatch
    }
}
