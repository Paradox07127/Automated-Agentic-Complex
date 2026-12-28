import AppKit
import ApplicationServices
import Carbon

/// The window an observation was made of; compared again before every act and read.
struct ControlTarget: Equatable {
    let pid: Int32
    let appId: String
    let windowId: Int
    let bounds: CGRect
    let launchedAt: Double

    var json: [String: Any] {
        ["pid": Int(pid), "app_id": appId, "window_id": windowId, "bounds": rectJSON(bounds), "launched_at": launchedAt]
    }
}

/// The observations `control.act` names: each lives the lifetime it was taken with, and any action ends
/// all of them. Ids carry a prefix drawn per process, so an id from an earlier helper is stale here.
final class ControlSnapshots: @unchecked Sendable {
    struct Snapshot {
        let target: ControlTarget
        var elements: [String: AXUIElement]
        let lines: [TreeLine]
        /// Its lines carry names and values (include_text).
        let text: Bool
        let at: TimeInterval
        let lifetime: TimeInterval
        /// An action ended it: its elements are gone, its lines stay for a diff.
        var ended = false

        func alive(_ now: TimeInterval) -> Bool { now >= at && now - at < lifetime }
    }

    private let lock = NSLock()
    private let prefix = String(UInt32.random(in: 1...UInt32.max), radix: 36)
    private var counter = 0
    private var kept: [String: Snapshot] = [:]

    func add(_ target: ControlTarget, _ elements: [String: AXUIElement], lines: [TreeLine], text: Bool, now: TimeInterval,
             lifetime: TimeInterval) -> String {
        lock.withLock {
            kept = kept.filter { $0.value.alive(now) }
            if kept.count >= C12Ops.Limits.controlObserveSnapshotsKept, let oldest = kept.min(by: { $0.value.at < $1.value.at })?.key { kept[oldest] = nil }
            counter += 1
            let id = "o-\(prefix)-\(counter)"
            kept[id] = Snapshot(target: target, elements: elements, lines: lines, text: text, at: now, lifetime: lifetime)
            return id
        }
    }

    func find(_ id: String, now: TimeInterval) -> Snapshot? {
        lock.withLock {
            kept[id].flatMap { !$0.ended && $0.alive(now) ? $0 : nil }
        }
    }

    /// The lines of snapshot `id` when it is of the same window as `target` and was read with the same `text`, ended or
    /// not: a diff gives removed lines as they were read.
    func lines(_ id: String, of target: ControlTarget, text: Bool, now: TimeInterval) -> [TreeLine]? {
        lock.withLock {
            guard let found = kept[id], found.target.pid == target.pid, found.target.windowId == target.windowId, found.text == text,
                  found.alive(now) else { return nil }
            return found.lines
        }
    }

    func invalidate() {
        lock.withLock {
            for id in kept.keys {
                kept[id]?.elements = [:]
                kept[id]?.ended = true
            }
        }
    }
}

/// Electron apps and Chromium browsers build their full AX tree only once told that an assistive app reads them: Electron
/// through `AXManualAccessibility`, the browsers through `AXEnhancedUserInterface`. Each process is told until it takes it,
/// and never told back.
enum AccessibilitySwitch {
    enum Kind { case electron, browser, other }

    /// Upper bound for the first accessibility tree to become usable.
    static let settleSeconds: TimeInterval = 2.2
    private static let browserIds: Set<String> = ["com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.canary",
                                                  "com.microsoft.edgemac", "com.brave.Browser", "company.thebrowser.Browser",
                                                  "com.vivaldi.Vivaldi", "com.operasoftware.Opera", "org.chromium.Chromium"]
    private static let lock = NSLock()
    /// The launch time of each process that took the switch or that a call is telling.
    private static var told: [Int32: Double] = [:]
    /// Until when the first tree of each process just told may still be building.
    private static var building: [Int32: Date] = [:]

    /// The end of the wait for the first tree of `pid`; nil when there is none or `settled` said that it is there.
    static func settling(_ pid: Int32) -> Date? { lock.withLock { building[pid].flatMap { $0 > Date() ? $0 : nil } } }

    static func settled(_ pid: Int32) { lock.withLock { building[pid] = nil } }

    static func kind(_ app: NSRunningApplication?) -> Kind {
        if let id = app?.bundleIdentifier, browserIds.contains(id) { return .browser }
        guard let url = app?.bundleURL else { return .other }
        let framework = url.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path
        return FileManager.default.fileExists(atPath: framework) ? .electron : .other
    }

    /// Tells `pid` when it is an Electron app, or a browser and `browsers` is set, and it has not taken it yet; true when
    /// this call told it and the process took it.
    static func turnOn(_ pid: Int32, browsers: Bool) -> Bool {
        let app = NSRunningApplication(processIdentifier: pid), launched = app?.launchDate?.timeIntervalSince1970 ?? 0
        guard lock.withLock({ told[pid] != launched }) else { return false }
        let kind = kind(app)
        guard kind == .electron || kind == .browser && browsers, lock.withLock({ told.updateValue(launched, forKey: pid) != launched }) else { return false }
        let took = write(pid, kind)
        lock.withLock { if took { building[pid] = Date().addingTimeInterval(settleSeconds) } else { told[pid] = nil } }
        return took
    }

    private static func write(_ pid: Int32, _ kind: Kind) -> Bool {
        let element = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(element, AX.text)
        let attribute = (kind == .electron ? "AXManualAccessibility" : "AXEnhancedUserInterface") as CFString
        guard AXUIElementSetAttributeValue(element, attribute, kCFBooleanTrue) == .success else { return false }
        guard kind == .browser else { return true }
        // A browser may answer success and leave the switch off.
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, attribute, &value) == .success && (value as? Bool) == true
    }
}

/// The events `control.act` posts for its mouse actions, `key` and typed text, each marked so that `input.watch` skips it.
/// Posted to the target's process, they leave the pointer where the user has it. Under AC_HELPER_INPUT_RECORD they are
/// written to stderr instead of posted: the tests' switch, so that no test sends input into the user's session.
enum ControlInput {
    /// UTF-16 units one typed event carries, CGEventKeyboardSetUnicodeString's most.
    static let typedUnits = 20
    static var record = ProcessInfo.processInfo.environment["AC_HELPER_INPUT_RECORD"] != nil

    /// A left click, a right click, a double click (the second with click state 2) or one pixel-unit scroll of `deltaY`,
    /// at `point` in CG global points, for the window `window` whose top left is at `origin`.
    static func events(_ action: String, at point: CGPoint, deltaY: Int = 0, window: Int, origin: CGPoint) -> [CGEvent]? {
        let source = CGEventSource(stateID: .privateState)
        func press(_ down: CGEventType, _ up: CGEventType, _ button: CGMouseButton, _ clicks: Int = 1) -> [CGEvent?] {
            (1...clicks).flatMap { count in
                [down, up].map { type in
                    let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button)
                    event?.setIntegerValueField(.mouseEventClickState, value: Int64(count))
                    return event
                }
            }
        }
        let events: [CGEvent?]
        switch action {
        case "click": events = press(.leftMouseDown, .leftMouseUp, .left)
        case "right_click": events = press(.rightMouseDown, .rightMouseUp, .right)
        case "double_click": events = press(.leftMouseDown, .leftMouseUp, .left, 2)
        default:
            let scroll = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 1, wheel1: Int32(deltaY),
                                 wheel2: 0, wheel3: 0)
            scroll?.location = point
            events = [scroll]
        }
        return aimed(events, at: window, origin: origin)
    }

    /// The left button down at `from`, `controlActDragSteps` drags along the line to `to` and up there, for the window
    /// `window` whose top left is at `origin`.
    static func drag(from: CGPoint, to: CGPoint, window: Int, origin: CGPoint) -> [CGEvent]? {
        let source = CGEventSource(stateID: .privateState)
        let steps = C12Ops.Limits.controlActDragSteps
        let points = [from] + (1...steps).map { k in
            CGPoint(x: from.x + (to.x - from.x) * CGFloat(k) / CGFloat(steps), y: from.y + (to.y - from.y) * CGFloat(k) / CGFloat(steps))
        } + [to]
        let types = [CGEventType.leftMouseDown] + Array(repeating: .leftMouseDragged, count: steps) + [.leftMouseUp]
        return aimed(zip(types, points).map { type, point in
            CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
        }, at: window, origin: origin)
    }

    /// The event field AppKit reads an event's window number from; the window server sets it on the events it routes.
    private static let windowNumberField = CGEventField(rawValue: 51)!
    private typealias WindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
    /// CoreGraphics' setter of an event's point in its window, which AppKit reads as the location in the window.
    private static let setWindowLocation = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation")
        .map { unsafeBitCast($0, to: WindowLocation.self) }

    /// A mouse event posted to a process reaches AppKit with no window, and AppKit drops it, unless it carries the window's
    /// number and its point in the window; nil when this system lacks the setter.
    static func aimed(_ events: [CGEvent?], at window: Int, origin: CGPoint) -> [CGEvent]? {
        guard let setWindowLocation else { return nil }
        for case let event? in events {
            event.setIntegerValueField(windowNumberField, value: Int64(window))
            setWindowLocation(event, CGPoint(x: event.location.x - origin.x, y: event.location.y - origin.y))
        }
        return marked(events)
    }

    static func key(_ key: String, modifiers: [String]) -> [CGEvent]? {
        let source = CGEventSource(stateID: .privateState)
        return marked([true, false].map { down in
            let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(ControlKeys.codes[key]!), keyDown: down)
            event?.flags = CGEventFlags(modifiers.compactMap { ControlKeys.flags[$0] })
            return event
        })
    }

    /// `text` as key downs and ups that carry it `typedUnits` UTF-16 units at a time, never split inside a character. A line
    /// break is Shift-Return, which breaks the line in a page's text where Return alone may send it.
    /// Outside a text field an app such as Calculator takes one character of a key, so each character is a key there.
    static func typing(_ text: String, into focus: Identity? = nil) -> [CGEvent]? {
        let units = focus.map { AXRules.isEditable(role: $0.role, subrole: $0.subrole) } == false ? 1 : typedUnits
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map { typed($0, units) }
        guard lines.allSatisfy({ $0 != nil }), let first = lines.first else { return nil }
        return lines.dropFirst().reduce(first) { all, line in
            guard let all, let line, let split = key("return", modifiers: ["shift"]) else { return nil }
            return all + split + line
        }
    }

    static func typed(_ text: Substring, _ units: Int) -> [CGEvent]? {
        let source = CGEventSource(stateID: .privateState)
        var chunks: [[UniChar]] = [[]]
        for character in text {
            let encoded = Array(String(character).utf16)
            if chunks[chunks.count - 1].count + encoded.count > units { chunks.append([]) }
            chunks[chunks.count - 1] += encoded
        }
        return marked(chunks.filter { !$0.isEmpty }.flatMap { chunk in
            [true, false].map { down in
                let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
                event?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
                return event
            }
        })
    }

    static func marked(_ events: [CGEvent?]) -> [CGEvent]? {
        let made = events.compactMap { $0 }
        for event in made { event.setIntegerValueField(.eventSourceUserData, value: InputWatch.marker) }
        return made.count == events.count ? made : nil
    }

    /// `gap` seconds apart. Once `stop` holds before an event, it and the rest are left, and a left button the posted
    /// ones hold down is let go where it is; false then.
    @discardableResult
    static func post(_ events: [CGEvent], to pid: pid_t, gap: TimeInterval = 0, stop: () -> Bool = { false }) -> Bool {
        for (k, event) in events.enumerated() {
            if k > 0 && gap > 0 { Thread.sleep(forTimeInterval: gap) }
            if k > 0 && stop() {
                let last = events[k - 1]
                if last.type == .leftMouseDown || last.type == .leftMouseDragged, let up = last.copy() {
                    up.type = .leftMouseUp
                    send(up, to: pid)
                }
                return false
            }
            send(event, to: pid)
        }
        return true
    }

    /// To the process `pid`, or without one to the whole session, as a person's.
    static func send(_ event: CGEvent, to pid: pid_t?) {
        guard record else {
            if let pid { event.postToPid(pid) } else { event.post(tap: .cghidEventTap) }
            return
        }
        logError("recorded input type=\(event.type.rawValue) x=\(event.location.x) y=\(event.location.y) "
            + "delta_y=\(event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1)) "
            + "keycode=\(event.getIntegerValueField(.keyboardEventKeycode)) flags=\(event.flags.rawValue) "
            + "marker=\(event.getIntegerValueField(.eventSourceUserData)) pid=\(pid ?? 0)")
    }
}

/// The target's window brought in front of the user before an action that needs it: its app activated and that window
/// raised, no other window of it. Under AC_HELPER_INPUT_RECORD the raise is written to stderr instead of made. The system
/// calls are the tests' switches.
enum Foreground {
    static var wait: TimeInterval = 1
    static var inFront: (ControlTarget, AXUIElement) -> Bool = { target, window in
        // An app may tell AX it is frontmost when it is not; the workspace's front app is the system's own word.
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid else { return false }
        // No AXReader: an app that is slow to come up must not go on the skip list.
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, AX.probe)
        var front: CFTypeRef?, focused: CFTypeRef?
        return AXUIElementCopyAttributeValue(app, kAXFrontmostAttribute as CFString, &front) == .success && front as? Bool == true
            && AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focused) == .success
            && focused.map { CFEqual($0, window) } == true
    }
    static var raise: (ControlTarget, AXUIElement) -> Void = { target, window in
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, AX.probe)
        AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    }

    /// True once `window` is in front and `clear` holds: at once when both do, else after one raise and within `wait`. AX
    /// calls a raised window focused a moment before the window server puts it over the window that covered it. The raise
    /// is `request`'s side effect: it commits first, and a cancel ends the wait.
    static func bring(_ target: ControlTarget, _ window: AXUIElement, _ request: Request, clear: () -> Bool = { true }) -> Bool {
        if inFront(target, window) && clear() { return true }
        if ControlInput.record {
            logError("recorded raise pid=\(target.pid) window=\(target.windowId)")
            return false
        }
        guard request.commit(), !request.cancelled() else { return false }
        raise(target, window)
        let until = Date().addingTimeInterval(wait)
        while Date() < until {
            if request.cancelled() { return false }
            if inFront(target, window) && clear() { return true }
            Thread.sleep(forTimeInterval: 0.05)
        }
        return !request.cancelled() && inFront(target, window) && clear()
    }
}

/// `control.observe` and `control.act`, without the grants and the blacklist, which the main process judges by,
/// and the redaction, which agentd does.
enum Control {
    static let snapshots = ControlSnapshots()
    /// The walk's own limit, under the op's 5 s with a capture after it.
    private static let walkSeconds = TimeInterval(C12Ops.Limits.controlObserveWalkMs) / 1000
    /// A process younger than `youngSeconds` may take `youngWait` to answer its first AX message.
    private static let youngSeconds: TimeInterval = 10
    private static let youngWait: Float = 0.75
    /// The reads of the focus and the element under the pointer before the walk, and of their parents and the selection after it.
    static let afterSeconds: TimeInterval = 0.25
    static let lineText = TreeText(names: true, titleScalars: C12Ops.Limits.controlObserveTitleScalars,
                                   valueScalars: C12Ops.Limits.controlObserveValueScalars)
    private static let pressActions: Set<String> = [kAXPressAction, kAXConfirmAction, kAXPickAction]
    /// One action at a time, `control.input`'s steps too.
    static let acting = NSLock()

    private static var now: TimeInterval { Date().timeIntervalSince1970 }

    /// A process launched less than `youngSeconds` ago; `launchedAt` 0 is unknown, not young.
    static func young(_ launchedAt: TimeInterval) -> Bool { launchedAt > 0 && now - launchedAt < youngSeconds }

    /// The end of a walk of a window that starts now, the window lookup included.
    static func walkDeadline(young: Bool) -> Date { Date().addingTimeInterval(walkSeconds + (young ? TimeInterval(youngWait) : 0)) }
    /// The tests' switch: secure event input is a session-wide state they do not turn on.
    static var secureInputOn: () -> Bool = { IsSecureEventInputEnabled() }

    static func checkSecureInput() throws(Outcome) {
        if secureInputOn() { throw .failure(code: "secure_input", message: "secure event input is on") }
    }

    private static let stale = Outcome.failure(code: "stale_snapshot", message: "no live snapshot has that id; observe again")
    private static let timedOut = Outcome.failure(code: "timeout", message: "the app did not answer within its AX limit", retryable: true)

    /// The window as it is on screen now; nil when it is gone, belongs to another process or is not a normal window.
    private static func target(pid: Int32, windowId: Int) -> ControlTarget? {
        guard let window = Windows.onScreen().first(where: { $0.id == windowId }), window.pid == pid, window.layer == 0 else { return nil }
        let app = NSRunningApplication(processIdentifier: pid)
        return ControlTarget(pid: pid, appId: app?.bundleIdentifier ?? "", windowId: windowId, bounds: window.bounds,
                             launchedAt: app?.launchDate?.timeIntervalSince1970 ?? 0)
    }

    /// The structure of the requested window while its app builds its first tree, without field values or selection. It can
    /// only end a wait: it never becomes a snapshot or grants an input.
    private struct Page: Equatable {
        let window: AXUIElement
        let focus: AXUIElement?
        let frontmost: Bool
        let document: AXUIElement
        let content: [String]
    }

    private static func page(_ target: ControlTarget, until deadline: Date, cancelled: () -> Bool) -> Page? {
        let reader = AXReader(pid: target.pid, limit: AX.probe, deadline: deadline)
        guard let window = reader.window(matching: target.bounds),
              let active = reader.value(reader.app(), kAXFrontmostAttribute) as? Bool else { return nil }
        let focus = reader.focus()
        guard !active || focus != nil else { return nil }
        var pending = [window], seen: Set<AXUIElement> = []
        var document: AXUIElement?
        var content: [String] = [], readable = false
        // Bound the probe even on a giant or cyclic tree. The final read has its own normal budget.
        while let item = pending.popLast(), seen.count < 64, content.count < 16, !reader.expired, !cancelled() {
            guard seen.insert(item).inserted else { continue }
            let values = reader.attributes(item, [kAXRoleAttribute, kAXChildrenAttribute, kAXHiddenAttribute, "AXBusy", "AXLoaded"])
            guard let role = values[0] as? String, values[2] as? Bool != true else { continue }
            if role == "AXWebArea" {
                guard values[3] as? Bool != true, values[4] as? Bool != false else { return nil }
                document = item
                pending.removeAll()
            }
            let children = (values[1] as? [AXUIElement]) ?? []
            if document != nil {
                content.append(role + ":" + String(children.count))
                readable = readable || ["AXStaticText", "AXButton", "AXTextField", "AXTextArea", "AXLink"].contains(role)
            }
            pending.append(contentsOf: children.prefix(64).reversed())
        }
        guard !reader.expired, readable, let document else { return nil }
        return Page(window: window, focus: focus, frontmost: active, document: document, content: content)
    }

    /// Waits for the first tree of an app just told to build one: until `end`, or with `streaming` until two probes in a
    /// row give the same page.
    private static func settle(_ target: ControlTarget, until end: Date, streaming: Bool, cancelled: () -> Bool) {
        var previous: Page?, pause = 0.05
        while Date() < end, !cancelled() {
            let current = streaming && !AX.skipped(target.pid) ? page(target, until: end, cancelled: cancelled) : nil
            if let current, current == previous { return AccessibilitySwitch.settled(target.pid) }
            previous = current
            Thread.sleep(forTimeInterval: min(pause, max(0, end.timeIntervalSinceNow)))
            pause = current != nil ? 0.05 : min(0.125, pause * 2)
        }
    }

    static func observe(_ params: [String: Any], cancelled: @escaping () -> Bool) throws(Outcome) -> Outcome {
        let least = C12Ops.Limits.controlObserveMinLifetimeMs, most = C12Ops.Limits.controlObserveMaxLifetimeMs
        let lifetimeMs = JSON.int(params["lifetime_ms"])!
        guard (least...most).contains(lifetimeMs) else {
            throw .failure(code: "bad_request", message: "lifetime_ms must be \(least) to \(most)")
        }
        guard AX.trusted else { throw AX.denied }
        let text = flag(params, "include_text"), image = flag(params, "include_image"), selectionRange = flag(params, "selection_range")
        if image && !ScreenGrant.granted { throw ScreenGrant.denied }
        guard let pid = Int32(exactly: JSON.int(params["pid"])!), var target = target(pid: pid, windowId: JSON.int(params["window_id"])!) else {
            throw .failure(code: "window_gone", message: "that process has no such window on screen")
        }
        try checkSecureInput()
        let begin = Date()
        _ = AccessibilitySwitch.turnOn(pid, browsers: true)
        // The read of a window's page may have told it just before.
        let building = AccessibilitySwitch.settling(pid)
        if let building {
            settle(target, until: building, streaming: text && selectionRange, cancelled: cancelled)
            if cancelled() { throw .cancelled }
            try checkSecureInput()
            guard let current = self.target(pid: pid, windowId: target.windowId), current.appId == target.appId,
                  current.launchedAt == target.launchedAt else {
                throw .failure(code: "window_gone", message: "the requested window changed during startup")
            }
            // A new window may finish its opening animation while AX starts.
            target = current
        }
        let treeStart = Date()
        let young = self.young(target.launchedAt)
        let deadline = walkDeadline(young: young)
        let first = AXReader(pid: pid, limit: young ? youngWait : AX.probe, deadline: deadline)
        guard let window = first.window(matching: target.bounds) else {
            throw first.timedOut ? AX.timeout(young ? youngWait : AX.probe) : .failure(code: "window_gone", message: "no AX window of the app matches that window")
        }
        let probe = AXReader(pid: pid, limit: AX.probe, deadline: Date().addingTimeInterval(afterSeconds))
        let focus = probe.focus()
        // The pointer is on the window when the front normal window there is it: windows above the normal level (menus, the
        // Dock, her own) do not count.
        let hit = (CGEvent(source: nil)?.location).flatMap { mouse in
            Windows.onScreen(titles: false).first { $0.layer == 0 && $0.alpha > 0 && $0.bounds.contains(mouse) }?.id == target.windowId ? probe.hit(mouse) : nil
        }
        var shown = lineText
        shown.names = text
        var read = walk(window, pid: pid, bounds: target.bounds, focus: focus, pointer: hit, values: text ? .visible : .unread,
                        limit: AX.probe, deadline: deadline, maxLines: C12Ops.Limits.controlObserveMaxLines,
                        maxScalars: C12Ops.Limits.controlObserveMaxScalars, text: shown, cancelled: cancelled)
        let walked = read.tree
        if cancelled() { throw .cancelled }
        if walked.lines.isEmpty && read.skipped { throw AX.timeout(AX.probe) }
        let after = AXReader(pid: pid, limit: AX.probe, deadline: Date().addingTimeInterval(afterSeconds))
        let ids = walked.ids
        let focused = line(of: focus, in: ids, parent: after.parent), pointer = line(of: hit, in: ids, parent: after.parent)
        var selected: String?, selection: CFRange?
        // The focus is read again for the picture too, also when no text was asked for.
        if text || image, focused != nil, let focus, read.readsSelection(after.identity(focus).id), text {
            if let chosen = after.string(focus, kAXSelectedTextAttribute), !chosen.isEmpty {
                selected = WindowTree.cut(chosen, C12Ops.Limits.controlObserveSelectedTextScalars)
            }
            if selectionRange, let range = after.range(focus, kAXSelectedTextRangeAttribute), range.location >= 0,
               range.location != NSNotFound, range.length >= 0 { selection = range }
        }
        let previous = (params["previous"] as? String).flatMap { snapshots.lines($0, of: target, text: text, now: now) }
        var result = answer(walked, skipped: read.skipped || read.uncertain, target: target, previous: previous, focused: focused, pointer: pointer)
        result["selected_text"] = JSON.optional(selected)
        result["image_sensitive"] = read.imageSensitive
        if selectionRange {
            if building != nil { result["ax_startup_ms"] = treeStart.timeIntervalSince(begin) * 1000 }
            result["ax_tree_ms"] = -treeStart.timeIntervalSinceNow * 1000
        }
        if let selection {
            result["selection_start"] = selection.location
            result["selection_length"] = selection.length
        }
        // The main process drops an image the walk cannot vouch for, so none is taken.
        if image && !read.imageSensitive {
            let picture: CGImage
            do throws(Outcome) {
                picture = try Capture.windowImage(target.windowId, cancelled: cancelled).image
            } catch {
                guard case let .failure("capture_failed", message, retryable) = error else { throw error }
                throw .failure(code: "internal", message: message, retryable: retryable)
            }
            // A password sheet may have taken the focus while the capture ran.
            try checkSecureInput()
            guard let encoded = Capture.encode(picture, jpeg: false, maxLongSide: nil) else {
                throw .failure(code: "internal", message: "the window image could not be encoded")
            }
            guard encoded.data.count <= C12Ops.Limits.controlObserveImageBytes else {
                throw .failure(code: "too_large", message: "the window image has \(encoded.data.count) bytes, over \(C12Ops.Limits.controlObserveImageBytes)")
            }
            result["image"] = encoded.json("png")
        }
        let refs = Dictionary(uniqueKeysWithValues: walked.nodes.enumerated().map { (String($0.offset), $0.element.element) })
        result["snapshot_id"] = snapshots.add(target, refs, lines: walked.lines, text: text, now: now,
                                              lifetime: TimeInterval(lifetimeMs) / 1000)
        return .success(result)
    }

    /// What `walk` read of a window: `skipped` when a subtree timed out, `stopped` when the deadline or a cancel ended
    /// the walk, `secure` when a password control was left out.
    struct Walked {
        var tree: TreeWalk<AXUIElement>
        var skipped = false
        var stopped = false
        var secure = false
        /// A node or what is under it left out after an AX error.
        var uncertain = false
        /// The walk kept the focus element itself, though the line budget may have cut its line.
        var focusKept = false

        var imageSensitive: Bool { secure || skipped || stopped || uncertain || tree.lines.isEmpty }

        /// Whether the selection of the focus, read again after the walk as `id`, may be read: the walk kept it, so nothing
        /// above it may be a password control, and it is none. If it may be one, the picture is sensitive too.
        mutating func readsSelection(_ id: Identity) -> Bool {
            guard focusKept else { return false }
            if id.failed || id.maybeSecure { secure = true }
            return !id.failed && !id.maybeSecure
        }
    }

    /// What `walk` keeps of one element: the node `read` and `keeps` keep, with its `actions`, none when a read of it timed
    /// out (`timedOut`). Notes in `walked` what was left out and whether the element kept is the focus (`isFocus`).
    static func keep<Node>(_ element: Node, read: (Node) -> (got: (node: TreeNode, children: [Node])?, uncertain: Bool),
                           bounds: CGRect?, actions: (Node) -> [String], timedOut: () -> Bool, isFocus: (Node) -> Bool,
                           into walked: inout Walked) -> (node: TreeNode, children: [Node])? {
        let (got, uncertain) = read(element)
        walked.uncertain = walked.uncertain || uncertain
        walked.secure = walked.secure || got?.node.secure == true
        var item = got.flatMap { keeps($0.node, in: bounds) ? $0 : nil }
        item?.node.actions = actions(element)
        if timedOut() {
            walked.skipped = true
            return nil
        }
        if item != nil, isFocus(element) { walked.focusKept = true }
        return item
    }

    /// A window as `control.observe`, `ax.window_tree` and `ax.window_text` read it: `WindowTree.outline` over each
    /// element once, password controls and elements wholly outside `bounds` left out with what is under them. A subtree that
    /// times out is left out; the walk goes on with a reader of its own until `deadline`.
    static func walk(_ window: AXUIElement, pid: Int32, bounds: CGRect?, focus: AXUIElement?, pointer: AXUIElement?,
                     values: TreeValues, limit: Float, deadline: Date, maxLines: Int, maxScalars: Int, text: TreeText,
                     cancelled: () -> Bool) -> Walked {
        var reader = AXReader(pid: pid, limit: limit, deadline: deadline)
        var walked = Walked(tree: TreeWalk()), visited: Set<AXUIElement> = []
        let tree = WindowTree.outline(window, read: { element -> (node: TreeNode, children: [AXUIElement])? in
            guard visited.insert(element).inserted else { return nil }
            let item = keep(element, read: { WindowTree.node($0, reader, values: values) }, bounds: bounds,
                            actions: { element in
                                let names = actionNames(element, reader)
                                return (names.contains(where: pressActions.contains) ? [kAXPressAction] : [])
                                    + (names.contains(kAXShowMenuAction) ? [kAXShowMenuAction] : [])
                            }, timedOut: { reader.timedOut }, isFocus: { $0 == focus }, into: &walked)
            if reader.timedOut { reader = AXReader(pid: pid, limit: limit, deadline: deadline) }
            return item
        }, focus: { $0 == focus }, pointer: { $0 == pointer }, maxLines: maxLines, maxScalars: maxScalars, text: text, stop: {
            walked.stopped = walked.stopped || reader.expired || cancelled()
            return walked.stopped
        })
        walked.tree = tree
        return walked
    }

    /// What an observation answers of its walk, apart from the snapshot id, the selection and the image: the whole tree,
    /// or against `previous` (the lines of an earlier snapshot of the window) only the changed lines.
    static func answer<Node>(_ walked: TreeWalk<Node>, skipped: Bool, target: ControlTarget, previous: [TreeLine]?, focused: Int?,
                             pointer: Int?) -> [String: Any] {
        let truncated = walked.truncated || skipped
        let changed = WindowTree.changes(walked.lines, against: previous, truncated: truncated)
        // One entry per line that has a frame or an action, its frame in the window's coordinates; the line number is its id.
        let elements = walked.nodes.enumerated().compactMap { id, entry -> [String: Any]? in
            let node = entry.node
            guard node.frame != nil || !node.actions.isEmpty else { return nil }
            var item: [String: Any] = ["element_id": String(id), "role": node.role, "enabled": !node.disabled,
                                       "actions": node.actions]
            if let frame = node.frame { item["bounds"] = rectJSON(frame.offsetBy(dx: -target.bounds.minX, dy: -target.bounds.minY)) }
            return item
        }
        return ["target": target.json, "tree": (changed ?? walked.lines.map(\.text)).joined(separator: "\n"),
                "mode": changed == nil ? "full" : "diff", "lines": walked.lines.count, "truncated": truncated, "elements": elements,
                "focused": JSON.optional(focused.map(String.init)), "pointer": JSON.optional(pointer.map(String.init))]
    }

    /// Password controls and elements wholly outside the window's `bounds` are left out with what is under them.
    static func keeps(_ node: TreeNode, in bounds: CGRect?) -> Bool {
        guard !node.secure else { return false }
        guard let bounds, let frame = node.frame, !frame.isEmpty else { return true }
        return bounds.intersects(frame)
    }

    private static func actionNames(_ element: AXUIElement, _ reader: AXReader) -> [String] {
        guard !reader.expired else { return [] }
        var names: CFArray?
        guard reader.note(AXUIElementCopyActionNames(element, &names)) else { return [] }
        return (names as? [String]) ?? []
    }

    static func line<Node: Hashable>(of start: Node?, in ids: [Node: Int], parent: (Node) -> Node?) -> Int? {
        var node = start
        for _ in 0..<64 {
            guard let current = node else { return nil }
            if let id = ids[current] { return id }
            node = parent(current)
        }
        return nil
    }

    static func checkParams(_ params: [String: Any]) throws(Outcome) {
        let action = params["action"] as! String, bytes = (params["text"] as? String)?.utf8.count, most = C12Ops.Limits.controlActTextBytes
        if ["press", "set_value", "select"].contains(action) && params["element_id"] == nil {
            throw .failure(code: "element_required", message: "\(action) needs an element_id from the snapshot")
        }
        switch action {
        case "press", "select": break
        case "set_value":
            guard let bytes, bytes <= most else { throw .failure(code: "invalid_text", message: "\(action) needs a text of at most \(most) bytes") }
        case "insert_text":
            guard let bytes, (1...most).contains(bytes) else { throw .failure(code: "invalid_text", message: "insert_text needs a text of 1 to \(most) bytes") }
        case "key":
            guard let key = params["key"] as? String else { throw .failure(code: "invalid_key", message: "key needs a key name") }
            let modifiers = params["modifiers"] as? [String] ?? []
            if let entry = ControlKeys.refusal(key, modifiers) {
                throw .failure(code: "action_refused", message: "\((modifiers + [key]).joined(separator: "+")) is refused as \(entry): it acts outside the target window")
            }
        case "drag":
            guard ["x", "y", "to_x", "to_y"].allSatisfy({ params[$0] != nil }) else {
                throw .failure(code: "invalid_point", message: "drag needs x, y, to_x and to_y in the window")
            }
        default:
            guard params["x"] != nil, params["y"] != nil else {
                throw .failure(code: "invalid_point", message: "\(action) needs x and y in the window")
            }
            if action == "scroll" && params["delta_y"] == nil { throw .failure(code: "invalid_scroll", message: "scroll needs an integer delta_y") }
        }
    }

    /// The target's window and the snapshot's element `id` names, after checking that the
    /// window has not moved, and that the element exists, is in it and is no password field.
    private static func find(_ snapshot: ControlSnapshots.Snapshot, _ id: String?, _ reader: AXReader)
        throws(Outcome) -> (window: AXUIElement, element: AXUIElement?) {
        guard target(pid: snapshot.target.pid, windowId: snapshot.target.windowId) == snapshot.target else {
            throw .failure(code: "target_changed", message: "the window moved, changed or closed since the snapshot")
        }
        var found: (element: AXUIElement, id: Identity, window: CFTypeRef?)?
        if let id {
            guard let element = snapshot.elements[id] else { throw .failure(code: "element_gone", message: "the snapshot has no such element") }
            let (identity, more) = reader.identity(element, [kAXWindowAttribute])
            guard identity.role != nil else {
                throw reader.timedOut ? timedOut : .failure(code: "element_gone", message: "the element no longer exists")
            }
            found = (element, identity, more[0])
        }
        guard let window = reader.window(matching: snapshot.target.bounds) else {
            throw reader.timedOut ? timedOut : .failure(code: "target_changed", message: "the window has no AX window now")
        }
        if let found {
            guard inWindow(found.element, role: found.id.role, owner: found.window, window) else {
                throw .failure(code: "target_changed", message: "the element left the snapshot's window")
            }
            if found.id.maybeSecure { throw .failure(code: "secure_element", message: "the element is a password field") }
        }
        return (window, found?.element)
    }

    private static func inWindow(_ element: AXUIElement, role: String?, owner: CFTypeRef?, _ window: AXUIElement) -> Bool {
        (role == "AXWindow" ? element : owner).map { CFEqual($0, window) } ?? false
    }

    static func act(_ params: [String: Any], _ request: Request) throws(Outcome) -> Outcome {
        try checkParams(params)
        guard AX.trusted else { throw AX.denied }
        acting.lock()
        defer { acting.unlock() }
        let streaming = flag(params, "streaming")
        guard let snapshot = snapshots.find(params["snapshot_id"] as! String, now: now) else { throw stale }
        try checkSecureInput()
        let target = snapshot.target
        let reader = AXReader(pid: target.pid, limit: AX.text)
        let (window, element) = try find(snapshot, params["element_id"] as? String, reader)
        let action = params["action"] as! String
        if streaming {
            guard Foreground.inFront(target, window) else {
                throw .failure(code: "target_changed", message: "the shared window is no longer in front")
            }
            // macOS does not expose an arbitrary other process's NSTextInputClient. Respect visible candidates,
            // including those above our own layer. This read asks for neither titles nor composition text.
            let windows = Windows.onScreen(titles: false), inputMethods = AXOps.inputMethodPids(windows)
            if windows.contains(where: { inputMethods.contains($0.pid) && $0.alpha > 0 && !$0.bounds.isEmpty && $0.bounds.intersects(target.bounds) }) {
                throw .failure(code: "composition_active", message: "finish choosing text in the input method first")
            }
        }
        switch action {
        case "press":
            let element = element!
            // An app that does not name its actions in time is pressed all the same.
            AXUIElementSetMessagingTimeout(element, 0.15)
            var names: CFArray?
            AXUIElementCopyActionNames(element, &names)
            let name = (names as? [String])?.first(where: pressActions.contains) ?? kAXPressAction
            // A control that sends its action to the keyboard focus (a format bar's) does nothing in an app that is not active.
            try front(target, window, request, raise: !streaming)
            return try perform(request) { () throws(Outcome) in
                guard AXUIElementPerformAction(element, name as CFString) == .success else {
                    throw .failure(code: "action_refused", message: "the element did not take \(name)")
                }
                return false
            }
        case "set_value":
            let element = element!
            let text = params["text"] as! String
            guard settable(element, kAXValueAttribute) else {
                throw .failure(code: "action_refused", message: "the element's AXValue cannot be set")
            }
            // A combo box takes a value only once confirmed, as by return, and only while it has the keyboard focus; a text
            // field is never confirmed, since its confirmation may submit a form.
            let confirm = reader.string(element, kAXRoleAttribute) == kAXComboBoxRole && actionNames(element, reader).contains(kAXConfirmAction)
            if confirm { try front(target, window, request, raise: !streaming) }
            return try perform(request) { () throws(Outcome) in
                let focused = { line(of: reader.focus(), in: [element: 0], parent: reader.parent) != nil }
                if confirm && !focused() {
                    AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    guard focused() else {
                        throw .failure(code: "action_refused", message: "the combo box takes a value only with the keyboard focus, which AX cannot give it; click it first")
                    }
                }
                guard AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFString) == .success else {
                    throw .failure(code: "action_refused", message: "the element did not take the text")
                }
                if confirm && AXUIElementPerformAction(element, kAXConfirmAction as CFString) != .success {
                    throw .failure(code: "action_refused", message: "the element took the text but not AXConfirm")
                }
                return reader.string(element, kAXValueAttribute) == text
            }
        case "select":
            return try select(element!, params, reader, request)
        case "key", "insert_text":
            return try keyboard(action, element, params, target, window, reader, request)
        default:
            let drag = action == "drag"
            var points: [CGPoint] = []
            for (x, y) in drag ? [("x", "y"), ("to_x", "to_y")] : [("x", "y")] {
                let local = CGPoint(x: JSON.number(params[x])!, y: JSON.number(params[y])!)
                guard CGRect(origin: .zero, size: target.bounds.size).contains(local) else {
                    throw .failure(code: "invalid_point", message: "the point is outside the window")
                }
                points.append(CGPoint(x: target.bounds.minX + local.x, y: target.bounds.minY + local.y))
            }
            try front(target, window, request, raise: !streaming, clear: { points.allSatisfy { hits($0, target, window, reader) } })
            let windowId = target.windowId, origin = target.bounds.origin
            let events = drag ? ControlInput.drag(from: points[0], to: points[1], window: windowId, origin: origin)
                : ControlInput.events(action, at: points[0], deltaY: JSON.int(params["delta_y"]) ?? 0, window: windowId, origin: origin)
            guard let events else { throw .failure(code: "internal", message: "the input events could not be made") }
            let gap = drag ? TimeInterval(C12Ops.Limits.controlActDragMs) / 1000 / TimeInterval(events.count - 1) : 0
            return try perform(request) { () throws(Outcome) in
                guard ControlInput.post(events, to: target.pid, gap: gap, stop: drag ? request.cancelled : { false }) else {
                    throw .failure(code: "cancelled", message: "the drag was cancelled part way; its button was let go where it was")
                }
                return false
            }
        }
    }

    /// `start` and `length` in Unicode scalars, or the first occurrence of `text`, as a range of `value`'s UTF-16 units,
    /// which AX ranges count; nil when `value` has no such range.
    static func textRange(_ value: String, start: Int?, length: Int?, text: String?) -> NSRange? {
        if let text {
            let found = (value as NSString).range(of: text, options: .literal)
            return found.location == NSNotFound ? nil : found
        }
        let scalars = value.unicodeScalars
        guard let start, let length, start >= 0, length >= 0, start <= scalars.count, length <= scalars.count - start else { return nil }
        let from = scalars.index(scalars.startIndex, offsetBy: start), to = scalars.index(from, offsetBy: length)
        return NSRange(from..<to, in: value)
    }

    /// select: the element's AXSelectedTextRange set to the range, confirmed when it reads back the same. An element
    /// without a settable range or a text value is `unsupported_action`; no drag stands in for it.
    private static func select(_ element: AXUIElement, _ params: [String: Any], _ reader: AXReader, _ request: Request) throws(Outcome) -> Outcome {
        guard settable(element, kAXSelectedTextRangeAttribute), let value = reader.string(element, kAXValueAttribute) else {
            throw .failure(code: "unsupported_action", message: "the element has no text whose selection can be set")
        }
        guard let range = textRange(value, start: JSON.int(params["start"]), length: JSON.int(params["length"]), text: params["text"] as? String)
        else { throw .failure(code: "invalid_range", message: "the element's text has no such range") }
        var wanted = CFRange(location: range.location, length: range.length)
        let ax = AXValueCreate(.cfRange, &wanted)!
        return try perform(request) { () throws(Outcome) in
            guard AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, ax) == .success else {
                throw .failure(code: "action_refused", message: "the element did not take the selection")
            }
            let now = reader.range(element, kAXSelectedTextRangeAttribute)
            return now?.location == wanted.location && now?.length == wanted.length
        }
    }

    /// key, and insert_text: the text goes in as the AXSelectedText of the element (or of the focused element) when it
    /// can be set, which replaces the selection and touches no clipboard; else, as key, as events to the window brought
    /// in front, with its focus moved to the element first.
    private static func keyboard(_ action: String, _ element: AXUIElement?, _ params: [String: Any], _ target: ControlTarget,
                                 _ window: AXUIElement, _ reader: AXReader, _ request: Request) throws(Outcome) -> Outcome {
        let text = params["text"] as? String ?? ""
        let events = action == "key" ? ControlInput.key(params["key"] as! String, modifiers: params["modifiers"] as? [String] ?? [])
            : ControlInput.typing(text)
        guard let events else { throw .failure(code: "internal", message: "the input events could not be made") }
        // A page's accessibility text area is a projection. Its selected-text setter
        // can return success without changing the document. Use the focused app's input events once.
        let kind = AccessibilitySwitch.kind(NSRunningApplication(processIdentifier: target.pid))
        let projected = action == "insert_text" && kind != .other
        return try keyboard(action, text, element, KeyboardSteps(
            focus: { () throws(Outcome) in try focus(window, reader) },
            insertable: { !(projected && reader.string($0, kAXRoleAttribute) == kAXTextAreaRole) && settable($0, kAXSelectedTextAttribute) },
            // A terminal in a page runs each line it is given.
            multiline: {
                let (id, more) = reader.identity($0, ["AXDOMClassList"])
                return (kind == .browser || target.appId == Browser.safari) && id.role == kAXTextAreaRole
                    && !AXRules.isTerminal([id.title, id.description].compactMap(\.self) + (more[0] as? [String] ?? []))
            },
            insert: { element throws(Outcome) in try insert(text, into: element, reader, request) },
            forward: { () throws(Outcome) in try front(target, window, request, raise: !flag(params, "streaming")) },
            moveFocus: { AXUIElementSetAttributeValue($0, kAXFocusedAttribute as CFString, kCFBooleanTrue) },
            focused: reader.focus, parent: reader.parent, secure: { reader.identity($0).id.maybeSecure },
            post: { () throws(Outcome) in
                let field = action == "insert_text" ? reader.focus() : nil
                let empty = field.map { shown(reader.string($0, kAXValueAttribute)).isEmpty } ?? false
                let typed = field.flatMap { ControlInput.typing(text, into: reader.identity($0).id) }
                try postKeys(typed ?? events, to: target.pid, inFront: { Foreground.inFront(target, window) })
                guard let field, empty else { return false }
                // The app takes the keys on its own time.
                for _ in 0..<10 where !reader.expired {
                    if shown(reader.string(field, kAXValueAttribute)) == shown(text) { return true }
                    Thread.sleep(forTimeInterval: 0.03)
                }
                return false
            }), request)
    }

    /// A page may end its text with a line break of its own or hold an empty line open with a character of no width.
    static func shown(_ text: String?) -> String {
        var text = (text ?? "").filter { !"\u{200b}\u{feff}".contains($0) }.replacingOccurrences(of: "\r\n", with: "\n")
        while text.last?.isNewline == true { text.removeLast() }
        return text
    }

    /// `events`, key downs and ups in pairs, posted to `pid` while before each key `inFront` holds and no password field has
    /// taken the focus.
    static func postKeys(_ events: [CGEvent], to pid: pid_t, inFront: () -> Bool) throws(Outcome) {
        var posted = 0, secure = false
        func may() -> Bool {
            // Last, as inFront waits for the app, which may have moved the focus to a password field for the key before.
            let front = inFront()
            secure = secureInputOn()
            return front && !secure
        }
        let all = may() && ControlInput.post(events, to: pid, stop: {
            posted += 1
            return posted % 2 == 0 && !may()
        })
        if secure { throw .failure(code: "secure_input", message: "secure event input went on while typing; \(posted / 2) of \(events.count / 2) keys went out") }
        if !all { throw .failure(code: "target_changed", message: "the window left the front while typing; \(posted / 2) of \(events.count / 2) keys went out") }
    }

    /// The AX steps of `keyboard`, over `Node` so that tests can take them on a made-up window.
    struct KeyboardSteps<Node> {
        /// The app's keyboard focus after the checks a key or typed text needs (`focus`).
        let focus: () throws(Outcome) -> Node?
        let insertable: (Node) -> Bool
        /// Line breaks may be typed into it.
        let multiline: (Node) -> Bool
        let insert: (Node) throws(Outcome) -> Outcome
        let forward: () throws(Outcome) -> Void
        let moveFocus: (Node) -> Void
        let focused: () -> Node?
        let parent: (Node) -> Node?
        let secure: (Node) -> Bool
        /// Whether the text was read back.
        let post: () throws(Outcome) -> Bool
    }

    static func keyboard<Node: Hashable>(_ action: String, _ text: String, _ element: Node?, _ steps: KeyboardSteps<Node>,
                                         _ request: Request) throws(Outcome) -> Outcome {
        let insert = action == "insert_text"
        if insert, let element, steps.insertable(element) { return try steps.insert(element) }
        do throws(Outcome) {
            // A window behind may have no focus until it is in front.
            if let focus = try steps.focus(), insert, element == nil, steps.insertable(focus) { return try steps.insert(focus) }
        } catch {
            // A focus in another window of the app gives way once the target's window is the key window.
            guard case .failure("foreground_required", _, _) = error else { throw error }
        }
        try steps.forward()
        let focus = try steps.focus()
        if insert && element == nil {
            guard let focus else { throw .failure(code: "element_required", message: "insert_text needs an element_id or a focused control") }
            if steps.insertable(focus) { return try steps.insert(focus) }
        }
        // A typed line break can send a form or a message.
        if insert && text.contains(where: \.isNewline) && (element ?? focus).map(steps.multiline) != true {
            throw .failure(code: "action_refused", message: "multi-line text goes in only as the field's value")
        }
        return try perform(request) { () throws(Outcome) in
            if let element {
                steps.moveFocus(element)
                try checkLanding(steps.focused(), in: element, steps)
            }
            try checkSecureInput()
            return try steps.post()
        }
    }

    /// `focus`, where the keyboard focus went once moved to `element`, is `element` or inside it with no password field from
    /// it up to `element`.
    private static func checkLanding<Node: Hashable>(_ focus: Node?, in element: Node, _ steps: KeyboardSteps<Node>) throws(Outcome) {
        var node = focus
        for _ in 0..<64 {
            guard let current = node else { break }
            if steps.secure(current) { throw .failure(code: "secure_element", message: "the keyboard focus went to a password field") }
            if current == element { return }
            node = steps.parent(current)
        }
        throw .failure(code: "action_refused", message: "the element did not take the keyboard focus")
    }

    /// The target's AX window `window` is the key window of the app in front, brought there if need be and `raise` allows,
    /// and `clear` (that nothing covers the action's points) holds; throws why the action does not go.
    static func front(_ target: ControlTarget, _ window: AXUIElement, _ request: Request, raise: Bool, clear: (() -> Bool)? = nil) throws(Outcome) {
        guard !request.cancelled() else { throw .cancelled }
        if raise ? Foreground.bring(target, window, request, clear: clear ?? { true }) : Foreground.inFront(target, window) && (clear?() ?? true) { return }
        if request.cancelled() { throw .cancelled }
        throw clear != nil && Foreground.inFront(target, window) ? .failure(code: "occluded_target", message: "another window or element is at that point")
            : .failure(code: "foreground_required", message: "the target window did not come to the front")
    }

    private static func settable(_ element: AXUIElement, _ attribute: String) -> Bool {
        var settable = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success && settable.boolValue
    }

    private static func insert(_ text: String, into element: AXUIElement, _ reader: AXReader, _ request: Request) throws(Outcome) -> Outcome {
        let expected = reader.range(element, kAXSelectedTextRangeAttribute).flatMap { range -> String? in
            guard range.location >= 0, range.length >= 0, let value = reader.string(element, kAXValueAttribute),
                  range.length <= value.utf16.count - range.location,
                  let selection = Range(NSRange(location: range.location, length: range.length), in: value) else { return nil }
            return value.replacingCharacters(in: selection, with: text)
        }
        return try perform(request) { () throws(Outcome) in
            guard AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as CFString) == .success else {
                throw .failure(code: "action_refused", message: "the element did not take the text")
            }
            // A successful setter is not a readback, and retransmitting text could insert it twice.
            return expected != nil && reader.string(element, kAXValueAttribute) == expected
        }
    }

    /// The app's keyboard focus after the checks a key or typed text needs: no password field, in the target's window;
    /// nil when nothing has it.
    private static func focus(_ window: AXUIElement, _ reader: AXReader) throws(Outcome) -> AXUIElement? {
        let failures = reader.failures
        guard let focus = reader.focus() else {
            try checkNoFocus(reader, since: failures)
            return nil
        }
        let (id, more) = reader.identity(focus, [kAXWindowAttribute])
        if id.maybeSecure { throw .failure(code: "secure_element", message: "the keyboard focus is on a password field") }
        guard inWindow(focus, role: id.role, owner: more[0], window) else {
            throw .failure(code: "foreground_required", message: "the keyboard focus is in another window")
        }
        return focus
    }

    /// An AX error since `failures` may hide a focus, so only a read without one is no focus.
    static func checkNoFocus(_ reader: AXReader, since failures: Int) throws(Outcome) {
        if reader.timedOut { throw timedOut }
        guard reader.failures == failures else { throw .failure(code: "action_refused", message: "the keyboard focus could not be read") }
    }

    /// The action goes out after every check, unless the request was cancelled by then (also after a raise committed it):
    /// every snapshot ends, and its answer is the action's own, confirmed when `action` read its effect back.
    static func perform(_ request: Request, _ action: () throws(Outcome) -> Bool) throws(Outcome) -> Outcome {
        guard request.commit(), !request.cancelled() else { throw .cancelled }
        snapshots.invalidate()
        return .success(["effect": try action() ? "confirmed" : "unverifiable"])
    }

    /// The element at `point` is the target's window or in it, and no password field.
    private static func hits(_ point: CGPoint, _ target: ControlTarget, _ window: AXUIElement, _ reader: AXReader) -> Bool {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AX.systemWide, Float(point.x), Float(point.y), &hit) == .success, let hit,
              AX.pid(hit) == target.pid else { return false }
        let (id, more) = reader.identity(hit, [kAXWindowAttribute])
        return !id.maybeSecure && inWindow(hit, role: id.role, owner: more[0], window)
    }
}
