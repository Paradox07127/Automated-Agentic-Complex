import AppKit
import ApplicationServices

/// `ax.window_text`: one read of a window through `control.observe`'s walk (`Control.walk`), password controls and what
/// is under them left out: at the window level its tree, at the focused level the focused control's line only, each with
/// the focused control's selection as a last line. The text is not redacted (the main process does that).
enum WindowText {
    static let lineText = TreeText(names: true, titleScalars: Int.max, valueScalars: C12Ops.Limits.axWindowTextValueScalars)

    /// The frames of the numbered lines without one under them that have a label or value; nil when no line has a frame.
    static func textRects(_ lines: [TreeLine], _ nodes: [TreeNode]) -> [CGRect]? {
        let numbered = lines.compactMap { line in line.id.map { (depth: line.depth, node: nodes[$0]) } }
        guard numbered.contains(where: { $0.node.frame != nil }) else { return nil }
        return numbered.enumerated().compactMap { at, line in
            let leaf = at + 1 == numbered.count || numbered[at + 1].depth <= line.depth
            let shows = [AXRules.label([line.node.title, line.node.description]), line.node.value].contains {
                $0?.contains { !$0.isWhitespace } ?? false
            }
            return leaf && shows ? line.node.frame : nil
        }
    }

    /// The lines, then `selected text: ` and the selection cut to what `maxScalars` leaves. A line break is written as two
    /// scalars and never split.
    static func text(_ lines: [TreeLine], selection: String?, maxScalars: Int) -> String {
        var parts = lines.map(\.text)
        guard let selection, !selection.isEmpty else { return parts.joined(separator: "\n") }
        let head = "selected text: "
        let room = maxScalars - parts.reduce(head.unicodeScalars.count) { $0 + $1.unicodeScalars.count + 1 }
        guard room > 0 else { return parts.joined(separator: "\n") }
        let scalars = Array(selection.unicodeScalars)
        var end = 0, width = 0
        while end < scalars.count {
            let breaks = scalars[end] == "\n" || scalars[end] == "\r"
            let step = scalars[end] == "\r" && end + 1 < scalars.count && scalars[end + 1] == "\n" ? 2 : 1
            guard width + (breaks ? 2 : 1) <= room else { break }
            width += breaks ? 2 : 1
            end += step
        }
        parts.append(head + WindowTree.flat(String(String.UnicodeScalarView(scalars[0..<end]))))
        return parts.joined(separator: "\n")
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
    /// `window`; nil when a read of `reader` timed out.
    private static func focusedLine(_ focus: AXUIElement?, in window: AXUIElement, frame: CGRect?, reader: AXReader,
                                    maxScalars: Int) -> TreeWalk<Int>? {
        func kept(_ element: AXUIElement) -> TreeNode? {
            WindowTree.node(element, reader, values: .unread).got.flatMap { Control.keeps($0.node, in: frame) ? $0.node : nil }
        }
        let node = focus.flatMap { focus in
            reached(focus, from: window, parent: reader.parent, kept: { kept($0) != nil }) ? kept(focus) : nil
        }
        if reader.timedOut { return nil }
        return WindowTree.outline(0, read: { _ in node.map { ($0, []) } }, focus: { _ in true }, pointer: { _ in false },
                                  maxLines: 1, maxScalars: maxScalars, text: lineText, stop: { false })
    }

    static func read(_ params: [String: Any], cancelled: @escaping () -> Bool) throws(Outcome) -> Outcome {
        let reader = try AXReader(params, limit: AX.text), pid = reader.pid
        // Electron's switch only: the browsers' one slows heavy pages and makes window moves animate.
        _ = AccessibilitySwitch.turnOn(pid, browsers: false)
        let focusedLevel = params["level"] as? String == "focused"
        let deadline = Control.walkDeadline(young: Control.young(NSRunningApplication(processIdentifier: pid)?.launchDate?.timeIntervalSince1970 ?? 0))
        reader.deadline = deadline
        guard let window = try WindowTree.window(params, reader) else { return .success(["matched": false, "text": ""]) }
        let frame = reader.frame(window)
        let focus = reader.focus().flatMap { reader.element($0, kAXWindowAttribute) == window ? $0 : nil }
        let maxScalars = focusedLevel ? C12Ops.Limits.axWindowTextFocusedMaxScalars : C12Ops.Limits.axWindowTextMaxScalars
        let lines: [TreeLine], kept: [TreeNode], focused: Int?
        // A walk that kept the focus itself, for the selection.
        var walked = Control.Walked(tree: TreeWalk())
        if focusedLevel {
            guard let line = focusedLine(focus, in: window, frame: frame, reader: reader, maxScalars: maxScalars) else { throw AX.timeout(AX.text) }
            (lines, kept, focused) = (line.lines, line.nodes.map(\.node), line.lines.isEmpty ? nil : 0)
            // Any AX error may have hidden the focus or left it out.
            (walked.uncertain, walked.focusKept) = (reader.failures > 0, focused != nil)
        } else {
            walked = Control.walk(window, pid: pid, bounds: frame, focus: focus, pointer: nil, values: .whole, limit: AX.text,
                                  deadline: deadline, maxLines: C12Ops.Limits.axWindowTextMaxLines, maxScalars: maxScalars,
                                  text: lineText, cancelled: cancelled)
            if walked.skipped && walked.tree.lines.isEmpty { throw AX.timeout(AX.text) }
            (lines, kept, focused) = (walked.tree.lines, walked.tree.nodes.map(\.node), focus.flatMap { walked.tree.ids[$0] })
        }
        let after = AXReader(pid: pid, limit: AX.probe, deadline: Date().addingTimeInterval(Control.afterSeconds))
        let selection = focused == nil ? nil : focus.flatMap { focus in
            self.selection(readable: { walked.readsSelection(after.identity(focus).id) }, read: { after.string(focus, kAXSelectedTextAttribute) })
        }
        var result: [String: Any] = ["matched": true, "text": text(lines, selection: selection, maxScalars: maxScalars)]
        result["text_rects"] = textRects(lines, kept)?.map(rectJSON)
        return .success(result)
    }
}
