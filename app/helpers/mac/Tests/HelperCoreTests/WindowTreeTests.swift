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

    /// An outline may fall back to the visible range, but it must not claim to contain the whole document.
    func testRequestedTextAndVisibleRangeFallback() throws {
        var range = CFRange(location: 120, length: 5)
        let onScreen = try XCTUnwrap(AXValueCreate(.cfRange, &range))
        var shown: CFTypeRef? = onScreen, document: CFTypeRef? = "the whole document" as CFString
        var asked: Set<String> = []
        func value(_ role: String, _ values: TreeValues) -> (text: String?, partial: Bool) {
            asked = []
            return WindowTree.value(role: role, values: values, read: { name in
                asked.insert(name)
                return name == kAXVisibleCharacterRangeAttribute ? shown : document
            }, ranged: { name, parameter in
                asked.insert(name)
                var r = CFRange()
                guard AXValueGetValue(parameter as! AXValue, .cfRange, &r) else { return nil }
                return "\(r.location)+\(r.length)" as CFString
            })
        }
        for role in ["AXTextArea", "AXStaticText"] {
            XCTAssertNil(value(role, .unread).text)
            XCTAssertTrue(asked.isEmpty)
        }
        XCTAssertEqual(value("AXTextArea", .visible).text, "120+5")
        XCTAssertEqual(asked, [kAXVisibleCharacterRangeAttribute, kAXStringForRangeParameterizedAttribute])
        XCTAssertEqual(value("AXTextField", .visible).text, "the whole document")
        shown = nil
        XCTAssertNil(value("AXTextArea", .visible).text)
        XCTAssertEqual(asked, [kAXVisibleCharacterRangeAttribute])
        shown = onScreen
        for partial in [false, true] {
            if partial { document = nil }
            var node = TreeNode(role: "AXTextArea")
            (node.value, node.partial) = value(node.role, .whole)
            XCTAssertEqual(node.value, partial ? "120+5" : "the whole document")
            let outline = walk(window([FakeNode(node)]))
            XCTAssertFalse(outline.truncated)
            XCTAssertEqual(WindowTree.truncated(outline, skipped: false), partial)
        }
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
