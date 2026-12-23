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

/// The observations `control.act` and `control.read` name (the grants stay in the
/// main process): each lives the lifetime it was taken with, at most 16 are kept, and any action ends all of them. Ids
/// carry a prefix drawn per process, so an id from an earlier helper is stale here.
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

        /// A clock that went back does not revive it.
        func alive(_ now: TimeInterval) -> Bool { now >= at && now - at < lifetime }
    }

    private let lock = NSLock()
    private let prefix: String
    private var counter = 0
    private var kept: [String: Snapshot] = [:]

    init(prefix: String = String(UInt32.random(in: 1...UInt32.max), radix: 36)) { self.prefix = prefix }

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
            guard let found = kept[id], !found.ended, found.alive(now) else { return nil }
            return found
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
    enum Kind: Equatable { case electron, browser, other }

    /// Upper bound for the first accessibility tree to become usable.
    static let settleSeconds: TimeInterval = 2.2
    static let browserIds: Set<String> = ["com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.canary",
                                          "com.microsoft.edgemac", "com.brave.Browser", "company.thebrowser.Browser",
                                          "com.vivaldi.Vivaldi", "com.operasoftware.Opera", "org.chromium.Chromium"]
    private struct Seen {
        let launched: Double
        let kind: Kind
        /// It took the switch.
        var written = false
        /// A call is telling it.
        var writing = false
    }

    private static let lock = NSLock()
    private static var seen: [Int32: Seen] = [:]

    static func kind(bundleId: String?, bundleURL: URL?) -> Kind {
        if let bundleId, browserIds.contains(bundleId) { return .browser }
        guard let bundleURL else { return .other }
        let framework = bundleURL.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path
        return FileManager.default.fileExists(atPath: framework) ? .electron : .other
    }

    /// Tells `pid` when it is an Electron app, or a browser and `browsers` is set, and it has not taken it yet nor is another
    /// call telling it; true when this call told it and the process took it.
    static func turnOn(_ pid: Int32, browsers: Bool) -> Bool {
        let app = NSRunningApplication(processIdentifier: pid)
        return turnOn(pid, launched: app?.launchDate?.timeIntervalSince1970 ?? 0, browsers: browsers,
                      kind: { kind(bundleId: app?.bundleIdentifier, bundleURL: app?.bundleURL) }, write: { write(pid, $0) })
    }

    /// `turnOn` with the process' launch time and kind, and the write that tells it, given.
    static func turnOn(_ pid: Int32, launched: Double, browsers: Bool, kind: () -> Kind, write: (Kind) -> Bool) -> Bool {
        let kind: Kind? = lock.withLock {
            var entry = seen[pid].flatMap { $0.launched == launched ? $0 : nil } ?? Seen(launched: launched, kind: kind())
            defer { seen[pid] = entry }
            guard !entry.written, !entry.writing, entry.kind == .electron || (entry.kind == .browser && browsers) else { return nil }
            entry.writing = true
            return entry.kind
        }
        guard let kind else { return false }
        let took = write(kind)
        lock.withLock {
            guard seen[pid]?.launched == launched else { return }
            seen[pid]?.writing = false
            seen[pid]?.written = took
        }
        return took
    }

    /// True when the process took the switch.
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
    static let scrollLimit = 600
    /// UTF-16 units one typed event carries, CGEventKeyboardSetUnicodeString's most.
    static let typedUnits = 20
    static var record = ProcessInfo.processInfo.environment["AC_HELPER_INPUT_RECORD"] != nil

    static func clampScroll(_ deltaY: Int) -> Int { max(-scrollLimit, min(scrollLimit, deltaY)) }

    /// A left click (down and up), a right click, a double click (two of them, the second with click state 2) or one
    /// pixel-unit scroll of `deltaY`, clamped, at `point` in CG global points, for the window `window` whose top left is
    /// at `origin`.
    static func events(_ action: String, at point: CGPoint, deltaY: Int = 0, window: Int, origin: CGPoint) -> [CGEvent]? {
        let source = CGEventSource(stateID: .privateState)
        func press(_ down: CGEventType, _ up: CGEventType, _ button: CGMouseButton, _ count: Int64) -> [CGEvent]? {
            guard let pressed = CGEvent(mouseEventSource: source, mouseType: down, mouseCursorPosition: point, mouseButton: button),
                  let released = CGEvent(mouseEventSource: source, mouseType: up, mouseCursorPosition: point, mouseButton: button)
            else { return nil }
            for event in [pressed, released] { event.setIntegerValueField(.mouseEventClickState, value: count) }
            return [pressed, released]
        }
        let events: [CGEvent]?
        switch action {
        case "click": events = press(.leftMouseDown, .leftMouseUp, .left, 1)
        case "right_click": events = press(.rightMouseDown, .rightMouseUp, .right, 1)
        case "double_click":
            events = press(.leftMouseDown, .leftMouseUp, .left, 1).flatMap { first in press(.leftMouseDown, .leftMouseUp, .left, 2).map { first + $0 } }
        default:
            let scroll = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 1, wheel1: Int32(clampScroll(deltaY)),
                                 wheel2: 0, wheel3: 0)
            scroll?.location = point
            events = scroll.map { [$0] }
        }
        return events.flatMap { aimed($0, at: window, origin: origin) }.map(marked)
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
        var events: [CGEvent] = []
        for (type, point) in zip(types, points) {
            guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else { return nil }
            events.append(event)
        }
        return aimed(events, at: window, origin: origin).map(marked)
    }

    /// The event field AppKit reads an event's window number from; the window server sets it on the events it routes.
    static let windowNumberField = CGEventField(rawValue: 51)!
    typealias WindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
    /// CoreGraphics' setter of an event's point in its window, which AppKit reads as the location in the window.
    static let setWindowLocation = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation")
        .map { unsafeBitCast($0, to: WindowLocation.self) }

    /// A mouse event posted to a process reaches AppKit with no window, and AppKit drops it, unless it carries the window's
    /// number and its point in the window; nil when this system lacks the setter.
    private static func aimed(_ events: [CGEvent], at window: Int, origin: CGPoint) -> [CGEvent]? {
        guard let setWindowLocation else { return nil }
        for event in events {
            event.setIntegerValueField(windowNumberField, value: Int64(window))
            setWindowLocation(event, CGPoint(x: event.location.x - origin.x, y: event.location.y - origin.y))
        }
        return events
    }

    /// `key` (a name of ControlKeys.codes) down and up with `modifiers`' flags.
    static func key(_ key: String, modifiers: [String]) -> [CGEvent]? {
        guard let code = ControlKeys.codes[key] else { return nil }
        let source = CGEventSource(stateID: .privateState)
        let flags = CGEventFlags(modifiers.compactMap { ControlKeys.flags[$0] })
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: false) else { return nil }
        down.flags = flags
        up.flags = flags
        return marked([down, up])
    }

    /// `text` as key downs and ups that carry it `typedUnits` UTF-16 units at a time, never split inside a character.
    static func typing(_ text: String) -> [CGEvent]? {
        let source = CGEventSource(stateID: .privateState)
        var chunks: [[UniChar]] = [[]]
        for character in text {
            let units = Array(String(character).utf16)
            if chunks[chunks.count - 1].count + units.count > typedUnits { chunks.append([]) }
            chunks[chunks.count - 1] += units
        }
        var events: [CGEvent] = []
        for chunk in chunks where !chunk.isEmpty {
            for keyDown in [true, false] {
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: keyDown) else { return nil }
                event.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
                events.append(event)
            }
        }
        return marked(events)
    }

    private static func marked(_ events: [CGEvent]) -> [CGEvent] {
        for event in events { event.setIntegerValueField(.eventSourceUserData, value: InputWatch.marker) }
        return events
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

    private static func send(_ event: CGEvent, to pid: pid_t) {
        guard record else { return event.postToPid(pid) }
        let line = "ac-helper: recorded input type=\(event.type.rawValue) x=\(event.location.x) y=\(event.location.y) "
            + "delta_y=\(event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1)) "
            + "keycode=\(event.getIntegerValueField(.keyboardEventKeycode)) flags=\(event.flags.rawValue) "
            + "marker=\(event.getIntegerValueField(.eventSourceUserData)) pid=\(pid)\n"
        FileHandle.standardError.write(Data(line.utf8))
    }
}

/// The target's window brought in front of the user before an action that needs it: its app activated and that window
/// raised, no other window of it. Under AC_HELPER_INPUT_RECORD the raise is written to stderr instead of made. The system
/// calls are the tests' switches.
enum Foreground {
    /// How long the window has to come to the front.
    static var wait: TimeInterval = 1
    /// The app is the front app and `window` is its key window.
    static var inFront: (ControlTarget, AXUIElement) -> Bool = { target, window in
        // An app may tell AX it is frontmost when it is not; the workspace's front app is the system's own word.
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid else { return false }
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, AX.probe)
        var front: CFTypeRef?, focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFrontmostAttribute as CFString, &front) == .success, (front as? Bool) == true,
              AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focused) == .success, let focused,
              CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
        return CFEqual(focused, window)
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
            FileHandle.standardError.write(Data("ac-helper: recorded raise pid=\(target.pid) window=\(target.windowId)\n".utf8))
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

/// `control.observe`, `control.act` and `control.read`: observe, act and verify
/// without the grants, the blacklist and the redaction, which the main process does.
enum Control {
    static let snapshots = ControlSnapshots()
    static let actionGap = TimeInterval(C12Ops.Limits.controlActGapMs) / 1000
    /// The walk's own limit, under the op's 5 s with a capture after it.
    static let walkSeconds = TimeInterval(C12Ops.Limits.controlObserveWalkMs) / 1000
    /// A process younger than `youngSeconds` may take `youngWait` to answer its first AX message.
    static let youngSeconds: TimeInterval = 10
    static let youngWait: Float = 0.75
    /// The reads of the focus and the element under the pointer before the walk, and of their parents and the selection after it.
    static let afterSeconds: TimeInterval = 0.25
    static let lineText = TreeText(names: true, titleScalars: C12Ops.Limits.controlObserveTitleScalars,
                                   valueScalars: C12Ops.Limits.controlObserveValueScalars)
    private static let pressActions: Set<String> = [kAXPressAction, kAXConfirmAction, kAXPickAction]
    /// One action at a time. Streaming actions are paced by a fresh readback.
    private static let acting = NSLock()
    private static var lastAction: TimeInterval = 0

    private static var now: TimeInterval { Date().timeIntervalSince1970 }

    /// A process launched less than `youngSeconds` ago; `launchedAt` 0 is unknown, not young.
    static func young(_ launchedAt: TimeInterval) -> Bool { launchedAt > 0 && now - launchedAt < youngSeconds }

    /// The end of a walk of a window that starts now, the window lookup included: `walkSeconds`, and `youngWait` more for
    /// a young process.
    static func walkDeadline(young: Bool) -> Date { Date().addingTimeInterval(walkSeconds + (young ? TimeInterval(youngWait) : 0)) }
    /// The tests' switch: secure event input is a session-wide state they do not turn on.
    static var secureInputOn: () -> Bool = { IsSecureEventInputEnabled() }

    private static let stale = Outcome.failure(code: "stale_snapshot", message: "no live snapshot has that id; observe again")
    private static let secureInput = Outcome.failure(code: "secure_input", message: "secure event input is on")
    private static let cancelledOutcome = Outcome.failure(code: "cancelled", message: "the request was cancelled")
    private static let timedOut = Outcome.failure(code: "timeout", message: "the app did not answer within its AX limit", retryable: true)

    /// The window as it is on screen now; nil when it is gone, belongs to another process or is not a normal window.
    static func target(pid: Int32, windowId: Int) -> ControlTarget? {
        guard let window = Windows.onScreen().first(where: { $0.id == windowId }), window.pid == pid, window.layer == 0 else { return nil }
        let app = NSRunningApplication(processIdentifier: pid)
        return ControlTarget(pid: pid, appId: app?.bundleIdentifier ?? "", windowId: windowId, bounds: window.bounds,
                             launchedAt: app?.launchDate?.timeIntervalSince1970 ?? 0)
    }

    /// A startup sample can only end a wait. It never becomes a snapshot or grants an input.
    /// Read the structure of the requested window, without its field values or selection.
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
        let focus = reader.element(reader.app(), kAXFocusedUIElementAttribute)
        guard !active || focus != nil else { return nil }
        var pending = [window], seen: Set<AXUIElement> = []
        var document: AXUIElement?
        var content: [String] = []
        // Bound the probe even on a giant or cyclic tree. The final read has its own normal budget.
        while let item = pending.popLast(), seen.count < 64, !reader.expired, !cancelled() {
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
                if content.count >= 16 { break }
            }
            pending.append(contentsOf: children.prefix(64).reversed())
        }
        guard !reader.expired, let document,
              content.contains(where: { $0.hasPrefix("AXStaticText:") || $0.hasPrefix("AXButton:") ||
                                       $0.hasPrefix("AXTextField:") || $0.hasPrefix("AXTextArea:") ||
                                       $0.hasPrefix("AXLink:") }) else { return nil }
        return Page(window: window, focus: focus, frontmost: active, document: document, content: content)
    }

    static func settle<Sample: Equatable>(until end: TimeInterval, clock: () -> TimeInterval, cancelled: () -> Bool,
                                         wait: (TimeInterval) -> Void, probe: () -> Sample?) {
        var previous: Sample?
        var next = clock()
        var interval = 0.05
        while clock() < end && !cancelled() {
            if clock() >= next {
                let current = probe()
                if let current, current == previous { return }
                previous = current
                next = clock() + interval
                interval = current != nil ? 0.05 : min(0.125, interval * 2)
            }
            if !cancelled() { wait(min(0.05, max(0, min(next, end) - clock()))) }
        }
    }

    static func observe(_ params: [String: Any], cancelled: @escaping () -> Bool) -> Outcome {
        guard let lifetimeMs = JSON.int(params["lifetime_ms"]),
              (C12Ops.Limits.controlObserveMinLifetimeMs...C12Ops.Limits.controlObserveMaxLifetimeMs).contains(lifetimeMs) else {
            return .failure(code: "bad_request", message: "lifetime_ms must be \(C12Ops.Limits.controlObserveMinLifetimeMs) to \(C12Ops.Limits.controlObserveMaxLifetimeMs)")
        }
        guard AX.trusted else { return AX.denied }
        let text = flag(params, "include_text"), image = flag(params, "include_image")
        if image && !ScreenGrant.granted { return ScreenGrant.denied }
        guard let pid = JSON.int(params["pid"]).flatMap(Int32.init(exactly:)),
              var target = target(pid: pid, windowId: JSON.int(params["window_id"])!) else {
            return .failure(code: "window_gone", message: "that process has no such window on screen")
        }
        guard !secureInputOn() else { return secureInput }
        let begin = ProcessInfo.processInfo.systemUptime
        let starting = AccessibilitySwitch.turnOn(pid, browsers: true)
        if starting {
            let streaming = text && flag(params, "selection_range")
            let clock = { ProcessInfo.processInfo.systemUptime }
            let end = clock() + AccessibilitySwitch.settleSeconds
            settle(until: end, clock: clock, cancelled: cancelled, wait: Thread.sleep(forTimeInterval:)) {
                guard streaming, !AX.skipped(pid) else { return nil as Page? }
                return page(target, until: Date().addingTimeInterval(end - clock()), cancelled: cancelled)
            }
            if cancelled() { return cancelledOutcome }
            guard !secureInputOn() else { return secureInput }
            guard let current = self.target(pid: pid, windowId: target.windowId), current.appId == target.appId,
                  current.launchedAt == target.launchedAt else {
                return .failure(code: "window_gone", message: "the requested window changed during startup")
            }
            // A new window may finish its opening animation while AX starts. Read its actual bounds.
            // The host still rejects a changed frame before publishing any snapshot for live control.
            target = current
        }
        let treeStart = ProcessInfo.processInfo.systemUptime
        let young = self.young(target.launchedAt)
        let deadline = walkDeadline(young: young)
        let first = AXReader(pid: pid, limit: young ? youngWait : AX.probe, deadline: deadline)
        guard let window = first.window(matching: target.bounds) else {
            return first.timedOut ? AX.timeout(young ? youngWait : AX.probe) : .failure(code: "window_gone", message: "no AX window of the app matches that window")
        }
        let probe = AXReader(pid: pid, limit: AX.probe, deadline: Date().addingTimeInterval(afterSeconds))
        let focus = probe.element(probe.app(), kAXFocusedUIElementAttribute)
        var hit: AXUIElement?
        if let mouse = CGEvent(source: nil)?.location, over(mouse, Windows.onScreen(titles: false), target: target) {
            let app = probe.app()
            AXUIElementSetMessagingTimeout(app, AX.probe)
            var found: AXUIElement?
            if probe.note(AXUIElementCopyElementAtPosition(app, Float(mouse.x), Float(mouse.y), &found)) { hit = found }
        }
        var shown = lineText
        shown.names = text
        var read = walk(window, pid: pid, bounds: target.bounds, focus: focus, pointer: hit, values: text ? .visible : .unread,
                        limit: AX.probe, deadline: deadline, maxLines: C12Ops.Limits.controlObserveMaxLines,
                        maxScalars: C12Ops.Limits.controlObserveMaxScalars, text: shown, cancelled: cancelled)
        let walked = read.tree, skipped = read.skipped
        if cancelled() { return cancelledOutcome }
        if walked.lines.isEmpty && skipped { return AX.timeout(AX.probe) }
        let after = AXReader(pid: pid, limit: AX.probe, deadline: Date().addingTimeInterval(afterSeconds))
        let ids = walked.ids
        let parent = { (element: AXUIElement) in after.element(element, kAXParentAttribute) }
        let focused = line(of: focus, in: ids, parent: parent), pointer = line(of: hit, in: ids, parent: parent)
        var selected: String?, selection: CFRange?
        // The focus is read again for the picture too, also when no text was asked for.
        if text || image, focused != nil, let focus {
            let failures = after.failures
            let v = after.attributes(focus, [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute])
            if read.readsSelection(role: v[0] as? String, subrole: v[1] as? String, title: v[2] as? String,
                                   description: v[3] as? String, timedOut: after.timedOut, failed: after.failures > failures), text {
                if let chosen = after.string(focus, kAXSelectedTextAttribute), !chosen.isEmpty {
                    selected = WindowTree.cut(chosen, C12Ops.Limits.controlObserveSelectedTextScalars)
                }
                var range = CFRange()
                if flag(params, "selection_range"), let raw = after.value(focus, kAXSelectedTextRangeAttribute),
                   CFGetTypeID(raw) == AXValueGetTypeID(),
                   AXValueGetValue(raw as! AXValue, .cfRange, &range), range.location >= 0,
                   range.location != NSNotFound, range.length >= 0 { selection = range }
            }
        }
        let previous = (params["previous"] as? String).flatMap { snapshots.lines($0, of: target, text: text, now: now) }
        var result = answer(walked, skipped: skipped || read.uncertain, target: target, previous: previous, focused: focused, pointer: pointer)
        result["selected_text"] = JSON.optional(selected)
        result["image_sensitive"] = read.imageSensitive
        if flag(params, "selection_range") {
            if starting { result["ax_startup_ms"] = (treeStart - begin) * 1000 }
            result["ax_tree_ms"] = (ProcessInfo.processInfo.systemUptime - treeStart) * 1000
        }
        if let selection {
            result["selection_start"] = selection.location
            result["selection_length"] = selection.length
        }
        // The main process drops an image the walk cannot vouch for, so none is taken.
        if image && !read.imageSensitive {
            switch Capture.windowImage(target.windowId, cancelled: cancelled) {
            case let .failure(failure):
                if case let .failure(code, message, retryable) = failure.outcome, code == "capture_failed" {
                    return .failure(code: "internal", message: message, retryable: retryable)
                }
                return failure.outcome
            case let .success((picture, _)):
                // A password sheet may have taken the focus while the capture ran.
                guard !secureInputOn() else { return secureInput }
                guard let encoded = Capture.encode(picture, jpeg: false, maxLongSide: nil) else {
                    return .failure(code: "internal", message: "the window image could not be encoded")
                }
                guard encoded.data.count <= C12Ops.Limits.controlObserveImageBytes else {
                    return .failure(code: "too_large", message: "the window image has \(encoded.data.count) bytes, over \(C12Ops.Limits.controlObserveImageBytes)")
                }
                result["image"] = ["format": "png", "width": encoded.width, "height": encoded.height,
                                   "data": encoded.data.base64EncodedString()]
            }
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

        var imageSensitive: Bool { secure || skipped || stopped || tree.truncated || uncertain || tree.lines.isEmpty }

        /// `Control.readsSelection` of the kept focus read again after the walk; a password control there, or a read that
        /// cannot rule one out, makes the picture sensitive too.
        mutating func readsSelection(role: String?, subrole: String?, title: String?, description: String?, timedOut: Bool,
                                     failed: Bool) -> Bool {
            let reads = Control.readsSelection(focusKept: focusKept, role: role, subrole: subrole, title: title,
                                               description: description, timedOut: timedOut, failed: failed)
            if focusKept && !reads { secure = true }
            return reads
        }
    }

    /// The focused element's selection may be read: the walk kept the element itself (`focusKept`), so no password control
    /// or element left out after an AX error is above it, its sensitivity was read again without an AX error (`failed`) and
    /// it is no password control.
    static func readsSelection(focusKept: Bool, role: String?, subrole: String?, title: String?, description: String?,
                               timedOut: Bool, failed: Bool) -> Bool {
        guard focusKept, let role, !role.isEmpty, !timedOut, !failed else { return false }
        return !AXRules.isSecure(role: role, subrole: subrole, title: title, description: description)
    }

    /// What the walk keeps of a node `WindowTree.node` read, and whether an AX error left it out: after an error during the
    /// read (`failed`) a node is left out unless what was read rules out a password control.
    static func vouched<Children>(_ got: (node: TreeNode, children: Children)?, failed: Bool)
        -> (got: (node: TreeNode, children: Children)?, uncertain: Bool) {
        guard failed else { return (got, false) }
        guard let got else { return (nil, true) }
        let node = got.node
        guard vouched(role: node.role, subrole: node.subrole, title: node.title, description: node.description, failed: true) else {
            return (nil, true)
        }
        return (got, false)
    }

    /// `vouched` of a `WindowTree.checked` read: a kept node whose items failed to read (`lost`) has what is under it left
    /// out, which is uncertain too.
    static func vouched<Node>(_ read: (got: (node: TreeNode, children: [Node])?, failed: Bool, lost: Bool))
        -> (got: (node: TreeNode, children: [Node])?, uncertain: Bool) {
        let (got, uncertain) = vouched(read.got, failed: read.failed)
        return (got, uncertain || got != nil && read.lost)
    }

    /// Whether an element's role, subrole, title and description, read with an AX error somewhere in the read (`failed`),
    /// still decide whether it is a password control; without a role they never do, without an error they always do.
    static func vouched(role: String?, subrole: String?, title: String?, description: String?, failed: Bool) -> Bool {
        guard let role, !role.isEmpty else { return false }
        guard failed else { return true }
        // The error may have hidden a subrole, title or description that names one.
        return AXRules.isSecure(role: role, subrole: subrole, title: title, description: description)
            || subrole != nil && (!AXRules.isEditable(role: role, subrole: subrole) || title != nil && description != nil)
    }

    /// The reads of `reader` since it had `failures` failures had an AX error or a timeout, either of which may hide a
    /// password control.
    static func failed(_ reader: AXReader, since failures: Int) -> Bool { reader.failures > failures || reader.timedOut }

    /// What `walk` keeps of one element, `read` as `WindowTree.checked` reads it: the node `vouched` and `keeps` keep, with
    /// its `actions`, none when a read of it timed out (`timedOut`). Notes in `walked` what was left out and whether the
    /// element kept is the focus (`isFocus`).
    static func keep<Node>(_ element: Node, read: (Node) -> (got: (node: TreeNode, children: [Node])?, failed: Bool, lost: Bool),
                           bounds: CGRect?, actions: (Node) -> [String], timedOut: () -> Bool, isFocus: (Node) -> Bool,
                           into walked: inout Walked) -> (node: TreeNode, children: [Node])? {
        let (got, unsure) = vouched(read(element))
        walked.uncertain = walked.uncertain || unsure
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
    /// element once with its actions and its value as `values` says, password controls and elements wholly outside
    /// `bounds` left out with what is under them. A subtree that times out is left out; the walk goes on with a reader
    /// of its own until `deadline`.
    static func walk(_ window: AXUIElement, pid: Int32, bounds: CGRect?, focus: AXUIElement?, pointer: AXUIElement?,
                     values: TreeValues, limit: Float, deadline: Date, maxLines: Int, maxScalars: Int, text: TreeText,
                     cancelled: () -> Bool) -> Walked {
        var reader = AXReader(pid: pid, limit: limit, deadline: deadline)
        var walked = Walked(tree: TreeWalk()), visited: [CFHashCode: [AXUIElement]] = [:]
        let isFocus = { (element: AXUIElement) in focus.map { CFEqual($0, element) } ?? false }
        let tree = WindowTree.outline(window, read: { element -> (node: TreeNode, children: [AXUIElement])? in
            // Distinct elements may share a hash; only an equal one is a cycle.
            let hash = CFHash(element)
            if visited[hash, default: []].contains(where: { CFEqual($0, element) }) { return nil }
            visited[hash, default: []].append(element)
            let item = keep(element, read: { WindowTree.checked($0, reader, values: values) }, bounds: bounds,
                            actions: { actions(actionNames($0, reader)) }, timedOut: { reader.timedOut }, isFocus: isFocus,
                            into: &walked)
            if reader.timedOut { reader = AXReader(pid: pid, limit: limit, deadline: deadline) }
            return item
        }, focus: isFocus, pointer: { element in pointer.map { CFEqual($0, element) } ?? false },
           maxLines: maxLines, maxScalars: maxScalars, text: text, stop: {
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
        return ["target": target.json, "tree": (changed ?? walked.lines.map(\.text)).joined(separator: "\n"),
                "mode": changed == nil ? "full" : "diff", "lines": walked.lines.count, "truncated": truncated,
                "elements": elements(walked.nodes.map(\.node), in: target),
                "focused": JSON.optional(focused.map(String.init)), "pointer": JSON.optional(pointer.map(String.init))]
    }

    /// One entry per line that has a frame or an action, its frame in the window's coordinates; the line number is its id.
    static func elements(_ nodes: [TreeNode], in target: ControlTarget) -> [[String: Any]] {
        nodes.enumerated().compactMap { id, node in
            guard node.frame != nil || !node.actions.isEmpty else { return nil }
            var item: [String: Any] = ["element_id": String(id), "role": node.role, "native_role": node.role, "enabled": !node.disabled,
                                       "actions": node.actions]
            if let frame = node.frame { item["bounds"] = rectJSON(frame.offsetBy(dx: -target.bounds.minX, dy: -target.bounds.minY)) }
            return item
        }
    }

    /// Password controls and elements wholly outside the window's `bounds` are left out with what is under them.
    static func keeps(_ node: TreeNode, in bounds: CGRect?) -> Bool {
        guard !node.secure else { return false }
        guard let bounds, let frame = node.frame, !frame.isEmpty else { return true }
        return bounds.intersects(frame)
    }

    /// The protocol's actions of an element with these AX actions: `AXPress` when one of them presses it, and `AXShowMenu`.
    static func actions(_ names: [String]) -> [String] {
        var out: [String] = []
        if names.contains(where: pressActions.contains) { out.append(kAXPressAction) }
        if names.contains(kAXShowMenuAction) { out.append(kAXShowMenuAction) }
        return out
    }

    /// What `press` performs: the element's first action that presses it.
    static func pressAction(_ names: [String]) -> String? { names.first(where: pressActions.contains) }

    private static func actionNames(_ element: AXUIElement, _ reader: AXReader) -> [String] {
        guard !reader.expired else { return [] }
        var names: CFArray?
        guard reader.note(AXUIElementCopyActionNames(element, &names)) else { return [] }
        return (names as? [String]) ?? []
    }

    /// The line of `start` or of its nearest ancestor that has one.
    static func line<Node: Hashable>(of start: Node?, in ids: [Node: Int], parent: (Node) -> Node?) -> Int? {
        var node = start
        for _ in 0..<64 {
            guard let current = node else { return nil }
            if let id = ids[current] { return id }
            node = parent(current)
        }
        return nil
    }

    /// The point is on the window: the front normal window there is the target's. Windows above the normal level (menus,
    /// the Dock, her own) do not count.
    static func over(_ point: CGPoint, _ windows: [Windows.Window], target: ControlTarget) -> Bool {
        windows.first { $0.layer == 0 && $0.alpha > 0 && $0.bounds.contains(point) }?.id == target.windowId
    }

    /// The checks `control.act` makes on its params alone, before any AX call; nil when they pass.
    static func paramsProblem(_ params: [String: Any]) -> Outcome? {
        let action = params["action"] as? String ?? ""
        switch action {
        case "press":
            if params["element_id"] == nil { return .failure(code: "element_required", message: "press needs an element_id from the snapshot") }
        case "set_value", "type":
            if params["element_id"] == nil { return .failure(code: "element_required", message: "\(action) needs an element_id from the snapshot") }
            guard let text = params["text"] as? String, text.utf8.count <= C12Ops.Limits.controlActTextBytes else {
                return .failure(code: "invalid_text", message: "\(action) needs a text of at most \(C12Ops.Limits.controlActTextBytes) bytes")
            }
        case "insert_text":
            guard let text = params["text"] as? String, !text.isEmpty, text.utf8.count <= C12Ops.Limits.controlActTextBytes else {
                return .failure(code: "invalid_text", message: "insert_text needs a text of 1 to \(C12Ops.Limits.controlActTextBytes) bytes")
            }
        case "key":
            guard let key = params["key"] as? String else { return .failure(code: "invalid_key", message: "key needs a key name") }
            let modifiers = params["modifiers"] as? [String] ?? []
            guard Set(modifiers).count == modifiers.count else { return .failure(code: "invalid_key", message: "key names a modifier twice") }
            if let entry = ControlKeys.refusal(key, modifiers) {
                return .failure(code: "action_refused", message: "\((modifiers + [key]).joined(separator: "+")) is refused as \(entry): it acts outside the target window")
            }
        case "select":
            if params["element_id"] == nil { return .failure(code: "element_required", message: "select needs an element_id from the snapshot") }
            let byText = params["text"] != nil, byRange = params["start"] != nil || params["length"] != nil
            guard byText != byRange, byText ? (params["text"] as? String)?.isEmpty == false : params["start"] != nil && params["length"] != nil else {
                return .failure(code: "invalid_range", message: "select needs a non-empty text, or start and length")
            }
        case "drag":
            guard ["x", "y", "to_x", "to_y"].allSatisfy({ JSON.number(params[$0])?.isFinite == true }) else {
                return .failure(code: "invalid_point", message: "drag needs x, y, to_x and to_y in the window")
            }
        default:
            guard JSON.number(params["x"])?.isFinite == true, JSON.number(params["y"])?.isFinite == true else {
                return .failure(code: "invalid_point", message: "\(action) needs x and y in the window")
            }
            if action == "scroll" && JSON.int(params["delta_y"]) == nil { return .failure(code: "invalid_scroll", message: "scroll needs an integer delta_y") }
        }
        return nil
    }

    /// The snapshot's element after the checks `control.act` and `control.read` share: it exists, it is in the target's
    /// window, which has not moved, and it is no password field.
    private static func element(_ snapshot: ControlSnapshots.Snapshot, _ id: String, _ reader: AXReader)
        -> Result<(element: AXUIElement, window: AXUIElement), OutcomeError> {
        guard target(pid: snapshot.target.pid, windowId: snapshot.target.windowId) == snapshot.target else {
            return .failure(OutcomeError(outcome: .failure(code: "target_changed", message: "the window moved, changed or closed since the snapshot")))
        }
        guard let element = snapshot.elements[id] else { return .failure(OutcomeError(outcome: .failure(code: "element_gone", message: "the snapshot has no such element"))) }
        let failures = reader.failures
        let v = reader.attributes(element, [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                                            kAXWindowAttribute])
        let failed = Control.failed(reader, since: failures)
        guard let role = v[0] as? String else {
            return .failure(OutcomeError(outcome: reader.timedOut ? timedOut : .failure(code: "element_gone", message: "the element no longer exists")))
        }
        guard let window = reader.window(matching: snapshot.target.bounds) else {
            return .failure(OutcomeError(outcome: reader.timedOut ? timedOut : .failure(code: "target_changed", message: "the window has no AX window now")))
        }
        guard inWindow(element, role: role, owner: v[4], window) else { return .failure(OutcomeError(outcome: .failure(code: "target_changed", message: "the element left the snapshot's window"))) }
        guard !AXRules.isSecure(role: role, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String),
              vouched(role: role, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String, failed: failed) else {
            return .failure(OutcomeError(outcome: .failure(code: "secure_element", message: "the element is a password field")))
        }
        return .success((element, window))
    }

    /// `element`, whose role and AXWindow are `role` and `owner`, is `window` or in it.
    private static func inWindow(_ element: AXUIElement, role: String?, owner: CFTypeRef?, _ window: AXUIElement) -> Bool {
        if role == "AXWindow" { return CFEqual(element, window) }
        guard let owner, CFGetTypeID(owner) == AXUIElementGetTypeID() else { return false }
        return CFEqual(owner, window)
    }

    static func act(_ params: [String: Any], _ request: Request) -> Outcome {
        if let problem = paramsProblem(params) { return problem }
        guard AX.trusted else { return AX.denied }
        acting.lock()
        defer { acting.unlock() }
        // The wait comes before the checks, so that the action goes out on what they saw.
        let wait = lastAction + actionGap - ProcessInfo.processInfo.systemUptime
        if wait > 0 && !flag(params, "streaming") { Thread.sleep(forTimeInterval: wait) }
        guard let snapshot = snapshots.find(params["snapshot_id"] as! String, now: now) else { return stale }
        guard !secureInputOn() else { return secureInput }
        let target = snapshot.target
        let reader = AXReader(pid: target.pid, limit: AX.text)
        var element: AXUIElement?
        let window: AXUIElement
        if let id = params["element_id"] as? String {
            switch self.element(snapshot, id, reader) {
            case let .failure(failure): return failure.outcome
            case let .success(found):
                element = found.element
                window = found.window
            }
        } else {
            guard self.target(pid: target.pid, windowId: target.windowId) == target else {
                return .failure(code: "target_changed", message: "the window moved, changed or closed since the snapshot")
            }
            guard let found = reader.window(matching: target.bounds) else {
                return reader.timedOut ? timedOut : .failure(code: "target_changed", message: "the window has no AX window now")
            }
            window = found
        }
        let action = params["action"] as! String
        if flag(params, "streaming") {
            guard Foreground.inFront(target, window) else {
                return .failure(code: "target_changed", message: "the shared window is no longer in front")
            }
            // macOS does not expose an arbitrary other process's NSTextInputClient. Respect visible candidates,
            // including those above our own layer. This read asks for neither titles nor composition text.
            let windows = Windows.onScreen(titles: false)
            if AXRules.choosingText(windows, pids: AXOps.inputMethodPids(windows), over: target.bounds) {
                return .failure(code: "composition_active", message: "finish choosing text in the input method first")
            }
        }
        switch action {
        case "press":
            let element = element!
            AXUIElementSetMessagingTimeout(element, 0.15)
            var names: CFArray?
            _ = AXUIElementCopyActionNames(element, &names)
            let name = pressAction((names as? [String]) ?? []) ?? kAXPressAction
            // A control that sends its action to the keyboard focus (a format bar's) does nothing in an app that is not active.
            if let refused = front(target, window, request, raise: !flag(params, "streaming"), clear: nil) { return refused }
            return perform(request) {
                guard AXUIElementPerformAction(element, name as CFString) == .success else {
                    return .failure(code: "action_refused", message: "the element did not take \(name)")
                }
                return .success(["effect": "unverifiable"])
            }
        case "set_value", "type":
            let element = element!
            let text = params["text"] as! String
            guard settable(element, kAXValueAttribute) else {
                return .failure(code: "action_refused", message: "the element's AXValue cannot be set")
            }
            let confirm = confirms(role: reader.string(element, kAXRoleAttribute), actions: actionNames(element, reader))
            if confirm, let refused = front(target, window, request, raise: !flag(params, "streaming"), clear: nil) { return refused }
            return perform(request) {
                // The app takes a confirmed value only from the box being edited, which is the one with the keyboard focus.
                if confirm && !focused(element, reader) {
                    AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                    guard focused(element, reader) else {
                        return .failure(code: "action_refused", message: "the combo box takes a value only with the keyboard focus, which AX cannot give it; click it first")
                    }
                }
                guard AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFString) == .success else {
                    return .failure(code: "action_refused", message: "the element did not take the text")
                }
                if confirm && AXUIElementPerformAction(element, kAXConfirmAction as CFString) != .success {
                    return .failure(code: "action_refused", message: "the element took the text but not AXConfirm")
                }
                return .success(["effect": reader.string(element, kAXValueAttribute) == text ? "confirmed" : "unverifiable"])
            }
        case "select":
            return select(element!, params, reader, request)
        case "key", "insert_text":
            return keyboard(action, element, params, target, window, reader, request)
        default:
            let ends = action == "drag" ? [("x", "y"), ("to_x", "to_y")] : [("x", "y")]
            var points: [CGPoint] = []
            for (x, y) in ends {
                let local = CGPoint(x: JSON.number(params[x])!, y: JSON.number(params[y])!)
                guard CGRect(origin: .zero, size: target.bounds.size).contains(local) else {
                    return .failure(code: "invalid_point", message: "the point is outside the window")
                }
                points.append(CGPoint(x: target.bounds.minX + local.x, y: target.bounds.minY + local.y))
            }
            if let refused = front(target, window, request, raise: !flag(params, "streaming"),
                                   clear: { points.allSatisfy { hits($0, target, window, reader) } }) { return refused }
            let windowId = target.windowId, origin = target.bounds.origin
            let events = action == "drag" ? ControlInput.drag(from: points[0], to: points[1], window: windowId, origin: origin)
                : ControlInput.events(action, at: points[0], deltaY: JSON.int(params["delta_y"]) ?? 0, window: windowId, origin: origin)
            guard let events else { return .failure(code: "internal", message: "the input events could not be made") }
            let gap = action == "drag" ? TimeInterval(C12Ops.Limits.controlActDragMs) / 1000 / TimeInterval(events.count - 1) : 0
            return perform(request) {
                guard ControlInput.post(events, to: target.pid, gap: gap, stop: action == "drag" ? request.cancelled : { false }) else {
                    return .failure(code: "cancelled", message: "the drag was cancelled part way; its button was let go where it was")
                }
                return .success(["effect": "unverifiable"])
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
        guard let start, let length else { return nil }
        let scalars = value.unicodeScalars
        guard start >= 0, length >= 0, start <= scalars.count, length <= scalars.count - start else { return nil }
        let from = scalars.index(scalars.startIndex, offsetBy: start), to = scalars.index(from, offsetBy: length)
        return NSRange(from..<to, in: value)
    }

    /// select: the element's AXSelectedTextRange set to the range, confirmed when it reads back the same. An element
    /// without a settable range or a text value is `unsupported_action`; no drag stands in for it.
    private static func select(_ element: AXUIElement, _ params: [String: Any], _ reader: AXReader, _ request: Request) -> Outcome {
        guard settable(element, kAXSelectedTextRangeAttribute), let value = reader.string(element, kAXValueAttribute) else {
            return .failure(code: "unsupported_action", message: "the element has no text whose selection can be set")
        }
        guard let range = textRange(value, start: JSON.int(params["start"]), length: JSON.int(params["length"]), text: params["text"] as? String)
        else { return .failure(code: "invalid_range", message: "the element's text has no such range") }
        var wanted = CFRange(location: range.location, length: range.length)
        guard let ax = AXValueCreate(.cfRange, &wanted) else { return .failure(code: "internal", message: "the range could not be made") }
        return perform(request) {
            guard AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, ax) == .success else {
                return .failure(code: "action_refused", message: "the element did not take the selection")
            }
            var now = CFRange()
            let back = reader.value(element, kAXSelectedTextRangeAttribute)
            let same = back.map { CFGetTypeID($0) == AXValueGetTypeID() && AXValueGetValue($0 as! AXValue, .cfRange, &now) } == true
                && now.location == wanted.location && now.length == wanted.length
            return .success(["effect": same ? "confirmed" : "unverifiable"])
        }
    }

    /// key, and insert_text: the text goes in as the AXSelectedText of the element (or of the focused element) when it
    /// can be set, which replaces the selection and touches no clipboard; else, as key, as events to the window brought
    /// in front, with its focus moved to the element first.
    private static func keyboard(_ action: String, _ element: AXUIElement?, _ params: [String: Any], _ target: ControlTarget,
                                 _ window: AXUIElement, _ reader: AXReader, _ request: Request) -> Outcome {
        let text = params["text"] as? String ?? ""
        let events = action == "key" ? ControlInput.key(params["key"] as! String, modifiers: params["modifiers"] as? [String] ?? [])
            : ControlInput.typing(text)
        guard let events else { return .failure(code: "internal", message: "the input events could not be made") }
        // An Electron editor's accessibility text area is a projection. Its selected-text setter
        // can return success without changing the document. Use the focused app's input events once.
        let app = NSRunningApplication(processIdentifier: target.pid)
        let projected = action == "insert_text" && AccessibilitySwitch.kind(bundleId: target.appId, bundleURL: app?.bundleURL) == .electron
        return keyboard(action, text, element, KeyboardSteps(
            focus: { focus(window, reader) },
            insertable: { !(projected && reader.string($0, kAXRoleAttribute) == kAXTextAreaRole)
                && settable($0, kAXSelectedTextAttribute) },
            insert: { insert(text, into: $0, reader, request) },
            forward: { front(target, window, request, raise: !flag(params, "streaming"), clear: nil) },
            moveFocus: { AXUIElementSetAttributeValue($0, kAXFocusedAttribute as CFString, kCFBooleanTrue) },
            focused: { reader.element(reader.app(), kAXFocusedUIElementAttribute) },
            parent: { reader.element($0, kAXParentAttribute) },
            secure: { element in
                let failures = reader.failures
                let v = reader.attributes(element, [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute])
                // An element that does not answer counts as one.
                return AXRules.isSecure(role: v[0] as? String, subrole: v[1] as? String, title: v[2] as? String,
                                        description: v[3] as? String)
                    || !vouched(role: v[0] as? String, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String,
                                failed: failed(reader, since: failures))
            },
            post: { postKeys(events, to: target.pid, inFront: { Foreground.inFront(target, window) }) }), request)
    }

    /// `events`, key downs and ups in pairs, posted to `pid` while `inFront` holds before each key; nil once all went.
    static func postKeys(_ events: [CGEvent], to pid: pid_t, inFront: () -> Bool) -> Outcome? {
        var posted = 0
        let all = inFront() && ControlInput.post(events, to: pid, stop: {
            posted += 1
            return posted % 2 == 0 && !inFront()
        })
        if all { return nil }
        return .failure(code: "target_changed", message: "the window left the front while typing; \(posted / 2) of \(events.count / 2) keys went out")
    }

    /// The AX steps of `keyboard`, over `Node` so that tests can take them on a made-up window.
    struct KeyboardSteps<Node> {
        /// The app's keyboard focus after the checks a key or typed text needs (`focus`).
        let focus: () -> Result<Node?, OutcomeError>
        /// The element's AXSelectedText can be set.
        let insertable: (Node) -> Bool
        /// The text goes in as the element's AXSelectedText.
        let insert: (Node) -> Outcome
        /// Nil once the target's window is in front (`front`).
        let forward: () -> Outcome?
        let moveFocus: (Node) -> Void
        /// The app's keyboard focus as it is.
        let focused: () -> Node?
        let parent: (Node) -> Node?
        /// A password field.
        let secure: (Node) -> Bool
        /// Nil once all the events went (`postKeys`).
        let post: () -> Outcome?
    }

    static func keyboard<Node: Hashable>(_ action: String, _ text: String, _ element: Node?, _ steps: KeyboardSteps<Node>,
                                         _ request: Request) -> Outcome {
        if action == "insert_text", let element, steps.insertable(element) { return steps.insert(element) }
        switch steps.focus() {
        case let .failure(failure):
            // A focus in another window of the app gives way once the target's window is the key window.
            guard case .failure("foreground_required", _, _) = failure.outcome else { return failure.outcome }
        case let .success(focus):
            // A window behind may have no focus until it is in front.
            if action == "insert_text", element == nil, let focus, steps.insertable(focus) { return steps.insert(focus) }
        }
        if let refused = steps.forward() { return refused }
        switch steps.focus() {
        case let .failure(failure): return failure.outcome
        case let .success(focus):
            if action == "insert_text" && element == nil {
                guard let focus else { return .failure(code: "element_required", message: "insert_text needs an element_id or a focused control") }
                if steps.insertable(focus) { return steps.insert(focus) }
            }
        }
        // A typed line break is a Return key, which can send a form or a message.
        if action == "insert_text" && text.unicodeScalars.contains(where: { $0 == "\n" || $0 == "\r" }) {
            return .failure(code: "action_refused", message: "multi-line text goes in only as the field's value")
        }
        return perform(request) {
            if let element {
                steps.moveFocus(element)
                if let refused = landed(steps.focused(), in: element, parent: steps.parent, secure: steps.secure) { return refused }
            }
            guard !secureInputOn() else { return secureInput }
            if let stopped = steps.post() { return stopped }
            return .success(["effect": "unverifiable"])
        }
    }

    /// Nil when `focus`, where the keyboard focus went once moved to `element`, is `element` or inside it with no password
    /// field from it up to `element`; else why keys do not go there.
    private static func landed<Node: Hashable>(_ focus: Node?, in element: Node, parent: (Node) -> Node?, secure: (Node) -> Bool) -> Outcome? {
        var node = focus
        for _ in 0..<64 {
            guard let current = node else { break }
            if secure(current) { return .failure(code: "secure_element", message: "the keyboard focus went to a password field") }
            if current == element { return nil }
            node = parent(current)
        }
        return .failure(code: "action_refused", message: "the element did not take the keyboard focus")
    }

    /// The app's keyboard focus is `element` or inside it.
    private static func focused(_ element: AXUIElement, _ reader: AXReader) -> Bool {
        let focus = reader.element(reader.app(), kAXFocusedUIElementAttribute)
        return line(of: focus, in: [element: 0], parent: { reader.element($0, kAXParentAttribute) }) != nil
    }

    /// Whether `type` and `set_value` confirm the value they set: a combo box takes a value only once confirmed, as by
    /// return; a text field is never confirmed, since its confirmation may submit a form.
    static func confirms(role: String?, actions: [String]) -> Bool {
        role == kAXComboBoxRole && actions.contains(kAXConfirmAction)
    }

    /// nil once the target's AX window `window` is the key window of the app in front, brought there if need be and `raise`
    /// allows, and `clear` (that nothing covers the action's points) holds; else why the action does not go.
    static func front(_ target: ControlTarget, _ window: AXUIElement, _ request: Request, raise: Bool, clear: (() -> Bool)?) -> Outcome? {
        guard !request.cancelled() else { return cancelledOutcome }
        let there = raise ? Foreground.bring(target, window, request, clear: clear ?? { true })
            : Foreground.inFront(target, window) && (clear?() ?? true)
        if there { return nil }
        if request.cancelled() { return cancelledOutcome }
        return clear != nil && Foreground.inFront(target, window) ? .failure(code: "occluded_target", message: "another window or element is at that point")
            : .failure(code: "foreground_required", message: "the target window did not come to the front")
    }

    private static func settable(_ element: AXUIElement, _ attribute: String) -> Bool {
        var settable = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success && settable.boolValue
    }

    static func inserting(_ text: String, in value: String?, at range: CFRange) -> String? {
        guard let value, range.location >= 0, range.length >= 0, range.location <= value.utf16.count,
              range.length <= value.utf16.count - range.location,
              let selection = Range(NSRange(location: range.location, length: range.length), in: value) else { return nil }
        return value.replacingCharacters(in: selection, with: text)
    }

    private static func insert(_ text: String, into element: AXUIElement, _ reader: AXReader, _ request: Request) -> Outcome {
        var selection = CFRange()
        let range = reader.value(element, kAXSelectedTextRangeAttribute)
        let known = range.map { CFGetTypeID($0) == AXValueGetTypeID() && AXValueGetValue($0 as! AXValue, .cfRange, &selection) } == true
        let expected = known ? inserting(text, in: reader.string(element, kAXValueAttribute), at: selection) : nil
        return perform(request) {
            guard AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as CFString) == .success else {
                return .failure(code: "action_refused", message: "the element did not take the text")
            }
            // A successful setter is not a readback, and retransmitting text could insert it twice.
            let confirmed = expected != nil && reader.string(element, kAXValueAttribute) == expected
            return .success(["effect": confirmed ? "confirmed" : "unverifiable"])
        }
    }

    /// The app's keyboard focus after the checks a key or typed text needs: no password field, in the target's window;
    /// nil when nothing has it.
    private static func focus(_ window: AXUIElement, _ reader: AXReader) -> Result<AXUIElement?, OutcomeError> {
        let failures = reader.failures
        guard let focus = reader.element(reader.app(), kAXFocusedUIElementAttribute) else { return noFocus(reader, since: failures) }
        let v = reader.attributes(focus, [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXWindowAttribute])
        guard !AXRules.isSecure(role: v[0] as? String, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String),
              vouched(role: v[0] as? String, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String,
                      failed: failed(reader, since: failures)) else {
            return .failure(OutcomeError(outcome: .failure(code: "secure_element", message: "the keyboard focus is on a password field")))
        }
        guard inWindow(focus, role: v[0] as? String, owner: v[4], window) else {
            return .failure(OutcomeError(outcome: .failure(code: "foreground_required", message: "the keyboard focus is in another window")))
        }
        return .success(focus)
    }

    /// What `focus` answers when the read of the keyboard focus since `failures` gave none: an AX error may hide a focus,
    /// so only a read without one is no focus.
    static func noFocus(_ reader: AXReader, since failures: Int) -> Result<AXUIElement?, OutcomeError> {
        if reader.timedOut { return .failure(OutcomeError(outcome: timedOut)) }
        guard reader.failures == failures else {
            return .failure(OutcomeError(outcome: .failure(code: "action_refused", message: "the keyboard focus could not be read")))
        }
        return .success(nil)
    }

    /// The action goes out after every check, unless the request was cancelled by then (also after a raise committed it);
    /// once it goes, its answer is the action's own.
    static func perform(_ request: Request, _ action: () -> Outcome) -> Outcome {
        guard request.commit(), !request.cancelled() else { return cancelledOutcome }
        begin()
        return action()
    }

    /// An action goes out: every snapshot ends and the next action waits `actionGap`.
    private static func begin() {
        snapshots.invalidate()
        lastAction = ProcessInfo.processInfo.systemUptime
    }

    /// The element at `point` is the target's window or in it, and no password field.
    private static func hits(_ point: CGPoint, _ target: ControlTarget, _ window: AXUIElement, _ reader: AXReader) -> Bool {
        let system = AX.systemWide
        var hit: AXUIElement?
        var owner: pid_t = 0
        guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success, let hit,
              AXUIElementGetPid(hit, &owner) == .success, owner == target.pid else { return false }
        let failures = reader.failures
        let v = reader.attributes(hit, [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXWindowAttribute])
        let role = v[0] as? String
        guard !AXRules.isSecure(role: role, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String),
              vouched(role: role, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String,
                      failed: failed(reader, since: failures)) else { return false }
        return inWindow(hit, role: role, owner: v[4], window)
    }

    static func read(_ params: [String: Any], cancelled: @escaping () -> Bool) -> Outcome {
        guard let snapshot = snapshots.find(params["snapshot_id"] as! String, now: now) else { return stale }
        guard !secureInputOn() else { return secureInput }
        let reader = AXReader(pid: snapshot.target.pid, limit: AX.text)
        switch element(snapshot, params["element_id"] as! String, reader) {
        case let .failure(failure):
            return failure.outcome
        case let .success((element, _)):
            guard !cancelled() else { return cancelledOutcome }
            let v = reader.attributes(element, [kAXValueAttribute, kAXTitleAttribute])
            if reader.timedOut { return timedOut }
            return .success(["value": JSON.optional(WindowTree.valueText(v[0])), "title": JSON.optional(v[1] as? String)])
        }
    }
}
