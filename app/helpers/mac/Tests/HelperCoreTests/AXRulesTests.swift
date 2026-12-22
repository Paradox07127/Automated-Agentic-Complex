import CoreGraphics
@testable import HelperCore
import XCTest

final class AXRulesTests: XCTestCase {
    func testSecureNodesByRoleSubroleTitleOrDescription() {
        XCTAssertTrue(AXRules.isSecure(role: "AXTextField", subrole: "AXSecureTextField", title: nil, description: nil))
        XCTAssertTrue(AXRules.isSecure(role: "AXSecureTextField", subrole: nil, title: nil, description: nil))
        XCTAssertTrue(AXRules.isSecure(role: "Edit", subrole: "IsPassword", title: nil, description: nil))
        XCTAssertTrue(AXRules.isSecure(role: "AXTextField", subrole: "AXPasswordInput", title: nil, description: nil))
        XCTAssertTrue(AXRules.isSecure(role: "AXPasscodeView", subrole: nil, title: nil, description: nil))
        XCTAssertFalse(AXRules.isSecure(role: "AXStaticText", subrole: nil, title: "Password", description: "Enter password"))
        XCTAssertFalse(AXRules.isSecure(role: "AXHeading", subrole: nil, title: "Security & Password", description: nil))
        XCTAssertFalse(AXRules.isSecure(role: "AXGroup", subrole: nil, title: "密码设置", description: "secure section"))
        XCTAssertFalse(AXRules.isSecure(role: "AXTextArea", subrole: nil, title: "Notes", description: "body"))
        XCTAssertFalse(AXRules.isSecure(role: "AXIncrementor", subrole: "AXSpinner", title: nil, description: nil))
    }

    func testFieldNamesOfTheSharedTable() throws {
        let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../protocol/C12-platform-helper/examples/secure-names.json")
        let table = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: path)) as? [String: Any])
        let cases = try XCTUnwrap(table["cases"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)
        for item in cases {
            let title = item["title"] as? String, description = item["description"] as? String
            let secure = try XCTUnwrap(item["secure"] as? Bool)
            XCTAssertEqual(AXRules.isSecure(role: "AXTextField", subrole: nil, title: title, description: description), secure,
                           "\(title ?? "-") / \(description ?? "-")")
        }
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

    func testAnErrorInABatchedReadCountsLikeTheErrorOfASingleRead() throws {
        func item(_ status: AXError) throws -> AnyObject {
            var status = status
            return try XCTUnwrap(AXValueCreate(.axError, &status))
        }
        var origin = CGPoint(x: 1, y: 2)
        let role = "AXButton" as CFString, position = try XCTUnwrap(AXValueCreate(.cgPoint, &origin))

        let read = AXReader(pid: 999_999, limit: AX.probe)
        let values = read.values([role, position], count: 3)
        XCTAssertTrue(CFEqual(values[0], role))
        XCTAssertTrue(CFEqual(values[1], position))
        XCTAssertNil(values[2])
        XCTAssertEqual(read.failures, 0)
        XCTAssertFalse(read.timedOut)

        let failed = AXReader(pid: 999_999, limit: AX.probe)
        let partial = failed.values([try item(.failure), position, try item(.illegalArgument)], count: 3)
        XCTAssertNil(partial[0])
        XCTAssertTrue(CFEqual(partial[1], position))
        XCTAssertNil(partial[2])
        XCTAssertEqual(failed.failures, 2)
        XCTAssertEqual(failed.failure, .illegalArgument)
        XCTAssertFalse(failed.timedOut)

        let missing = AXReader(pid: 999_999, limit: AX.probe)
        XCTAssertEqual(missing.values([try item(.noValue), try item(.attributeUnsupported)], count: 2).compactMap { $0 }.count, 0)
        XCTAssertEqual(missing.failures, 0)
        XCTAssertFalse(missing.timedOut)

        let slow = AXReader(pid: 999_999, limit: AX.probe)
        XCTAssertNil(slow.values([try item(.cannotComplete)], count: 1)[0])
        XCTAssertTrue(slow.timedOut)
        XCTAssertEqual(slow.failures, 0)
    }
}
