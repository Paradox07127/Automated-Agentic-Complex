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

/// The values an element's role, subrole, title and description take in the password checks below.
private enum Sensing {
    static let values: [[String?]] = [["AXTextField", "AXStaticText", "AXGroup", "AXSecureTextField", nil],
                                      [nil, "AXSearchField", "AXSecureTextField", "AXCloseButton"],
                                      [nil, "Name", "Password"], [nil, "who", "请输入密码"]]

    /// A password control by these values: a secure role or subrole, or a field one types in named as one.
    static func secret(_ a: [String?]) -> Bool {
        if a[0] == "AXSecureTextField" || a[1] == "AXSecureTextField" { return true }
        let typedIn = a[0] == "AXTextField" || a[1] == "AXSearchField"
        return typedIn && (a[2]?.hasPrefix("Password") == true || a[3]?.hasPrefix("请输入密码") == true)
    }

    /// What was read (`attrs`) rules out a password control: after an AX error (`failed`) an attribute read as none may
    /// hold any value.
    static func ruledOut(_ attrs: [String?], failed: Bool) -> Bool {
        guard failed else { return !secret(attrs) }
        var completions: [[String?]] = [[]]
        for (k, value) in attrs.enumerated() {
            completions = completions.flatMap { done in (value == nil ? values[k] : [value]).map { done + [$0] } }
        }
        return !completions.contains(where: secret)
    }

    static func error(_ status: AXError) -> AnyObject {
        var status = status
        return AXValueCreate(.axError, &status)!
    }
}

/// An element of a made-up window as a batched AX read sees it: what it is (`truth`: role, subrole, title, description),
/// the attributes the read failed on (`errors`), and whether the read of its frame failed (`elsewhere`).
private final class Probe: Hashable {
    let id: Int
    let truth: [String?]
    let errors: [Bool]
    let elsewhere: Bool
    let frame: CGRect?
    let children: [Probe]
    private(set) weak var parent: Probe?

    init(_ id: Int, _ truth: [String?], errors: [Bool], elsewhere: Bool, frame: CGRect?, _ children: [Probe] = []) {
        self.id = id
        self.truth = truth
        self.errors = errors
        self.elsewhere = elsewhere
        self.frame = frame
        self.children = children
        for child in children { child.parent = self }
    }

    static func == (a: Probe, b: Probe) -> Bool { a === b }
    func hash(into hasher: inout Hasher) { hasher.combine(ObjectIdentifier(self)) }

    var value: String { "value<\(id)>" }
    /// The read of its role, subrole, title or description gave an AX error.
    var erred: Bool { errors.contains(true) }
    var texts: [String] { truth.dropFirst(2).compactMap { $0 } + [value] }

    /// One read through `WindowTree.node`, each batch through `AXReader.values`: the role, subrole, title and description,
    /// the node it makes of them with these children, and whether an AX error hit the roles and names.
    func read() -> (attrs: [String?], got: (node: TreeNode, children: [Probe])?, failed: Bool) {
        let names = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute]
        var origin = frame?.origin ?? .zero, size = frame?.size ?? .zero
        let position = AXValueCreate(.cgPoint, &origin)!, extent = AXValueCreate(.cgSize, &size)!
        var attrs: [String?] = []
        let read = WindowTree.node(read: { asked in
            let reader = AXReader(pid: 999_999, limit: AX.probe)
            let items = asked.map { name -> AnyObject in
                if let k = names.firstIndex(of: name) {
                    if errors[k] { return Sensing.error(k % 2 == 0 ? .failure : .illegalArgument) }
                    return truth[k].map { $0 as CFString } ?? Sensing.error(k % 2 == 0 ? .noValue : .attributeUnsupported)
                }
                guard name == kAXPositionAttribute || name == kAXSizeAttribute else { return Sensing.error(.noValue) }
                if elsewhere { return Sensing.error(.failure) }
                return frame == nil ? Sensing.error(.noValue) : name == kAXPositionAttribute ? position : extent
            }
            let values = reader.values(items, count: items.count)
            if asked.first == kAXRoleAttribute { attrs = values.prefix(4).map { $0 as? String } }
            return (values, reader.failures > 0)
        }, values: .whole, value: { _ in self.value as CFString }, ranged: { _, _ in nil })
        return (attrs, read.got.map { ($0.node, children) }, read.failed)
    }

    var dump: String {
        let marks = errors.enumerated().filter(\.element).map { "\($0.offset)" }.joined(separator: ",")
        return "\(id):\(truth.map { $0 ?? "-" }.joined(separator: "/")) errors[\(marks)]\(elsewhere ? "+" : "")"
            + (frame.map { " \($0.minX),\($0.minY)" } ?? " noframe") + (children.isEmpty ? "" : " (" + children.map(\.dump).joined(separator: " ") + ")")
    }
}

/// SplitMix64, so that a failing seed replays.
private struct Seeded {
    var state: UInt64

    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }

    mutating func below(_ n: Int) -> Int { Int(next() % UInt64(n)) }
    mutating func chance(_ percent: Int) -> Bool { below(100) < percent }
    mutating func pick<T>(_ items: [T]) -> T { items[below(items.count)] }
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

    /// `Control.walk` over probes: each element kept by `Control.keep`; `walked` has its lines.
    private func walk(_ root: Probe, focus: Probe? = nil) -> (tree: TreeWalk<Probe>, walked: HelperCore.Control.Walked) {
        var walked = Control.Walked(tree: TreeWalk())
        let tree = WindowTree.outline(root, read: { probe -> (node: TreeNode, children: [Probe])? in
            Control.keep(probe, read: { probe in
                let read = probe.read()
                return (read.got, read.failed, false)
            }, bounds: self.target.bounds, actions: { _ in [] }, timedOut: { false }, isFocus: { $0 === focus }, into: &walked)
        }, focus: { $0 === focus }, pointer: { _ in false }, maxLines: C12Ops.Limits.controlObserveMaxLines,
           maxScalars: C12Ops.Limits.controlObserveMaxScalars, text: Control.lineText, stop: { false })
        walked.tree = TreeWalk(lines: tree.lines, truncated: tree.truncated)
        return (tree, walked)
    }

    /// `ax.window_text`'s focused line of `focus` (`WindowText.focusedLine`): reached from `root` through kept parents.
    private func focusedLine(_ focus: Probe, from root: Probe) -> TreeNode? {
        func kept(_ probe: Probe) -> TreeNode? {
            let read = probe.read()
            return WindowText.kept(read.got, failed: read.failed, in: target.bounds)
        }
        return WindowText.reached(focus, from: root, parent: { $0.parent }, kept: { kept($0) != nil }) ? kept(focus) : nil
    }

    /// control.observe reads the selection of `focus` from a walk that held it as the focus.
    private func selects(_ focus: Probe, in tree: TreeWalk<Probe>, _ walked: HelperCore.Control.Walked, timedOut: Bool = false) -> Bool {
        let read = focus.read()
        return Control.line(of: focus, in: tree.ids, parent: { $0.parent }) != nil
            && Control.readsSelection(focusKept: walked.focusKept, role: read.attrs[0], subrole: read.attrs[1], title: read.attrs[2],
                                      description: read.attrs[3], timedOut: timedOut, failed: read.failed)
    }

    /// Whether a key for `element` went out once the keyboard focus moved from it to `moved`; a password field is what
    /// control.act's keyboard steps take for one.
    private func keyWent(into element: Probe, landing moved: Probe) -> Bool {
        let was = Control.secureInputOn
        Control.secureInputOn = { false }
        defer { Control.secureInputOn = was }
        var focus: Probe?, went = false
        let steps = Control.KeyboardSteps<Probe>(
            focus: { .success(nil) }, insertable: { _ in false }, insert: { _ in .success([:]) }, forward: { nil },
            moveFocus: { _ in focus = moved }, focused: { focus }, parent: { $0.parent },
            secure: { probe in
                let v = probe.read()
                return v.attrs[0] == nil
                    || AXRules.isSecure(role: v.attrs[0], subrole: v.attrs[1], title: v.attrs[2], description: v.attrs[3])
                    || !Control.vouched(role: v.attrs[0], subrole: v.attrs[1], title: v.attrs[2], description: v.attrs[3], failed: v.failed)
            },
            post: {
                went = true
                return nil
            })
        _ = Control.keyboard("key", "", element, steps, liveRequest)
        return went
    }

    /// Every element of the values in `Sensing` (5 roles × 4 subroles × 3 titles × 3 descriptions) under every pattern of AX
    /// errors in its batched read (2⁴, with the read of its frame failing or not): 5760 reads. A password control, or one
    /// whose read cannot rule one out, gives no line, label, value or selection, nor its children's lines, makes the
    /// window's picture sensitive and takes no keys, nor does an element whose role did not come back; every other element
    /// gives them.
    func testNoReadOfAnElementLetsAPasswordControlOrOneAnErrorMayHideGiveTextAPictureOrKeys() {
        var truths: [[String?]] = [[]]
        for values in Sensing.values { truths = truths.flatMap { done in values.map { done + [$0] } } }
        var cases = 0
        for truth in truths {
            for mask in 0..<16 {
                for elsewhere in [false, true] {
                    cases += 1
                    let errors = (0..<4).map { mask >> $0 & 1 == 1 }
                    let child = Probe(2, ["AXStaticText", nil, nil, nil], errors: [false, false, false, false], elsewhere: false, frame: at(120, 60))
                    let node = Probe(1, truth, errors: errors, elsewhere: elsewhere, frame: at(120, 60), [child])
                    let root = Probe(0, ["AXWindow", nil, "notes.txt", nil], errors: [false, false, false, false], elsewhere: false,
                                     frame: target.bounds, [node])
                    let read = node.read(), a = read.attrs
                    let ruledOut = Sensing.ruledOut(a, failed: node.erred)
                    let kept = a[0] != nil && ruledOut, sensitive = (a[0] != nil || node.erred) && !ruledOut
                    let label = "\(node.dump) read as \(a.map { $0 ?? "-" }) erred \(node.erred)"

                    let (tree, walked) = walk(root, focus: node)
                    let text = tree.lines.map(\.text).joined(separator: "\n")
                    if kept {
                        XCTAssertTrue(text.contains(child.value), "the walk left out what is under \(label)")
                        if let name = a[2] ?? a[3] { XCTAssertTrue(text.contains(name), "the walk left out \(label)") }
                        if ["AXStaticText", "AXTextField"].contains(a[0]) { XCTAssertTrue(text.contains(node.value), "the value of \(label)") }
                    } else {
                        XCTAssertEqual((node.texts + child.texts).filter(text.contains), [], "\(label) gave its text: \(text)")
                    }
                    XCTAssertEqual(walked.imageSensitive, sensitive, "the picture of a window with \(label)")
                    XCTAssertEqual(WindowTree.answer(walked, window: "w", previous: nil)["secure"] as? Bool, sensitive, "the tree of \(label)")
                    XCTAssertEqual(focusedLine(node, from: root) != nil, kept, "the focused line of \(label)")
                    XCTAssertEqual(focusedLine(child, from: root) != nil, kept, "the focused line under \(label)")
                    XCTAssertEqual(selects(node, in: tree, walked), kept && !node.erred, "the selection of \(label)")
                    XCTAssertFalse(selects(node, in: tree, walked, timedOut: true), "the selection of \(label) after a timeout")
                    let under = walk(root, focus: child)
                    XCTAssertEqual(selects(child, in: under.tree, under.walked), kept, "the selection under \(label)")
                    XCTAssertEqual(keyWent(into: root, landing: node), kept, "a key into \(label)")
                    XCTAssertEqual(keyWent(into: root, landing: child), kept, "a key under \(label)")

                    var ran: [String] = []
                    let info = AXWatch.elementJSON(role: a[0], subrole: a[1], title: a[2], description: a[3], placeholder: "hint", key: "9",
                                                   window: (title: "Login", doc: nil), valueLength: { ran.append("length"); return 7 },
                                                   selected: { ran.append("selection"); return "chosen" },
                                                   value: { ran.append("value"); return node.value }, secureInput: false, failed: read.failed, inSecure: false)
                    XCTAssertEqual(ran, kept ? ["length", "selection", "value"] : [], "what ax_element read of \(label)")
                    XCTAssertEqual(info["label"] is NSNull, !kept, "the label of \(label)")
                    XCTAssertEqual(info["value_length"] as? Int, kept ? 7 : nil, "the value's length of \(label)")
                    XCTAssertEqual(info["value"] as? String, kept ? node.value : nil, "the value of \(label)")
                    XCTAssertEqual(info["selected_text"] as? String, kept ? "chosen" : nil, "the selection of \(label)")
                    if !kept { XCTAssertTrue(info["value"] is NSNull && info["value_length"] is NSNull && info["selected_text"] == nil, label) }
                    XCTAssertEqual(info["window_title"] as? String, "Login")
                    XCTAssertEqual(info["element_key"] as? String, "9")
                }
            }
        }
        XCTAssertEqual(cases, 5 * 4 * 3 * 3 * 16 * 2)
    }

    /// Random windows (seeds 1…1000, up to 3 levels of up to 3 children, AX errors and frames outside the window at random).
    /// No line holds a text of an element the walk cannot vouch for or of one under it, each element it vouches for keeps
    /// its name, the picture is sensitive whenever the walk read an element it cannot vouch for, a selection is read only
    /// of a focus the walk kept, also when the line budget cut its line, and keys go only where no such element is between the focus and the element they are for.
    func testNoWalkOfAWindowGivesTextAPictureOrKeysOfAPasswordControlOrWhatIsUnderIt() {
        for seed in UInt64(1)...1000 {
            var random = Seeded(state: seed), made = 0
            func make(_ depth: Int) -> Probe {
                let id = made
                made += 1
                let base: [String?] = depth == 0 && random.chance(70) ? ["AXWindow", nil, nil, nil] : Sensing.values.map { random.pick($0) }
                let truth = base.enumerated().map { k, value in k < 2 ? value : value.map { "\($0)<\(id)>" } }
                let errors = (0..<4).map { _ in random.chance(12) }, elsewhere = random.chance(8)
                let frame: CGRect? = depth == 0 ? target.bounds : random.chance(80) ? at(120, 60) : random.chance(60) ? at(900, 900) : nil
                let children = (0..<(depth < 3 ? random.below(4) : 0)).map { _ in make(depth + 1) }
                return Probe(id, truth, errors: errors, elsewhere: elsewhere, frame: frame, children)
            }
            let root = make(0)
            var all: [Probe] = [], kept: Set<Probe> = [], unsafe = false
            func visit(_ probe: Probe, reached: Bool) {
                all.append(probe)
                let read = probe.read(), safe = Sensing.ruledOut(read.attrs, failed: probe.erred)
                let inside = probe.elsewhere || probe.frame.map { $0.isEmpty || target.bounds.intersects($0) } ?? true
                if reached && read.attrs[0] != nil && safe && inside { kept.insert(probe) }
                if reached && (read.attrs[0] != nil || probe.erred) && !safe { unsafe = true }
                for child in probe.children { visit(child, reached: kept.contains(probe)) }
            }
            visit(root, reached: true)
            let label = "seed \(seed): \(root.dump)"

            let (tree, walked) = walk(root)
            let text = tree.lines.map(\.text).joined(separator: "\n")
            for probe in all {
                if kept.contains(probe) {
                    let a = probe.read().attrs
                    if let name = a[2] ?? a[3] { XCTAssertTrue(text.contains(name), "\(label): left out \(probe.id)") }
                } else {
                    XCTAssertEqual(probe.texts.filter(text.contains), [], "\(label): \(probe.id) gave its text")
                }
            }
            XCTAssertTrue(tree.nodes.allSatisfy { kept.contains($0.element) }, label)
            XCTAssertEqual(walked.imageSensitive, unsafe || tree.lines.isEmpty, "\(label): the picture")

            for _ in 0..<4 {
                let focus = random.pick(all), failed = focus.erred, seen = walk(root, focus: focus)
                XCTAssertEqual(selects(focus, in: seen.tree, seen.walked), kept.contains(focus) && !failed,
                               "\(label): the selection of \(focus.id)")
                XCTAssertEqual(focusedLine(focus, from: root) != nil, focus !== root && kept.contains(focus),
                               "\(label): the focused line of \(focus.id)")
            }
            guard !kept.isEmpty else { continue }
            let element = random.pick(all.filter(kept.contains))
            var under: [Probe] = [element]
            var k = 0
            while k < under.count {
                under += under[k].children
                k += 1
            }
            let moved = random.pick(under)
            var safeWay = true
            var node: Probe? = moved
            while let current = node, current !== element {
                let read = current.read()
                safeWay = safeWay && read.attrs[0] != nil && Sensing.ruledOut(read.attrs, failed: current.erred)
                node = current.parent
            }
            XCTAssertEqual(keyWent(into: element, landing: moved), safeWay, "\(label): a key for \(element.id) landing in \(moved.id)")
        }

        // Windows over the line budget, a random element and its text last: a focus the walk kept past the cut gives its
        // selection, one under an element the walk left out gives none.
        var cutKept = 0, cutUnder = 0
        for seed in UInt64(1)...40 {
            var random = Seeded(state: seed), made = 0
            func plain(_ role: String, _ children: [Probe] = []) -> Probe {
                made += 1
                return Probe(made, [role, nil, "\(role)<\(made)>", nil], errors: [false, false, false, false], elsewhere: false,
                             frame: at(120, 60), children)
            }
            let truth = Sensing.values.enumerated().map { k, values in k < 2 ? random.pick(values) : random.pick(values).map { "\($0)<0>" } }
            let leaf = plain("AXStaticText")
            let suspect = Probe(0, truth, errors: (0..<4).map { _ in random.chance(10) }, elsewhere: random.chance(5),
                                frame: at(120, 60), [leaf])
            let sections = (0..<8).map { s in
                plain("AXGroup", (0..<10).map { k in
                    plain("AXGroup", (0..<10).map { _ in plain("AXStaticText") } + (s == 7 && k == 9 ? [suspect] : []))
                })
            }
            let root = Probe(-1, ["AXWindow", nil, "notes.txt", nil], errors: [false, false, false, false], elsewhere: false,
                             frame: target.bounds, sections)
            let focus = random.chance(50) ? suspect : leaf
            let read = suspect.read()
            let held = read.attrs[0] != nil && Sensing.ruledOut(read.attrs, failed: suspect.erred)
            let expected = focus === suspect ? held && !suspect.erred : held
            let label = "seed \(seed): focus \(focus.id) at the end, after \(suspect.dump)"

            let (tree, walked) = walk(root, focus: focus)
            XCTAssertTrue(tree.truncated && tree.lines.count <= C12Ops.Limits.controlObserveMaxLines, label)
            XCTAssertNil(tree.ids[focus], "\(label): the focus line was not cut")
            XCTAssertEqual(selects(focus, in: tree, walked), expected, "\(label): the selection")
            if expected { cutKept += 1 } else if focus === leaf { cutUnder += 1 }
        }
        XCTAssertGreaterThan(cutKept, 0, "no window kept a focus past the cut")
        XCTAssertGreaterThan(cutUnder, 0, "no window had its focus past the cut under a left-out element")
    }

    func testWithoutTextTheLinesHaveNoNamesOrValues() {
        let root = window([Fake(TreeNode(role: "AXTextField", title: "Name", description: "who", value: "milk", frame: at(120, 60)))])
        XCTAssertEqual(answer(walk(root, names: false))["tree"] as? String, "0 window\n\t1 text field")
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

    /// control.observe reads the kept focus again after the walk: a focus that turned into a password control meanwhile,
    /// or whose second read cannot rule one out, gives no selection and makes the picture sensitive; a plain field, or a
    /// focus the walk did not keep, leaves the picture as the walk read it.
    func testAFocusThatTurnedIntoAPasswordControlAfterTheWalkMakesThePictureSensitive() {
        let clean = [false, false, false, false]
        let field = Probe(1, ["AXTextField", nil, "Name", nil], errors: clean, elsewhere: false, frame: at(120, 60))
        let away = Probe(2, ["AXTextField", nil, "Far", nil], errors: clean, elsewhere: false, frame: at(900, 900))
        let root = Probe(0, ["AXWindow", nil, "notes.txt", nil], errors: clean, elsewhere: false, frame: target.bounds, [field, away])
        let rechecks: [(String, [String?], Bool, Bool, Bool)] = [
            ("a plain field", ["AXTextField", nil, "Name", nil], false, false, true),
            ("a secure subrole", ["AXTextField", "AXSecureTextField", "Name", nil], false, false, false),
            ("a password title", ["AXTextField", nil, "Password", nil], false, false, false),
            ("a PIN title", ["AXTextField", nil, "PIN", nil], false, false, false),
            ("a role that did not come back", [nil, nil, "Name", nil], false, false, false),
            ("a read with an AX error", ["AXTextField", nil, "Name", nil], false, true, false),
            ("a read that timed out", ["AXTextField", nil, "Name", nil], true, false, false),
        ]
        for (label, v, timedOut, failed, reads) in rechecks {
            var walked = walk(root, focus: field).walked
            XCTAssertTrue(walked.focusKept && !walked.imageSensitive, label)
            XCTAssertEqual(walked.readsSelection(role: v[0], subrole: v[1], title: v[2], description: v[3], timedOut: timedOut, failed: failed),
                           reads, "the selection after \(label)")
            XCTAssertEqual(walked.imageSensitive, !reads, "the picture after \(label)")
        }
        var elsewhere = walk(root, focus: away).walked
        XCTAssertFalse(elsewhere.focusKept)
        XCTAssertFalse(elsewhere.readsSelection(role: "AXTextField", subrole: nil, title: "Far", description: nil, timedOut: false, failed: false))
        XCTAssertFalse(elsewhere.imageSensitive, "a focus outside the window made its picture sensitive")
    }

    func testOnlyAnErrorThatMayHideAPasswordControlLeavesANodeOrWhatIsUnderItOut() {
        let child = AXUIElementCreateApplication(999_999)
        // What the walk keeps of a made-up element whose `failing` attributes fail to read, and how many items it walks.
        func kept(_ attributes: [String: CFTypeRef], failing: Set<String>) -> (node: TreeNode?, items: Int, uncertain: Bool) {
            let read = WindowTree.node(read: { names in
                (names.map { failing.contains($0) ? nil : attributes[$0] }, names.contains(where: failing.contains))
            }, values: .visible, value: { _ in "Ada" as CFString }, ranged: { _, _ in nil })
            let (got, uncertain) = Control.vouched(read)
            return (got?.node, got?.children.count ?? 0, uncertain)
        }
        let window: [String: CFTypeRef] = [kAXRoleAttribute: "AXWindow" as CFString, kAXSubroleAttribute: "AXStandardWindow" as CFString,
                                           kAXTitleAttribute: "notes.txt" as CFString, kAXChildrenAttribute: [child] as CFArray]
        let whole = kept(window, failing: [])
        XCTAssertEqual(whole.items, 1)
        XCTAssertFalse(whole.uncertain)
        let lost = kept(window, failing: [kAXChildrenAttribute])
        XCTAssertEqual(lost.node?.title, "notes.txt")
        XCTAssertTrue(lost.uncertain, "a walk whose window's children failed to read vouched for the image")
        let line = TreeLine(depth: 0, id: 0, head: "AXWindow notes.txt", tail: "")
        XCTAssertTrue(Control.Walked(tree: TreeWalk(lines: [line]), uncertain: lost.uncertain).imageSensitive)

        let text: [String: CFTypeRef] = [kAXRoleAttribute: "AXStaticText" as CFString]
        for failing in [[kAXPositionAttribute, kAXSizeAttribute], [kAXExpandedAttribute], [kAXSelectedAttribute]] as [Set<String>] {
            let read = kept(text, failing: failing)
            XCTAssertEqual(read.node?.value, "Ada", "a text whose \(failing) failed to read was left out")
            XCTAssertFalse(read.uncertain, "a text whose \(failing) failed to read kept the image back")
        }
        let field: [String: CFTypeRef] = [kAXRoleAttribute: "AXTextField" as CFString, kAXTitleAttribute: "Name" as CFString,
                                          kAXDescriptionAttribute: "Your name" as CFString]
        let unknown = kept(field, failing: [kAXSubroleAttribute, kAXPositionAttribute])
        XCTAssertNil(unknown.node, "a text field whose subrole failed to read was walked")
        XCTAssertTrue(unknown.uncertain)
    }

    func testAnAttributeThatTimesOutMayHideAPasswordControl() throws {
        var status = AXError.cannotComplete
        let slow = try XCTUnwrap(AXValueCreate(.axError, &status))
        let reader = AXReader(pid: 999_999, limit: AX.probe)
        let v = reader.values(["AXTextField" as CFString, slow, "Login" as CFString], count: 4)
        XCTAssertEqual(reader.failures, 0)
        XCTAssertFalse(Control.vouched(role: v[0] as? String, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String,
                                       failed: Control.failed(reader, since: 0)),
                       "a text field whose subrole timed out was taken for no password control")
        let read = AXReader(pid: 999_999, limit: AX.probe)
        let w = read.values(["AXTextField" as CFString, "AXSearchField" as CFString, "Login" as CFString], count: 4)
        XCTAssertTrue(Control.vouched(role: w[0] as? String, subrole: w[1] as? String, title: w[2] as? String, description: w[3] as? String,
                                      failed: Control.failed(read, since: 0)))
    }

    func testAKeyDoesNotGoWhenTheFocusCouldNotBeRead() {
        var done: [String] = []
        let field = Fake(TreeNode(role: "AXTextField", title: "Name"))
        func steps(_ reader: AXReader) -> HelperCore.Control.KeyboardSteps<Fake> {
            Control.KeyboardSteps<Fake>(
                focus: { Control.noFocus(reader, since: 0).map { _ in nil } }, insertable: { _ in true },
                insert: { _ in
                    done.append("insert")
                    return .success([:])
                }, forward: { nil }, moveFocus: { _ in }, focused: { field }, parent: { $0.parent }, secure: { $0.node.secure },
                post: {
                    done.append("post")
                    return nil
                })
        }
        let failed = AXReader(pid: 999_999, limit: AX.probe)
        failed.note(.failure)
        for action in ["key", "insert_text"] {
            XCTAssertEqual(code(Control.keyboard(action, "a", nil as Fake?, steps(failed), liveRequest)), "action_refused", action)
        }
        XCTAssertEqual(done, [], "keys went while the keyboard focus could not be read")
        let none = AXReader(pid: 999_999, limit: AX.probe)
        none.note(.noValue)
        XCTAssertEqual(code(Control.keyboard("insert_text", "a", nil as Fake?, steps(none), liveRequest)), "element_required")
        guard case .success(nil) = Control.noFocus(none, since: 0) else { return XCTFail("an app without a focus was refused") }
    }

    func testAnElementWhoseRoleDidNotComeBackIsNoElementToActOn() {
        XCTAssertFalse(Control.vouched(role: nil, subrole: nil, title: nil, description: nil, failed: false),
                       "an element whose role did not come back was taken for no password control")
        XCTAssertFalse(Control.vouched(role: "", subrole: nil, title: nil, description: nil, failed: false))
        XCTAssertTrue(Control.vouched(role: "AXTextField", subrole: nil, title: "Name", description: nil, failed: false))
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

    func testAKeyForAnElementNeedsTheFocusOnItOrInsideIt() {
        let editor = Fake(TreeNode(role: "AXTextField")), field = Fake(TreeNode(role: "AXComboBox"), [editor])
        let other = Fake(TreeNode(role: "AXTextArea"))
        XCTAssertEqual(Control.line(of: field, in: [field: 0], parent: { $0.parent }), 0)
        XCTAssertEqual(Control.line(of: editor, in: [field: 0], parent: { $0.parent }), 0)
        XCTAssertNil(Control.line(of: other, in: [field: 0], parent: { $0.parent }))
        XCTAssertNil(Control.line(of: nil, in: [field: 0], parent: { $0.parent }))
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

    /// The fields of each `recorded input` line ControlInput writes to stderr while `body` runs.
    private func recordedInput(_ body: () -> Void) -> [[String: String]] {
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
        return text.split(separator: "\n").filter { $0.hasPrefix("ac-helper: recorded input ") }.map { line in
            Dictionary(line.split(separator: " ").compactMap { field -> (String, String)? in
                let pair = field.split(separator: "=", maxSplits: 1)
                return pair.count == 2 ? (String(pair[0]), String(pair[1])) : nil
            }, uniquingKeysWith: { _, last in last })
        }
    }

    private func types(_ recorded: [[String: String]]) -> [CGEventType?] {
        recorded.map { $0["type"].flatMap(UInt32.init).flatMap(CGEventType.init(rawValue:)) }
    }

    func testADragStoppedPartWayLetsTheButtonGoWhereItIsAndPostsNoMore() throws {
        let events = try XCTUnwrap(ControlInput.drag(from: CGPoint(x: 10, y: 20), to: CGPoint(x: 90, y: 60), window: 7, origin: .zero))
        var checks = 0, all = true
        let recorded = recordedInput {
            all = ControlInput.post(events, to: getpid(), gap: 0.001, stop: {
                checks += 1
                return checks >= 3
            })
        }
        XCTAssertFalse(all)
        XCTAssertEqual(types(recorded), [.leftMouseDown, .leftMouseDragged, .leftMouseDragged, .leftMouseUp])
        XCTAssertEqual(recorded.last?["x"], "\(events[2].location.x)")
        XCTAssertEqual(recorded.last?["y"], "\(events[2].location.y)")
        XCTAssertEqual(recorded.last?["marker"], "\(InputWatch.marker)")
    }

    func testTypingStopsOnceTheWindowLeavesTheFront() throws {
        let events = try XCTUnwrap(ControlInput.typing(String(repeating: "a", count: 3 * 20)))
        var checks = 0
        var stopped: Outcome?
        let recorded = recordedInput {
            stopped = Control.postKeys(events, to: getpid(), inFront: {
                checks += 1
                return checks < 2
            })
        }
        guard case let .failure(code, message, _)? = stopped else { return XCTFail("typing went on behind another window") }
        XCTAssertEqual(code, "target_changed")
        XCTAssertTrue(message.hasSuffix("; 1 of 3 keys went out"), message)
        XCTAssertEqual(types(recorded), [.keyDown, .keyUp], "a key went out after the window left the front")
    }

    /// `keyboard`'s steps over made-up elements: the focus `focus` gives before and after the raise, and what went.
    private func keyboard(_ action: String, _ element: Fake?, before: Fake?, after: Fake?, moved: Fake? = nil,
                          insertable: Set<Fake> = [], text: String = "") -> (Outcome, [String]) {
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
        return (Control.keyboard(action, text, element, steps, liveRequest), done)
    }

    private func code(_ outcome: Outcome) -> String? {
        guard case let .failure(code, _, _) = outcome else { return nil }
        return code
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

    func testKeysDoNotGoIntoAnElementThatTurnedIntoAPasswordFieldOnFocus() {
        let code = Fake(TreeNode(role: "AXTextField", subrole: "AXSecureTextField", title: "Code"))
        let other = Fake(TreeNode(role: "AXTextField", title: "Search"))
        let (refused, done) = keyboard("key", code, before: other, after: other)
        XCTAssertEqual(self.code(refused), "secure_element")
        XCTAssertEqual(done, ["forward", "focus Code"], "keys went into the element once it was a password field")
        let name = Fake(TreeNode(role: "AXTextField", title: "Name"))
        let (ok, went) = keyboard("key", name, before: other, after: other)
        XCTAssertNil(self.code(ok))
        XCTAssertEqual(went, ["forward", "focus Name", "post into Name"])
    }

    func testMultiLineTextThatCannotGoInAsTheValueIsRefusedNotTyped() {
        let field = Fake(TreeNode(role: "AXTextField", title: "Name"))
        for text in ["a\nb", "a\rb", "a\r\nb"] {
            let (refused, done) = keyboard("insert_text", field, before: field, after: field, text: text)
            XCTAssertEqual(code(refused), "action_refused", text.debugDescription)
            XCTAssertFalse(done.contains { $0.hasPrefix("post") }, "a line break went out as a key")
        }
        let (inserted, went) = keyboard("insert_text", field, before: field, after: field, insertable: [field], text: "a\nb")
        XCTAssertNil(code(inserted))
        XCTAssertEqual(went, ["insert into Name"])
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
        XCTAssertEqual(code(Control.keyboard("key", "", field, steps, liveRequest)), "secure_input")
        XCTAssertEqual(done, [], "keys went while secure input was on")
    }

    func testARangePastTheTextIsNoneHoweverLarge() {
        XCTAssertNil(Control.textRange("milk", start: Int.max, length: Int.max, text: nil))
        XCTAssertNil(Control.textRange("milk", start: 2, length: Int.max, text: nil))
        XCTAssertNil(Control.textRange("milk", start: 5, length: 0, text: nil))
        XCTAssertEqual(Control.textRange("milk", start: 4, length: 0, text: nil), NSRange(location: 4, length: 0))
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
                _ = writeAll(writer, [UInt8](repeating: 0x61, count: size) + [0x0A, 0x62])
                close(writer)
            }
            sender.start()
            let line = ControlListen.readLine(reader, most: C12Ops.Limits.controlListenLineBytes)
            XCTAssertEqual(line?.count, kept ? size : nil, "a line of \(size) bytes")
            close(reader)
        }
        let (reader, writer) = pair()
        _ = writeAll(writer, Array("no newline".utf8))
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

    /// The session answers these bad_request before control.listen runs.
    func testListenRejectsInvalidTokenParam() throws {
        let op = try XCTUnwrap(OpTable.find("control.listen"))
        for bad in ["", 123, NSNull()] as [Any] {
            XCTAssertNotNil(OpTable.paramsError(op, ["endpoint": "/tmp/cc.sock", "token": bad]), "control.listen took token \(bad)")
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
            XCTAssertTrue(writeAll(fd, Array(payload)))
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
