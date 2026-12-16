// ax.window_text's answer from the walk control.observe uses: its nodes, one per numbered line with its parent, the
// selection as the text's last line, the password controls left out and the coverage.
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

    func testNodesAreTheNumberedLinesWithTheLineTheyAreUnderAsParent() {
        let root = Fake(TreeNode(role: "AXWindow", title: "notes.txt", frame: frame), [
            Fake(TreeNode(role: "AXList", description: "files"), (0..<31).map { k in
                Fake(TreeNode(role: "AXRow"), [Fake(TreeNode(role: "AXStaticText", value: "file \(k)"))])
            }),
            Fake(TreeNode(role: "AXTextField", title: "Search", value: String(repeating: "v", count: 7000),
                          frame: CGRect(x: 210, y: 130, width: 60, height: 20))),
        ])
        let walked = walk(root, maxLines: 60)
        XCTAssertTrue(walked.lines.contains { $0.id == nil }, "a run of rows is left out")
        let got = nodes(walked, focused: walked.nodes.count - 1, selection: "milk")
        XCTAssertEqual(got.count, walked.nodes.count)
        XCTAssertEqual(got.map { $0["id"] as? Int }, Array(0..<walked.nodes.count))
        XCTAssertEqual(got[0]["parent"] as? Int, -1)
        XCTAssertEqual(got[1]["parent"] as? Int, 0)
        XCTAssertEqual(got[1]["label"] as? String, "files")
        XCTAssertEqual(got[2]["role"] as? String, "AXRow")
        XCTAssertEqual(got[2]["parent"] as? Int, 1)
        XCTAssertEqual(got[3]["parent"] as? Int, 2)
        XCTAssertEqual(got[3]["value"] as? String, "file 0")
        let last = got[got.count - 1]
        XCTAssertEqual(last["parent"] as? Int, 0, "the line after a left-out run is still under the window")
        XCTAssertEqual(last["label"] as? String, "Search")
        XCTAssertEqual((last["value"] as? String)?.count, 6000, "a value is cut as its line cuts it")
        XCTAssertEqual(last["selection"] as? String, "milk", "the focused line carries the selection")
        XCTAssertTrue(got[0]["selection"] is NSNull)
        XCTAssertEqual((last["bounds"] as? [String: Any])?["x"] as? Double, 210)
        XCTAssertTrue(got[1]["bounds"] is NSNull)
    }

    func testTheSelectionIsTheLastLineCutToTheScalarsLeft() {
        let lines = walk(Fake(TreeNode(role: "AXWindow", title: "notes.txt", frame: frame))).lines
        XCTAssertEqual(WindowText.text(lines, selection: nil, maxScalars: 100).text, "0 window notes.txt")
        XCTAssertEqual(WindowText.text(lines, selection: "", maxScalars: 100).text, "0 window notes.txt")
        let whole = WindowText.text(lines, selection: "milk\neggs", maxScalars: 100)
        XCTAssertEqual(whole.text, "0 window notes.txt\nselected text: milk\\neggs")
        XCTAssertFalse(whole.cut)
        let cut = WindowText.text(lines, selection: "milk and eggs", maxScalars: 38)
        XCTAssertEqual(cut.text, "0 window notes.txt\nselected text: milk")
        XCTAssertEqual(cut.text.unicodeScalars.count, 38)
        XCTAssertTrue(cut.cut)
        let none = WindowText.text(lines, selection: "milk", maxScalars: 34)
        XCTAssertEqual(none.text, "0 window notes.txt")
        XCTAssertTrue(none.cut)
        XCTAssertEqual(WindowText.text([], selection: "milk", maxScalars: 100).text, "selected text: milk")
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
    }

    /// A value cut to the line's scalars, a text area of which only the visible text was read and a selection read that
    /// timed out each make the read truncated.
    func testWhatTheLinesLeaveOutIsAReason() {
        let limit = C12Ops.Limits.axWindowTextValueScalars
        XCTAssertEqual(WindowText.reasons([], kept: [TreeNode(role: "AXTextArea", value: String(repeating: "v", count: limit))],
                                          selectionCut: false, selectionTimedOut: false), [])
        XCTAssertEqual(WindowText.reasons([], kept: [TreeNode(role: "AXTextArea", value: String(repeating: "v", count: limit + 1))],
                                          selectionCut: false, selectionTimedOut: false), ["char_budget"])
        XCTAssertEqual(WindowText.reasons(["char_budget"], kept: [TreeNode(role: "AXTextArea", value: String(repeating: "v", count: 10_000))],
                                          selectionCut: true, selectionTimedOut: false), ["char_budget"])
        XCTAssertEqual(WindowText.reasons([], kept: [TreeNode(role: "AXTextArea", value: "on screen", partial: true)],
                                          selectionCut: false, selectionTimedOut: false), ["ax_unreadable_nodes_or_text"])
        XCTAssertEqual(WindowText.reasons([], kept: [], selectionCut: false, selectionTimedOut: true), ["ax_time_slice"])
        XCTAssertEqual(WindowText.reasons(["ax_time_slice"], kept: [], selectionCut: false, selectionTimedOut: true), ["ax_time_slice"])
    }

    /// A focused read whose reads timed out (the window's frame, the focus, the focused control) answers no line.
    func testAFocusedReadThatTimedOutGivesNoLine() {
        let fresh = AXReader(pid: 999_999, limit: AX.text)
        XCTAssertEqual(WindowText.focusedLine(nil, in: frame, reader: fresh, maxScalars: 2000)?.lines.count, 0)
        let timedOut = AXReader(pid: 999_999, limit: AX.text)
        timedOut.note(.cannotComplete)
        XCTAssertNil(WindowText.focusedLine(nil, in: frame, reader: timedOut, maxScalars: 2000))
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

    /// A read walks with `control.observe`'s budget, not a shorter one of its own: launchd is no young app.
    func testAReadWalksWithControlObserveBudget() {
        XCTAssertEqual(WindowText.deadline(pid: 1).timeIntervalSinceNow, Control.walkSeconds, accuracy: 0.05)
        XCTAssertEqual(Control.walkDeadline(young: true).timeIntervalSinceNow, Control.walkSeconds + TimeInterval(Control.youngWait),
                       accuracy: 0.05)
    }
}
