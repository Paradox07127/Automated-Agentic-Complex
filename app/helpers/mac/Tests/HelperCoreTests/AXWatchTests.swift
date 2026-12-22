// The pure parts of the watch and focus fields: the focused window's AX title,
// the focused app's pid, the element and source keys, the value's text, the read at subscription time, the window of
// window and title notifications, the watch ids and the front app at workspace.watch.
@testable import HelperCore
import XCTest

final class AXWatchTests: XCTestCase {
    func testFrontCarriesTheFocusedWindowTitleOnlyWhenTitlesWereAsked() {
        let asked = Attention.front(pid: 7, name: "Notes", appId: "com.apple.Notes", window: NSNull(), category: nil,
                                    focusedWindowTitle: .some("Shopping"))
        XCTAssertEqual(asked["focused_window_title"] as? String, "Shopping")
        let unread = Attention.front(pid: 7, name: "Notes", appId: nil, window: NSNull(), category: nil, focusedWindowTitle: .some(nil))
        XCTAssertTrue(unread["focused_window_title"] is NSNull)
        let notAsked = Attention.front(pid: 7, name: "Notes", appId: nil, window: NSNull(), category: nil, focusedWindowTitle: nil)
        XCTAssertNil(notAsked["focused_window_title"])
        XCTAssertEqual(notAsked["pid"] as? Int, 7)
    }

    func testElementCarriesItsKeyAndTheValueOnlyWhenAsked() {
        let plain = AXWatch.elementJSON(role: "AXTextArea", subrole: nil, title: nil, description: "Body", placeholder: nil, key: "42",
                                        window: (title: "notes.txt", doc: "/tmp/notes.txt"), valueLength: { 3 }, selected: nil,
                                        value: nil, secureInput: false, failed: false, inSecure: false)
        XCTAssertEqual(plain["element_key"] as? String, "42")
        XCTAssertEqual(plain["label"] as? String, "Body")
        XCTAssertEqual(plain["value_length"] as? Int, 3)
        XCTAssertNil(plain["value"])
        XCTAssertNil(plain["selected_text"])
        let typed = AXWatch.elementJSON(role: "AXTextArea", subrole: nil, title: nil, description: nil, placeholder: nil, key: "42",
                                        window: (title: nil, doc: nil), valueLength: { 3 }, selected: { "b" }, value: { "abc" },
                                        secureInput: false, failed: false, inSecure: false)
        XCTAssertEqual(typed["value"] as? String, "abc")
        XCTAssertEqual(typed["selected_text"] as? String, "b")
    }

    func testSecureInputKeepsTheSelectionAndTheValueUnread() {
        let typed = AXWatch.elementJSON(role: "AXTextArea", subrole: nil, title: nil, description: nil, placeholder: nil, key: "42",
                                        window: (title: nil, doc: nil), valueLength: { 3 },
                                        selected: { XCTFail("read the selection"); return "b" },
                                        value: { XCTFail("read the value"); return "abc" }, secureInput: true, failed: false, inSecure: false)
        XCTAssertTrue(typed["selected_text"] is NSNull)
        XCTAssertTrue(typed["value"] is NSNull)
        XCTAssertEqual(typed["value_length"] as? Int, 3)
    }

    /// A text inside a password control gives its roles, key and window only, as the control itself does.
    func testAnElementInsideAPasswordControlGivesNoText() {
        for inSecure in [false, true] {
            var ran: [String] = []
            let info = AXWatch.elementJSON(role: "AXStaticText", subrole: nil, title: "Shown", description: nil, placeholder: nil, key: "42",
                                           window: (title: "Sign in", doc: nil), valueLength: { ran.append("length"); return 7 },
                                           selected: { ran.append("selection"); return "b" }, value: { ran.append("value"); return "hunter2" },
                                           secureInput: false, failed: false, inSecure: inSecure)
            XCTAssertEqual(ran, inSecure ? [] : ["length", "selection", "value"], "what was read of the element, in secure \(inSecure)")
            XCTAssertEqual(info["value"] as? String, inSecure ? nil : "hunter2")
            XCTAssertEqual(info["label"] as? String, inSecure ? nil : "Shown")
            XCTAssertEqual(info["value_length"] as? Int, inSecure ? nil : 7)
            XCTAssertEqual(info["selected_text"] as? String, inSecure ? nil : "b")
            if inSecure { XCTAssertTrue(info["value"] is NSNull && info["label"] is NSNull && info["value_length"] is NSNull) }
            XCTAssertEqual(info["role"] as? String, "AXStaticText")
            XCTAssertEqual(info["window_title"] as? String, "Sign in")
        }
    }

    /// A watch keeps what was found above its focus by element, through value changes, and drops it at a focus change.
    func testAFocusChangeAsksForTheElementsAboveTheFocusAgain() {
        let known = AncestorCache<AXUIElement>(same: { CFEqual($0, $1) })
        let focus = AXUIElementCreateApplication(getpid())
        known.keep(focus, false)
        XCTAssertEqual(known.verdict(AXUIElementCreateApplication(getpid())), false, "the same element asked again was not found")
        XCTAssertNil(known.verdict(AXUIElementCreateApplication(1)), "another element took what was found above the one kept")
        for kind in ["value", "selection", "title", "window"] { AXWatch.noted(kind, in: known) }
        XCTAssertEqual(known.verdict(focus), false, "a notification other than a focus change dropped what was found")
        AXWatch.noted("focus", in: known)
        XCTAssertNil(known.verdict(focus), "a focus change kept what was found above the focus")
    }

    func testAWatchWhoseCommitFindsItCancelledIsTakenDown() throws {
        try XCTSkipUnless(AX.trusted, "ax.watch subscribes only with the Accessibility grant")
        let params: [String: Any] = ["pid": Int(getpid()), "notifications": ["focus"], "watch_id": "cancel-test"]
        guard case let .failure(code, _, _) = AXWatch.watch(params, cancelledRequest) else { return XCTFail("a cancelled watch answered") }
        XCTAssertEqual(code, "cancelled")
        XCTAssertFalse(AXWatch.state("cancel-test").on, "the cancelled watch is still on")
        guard case .success = AXWatch.watch(params, liveRequest) else { return XCTFail("a committed watch did not answer") }
        XCTAssertTrue(AXWatch.state("cancel-test").on)
        _ = AXWatch.watch(["pid": NSNull(), "notifications": [], "watch_id": "cancel-test"], liveRequest)
        XCTAssertFalse(AXWatch.state("cancel-test").on)
    }

    func testACancelledRestartKeepsTheOldSubscription() throws {
        try XCTSkipUnless(AX.trusted, "ax.watch subscribes only with the Accessibility grant")
        let params: [String: Any] = ["pid": Int(getpid()), "notifications": ["focus"], "watch_id": "restart-test"]
        guard case .success = AXWatch.watch(params, liveRequest) else { return XCTFail("a committed watch did not answer") }
        guard case let .failure(code, _, _) = AXWatch.watch(params, cancelledRequest) else { return XCTFail("a cancelled watch answered") }
        XCTAssertEqual(code, "cancelled")
        XCTAssertTrue(AXWatch.state("restart-test").on, "the cancelled restart took the old subscription down")
        _ = AXWatch.watch(["pid": NSNull(), "notifications": [], "watch_id": "restart-test"], liveRequest)
        XCTAssertFalse(AXWatch.state("restart-test").on)
    }
}
