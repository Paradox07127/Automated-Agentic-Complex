// The pure parts of the control ops: snapshots and their lifetime, an observation's lines, elements, limits, diff, focus
// and pointer over a made-up window, what counts as pressable, which apps get an accessibility switch, the params checks
// of control.act, the events click and scroll post (recorded, never posted), control.listen's path, line and peer checks,
// and a watch's events waiting for its answer. Opens no window and sends no input.
import ApplicationServices
import Carbon
import CoreGraphics
import Darwin
@testable import HelperCore
import XCTest

/// An element of a made-up window, walked the way `control.observe` walks one.
private final class Fake: Hashable {
    let node: TreeNode
    let children: [Fake]
    private(set) weak var parent: Fake?

    init(_ node: TreeNode, _ children: [Fake] = []) {
        self.node = node
        self.children = children
        for child in children { child.parent = self }
    }

    static func == (a: Fake, b: Fake) -> Bool { a === b }
    func hash(into hasher: inout Hasher) { hasher.combine(ObjectIdentifier(self)) }
}

final class ControlTests: XCTestCase {
    private let target = ControlTarget(pid: 42, appId: "com.example.app", windowId: 7,
                                       bounds: CGRect(x: 100, y: 50, width: 300, height: 200), launchedAt: 1)
    private let element = AXUIElementCreateApplication(42)

    private func at(_ x: CGFloat, _ y: CGFloat, _ width: CGFloat = 40, _ height: CGFloat = 20) -> CGRect {
        CGRect(x: x, y: y, width: width, height: height)
    }

    /// The window frame of `target`, holding `children`.
    private func window(_ children: [Fake]) -> Fake {
        Fake(TreeNode(role: "AXWindow", title: "notes.txt", frame: target.bounds), children)
    }

    private func walk(_ root: Fake, maxLines: Int = C12Ops.Limits.controlObserveMaxLines,
                      maxScalars: Int = C12Ops.Limits.controlObserveMaxScalars, names: Bool = true, focus: Fake? = nil,
                      pointer: Fake? = nil, stop: @escaping () -> Bool = { false }) -> TreeWalk<Fake> {
        var text = Control.lineText
        text.names = names
        return WindowTree.outline(root, read: { Control.keeps($0.node, in: self.target.bounds) ? ($0.node, $0.children) : nil },
                                  focus: { $0 === focus }, pointer: { $0 === pointer }, maxLines: maxLines, maxScalars: maxScalars,
                                  text: text, stop: stop)
    }

    private func buttons(_ count: Int, title: (Int) -> String = { "B\($0)" }) -> [Fake] {
        (0..<count).map { Fake(TreeNode(role: "AXButton", title: title($0), frame: at(120, 60), actions: ["AXPress"])) }
    }

    private func answer(_ walked: TreeWalk<Fake>, skipped: Bool = false, previous: [TreeLine]? = nil, focused: Int? = nil,
                        pointer: Int? = nil) -> [String: Any] {
        Control.answer(walked, skipped: skipped, target: target, previous: previous, focused: focused, pointer: pointer)
    }

    private func ids(_ answer: [String: Any]) -> [String] {
        ((answer["elements"] as? [[String: Any]]) ?? []).compactMap { $0["element_id"] as? String }
    }

    func testSnapshotsLiveTheLifetimeTheyWereTakenWith() {
        let snapshots = ControlSnapshots(prefix: "t")
        let id = snapshots.add(target, ["0": element], lines: [], text: true, now: 100, lifetime: 15)
        XCTAssertEqual(id, "o-t-1")
        XCTAssertEqual(snapshots.find(id, now: 114.9)?.target, target)
        XCTAssertNotNil(snapshots.find(id, now: 114.9)?.elements["0"])
        XCTAssertNil(snapshots.find(id, now: 115))
        XCTAssertNil(snapshots.find(id, now: 99), "a clock that went back does not revive a snapshot")
    }

    func testASixtySecondSnapshotStillAnswersAndIsABaseAfterTwentySeconds() {
        let snapshots = ControlSnapshots(prefix: "t")
        let lines = walk(window([])).lines
        let id = snapshots.add(target, ["0": element], lines: lines, text: true, now: 100, lifetime: 60)
        XCTAssertNotNil(snapshots.find(id, now: 120)?.elements["0"], "control.act and control.read still find it")
        XCTAssertEqual(snapshots.lines(id, of: target, text: true, now: 120), lines, "it is still a base for a diff")
        XCTAssertNil(snapshots.find(id, now: 160))
        XCTAssertNil(snapshots.lines(id, of: target, text: true, now: 160))
        let other = snapshots.add(target, [:], lines: lines, text: true, now: 121, lifetime: 60)
        XCTAssertNotNil(snapshots.find(id, now: 121), "a later snapshot does not drop it")
        XCTAssertNotNil(snapshots.find(other, now: 121))
    }

    func testAOneSecondSnapshotIsStaleAfterTwoSeconds() {
        let snapshots = ControlSnapshots(prefix: "t")
        let lines = walk(window([])).lines
        let id = snapshots.add(target, ["0": element], lines: lines, text: true, now: 100, lifetime: 1)
        XCTAssertNotNil(snapshots.find(id, now: 100.5))
        XCTAssertNil(snapshots.find(id, now: 102))
        XCTAssertNil(snapshots.lines(id, of: target, text: true, now: 102))
    }

    func testObserveRefusesALifetimeOutsideItsBounds() {
        for lifetime: Any in [999, 300_001, "60000"] {
            guard case let .failure(code, _, _) = Control.observe(["pid": 42, "window_id": 7, "lifetime_ms": lifetime], cancelled: { false }) else {
                return XCTFail("observe answered lifetime_ms \(lifetime)")
            }
            XCTAssertEqual(code, "bad_request", "lifetime_ms \(lifetime)")
        }
    }

    func testSixteenSnapshotsAreKeptAndAnActionEndsThemAll() {
        let snapshots = ControlSnapshots(prefix: "t")
        let ids = (0..<17).map { snapshots.add(target, [:], lines: [], text: true, now: 100 + Double($0) / 10, lifetime: 15) }
        XCTAssertNil(snapshots.find(ids[0], now: 102), "the oldest goes when a seventeenth comes")
        XCTAssertTrue(ids.dropFirst().allSatisfy { snapshots.find($0, now: 102) != nil })
        snapshots.invalidate()
        XCTAssertTrue(ids.allSatisfy { snapshots.find($0, now: 102) == nil })
    }

    func testSnapshotIdsOfAnotherHelperAreStale() {
        let first = ControlSnapshots(), second = ControlSnapshots()
        let id = first.add(target, [:], lines: [], text: true, now: 100, lifetime: 15)
        XCTAssertNotNil(first.find(id, now: 100))
        XCTAssertNil(second.find(id, now: 100))
        XCTAssertNotEqual(second.add(target, [:], lines: [], text: true, now: 100, lifetime: 15), id)
    }

    func testLinesAreNumberedAndEmptyContainersTakeNoNumberAndNoElement() {
        let root = window([
            Fake(TreeNode(role: "AXGroup", frame: at(110, 60, 200, 100)), [
                Fake(TreeNode(role: "AXButton", title: "Save", frame: at(120, 70), actions: ["AXPress"])),
            ]),
            Fake(TreeNode(role: "AXTextField", value: "milk", frame: at(120, 100, 100, 20))),
        ])
        let got = answer(walk(root))
        XCTAssertEqual(got["tree"] as? String, "0 window notes.txt\n\t1 button Save\n\t2 text field, Value: milk")
        XCTAssertEqual(got["mode"] as? String, "full")
        XCTAssertEqual(got["lines"] as? Int, 3)
        XCTAssertEqual(got["truncated"] as? Bool, false)
        XCTAssertEqual(ids(got), ["0", "1", "2"], "the bare group has no entry")
        let button = (got["elements"] as? [[String: Any]])?[1] ?? [:]
        XCTAssertEqual(button["role"] as? String, "AXButton")
        XCTAssertEqual(button["actions"] as? [String], ["AXPress"])
        XCTAssertEqual(button["enabled"] as? Bool, true)
        XCTAssertEqual(button["bounds"] as? [String: Double], ["x": 20, "y": 20, "width": 40, "height": 20], "in window coordinates")
        XCTAssertNil(button["title"])
        XCTAssertNil(button["value"])
    }

    func testPasswordFieldsAndElementsOutsideTheWindowAreLeftOutWithTheirChildren() {
        let root = window([
            Fake(TreeNode(role: "AXTextField", subrole: "AXSecureTextField", frame: at(120, 60)),
                 [Fake(TreeNode(role: "AXStaticText", value: "hunter2", frame: at(120, 60)))]),
            Fake(TreeNode(role: "AXGroup", title: "Off", frame: at(900, 900)), [Fake(TreeNode(role: "AXButton", title: "Far"))]),
            Fake(TreeNode(role: "AXButton", title: "Here", frame: at(120, 120))),
        ])
        XCTAssertEqual(answer(walk(root))["tree"] as? String, "0 window notes.txt\n\t1 button Here")
    }

    func testWithoutTextTheLinesHaveNoNamesOrValues() {
        let root = window([Fake(TreeNode(role: "AXTextField", title: "Name", description: "who", value: "milk", frame: at(120, 60)))])
        XCTAssertEqual(answer(walk(root, names: false))["tree"] as? String, "0 window\n\t1 text field")
    }

    func testBareStructuralElementsTakeNoLineAndTheirChildrenTakeTheirDepth() {
        let tools = Fake(TreeNode(role: "AXGroup", title: "Tools", frame: at(110, 60)), buttons(1, title: { _ in "C" }))
        let root = window([
            Fake(TreeNode(role: "AXCell", frame: at(110, 60)), [Fake(TreeNode(role: "AXStaticText", value: "z", frame: at(110, 60)))]),
            Fake(TreeNode(role: "AXImage", frame: at(110, 60))),
            Fake(TreeNode(role: "AXGroup", disabled: true, expanded: false, frame: at(110, 60)), buttons(2, title: { "AB".map(String.init)[$0] })),
            tools,
            Fake(TreeNode(role: "AXImage", description: "logo", frame: at(110, 60))),
            Fake(TreeNode(role: "AXRow", frame: at(110, 60))),
            Fake(TreeNode(role: "AXCell", selected: true, frame: at(110, 60))),
        ])
        XCTAssertEqual(walk(root).lines.map(\.text), [
            "0 window notes.txt", "\t1 static text, Value: z", "\t2 button A", "\t3 button B", "\t4 group Tools", "\t\t5 button C",
            "\t6 image logo", "\t7 row", "\t8 cell (selected)",
        ])
        let focus = Fake(TreeNode(role: "AXGroup", frame: at(110, 60)))
        XCTAssertEqual(walk(window([focus]), focus: focus).lines.map(\.text), ["0 window notes.txt", "\t1 group"], "the focus keeps its line")
        let pressable = Fake(TreeNode(role: "AXCell", frame: at(110, 60), actions: ["AXPress"]))
        XCTAssertEqual(walk(window([pressable])).lines.count, 2, "a pressable cell keeps its line")
    }

    func testOverTheLimitsTheMiddleOfALongRunIsLeftOutAndTheFocusStays() throws {
        let list = Fake(TreeNode(role: "AXList", frame: at(110, 60)), buttons(40))
        let focus = list.children[25]
        let walked = walk(window([list]), maxLines: 41, focus: focus)
        XCTAssertFalse(walked.truncated, "leaving out siblings alone is no truncation")
        let lines = walked.lines.map(\.text)
        XCTAssertEqual(lines.count, 30)
        XCTAssertEqual(Array(lines[2...3]), ["\t\t2 button B0", "\t\t3 button B1"])
        XCTAssertEqual(Array(lines[21...28]), ["\t\t21 button B19", "\t\t… 5 more", "\t\t22 button B25", "\t\t… 9 more",
                                               "\t\t23 button B35", "\t\t24 button B36", "\t\t25 button B37", "\t\t26 button B38"])
        XCTAssertEqual(walked.nodes.count, 28, "a … line has no number")
        XCTAssertTrue(walked.nodes[22].element === focus)
        XCTAssertEqual(ids(answer(walked)), (0..<28).map(String.init), "a … line has no element")
        let same = walk(window([list]), maxLines: 41, focus: focus)
        XCTAssertEqual(WindowTree.diff(walked.lines, same.lines), [], "… lines are compared as lines")
        let pointer = walk(window([list]), maxLines: 41, pointer: list.children[30])
        XCTAssertTrue(pointer.lines.contains { $0.text == "\t\t22 button B30" }, "so does the element under the pointer")
        XCTAssertEqual(walk(window([list])).lines.count, 42, "within the limits nothing is left out")
    }

    func testASecondRoundLeavesOutMoreAndOnlyThenIsTheTreeCut() {
        let list = Fake(TreeNode(role: "AXList", frame: at(110, 60)), buttons(40))
        let second = walk(window([list]), maxLines: 20, focus: list.children[25])
        XCTAssertFalse(second.truncated)
        XCTAssertEqual(second.lines.map(\.text).suffix(6), ["\t\t9 button B7", "\t\t… 17 more", "\t\t10 button B25", "\t\t… 12 more",
                                                             "\t\t11 button B38", "\t\t12 button B39"])
        let cut = walk(window([list]), maxLines: 10, focus: list.children[25])
        XCTAssertTrue(cut.truncated)
        XCTAssertEqual(cut.lines.count, 10)
        XCTAssertEqual(cut.nodes.count, 10)
        XCTAssertEqual(answer(cut)["truncated"] as? Bool, true)
    }

    func testATextOrImageThatRepeatsTheNameOfItsLineTakesNoLine() {
        func button(_ title: String, _ children: [Fake]) -> Fake {
            Fake(TreeNode(role: "AXButton", title: title, frame: at(120, 60), actions: ["AXPress"]), children)
        }
        func text(_ value: String, actions: [String] = ["AXPress"]) -> Fake {
            Fake(TreeNode(role: "AXStaticText", value: value, frame: at(120, 60), actions: actions))
        }
        let focus = text("Open")
        let root = window([
            button("Send", [text(" Send ")]),
            button("Send now", [Fake(TreeNode(role: "AXGroup", frame: at(120, 60)), [text("now")]),
                                Fake(TreeNode(role: "AXImage", description: "Send", frame: at(120, 60)))]),
            button("Save", [text("Save as…")]),
            button("Open", [focus]),
            button("Copy", [Fake(TreeNode(role: "AXStaticText", value: "Copy", selected: true, frame: at(120, 60)))]),
            button("Cut", [Fake(TreeNode(role: "AXStaticText", value: "Cut", frame: at(120, 60)), [text("Cut")])]),
            Fake(TreeNode(role: "AXGroup", frame: at(120, 60)), [text("notes"), text("memo")]),
        ])
        XCTAssertEqual(walk(root, focus: focus).lines.map(\.text), [
            "0 window notes.txt",
            "\t1 button Send",
            "\t2 button Send now",
            "\t3 button Save", "\t\t4 static text, Value: Save as…",
            "\t5 button Open", "\t\t6 static text, Value: Open",
            "\t7 button Copy", "\t\t8 static text, Value: Copy (selected)",
            "\t9 button Cut", "\t\t10 static text, Value: Cut", "\t\t\t11 static text, Value: Cut",
            "\t12 static text, Value: notes", "\t13 static text, Value: memo",
        ], "the line a text is under is the one it shows under, past bare containers; under the window, which cannot be pressed, a text in its name stays")
    }

    func testTitlesAndValuesAreCutAndTheLineAndScalarLimitsTruncate() {
        let long = window([Fake(TreeNode(role: "AXTextField", title: String(repeating: "t", count: 300),
                                         value: String(repeating: "v", count: 600), frame: at(120, 60)))])
        let line = walk(long).lines[1].text
        XCTAssertEqual(line, "\t1 text field " + String(repeating: "t", count: 256) + ", Value: " + String(repeating: "v", count: 512))
        // Twelve children at each level: no run is long enough to leave out.
        func grid(_ title: String) -> Fake {
            window((0..<12).map { g in
                Fake(TreeNode(role: "AXGroup", title: "G\(g)", frame: at(120, 60)),
                     (0..<12).map { h in Fake(TreeNode(role: "AXGroup", title: "H\(h)", frame: at(120, 60)), buttons(12, title: { "\(title)\($0)" })) })
            })
        }
        let lines = walk(grid("B"))
        XCTAssertEqual(lines.lines.count, C12Ops.Limits.controlObserveMaxLines)
        XCTAssertEqual(answer(lines)["truncated"] as? Bool, true)
        let scalars = walk(grid(String(repeating: "w", count: 200)))
        XCTAssertLessThan(scalars.lines.count, C12Ops.Limits.controlObserveMaxLines)
        XCTAssertLessThanOrEqual(scalars.lines.map { $0.text.unicodeScalars.count + 1 }.reduce(0, +), C12Ops.Limits.controlObserveMaxScalars)
        XCTAssertGreaterThan(scalars.lines.map { $0.text.unicodeScalars.count + 1 }.reduce(0, +),
                             C12Ops.Limits.controlObserveMaxScalars - 220, "cut at the scalar limit, not before")
        XCTAssertEqual(answer(scalars)["truncated"] as? Bool, true)
        let few = walk(window([]))
        XCTAssertEqual(answer(few)["truncated"] as? Bool, false)
        XCTAssertEqual(answer(few, skipped: true)["truncated"] as? Bool, true, "a subtree that timed out truncates the tree")
        var reads = 0
        let stopped = walk(grid("B"), stop: { reads += 1; return reads > 5 })
        XCTAssertTrue(stopped.truncated, "a walk out of time is truncated")
        XCTAssertGreaterThan(stopped.lines.count, 0)
    }

    func testAWindowOfFifteenHundredElementsIsLaidOutWellWithinTheWalksSecond() {
        // Twice the 770 elements of the Electron windows that overran the limits: 10 groups of 77 bare cells, a named button in each.
        let root = window((0..<10).map { g in
            Fake(TreeNode(role: "AXGroup", title: "Section \(g)", frame: at(120, 60)), buttons(77, title: { "Button \(g)-\($0) of the page" }).map {
                Fake(TreeNode(role: "AXCell", frame: at(120, 60)), [$0])
            })
        })
        let start = Date()
        let walked = walk(root)
        let seconds = Date().timeIntervalSince(start)
        XCTAssertFalse(walked.truncated)
        XCTAssertLessThanOrEqual(walked.lines.count, 600)
        XCTAssertLessThan(seconds, Control.walkSeconds / 10, "\(seconds) s for the layout alone")
    }

    func testAgainstAnEarlierSnapshotOfTheWindowOnlyTheChangedLinesAreSentAndEveryElementStays() {
        let before = walk(window([Fake(TreeNode(role: "AXTextField", value: "milk", frame: at(120, 60))),
                                  Fake(TreeNode(role: "AXButton", title: "A", frame: at(120, 90), actions: ["AXPress"]))]))
        let after = walk(window([Fake(TreeNode(role: "AXTextField", value: "eggs", frame: at(120, 60))),
                                 Fake(TreeNode(role: "AXButton", title: "A", frame: at(120, 90), actions: ["AXPress"]))]))
        let snapshots = ControlSnapshots(prefix: "t")
        let id = snapshots.add(target, [:], lines: before.lines, text: true, now: 100, lifetime: 15)
        snapshots.invalidate()
        XCTAssertNil(snapshots.find(id, now: 101))
        let previous = snapshots.lines(id, of: target, text: true, now: 101)
        XCTAssertEqual(previous, before.lines, "an action ends the elements, not the lines a diff needs")
        let got = answer(after, previous: previous)
        XCTAssertEqual(got["mode"] as? String, "diff")
        XCTAssertEqual(got["tree"] as? String, "~\t1 text field, Value: eggs")
        XCTAssertEqual(got["lines"] as? Int, 3)
        XCTAssertEqual(ids(got), ["0", "1", "2"], "the unchanged lines keep their elements")
        let same = answer(after, previous: after.lines)
        XCTAssertEqual(same["mode"] as? String, "diff")
        XCTAssertEqual(same["tree"] as? String, "")
        let other = ControlTarget(pid: 42, appId: "com.example.app", windowId: 8, bounds: target.bounds, launchedAt: 1)
        XCTAssertNil(snapshots.lines(id, of: other, text: true, now: 101), "a snapshot of another window gives no diff")
        XCTAssertNil(snapshots.lines(id, of: target, text: true, now: 115))
        XCTAssertEqual(answer(after, skipped: true, previous: previous)["mode"] as? String, "full")
    }

    func testAnObservationWithoutTextIsNoDiffAgainstOneWithText() {
        let with = walk(window([Fake(TreeNode(role: "AXTextField", value: "milk", frame: at(120, 60))),
                                Fake(TreeNode(role: "AXButton", title: "Pay Alice", frame: at(120, 90), actions: ["AXPress"]))]))
        let without = walk(window([Fake(TreeNode(role: "AXTextField", value: "milk", frame: at(120, 60)))]), names: false)
        let snapshots = ControlSnapshots(prefix: "t")
        let id = snapshots.add(target, [:], lines: with.lines, text: true, now: 100, lifetime: 15)
        let got = answer(without, previous: snapshots.lines(id, of: target, text: false, now: 101))
        XCTAssertEqual(got["mode"] as? String, "full")
        XCTAssertEqual(got["tree"] as? String, "0 window\n\t1 text field", "the removed lines of the observation with text")
        let bare = snapshots.add(target, [:], lines: without.lines, text: false, now: 100, lifetime: 15)
        XCTAssertNil(snapshots.lines(bare, of: target, text: true, now: 101), "nor one with text against one without")
        XCTAssertEqual(snapshots.lines(bare, of: target, text: false, now: 101), without.lines)
    }

    func testTheFocusIsTheLineOfTheFocusedElementOrOfItsNearestNumberedAncestor() {
        let field = Fake(TreeNode(role: "AXTextField", value: "milk", frame: at(120, 60)))
        let inner = Fake(TreeNode(role: "AXStaticText", value: "x", frame: at(120, 90)))
        let secure = Fake(TreeNode(role: "AXTextField", subrole: "AXSecureTextField", frame: at(120, 90)), [inner])
        let list = Fake(TreeNode(role: "AXList", frame: at(110, 60, 200, 100)), [field, secure])
        let walked = walk(window([list]))
        let ids = walked.ids
        XCTAssertEqual(Control.line(of: field, in: ids, parent: { $0.parent }), 2)
        XCTAssertEqual(Control.line(of: inner, in: ids, parent: { $0.parent }), 1, "a password field's inside counts as its list")
        let elsewhere = Fake(TreeNode(role: "AXWindow"), [Fake(TreeNode(role: "AXButton"))])
        XCTAssertNil(Control.line(of: elsewhere.children[0], in: ids, parent: { $0.parent }), "a focus in another window")
        XCTAssertNil(Control.line(of: nil, in: ids, parent: { $0.parent }))
        let got = answer(walked, focused: 2)
        XCTAssertEqual(got["focused"] as? String, "2")
        XCTAssertTrue(answer(walked)["focused"] is NSNull)
    }

    func testThePointerIsTheDeepestNumberedElementUnderItOnTheWindow() {
        let text = Fake(TreeNode(role: "AXStaticText", value: "deep", frame: at(130, 70, 10, 10)))
        let row = Fake(TreeNode(role: "AXRow", frame: at(120, 60)), [text])
        let walked = walk(window([Fake(TreeNode(role: "AXGroup", frame: at(110, 55, 200, 100)), [row])]))
        XCTAssertEqual(walked.lines.map(\.text), ["0 window notes.txt", "\t1 row", "\t\t2 static text, Value: deep"])
        XCTAssertEqual(Control.line(of: text, in: walked.ids, parent: { $0.parent }), 2)
        XCTAssertEqual(answer(walked, pointer: 2)["pointer"] as? String, "2")
        func listed(_ id: Int, pid: Int32 = 42, _ bounds: CGRect, layer: Int = 0) -> Windows.Window {
            Windows.Window(id: id, pid: pid, bounds: bounds, layer: layer, alpha: 1, title: nil, owner: nil)
        }
        let mine = listed(7, target.bounds), menu = listed(90, pid: 1, at(0, 0, 2000, 2000), layer: 101)
        let point = CGPoint(x: 150, y: 80)
        XCTAssertTrue(Control.over(point, [menu, mine], target: target), "windows above the normal level do not count")
        XCTAssertFalse(Control.over(point, [listed(8, pid: 9, at(140, 70, 50, 50)), mine], target: target), "another app's window covers it")
        XCTAssertFalse(Control.over(CGPoint(x: 10, y: 10), [mine], target: target))
    }

    func testAnElementWithANonFinitePositionHasALineButNoBounds() throws {
        var origin = CGPoint(x: CGFloat.nan, y: 10), size = CGSize(width: CGFloat.infinity, height: 20)
        let position = try XCTUnwrap(AXValueCreate(.cgPoint, &origin)), extent = try XCTUnwrap(AXValueCreate(.cgSize, &size))
        let frame = AXReader.rect(position, extent)
        XCTAssertNil(frame)
        let got = answer(walk(window([Fake(TreeNode(role: "AXButton", title: "Lost", frame: frame, actions: ["AXPress"])),
                                      Fake(TreeNode(role: "AXStaticText", value: "nowhere", frame: frame))])))
        XCTAssertEqual(got["tree"] as? String, "0 window notes.txt\n\t1 button Lost\n\t2 static text, Value: nowhere")
        let elements = (got["elements"] as? [[String: Any]]) ?? []
        XCTAssertEqual(ids(got), ["0", "1"], "a line with neither a frame nor an action has no entry")
        XCTAssertNil(elements.last?["bounds"])
        XCTAssertNotNil(try JSONSerialization.data(withJSONObject: got))
    }

    func testPressConfirmAndPickArePressAndShowMenuIsKept() {
        XCTAssertEqual(Control.actions(["AXPress"]), ["AXPress"])
        XCTAssertEqual(Control.actions(["AXConfirm"]), ["AXPress"])
        XCTAssertEqual(Control.actions(["AXShowMenu", "AXPick"]), ["AXPress", "AXShowMenu"])
        XCTAssertEqual(Control.actions(["AXShowMenu"]), ["AXShowMenu"])
        XCTAssertEqual(Control.actions(["AXScrollToVisible", "AXRaise"]), [])
        XCTAssertEqual(Control.pressAction(["AXShowMenu", "AXConfirm", "AXPress"]), "AXConfirm")
        XCTAssertNil(Control.pressAction(["AXShowMenu"]))
    }

    func testElectronAppsAndChromiumBrowsersAreTold() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("c12-electron-\(getpid())")
        defer { try? FileManager.default.removeItem(at: dir) }
        let app = dir.appendingPathComponent("Some.app")
        try FileManager.default.createDirectory(at: app.appendingPathComponent("Contents/Frameworks/Electron Framework.framework"),
                                                withIntermediateDirectories: true)
        XCTAssertEqual(AccessibilitySwitch.kind(bundleId: "com.example.some", bundleURL: app), .electron)
        XCTAssertEqual(AccessibilitySwitch.kind(bundleId: "com.google.Chrome", bundleURL: dir.appendingPathComponent("Chrome.app")), .browser)
        XCTAssertEqual(AccessibilitySwitch.kind(bundleId: "company.thebrowser.Browser", bundleURL: nil), .browser)
        XCTAssertEqual(AccessibilitySwitch.kind(bundleId: "com.apple.TextEdit", bundleURL: dir.appendingPathComponent("TextEdit.app")), .other)
        XCTAssertFalse(AccessibilitySwitch.turnOn(getpid(), browsers: true), "the test runner is neither")
    }

    func testStartupNeedsTwoConsecutiveReadySamplesAndHonorsCancellationAndDeadline() {
        func run(_ samples: [String?], cancelAt: TimeInterval = 10) -> (calls: Int, duration: TimeInterval) {
            var now = 0.0, n = 0
            Control.settle(until: 2.2, clock: { now }, cancelled: { now >= cancelAt }, wait: { now += $0 }) {
                defer { n += 1 }
                return n < samples.count ? samples[n] : nil
            }
            return (n, now)
        }
        let ready = run([nil, "first", nil, "first", "other", "other"])
        XCTAssertEqual(ready.calls, 6)
        XCTAssertLessThan(ready.duration, 2.2)
        XCTAssertEqual(run([]).duration, 2.2, accuracy: 0.001)
        XCTAssertLessThanOrEqual(run([], cancelAt: 0.11).duration, 0.16)
        XCTAssertEqual(run(["same", "same"]).calls, 2)
    }

    func testAProcessThatDidNotTakeTheSwitchIsToldAgainAndOneThatDidIsNot() {
        let pid: Int32 = -4242
        var writes = 0, takes = false, nested: Bool?
        func turnOn(launched: Double = 5, _ kind: AccessibilitySwitch.Kind = .electron, browsers: Bool = true) -> Bool {
            AccessibilitySwitch.turnOn(pid, launched: launched, browsers: browsers, kind: { kind }) { _ in
                writes += 1
                if nested == nil { nested = AccessibilitySwitch.turnOn(pid, launched: launched, browsers: browsers, kind: { kind }) { _ in true } }
                return takes
            }
        }
        XCTAssertFalse(turnOn())
        XCTAssertEqual(nested, false, "a second write went while the first was out")
        XCTAssertEqual(writes, 1)
        takes = true
        XCTAssertTrue(turnOn(), "a write that failed is not tried again")
        XCTAssertEqual(writes, 2)
        XCTAssertFalse(turnOn())
        XCTAssertEqual(writes, 2, "a switch that took is written again")
        XCTAssertTrue(turnOn(launched: 6), "a new process of that pid")
        XCTAssertFalse(turnOn(launched: 7, .browser, browsers: false))
        XCTAssertFalse(turnOn(launched: 8, .other))
        XCTAssertEqual(writes, 3)
    }

    func testActParamsAreCheckedBeforeAnyAXCall() {
        func code(_ params: [String: Any]) -> String? {
            guard case let .failure(code, _, _)? = Control.paramsProblem(params) else { return nil }
            return code
        }
        XCTAssertEqual(code(["action": "press"]), "element_required")
        XCTAssertNil(code(["action": "press", "element_id": "e1"]))
        XCTAssertEqual(code(["action": "type", "element_id": "e1"]), "invalid_text")
        XCTAssertEqual(code(["action": "set_value", "element_id": "e1", "text": String(repeating: "é", count: 2049)]), "invalid_text")
        XCTAssertNil(code(["action": "set_value", "element_id": "e1", "text": String(repeating: "é", count: 2048)]))
        XCTAssertEqual(code(["action": "set_value", "text": "x"]), "element_required")
        XCTAssertEqual(code(["action": "click", "x": 1]), "invalid_point")
        XCTAssertNil(code(["action": "click", "x": 1, "y": 2.5]))
        XCTAssertEqual(code(["action": "scroll", "x": 1, "y": 2]), "invalid_scroll")
        XCTAssertNil(code(["action": "scroll", "x": 1, "y": 2, "delta_y": -3]))
    }

    func testReadRefusesWhileSecureInputIsOn() {
        let was = Control.secureInputOn
        Control.secureInputOn = { true }
        defer { Control.secureInputOn = was }
        let id = Control.snapshots.add(target, ["0": element], lines: [], text: true, now: Date().timeIntervalSince1970, lifetime: 15)
        guard case let .failure(code, _, _) = Control.read(["snapshot_id": id, "element_id": "0"], cancelled: { false }) else { return XCTFail("read answered") }
        XCTAssertEqual(code, "secure_input")
    }

    func testTheSelectionIsReadOnlyAfterTheFocusRoleWasRead() {
        XCTAssertFalse(Control.readsSelection(role: nil, subrole: nil, title: nil, description: nil, timedOut: false),
                       "a focus whose attributes did not come back was read")
        XCTAssertFalse(Control.readsSelection(role: "AXTextField", subrole: nil, title: "Name", description: nil, timedOut: true))
        XCTAssertTrue(Control.readsSelection(role: "AXTextField", subrole: nil, title: "Name", description: nil, timedOut: false))
        XCTAssertFalse(Control.readsSelection(role: "AXTextField", subrole: "AXSecureTextField", title: "Name", description: nil,
                                              timedOut: false))
    }

    func testAnEmptyOrUncertainWalkCannotVouchForTheImage() {
        let line = TreeLine(depth: 0, id: 0, head: "AXWindow notes.txt", tail: "")
        XCTAssertFalse(Control.Walked(tree: TreeWalk(lines: [line])).imageSensitive)
        XCTAssertTrue(Control.Walked(tree: TreeWalk()).imageSensitive, "an empty walk vouched for the image")
        XCTAssertTrue(Control.Walked(tree: TreeWalk(lines: [line]), uncertain: true).imageSensitive,
                      "a walk that left out a subtree after an AX error vouched for the image")
    }

    func testClickIsADownAndAnUpAtThePointWithTheMarker() throws {
        let events = try XCTUnwrap(ControlInput.events("click", at: CGPoint(x: 112.5, y: 90), window: 7, origin: .zero))
        XCTAssertEqual(events.map(\.type), [.leftMouseDown, .leftMouseUp])
        for event in events {
            XCTAssertEqual(event.location, CGPoint(x: 112.5, y: 90))
            XCTAssertEqual(event.getIntegerValueField(.eventSourceUserData), InputWatch.marker)
        }
    }

    func testMouseEventsCarryTheirWindowAndTheirPointInIt() throws {
        typealias Getter = @convention(c) (CGEvent) -> CGPoint
        let location = try XCTUnwrap(dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventGetWindowLocation"))
        let windowLocation = unsafeBitCast(location, to: Getter.self)
        let point = CGPoint(x: 130, y: 90), origin = CGPoint(x: 100, y: 50)
        var events: [CGEvent] = []
        for action in ["click", "right_click", "double_click", "scroll"] {
            events += try XCTUnwrap(ControlInput.events(action, at: point, deltaY: 5, window: 4321, origin: origin))
        }
        events += try XCTUnwrap(ControlInput.drag(from: point, to: point, window: 4321, origin: origin))
        for event in events {
            XCTAssertEqual(event.getIntegerValueField(ControlInput.windowNumberField), 4321, "\(event.type)")
            XCTAssertEqual(windowLocation(event), CGPoint(x: 30, y: 40), "\(event.type)")
        }
    }

    /// `Foreground` with `inFront` answering `front` (given how many raises were made) and raises counted.
    private func foreground(wait: TimeInterval = 1, front: @escaping (Int) -> Bool, _ body: (() -> Int) -> Void) {
        let was = (Foreground.inFront, Foreground.raise, Foreground.wait)
        defer { (Foreground.inFront, Foreground.raise, Foreground.wait) = was }
        var raised = 0
        Foreground.inFront = { _, _ in front(raised) }
        Foreground.raise = { _, _ in raised += 1 }
        Foreground.wait = wait
        body { raised }
    }

    func testAWindowInFrontIsActedOnWithoutARaise() {
        foreground(front: { _ in true }) { raised in
            var commits = 0
            XCTAssertTrue(Foreground.bring(target, element, Request(cancelled: { false }, commit: { commits += 1; return true })))
            XCTAssertEqual(raised(), 0)
            XCTAssertEqual(commits, 0, "a window in front is no side effect to commit")
        }
    }

    func testACancelledActionRaisesNothing() {
        foreground(front: { _ in false }) { raised in
            XCTAssertFalse(Foreground.bring(target, element, cancelledRequest))
            XCTAssertEqual(raised(), 0, "the window was raised after the cancel")
        }
    }

    func testACancelWhileTheWindowComesUpEndsTheWaitAndTheActionDoesNotGo() {
        var cancelled = false
        let request = Request(cancelled: { cancelled }, commit: { true })
        foreground(wait: 1, front: { raised in
            if raised > 0 { cancelled = true }
            return false
        }) { raised in
            let start = Date()
            XCTAssertFalse(Foreground.bring(target, element, request))
            XCTAssertEqual(raised(), 1)
            XCTAssertLessThan(Date().timeIntervalSince(start), 0.5, "the wait went on after the cancel")
        }
        var acted = false
        guard case .failure("cancelled", _, _) = Control.perform(request, { acted = true; return .success([:]) }) else {
            return XCTFail("an action cancelled after its raise answered")
        }
        XCTAssertFalse(acted, "the action went after a cancel that came past the raise's commit")
    }

    func testAWindowBehindIsRaisedOnceAndActedOnOnceInFront() {
        foreground(front: { $0 > 0 }) { raised in
            XCTAssertTrue(Foreground.bring(target, element, liveRequest))
            XCTAssertEqual(raised(), 1)
        }
    }

    func testAWindowThatStaysBehindIsRefusedAfterTheWait() {
        foreground(wait: 0.1, front: { _ in false }) { raised in
            let start = Date()
            XCTAssertFalse(Foreground.bring(target, element, liveRequest))
            XCTAssertEqual(raised(), 1)
            XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(start), 0.1)
        }
    }

    func testAStreamingActOnAWindowThatLeftTheFrontRaisesNothingAndIsRefused() {
        foreground(wait: 0.1, front: { _ in false }) { raised in
            XCTAssertEqual(Control.front(target, element, liveRequest, raise: false, clear: nil).flatMap(code), "foreground_required")
            XCTAssertEqual(raised(), 0, "a streaming act raised the window")
        }
        foreground(wait: 0.1, front: { _ in true }) { raised in
            XCTAssertEqual(Control.front(target, element, liveRequest, raise: false, clear: { false }).flatMap(code), "occluded_target")
            XCTAssertNil(Control.front(target, element, liveRequest, raise: false, clear: { true }))
            XCTAssertEqual(raised(), 0)
        }
    }

    func testReadGivesASwitchsNumberAsTheTreeShowsIt() {
        XCTAssertEqual(WindowTree.valueText("Helvetica" as CFString), "Helvetica")
        XCTAssertEqual(WindowTree.valueText(NSNumber(value: 1)), "1")
        XCTAssertEqual(WindowTree.valueText(NSNumber(value: 0)), "0")
        XCTAssertEqual(WindowTree.valueText(NSNumber(value: 24.5)), "24.5")
        XCTAssertNil(WindowTree.valueText(nil))
    }

    func testAPointStillCoveredAsTheWindowComesUpIsWaitedForAndClearOnceTheWindowServerFollows() {
        // AX calls the raised window focused a moment before the window server puts it over the one that covered it.
        foreground(front: { $0 > 0 }) { raised in
            var checks = 0
            XCTAssertTrue(Foreground.bring(target, element, liveRequest, clear: {
                checks += 1
                return checks > 2
            }))
            XCTAssertEqual(raised(), 1)
        }
    }

    func testAPointThatStaysCoveredInFrontIsRefusedAfterTheWait() {
        foreground(wait: 0.1, front: { _ in true }) { raised in
            let start = Date()
            XCTAssertFalse(Foreground.bring(target, element, liveRequest, clear: { false }))
            XCTAssertEqual(raised(), 1)
            XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(start), 0.1)
        }
    }

    func testRecordingRaisesNothing() {
        let was = ControlInput.record
        ControlInput.record = true
        defer { ControlInput.record = was }
        foreground(front: { _ in false }) { raised in
            XCTAssertFalse(Foreground.bring(target, element, liveRequest))
            XCTAssertEqual(raised(), 0)
        }
    }

    func testOnlyAComboBoxThatConfirmsIsConfirmedOnceItsValueIsSet() {
        XCTAssertTrue(Control.confirms(role: "AXComboBox", actions: ["AXConfirm", "AXShowMenu"]))
        XCTAssertFalse(Control.confirms(role: "AXComboBox", actions: ["AXShowMenu"]))
        XCTAssertFalse(Control.confirms(role: "AXTextField", actions: ["AXConfirm"]))
        XCTAssertFalse(Control.confirms(role: "AXTextArea", actions: ["AXConfirm"]))
        XCTAssertFalse(Control.confirms(role: nil, actions: ["AXConfirm"]))
    }

    func testAKeyForAnElementNeedsTheFocusOnItOrInsideIt() {
        let editor = Fake(TreeNode(role: "AXTextField")), field = Fake(TreeNode(role: "AXComboBox"), [editor])
        let other = Fake(TreeNode(role: "AXTextArea"))
        XCTAssertEqual(Control.line(of: field, in: [field: 0], parent: { $0.parent }), 0)
        XCTAssertEqual(Control.line(of: editor, in: [field: 0], parent: { $0.parent }), 0)
        XCTAssertNil(Control.line(of: other, in: [field: 0], parent: { $0.parent }))
        XCTAssertNil(Control.line(of: nil, in: [field: 0], parent: { $0.parent }))
    }

    func testScrollIsClampedToSixHundredAndMarked() throws {
        for (asked, sent) in [(5000, 600), (-5000, -600), (30, 30)] {
            let events = try XCTUnwrap(ControlInput.events("scroll", at: CGPoint(x: 10, y: 20), deltaY: asked, window: 7, origin: .zero))
            XCTAssertEqual(events.map(\.type), [.scrollWheel])
            XCTAssertEqual(events[0].location, CGPoint(x: 10, y: 20))
            XCTAssertEqual(events[0].getIntegerValueField(.scrollWheelEventPointDeltaAxis1), Int64(sent))
            XCTAssertEqual(events[0].getIntegerValueField(.eventSourceUserData), InputWatch.marker)
        }
    }

    func testRecordingKeepsTheEventsAndPostsNone() throws {
        let was = ControlInput.record
        ControlInput.record = true
        defer { ControlInput.record = was }
        let before = ControlInput.recorded.count
        ControlInput.post(try XCTUnwrap(ControlInput.events("click", at: CGPoint(x: -100000, y: -100000), window: 7, origin: .zero)), to: getpid())
        let recorded = ControlInput.recorded.dropFirst(before)
        XCTAssertEqual(recorded.map(\.type), [.leftMouseDown, .leftMouseUp])
        XCTAssertTrue(recorded.allSatisfy { $0.getIntegerValueField(.eventSourceUserData) == InputWatch.marker })
    }

    func testTheNewActionsParamsAreCheckedBeforeAnyAXCall() {
        func code(_ params: [String: Any]) -> String? {
            guard case let .failure(code, _, _)? = Control.paramsProblem(params) else { return nil }
            return code
        }
        XCTAssertEqual(code(["action": "key"]), "invalid_key")
        XCTAssertEqual(code(["action": "key", "key": "a", "modifiers": ["cmd", "cmd"]]), "invalid_key")
        XCTAssertNil(code(["action": "key", "key": "return"]))
        XCTAssertNil(code(["action": "key", "key": "a", "modifiers": ["cmd"], "element_id": "3"]))
        XCTAssertEqual(code(["action": "right_click", "x": 1]), "invalid_point")
        XCTAssertNil(code(["action": "double_click", "x": 1, "y": 2]))
        XCTAssertEqual(code(["action": "drag", "x": 1, "y": 2, "to_x": 3]), "invalid_point")
        XCTAssertNil(code(["action": "drag", "x": 1, "y": 2, "to_x": 3, "to_y": 4.5]))
        XCTAssertEqual(code(["action": "select", "text": "a"]), "element_required")
        XCTAssertEqual(code(["action": "select", "element_id": "1"]), "invalid_range")
        XCTAssertEqual(code(["action": "select", "element_id": "1", "text": ""]), "invalid_range")
        XCTAssertEqual(code(["action": "select", "element_id": "1", "start": 1]), "invalid_range")
        XCTAssertEqual(code(["action": "select", "element_id": "1", "text": "a", "start": 0, "length": 1]), "invalid_range")
        XCTAssertNil(code(["action": "select", "element_id": "1", "start": 0, "length": 0]))
        XCTAssertNil(code(["action": "select", "element_id": "1", "text": "milk"]))
        XCTAssertEqual(code(["action": "insert_text"]), "invalid_text")
        XCTAssertEqual(code(["action": "insert_text", "text": ""]), "invalid_text")
        XCTAssertEqual(code(["action": "insert_text", "text": String(repeating: "é", count: 2049)]), "invalid_text")
        XCTAssertNil(code(["action": "insert_text", "text": "bread"]))
        XCTAssertNil(code(["action": "insert_text", "text": "bread", "element_id": "1"]))
    }

    func testKeysThatActOutsideTheWindowAreRefusedWithMoreModifiersToo() {
        func code(_ key: String, _ modifiers: [String]) -> String? {
            guard case let .failure(code, _, _)? = Control.paramsProblem(["action": "key", "key": key, "modifiers": modifiers]) else { return nil }
            return code
        }
        for (key, modifiers) in [("q", ["cmd"]), ("tab", ["cmd"]), ("tab", ["cmd", "shift"]), ("space", ["cmd"]), ("q", ["shift", "cmd"]),
                                 ("q", ["ctrl", "cmd"]), ("escape", ["cmd", "alt"]), ("escape", ["shift", "alt", "cmd"])] {
            XCTAssertEqual(code(key, modifiers), "action_refused", "\(modifiers)+\(key)")
        }
        for (key, modifiers) in [("q", []), ("w", ["cmd"]), ("tab", []), ("tab", ["ctrl"]), ("escape", ["cmd"]), ("f4", ["alt"])] {
            XCTAssertNil(code(key, modifiers), "\(modifiers)+\(key)")
        }
        XCTAssertEqual(ControlKeys.refusal("r", ["cmd", "shift"], refused: ["cmd"]), "cmd", "an entry without a key refuses every key")
        XCTAssertNil(ControlKeys.refusal("r", ["shift"], refused: ["cmd"]))
    }

    func testEveryKeyNameOfTheProtocolHasAKeyCode() throws {
        let kind = try XCTUnwrap(C12Ops.ops.first { $0.name == "control.act" }?.optional.first { $0.name == "key" }?.kind)
        let names = kind.dropFirst(5).dropLast().split(separator: "|").map(String.init)
        XCTAssertEqual(Set(names), Set(ControlKeys.codes.keys))
    }

    func testAKeyIsADownAndAnUpWithItsCodeAndItsModifiersAsFlags() throws {
        let events = try XCTUnwrap(ControlInput.key("s", modifiers: ["cmd", "shift"]))
        XCTAssertEqual(events.map(\.type), [.keyDown, .keyUp])
        for event in events {
            XCTAssertEqual(event.getIntegerValueField(.keyboardEventKeycode), Int64(kVK_ANSI_S))
            XCTAssertEqual(event.flags.intersection([.maskCommand, .maskShift, .maskControl, .maskAlternate]), [.maskCommand, .maskShift])
            XCTAssertEqual(event.getIntegerValueField(.eventSourceUserData), InputWatch.marker)
        }
        let plain = try XCTUnwrap(ControlInput.key("return", modifiers: []))
        XCTAssertEqual(plain[0].getIntegerValueField(.keyboardEventKeycode), Int64(kVK_Return))
        XCTAssertTrue(plain[0].flags.intersection([.maskCommand, .maskShift, .maskControl, .maskAlternate]).isEmpty)
    }

    func testTypedTextGoesInChunksOfTwentyUnitsWithTheMarker() throws {
        let text = String(repeating: "ab", count: 15) + "汉字😀"
        let events = try XCTUnwrap(ControlInput.typing(text))
        XCTAssertEqual(events.map(\.type), [.keyDown, .keyUp, .keyDown, .keyUp])
        var typed = ""
        for event in events where event.type == .keyDown {
            var units = [UniChar](repeating: 0, count: 32)
            var count = 0
            event.keyboardGetUnicodeString(maxStringLength: 32, actualStringLength: &count, unicodeString: &units)
            XCTAssertLessThanOrEqual(count, 20)
            typed += String(utf16CodeUnits: units, count: count)
        }
        XCTAssertEqual(typed, text)
        XCTAssertTrue(events.allSatisfy { $0.getIntegerValueField(.eventSourceUserData) == InputWatch.marker })
    }

    func testRightAndDoubleClicksAreDownsAndUpsAtThePointWithTheMarker() throws {
        let right = try XCTUnwrap(ControlInput.events("right_click", at: CGPoint(x: 30, y: 40), window: 7, origin: .zero))
        XCTAssertEqual(right.map(\.type), [.rightMouseDown, .rightMouseUp])
        let double = try XCTUnwrap(ControlInput.events("double_click", at: CGPoint(x: 30, y: 40), window: 7, origin: .zero))
        XCTAssertEqual(double.map(\.type), [.leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp])
        XCTAssertEqual(double.map { $0.getIntegerValueField(.mouseEventClickState) }, [1, 1, 2, 2])
        for event in right + double {
            XCTAssertEqual(event.location, CGPoint(x: 30, y: 40))
            XCTAssertEqual(event.getIntegerValueField(.eventSourceUserData), InputWatch.marker)
        }
    }

    func testADragGoesDownMovesInStepsAndComesUpAtTheEnd() throws {
        let events = try XCTUnwrap(ControlInput.drag(from: CGPoint(x: 10, y: 20), to: CGPoint(x: 90, y: 60), window: 7, origin: .zero))
        let steps = C12Ops.Limits.controlActDragSteps
        XCTAssertEqual(events.map(\.type), [.leftMouseDown] + Array(repeating: .leftMouseDragged, count: steps) + [.leftMouseUp])
        XCTAssertEqual(events.first?.location, CGPoint(x: 10, y: 20))
        XCTAssertEqual(events[steps / 2].location, CGPoint(x: 50, y: 40))
        XCTAssertEqual(events[steps].location, CGPoint(x: 90, y: 60))
        XCTAssertEqual(events.last?.location, CGPoint(x: 90, y: 60))
        XCTAssertTrue(events.allSatisfy { $0.getIntegerValueField(.eventSourceUserData) == InputWatch.marker })
    }

    func testADragStoppedPartWayLetsTheButtonGoWhereItIsAndPostsNoMore() throws {
        let was = ControlInput.record
        ControlInput.record = true
        defer { ControlInput.record = was }
        let before = ControlInput.recorded.count
        let events = try XCTUnwrap(ControlInput.drag(from: CGPoint(x: 10, y: 20), to: CGPoint(x: 90, y: 60), window: 7, origin: .zero))
        var checks = 0
        let all = ControlInput.post(events, to: getpid(), gap: 0.001, stop: {
            checks += 1
            return checks >= 3
        })
        let recorded = Array(ControlInput.recorded.dropFirst(before))
        XCTAssertFalse(all)
        XCTAssertEqual(recorded.map(\.type), [.leftMouseDown, .leftMouseDragged, .leftMouseDragged, .leftMouseUp])
        XCTAssertEqual(recorded.last?.location, events[2].location)
        XCTAssertEqual(recorded.last?.getIntegerValueField(ControlInput.windowNumberField), 7)
        XCTAssertEqual(recorded.last?.getIntegerValueField(.eventSourceUserData), InputWatch.marker)
    }

    func testTypingStopsOnceTheWindowLeavesTheFront() throws {
        let was = ControlInput.record
        ControlInput.record = true
        defer { ControlInput.record = was }
        let before = ControlInput.recorded.count
        let events = try XCTUnwrap(ControlInput.typing(String(repeating: "a", count: 3 * 20)))
        var checks = 0
        let stopped = Control.postKeys(events, to: getpid(), inFront: {
            checks += 1
            return checks < 2
        })
        let recorded = Array(ControlInput.recorded.dropFirst(before))
        guard case let .failure(code, message, _)? = stopped else { return XCTFail("typing went on behind another window") }
        XCTAssertEqual(code, "target_changed")
        XCTAssertTrue(message.hasSuffix("; 2 of 3 keys went out"), message)
        XCTAssertEqual(recorded.map(\.type), [.keyDown, .keyUp, .keyDown, .keyUp], "a key went out after the window left the front")
    }

    /// `keyboard`'s steps over made-up elements: the focus `focus` gives before and after the raise, and what went.
    private func keyboard(_ action: String, _ element: Fake?, before: Fake?, after: Fake?, moved: Fake? = nil,
                          insertable: Set<Fake> = []) -> (Outcome, [String]) {
        var done: [String] = [], raised = false, focus = before
        func name(_ node: Fake?) -> String { node.map { $0.node.title ?? $0.node.role } ?? "nothing" }
        let steps = Control.KeyboardSteps<Fake>(
            focus: { .success(raised ? after : before) },
            insertable: { insertable.contains($0) },
            insert: {
                done.append("insert into \(name($0))")
                return .success(["effect": "unverifiable"])
            },
            forward: {
                done.append("forward")
                raised = true
                focus = after
                return nil
            },
            moveFocus: {
                done.append("focus \(name($0))")
                focus = moved ?? $0
            },
            focused: { focus },
            parent: { $0.parent },
            secure: { $0.node.secure },
            post: {
                done.append("post into \(name(focus))")
                return nil
            })
        return (Control.keyboard(action, element, steps, liveRequest), done)
    }

    private func code(_ outcome: Outcome) -> String? {
        guard case let .failure(code, _, _) = outcome else { return nil }
        return code
    }

    func testInsertTextWithoutAnElementBringsABackgroundWindowForwardBeforeItLooksForTheFocus() {
        let field = Fake(TreeNode(role: "AXTextField", title: "To"))
        let (outcome, done) = keyboard("insert_text", nil, before: nil, after: field, insertable: [field])
        XCTAssertNil(code(outcome))
        XCTAssertEqual(done, ["forward", "insert into To"], "insert_text answered element_required before the window came forward")
        let (typed, typing) = keyboard("insert_text", nil, before: nil, after: field)
        XCTAssertNil(code(typed))
        XCTAssertEqual(typing, ["forward", "post into To"])
        let (none, nothing) = keyboard("insert_text", nil, before: nil, after: nil)
        XCTAssertEqual(code(none), "element_required")
        XCTAssertEqual(nothing, ["forward"])
    }

    func testKeysGoOnlyWhereTheFocusLandsWhenThatIsNoPasswordField() {
        let password = Fake(TreeNode(role: "AXTextField", subrole: "AXSecureTextField"))
        let login = Fake(TreeNode(role: "AXGroup", title: "Login"), [password])
        let other = Fake(TreeNode(role: "AXTextField", title: "Search"))
        let (secure, typed) = keyboard("key", login, before: other, after: other, moved: password)
        XCTAssertEqual(code(secure), "secure_element")
        XCTAssertEqual(typed, ["forward", "focus Login"], "keys went into the password field the element handed the focus to")
        let (outside, posted) = keyboard("key", login, before: other, after: other, moved: Fake(TreeNode(role: "AXTextField", title: "Elsewhere")))
        XCTAssertEqual(code(outside), "action_refused", "the focus went outside the element")
        XCTAssertEqual(posted, ["forward", "focus Login"])
        let name = Fake(TreeNode(role: "AXTextField", title: "Name"))
        let form = Fake(TreeNode(role: "AXGroup", title: "Form"), [name])
        let (ok, went) = keyboard("key", form, before: other, after: other, moved: name)
        XCTAssertNil(code(ok))
        XCTAssertEqual(went, ["forward", "focus Form", "post into Name"])
    }

    func testKeysDoNotGoOnceSecureInputIsOnAfterTheFocusMoved() {
        let was = Control.secureInputOn
        defer { Control.secureInputOn = was }
        var moved = false
        Control.secureInputOn = { moved }
        let field = Fake(TreeNode(role: "AXTextField", title: "Name"))
        var done: [String] = []
        let steps = Control.KeyboardSteps<Fake>(
            focus: { .success(field) }, insertable: { _ in false }, insert: { _ in .success([:]) }, forward: { nil },
            moveFocus: { _ in moved = true }, focused: { field }, parent: { $0.parent }, secure: { $0.node.secure },
            post: {
                done.append("post")
                return nil
            })
        XCTAssertEqual(code(Control.keyboard("key", field, steps, liveRequest)), "secure_input")
        XCTAssertEqual(done, [], "keys went while secure input was on")
    }

    func testASelectionCountsScalarsAndATextIsItsFirstOccurrence() {
        let value = "😀 milk and milk"
        XCTAssertEqual(Control.textRange(value, start: 2, length: 4, text: nil), NSRange(location: 3, length: 4))
        XCTAssertEqual(Control.textRange(value, start: 0, length: 1, text: nil), NSRange(location: 0, length: 2))
        XCTAssertEqual(Control.textRange(value, start: 15, length: 0, text: nil), NSRange(location: 16, length: 0))
        XCTAssertNil(Control.textRange(value, start: 14, length: 2, text: nil))
        XCTAssertEqual(Control.textRange(value, start: nil, length: nil, text: "milk"), NSRange(location: 3, length: 4))
        XCTAssertNil(Control.textRange(value, start: nil, length: nil, text: "bread"))
    }

    func testARangePastTheTextIsNoneHoweverLarge() {
        XCTAssertNil(Control.textRange("milk", start: Int.max, length: Int.max, text: nil))
        XCTAssertNil(Control.textRange("milk", start: 2, length: Int.max, text: nil))
        XCTAssertNil(Control.textRange("milk", start: 5, length: 0, text: nil))
        XCTAssertEqual(Control.textRange("milk", start: 4, length: 0, text: nil), NSRange(location: 4, length: 0))
    }

    func testListenPaths() {
        let dir = "/Users/me/run"
        XCTAssertNil(ControlListen.pathProblem(endpoint: "\(dir)/cc.sock"))
        XCTAssertNotNil(ControlListen.pathProblem(endpoint: "run/cc.sock"))
        XCTAssertNotNil(ControlListen.pathProblem(endpoint: "\(dir)/"))
        XCTAssertNotNil(ControlListen.pathProblem(endpoint: "\(dir)/cc\0.sock"), "the system sees a path up to its first NUL")
        let longest = "/" + String(repeating: "a", count: 98) + "/x.s"
        XCTAssertEqual(longest.utf8.count, 103)
        XCTAssertNil(ControlListen.pathProblem(endpoint: longest))
        XCTAssertNotNil(ControlListen.pathProblem(endpoint: longest + "x"))
        XCTAssertNotNil(ControlListen.address(longest))
        XCTAssertNil(ControlListen.address(longest + "x"))
    }

    func testListenReplacesOnlyAnOldSocket() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("c12-\(getpid())").path
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: dir) }
        let endpoint = "\(dir)/cc.sock", kept = "\(dir)/kept"
        func code(_ outcome: Outcome) -> String? {
            guard case let .failure(code, _, _) = outcome else { return nil }
            return code
        }
        func refused(_ why: String, _ make: () throws -> Void, leaves path: String) throws {
            try make()
            XCTAssertEqual(code(ControlListen.listen(["endpoint": endpoint], liveRequest)), "endpoint_unavailable", why)
            ControlListen.stop()
            var info = stat()
            XCTAssertEqual(lstat(path, &info), 0, "\(why) is left alone")
            XCTAssertEqual(try? String(contentsOfFile: kept, encoding: .utf8), "mine", why)
            try FileManager.default.removeItem(atPath: path)
        }
        try "mine".write(toFile: kept, atomically: false, encoding: .utf8)
        try refused("a file at the endpoint", { try "mine".write(toFile: endpoint, atomically: false, encoding: .utf8) }, leaves: endpoint)
        try FileManager.default.removeItem(atPath: kept)
        try "mine".write(toFile: kept, atomically: false, encoding: .utf8)
        try refused("a link at the endpoint", { symlink(kept, endpoint) }, leaves: endpoint)
        // A socket nobody listens on, as a helper that crashed leaves it.
        let stale = socket(AF_UNIX, SOCK_STREAM, 0)
        var address = try XCTUnwrap(ControlListen.address(endpoint))
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(stale, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        close(stale)
        XCTAssertEqual(bound, 0)
        guard case .success = ControlListen.listen(["endpoint": endpoint], liveRequest) else {
            return XCTFail("an old socket is replaced")
        }
        ControlListen.stop()
    }

    func testTwoListensAtOnceMakeOneListener() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("c12-both-\(getpid())").path
        defer { try? FileManager.default.removeItem(atPath: dir) }
        let lock = NSLock()
        var codes: [String] = []
        DispatchQueue.concurrentPerform(iterations: 2) { k in
            let outcome = ControlListen.listen(["endpoint": "\(dir)/\(k)/cc.sock"], liveRequest)
            let code: String
            if case let .failure(failed, _, _) = outcome { code = failed } else { code = "ok" }
            lock.withLock { codes.append(code) }
        }
        ControlListen.stop()
        XCTAssertEqual(codes.sorted(), ["already_running", "ok"])
    }

    func testACancelledListenLeavesNoListener() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("c12-cancel-\(getpid())").path
        defer { try? FileManager.default.removeItem(atPath: dir) }
        let params = ["endpoint": "\(dir)/cc.sock"]
        guard case let .failure(code, _, _) = ControlListen.listen(params, cancelledRequest) else {
            ControlListen.stop()
            return XCTFail("a cancelled listen answered")
        }
        XCTAssertEqual(code, "cancelled")
        var info = stat()
        XCTAssertNotEqual(lstat("\(dir)/cc.sock", &info), 0, "the socket is left")
        guard case .success = ControlListen.listen(params, liveRequest) else { return XCTFail("the cancelled listen still listens") }
        ControlListen.stop()
    }

    func testCommittedActionsGoAndCancelledOnesDoNot() {
        var posted = 0
        let action = { () -> Outcome in
            posted += 1
            return .success(["effect": "unverifiable"])
        }
        guard case .failure("cancelled", _, _) = Control.perform(cancelledRequest, action) else { return XCTFail("a cancelled action answered") }
        XCTAssertEqual(posted, 0, "the action went after its cancel")
        guard case .success = Control.perform(liveRequest, action) else { return XCTFail("a committed action did not answer") }
        XCTAssertEqual(posted, 1)
    }

    private func pair() -> (Int32, Int32) {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        var one: Int32 = 1
        for fd in fds { setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size)) }
        return (fds[0], fds[1])
    }

    func testALineIsAtMostSixtyFourKiB() {
        for (size, kept) in [(3, true), (C12Ops.Limits.controlListenLineBytes, true), (C12Ops.Limits.controlListenLineBytes + 1, false)] {
            let (reader, writer) = pair()
            let sender = Thread {
                _ = ControlListen.writeAll(writer, [UInt8](repeating: 0x61, count: size) + [0x0A, 0x62])
                close(writer)
            }
            sender.start()
            let line = ControlListen.readLine(reader, most: C12Ops.Limits.controlListenLineBytes)
            XCTAssertEqual(line?.count, kept ? size : nil, "a line of \(size) bytes")
            close(reader)
        }
        let (reader, writer) = pair()
        _ = ControlListen.writeAll(writer, Array("no newline".utf8))
        close(writer)
        XCTAssertNil(ControlListen.readLine(reader, most: C12Ops.Limits.controlListenLineBytes), "the stream ends before the newline")
        close(reader)
    }

    func testThePeerIsThisUser() {
        let (a, b) = pair()
        XCTAssertEqual(ControlListen.peerUID(a), getuid())
        close(a)
        close(b)
        XCTAssertNil(ControlListen.peerUID(-1))
    }

    func testConstantTimeEqual() {
        let a = Array("0123456789abcdef".utf8)
        let same = Array("0123456789abcdef".utf8)
        let diffLast = Array("0123456789abcdee".utf8)
        let diffFirst = Array("1123456789abcdef".utf8)
        let shorter = Array("0123456789abcde".utf8)
        let longer = Array("0123456789abcdef0".utf8)
        XCTAssertTrue(ControlListen.constantTimeEqual(a, same))
        XCTAssertFalse(ControlListen.constantTimeEqual(a, diffLast))
        XCTAssertFalse(ControlListen.constantTimeEqual(a, diffFirst))
        XCTAssertFalse(ControlListen.constantTimeEqual(a, shorter))
        XCTAssertFalse(ControlListen.constantTimeEqual(a, longer))
        XCTAssertFalse(ControlListen.constantTimeEqual(a, []))
        XCTAssertTrue(ControlListen.constantTimeEqual([], []))
    }

    func testListenRejectsInvalidTokenParam() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("c12-badtok-\(getpid())").path
        defer { try? FileManager.default.removeItem(atPath: dir) }
        for bad in ["", 123, NSNull()] as [Any] {
            guard case let .failure(code, _, _) = ControlListen.listen(["endpoint": "\(dir)/cc.sock", "token": bad], liveRequest) else {
                ControlListen.stop()
                return XCTFail("control.listen accepted invalid token \(bad)")
            }
            XCTAssertEqual(code, "bad_request")
        }
    }

    func testListenTokenAuthAcceptsAndStripsValidTokenAndRejectsMissingOrWrongToken() throws {
        let dir = "/tmp/c12-auth-\(getpid())-\(Int.random(in: 1000...9999))"
        let endpoint = "\(dir)/cc.sock"
        defer {
            ControlListen.stop()
            try? FileManager.default.removeItem(atPath: dir)
        }
        let secret = String(repeating: "ab", count: 32)
        guard case .success = ControlListen.listen(["endpoint": endpoint, "token": secret], liveRequest) else {
            return XCTFail("control.listen with token failed")
        }
        let lock = NSLock()
        var forwarded: [[String: Any]] = []
        Events.connect { name, data, live in
            guard name == "control.request", live(),
                  let conn = JSON.int(data["conn"]),
                  let req = data["request"] as? [String: Any] else { return }
            lock.withLock { forwarded.append(req) }
            let reply: [String: Any] = ["id": req["id"] ?? NSNull(), "result": ["accepted": true]]
            _ = ControlListen.respond(["conn": conn, "response": reply])
        }
        ControlListen.answered([:])

        func exchange(_ body: [String: Any]) throws -> [String: Any] {
            var addr = try XCTUnwrap(ControlListen.address(endpoint))
            let fd = socket(AF_UNIX, SOCK_STREAM, 0)
            XCTAssertGreaterThanOrEqual(fd, 0)
            defer { close(fd) }
            let connected = withUnsafePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) == 0
                }
            }
            XCTAssertTrue(connected)
            var payload = try XCTUnwrap(JSON.dump(body))
            payload.append(0x0A)
            XCTAssertTrue(ControlListen.writeAll(fd, Array(payload)))
            let line = try XCTUnwrap(ControlListen.readLine(fd, most: C12Ops.Limits.controlListenLineBytes))
            return try XCTUnwrap(JSON.parse(line) as? [String: Any])
        }

        // Missing token is rejected with unauthorized before reaching the host.
        let missing = try exchange(["id": "r-missing", "method": "desktop_status", "session_id": "s1", "params": [:]])
        XCTAssertEqual(missing["id"] as? String, "r-missing")
        XCTAssertEqual((missing["error"] as? [String: Any])?["code"] as? String, "unauthorized")

        // Wrong token (same length, different length, and non-string) is rejected with unauthorized.
        let wrongSameLen = try exchange(["id": "r-wrong1", "method": "desktop_status", "session_id": "s1", "params": [:],
                                         "token": String(repeating: "ab", count: 31) + "ac"])
        XCTAssertEqual((wrongSameLen["error"] as? [String: Any])?["code"] as? String, "unauthorized")
        let wrongShort = try exchange(["id": "r-wrong2", "method": "desktop_status", "session_id": "s1", "params": [:],
                                       "token": "short"])
        XCTAssertEqual((wrongShort["error"] as? [String: Any])?["code"] as? String, "unauthorized")
        let wrongType = try exchange(["id": "r-wrong3", "method": "desktop_status", "session_id": "s1", "params": [:],
                                      "token": 42])
        XCTAssertEqual((wrongType["error"] as? [String: Any])?["code"] as? String, "unauthorized")
        XCTAssertEqual(lock.withLock { forwarded.count }, 0, "unauthorized requests must never be forwarded")

        // Valid token is accepted, stripped from the forwarded request, and answered normally.
        let ok = try exchange(["id": "r-ok", "method": "desktop_status", "session_id": "s1", "params": [:], "token": secret])
        XCTAssertEqual(ok["id"] as? String, "r-ok")
        XCTAssertEqual((ok["result"] as? [String: Any])?["accepted"] as? Bool, true)
        let seen = lock.withLock { forwarded }
        XCTAssertEqual(seen.count, 1)
        XCTAssertNil(seen[0]["token"], "helper must strip token before forwarding to Electron")
        XCTAssertEqual(seen[0]["method"] as? String, "desktop_status")
    }

    func testAWatchHoldsItsEventsUntilItsAnswerIsOut() {
        let lock = NSLock()
        var sent: [String] = []
        Events.connect { name, _, live in
            guard name.hasPrefix("t."), live() else { return }
            lock.withLock { sent.append(name) }
        }
        let state = WatchState()
        let generation = state.start()
        state.send("t.first", [:], generation)
        state.send("t.second", [:], generation)
        XCTAssertEqual(lock.withLock { sent }, [], "nothing goes before the answer")
        state.answered()
        let deadline = Date().addingTimeInterval(2)
        while lock.withLock({ sent.count }) < 2 && Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
        state.send("t.third", [:], generation)
        while lock.withLock({ sent.count }) < 3 && Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
        XCTAssertEqual(lock.withLock { sent }, ["t.first", "t.second", "t.third"])
        state.stop()
        state.send("t.fourth", [:], generation)
        let restarted = state.start()
        state.send("t.old", [:], generation)
        state.answered()
        state.send("t.fifth", [:], restarted)
        let later = Date().addingTimeInterval(2)
        while lock.withLock({ sent.count }) < 4 && Date() < later { Thread.sleep(forTimeInterval: 0.01) }
        XCTAssertEqual(lock.withLock { sent }, ["t.first", "t.second", "t.third", "t.fifth"])
    }
}
