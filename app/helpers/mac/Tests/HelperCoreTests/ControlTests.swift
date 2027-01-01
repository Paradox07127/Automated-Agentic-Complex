// The control ops over made-up windows: what a password control keeps back, where keys go, stopping, and a watch's held
// events. Opens no window and sends no input.
import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
@testable import HelperCore
import XCTest

/// An element of a made-up window as a batched AX read sees it: its role, subrole, title and description (`truth`), and
/// those the read failed on (`errors`), and whether the read of its frame failed (`elsewhere`).
private final class Probe: Hashable {
    let truth: [String?]
    let errors: [Bool]
    let elsewhere: Bool
    let frame: CGRect
    let children: [Probe]
    private(set) weak var parent: Probe?

    init(_ truth: [String?], errors: [Bool] = [false, false, false, false], elsewhere: Bool = false, frame: CGRect = CGRect(x: 120, y: 60, width: 40, height: 20),
         _ children: [Probe] = []) {
        (self.truth, self.errors, self.elsewhere, self.frame, self.children) = (truth, errors, elsewhere, frame, children)
        for child in children { child.parent = self }
    }

    static func == (a: Probe, b: Probe) -> Bool { a === b }
    func hash(into hasher: inout Hasher) { hasher.combine(ObjectIdentifier(self)) }

    let value = "value<\(UUID())>"
    var erred: Bool { errors.contains(true) }
    var texts: [String] { truth.dropFirst(2).compactMap { $0 } + [value] }
    var id: Identity {
        let a = zip(truth, errors).map { $1 ? nil : $0 }
        return Identity(role: a[0], subrole: a[1], title: a[2], description: a[3], failed: erred)
    }

    /// One read through `WindowTree.node`, each batch through `AXReader.values`.
    func read() -> (got: (node: TreeNode, children: [Probe])?, uncertain: Bool) {
        var origin = frame.origin, size = frame.size
        let read = WindowTree.node(read: { asked in
            let reader = AXReader(pid: 999_999, limit: AX.probe)
            let items = asked.map { name -> AnyObject in
                if let k = Identity.attributes.firstIndex(of: name) {
                    return errors[k] ? axError(.failure) : truth[k].map { $0 as CFString } ?? axError(.noValue)
                }
                switch name {
                case kAXPositionAttribute: return elsewhere ? axError(.failure) : AXValueCreate(.cgPoint, &origin)!
                case kAXSizeAttribute: return elsewhere ? axError(.failure) : AXValueCreate(.cgSize, &size)!
                default: return axError(.noValue)
                }
            }
            return (reader.values(items, of: asked), reader.failures > 0)
        }, values: .whole, value: { _ in self.value as CFString }, ranged: { _, _ in nil })
        return (read.got.map { ($0.node, children) }, read.uncertain)
    }
}

func axError(_ status: AXError) -> AnyObject {
    var status = status
    return AXValueCreate(.axError, &status)!
}

final class ControlTests: XCTestCase {
    private let target = ControlTarget(pid: 42, appId: "com.example.app", windowId: 7,
                                       bounds: CGRect(x: 100, y: 50, width: 300, height: 200), launchedAt: 1)
    private let element = AXUIElementCreateApplication(42)
    private let button = TreeNode(role: "AXButton", title: "Pay Alice", frame: CGRect(x: 120, y: 60, width: 40, height: 20), actions: ["AXPress"])

    private func window(_ children: [Probe]) -> Probe { Probe(["AXWindow", nil, "notes.txt", nil], frame: target.bounds, children) }

    /// `Control.walk` over probes; `walked` has its lines.
    private func walk(_ root: Probe, focus: Probe? = nil, names: Bool = true, maxLines: Int = C12Ops.Limits.controlObserveMaxLines)
        -> (tree: TreeWalk<Probe>, walked: HelperCore.Control.Walked) {
        var walked = Control.Walked(tree: TreeWalk()), text = Control.lineText
        text.names = names
        let tree = WindowTree.outline(root, read: { probe -> (node: TreeNode, children: [Probe])? in
            Control.keep(probe, read: { $0.read() }, bounds: self.target.bounds, actions: { _ in [] }, timedOut: { false },
                         isFocus: { $0 === focus }, into: &walked)
        }, focus: { $0 === focus }, pointer: { _ in false }, maxLines: maxLines, maxScalars: C12Ops.Limits.controlObserveMaxScalars,
           text: text, stop: { false })
        walked.tree = TreeWalk(lines: tree.lines, truncated: tree.truncated)
        return (tree, walked)
    }

    func testSnapshotsEndWithTheirLifetimeAnActionOrTheirHelper() {
        let snapshots = Control.snapshots, other = ControlSnapshots()
        func add(_ now: Double = 100) -> String { snapshots.add(target, ["0": element], lines: [], text: true, now: now, lifetime: 15) }
        let id = add()
        XCTAssertNotNil(snapshots.find(id, now: 114.9)?.elements["0"])
        XCTAssertNil(snapshots.find(id, now: 115))
        XCTAssertNotEqual(other.add(target, [:], lines: [], text: true, now: 100, lifetime: 15), id)
        XCTAssertNil(other.find(id, now: 100))
        _ = try? Control.perform(liveRequest) { false }
        XCTAssertNil(snapshots.find(id, now: 101), "an action left a snapshot to act on")
        let more = (0..<17).map { add(100 + Double($0) / 100) }
        XCTAssertNil(snapshots.find(more[0], now: 101), "snapshots pile up")
        XCTAssertNotNil(snapshots.find(more[1], now: 101))
    }

    /// The system gives a process id, and a window its number, again.
    func testASnapshotOfAnotherAppWithTheSameIdsGivesNoLinesToDiff() {
        let snapshots = ControlSnapshots()
        let id = snapshots.add(target, [:], lines: [], text: true, now: 100, lifetime: 15)
        func lines(_ appId: String, _ launchedAt: Double) -> [TreeLine]? {
            snapshots.lines(id, of: ControlTarget(pid: target.pid, appId: appId, windowId: target.windowId, bounds: .zero, launchedAt: launchedAt),
                            text: true, now: 101)
        }
        XCTAssertNotNil(lines(target.appId, target.launchedAt))
        XCTAssertNil(lines("another.app", target.launchedAt))
        XCTAssertNil(lines(target.appId, target.launchedAt + 60))
    }

    /// Every combination of 5 roles, 4 subroles, 3 titles and 3 descriptions under every pattern of AX errors in its read.
    /// A password control, or one whose read cannot rule one out, gives no line, label, value or selection, nor its
    /// children's lines, makes the window's picture sensitive and takes no keys; every other element gives them.
    func testNoReadOfAnElementLetsAPasswordControlOrOneAnErrorMayHideGiveTextAPictureOrKeys() {
        let values: [[String?]] = [["AXTextField", "AXStaticText", "AXGroup", "AXSecureTextField", nil],
                                   [nil, "AXSearchField", "AXSecureTextField", "AXCloseButton"],
                                   [nil, "Name", "Password"], [nil, "who", "请输入密码"]]
        func secret(_ a: [String?]) -> Bool {
            a[0] == "AXSecureTextField" || a[1] == "AXSecureTextField"
                || (a[0] == "AXTextField" || a[1] == "AXSearchField") && (a[2] == "Password" || a[3] == "请输入密码")
        }
        func combined(_ lists: [[String?]]) -> [[String?]] {
            lists.reduce([[]]) { done, list in done.flatMap { head in list.map { head + [$0] } } }
        }
        for truth in combined(values) {
            for mask in 0..<16 {
                for elsewhere in [false, true] {
                    let child = Probe(["AXStaticText", nil, nil, nil])
                    let node = Probe(truth, errors: (0..<4).map { mask >> $0 & 1 == 1 }, elsewhere: elsewhere, [child])
                    let root = window([node]), id = node.id
                    let a = [id.role, id.subrole, id.title, id.description]
                    // After an error an attribute read as none may hold any value.
                    let ruledOut = !combined(node.erred ? a.enumerated().map { $1 == nil ? values[$0] : [$1] } : a.map { [$0] }).contains(where: secret)
                    let kept = a[0] != nil && ruledOut, sensitive = (a[0] != nil || node.erred) && !ruledOut
                    let label = "\(truth.map { $0 ?? "-" }) read as \(a.map { $0 ?? "-" }), frame unread \(elsewhere)"

                    var (tree, walked) = walk(root, focus: node)
                    let text = tree.lines.map(\.text).joined(separator: "\n")
                    if kept {
                        XCTAssertTrue(text.contains(child.value), "the walk left out what is under \(label)")
                        if let name = a[2] ?? a[3] { XCTAssertTrue(text.contains(name), "the walk left out \(label)") }
                        if ["AXStaticText", "AXTextField"].contains(a[0]) { XCTAssertTrue(text.contains(node.value), "the value of \(label)") }
                    } else {
                        XCTAssertEqual((node.texts + child.texts).filter(text.contains), [], "\(label) gave its text: \(text)")
                    }
                    XCTAssertEqual(walked.imageSensitive, sensitive, "the picture of a window with \(label)")
                    XCTAssertEqual(WindowTree.answer(walked)["secure"] as? Bool, sensitive, "the tree of \(label)")
                    XCTAssertEqual(walked.readsSelection(id), kept && !node.erred, "the selection of \(label)")
                    var under = walk(root, focus: child).walked
                    XCTAssertEqual(under.readsSelection(child.id), kept, "the selection under \(label)")
                    XCTAssertEqual(AXOps.secureOrUnder(child, child.id, known: nil, identity: { $0.id }, parent: { ($0.parent, false) }),
                                   !kept, "a focus under \(label)")
                    XCTAssertEqual(AXOps.secureOrUnder(node, id, known: nil, identity: { $0.id }, parent: { ($0.parent, false) }),
                                   !kept, "a focus on \(label)")
                    XCTAssertEqual(keyboard("key", root, moved: node).went.contains("post"), kept, "a key into \(label)")
                    XCTAssertEqual(keyboard("key", root, moved: child).went.contains("post"), kept, "a key under \(label)")
                }
            }
        }
    }

    /// The kept focus is read again after the walk: one that turned into a password control gives no selection or picture.
    func testAFocusThatTurnedIntoAPasswordControlAfterTheWalkMakesThePictureSensitive() {
        let field = Probe(["AXTextField", nil, "Name", nil])
        let away = Probe(["AXTextField", nil, "Far", nil], frame: CGRect(x: 900, y: 900, width: 40, height: 20))
        for (id, reads) in [(field.id, true), (Identity(role: "AXTextField", subrole: "AXSecureTextField"), false), (Identity(role: nil), false),
                            (Identity(role: "AXButton", subrole: "AXCloseButton", failed: true), false)] {
            var walked = walk(window([field, away]), focus: field).walked
            XCTAssertFalse(walked.imageSensitive)
            XCTAssertEqual(walked.readsSelection(id), reads, "\(id)")
            XCTAssertEqual(walked.imageSensitive, !reads, "\(id)")
        }
        var elsewhere = walk(window([field, away]), focus: away).walked
        XCTAssertFalse(elsewhere.readsSelection(away.id), "the selection of a focus the walk left out")
    }

    /// Items that failed to read may hide a password control under an element that is itself plain.
    func testAWindowWhoseChildrenFailedToReadHasNoPicture() {
        let read = WindowTree.node(read: { names in
            (names.map { [kAXRoleAttribute: "AXWindow" as CFString, kAXSubroleAttribute: "AXStandardWindow" as CFString][$0] },
             names.contains(kAXChildrenAttribute))
        }, values: .visible, value: { _ in nil }, ranged: { _, _ in nil })
        XCTAssertEqual(read.got?.node.role, "AXWindow")
        XCTAssertTrue(read.uncertain)
        let line = TreeLine(depth: 0, id: 0, head: "window", tail: "")
        for walked in [Control.Walked(tree: TreeWalk(lines: [line]), uncertain: true), Control.Walked(tree: TreeWalk(lines: [line]), skipped: true),
                       Control.Walked(tree: TreeWalk(lines: [line]), stopped: true), Control.Walked(tree: TreeWalk())] {
            XCTAssertTrue(walked.imageSensitive)
        }
    }

    /// Every element is checked for a password control before the line budget cuts the tree.
    func testALongWindowHasAPictureUnlessAPasswordControlIsPastTheLineBudget() {
        let rows = (0..<20).map { Probe(["AXButton", nil, "Row \($0)", nil]) }
        let long = walk(window(rows), maxLines: 5).walked
        XCTAssertTrue(long.tree.truncated)
        XCTAssertFalse(long.imageSensitive)
        XCTAssertTrue(walk(window(rows + [Probe(["AXSecureTextField", nil, nil, nil])]), maxLines: 5).walked.imageSensitive)
    }

    func testAnObservationWithoutTextGivesNoneOfTheWindowsText() {
        let root = window([Probe(["AXTextField", nil, "Name", "who"])])
        let with = walk(root).tree, without = walk(root, names: false).tree
        let snapshots = ControlSnapshots()
        let id = snapshots.add(target, [:], lines: with.lines, text: true, now: 100, lifetime: 15)
        let got = Control.answer(without, skipped: false, target: target, previous: snapshots.lines(id, of: target, text: false, now: 101),
                                 focused: nil, pointer: nil)
        XCTAssertEqual(got["tree"] as? String, "0 window\n\t1 text field", "a diff would give the removed lines with their text")
        XCTAssertEqual(got["mode"] as? String, "full")
    }

    func testActParamsAreCheckedBeforeAnyAXCall() {
        let long = String(repeating: "é", count: 8001)
        for (params, wanted) in [
            (["action": "press"], "element_required"), (["action": "press", "element_id": "1"], nil),
            (["action": "set_value", "element_id": "1"], "invalid_text"), (["action": "set_value", "element_id": "1", "text": long], "invalid_text"),
            (["action": "insert_text", "text": ""], "invalid_text"), (["action": "insert_text", "text": "bread"], nil),
            (["action": "click", "x": 1], "invalid_point"), (["action": "scroll", "x": 1, "y": 2], "invalid_scroll"),
            (["action": "drag", "x": 1, "y": 2, "to_x": 3], "invalid_point"), (["action": "double_click", "x": 1, "y": 2.5], nil),
            (["action": "key"], "invalid_key"), (["action": "select", "text": "a"], "element_required"),
        ] as [([String: Any], String?)] {
            XCTAssertEqual(code { try Control.checkParams(params) }, wanted, "\(params.filter { $0.key != "text" })")
        }
    }

    func testKeysThatActOutsideTheWindowAreRefusedWithMoreModifiersToo() {
        for (key, modifiers, refused) in [("q", ["cmd"], true), ("tab", ["cmd", "shift"], true), ("space", ["cmd"], true),
                                          ("escape", ["shift", "alt", "cmd"], true), ("q", [], false), ("w", ["cmd"], false), ("tab", ["ctrl"], false)] {
            XCTAssertEqual(code { try Control.checkParams(["action": "key", "key": key, "modifiers": modifiers]) }, refused ? "action_refused" : nil,
                           "\(modifiers)+\(key)")
        }
    }

    private func secureInput(_ on: @escaping () -> Bool, _ body: () -> Void) {
        let was = Control.secureInputOn
        Control.secureInputOn = on
        defer { Control.secureInputOn = was }
        body()
    }

    /// `keyboard`'s steps: the focus is `before` until the window is in front and nothing after, then lands on `moved`; what
    /// went, and the error's code.
    private func keyboard(_ action: String, _ element: Probe?, moved: Probe? = nil, insertable: Bool = false, text: String = "",
                          unread: Bool = false, multiline: Bool = false) -> (code: String?, went: [String]) {
        var went: [String] = [], focus: Probe?
        let reader = AXReader(pid: 999_999, limit: AX.probe)
        reader.note(unread ? .failure : .noValue)
        let steps = Control.KeyboardSteps<Probe>(
            focus: { () throws(Outcome) in
                try Control.checkNoFocus(reader, since: 0)
                return nil
            },
            insertable: { _ in insertable }, multiline: { _ in multiline }, insert: { _ in went.append("insert"); return .success([:]) }, forward: { went.append("forward") },
            moveFocus: { _ in focus = moved }, focused: { focus }, parent: { $0.parent }, secure: { $0.id.maybeSecure },
            post: { XCTAssertTrue(moved == nil || $0 === moved, "typed into another focus than the one checked"); went.append("post"); return false })
        return (code { () throws(Outcome) in try Control.keyboard(action, text, element, steps, liveRequest) }, went)
    }

    func testKeysGoOnlyWhereTheFocusLands() {
        let name = Probe(["AXTextField", nil, "Name", nil]), form = Probe(["AXGroup", nil, "Form", nil], [name])
        XCTAssertEqual(keyboard("key", form, moved: name).went, ["forward", "post"])
        let outside = keyboard("key", form, moved: Probe(["AXTextField", nil, "Elsewhere", nil]))
        XCTAssertEqual(outside.code, "action_refused", "the focus went outside the element")
        XCTAssertEqual(outside.went, ["forward"])
        for action in ["key", "insert_text"] {
            let unread = keyboard(action, nil, insertable: true, text: "a", unread: true)
            XCTAssertEqual(unread.code, "action_refused", action)
            XCTAssertEqual(unread.went, [], "keys went while the keyboard focus could not be read")
        }
    }

    /// A typed line break is a Return key, which can send a message.
    func testMultiLineTextThatCannotGoInAsTheValueIsRefusedNotTyped() {
        let field = Probe(["AXTextField", nil, "Name", nil])
        for text in ["a\nb", "a\rb", "a\r\nb"] {
            let refused = keyboard("insert_text", field, moved: field, text: text)
            XCTAssertEqual(refused.code, "action_refused", text.debugDescription)
            XCTAssertFalse(refused.went.contains("post"), "a line break went out as a key")
        }
        XCTAssertEqual(keyboard("insert_text", field, insertable: true, text: "a\nb").went, ["insert"])
        XCTAssertEqual(keyboard("insert_text", field, moved: field, text: "a\nb", multiline: true).went, ["forward", "post"])
    }

    /// Names that VS Code gives a terminal in a page, and the class of xterm.js.
    func testATerminalInAPageIsKnownInEachLanguage() {
        for names in [["Terminal 1, bash"], ["终端 1，bash"], ["終端 1，bash"], ["ターミナル 1、bash"], ["", "xterm-helper-textarea"]] {
            XCTAssertTrue(AXRules.isTerminal(names), "\(names)")
        }
        XCTAssertFalse(AXRules.isTerminal(["Message", "note"]))
    }

    /// A line break typed into a page must not be the Return that sends a message.
    func testATypedLineBreakIsShiftReturn() throws {
        let events = try XCTUnwrap(ControlInput.typing("a\r\n\nb"))
        let keys = events.filter { $0.type == .keyDown }.map { ($0.getIntegerValueField(.keyboardEventKeycode), $0.flags.contains(.maskShift)) }
        XCTAssertEqual(keys.map(\.0), [0, 36, 36, 0])
        XCTAssertEqual(keys.map(\.1), [false, true, true, false])
    }

    /// Calculator takes one character of a key event.
    func testTextOutsideAFieldIsTypedACharacterAKey() throws {
        for (role, keys) in [("AXTextArea", 1), ("AXGroup", 7)] {
            let events = try XCTUnwrap(ControlInput.typing("128*46=", into: Identity(role: role)))
            XCTAssertEqual(events.filter { $0.type == .keyDown }.count, keys, role)
        }
    }

    func testAPagesOwnLineEndAndEmptyMarkerAreNoText() {
        XCTAssertEqual(Control.shown("\u{200b}\n"), "")
        XCTAssertEqual(Control.shown("a\r\nb\n"), "a\nb")
    }

    func testKeysDoNotGoOnceSecureInputIsOnAfterTheFocusMoved() {
        secureInput({ true }) {
            let field = Probe(["AXTextField", nil, "Name", nil]), refused = keyboard("key", field, moved: field)
            XCTAssertEqual(refused.code, "secure_input")
            XCTAssertEqual(refused.went, ["forward"])
        }
    }

    /// `Foreground` with `inFront` answering `front` (given how many raises were made) and raises counted.
    private func foreground(front: @escaping (Int) -> Bool, _ body: (() -> Int) -> Void) {
        let was = (Foreground.inFront, Foreground.raise, Foreground.wait)
        defer { (Foreground.inFront, Foreground.raise, Foreground.wait) = was }
        var raised = 0
        Foreground.inFront = { _, _ in front(raised) }
        Foreground.raise = { _, _ in raised += 1 }
        Foreground.wait = 0.2
        body { raised }
    }

    func testACancelWhileTheWindowComesUpStopsTheAction() {
        var cancelled = false
        let request = Request(cancelled: { cancelled }, commit: { true })
        foreground(front: { raised in
            cancelled = raised > 0
            return false
        }) { _ in XCTAssertEqual(code { try Control.front(target, element, request) }, "cancelled") }
        var acted = false
        XCTAssertEqual(code { () throws(Outcome) in try Control.perform(request) { acted = true; return false } }, "cancelled")
        XCTAssertFalse(acted, "the action went after a cancel that came past the raise's commit")
    }

    func testAnActionOnAWindowBehindOrACoveredPointIsRefused() {
        foreground(front: { _ in false }) { raised in
            XCTAssertEqual(code { try Control.front(target, element, liveRequest) }, "foreground_required")
            XCTAssertEqual(raised(), 1)
        }
        foreground(front: { _ in true }) { _ in
            XCTAssertEqual(code { try Control.front(target, element, liveRequest, clear: { false }) }, "occluded_target")
            XCTAssertNil(code { try Control.front(target, element, liveRequest, clear: { true }) })
        }
    }

    /// The types and positions of the input ControlInput records on stderr while `body` runs.
    private func recordedInput(_ body: () -> Void) -> [String] {
        let was = ControlInput.record
        ControlInput.record = true
        defer { ControlInput.record = was }
        let pipe = Pipe(), saved = dup(STDERR_FILENO)
        dup2(pipe.fileHandleForWriting.fileDescriptor, STDERR_FILENO)
        body()
        dup2(saved, STDERR_FILENO)
        close(saved)
        try? pipe.fileHandleForWriting.close()
        let text = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        return text.split(separator: "\n").filter { $0.contains("recorded input ") }.map(String.init)
    }

    func testADragStoppedPartWayLetsTheButtonGoWhereItIsAndPostsNoMore() throws {
        let events = try XCTUnwrap(ControlInput.drag(from: CGPoint(x: 10, y: 20), to: CGPoint(x: 90, y: 60), window: 7, origin: .zero))
        var checks = 0
        let recorded = recordedInput {
            XCTAssertFalse(ControlInput.post(events, to: getpid(), gap: 0.001, stop: { checks += 1; return checks >= 3 }))
        }
        XCTAssertEqual(recorded.count, 4)
        let last = try XCTUnwrap(recorded.last)
        XCTAssertTrue(last.contains("type=\(CGEventType.leftMouseUp.rawValue) ") && last.contains("x=\(events[2].location.x) "), last)
        XCTAssertTrue(recorded.allSatisfy { $0.contains("marker=\(InputWatch.marker)") }, "her own input would count as the user's")
    }

    func testTypingStopsOnceTheWindowLeavesTheFront() throws {
        let events = try XCTUnwrap(ControlInput.typing(String(repeating: "a", count: 3 * 20)))
        var checks = 0
        let recorded = recordedInput {
            XCTAssertEqual(code { try Control.postKeys(events, to: getpid(), inFront: { checks += 1; return checks < 2 }) }, "target_changed")
        }
        XCTAssertEqual(recorded.count, 2, "a key went out after the window left the front")
    }

    func testTypingStopsOnceTheFocusLeavesTheField() throws {
        let events = try XCTUnwrap(ControlInput.typing(String(repeating: "a", count: 3 * 20)))
        for (leaves, wanted, went) in [(2, "target_changed", 2), (Int.max, nil, 6)] as [(Int, String?, Int)] {
            var checks = 0
            let recorded = recordedInput {
                XCTAssertEqual(code { try Control.postKeys(events, to: getpid(), inFront: { true }, held: { checks += 1; return checks < leaves }) }, wanted)
            }
            XCTAssertEqual(recorded.count, went, "a key went where the focus went")
        }
    }

    func testTypingStopsAtACancel() throws {
        let events = try XCTUnwrap(ControlInput.typing(String(repeating: "a", count: 3 * 20)))
        var checks = 0
        let recorded = recordedInput {
            XCTAssertEqual(code { try Control.postKeys(events, to: getpid(), inFront: { true }, cancelled: { checks += 1; return checks >= 2 }) }, "cancelled")
        }
        XCTAssertEqual(recorded.count, 2, "a key went out after the cancel")
    }

    func testTypingStopsOnceAPasswordFieldTakesTheFocus() throws {
        let events = try XCTUnwrap(ControlInput.typing(String(repeating: "a", count: 3 * 20)))
        var checks = 0
        let recorded = recordedInput {
            secureInput({ checks += 1; return checks >= 2 }) {
                XCTAssertEqual(code { try Control.postKeys(events, to: getpid(), inFront: { true }) }, "secure_input")
            }
        }
        XCTAssertEqual(recorded.count, 2, "a key went into the password field")
    }

    /// `step` run as the helper does, off the main thread and recorded: its error's code and the events' types, places and keys.
    private func direct(_ step: [String: Any], own: Set<Int32> = [], stop: Int = .max) -> (code: String?, events: [(type: UInt32, x: Double, key: Int, line: String)]) {
        var checks = 0, failed: String?
        let request = Request(cancelled: { checks += 1; return checks >= stop }, commit: { true })
        let lines = recordedInput {
            let done = expectation(description: "the step ends")
            DispatchQueue.global().async {
                failed = code { () throws(Outcome) in try DirectInput.run(try DirectInput.step(step), own: own, request) }
                done.fulfill()
            }
            wait(for: [done], timeout: 5)
        }
        return (failed, lines.map { line in
            func value(_ name: String) -> Double { line.components(separatedBy: " \(name)=")[1].split(separator: " ").first.flatMap { Double($0) }! }
            return (UInt32(value("type")), value("x"), Int(value("keycode")), line)
        })
    }

    func testADirectStepGoesToTheWholeSessionMarkedAsHers() {
        let went = direct(["kind": "click", "x": -9000, "y": -9000, "count": 2])
        XCTAssertNil(went.code)
        XCTAssertEqual(went.events.map(\.type), [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp].map(\.rawValue))
        XCTAssertTrue(went.events.allSatisfy { $0.x == -9000 && $0.line.contains("marker=\(InputWatch.marker) pid=0") }, "\(went.events)")
        for lacking in [["kind": "click", "x": 1], ["kind": "click", "x": 1, "y": 1, "count": 4], ["kind": "drag", "points": [[1, 2], [3]]], ["kind": "key"]] as [[String: Any]] {
            XCTAssertEqual(direct(lacking).code, "bad_request", "\(lacking)")
        }
    }

    /// A countdown begins with her move onto the control, and the user's next move stops it.
    func testTheUsersMoveRightAfterHersIsReported() {
        func after(_ step: [String: Any], from start: TimeInterval) -> String? {
            _ = InputWatch.reported(at: start, dx: 1, dy: 0, dragging: false)
            XCTAssertNil(InputWatch.reported(at: start + 0.02, dx: 1, dy: 0, dragging: false), "the throttle holds no move back")
            XCTAssertNil(direct(step).code)
            let turn = expectation(description: "what the step left for the main thread ran")
            DispatchQueue.main.async { turn.fulfill() }
            wait(for: [turn], timeout: 5)
            return InputWatch.reported(at: start + 0.04, dx: 1, dy: 0, dragging: false)
        }
        XCTAssertNil(after(["kind": "click", "x": -9000, "y": -9000], from: 1))
        XCTAssertEqual(after(["kind": "move", "x": -9000, "y": -9000], from: 2), "nudge")
    }

    /// Sent to the whole session it would press this app's own window.
    func testAStepWithNothingUnderTheAppsOwnWindowIsRefused() {
        for step in [["kind": "click", "x": 2, "y": 2], ["kind": "scroll", "x": 2, "y": 2, "dy": 9], ["kind": "drag", "points": [[2, 2], [9, 9]]]] as [[String: Any]] {
            let went = direct(step, own: Set(1...99_999))
            XCTAssertEqual(went.code, "action_refused", "\(step)")
            XCTAssertEqual(went.events.count, 0, "\(went.events)")
        }
    }

    /// A button or a modifier left down after a Stop turns everything the user does next into something else.
    func testACancelledDirectStepLetsGoOfWhatItHeld() {
        let drag = direct(["kind": "drag", "points": [[-9000, -9000], [-8000, -9000]]], stop: 5)
        XCTAssertEqual(drag.code, "cancelled")
        XCTAssertEqual(drag.events.map(\.type), [CGEventType.mouseMoved, .leftMouseDown, .leftMouseDragged, .leftMouseUp].map(\.rawValue))
        XCTAssertEqual(drag.events.last?.x, drag.events[2].x)
        for (step, stop) in [(["kind": "click", "x": -9000, "y": -9000, "modifiers": ["cmd", "shift"]], Int.max), (["kind": "click", "x": -9000, "y": -9000, "modifiers": ["cmd", "shift"]], 4),
                             (["kind": "drag", "points": [[-9000, -9000], [-8000, -9000]], "modifiers": ["alt"]], 5)] as [([String: Any], Int)] {
            let went = direct(step, stop: stop)
            let keys = step["kind"] as! String == "click" ? [56, 55] : [58]
            XCTAssertEqual(went.events.suffix(keys.count).map(\.key), keys, "the system takes a key marked on a mouse event for held: \(went.events)")
            XCTAssertTrue(went.events.suffix(keys.count).allSatisfy { $0.type == CGEventType.keyUp.rawValue || $0.type == CGEventType.flagsChanged.rawValue }, "\(went.events)")
        }
        let key = direct(["kind": "key", "key": "=", "modifiers": ["cmd", "shift"]], stop: 4)
        XCTAssertEqual(key.code, "cancelled")
        XCTAssertEqual(key.events.map(\.key), [55, 56, 56, 55])
        let flags = key.events.last?.line.components(separatedBy: " flags=")[1].split(separator: " ").first.flatMap { UInt64($0) }
        XCTAssertEqual(flags.map { CGEventFlags(rawValue: $0).intersection([.maskCommand, .maskShift]) }, [], "\(key.events)")
    }

    /// A paste would leave a password on the clipboard for whatever reads it: a ⌘V is no part of it, however long it is.
    func testAPasswordFieldTakesDirectKeysAndTextAsKeysNeverAsAPaste() {
        secureInput({ true }) {
            for (step, keys) in [(["kind": "key", "key": "a"], 2), (["kind": "text", "text": "买牛奶"], 6), (["kind": "text", "text": String(repeating: "a", count: 30)], 60)] {
                let went = direct(step)
                XCTAssertNil(went.code)
                XCTAssertEqual(went.events.count, keys)
                XCTAssertFalse(went.events.contains { $0.key == 55 }, "\(went.events)")
            }
        }
        let unread = focus(clear: nil) { direct(["kind": "text", "text": "a\r\n买"]) }
        XCTAssertEqual(unread.events.map(\.key), [0, 0, 56, 36, 36, 56, 0, 0], "\(unread.events)")
    }

    /// Typed before the name field a "rename" opens has the keyboard, a name of digits goes to the list of files.
    func testTextWaitsForTheFieldTheLastStepOpensThoughItIsDigits() {
        XCTAssertNil(direct(["kind": "key", "key": "return"]).code)
        var asked = 0
        let went = focus(takesText: { asked += 1; return asked > 3 }, clear: nil) { direct(["kind": "text", "text": "2024"]) }
        XCTAssertGreaterThan(asked, 3, "it was typed into what had the focus before")
        XCTAssertEqual(went.events.count, 8)
    }

    /// An input method composes typed letters into other words, and a typed Return may send the message.
    func testOnlyTextNoInputMethodChangesIsTyped() {
        for (text, layout, editable, typed) in [("milk", true, true, true), ("milk", false, true, false), ("milk", false, false, false),
                                                ("128*46=", false, false, true), ("128*46=", false, true, false), ("a\nb", true, true, false),
                                                ("买牛奶", true, true, false), (String(repeating: "a", count: 21), true, true, false)] {
            XCTAssertEqual(DirectInput.typable(text, layout: layout, editable: { editable }), typed, "\(text) \(layout) \(editable)")
        }
    }

    private func focus<T>(takesText: @escaping () -> Bool? = { nil }, clear: Bool?, _ body: () -> T) -> T {
        let was = (DirectInput.focusTakesText, DirectInput.focusClear)
        (DirectInput.focusTakesText, DirectInput.focusClear) = (takesText, { clear })
        defer { (DirectInput.focusTakesText, DirectInput.focusClear) = was }
        return body()
    }

    /// Promises data that never comes.
    private final class Unkept: NSObject, NSPasteboardItemDataProvider {
        func pasteboard(_ pasteboard: NSPasteboard?, item: NSPasteboardItem, provideDataForType type: NSPasteboard.PasteboardType) {}
    }

    func testAPasteGivesTheAppItsTextAndTheUserTheirClipboardBack() {
        let was = Clipboard.pasteboardName, name = "ac-helper-test-\(getpid())"
        Clipboard.pasteboardName = name
        defer { Clipboard.pasteboardName = was }
        let board = NSPasteboard(name: NSPasteboard.Name(name))
        defer { board.releaseGlobally() }
        let item = NSPasteboardItem(), unkept = Unkept()
        item.setString("half of it", forType: .string)
        item.setDataProvider(unkept, forTypes: [.tiff])
        board.clearContents()
        board.writeObjects([item])
        let typed = focus(clear: true) { direct(["kind": "text", "text": "买牛奶"]) }
        XCTAssertEqual(typed.events.map(\.key), [0, 0, 0, 0, 0, 0], "a clipboard that cannot be given back whole was taken")
        XCTAssertEqual(board.string(forType: .string), "half of it")
        board.clearContents()
        board.setString("the user's", forType: .string)
        var seen: String?
        DispatchQueue.global().async {
            let before = DispatchQueue.main.sync { board.changeCount }
            while DispatchQueue.main.sync(execute: { board.changeCount }) == before { usleep(10_000) }
            seen = DispatchQueue.main.sync { board.string(forType: .string) }
        }
        XCTAssertNil(focus(clear: true) { direct(["kind": "text", "text": "买牛奶\nmilk"]) }.code)
        XCTAssertEqual(seen, "买牛奶\nmilk")
        XCTAssertEqual(board.string(forType: .string), "the user's")
    }

    /// The private pasteboard with "the user's" on it stands in for the user's clipboard.
    private func clipboard(_ body: (NSPasteboard) -> Void) {
        let was = Clipboard.pasteboardName, name = "ac-helper-test-\(getpid())"
        Clipboard.pasteboardName = name
        defer { Clipboard.pasteboardName = was }
        let board = NSPasteboard(name: NSPasteboard.Name(name))
        defer { board.releaseGlobally() }
        board.clearContents()
        board.setString("the user's", forType: .string)
        body(board)
    }

    /// The helper has 0.9 s to end the step at hand when the app quits, and an app may never read what is pasted.
    func testAPasteCutShortGivesTheClipboardBackBeforeTheHelperEnds() {
        clipboard { board in
            let begin = Date(), done = expectation(description: "the step ends")
            var took = TimeInterval.infinity
            _ = focus(clear: true) {
                recordedInput {
                    DispatchQueue.global().async {
                        let stopped = Request(cancelled: { Date().timeIntervalSince(begin) > 0.1 }, commit: { true })
                        _ = try? DirectInput.run(.text("买牛奶"), own: [], stopped)
                        took = Date().timeIntervalSince(begin) - 0.1
                        done.fulfill()
                    }
                    wait(for: [done], timeout: 5)
                }
            }
            XCTAssertEqual(board.string(forType: .string), "the user's")
            XCTAssertLessThan(took, 0.8)
        }
    }

    /// ⌘V would paste whatever is there instead.
    func testTextThatDidNotGetOntoTheClipboardIsTypedAndTheClipboardGivenBack() {
        let was = DirectInput.put
        defer { DirectInput.put = was }
        for copied in [nil, "copied since"] {
            clipboard { board in
                var puts = 0
                DirectInput.put = { board, items in
                    puts += 1
                    if puts > 1 { return was(board, items) }
                    if let copied { board.clearContents(); board.setString(copied, forType: .string) }
                    return false
                }
                let went = focus(clear: true) { direct(["kind": "text", "text": "买牛奶"]) }
                XCTAssertEqual(went.events.map(\.key), [0, 0, 0, 0, 0, 0], "\(went.events)")
                XCTAssertEqual(board.string(forType: .string), copied ?? "the user's")
            }
        }
    }

    /// AppKit's own hit test finds no window in a process without an NSApplication, as this one is.
    func testTheWindowUnderAPointIsFoundPastTheAppsOwn() throws {
        let corner = CGPoint(x: 2, y: 2), top = DirectInput.taker(corner, own: [])
        let window = try XCTUnwrap(top.window)
        XCTAssertFalse(top.covered)
        let under = DirectInput.taker(corner, own: [window.pid])
        XCTAssertTrue(under.covered)
        XCTAssertNotEqual(under.window?.pid, window.pid)
    }

    func testAClickMovesOnlyToTheMiddleOfASmallButton() {
        let at = CGPoint(x: 12, y: 12), small = CGRect(x: 10, y: 10, width: 100, height: 30)
        XCTAssertEqual(DirectInput.snap(at, role: "AXButton", frame: small, label: "Save")?.point, CGPoint(x: 60, y: 25))
        for (role, frame) in [("AXTextField", small), ("AXLink", small), ("AXButton", CGRect(x: 0, y: 0, width: 500, height: 30)),
                              ("AXButton", CGRect(x: 40, y: 10, width: 100, height: 30))] {
            XCTAssertNil(DirectInput.snap(at, role: role, frame: frame, label: nil), "\(role) \(frame)")
        }
    }

    /// Text past the end must not crash the helper.
    func testARangePastTheTextIsNoneHoweverLarge() {
        XCTAssertNil(Control.textRange("milk", start: Int.max, length: Int.max, text: nil))
        XCTAssertNil(Control.textRange("milk", start: 2, length: Int.max, text: nil))
        XCTAssertEqual(Control.textRange("a🙂k", start: 2, length: 1, text: nil), NSRange(location: 3, length: 1))
    }

    func testListenReplacesOnlyAnOldSocket() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("c12-\(getpid())").path
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: dir) }
        let endpoint = "\(dir)/cc.sock", kept = "\(dir)/kept"
        let listen = { code { try ControlListen.listen(["endpoint": endpoint], liveRequest) } }
        try "mine".write(toFile: kept, atomically: false, encoding: .utf8)
        for make in [{ try "mine".write(toFile: endpoint, atomically: false, encoding: .utf8) }, { symlink(kept, endpoint) }] as [() throws -> Any] {
            _ = try make()
            XCTAssertEqual(listen(), "endpoint_unavailable")
            XCTAssertEqual(try String(contentsOfFile: endpoint, encoding: .utf8), "mine", "the user's file is gone")
            try FileManager.default.removeItem(atPath: endpoint)
        }
        // A socket nobody listens on, as a helper that crashed leaves it.
        let stale = socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertEqual(ControlListen.withAddress(endpoint) { Darwin.bind(stale, $0, $1) }, 0)
        close(stale)
        XCTAssertNil(listen())
        ControlListen.stop()
    }

    /// A client that gave up while its request waits for the session's lock must not have it carried out, but its cancel
    /// and release must still arrive: agentd does not send them again.
    func testOfAClientThatIsGoneOnlyTheCancelAndReleaseAreSent() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("gone-\(getpid())").path
        defer { try? FileManager.default.removeItem(atPath: dir) }
        let endpoint = "\(dir)/cc.sock", methods = ["desktop_act", "desktop_cancel", "desktop_release"], sent = SentEvents()
        let reached = expectation(description: "the requests reached the session"), hungUp = DispatchSemaphore(value: 0)
        let written = expectation(description: "the session wrote")
        reached.expectedFulfillmentCount = methods.count
        written.expectedFulfillmentCount = methods.count
        Events.connect { name, data, live in
            reached.fulfill()
            hungUp.wait()
            if live() { sent.add(name, data) }
            written.fulfill()
        }
        defer { Events.connect { _, _, _ in } }
        _ = try ControlListen.listen(["endpoint": endpoint], liveRequest)
        defer { ControlListen.stop() }
        ControlListen.answered([:])
        let clients = methods.map { method in
            let client = socket(AF_UNIX, SOCK_STREAM, 0)
            XCTAssertEqual(ControlListen.withAddress(endpoint) { connect(client, $0, $1) }, 0)
            XCTAssertTrue(writeAll(client, Data("{\"method\":\"\(method)\"}\n".utf8)))
            return client
        }
        wait(for: [reached], timeout: 5)
        clients.forEach { close($0) }
        Thread.sleep(forTimeInterval: 0.2)
        methods.forEach { _ in hungUp.signal() }
        wait(for: [written], timeout: 5)
        XCTAssertEqual(sent.all.compactMap { ($0.data["request"] as? [String: Any])?["method"] as? String }.sorted(),
                       ["desktop_cancel", "desktop_release"])
    }

    func testAWatchHoldsItsEventsUntilItsAnswerIsOut() {
        let sent = SentEvents()
        Events.connect { name, data, live in if live() { sent.add(name, data) } }
        defer { Events.connect { _, _, _ in } }
        let state = WatchState(), generation = state.start()
        state.send("first", [:], generation)
        state.send("second", [:], generation)
        XCTAssertEqual(sent.all.count, 0, "nothing goes before the answer")
        state.answered()
        XCTAssertTrue(sent.wait(for: 2, 2))
        state.stop()
        let restarted = state.start()
        state.send("old", [:], generation)
        state.answered()
        state.send("third", [:], restarted)
        XCTAssertTrue(sent.wait(for: 3, 2))
        XCTAssertEqual(sent.all.map(\.name), ["first", "second", "third"])
    }

    /// A front app or lock change right after the watch's answer reaches the shell, and none after its stop.
    func testTheWorkspaceAndPresenceWatchesSendTheirNotifications() {
        let sent = SentEvents()
        Events.connect { name, data, live in if live() { sent.add(name, data) } }
        defer { Events.connect { _, _, _ in } }
        for (op, notification, event) in [("workspace.watch", NSWorkspace.activeSpaceDidChangeNotification, "workspace.changed"),
                                          ("presence.watch", NSWorkspace.sessionDidResignActiveNotification, "presence.edge")] {
            let handler = Ops.handler(op)!, before = sent.all.count
            XCTAssertNil(code { try handler.run(["enabled": true], liveRequest) })
            handler.answered?([:])
            NSWorkspace.shared.notificationCenter.post(name: notification, object: nil)
            XCTAssertTrue(sent.wait(for: before + 1, 2), op)
            XCTAssertEqual(sent.all.last?.name, event)
            XCTAssertNil(code { try handler.run(["enabled": false], liveRequest) })
            NSWorkspace.shared.notificationCenter.post(name: notification, object: nil)
            XCTAssertFalse(sent.wait(for: before + 2, 0.1), "\(op) went on after its stop")
        }
        XCTAssertEqual(sent.all.last?.data["edge"] as? String, "lock")
    }
}
