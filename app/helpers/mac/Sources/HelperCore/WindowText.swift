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
                        "label": JSON.optional(node.title ?? node.description),
                        "value": JSON.optional(node.value.map { WindowTree.cut($0, lineText.valueScalars) }),
                        "selection": JSON.optional(id == focused ? selection : nil), "bounds": node.frame.map(rectJSON) ?? NSNull()])
            open.append((line.depth, id))
        }
        return out
    }

    /// The lines, then `selected text: ` and the selection cut to what `maxScalars` leaves; `cut` when it did not fit whole.
    /// `selection` is the selection cut to that room for the focused node, nil when no room was left.
    static func text(_ lines: [TreeLine], selection: String?, maxScalars: Int) -> (text: String, cut: Bool, selection: String?) {
        var parts = lines.map(\.text)
        guard let selection, !selection.isEmpty else { return (parts.joined(separator: "\n"), false, selection) }
        let head = "selected text: ", flat = WindowTree.flat(selection)
        let room = maxScalars - parts.reduce(head.unicodeScalars.count) { $0 + $1.unicodeScalars.count + 1 }
        guard room > 0 else { return (parts.joined(separator: "\n"), true, nil) }
        let kept = WindowTree.cut(flat, room)
        parts.append(head + kept)
        return (parts.joined(separator: "\n"), kept.unicodeScalars.count < flat.unicodeScalars.count, WindowTree.cut(selection, room))
    }

    /// The reasons a read is truncated: `walk`'s, then `ax_time_slice` for a selection read that timed out, `char_budget`
    /// for a kept value longer than its line shows or a selection cut to the scalars left, and `ax_unreadable_nodes_or_text`
    /// for a text area of which only the visible text was read.
    static func reasons(_ walk: [String], kept: [TreeNode], selectionCut: Bool, selectionTimedOut: Bool) -> [String] {
        var reasons = walk
        func add(_ reason: String) { if !reasons.contains(reason) { reasons.append(reason) } }
        if selectionTimedOut { add("ax_time_slice") }
        if selectionCut || WindowTree.cuts(kept, lineText) { add("char_budget") }
        if kept.contains(where: \.partial) { add("ax_unreadable_nodes_or_text") }
        return reasons
    }

    /// The focused control's line alone, without its value; nil when a read of `reader` timed out.
    static func focusedLine(_ focus: AXUIElement?, in frame: CGRect?, reader: AXReader, maxScalars: Int) -> TreeWalk<Int>? {
        let node = focus.flatMap { WindowTree.node($0, reader, values: .unread) }.flatMap { Control.keeps($0.node, in: frame) ? $0.node : nil }
        if reader.timedOut { return nil }
        return WindowTree.outline(0, read: { _ in node.map { ($0, []) } }, focus: { _ in true }, pointer: { _ in false },
                                  maxLines: 1, maxScalars: maxScalars, text: lineText, stop: { false })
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
        var truncated = false, reasons: [String] = []
        if focusedLevel {
            guard let walked = focusedLine(focus, in: frame, reader: reader, maxScalars: maxScalars) else { return AX.timeout(AX.text) }
            (lines, kept, focused) = (walked.lines, walked.nodes.map(\.node), walked.lines.isEmpty ? nil : 0)
            truncated = walked.truncated
            if truncated { reasons.append("char_budget") }
        } else {
            let walked = Control.walk(window, pid: pid, bounds: frame, focus: focus, pointer: nil, values: .whole, limit: AX.text,
                                      deadline: deadline, maxLines: C12Ops.Limits.axWindowTextMaxLines, maxScalars: maxScalars,
                                      text: lineText, cancelled: cancelled)
            if walked.skipped && walked.tree.lines.isEmpty { return AX.timeout(AX.text) }
            (lines, kept, focused) = (walked.tree.lines, walked.tree.nodes.map(\.node), focus.flatMap { walked.tree.ids[$0] })
            truncated = walked.tree.truncated || walked.skipped
            if walked.skipped || walked.stopped { reasons.append("ax_time_slice") }
            if walked.tree.truncated && !walked.stopped { reasons.append("char_budget") }
        }
        let after = AXReader(pid: pid, limit: AX.probe, deadline: Date().addingTimeInterval(Control.afterSeconds))
        let selection = focused == nil ? nil : focus.flatMap { after.string($0, kAXSelectedTextAttribute) }
        let (text, cut, shown) = self.text(lines, selection: selection, maxScalars: maxScalars)
        reasons = self.reasons(reasons, kept: kept, selectionCut: cut, selectionTimedOut: after.timedOut)
        return .success(answer(matched: true, text: text, nodes: nodes(lines, kept, focused: focused, selection: shown),
                               truncated: truncated || !reasons.isEmpty, reasons: reasons, scope: scope))
    }
}
