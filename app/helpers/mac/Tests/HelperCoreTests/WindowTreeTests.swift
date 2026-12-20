// ax.window_tree's text through control.observe's walk: its lines, the bare containers, the visible ranges, the password
// controls, the budgets and the diff against a kept version.
import ApplicationServices
@testable import HelperCore
import XCTest

/// A node of a made-up window, walked the way the AX reader walks one.
private final class FakeNode {
    let node: TreeNode
    let children: [FakeNode]

    init(_ node: TreeNode, _ children: [FakeNode] = []) {
        self.node = node
        self.children = children
    }
}

final class WindowTreeTests: XCTestCase {
    private func walk(_ root: FakeNode, maxLines: Int = C12Ops.Limits.axWindowTreeMaxLines,
                      maxScalars: Int = C12Ops.Limits.axWindowTreeMaxScalars, stop: @escaping () -> Bool = { false })
        -> TreeWalk<FakeNode> {
        WindowTree.outline(root, read: { Control.keeps($0.node, in: nil) ? ($0.node, $0.children) : nil }, focus: { _ in false },
                           pointer: { _ in false }, maxLines: maxLines, maxScalars: maxScalars, text: TreeText(), stop: stop)
    }


    private func window(_ children: [FakeNode]) -> FakeNode { FakeNode(TreeNode(role: "AXWindow", title: "notes.txt"), children) }

    func testTextOptionsLeaveOutOrCutNamesAndValues() {
        let node = TreeNode(role: "AXCheckBox", title: "Bold", description: "Make bold", value: "10", selected: true)
        XCTAssertEqual(WindowTree.describe(node, text: TreeText(names: false)).head, "check box")
        XCTAssertEqual(WindowTree.describe(node, text: TreeText(names: false)).tail, " (selected)")
        let cut = WindowTree.describe(node, text: TreeText(names: true, titleScalars: 2, valueScalars: 1))
        XCTAssertEqual(cut.head + cut.tail, "check box Bo, Value: 1, Description: Ma (selected)")
    }

    /// control.observe reads no value without text and of a text area only what is on screen; ax.window_tree reads values whole.
    func testValuesAreReadAsAsked() throws {
        var range = CFRange(location: 120, length: 5)
        let onScreen = try XCTUnwrap(AXValueCreate(.cfRange, &range))
        var asked: [String] = []
        var shown: CFTypeRef? = onScreen
        func value(_ role: String, _ values: TreeValues) -> String? {
            asked = []
            return WindowTree.value(role: role, values: values, read: { name in
                asked.append(name)
                return name == kAXVisibleCharacterRangeAttribute ? shown : "the whole document" as CFString
            }, ranged: { name, parameter in
                asked.append(name)
                var r = CFRange()
                guard AXValueGetValue(parameter as! AXValue, .cfRange, &r) else { return nil }
                return "\(r.location)+\(r.length)" as CFString
            }).text
        }
        XCTAssertNil(value("AXTextArea", .unread))
        XCTAssertNil(value("AXStaticText", .unread))
        XCTAssertEqual(asked, [], "a value read without text")
        XCTAssertEqual(value("AXTextArea", .visible), "120+5")
        XCTAssertEqual(asked, [kAXVisibleCharacterRangeAttribute, kAXStringForRangeParameterizedAttribute], "a text area's whole value read")
        XCTAssertEqual(value("AXTextField", .visible), "the whole document")
        shown = nil
        XCTAssertNil(value("AXTextArea", .visible), "a text area without a visible range")
        XCTAssertEqual(asked, [kAXVisibleCharacterRangeAttribute])
        XCTAssertEqual(value("AXTextArea", .whole), "the whole document")
    }

    func testATreeWithATextAreaReadOnlyOnScreenIsTruncated() {
        var partial = TreeNode(role: "AXTextArea", value: "on screen")
        partial.partial = true
        let whole = walk(window([FakeNode(TreeNode(role: "AXTextArea", value: "all"))]))
        XCTAssertFalse(WindowTree.truncated(whole, skipped: false))
        let walked = walk(window([FakeNode(partial)]))
        XCTAssertFalse(walked.truncated)
        XCTAssertTrue(WindowTree.truncated(walked, skipped: false), "the text area's text off screen was not read")
    }

    func testPasswordControlsAreLeftOutWithWhatIsUnderThem() {
        let walked = walk(window([FakeNode(TreeNode(role: "AXTextField", subrole: "AXSecureTextField", value: "hunter2"),
                                           [FakeNode(TreeNode(role: "AXStaticText", value: "hunter2"))]),
                                  FakeNode(TreeNode(role: "AXTextField", title: "Password", value: "hunter2")),
                                  FakeNode(TreeNode(role: "AXTextField", title: "Name", value: "Ada"))]))
        XCTAssertEqual(walked.lines.map(\.text), ["0 window notes.txt", "\t1 text field Name, Value: Ada"])
    }

    func testTheLineScalarAndTimeLimitsTruncate() {
        let root = window([FakeNode(TreeNode(role: "AXButton", title: "A")), FakeNode(TreeNode(role: "AXButton", title: "B"))])
        let lines = walk(root, maxLines: 2)
        XCTAssertEqual(lines.lines.map(\.text), ["0 window notes.txt", "\t1 button A"])
        XCTAssertTrue(lines.truncated)
        XCTAssertFalse(walk(root, maxLines: 3).truncated)
        let scalars = walk(root, maxScalars: "0 window notes.txt\n\t1 button A\n".unicodeScalars.count)
        XCTAssertEqual(scalars.lines.count, 2)
        XCTAssertTrue(scalars.truncated)
        var reads = 0
        let timed = WindowTree.outline(root, read: { reads += 1; return ($0.node, $0.children) }, focus: { _ in false },
                                       pointer: { _ in false }, maxLines: 800, maxScalars: 32000, text: TreeText(), stop: { reads >= 1 })
        XCTAssertEqual(timed.lines.count, 1)
        XCTAssertTrue(timed.truncated)
    }

    func testAnUnknownPreviousOrOneOfAnotherWindowIsAFullTree() {
        let lines = walk(window([])).lines
        XCTAssertEqual(WindowTree.answer(lines: lines, truncated: false, secure: false, window: "w1", previous: "t-unknown")["mode"] as? String,
                       "full")
        let other = WindowTree.answer(lines: lines, truncated: false, secure: false, window: "w2", previous: nil)
        let switched = WindowTree.answer(lines: lines, truncated: false, secure: false, window: "w1", previous: other["tree_id"] as? String)
        XCTAssertEqual(switched["mode"] as? String, "full")
        XCTAssertEqual(switched["text"] as? String, "0 window notes.txt")
    }

    func testATruncatedTreeAgainstAWholeOneIsAFullTreeWithoutMinusLines() {
        let root = window([FakeNode(TreeNode(role: "AXButton", title: "A")), FakeNode(TreeNode(role: "AXButton", title: "B"))])
        let whole = walk(root), cut = walk(root, maxLines: 2)
        let first = WindowTree.answer(lines: whole.lines, truncated: whole.truncated, secure: false, window: "cut", previous: nil)
        let next = WindowTree.answer(lines: cut.lines, truncated: cut.truncated, secure: false, window: "cut",
                                     previous: first["tree_id"] as? String)
        XCTAssertEqual(next["mode"] as? String, "full")
        XCTAssertEqual(next["text"] as? String, "0 window notes.txt\n\t1 button A")
        XCTAssertEqual(next["truncated"] as? Bool, true)
    }
}
