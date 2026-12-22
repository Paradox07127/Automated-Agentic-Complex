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
                                        value: nil, secureInput: false, failed: false)
        XCTAssertEqual(plain["element_key"] as? String, "42")
        XCTAssertEqual(plain["label"] as? String, "Body")
        XCTAssertEqual(plain["value_length"] as? Int, 3)
        XCTAssertNil(plain["value"])
        XCTAssertNil(plain["selected_text"])
        let typed = AXWatch.elementJSON(role: "AXTextArea", subrole: nil, title: nil, description: nil, placeholder: nil, key: "42",
                                        window: (title: nil, doc: nil), valueLength: { 3 }, selected: { "b" }, value: { "abc" },
                                        secureInput: false, failed: false)
        XCTAssertEqual(typed["value"] as? String, "abc")
        XCTAssertEqual(typed["selected_text"] as? String, "b")
    }

    func testSecureInputKeepsTheSelectionAndTheValueUnread() {
        let typed = AXWatch.elementJSON(role: "AXTextArea", subrole: nil, title: nil, description: nil, placeholder: nil, key: "42",
                                        window: (title: nil, doc: nil), valueLength: { 3 },
                                        selected: { XCTFail("read the selection"); return "b" },
                                        value: { XCTFail("read the value"); return "abc" }, secureInput: true, failed: false)
        XCTAssertTrue(typed["selected_text"] is NSNull)
        XCTAssertTrue(typed["value"] is NSNull)
        XCTAssertEqual(typed["value_length"] as? Int, 3)
    }

    func testPasswordElementGivesRolesAndKeyAndANullValueWithoutReadingIt() {
        let secure = AXWatch.elementJSON(role: "AXTextField", subrole: "AXSecureTextField", title: nil, description: nil, placeholder: nil,
                                         key: "9", window: (title: "Login", doc: nil),
                                         valueLength: { XCTFail("read the length"); return 1 },
                                         selected: { XCTFail("read the selection"); return nil },
                                         value: { XCTFail("read the value"); return nil }, secureInput: false, failed: false)
        XCTAssertEqual(secure["element_key"] as? String, "9")
        XCTAssertTrue(secure["value_length"] is NSNull)
        XCTAssertTrue(secure["value"] is NSNull)
        XCTAssertNil(secure["selected_text"])
        XCTAssertEqual(secure["window_title"] as? String, "Login")
    }

    /// A text field whose read had an AX error that may hide a subrole naming a password control is given as one.
    func testAnElementWhoseReadFailedWhereItCouldHideAPasswordControlGivesRolesOnly() {
        func element(subrole: String?, failed: Bool, reads: Bool) -> [String: Any] {
            AXWatch.elementJSON(role: "AXTextField", subrole: subrole, title: "Name", description: nil, placeholder: nil, key: "9",
                                window: (title: "Login", doc: nil),
                                valueLength: { if !reads { XCTFail("read the length") }; return 7 },
                                selected: { if !reads { XCTFail("read the selection") }; return "hun" },
                                value: { if !reads { XCTFail("read the value") }; return "hunter2" }, secureInput: false, failed: failed)
        }
        let unsure = element(subrole: nil, failed: true, reads: false)
        XCTAssertTrue(unsure["label"] is NSNull)
        XCTAssertTrue(unsure["value_length"] is NSNull)
        XCTAssertTrue(unsure["value"] is NSNull)
        XCTAssertNil(unsure["selected_text"])
        XCTAssertEqual(unsure["window_title"] as? String, "Login")
        for subrole in [nil, "AXSearchField"] {
            let read = element(subrole: subrole, failed: false, reads: true)
            XCTAssertEqual(read["label"] as? String, "Name")
            XCTAssertEqual(read["value_length"] as? Int, 7)
            XCTAssertEqual(read["value"] as? String, "hunter2")
            XCTAssertEqual(read["selected_text"] as? String, "hun")
        }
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
