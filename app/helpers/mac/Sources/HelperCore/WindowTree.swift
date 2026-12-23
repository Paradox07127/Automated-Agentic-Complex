import AppKit
import ApplicationServices

/// Items `first`...`last` (from 1) of `total` are on screen.
struct TreeRange: Equatable {
    var first: Int
    var last: Int
    var total: Int
}

/// What one element gives its line.
struct TreeNode {
    var role: String
    var subrole: String? = nil
    var title: String? = nil
    var description: String? = nil
    var value: String? = nil
    var selected = false
    var disabled = false
    var expanded: Bool? = nil
    /// Set when only part of the children are on screen; the walk gets only those.
    var shown: TreeRange? = nil
    /// In CG global points; nil when the app gives none or a non-finite one.
    var frame: CGRect? = nil
    /// The protocol's actions.
    var actions: [String] = []
    /// Of its value only the text on screen was read.
    var partial = false

    var secure: Bool { AXRules.isSecure(role: role, subrole: subrole, title: title, description: description) }
}

/// What a line shows of an element's text: its title, description and value cut to these many scalars, or none of them.
struct TreeText {
    var names = true
    var titleScalars = Int.max
    var valueScalars = C12Ops.Limits.axWindowTreeValueScalars
}

/// The values a walk reads: every value whole, the values on screen (of a text area its visible range), or none.
enum TreeValues {
    case whole, visible, unread
}

/// An element `control.observe` keeps, with the kept elements under it.
struct TreeItem<Node> {
    let element: Node
    let node: TreeNode
    var children: [TreeItem<Node>]
    /// It or an element under it is the focus or under the pointer.
    var holds: Bool
}

/// A walk's lines, and the element of each numbered line (`nodes[id]`) and what that element gave.
struct TreeWalk<Node> {
    var lines: [TreeLine] = []
    var nodes: [(element: Node, node: TreeNode)] = []
    var truncated = false
}

extension TreeWalk where Node: Hashable {
    /// The line number of each element that has a line.
    var ids: [Node: Int] {
        var ids: [Node: Int] = [:]
        for (id, entry) in nodes.enumerated() where ids[entry.element] == nil { ids[entry.element] = id }
        return ids
    }
}

/// One line of a tree: `head` is the role and the title, `tail` the value, the description and the states. A line of
/// left-out siblings (`… N more`) has no number.
struct TreeLine: Equatable {
    let depth: Int
    let id: Int?
    let head: String
    let tail: String

    var text: String { String(repeating: "\t", count: depth) + (id.map { "\($0) " } ?? "") + "\(head)\(tail)" }
    /// The line without its number, which every line above an added or removed one shifts.
    var key: String { "\(depth)\u{1F}\(head)\u{1F}\(tail)" }
    /// What a `~` line keeps.
    var place: String { "\(depth)\u{1F}\(head)" }
}

/// `ax.window_tree`: one window's elements as `control.observe` walks them (`Control.walk`), as indented lines in
/// preorder, and against a kept version only the lines that changed. The text is not redacted (the main process does that).
enum WindowTree {
    /// The whole read, the window lookup included.
    static let seconds: TimeInterval = 0.25
    /// Above this many old-by-new line pairs the changed middle is all `-` then all `+`.
    private static let diffCells = 4_000_000
    private static let valueRoles: Set<String> = ["AXStaticText", "AXTextField", "AXTextArea", "AXComboBox", "AXCheckBox",
                                                  "AXRadioButton", "AXPopUpButton"]
    private static let attributes = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                                     kAXHiddenAttribute, kAXSelectedAttribute, kAXEnabledAttribute, kAXExpandedAttribute,
                                     kAXVisibleRowsAttribute, kAXRowsAttribute, kAXVisibleChildrenAttribute, kAXChildrenAttribute,
                                     kAXPositionAttribute, kAXSizeAttribute]

    private struct Version {
        let id: String
        let window: String
        let lines: [TreeLine]
    }

    /// Versions kept for `previous`, oldest first.
    private static let lock = NSLock()
    private static var versions: [Version] = []
    private static var made = 0
    private static let keptTrees = 8

    // MARK: lines

    /// `AXStaticText` → `static text`.
    static func roleName(_ role: String) -> String {
        var name = "", previous: Character?
        for c in role.hasPrefix("AX") ? String(role.dropFirst(2)) : role {
            if c.isUppercase, let p = previous, p.isLowercase || p.isNumber { name.append(" ") }
            name += c.lowercased()
            previous = c
        }
        return name
    }

    static func range(first: Int?, shown: Int, total: Int) -> TreeRange? {
        guard shown > 0, shown < total else { return nil }
        let start = first ?? 0
        return TreeRange(first: start + 1, last: min(start + shown, total), total: total)
    }

    static func describe(_ node: TreeNode, text: TreeText = TreeText()) -> (head: String, tail: String) {
        let title = text.names ? present(node.title) : nil, description = text.names ? present(node.description) : nil
        var head = roleName(node.role)
        if let label = title ?? description { head += " " + flat(cut(label, text.titleScalars)) }
        var tail = ""
        if text.names, !node.secure, valueRoles.contains(node.role), let value = present(node.value) {
            tail += ", Value: " + flat(cut(value, text.valueScalars))
        }
        if title != nil, let description, description != title { tail += ", Description: " + flat(cut(description, text.titleScalars)) }
        if node.selected { tail += " (selected)" }
        if node.disabled { tail += " (disabled)" }
        if let expanded = node.expanded { tail += expanded ? " (expanded)" : " (collapsed)" }
        if let shown = node.shown { tail += " (showing \(shown.first)-\(shown.last) of \(shown.total) items)" }
        return (head, tail)
    }

    private static func present(_ text: String?) -> String? { text.flatMap { $0.isEmpty ? nil : $0 } }

    static func cut(_ text: String, _ most: Int) -> String {
        let scalars = text.unicodeScalars
        return scalars.count > most ? String(String.UnicodeScalarView(scalars.prefix(most))) : text
    }

    /// One line per element: line breaks are written as `\n`, tabs as spaces.
    static func flat(_ text: String) -> String {
        text.replacingOccurrences(of: "\r\n", with: "\\n").replacingOccurrences(of: "\n", with: "\\n")
            .replacingOccurrences(of: "\r", with: "\\n").replacingOccurrences(of: "\t", with: " ")
    }

    // MARK: the walk's tree

    private static let bareRoles: Set<String> = ["AXGroup", "AXCell", "AXImage", "AXSplitGroup", "AXScrollArea", "AXSplitter",
                                                 "AXUnknown", "AXLayoutArea", "AXLayoutItem"]
    /// Children shown of a container with more than `most`: the first `head`, the last `tail` and the ones that hold the
    /// focus or the pointer or are selected; the rest is one `… N more` line per gap.
    typealias Run = (most: Int, head: Int, tail: Int)
    static let runs: [Run] = [(30, 20, 5), (12, 8, 2)]

    /// A structural element with nothing of its own (states other than selected do not count) gives no line; its children
    /// take its place.
    static func bare(_ node: TreeNode) -> Bool {
        bareRoles.contains(node.role) && present(node.title) == nil && present(node.description) == nil && present(node.value) == nil
            && node.actions.isEmpty && !node.selected
    }

    private static let echoRoles: Set<String> = ["AXStaticText", "AXImage"]

    /// A text or image without children whose every name and value, trimmed, is in the name of the line it is under gives
    /// no line when that line can be pressed (a web button "Send" over a text "Send"); a selected one does. Under a line
    /// that cannot be pressed, such as the window, a short text would vanish into any longer name.
    static func echoes(_ node: TreeNode, under parent: TreeNode?) -> Bool {
        guard echoRoles.contains(node.role), !node.selected, let parent, !parent.actions.isEmpty,
              let label = present(parent.title) ?? present(parent.description) else { return false }
        let texts = [node.title, node.description, node.value].compactMap { present($0?.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return !texts.isEmpty && texts.allSatisfy { label.contains($0) }
    }

    /// The whole window for `control.observe`: every element `read` gives, but the bare and the echoing ones other than the
    /// focus; then numbered lines within `maxLines` and `maxScalars` (each line with its newline), leaving out the middle of
    /// long runs of siblings as `runs` says, and cut (truncated) only when that is not enough. A walk that `stop` ended is
    /// truncated.
    static func outline<Node>(_ root: Node, read: (Node) -> (node: TreeNode, children: [Node])?, focus: (Node) -> Bool,
                              pointer: (Node) -> Bool, maxLines: Int, maxScalars: Int, text: TreeText,
                              stop: () -> Bool) -> TreeWalk<Node> {
        let (items, stopped) = collect(root, read: read, focus: focus, pointer: pointer, stop: stop)
        var walked = TreeWalk<Node>()
        for run in [nil] + runs.map(Optional.some) {
            walked = render(items, text: text, run: run)
            if walked.lines.count <= maxLines && cost(walked.lines) <= maxScalars {
                walked.truncated = stopped
                return walked
            }
        }
        var kept = 0, scalars = 0
        for line in walked.lines {
            let more = line.text.unicodeScalars.count + 1
            guard kept < maxLines, scalars + more <= maxScalars else { break }
            kept += 1
            scalars += more
        }
        walked.lines.removeSubrange(kept...)
        walked.nodes.removeSubrange(walked.lines.filter { $0.id != nil }.count...)
        walked.truncated = true
        return walked
    }

    private static func cost(_ lines: [TreeLine]) -> Int { lines.reduce(0) { $0 + $1.text.unicodeScalars.count + 1 } }

    /// An element `collect` is under, with its children read so far.
    private struct Open<Node> {
        let element: Node
        let node: TreeNode
        let children: [Node]
        /// It gives a line.
        let lined: Bool
        var next = 0
        var kept: [TreeItem<Node>] = []
        var holds: Bool
    }

    /// The kept elements from `root` in preorder.
    private static func collect<Node>(_ root: Node, read: (Node) -> (node: TreeNode, children: [Node])?, focus: (Node) -> Bool,
                                      pointer: (Node) -> Bool, stop: () -> Bool) -> (items: [TreeItem<Node>], stopped: Bool) {
        var stopped = false, open: [Open<Node>] = [], top: [TreeItem<Node>] = []
        func enter(_ element: Node) {
            if stop() {
                stopped = true
                return
            }
            guard let got = read(element) else { return }
            let focused = focus(element)
            let lined = !(bare(got.node) && !focused)
                && !(got.children.isEmpty && !focused && echoes(got.node, under: open.last(where: { $0.lined })?.node))
            open.append(Open(element: element, node: got.node, children: got.children, lined: lined, holds: focused || pointer(element)))
        }
        enter(root)
        while let last = open.last {
            if !stopped, last.next < last.children.count {
                open[open.count - 1].next += 1
                enter(last.children[last.next])
                continue
            }
            open.removeLast()
            let made = !last.lined ? last.kept
                : [TreeItem(element: last.element, node: last.node, children: last.kept, holds: last.holds)]
            if open.isEmpty {
                top = made
            } else {
                open[open.count - 1].kept += made
                open[open.count - 1].holds = open[open.count - 1].holds || last.holds
            }
        }
        return (top, stopped)
    }

    private enum Shown<Node> {
        case item(TreeItem<Node>, depth: Int)
        case more(Int, depth: Int)
    }

    private static func render<Node>(_ items: [TreeItem<Node>], text: TreeText, run: Run?) -> TreeWalk<Node> {
        var walked = TreeWalk<Node>()
        var stack = shown(items, depth: 0, run: run).reversed() as [Shown<Node>]
        while let entry = stack.popLast() {
            switch entry {
            case let .more(count, depth):
                walked.lines.append(TreeLine(depth: depth, id: nil, head: "… \(count) more", tail: ""))
            case let .item(item, depth):
                let (head, tail) = describe(item.node, text: text)
                walked.lines.append(TreeLine(depth: depth, id: walked.nodes.count, head: head, tail: tail))
                walked.nodes.append((item.element, item.node))
                stack += shown(item.children, depth: depth + 1, run: run).reversed()
            }
        }
        return walked
    }

    private static func shown<Node>(_ items: [TreeItem<Node>], depth: Int, run: Run?) -> [Shown<Node>] {
        guard let run, items.count > run.most else { return items.map { .item($0, depth: depth) } }
        var out: [Shown<Node>] = [], gap = 0
        for (k, item) in items.enumerated() {
            if k < run.head || k >= items.count - run.tail || item.holds || item.node.selected {
                if gap > 0 { out.append(.more(gap, depth: depth)) }
                gap = 0
                out.append(.item(item, depth: depth))
            } else {
                gap += 1
            }
        }
        return out
    }

    // MARK: diff

    /// `+` added and `-` removed lines; a removed and an added line at the same place with the same depth, role and title
    /// are one `~` line with the new text. Unchanged lines are left out.
    static func diff(_ old: [TreeLine], _ new: [TreeLine]) -> [String] {
        var prefix = 0
        while prefix < old.count, prefix < new.count, old[prefix].key == new[prefix].key { prefix += 1 }
        var suffix = 0
        while suffix < old.count - prefix, suffix < new.count - prefix, old[old.count - 1 - suffix].key == new[new.count - 1 - suffix].key {
            suffix += 1
        }
        let a = Array(old[prefix..<(old.count - suffix)]), b = Array(new[prefix..<(new.count - suffix)])
        var out: [String] = [], i = 0, j = 0
        for (mi, mj) in commonLines(a.map(\.key), b.map(\.key)) + [(a.count, b.count)] {
            let gone = a[i..<mi], came = b[j..<mj]
            for k in 0..<max(gone.count, came.count) {
                let was = k < gone.count ? gone[gone.startIndex + k] : nil, now = k < came.count ? came[came.startIndex + k] : nil
                if let was, let now, was.place == now.place {
                    out.append("~" + now.text)
                    continue
                }
                if let was { out.append("-" + was.text) }
                if let now { out.append("+" + now.text) }
            }
            i = mi + 1
            j = mj + 1
        }
        return out
    }

    /// The index pairs of a longest common subsequence of `a` and `b`.
    private static func commonLines(_ a: [String], _ b: [String]) -> [(Int, Int)] {
        guard !a.isEmpty, !b.isEmpty, a.count * b.count <= diffCells else { return [] }
        var codes: [String: Int] = [:]
        for key in a where codes[key] == nil { codes[key] = codes.count }
        let x = a.map { codes[$0]! }, y = b.map { codes[$0] ?? -1 }
        let width = y.count + 1
        var lengths = [Int32](repeating: 0, count: (x.count + 1) * width)
        for i in stride(from: x.count - 1, through: 0, by: -1) {
            for j in stride(from: y.count - 1, through: 0, by: -1) {
                lengths[i * width + j] = x[i] == y[j] ? lengths[(i + 1) * width + j + 1] + 1
                    : max(lengths[(i + 1) * width + j], lengths[i * width + j + 1])
            }
        }
        var pairs: [(Int, Int)] = [], i = 0, j = 0
        while i < x.count, j < y.count {
            if x[i] == y[j] {
                pairs.append((i, j))
                i += 1
                j += 1
            } else if lengths[(i + 1) * width + j] >= lengths[i * width + j + 1] {
                i += 1
            } else {
                j += 1
            }
        }
        return pairs
    }

    // MARK: the op

    /// The changed lines against `old`; nil for the whole text when there is no `old` or this walk was truncated, whose
    /// unread lines a diff would give as removed.
    static func changes(_ lines: [TreeLine], against old: [TreeLine]?, truncated: Bool) -> [String]? {
        guard let old, !truncated else { return nil }
        return diff(old, lines)
    }

    /// The answer for a walked window, kept as a new version; against `previous` when it is a kept version of `window`.
    static func answer(lines: [TreeLine], truncated: Bool, secure: Bool, window: String, previous: String?) -> [String: Any] {
        let (id, old) = lock.withLock { () -> (String, [TreeLine]?) in
            made += 1
            let id = "t-\(made)"
            let old = previous.flatMap { asked in versions.first { $0.id == asked && $0.window == window }?.lines }
            versions.append(Version(id: id, window: window, lines: lines))
            if versions.count > keptTrees { versions.removeFirst(versions.count - keptTrees) }
            return (id, old)
        }
        var mode = "full", text = lines.map(\.text)
        if let changed = changes(lines, against: old, truncated: truncated) {
            text = changed
            mode = changed.isEmpty ? "no_change" : "diff"
        }
        return ["matched": true, "tree_id": id, "mode": mode, "text": text.joined(separator: "\n"), "lines": lines.count,
                "truncated": truncated, "secure": secure]
    }

    static let unavailable = Outcome.failure(code: "ax_unavailable", message: "the app does not answer AX reads of its windows")

    /// The window `params` names: the one window whose frame is within 2 points of `window_bounds`, else the app's focused one.
    static func window(_ params: [String: Any], _ reader: AXReader) -> AXUIElement? {
        let app = reader.app()
        guard let bounds = rectParam(params["window_bounds"]) else { return reader.element(app, kAXFocusedWindowAttribute) }
        let windows = reader.elements(app, kAXWindowsAttribute)
        return AXRules.matchWindow(frames: windows.map { reader.frame($0) }, target: bounds).map { windows[$0] }
    }

    static func read(_ params: [String: Any], cancelled: @escaping () -> Bool) -> Outcome {
        guard AX.trusted else { return AX.denied }
        guard let pid = AX.livePid(params["pid"]) else { return AX.gone }
        guard !AX.skipped(pid) else { return AX.timeout(AX.text) }
        let deadline = Date().addingTimeInterval(seconds)
        let reader = AXReader(pid: pid, limit: AX.text, deadline: deadline)
        let window = self.window(params, reader)
        if reader.timedOut { return AX.timeout(AX.text) }
        if window == nil, reader.failure != nil { return unavailable }
        guard let window else {
            let id = lock.withLock { () -> String in
                made += 1
                return "t-\(made)"
            }
            return .success(["matched": false, "tree_id": id, "mode": "full", "text": "", "lines": 0, "truncated": false, "secure": false])
        }
        let walked = Control.walk(window, pid: pid, bounds: reader.frame(window), focus: reader.element(reader.app(), kAXFocusedUIElementAttribute),
                                  pointer: nil, values: .whole, limit: AX.text, deadline: deadline,
                                  maxLines: C12Ops.Limits.axWindowTreeMaxLines, maxScalars: C12Ops.Limits.axWindowTreeMaxScalars,
                                  text: TreeText(), cancelled: cancelled)
        if walked.skipped && walked.tree.lines.isEmpty { return AX.timeout(AX.text) }
        return .success(answer(walked, window: "\(pid):\(CFHash(window))", previous: params["previous"] as? String))
    }

    /// `answer` of a walk: secure and truncated also when a subtree was left out after an AX error that may have hidden a
    /// password control.
    static func answer(_ walked: Control.Walked, window: String, previous: String?) -> [String: Any] {
        answer(lines: walked.tree.lines, truncated: truncated(walked.tree, skipped: walked.skipped || walked.uncertain),
               secure: walked.secure || walked.uncertain,
               window: window, previous: previous)
    }

    /// A walk is truncated when it was cut, a subtree timed out (`skipped`) or of a value only the text on screen was read.
    static func truncated<Node>(_ tree: TreeWalk<Node>, skipped: Bool) -> Bool {
        tree.truncated || skipped || tree.nodes.contains { $0.node.partial }
    }

    /// A node's value is longer than a line of `text` shows.
    static func cuts(_ nodes: [TreeNode], _ text: TreeText) -> Bool {
        nodes.contains { ($0.value?.unicodeScalars.count ?? 0) > text.valueScalars }
    }

    /// What a node is walked through, all and on screen: its rows when it gives some and visible rows, else its children
    /// (Chromium's web area gives empty rows beside its children).
    static func items<T>(rows: [T]?, visibleRows: [T]?, children: [T]?, visibleChildren: [T]?) -> (all: [T], visible: [T]?) {
        if let rows, !rows.isEmpty, let visibleRows { return (rows, visibleRows) }
        return (children ?? [], visibleChildren)
    }

    /// An AX value as a line shows it and `control.read` gives it: a switch's or a slider's number as its text.
    static func valueText(_ value: CFTypeRef?) -> String? { value as? String ?? (value as? NSNumber)?.stringValue }

    /// The value a line of `role` shows, as `values` says, from `read` (an attribute) and `ranged` (a parameterized one).
    /// A whole text area is read by its length, else its value; `partial` when only its visible text could be read.
    static func value(role: String, values: TreeValues, read: (String) -> CFTypeRef?,
                      ranged: (String, CFTypeRef) -> CFTypeRef?) -> (text: String?, partial: Bool) {
        switch values {
        case .unread: return (nil, false)
        case .visible where role == "AXTextArea":
            guard let range = read(kAXVisibleCharacterRangeAttribute), CFGetTypeID(range) == AXValueGetTypeID(),
                  AXValueGetType(range as! AXValue) == .cfRange else { return (nil, false) }
            return (ranged(kAXStringForRangeParameterizedAttribute, range) as? String, false)
        case .whole where role == "AXTextArea":
            if let length = (read(kAXNumberOfCharactersAttribute) as? NSNumber)?.intValue, length > 0 {
                var range = CFRange(location: 0, length: length)
                if let parameter = AXValueCreate(.cfRange, &range),
                   let text = ranged(kAXStringForRangeParameterizedAttribute, parameter) as? String {
                    return (text, false)
                }
            }
            if let text = valueText(read(kAXValueAttribute)) { return (text, false) }
            return (value(role: role, values: .visible, read: read, ranged: ranged).text, true)
        case .visible, .whole: return (valueText(read(kAXValueAttribute)), false)
        }
    }

    /// Nil for a hidden or role-less element. A secure one's value is never read, nor one's whose roles and names do not
    /// rule that out.
    static func node(_ element: AXUIElement, _ reader: AXReader, values: TreeValues) -> (node: TreeNode, children: [AXUIElement])? {
        checked(element, reader, values: values).got
    }

    /// `node` with whether an AX error hit the read of its roles and names (`failed`) or of its items (`lost`).
    static func checked(_ element: AXUIElement, _ reader: AXReader, values: TreeValues)
        -> (got: (node: TreeNode, children: [AXUIElement])?, failed: Bool, lost: Bool) {
        node(read: { names in
            let failures = reader.failures
            // Past the deadline a read gets no value and notes no error.
            return (reader.attributes(element, names), reader.failures > failures || reader.expired)
        }, values: values, value: { reader.value(element, $0) }, ranged: { reader.parameterized(element, $0, $1) })
    }

    /// `node` over `read`, a batched read of attributes and whether an item of it failed, and `value` and `ranged`, the
    /// element's reads of an attribute and a parameterized one. A role-less element with items is `failed` too: what is
    /// under it is left out unjudged.
    static func node(read: ([String]) -> (values: [CFTypeRef?], failed: Bool), values: TreeValues, value: (String) -> CFTypeRef?,
                     ranged: (String, CFTypeRef) -> CFTypeRef?) -> (got: (node: TreeNode, children: [AXUIElement])?, failed: Bool, lost: Bool) {
        var (v, failed) = read(attributes)
        var lost = false
        if failed {
            // Only an error in the roles and names may hide a password control, and only one in the items what is under it.
            let names = read(Array(attributes[0..<4])), items = read(Array(attributes[8..<12]))
            let named = AXRules.isSecure(role: v[0] as? String, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String)
            // A first read that named a password control keeps its names; only a role the error kept out is read again.
            if !named { v.replaceSubrange(0..<4, with: names.values) } else if v[0] == nil { v[0] = names.values[0] }
            v.replaceSubrange(8..<12, with: items.values)
            (failed, lost) = (names.failed, items.failed)
        }
        guard (v[4] as? Bool) != true else { return (nil, failed, lost) }
        guard let role = v[0] as? String else {
            return (nil, failed || lost || v[8..<12].contains { ($0 as? [AXUIElement])?.isEmpty == false }, lost)
        }
        var node = TreeNode(role: role, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String,
                            selected: (v[5] as? Bool) == true, disabled: (v[6] as? Bool) == false, expanded: v[7] as? Bool,
                            frame: AXReader.rect(v[12], v[13]))
        let (all, visible) = items(rows: v[9] as? [AXUIElement], visibleRows: v[8] as? [AXUIElement],
                                   children: v[11] as? [AXUIElement], visibleChildren: v[10] as? [AXUIElement])
        if let visible, let head = visible.first {
            node.shown = range(first: all.firstIndex { CFEqual($0, head) }, shown: visible.count, total: all.count)
        }
        if valueRoles.contains(role), !node.secure,
           Control.vouched(role: role, subrole: node.subrole, title: node.title, description: node.description, failed: failed) {
            (node.value, node.partial) = WindowTree.value(role: role, values: values, read: value, ranged: ranged)
        }
        return ((node, visible ?? all), failed, lost)
    }
}
