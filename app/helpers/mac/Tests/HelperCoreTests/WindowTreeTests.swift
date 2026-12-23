// ax.window_tree and ax.window_text: what the walk leaves out or claims to have read whole.
import ApplicationServices
@testable import HelperCore
import XCTest

final class WindowTreeTests: XCTestCase {
    /// Only the asked text is read, and an outline that fell back to the visible range does not claim the whole document.
    func testRequestedTextAndVisibleRangeFallback() throws {
        var range = CFRange(location: 120, length: 5)
        let onScreen = try XCTUnwrap(AXValueCreate(.cfRange, &range))
        func value(_ values: TreeValues, document: String?) -> (text: String?, partial: Bool, asked: Set<String>) {
            var asked: Set<String> = []
            let got = WindowTree.value(role: "AXTextArea", values: values, read: { name in
                asked.insert(name)
                return name == kAXVisibleCharacterRangeAttribute ? onScreen : document.map { $0 as CFString }
            }, ranged: { _, _ in "on screen" as CFString })
            return (got.text, got.partial, asked)
        }
        XCTAssertEqual(value(.unread, document: "whole").asked, [])
        XCTAssertEqual(value(.visible, document: "whole").asked, [kAXVisibleCharacterRangeAttribute], "the text off the screen was read")
        XCTAssertEqual(value(.whole, document: "whole").text, "whole")
        let partial = value(.whole, document: nil)
        XCTAssertEqual(partial.text, "on screen")
        XCTAssertTrue(partial.partial)
        let tree = TreeWalk(nodes: [(AXUIElementCreateApplication(1), TreeNode(role: "AXTextArea", partial: true))])
        XCTAssertEqual(WindowTree.answer(Control.Walked(tree: tree), window: "part", previous: nil)["truncated"] as? Bool, true)
    }

    /// The line and scalar limits and the time cut a window's tree, which then says so.
    func testTheLimitsTruncate() {
        func walk(maxLines: Int = 800, maxScalars: Int = 32000, reads: Int = .max) -> TreeWalk<Int> {
            var left = reads
            return WindowTree.outline(0, read: { id in
                left -= 1
                return (TreeNode(role: id == 0 ? "AXWindow" : "AXButton", title: "B\(id)"), id == 0 ? [1, 2] : [])
            }, focus: { _ in false }, pointer: { _ in false }, maxLines: maxLines, maxScalars: maxScalars, text: TreeText(), stop: { left <= 0 })
        }
        XCTAssertEqual(walk().lines.map(\.text), ["0 window B0", "\t1 button B1", "\t2 button B2"])
        XCTAssertFalse(walk().truncated)
        for cut in [walk(maxLines: 2), walk(maxScalars: 30), walk(reads: 2)] {
            XCTAssertEqual(cut.lines.map(\.text), ["0 window B0", "\t1 button B1"])
            XCTAssertTrue(cut.truncated)
        }
    }

    /// Lines a limit or an AX error kept out of a walk were not removed from the window.
    func testOnlyAWholeTreeOfTheSameWindowIsADiff() {
        let window = TreeLine(depth: 0, id: 0, head: "window notes.txt", tail: ""), a = TreeLine(depth: 1, id: 1, head: "button A", tail: "")
        func answer(_ walked: Control.Walked, window: String = "same", previous: String? = nil) -> [String: Any] {
            WindowTree.answer(walked, window: window, previous: previous)
        }
        let first = answer(Control.Walked(tree: TreeWalk(lines: [window, a])))["tree_id"] as? String
        let whole = Control.Walked(tree: TreeWalk(lines: [window]))
        XCTAssertEqual(answer(whole, previous: first)["text"] as? String, "-\t1 button A")
        for (walked, name) in [(Control.Walked(tree: TreeWalk(lines: [window], truncated: true)), "same"),
                               (Control.Walked(tree: TreeWalk(lines: [window]), uncertain: true), "same"), (whole, "other")] {
            XCTAssertEqual(answer(walked, window: name, previous: first)["mode"] as? String, "full")
        }
    }

    /// `WindowTree.node` over scripted batched reads, one answer per read in turn (a missing attribute is nil), each with
    /// whether an item of it failed; and the attributes whose values it asked for.
    private func node(_ reads: [([String: CFTypeRef], failed: Bool)])
        -> (got: (node: TreeNode, children: [AXUIElement])?, uncertain: Bool, asked: [String]) {
        var left = reads, asked: [String] = []
        let read = WindowTree.node(read: { names in
            let (answer, failed) = left.removeFirst()
            return (names.map { answer[$0] }, failed)
        }, values: .whole, value: { name in
            asked.append(name)
            return "hunter2" as CFString
        }, ranged: { _, _ in nil })
        return (read.got, read.uncertain, asked)
    }

    /// A first read that named a password control, with an error elsewhere, keeps it so when the read again of the roles and
    /// names comes back without the subrole; a plain field read again without an error is read.
    func testAPasswordControlTheFirstReadNamedStaysOneWhenTheReadAgainLosesItsSubrole() {
        let field: [String: CFTypeRef] = [kAXRoleAttribute: "AXTextField" as CFString, kAXTitleAttribute: "Name" as CFString]
        var secret = field
        secret[kAXSubroleAttribute] = "AXSecureTextField" as CFString
        let lost = node([(secret, true), (field, false), ([:], false)])
        XCTAssertEqual(lost.asked, [], "the value of a field the first read named a password control was read")
        XCTAssertNotEqual(lost.got?.node.secure, false, "a field the first read named a password control was kept as a plain one")
        let plain = node([(field, true), (field, false), ([:], false)])
        XCTAssertEqual(plain.got?.node.value, "hunter2", "a plain field read again without an error was not read")
    }

    /// An element with children whose role does not come back may hide a password control below it: its read is one an AX
    /// error may have cut. A role-less element with no children is only left out, and a container with a role is kept.
    func testAContainerWhoseRoleDoesNotComeBackMayHideAPasswordControl() {
        let children = [AXUIElementCreateApplication(1)] as CFArray
        let roleless = node([([kAXChildrenAttribute: children], false)])
        XCTAssertNil(roleless.got)
        XCTAssertTrue(roleless.uncertain, "a role-less container was left out as if nothing could be under it")
        XCTAssertFalse(node([([:], false)]).uncertain, "a role-less element with nothing under it made the walk uncertain")
    }

    /// A read of an element after the walk's deadline gets no attribute and no AX error: it may have hidden a password control.
    func testAnElementReadAfterTheDeadlineMayHideAPasswordControl() {
        let reader = AXReader(pid: 999_999, limit: AX.text, deadline: Date(timeIntervalSinceNow: -1))
        let read = WindowTree.node(AXUIElementCreateApplication(999_999), reader, values: .whole)
        XCTAssertNil(read.got)
        XCTAssertTrue(read.uncertain, "an element read after the deadline was left out as if nothing could be under it")
    }

    /// The selection is read only while the focused control is no password control, checked before and after.
    func testTheSelectionIsWithheldWhenTheFocusIsOrTurnsIntoAPasswordControl() {
        func selection(_ checks: [Bool]) -> (text: String?, read: Bool) {
            var left = checks, read = false
            let text = WindowText.selection(readable: { left.removeFirst() }, read: { read = true; return "milk" })
            return (text, read)
        }
        XCTAssertEqual(selection([true, true]).text, "milk")
        XCTAssertNil(selection([true, false]).text)
        XCTAssertFalse(selection([false]).read, "a password control's selection was read")
    }

    /// The shell judges by them whether a window shows more than text: a container's label is no text on screen.
    func testTheTextRectsAreTheLabelledLeavesOnly() {
        func rect(_ x: CGFloat) -> CGRect { CGRect(x: x, y: 0, width: 10, height: 10) }
        let nodes = [TreeNode(role: "AXWindow", title: "notes", frame: rect(0)), TreeNode(role: "AXStaticText", value: "milk", frame: rect(1)),
                     TreeNode(role: "AXImage", title: " ", frame: rect(2)), TreeNode(role: "AXButton", description: "Send", frame: rect(3)),
                     TreeNode(role: "AXButton", title: "no frame")]
        let lines = nodes.indices.map { TreeLine(depth: $0 == 0 ? 0 : 1, id: $0, head: "", tail: "") }
        XCTAssertEqual(WindowText.textRects(lines, nodes), [rect(1), rect(3)])
        XCTAssertNil(WindowText.textRects([lines[4]], nodes))
    }

    /// A focused input inside a password control, or one whose parents do not answer, is not one the walk reaches.
    func testAFocusUnderAPasswordControlIsNotReached() {
        let parents = ["input": "field", "field": "group", "group": "window"], kept = { (name: String) in name != "field" }
        XCTAssertTrue(WindowText.reached("field", from: "window", parent: { parents[$0] }, kept: kept))
        XCTAssertFalse(WindowText.reached("input", from: "window", parent: { parents[$0] }, kept: kept), "the password field's input was reached")
        XCTAssertFalse(WindowText.reached("group", from: "elsewhere", parent: { parents[$0] }, kept: kept))
    }
}
