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

    /// A walk that left out a subtree after an AX error may have left out a password control: the tree says secure.
    func testAWalkThatLeftOutASubtreeAfterAnAXErrorIsSecure() {
        let tree = WindowTree.outline(AXUIElementCreateApplication(999_999), read: { _ in (TreeNode(role: "AXWindow", title: "notes.txt"), []) },
                                      focus: { _ in false }, pointer: { _ in false }, maxLines: 800, maxScalars: 32000, text: TreeText(),
                                      stop: { false })
        let unsure = WindowTree.answer(Control.Walked(tree: tree, uncertain: true), window: "unsure", previous: nil)
        XCTAssertEqual(unsure["secure"] as? Bool, true, "a walk that left out a subtree after an AX error vouched for the tree")
        for secure in [false, true] {
            let read = WindowTree.answer(Control.Walked(tree: tree, secure: secure), window: "read", previous: nil)
            let lines = WindowTree.answer(lines: tree.lines, truncated: false, secure: secure, window: "read", previous: nil)
            for key in ["matched", "mode", "text", "lines", "truncated", "secure"] {
                XCTAssertEqual("\(read[key] ?? "none")", "\(lines[key] ?? "none")", key)
            }
        }
    }

    func testTheValueOfAnElementThatMayBeAPasswordControlIsNotRead() {
        var asked: [String] = []
        func node(_ attributes: [String: CFTypeRef], failing: Set<String>) -> (value: String?, failed: Bool) {
            asked = []
            let read = WindowTree.node(read: { names in
                (names.map { failing.contains($0) ? nil : attributes[$0] }, names.contains(where: failing.contains))
            }, values: .whole, value: { name in
                asked.append(name)
                return "hunter2" as CFString
            }, ranged: { name, _ in
                asked.append(name)
                return nil
            })
            return (read.got?.node.value, read.failed)
        }
        let field: [String: CFTypeRef] = [kAXRoleAttribute: "AXTextField" as CFString, kAXTitleAttribute: "Name" as CFString,
                                          kAXDescriptionAttribute: "Your name" as CFString]
        let unknown = node(field, failing: [kAXSubroleAttribute])
        XCTAssertTrue(unknown.failed)
        XCTAssertNil(unknown.value)
        XCTAssertEqual(asked, [], "the value of a text field whose subrole failed to read was read")
        var secure = field
        secure[kAXSubroleAttribute] = "AXSecureTextField" as CFString
        XCTAssertNil(node(secure, failing: []).value)
        XCTAssertEqual(asked, [])
        XCTAssertEqual(node(field, failing: []).value, "hunter2")
        XCTAssertEqual(asked, [kAXValueAttribute])
    }

    /// `WindowTree.node` over scripted batched reads, one answer per read in turn (a missing attribute is nil), each with
    /// whether an item of it failed; and the attributes whose values it asked for.
    private func node(_ reads: [([String: CFTypeRef], failed: Bool)])
        -> (got: (node: TreeNode, children: [AXUIElement])?, failed: Bool, asked: [String]) {
        var left = reads, asked: [String] = []
        let read = WindowTree.node(read: { names in
            let (answer, failed) = left.removeFirst()
            return (names.map { answer[$0] }, failed)
        }, values: .whole, value: { name in
            asked.append(name)
            return "hunter2" as CFString
        }, ranged: { _, _ in nil })
        return (read.got, read.failed, asked)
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
        XCTAssertFalse(plain.failed)
    }

    /// An element with children whose role does not come back may hide a password control below it: its read is one an AX
    /// error may have cut. A role-less element with no children is only left out, and a container with a role is kept.
    func testAContainerWhoseRoleDoesNotComeBackMayHideAPasswordControl() {
        let children = [AXUIElementCreateApplication(1)] as CFArray
        let roleless = node([([kAXChildrenAttribute: children], false)])
        XCTAssertNil(roleless.got)
        XCTAssertTrue(roleless.failed, "a role-less container was left out as if nothing could be under it")
        XCTAssertTrue(Control.vouched((roleless.got, roleless.failed, false)).uncertain)
        let leaf = node([([:], false)])
        XCTAssertNil(leaf.got)
        XCTAssertFalse(leaf.failed, "a role-less element with nothing under it made the walk uncertain")
        let group = node([([kAXRoleAttribute: "AXGroup" as CFString, kAXChildrenAttribute: children], false)])
        XCTAssertEqual(group.got?.children.count, 1)
        XCTAssertFalse(group.failed)
    }

    /// A read of an element after the walk's deadline gets no attribute and no AX error: it may have hidden a password control.
    func testAnElementReadAfterTheDeadlineMayHideAPasswordControl() {
        let reader = AXReader(pid: 999_999, limit: AX.text, deadline: Date(timeIntervalSinceNow: -1))
        let read = WindowTree.checked(AXUIElementCreateApplication(999_999), reader, values: .whole)
        XCTAssertNil(read.got)
        XCTAssertTrue(Control.vouched(read).uncertain, "an element read after the deadline was left out as if nothing could be under it")
    }

    /// Scratch regression: a first read whose role failed but whose subrole named a password control, read again without an
    /// error and without the subrole; a role-less element whose items failed; and a plain role-less leaf.
    func testZRoleLessReadsThatMayHideAPasswordControlAreUncertain() {
        let secret: [String: CFTypeRef] = [kAXSubroleAttribute: "AXSecureTextField" as CFString, kAXTitleAttribute: "Name" as CFString]
        let field: [String: CFTypeRef] = [kAXRoleAttribute: "AXTextField" as CFString, kAXTitleAttribute: "Name" as CFString]
        let a = node([(secret, true), (field, false), ([:], false)])
        XCTAssertEqual(a.asked, [])
        XCTAssertEqual(a.got?.node.secure, true, "role failed, subrole secure: dropped silently, not as a password control")
        let b = node([([:], true), ([:], false), ([:], true)])
        XCTAssertTrue(Control.vouched((b.got, b.failed, true)).uncertain, "role-less, items failed: dropped silently")
        let leaf = node([([kAXTitleAttribute: "Name" as CFString], false)])
        XCTAssertFalse(leaf.failed, "a plain role-less leaf made the walk uncertain")
    }

    /// The lines an AX error kept out of a walk were not removed from the window.
    func testAWalkThatLeftOutASubtreeAfterAnAXErrorIsAFullTreeWithoutMinusLines() {
        let window = TreeLine(depth: 0, id: 0, head: "window notes.txt", tail: "")
        let a = TreeLine(depth: 1, id: 1, head: "button A", tail: ""), b = TreeLine(depth: 1, id: 2, head: "button B", tail: "")
        let first = WindowTree.answer(lines: [window, a, b], truncated: false, secure: false, window: "lost", previous: nil)
        let next = WindowTree.answer(Control.Walked(tree: TreeWalk(lines: [window, a]), uncertain: true), window: "lost",
                                     previous: first["tree_id"] as? String)
        XCTAssertEqual(next["mode"] as? String, "full", "a subtree an AX error kept out was reported as removed lines")
        XCTAssertEqual(next["truncated"] as? Bool, true)
        let read = WindowTree.answer(Control.Walked(tree: TreeWalk(lines: [window, a])), window: "lost",
                                     previous: first["tree_id"] as? String)
        XCTAssertEqual(read["mode"] as? String, "diff")
        XCTAssertEqual(read["truncated"] as? Bool, false)
    }
}
