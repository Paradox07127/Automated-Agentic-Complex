import AppKit
import ApplicationServices

/// `ax.window_text`: one read of a window through `control.observe`'s walk (`Control.walk`), password controls and what
/// is under them left out: at the window level its tree, at the focused level the focused control's line only, each with
/// the focused control's selection as a last line. The text is not redacted (the main process does that).
enum WindowText {
    /// The end of the whole read: `control.observe`'s walk budget.
    static func deadline(pid: Int32) -> Date {
        Control.walkDeadline(young: Control.young(NSRunningApplication(processIdentifier: pid)?.launchDate?.timeIntervalSince1970 ?? 0))
    }
    static let lineText = TreeText(names: true, titleScalars: Int.max, valueScalars: C12Ops.Limits.axWindowTextValueScalars)
    private static let lock = NSLock()
    private static var made = 0

    /// One node per numbered line: the line number is its id, the numbered line it is under its parent (-1 for none), and
    /// the `focused` line carries `selection`. Values are cut as the lines cut them.
    static func nodes(_ lines: [TreeLine], _ nodes: [TreeNode], focused: Int?, selection: String?) -> [[String: Any]] {
        var open: [(depth: Int, id: Int)] = [], out: [[String: Any]] = []
        for line in lines {
            guard let id = line.id else { continue }
            while let last = open.last, last.depth >= line.depth { open.removeLast() }
            let node = nodes[id]
            out.append(["id": id, "parent": open.last?.id ?? -1, "role": node.role, "native_role": node.role,
                        "label": JSON.optional(AXRules.label([node.title, node.description])),
                        "value": JSON.optional(node.value.map { WindowTree.cut($0, lineText.valueScalars) }),
                        "selection": JSON.optional(id == focused ? selection : nil), "bounds": node.frame.map(rectJSON) ?? NSNull()])
            open.append((line.depth, id))
        }
        return out
    }

    /// The lines, then `selected text: ` and the selection cut to what `maxScalars` leaves; `cut` when it did not fit whole.
    /// `selection` is the part of the selection whose written form fits that room, for the focused node; nil when no room
    /// was left. A line break is written as two scalars and never split.
    static func text(_ lines: [TreeLine], selection: String?, maxScalars: Int) -> (text: String, cut: Bool, selection: String?) {
        var parts = lines.map(\.text)
        guard let selection, !selection.isEmpty else { return (parts.joined(separator: "\n"), false, selection) }
        let head = "selected text: "
        let room = maxScalars - parts.reduce(head.unicodeScalars.count) { $0 + $1.unicodeScalars.count + 1 }
        guard room > 0 else { return (parts.joined(separator: "\n"), true, nil) }
        let scalars = Array(selection.unicodeScalars)
        var end = 0, width = 0
        while end < scalars.count {
            let breaks = scalars[end] == "\n" || scalars[end] == "\r"
            let step = scalars[end] == "\r" && end + 1 < scalars.count && scalars[end + 1] == "\n" ? 2 : 1
            guard width + (breaks ? 2 : 1) <= room else { break }
            width += breaks ? 2 : 1
            end += step
        }
        let shown = String(String.UnicodeScalarView(scalars[0..<end]))
        parts.append(head + WindowTree.flat(shown))
        return (parts.joined(separator: "\n"), end < scalars.count, shown)
    }

    /// The reasons a read is truncated: `walk`'s, then `ax_time_slice` for a selection read that timed out, `char_budget`
    /// for a kept value longer than its line shows or a selection cut to the scalars left, and `ax_unreadable_nodes_or_text`
    /// for a text area of which only the visible text was read or a read an AX error may have left short (`unreadable`).
    static func reasons(_ walk: [String], kept: [TreeNode], selectionCut: Bool, selectionTimedOut: Bool, unreadable: Bool) -> [String] {
        var reasons = walk
        func add(_ reason: String) { if !reasons.contains(reason) { reasons.append(reason) } }
        if selectionTimedOut { add("ax_time_slice") }
        if selectionCut || WindowTree.cuts(kept, lineText) { add("char_budget") }
        if unreadable || kept.contains(where: \.partial) { add("ax_unreadable_nodes_or_text") }
        return reasons
    }

    /// The focused control's selection, none unless `readable` (it is no password control, read without an AX error)
    /// holds both before and after `read`.
    static func selection(readable: () -> Bool, read: () -> String?) -> String? {
        guard readable() else { return nil }
        let selection = read()
        return readable() ? selection : nil
    }

    /// Whether the walk from `window` would reach `focus`: every element from `focus`'s parent up to `window` is one it
    /// keeps (`kept`), and each parent read answers.
    static func reached<Node: Hashable>(_ focus: Node, from window: Node, parent: (Node) -> Node?, kept: (Node) -> Bool) -> Bool {
        var node = focus
        for _ in 0..<64 {
            guard let up = parent(node), kept(up) else { return false }
            if up == window { return true }
            node = up
        }
        return false
    }

    /// The focused control's line alone, without its value, none when it is in a password control or not reached from
    /// `window`, `uncertain` after any AX error of `reader`, which may have hidden the focus or left it out; nil when a
    /// read of `reader` timed out.
    static func focusedLine(_ focus: AXUIElement?, in window: AXUIElement, frame: CGRect?, reader: AXReader,
                            maxScalars: Int) -> (walk: TreeWalk<Int>, uncertain: Bool)? {
        func kept(_ element: AXUIElement) -> TreeNode? {
            let failures = reader.failures
            let got = WindowTree.node(element, reader, values: .unread)
            return self.kept(got, failed: reader.failures > failures, in: frame)
        }
        let node = focus.flatMap { focus in
            reached(focus, from: window, parent: { reader.element($0, kAXParentAttribute) }, kept: { kept($0) != nil }) ? kept(focus) : nil
        }
        if reader.timedOut { return nil }
        let walk = WindowTree.outline(0, read: { _ in node.map { ($0, []) } }, focus: { _ in true }, pointer: { _ in false },
                                      maxLines: 1, maxScalars: maxScalars, text: lineText, stop: { false })
        return (walk, reader.failures > 0)
    }

    /// The node `focusedLine` keeps of one `WindowTree.node` read, as the walk keeps it: none after an AX error during the
    /// read (`failed`) that may have hidden a password control.
    static func kept<Children>(_ got: (node: TreeNode, children: Children)?, failed: Bool, in frame: CGRect?) -> TreeNode? {
        Control.vouched(got, failed: failed).got.flatMap { Control.keeps($0.node, in: frame) ? $0.node : nil }
    }

    /// Whether a window-level walk is truncated, and `reasons`' walk reasons: `ax_time_slice` for a subtree that timed out or
    /// a walk the deadline ended, `char_budget` for lines cut, and `ax_unreadable_nodes_or_text` for a subtree left out after
    /// an AX error.
    static func coverage(_ walked: Control.Walked) -> (truncated: Bool, reasons: [String]) {
        var reasons: [String] = []
        if walked.skipped || walked.stopped { reasons.append("ax_time_slice") }
        if walked.tree.truncated && !walked.stopped { reasons.append("char_budget") }
        if walked.uncertain { reasons.append("ax_unreadable_nodes_or_text") }
        return (walked.tree.truncated || walked.skipped || walked.uncertain, reasons)
    }

    static func answer(matched: Bool, text: String, nodes: [[String: Any]], truncated: Bool, reasons: [String],
                       scope: String) -> [String: Any] {
        let id = lock.withLock { () -> String in
            made += 1
            return "s-\(made)"
        }
        return ["snapshot_id": id, "matched": matched, "text": text, "nodes": nodes,
                "coverage": ["status": truncated ? "truncated" : "complete", "scope": scope, "reasons": reasons,
                             "captured_nodes": nodes.count, "captured_chars": text.unicodeScalars.count]]
    }

    static func read(_ params: [String: Any], cancelled: @escaping () -> Bool) -> Outcome {
        guard AX.trusted else { return AX.denied }
        guard let pid = AX.livePid(params["pid"]) else { return AX.gone }
        guard !AX.skipped(pid) else { return AX.timeout(AX.text) }
        // Electron's switch only: the browsers' one slows heavy pages and makes window moves animate.
        _ = AccessibilitySwitch.turnOn(pid, browsers: false)
        let focusedLevel = params["level"] as? String == "focused"
        let scope = focusedLevel ? "focused_control" : "visible_window"
        let deadline = deadline(pid: pid)
        let reader = AXReader(pid: pid, limit: AX.text, deadline: deadline)
        let window = WindowTree.window(params, reader)
        if reader.timedOut { return AX.timeout(AX.text) }
        if window == nil, reader.failure != nil { return WindowTree.unavailable }
        guard let window else { return .success(answer(matched: false, text: "", nodes: [], truncated: false, reasons: [], scope: scope)) }
        let frame = reader.frame(window)
        let focus = reader.element(reader.app(), kAXFocusedUIElementAttribute).flatMap { element in
            reader.element(element, kAXWindowAttribute).flatMap { CFEqual($0, window) ? element : nil }
        }
        let maxScalars = focusedLevel ? C12Ops.Limits.axWindowTextFocusedMaxScalars : C12Ops.Limits.axWindowTextMaxScalars
        let lines: [TreeLine], kept: [TreeNode], focused: Int?
        var truncated = false, uncertain = false, focusKept = false, reasons: [String] = []
        if focusedLevel {
            guard let line = focusedLine(focus, in: window, frame: frame, reader: reader, maxScalars: maxScalars) else { return AX.timeout(AX.text) }
            let walked = line.walk
            (lines, kept, focused) = (walked.lines, walked.nodes.map(\.node), walked.lines.isEmpty ? nil : 0)
            (truncated, uncertain, focusKept) = (walked.truncated, line.uncertain, !walked.lines.isEmpty)
            if truncated { reasons.append("char_budget") }
        } else {
            let walked = Control.walk(window, pid: pid, bounds: frame, focus: focus, pointer: nil, values: .whole, limit: AX.text,
                                      deadline: deadline, maxLines: C12Ops.Limits.axWindowTextMaxLines, maxScalars: maxScalars,
                                      text: lineText, cancelled: cancelled)
            if walked.skipped && walked.tree.lines.isEmpty { return AX.timeout(AX.text) }
            (lines, kept, focused) = (walked.tree.lines, walked.tree.nodes.map(\.node), focus.flatMap { walked.tree.ids[$0] })
            (truncated, reasons) = coverage(walked)
            focusKept = walked.focusKept
        }
        let after = AXReader(pid: pid, limit: AX.probe, deadline: Date().addingTimeInterval(Control.afterSeconds))
        let selection = focused == nil ? nil : focus.flatMap { focus in
            self.selection(readable: {
                let failures = after.failures
                let v = after.attributes(focus, [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute])
                return Control.readsSelection(focusKept: focusKept, role: v[0] as? String, subrole: v[1] as? String,
                                              title: v[2] as? String, description: v[3] as? String, timedOut: after.timedOut,
                                              failed: after.failures > failures)
            }, read: { after.string(focus, kAXSelectedTextAttribute) })
        }
        let (text, cut, shown) = self.text(lines, selection: selection, maxScalars: maxScalars)
        reasons = self.reasons(reasons, kept: kept, selectionCut: cut, selectionTimedOut: after.timedOut,
                               unreadable: uncertain || after.failures > 0)
        return .success(answer(matched: true, text: text, nodes: nodes(lines, kept, focused: focused, selection: shown),
                               truncated: truncated || !reasons.isEmpty, reasons: reasons, scope: scope))
    }
}
