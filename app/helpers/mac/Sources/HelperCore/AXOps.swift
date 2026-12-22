import AppKit
import ApplicationServices

/// The AX probes, in CG global points. None reads a value but `ax.selected_text`, and none reads a
/// password node.
enum AXOps {
    private static let notificationCenter = "com.apple.notificationcenterui"
    private static let imeLock = NSLock()
    private static var inputMethod: [Int32: Bool] = [:]
    private static let focusAncestors = AncestorCache.ofElements()

    /// `ax.focused`: the focused element of `pid`, else of the app that has the system focus; without its selection and
    /// caret when it may be in a password control.
    static func focused(_ params: [String: Any]) -> Outcome {
        guard AX.trusted else { return AX.denied }
        let reader: AXReader
        let element: AXUIElement?
        // Nil when a pid was asked; else the app with the system focus, read with no focused element too.
        var appPid: Int32??
        if let asked = JSON.int(params["pid"]) {
            guard let pid = AX.livePid(asked) else { return .success(["focus": NSNull()]) }
            guard !AX.skipped(pid) else { return AX.timeout(AX.probe) }
            reader = AXReader(pid: pid, limit: AX.probe)
            element = reader.element(reader.app(), kAXFocusedUIElementAttribute)
        } else {
            // The system-wide element answers which app has the focus; its element then belongs to that app.
            let system = AXReader(pid: 0, limit: AX.probe)
            var app: pid_t = 0
            appPid = .some(system.element(AX.systemWide, kAXFocusedApplicationAttribute)
                .flatMap { AXUIElementGetPid($0, &app) == .success && app > 0 ? app : nil })
            let found = system.element(AX.systemWide, kAXFocusedUIElementAttribute)
            var owner: pid_t = 0
            guard let found, AXUIElementGetPid(found, &owner) == .success, owner > 0 else {
                return system.timedOut ? AX.timeout(AX.probe) : .success(focusedAnswer(NSNull(), appPid: appPid))
            }
            guard !AX.skipped(owner) else { return AX.timeout(AX.probe) }
            reader = AXReader(pid: owner, limit: AX.probe)
            element = found
        }
        guard let element else { return reader.timedOut ? AX.timeout(AX.probe) : .success(focusedAnswer(NSNull(), appPid: appPid)) }
        let failures = reader.failures
        let v = reader.attributes(element, [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                                            kAXPositionAttribute, kAXSizeAttribute])
        let role = v[0] as? String, subrole = v[1] as? String
        guard let frame = AXReader.rect(v[4], v[5]) else {
            return reader.timedOut ? AX.timeout(AX.probe) : .success(focusedAnswer(NSNull(), appPid: appPid))
        }
        let editable = AXRules.isEditable(role: role, subrole: subrole)
        let secure = AXOps.secure(v, reader: reader, since: failures)
        let check = flag(params, "check_selection")
        let range = (editable || check) && !secure && !secureOrUnder(element, reader: reader, known: focusAncestors)
            ? selectionRange(element, reader: reader) : nil
        let caret = editable ? range.flatMap { caretBounds(element, field: frame, selection: $0, reader: reader) } : nil
        if reader.timedOut { return AX.timeout(AX.probe) }
        var focus: [String: Any] = [
            "pid": Int(reader.pid), "role": JSON.optional(role), "native_role": JSON.optional(role), "subrole": JSON.optional(subrole),
            "frame": rectJSON(frame), "caret": caret.map(rectJSON) ?? NSNull(), "editable": editable,
            "element_key": String(CFHash(element)),
        ]
        if check, let range {
            focus["selection_empty"] = range.length == 0
            if range.length == 0 { focus["caret_offset"] = range.location }
        }
        return .success(focusedAnswer(focus, appPid: appPid))
    }

    /// `ax.focused`'s result: `app_pid` only when no pid was asked (`appPid` nil), null when no app has the focus.
    static func focusedAnswer(_ focus: Any, appPid: Int32??) -> [String: Any] {
        var answer: [String: Any] = ["focus": focus]
        if let appPid { answer["app_pid"] = appPid.map { Int($0) } ?? NSNull() }
        return answer
    }

    /// The title and AXDocument path of the app's focused window; nil when it has none or did not answer.
    static func focusedWindow(_ pid: Int32) -> (title: String?, doc: String?)? {
        guard !AX.skipped(pid) else { return nil }
        let reader = AXReader(pid: pid, limit: AX.text)
        guard let window = reader.element(reader.app(), kAXFocusedWindowAttribute) else { return nil }
        let v = reader.attributes(window, [kAXTitleAttribute, kAXDocumentAttribute])
        return reader.timedOut ? nil : (v[0] as? String, AXRules.doc(v[1] as? String))
    }

    /// Range metadata only. Never obtain the value or selected text to guard local dictation.
    private static func selectionRange(_ element: AXUIElement, reader: AXReader) -> CFRange? {
        var selection = CFRange()
        guard let value = reader.value(element, kAXSelectedTextRangeAttribute), CFGetTypeID(value) == AXValueGetTypeID(),
              AXValueGetValue(value as! AXValue, .cfRange, &selection),
              selection.location != NSNotFound, selection.location >= 0, selection.length >= 0 else { return nil }
        return selection
    }

    /// The caret at the selection start: a zero-length range first, then one character.
    private static func caretBounds(_ element: AXUIElement, field: CGRect, selection: CFRange, reader: AXReader) -> CGRect? {
        for length in [0, 1] {
            var range = CFRange(location: selection.location, length: length)
            guard let parameter = AXValueCreate(.cfRange, &range) else { continue }
            var rect = CGRect.zero
            if let bounds = reader.parameterized(element, kAXBoundsForRangeParameterizedAttribute, parameter),
               CFGetTypeID(bounds) == AXValueGetTypeID(), AXValueGetValue(bounds as! AXValue, .cgRect, &rect),
               let caret = AXRules.caret(bounds: rect, field: field) {
                return caret
            }
            if reader.timedOut { return nil }
        }
        return nil
    }

    /// `ax.dialog_buttons`: the default and cancel buttons of the focused window when it is a dialog or has a sheet.
    static func dialogButtons(_ params: [String: Any]) -> Outcome {
        guard AX.trusted else { return AX.denied }
        guard let pid = AX.livePid(params["pid"]) else { return AX.gone }
        guard !AX.skipped(pid) else { return AX.timeout(AX.probe) }
        let reader = AXReader(pid: pid, limit: AX.probe)
        guard let window = reader.element(reader.app(), kAXFocusedWindowAttribute) else {
            return reader.timedOut ? AX.timeout(AX.probe) : .success(["buttons": []])
        }
        let subrole = reader.describe(window).subrole
        let sheet = reader.elements(window, kAXChildrenAttribute).first { reader.describe($0).role == kAXSheetRole }
        let owner = sheet ?? window
        let buttons = [kAXDefaultButtonAttribute, kAXCancelButtonAttribute].compactMap { name in
            reader.element(owner, name).flatMap { reader.describe($0).frame }
        }
        if reader.timedOut { return AX.timeout(AX.probe) }
        guard sheet != nil || subrole == "AXDialog" || subrole == "AXSystemDialog" else { return .success(["buttons": []]) }
        return .success(["buttons": buttons.map(rectJSON)])
    }

    /// `ax.overlays`: Notification Center banners and input method windows.
    static func overlays(_ params: [String: Any]) -> Outcome {
        guard AX.trusted else { return AX.denied }
        let windows = Windows.onScreen()
        guard let banners = banners(windows) else { return AX.timeout(AX.probe) }
        let pids = inputMethodPids(windows)
        return .success(["banners": banners.map(rectJSON), "ime": AXRules.imeRects(windows, inputMethodPids: pids).map(rectJSON)])
    }

    static func inputMethodPids(_ windows: [Windows.Window]) -> Set<Int32> {
        var pids = Set<Int32>()
        // A pid that ended can come back as another app.
        imeLock.withLock { inputMethod = inputMethod.filter { Apps.alive($0.key) } }
        for w in windows {
            let known = imeLock.withLock { inputMethod[w.pid] }
            let isInputMethod = known ?? (NSRunningApplication(processIdentifier: w.pid)?.bundleURL?.path.contains("/Input Methods/") ?? false)
            if known == nil { imeLock.withLock { inputMethod[w.pid] = isInputMethod } }
            if isInputMethod { pids.insert(w.pid) }
        }
        return pids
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
            var frames: [CGRect] = []
            var level = reader.elements(window, kAXChildrenAttribute)
            for _ in 0..<4 where !level.isEmpty {
                frames += level.compactMap { reader.describe($0).frame }
                level = level.flatMap { reader.elements($0, kAXChildrenAttribute) }
            }
            rects += AXRules.banners(frames, screen: screen)
        }
        return reader.timedOut ? nil : rects
    }

    /// `ax.hit_chain`: the element under `point` and up to 3 ancestors, asked of the app whose window is under it.
    static func hitChain(_ params: [String: Any]) -> Outcome {
        guard AX.trusted else { return AX.denied }
        let point = params["point"] as! [String: Any]
        let p = CGPoint(x: JSON.number(point["x"])!, y: JSON.number(point["y"])!)
        let excluded = Set(((params["exclude_pids"] as? [Any]) ?? []).compactMap { JSON.int($0) })
        let windows = Windows.onScreen()
        var banners: [CGRect]??
        let owner = windows.first { w in
            guard !excluded.contains(Int(w.pid)), w.alpha > 0, w.bounds.contains(p) else { return false }
            // Notification Center's window covers the whole screen; only its banners are under the point.
            guard NSRunningApplication(processIdentifier: w.pid)?.bundleIdentifier == notificationCenter else { return true }
            if banners == nil { banners = .some(self.banners(windows)) }
            return banners??.contains { $0.contains(p) } ?? false
        }
        guard let pid = owner?.pid else { return .success(["pid": NSNull(), "chain": []]) }
        guard !AX.skipped(pid) else { return AX.timeout(AX.probe) }
        // Never the system-wide element: while she takes clicks it answers with her own window.
        let reader = AXReader(pid: pid, limit: AX.probe)
        let app = reader.app()
        AXUIElementSetMessagingTimeout(app, AX.probe)
        var hit: AXUIElement?
        guard reader.note(AXUIElementCopyElementAtPosition(app, Float(p.x), Float(p.y), &hit)), var element = hit else {
            return reader.timedOut ? AX.timeout(AX.probe) : .success(["pid": Int(pid), "chain": []])
        }
        var chain: [[String: Any]] = []
        for depth in 0..<4 {
            let d = reader.describe(element)
            chain.append(["role": JSON.optional(d.role), "native_role": JSON.optional(d.role), "subrole": JSON.optional(d.subrole),
                          "frame": d.frame.map(rectJSON) ?? NSNull()])
            guard depth < 3, let parent = reader.element(element, kAXParentAttribute) else { break }
            element = parent
        }
        if reader.timedOut { return AX.timeout(AX.probe) }
        return .success(["pid": Int(pid), "chain": chain])
    }

    /// `ax.selected_text`: the selection of the system-wide focused element when it belongs to `pid`, none when it may be
    /// in a password control.
    static func selectedText(_ params: [String: Any]) -> Outcome {
        selectedText(params, focus: { $0.element(AX.systemWide, kAXFocusedUIElementAttribute) })
    }

    /// `ax.selected_text` of the element `focus` reads with the op's reader.
    static func selectedText(_ params: [String: Any], focus: (AXReader) -> AXUIElement?) -> Outcome {
        guard AX.trusted else { return AX.denied }
        guard let pid = AX.livePid(params["pid"]) else { return .success(["text": NSNull()]) }
        guard !AX.skipped(pid) else { return AX.timeout(AX.text) }
        let reader = AXReader(pid: pid, limit: AX.text)
        var owner: pid_t = 0
        guard let element = focus(reader), AXUIElementGetPid(element, &owner) == .success, owner == pid else {
            return reader.timedOut ? AX.timeout(AX.text) : .success(["text": NSNull()])
        }
        let text = secureOrUnder(element, reader: reader) ? nil : reader.string(element, kAXSelectedTextAttribute)
        if reader.timedOut { return AX.timeout(AX.text) }
        return .success(["text": JSON.optional(text)])
    }

    /// The attributes `secure` judges an element by.
    static let judged = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute]

    /// How many elements, a focus and those above it, `secureOrUnder` reads before it takes the focus for one that may be
    /// in a password control.
    static let ancestorLimit = 64

    /// How long `secureOrUnder` goes on asking for elements above the focus. `ax.selected_text` has 1 s: its focus, the last
    /// message of the walk and its selection can each take a whole 250 ms message, and this leaves 100 ms to spare.
    static let ancestorSeconds: TimeInterval = 0.15

    /// How long an `AncestorCache` keeps what was found above an element: one walk for a burst of typing, and a password
    /// control that comes to be above the same element is found within this long.
    static let ancestorCacheSeconds: TimeInterval = 2

    /// Whether `element` or an element above it may be a password control, as `secure` judges each element's `judged`
    /// attributes (`values`) read by `reader`. The walk goes up `parent`, read by `reader` too, to the app or to an element
    /// with no parent; a parent that failed to read, `ancestorLimit` elements, as on a cyclic tree, or `ancestorSeconds` of
    /// `now` end it with a password control. `known` keeps what was found above `element`; `element` itself is read every time.
    static func secureOrUnder<Node>(_ element: Node, reader: AXReader, values: (Node) -> [CFTypeRef?], parent: (Node) -> Node?,
                                    known: AncestorCache<Node>? = nil,
                                    now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) -> Bool {
        let deadline = now() + ancestorSeconds
        let above = { (secure: Bool) -> Bool in
            known?.keep(element, secure)
            return secure
        }
        var node = element
        for depth in 0..<ancestorLimit {
            if depth > 0, now() >= deadline { return above(true) }
            let failures = reader.failures
            let v = values(node)
            if secure(v, reader: reader, since: failures) { return depth == 0 || above(true) }
            if v[0] as? String == kAXApplicationRole { return depth == 0 ? false : above(false) }
            if depth == 0, let kept = known?.verdict(element) { return kept }
            if now() >= deadline { return above(true) }
            let up = reader.failures
            guard let next = parent(node) else { return above(Control.failed(reader, since: up)) }
            node = next
        }
        return above(true)
    }

    /// `secureOrUnder` of an AX element, read by `reader`.
    static func secureOrUnder(_ element: AXUIElement, reader: AXReader, known: AncestorCache<AXUIElement>? = nil) -> Bool {
        secureOrUnder(element, reader: reader, values: { reader.attributes($0, judged) },
                      parent: { reader.element($0, kAXParentAttribute) }, known: known)
    }

    /// Whether the element whose role, subrole, title and description `v` begins with may be a password control: it is
    /// one, or an AX error or a timeout of `reader` after `failures` may have hidden that it is.
    static func secure(_ v: [CFTypeRef?], reader: AXReader, since failures: Int) -> Bool {
        let role = v[0] as? String, subrole = v[1] as? String, title = v[2] as? String, description = v[3] as? String
        return AXRules.isSecure(role: role, subrole: subrole, title: title, description: description)
            || !Control.vouched(role: role, subrole: subrole, title: title, description: description,
                                failed: reader.failures > failures || reader.timedOut)
    }

    /// `ax.video_rect`: the first AXVideo of the focused window, breadth first, at most 12 levels below it and 400 nodes.
    static func videoRect(_ params: [String: Any], cancelled: @escaping () -> Bool) -> Outcome {
        guard AX.trusted else { return AX.denied }
        guard let pid = AX.livePid(params["pid"]) else { return AX.gone }
        guard !AX.skipped(pid) else { return AX.timeout(AX.probe) }
        let deadline = Date().addingTimeInterval(videoSeconds)
        let reader = AXReader(pid: pid, limit: AX.probe)
        guard let window = reader.element(reader.app(), kAXFocusedWindowAttribute) else {
            return reader.timedOut ? AX.timeout(AX.probe) : .success(["rect": NSNull()])
        }
        let found = firstVideo(below: window, read: { element in
            let v = reader.attributes(element, [kAXSubroleAttribute, kAXChildrenAttribute])
            return reader.timedOut ? nil : (v[0] as? String, v[1] as? [AXUIElement] ?? [])
        }, cancelled: cancelled, deadline: deadline)
        switch found {
        case .timedOut: return AX.timeout(AX.probe)
        case .none: return .success(["rect": NSNull()])
        case let .found(element):
            let frame = reader.frame(element)
            return reader.timedOut ? AX.timeout(AX.probe) : .success(["rect": frame.map(rectJSON) ?? NSNull()])
        }
    }

    /// `ax.video_rect`'s walk, which leaves the rest of its 1 s for the frame and the answer.
    static let videoSeconds: TimeInterval = 0.75

    enum Walk<Node> {
        case found(Node), none, timedOut
    }

    /// The first node below `window` whose subrole is AXVideo, breadth first, at most 12 levels and 400 nodes. `read` is
    /// a node's subrole and children, nil when the app timed out; a cancelled walk finds none, one past `deadline` times out.
    static func firstVideo<Node>(below window: Node, read: (Node) -> (subrole: String?, children: [Node])?,
                                 cancelled: () -> Bool, deadline: Date, now: () -> Date = Date.init) -> Walk<Node> {
        var level = [window], visited = 0
        for _ in 0...12 where !level.isEmpty {
            var next: [Node] = []
            for node in level {
                guard visited < 400, !cancelled() else { return .none }
                guard now() < deadline else { return .timedOut }
                visited += 1
                guard let v = read(node) else { return .timedOut }
                if v.subrole == "AXVideo" { return .found(node) }
                next += v.children
            }
            level = next
        }
        return .none
    }
}

/// What `AXOps.secureOrUnder` last found above one element (`same` tells elements apart), for `AXOps.ancestorCacheSeconds`
/// of `now`.
final class AncestorCache<Node> {
    private let lock = NSLock()
    private let same: (Node, Node) -> Bool
    private let now: () -> TimeInterval
    private var kept: (node: Node, secure: Bool, at: TimeInterval)?

    init(same: @escaping (Node, Node) -> Bool, now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.same = same
        self.now = now
    }

    /// Whether an element above `node` may be a password control, when `node` is the element kept and is still young.
    func verdict(_ node: Node) -> Bool? {
        lock.withLock {
            guard let kept, same(kept.node, node), now() - kept.at < AXOps.ancestorCacheSeconds else { return nil }
            return kept.secure
        }
    }

    func keep(_ node: Node, _ secure: Bool) { lock.withLock { kept = (node, secure, now()) } }

    func clear() { lock.withLock { kept = nil } }
}

extension AncestorCache where Node == AXUIElement {
    /// The cache the watches and ops keep for accessibility elements: two references to one element are the same node.
    static func ofElements() -> AncestorCache { AncestorCache(same: { CFEqual($0, $1) }) }
}
