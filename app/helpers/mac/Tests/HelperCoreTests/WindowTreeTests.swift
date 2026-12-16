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

    private func text(_ root: FakeNode) -> String { walk(root).lines.map(\.text).joined(separator: "\n") }

    private func window(_ children: [FakeNode]) -> FakeNode { FakeNode(TreeNode(role: "AXWindow", title: "notes.txt"), children) }

    func testFullTreeLinesCarryDepthNumberRoleTitleValueDescriptionAndStates() {
        let root = window([
            FakeNode(TreeNode(role: "AXButton", title: "Save", value: "never shown", disabled: true)),
            FakeNode(TreeNode(role: "AXTextArea", description: "editor", value: "Shopping list\nmilk")),
            FakeNode(TreeNode(role: "AXStaticText", value: "Total")),
            FakeNode(TreeNode(role: "AXCheckBox", title: "Bold", description: "Make bold", value: "1")),
            FakeNode(TreeNode(role: "AXOutline"), [
                FakeNode(TreeNode(role: "AXRow", selected: true, expanded: false), [FakeNode(TreeNode(role: "AXStaticText", value: "Inbox"))]),
                FakeNode(TreeNode(role: "AXRow", expanded: true)),
            ]),
        ])
        XCTAssertEqual(text(root), """
            0 window notes.txt
            \t1 button Save (disabled)
            \t2 text area editor, Value: Shopping list\\nmilk
            \t3 static text, Value: Total
            \t4 check box Bold, Value: 1, Description: Make bold
            \t5 outline
            \t\t6 row (selected) (collapsed)
            \t\t\t7 static text, Value: Inbox
            \t\t8 row (expanded)
            """)
    }

    func testAValueIsCutTo500Scalars() {
        let long = String(repeating: "字", count: 600)
        let line = walk(window([FakeNode(TreeNode(role: "AXTextField", title: String(repeating: "t", count: 600), value: long))])).lines[1].text
        XCTAssertEqual(line, "\t1 text field " + String(repeating: "t", count: 600) + ", Value: " + String(repeating: "字", count: 500),
                       "the title is whole")
    }

    func testTextOptionsLeaveOutOrCutNamesAndValues() {
        let node = TreeNode(role: "AXCheckBox", title: "Bold", description: "Make bold", value: "10", selected: true)
        XCTAssertEqual(WindowTree.describe(node, text: TreeText(names: false)).head, "check box")
        XCTAssertEqual(WindowTree.describe(node, text: TreeText(names: false)).tail, " (selected)")
        let cut = WindowTree.describe(node, text: TreeText(names: true, titleScalars: 2, valueScalars: 1))
        XCTAssertEqual(cut.head + cut.tail, "check box Bo, Value: 1, Description: Ma (selected)")
    }

    func testRoleNamesDropTheAXPrefixAndSplitTheWords() {
        XCTAssertEqual(WindowTree.roleName("AXStaticText"), "static text")
        XCTAssertEqual(WindowTree.roleName("AXButton"), "button")
        XCTAssertEqual(WindowTree.roleName("AXMenuBarItem"), "menu bar item")
        XCTAssertEqual(WindowTree.roleName("AXWebArea"), "web area")
    }

    func testBareContainersGiveTheirPlaceToTheirChildren() {
        let root = window([
            FakeNode(TreeNode(role: "AXGroup"), [FakeNode(TreeNode(role: "AXUnknown"), [FakeNode(TreeNode(role: "AXButton", title: "OK"))])]),
            FakeNode(TreeNode(role: "AXGroup", title: "Tools"), [FakeNode(TreeNode(role: "AXButton", title: "A"))]),
            FakeNode(TreeNode(role: "AXLayoutArea"), [FakeNode(TreeNode(role: "AXButton", title: "B")),
                                                       FakeNode(TreeNode(role: "AXButton", title: "C"))]),
            FakeNode(TreeNode(role: "AXToolbar")),
        ])
        XCTAssertEqual(text(root), """
            0 window notes.txt
            \t1 button OK
            \t2 group Tools
            \t\t3 button A
            \t4 button B
            \t5 button C
            \t6 toolbar
            """)
    }

    func testATextRepeatingTheNameOfTheButtonItIsUnderGivesNoLine() {
        let root = window([FakeNode(TreeNode(role: "AXButton", title: "Send", actions: ["AXPress"]),
                                    [FakeNode(TreeNode(role: "AXStaticText", value: "Send"))])])
        XCTAssertEqual(text(root), "0 window notes.txt\n\t1 button Send")
    }

    func testAContainerShowingPartOfItsItemsSaysWhichAndWalksOnlyThose() {
        XCTAssertEqual(WindowTree.range(first: 2, shown: 2, total: 10), TreeRange(first: 3, last: 4, total: 10))
        XCTAssertNil(WindowTree.range(first: 0, shown: 10, total: 10))
        XCTAssertNil(WindowTree.range(first: nil, shown: 0, total: 10))
        let list = FakeNode(TreeNode(role: "AXList", shown: TreeRange(first: 3, last: 4, total: 10)),
                            [FakeNode(TreeNode(role: "AXStaticText", value: "c")), FakeNode(TreeNode(role: "AXStaticText", value: "d"))])
        XCTAssertEqual(text(window([list])), """
            0 window notes.txt
            \t1 list (showing 3-4 of 10 items)
            \t\t2 static text, Value: c
            \t\t3 static text, Value: d
            """)
    }

    func testRowsAreWalkedOnlyWhenThereAreAny() {
        // Chromium's AXWebArea answers AXRows and AXVisibleRows with empty arrays beside its children.
        let web = WindowTree.items(rows: [Int](), visibleRows: [], children: [1, 2], visibleChildren: [1, 2])
        XCTAssertEqual(web.all, [1, 2])
        XCTAssertEqual(web.visible, [1, 2])
        let table = WindowTree.items(rows: [7, 8, 9], visibleRows: [8], children: [1], visibleChildren: nil)
        XCTAssertEqual(table.all, [7, 8, 9])
        XCTAssertEqual(table.visible, [8])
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

    /// A whole text area is read by its length first, then by its value; only its visible text is a partial read.
    func testAWholeTextAreaIsReadByItsLengthThenItsValueThenItsVisibleTextAsPartial() {
        var answers: [String: CFTypeRef] = [kAXNumberOfCharactersAttribute: 12 as NSNumber, kAXValueAttribute: "the value" as CFString,
                                            kAXVisibleTextAttribute: "on screen" as CFString]
        var ranges = true
        var asked: [String] = []
        func value() -> (text: String?, partial: Bool) {
            asked = []
            return WindowTree.value(role: "AXTextArea", values: .whole, read: { name in
                asked.append(name)
                return answers[name]
            }, ranged: { name, parameter in
                asked.append(name)
                var r = CFRange()
                guard ranges, AXValueGetValue(parameter as! AXValue, .cfRange, &r) else { return nil }
                return "\(r.location)+\(r.length)" as CFString
            })
        }
        var got = value()
        XCTAssertEqual(got.text, "0+12")
        XCTAssertFalse(got.partial)
        XCTAssertEqual(asked, [kAXNumberOfCharactersAttribute, kAXStringForRangeParameterizedAttribute])
        ranges = false
        got = value()
        XCTAssertEqual(got.text, "the value")
        XCTAssertFalse(got.partial)
        answers[kAXValueAttribute] = nil
        got = value()
        XCTAssertEqual(got.text, "on screen")
        XCTAssertTrue(got.partial, "only the visible text was read")
        XCTAssertEqual(asked, [kAXNumberOfCharactersAttribute, kAXStringForRangeParameterizedAttribute, kAXValueAttribute,
                               kAXVisibleTextAttribute])
        XCTAssertEqual(WindowTree.value(role: "AXTextField", values: .whole, read: { answers[$0] }, ranged: { _, _ in nil }).partial, false)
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

    func testTheSameTreeAgainIsNoChange() {
        let lines = walk(window([FakeNode(TreeNode(role: "AXButton", title: "A"))])).lines
        let first = WindowTree.answer(lines: lines, truncated: false, secure: false, window: "same", previous: nil)
        XCTAssertEqual(first["mode"] as? String, "full")
        XCTAssertEqual(first["text"] as? String, "0 window notes.txt\n\t1 button A")
        XCTAssertEqual(first["lines"] as? Int, 2)
        let again = WindowTree.answer(lines: lines, truncated: false, secure: false, window: "same", previous: first["tree_id"] as? String)
        XCTAssertEqual(again["mode"] as? String, "no_change")
        XCTAssertEqual(again["text"] as? String, "")
        XCTAssertNotEqual(again["tree_id"] as? String, first["tree_id"] as? String)
    }

    func testAChangedValueIsOneTildeLine() {
        let before = walk(window([FakeNode(TreeNode(role: "AXTextField", value: "milk")), FakeNode(TreeNode(role: "AXButton", title: "A"))]))
        let after = walk(window([FakeNode(TreeNode(role: "AXTextField", value: "eggs")), FakeNode(TreeNode(role: "AXButton", title: "A"))]))
        let first = WindowTree.answer(lines: before.lines, truncated: false, secure: false, window: "value", previous: nil)
        let next = WindowTree.answer(lines: after.lines, truncated: false, secure: false, window: "value", previous: first["tree_id"] as? String)
        XCTAssertEqual(next["mode"] as? String, "diff")
        XCTAssertEqual(next["text"] as? String, "~\t1 text field, Value: eggs")
    }

    func testAnAddedNodeIsOnePlusLineWhateverItShiftsTheNumbersOf() {
        let a = FakeNode(TreeNode(role: "AXButton", title: "A")), c = FakeNode(TreeNode(role: "AXButton", title: "C"))
        let before = walk(window([a, c])).lines
        let after = walk(window([a, FakeNode(TreeNode(role: "AXButton", title: "B")), c])).lines
        let first = WindowTree.answer(lines: before, truncated: false, secure: false, window: "added", previous: nil)
        let next = WindowTree.answer(lines: after, truncated: false, secure: false, window: "added", previous: first["tree_id"] as? String)
        XCTAssertEqual(next["mode"] as? String, "diff")
        XCTAssertEqual(next["text"] as? String, "+\t2 button B")
        XCTAssertEqual(WindowTree.diff(after, before), ["-\t2 button B"])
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
