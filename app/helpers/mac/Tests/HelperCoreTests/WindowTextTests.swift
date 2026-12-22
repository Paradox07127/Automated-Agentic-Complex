// ax.window_text's answer from the walk control.observe uses: its nodes, one per numbered line with its parent, the
// selection as the text's last line, the password controls left out and the coverage.
import ApplicationServices
import CoreGraphics
@testable import HelperCore
import XCTest

/// An element of a made-up window.
private final class Fake {
    let node: TreeNode
    let children: [Fake]

    init(_ node: TreeNode, _ children: [Fake] = []) {
        self.node = node
        self.children = children
    }
}

final class WindowTextTests: XCTestCase {
    private let frame = CGRect(x: 200, y: 120, width: 900, height: 600)

    private func walk(_ root: Fake, maxLines: Int = C12Ops.Limits.axWindowTextMaxLines) -> TreeWalk<Fake> {
        WindowTree.outline(root, read: { Control.keeps($0.node, in: self.frame) ? ($0.node, $0.children) : nil },
                           focus: { _ in false }, pointer: { _ in false }, maxLines: maxLines,
                           maxScalars: C12Ops.Limits.axWindowTextMaxScalars, text: WindowText.lineText, stop: { false })
    }

    private func nodes(_ walked: TreeWalk<Fake>, focused: Int? = nil, selection: String? = nil) -> [[String: Any]] {
        WindowText.nodes(walked.lines, walked.nodes.map(\.node), focused: focused, selection: selection)
    }

    func testTheTextIsTheTreeWithoutPasswordControlsOrBareContainers() {
        let root = Fake(TreeNode(role: "AXWindow", title: "notes.txt", frame: frame), [
            Fake(TreeNode(role: "AXGroup", frame: CGRect(x: 210, y: 130, width: 400, height: 300)), [
                Fake(TreeNode(role: "AXTextArea", description: "editor", value: "Shopping list\nmilk", frame: CGRect(x: 220, y: 180, width: 300, height: 200))),
            ]),
            Fake(TreeNode(role: "AXTextField", subrole: "AXSecureTextField", value: "hunter2", frame: CGRect(x: 220, y: 400, width: 100, height: 20)),
                 [Fake(TreeNode(role: "AXStaticText", value: "hunter2"))]),
            Fake(TreeNode(role: "AXStaticText", value: "outside", frame: CGRect(x: 2000, y: 2000, width: 50, height: 20))),
        ])
        let walked = walk(root)
        XCTAssertEqual(WindowText.text(walked.lines, selection: nil, maxScalars: 24000).text,
                       "0 window notes.txt\n\t1 text area editor, Value: Shopping list\\nmilk")
    }

    /// The focused node carries the selection as the text cut it, none when the text had no room for it.
    func testTheFocusedNodesSelectionIsCutAsTheTextCutsIt() {
        let walked = walk(Fake(TreeNode(role: "AXWindow", title: "notes.txt", frame: frame)))
        let cut = WindowText.text(walked.lines, selection: "milk and eggs", maxScalars: 38)
        XCTAssertEqual(nodes(walked, focused: 0, selection: cut.selection)[0]["selection"] as? String, "milk")
        let whole = WindowText.text(walked.lines, selection: "milk\neggs", maxScalars: 100)
        XCTAssertEqual(nodes(walked, focused: 0, selection: whole.selection)[0]["selection"] as? String, "milk\neggs")
        let none = WindowText.text(walked.lines, selection: "milk", maxScalars: 34)
        XCTAssertTrue(nodes(walked, focused: 0, selection: none.selection)[0]["selection"] is NSNull)
        let long = String(repeating: "s", count: 3000)
        let focusedLevel = WindowText.text(walked.lines, selection: long, maxScalars: C12Ops.Limits.axWindowTextFocusedMaxScalars)
        let sent = nodes(walked, focused: 0, selection: focusedLevel.selection)[0]["selection"] as? String
        XCTAssertEqual(sent?.unicodeScalars.count, C12Ops.Limits.axWindowTextFocusedMaxScalars - "0 window notes.txt\nselected text: ".count)
        // A line break takes two scalars as the text writes it; no escape is split.
        for (source, room, text, selection) in [("a\nb", 3, "a\\n", "a\n"), ("a\nb", 2, "a", "a"), ("a\nb", 4, "a\\nb", "a\nb"),
                                                ("a\r\nb", 3, "a\\n", "a\r\n")] {
            let multiline = WindowText.text(walked.lines, selection: source, maxScalars: 34 + room)
            XCTAssertEqual(multiline.text, "0 window notes.txt\nselected text: " + text, "room \(room)")
            XCTAssertEqual(nodes(walked, focused: 0, selection: multiline.selection)[0]["selection"] as? String, selection, "room \(room)")
            XCTAssertEqual(multiline.cut, room < 4, "room \(room)")
        }
    }

    /// An empty title gives way to the description, as on the numbered line.
    func testANodesLabelIsItsFirstNonEmptyName() {
        let walked = walk(Fake(TreeNode(role: "AXWindow", title: "notes.txt", frame: frame), [
            Fake(TreeNode(role: "AXButton", title: "", description: "Close", frame: CGRect(x: 210, y: 130, width: 20, height: 20))),
        ]))
        XCTAssertEqual(walked.lines.map(\.text), ["0 window notes.txt", "\t1 button Close"])
        XCTAssertEqual(nodes(walked)[1]["label"] as? String, "Close")
    }

    /// A focused read whose reads timed out (the window's frame, the focus, the focused control) answers no line.
    func testAFocusedReadThatTimedOutGivesNoLine() {
        let fresh = AXReader(pid: 999_999, limit: AX.text), window = AXUIElementCreateApplication(999_999)
        XCTAssertEqual(WindowText.focusedLine(nil, in: window, frame: frame, reader: fresh, maxScalars: 2000)?.walk.lines.count, 0)
        let timedOut = AXReader(pid: 999_999, limit: AX.text)
        timedOut.note(.cannotComplete)
        XCTAssertNil(WindowText.focusedLine(nil, in: window, frame: frame, reader: timedOut, maxScalars: 2000))
    }

    /// A focused read with no line is truncated, not a complete empty read, when an AX error may have hidden the focus.
    func testAFocusedReadAfterAnAXErrorIsNotComplete() {
        let window = AXUIElementCreateApplication(999_999)
        let fresh = AXReader(pid: 999_999, limit: AX.text)
        XCTAssertEqual(WindowText.focusedLine(nil, in: window, frame: frame, reader: fresh, maxScalars: 2000)?.uncertain, false)
        let failed = AXReader(pid: 999_999, limit: AX.text)
        failed.note(.failure)
        let line = WindowText.focusedLine(nil, in: window, frame: frame, reader: failed, maxScalars: 2000)
        XCTAssertEqual(line?.walk.lines.count, 0)
        XCTAssertEqual(line?.uncertain, true, "a focused read after an AX error was not uncertain")
        XCTAssertEqual(WindowText.reasons([], kept: [], selectionCut: false, selectionTimedOut: false, unreadable: true),
                       ["ax_unreadable_nodes_or_text"])
        XCTAssertEqual(WindowText.reasons([], kept: [], selectionCut: false, selectionTimedOut: false, unreadable: false), [])
    }

    /// The selection is read only while the focused control is readable and no password control, checked before and after.
    func testTheSelectionIsWithheldWhenTheFocusIsOrTurnsIntoAPasswordControl() {
        func selection(_ checks: [Bool]) -> (text: String?, read: Bool) {
            var left = checks, read = false
            let text = WindowText.selection(readable: { left.removeFirst() }, read: { read = true; return "milk" })
            return (text, read)
        }
        XCTAssertEqual(selection([true, true]).text, "milk")
        XCTAssertNil(selection([true, false]).text, "a focus that became a password control during the read gave its selection")
        let before = selection([false])
        XCTAssertNil(before.text)
        XCTAssertFalse(before.read, "a password control's selection was read")
    }

    /// A focused input inside a password control, or one whose parents do not answer, is not one the walk reaches.
    func testAFocusUnderAPasswordControlIsNotReached() {
        let parents = ["input": "field", "field": "group", "group": "window", "lone": "gone"]
        let kept = { (name: String) in name != "field" && name != "gone" }
        XCTAssertTrue(WindowText.reached("field", from: "window", parent: { parents[$0] }, kept: kept))
        XCTAssertFalse(WindowText.reached("input", from: "window", parent: { parents[$0] }, kept: kept), "the password field's input was reached")
        XCTAssertFalse(WindowText.reached("group", from: "elsewhere", parent: { parents[$0] }, kept: kept))
        XCTAssertFalse(WindowText.reached("lone", from: "window", parent: { parents[$0] }, kept: kept))
    }

    /// At the focused level, a control whose read had an AX error that may hide a password control gives no line, so its
    /// selection is not read.
    func testAFocusWhoseReadFailedWhereItCouldHideAPasswordControlIsNotKept() {
        let field = TreeNode(role: "AXTextField", title: "Name", frame: CGRect(x: 220, y: 400, width: 100, height: 20))
        XCTAssertNil(WindowText.kept((node: field, children: [Int]()), failed: true, in: frame),
                     "a text field whose read failed was kept as the focused line")
        XCTAssertEqual(WindowText.kept((node: field, children: [Int]()), failed: false, in: frame).map { "\($0)" }, "\(field)")
        let secure = TreeNode(role: "AXTextField", subrole: "AXSecureTextField", frame: field.frame)
        XCTAssertNil(WindowText.kept((node: secure, children: [Int]()), failed: false, in: frame))
        let outside = TreeNode(role: "AXButton", title: "OK", frame: CGRect(x: 2000, y: 2000, width: 50, height: 20))
        XCTAssertNil(WindowText.kept((node: outside, children: [Int]()), failed: false, in: frame))
    }

    /// A window-level walk that left out a subtree after an AX error is truncated with what it could not read.
    func testAWalkThatLeftOutASubtreeAfterAnAXErrorIsTruncated() {
        let whole = WindowTree.outline(AXUIElementCreateApplication(999_999), read: { _ in (TreeNode(role: "AXWindow", title: "notes.txt"), []) },
                                       focus: { _ in false }, pointer: { _ in false }, maxLines: 800, maxScalars: 32000, text: WindowText.lineText,
                                       stop: { false })
        let unsure = WindowText.coverage(Control.Walked(tree: whole, uncertain: true))
        XCTAssertTrue(unsure.truncated, "a walk that left out a subtree after an AX error was complete")
        XCTAssertEqual(unsure.reasons, ["ax_unreadable_nodes_or_text"])
        var cut = whole
        cut.truncated = true
        for (walked, truncated, reasons) in [(Control.Walked(tree: whole), false, [String]()),
                                             (Control.Walked(tree: whole, secure: true), false, []),
                                             (Control.Walked(tree: whole, skipped: true), true, ["ax_time_slice"]),
                                             (Control.Walked(tree: cut), true, ["char_budget"]),
                                             (Control.Walked(tree: cut, stopped: true), true, ["ax_time_slice"])] {
            XCTAssertEqual(WindowText.coverage(walked).truncated, truncated)
            XCTAssertEqual(WindowText.coverage(walked).reasons, reasons)
        }
    }

    func testCoverageIsCompleteOrTruncatedAndCountsWhatWasSent() {
        let lines = walk(Fake(TreeNode(role: "AXWindow", title: "notes.txt", frame: frame))).lines
        let nodes = WindowText.nodes(lines, [TreeNode(role: "AXWindow", title: "notes.txt")], focused: nil, selection: nil)
        let whole = WindowText.answer(matched: true, text: "0 window notes.txt", nodes: nodes, truncated: false, reasons: [],
                                      scope: "visible_window")
        let coverage = whole["coverage"] as? [String: Any]
        XCTAssertEqual(coverage?["status"] as? String, "complete")
        XCTAssertEqual(coverage?["scope"] as? String, "visible_window")
        XCTAssertEqual(coverage?["captured_nodes"] as? Int, 1)
        XCTAssertEqual(coverage?["captured_chars"] as? Int, 18)
        XCTAssertNil(coverage?["next_cursor"])
        XCTAssertTrue((whole["snapshot_id"] as? String)?.hasPrefix("s-") == true)
        let cut = WindowText.answer(matched: true, text: "", nodes: [], truncated: true, reasons: ["char_budget"], scope: "visible_window")
        XCTAssertEqual((cut["coverage"] as? [String: Any])?["status"] as? String, "truncated")
        XCTAssertEqual((cut["coverage"] as? [String: Any])?["reasons"] as? [String], ["char_budget"])
        XCTAssertNotEqual(cut["snapshot_id"] as? String, whole["snapshot_id"] as? String)
    }
}
