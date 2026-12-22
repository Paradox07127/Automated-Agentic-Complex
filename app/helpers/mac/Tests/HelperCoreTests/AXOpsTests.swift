// ax.video_rect's walk over a scripted tree and clock, and the password check of batched reads: no app is asked.
import ApplicationServices
@testable import HelperCore
import XCTest

final class AXOpsTests: XCTestCase {
    /// A window with `width` children, each with `width` leaves; the last leaf is the video.
    private func tree(_ width: Int) -> [Int: [Int]] {
        var children: [Int: [Int]] = [0: Array(1...width)]
        for k in 1...width { children[k] = Array((k * width + 1)...(k * width + width)) }
        return children
    }

    /// Every app answers within its 50 ms, but hundreds of answers would pass the op's 1 s.
    func testTheWalkStopsAtTheOpsDeadline() {
        let children = tree(19)
        var clock = Date(timeIntervalSince1970: 1000)
        let start = clock
        var asked = 0
        let found = AXOps.firstVideo(below: 0, read: { node -> (subrole: String?, children: [Int])? in
            asked += 1
            clock += 0.005
            return (node == 380 ? "AXVideo" : nil, children[node] ?? [])
        }, cancelled: { false }, deadline: start.addingTimeInterval(AXOps.videoSeconds), now: { clock })
        guard case .timedOut = found else { return XCTFail("\(found) after \(asked) reads") }
        XCTAssertLessThanOrEqual(clock.timeIntervalSince(start), AXOps.videoSeconds + 0.005)
    }

    /// An item of a batched read that is an AX error.
    private func error(_ status: AXError) -> AnyObject {
        var status = status
        return AXValueCreate(.axError, &status)!
    }

    /// `ax.focused` and `ax.selected_text` treat a focus whose subrole read failed or timed out as a password control, so
    /// neither its caret offset nor its selection is read; a plain text field's are.
    func testAFocusWhoseSubroleReadFailedOrTimedOutMayBeAPasswordControl() {
        func secure(_ items: [AnyObject]) -> Bool {
            let reader = AXReader(pid: 999_999, limit: AX.probe)
            let failures = reader.failures
            return AXOps.secure(reader.values(items, count: 4), reader: reader, since: failures)
        }
        let field = "AXTextField" as NSString, login = "Login" as NSString, name = "Name" as NSString
        XCTAssertFalse(secure([field, error(.attributeUnsupported), login, name]), "a plain text field was taken for a password control")
        XCTAssertTrue(secure([field, "AXSecureTextField" as NSString, login, name]))
        XCTAssertTrue(secure([field, error(.failure), login, name]), "a text field whose subrole read failed was not secure")
        XCTAssertTrue(secure([field, error(.cannotComplete), login, name]), "a text field whose subrole read timed out was not secure")
        XCTAssertFalse(secure(["AXButton" as NSString, "AXCloseButton" as NSString, error(.failure), name]),
                       "a button whose title read failed was taken for a password control")
    }
}
