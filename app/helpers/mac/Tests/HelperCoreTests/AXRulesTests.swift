import CoreGraphics
@testable import HelperCore
import XCTest

final class AXRulesTests: XCTestCase {
    func testSecureNodesByRoleSubroleTitleOrDescription() {
        XCTAssertTrue(AXRules.isSecure(role: "AXTextField", subrole: "AXSecureTextField", title: nil, description: nil))
        XCTAssertTrue(AXRules.isSecure(role: "AXSecureTextField", subrole: nil, title: nil, description: nil))
        XCTAssertTrue(AXRules.isSecure(role: "Edit", subrole: "IsPassword", title: nil, description: nil))
        XCTAssertTrue(AXRules.isSecure(role: "AXTextField", subrole: nil, title: "Password", description: nil))
        XCTAssertTrue(AXRules.isSecure(role: "AXTextField", subrole: nil, title: nil, description: "请输入密码"))
        XCTAssertTrue(AXRules.isSecure(role: "AXTextField", subrole: nil, title: "交易口令", description: nil))
        XCTAssertTrue(AXRules.isSecure(role: "AXTextField", subrole: "AXPasswordInput", title: nil, description: nil))
        XCTAssertTrue(AXRules.isSecure(role: "AXPasscodeView", subrole: nil, title: nil, description: nil))
        XCTAssertFalse(AXRules.isSecure(role: "AXStaticText", subrole: nil, title: "Password", description: "Enter password"))
        XCTAssertFalse(AXRules.isSecure(role: "AXHeading", subrole: nil, title: "Security & Password", description: nil))
        XCTAssertFalse(AXRules.isSecure(role: "AXGroup", subrole: nil, title: "密码设置", description: "secure section"))
        XCTAssertFalse(AXRules.isSecure(role: "AXTextArea", subrole: nil, title: "Notes", description: "body"))
    }

    func testWindowMatchIsUniqueWithinTwoPoints() {
        let target = CGRect(x: 200, y: 120, width: 900, height: 600)
        XCTAssertEqual(AXRules.matchWindow(frames: [nil, CGRect(x: 201, y: 118, width: 902, height: 600)], target: target), 1)
        XCTAssertNil(AXRules.matchWindow(frames: [CGRect(x: 203, y: 120, width: 900, height: 600)], target: target))
        XCTAssertNil(AXRules.matchWindow(frames: [target, target], target: target))
    }

    func testAFrameWithANonFiniteNumberIsNoFrame() {
        func frame(_ origin: CGPoint, _ size: CGSize) -> CGRect? {
            var origin = origin, size = size
            return AXReader.rect(AXValueCreate(.cgPoint, &origin), AXValueCreate(.cgSize, &size))
        }
        XCTAssertEqual(frame(CGPoint(x: 1, y: 2), CGSize(width: 3, height: 4)), CGRect(x: 1, y: 2, width: 3, height: 4))
        XCTAssertNil(frame(CGPoint(x: CGFloat.infinity, y: 2), CGSize(width: 3, height: 4)))
        XCTAssertNil(frame(CGPoint(x: 1, y: 2), CGSize(width: 3, height: CGFloat.nan)))
    }
}
