import AppKit
import ApplicationServices

/// The AX probes, in CG global points. None reads a value but `ax.selected_text`, and none reads a
/// password node.
enum AXOps {
    private static let notificationCenter = "com.apple.notificationcenterui"
    private static let imeLock = NSLock()
    private static var inputMethod: [Int32: Bool] = [:]
    private static let focusAncestors = AncestorCache<AXUIElement>()

    /// `ax.focused`: the focused element of `pid`, else of the app that has the system focus; without its selection and
    /// caret when it may be in a password control.
    static func focused(_ params: [String: Any]) throws(Outcome) -> Outcome {
        guard AX.trusted else { throw AX.denied }
        let reader: AXReader
        var element: AXUIElement?
        var answer: [String: Any] = ["focus": NSNull()]
        if let asked = JSON.int(params["pid"]) {
            guard let pid = AX.livePid(asked) else { return .success(answer) }
            reader = try AXReader(asking: pid, limit: AX.probe)
            element = reader.focus()
        } else {
            // The system-wide element answers which app has the focus; its element then belongs to that app.
            let system = AXReader(pid: 0, limit: AX.probe)
            answer["app_pid"] = JSON.optional(system.element(AX.systemWide, kAXFocusedApplicationAttribute).flatMap(AX.pid).map { Int($0) })
            element = system.element(AX.systemWide, kAXFocusedUIElementAttribute)
            guard let owner = element.flatMap(AX.pid) else { return system.answer(answer) }
            reader = try AXReader(asking: owner, limit: AX.probe)
        }
        guard let element else { return reader.answer(answer) }
        let (id, more) = reader.identity(element, [kAXPositionAttribute, kAXSizeAttribute])
        guard let frame = AXReader.rect(more[0], more[1]) else { return reader.answer(answer) }
        let editable = AXRules.isEditable(role: id.role, subrole: id.subrole), check = flag(params, "check_selection")
        // Range metadata only, never the selected text.
        let range = (editable || check) && !secureOrUnder(element, id, reader, known: focusAncestors)
            ? reader.range(element, kAXSelectedTextRangeAttribute).flatMap { $0.location >= 0 && $0.location != NSNotFound && $0.length >= 0 ? $0 : nil } : nil
        let caret = editable ? range.flatMap { caretBounds(element, field: frame, at: $0.location, reader: reader) } : nil
        var focus: [String: Any] = [
            "pid": Int(reader.pid), "role": JSON.optional(id.role), "subrole": JSON.optional(id.subrole),
            "frame": rectJSON(frame), "caret": caret.map(rectJSON) ?? NSNull(), "editable": editable,
            "element_key": String(CFHash(element)),
        ]
        if check, let range {
            focus["selection_empty"] = range.length == 0
            if range.length == 0 { focus["caret_offset"] = range.location }
        }
        answer["focus"] = focus
        return reader.answer(answer)
    }

    /// The title and AXDocument path of the app's focused window; nil when it has none or did not answer.
    static func focusedWindow(_ pid: Int32) -> (title: String?, doc: String?)? {
        guard !AX.skipped(pid) else { return nil }
        let reader = AXReader(pid: pid, limit: AX.text)
        guard let window = reader.element(reader.app(), kAXFocusedWindowAttribute) else { return nil }
        let v = reader.attributes(window, [kAXTitleAttribute, kAXDocumentAttribute])
        return reader.timedOut ? nil : (v[0] as? String, AXRules.doc(v[1] as? String))
    }

    /// The caret at `location`: a zero-length range first, then one character.
    private static func caretBounds(_ element: AXUIElement, field: CGRect, at location: Int, reader: AXReader) -> CGRect? {
        for length in [0, 1] {
            var range = CFRange(location: location, length: length), rect = CGRect.zero
            if let bounds = reader.parameterized(element, kAXBoundsForRangeParameterizedAttribute, AXValueCreate(.cfRange, &range)!),
               CFGetTypeID(bounds) == AXValueGetTypeID(), AXValueGetValue(bounds as! AXValue, .cgRect, &rect),
               let caret = AXRules.caret(bounds: rect, field: field) {
                return caret
            }
        }
        return nil
    }

    /// `ax.dialog_buttons`: the default and cancel buttons of the focused window when it is a dialog or has a sheet.
    static func dialogButtons(_ params: [String: Any]) throws(Outcome) -> Outcome {
        let reader = try AXReader(params, limit: AX.probe)
        guard let window = reader.element(reader.app(), kAXFocusedWindowAttribute) else { return reader.answer(["buttons": []]) }
        let subrole = reader.describe(window).subrole
        let sheet = reader.elements(window, kAXChildrenAttribute).first { reader.describe($0).role == kAXSheetRole }
        guard sheet != nil || subrole == "AXDialog" || subrole == "AXSystemDialog" else { return reader.answer(["buttons": []]) }
        let buttons = [kAXDefaultButtonAttribute, kAXCancelButtonAttribute].compactMap { name in
            reader.element(sheet ?? window, name).flatMap { reader.describe($0).frame }
        }
        return reader.answer(["buttons": buttons.map(rectJSON)])
    }

    /// `ax.overlays`: Notification Center banners and input method windows.
    static func overlays(_ params: [String: Any]) throws(Outcome) -> Outcome {
        guard AX.trusted else { throw AX.denied }
        let windows = Windows.onScreen()
        guard let banners = banners(windows) else { throw AX.timeout(AX.probe) }
        let pids = inputMethodPids(windows)
        // Input method windows at her level (25) or above it are above her already.
        let ime = windows.filter { pids.contains($0.pid) && $0.layer < 25 && $0.alpha > 0 }
        return .success(["banners": banners.map(rectJSON), "ime": ime.map { rectJSON($0.bounds) }])
    }

    static func inputMethodPids(_ windows: [Windows.Window]) -> Set<Int32> {
        imeLock.withLock {
            // A pid that ended can come back as another app.
            inputMethod = inputMethod.filter { Apps.alive($0.key) }
            for w in windows where inputMethod[w.pid] == nil {
                inputMethod[w.pid] = NSRunningApplication(processIdentifier: w.pid)?.bundleURL?.path.contains("/Input Methods/") ?? false
            }
            return Set(windows.map(\.pid)).filter { inputMethod[$0] == true }
        }
    }

    /// Banner frames, read only while a Notification Center window is on screen; nil when Notification Center timed out.
    private static func banners(_ windows: [Windows.Window]) -> [CGRect]? {
        guard let pid = NSRunningApplication.runningApplications(withBundleIdentifier: notificationCenter).first?.processIdentifier,
              windows.contains(where: { $0.pid == pid }) else { return [] }
        guard !AX.skipped(pid) else { return nil }
        let reader = AXReader(pid: pid, limit: AX.probe)
        var rects: [CGRect] = []
        for window in reader.elements(reader.app(), kAXWindowsAttribute) {
            guard let screen = reader.frame(window) else { continue }
            var level = reader.elements(window, kAXChildrenAttribute)
            for _ in 0..<4 where !level.isEmpty {
                // The full-screen container is not a banner.
                rects += level.compactMap { reader.describe($0).frame }.filter {
                    (200...600).contains($0.width) && (40...400).contains($0.height) && screen.contains($0)
                }
                level = level.flatMap { reader.elements($0, kAXChildrenAttribute) }
            }
        }
        return reader.timedOut ? nil : rects
    }

    /// `ax.hit_chain`: the element under `point` and up to 3 ancestors, asked of the app whose window is under it.
    static func hitChain(_ params: [String: Any]) throws(Outcome) -> Outcome {
        guard AX.trusted else { throw AX.denied }
        let p = pointParam(params["point"]), excluded = pidsParam(params["exclude_pids"])
        let windows = Windows.onScreen()
        lazy var banners = self.banners(windows)
        let owner = windows.first { w in
            guard !excluded.contains(w.pid), w.alpha > 0, w.bounds.contains(p) else { return false }
            // Notification Center's window covers the whole screen; only its banners are under the point.
            guard NSRunningApplication(processIdentifier: w.pid)?.bundleIdentifier == notificationCenter else { return true }
            return banners?.contains { $0.contains(p) } ?? false
        }
        guard let pid = owner?.pid else { return .success(["pid": NSNull(), "chain": []]) }
        // Never the system-wide element: while she takes clicks it answers with her own window.
        let reader = try AXReader(asking: pid, limit: AX.probe)
        var chain: [[String: Any]] = [], next = reader.hit(p)
        while let element = next {
            let d = reader.describe(element)
            chain.append(["role": JSON.optional(d.role), "subrole": JSON.optional(d.subrole),
                          "frame": d.frame.map(rectJSON) ?? NSNull()])
            next = chain.count < 4 ? reader.parent(element) : nil
        }
        return reader.answer(["pid": Int(pid), "chain": chain])
    }

    /// `ax.selected_text`: the selection of the system-wide focused element when it belongs to `pid`, refused when it may be
    /// in a password control.
    static func selectedText(_ params: [String: Any]) throws(Outcome) -> Outcome {
        try selectedText(params, focus: { $0.element(AX.systemWide, kAXFocusedUIElementAttribute) })
    }

    static func selectedText(_ params: [String: Any], focus: (AXReader) -> AXUIElement?) throws(Outcome) -> Outcome {
        guard AX.trusted else { throw AX.denied }
        guard let pid = AX.livePid(params["pid"]) else { return .success(["text": NSNull()]) }
        let reader = try AXReader(asking: pid, limit: AX.text)
        guard let element = focus(reader), AX.pid(element) == pid else { return reader.answer(["text": NSNull()]) }
        let begin = Date()
        if secureOrUnder(element, reader.identity(element).id, reader, since: begin) {
            return .success(["text": NSNull(), "refused": true])
        }
        return reader.answer(["text": JSON.optional(reader.string(element, kAXSelectedTextAttribute))])
    }

    /// How many elements, a focus and those above it, `secureOrUnder` reads before it takes the focus for one that may be
    /// in a password control.
    static let ancestorLimit = 64

    /// How long `secureOrUnder` goes on asking for elements above the focus. `ax.selected_text` has 1 s: its focus, the last
    /// message of the walk and its selection can each take a whole 250 ms message.
    static let ancestorSeconds: TimeInterval = 0.15

    /// Whether `element`, just read as `id`, or an element above it may be a password control. The walk goes up `parent` to
    /// the app or to an element with no parent; a parent that failed to read, `ancestorLimit` elements, as on a cyclic tree,
    /// or `ancestorSeconds` end it with `unread`, as an element that failed to read. `known` keeps what was found above `element`.
    static func secureOrUnder<Node: Equatable>(_ element: Node, _ id: Identity, since: Date = Date(), known: AncestorCache<Node>?, unread: Bool = true,
                                               identity: (Node) -> Identity,
                                               parent: (Node) -> (node: Node?, failed: Bool)) -> Bool {
        func secret(_ id: Identity) -> Bool { unread ? id.maybeSecure : id.secure }
        if secret(id) { return true }
        if id.role == kAXApplicationRole { return false }
        if let kept = known?.verdict(element) { return kept }
        let deadline = since.addingTimeInterval(ancestorSeconds)
        func under() -> Bool {
            var node = element
            for _ in 1..<ancestorLimit {
                guard Date() < deadline else { return unread }
                let up = parent(node)
                guard let next = up.node else { return up.failed && unread }
                guard Date() < deadline else { return unread }
                let above = identity(next)
                if secret(above) { return true }
                if above.role == kAXApplicationRole { return false }
                node = next
            }
            return unread
        }
        let secure = under()
        known?.keep(element, secure)
        return secure
    }

    static func secureOrUnder(_ element: AXUIElement, _ id: Identity, _ reader: AXReader, since: Date = Date(),
                              known: AncestorCache<AXUIElement>? = nil, unread: Bool = true) -> Bool {
        secureOrUnder(element, id, since: since, known: known, unread: unread, identity: { reader.identity($0).id }, parent: { node in
            let before = reader.failures
            let up = reader.parent(node)
            return (up, reader.failures > before || reader.timedOut)
        })
    }

    /// `ax.video_rect`: the first AXVideo of the focused window, breadth first, at most 12 levels below it and 400 nodes.
    static func videoRect(_ params: [String: Any], cancelled: @escaping () -> Bool) throws(Outcome) -> Outcome {
        // Leaves the rest of the op's 1 s for the frame and the answer.
        let deadline = Date().addingTimeInterval(0.75)
        let reader = try AXReader(params, limit: AX.probe)
        var level = [reader.element(reader.app(), kAXFocusedWindowAttribute)].compactMap { $0 }, visited = 0
        for _ in 0...12 {
            var next: [AXUIElement] = []
            for element in level where visited < 400 && !cancelled() {
                guard Date() < deadline else { throw AX.timeout(AX.probe) }
                visited += 1
                let v = reader.attributes(element, [kAXSubroleAttribute, kAXChildrenAttribute])
                if v[0] as? String == "AXVideo" { return reader.answer(["rect": reader.frame(element).map(rectJSON) ?? NSNull()]) }
                next += v[1] as? [AXUIElement] ?? []
            }
            level = next
        }
        return reader.answer(["rect": NSNull()])
    }
}

/// What `AXOps.secureOrUnder` last found above one element: one walk for a burst of typing, and a password control that
/// comes to be above the same element is found within `seconds`.
final class AncestorCache<Node: Equatable> {
    private let lock = NSLock()
    private let seconds: TimeInterval
    private var kept: (node: Node, secure: Bool, at: Date)?

    init(seconds: TimeInterval = 2) { self.seconds = seconds }

    /// Whether an element above `node` may be a password control, when `node` is the element kept and is still young.
    func verdict(_ node: Node) -> Bool? {
        lock.withLock {
            guard let kept, kept.node == node, abs(kept.at.timeIntervalSinceNow) < seconds else { return nil }
            return kept.secure
        }
    }

    func keep(_ node: Node, _ secure: Bool) { lock.withLock { kept = (node, secure, Date()) } }

    func clear() { lock.withLock { kept = nil } }
}
