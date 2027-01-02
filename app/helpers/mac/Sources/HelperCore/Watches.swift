import AppKit
import ApplicationServices
import Carbon
import CoreGraphics

private final class Observers {
    private var tokens: [(NotificationCenter, NSObjectProtocol)] = []

    func add(_ center: NotificationCenter, _ name: Notification.Name, _ body: @escaping (Notification) -> Void) {
        tokens.append((center, center.addObserver(forName: name, object: nil, queue: .main, using: body)))
    }

    func removeAll() {
        for (center, token) in tokens { center.removeObserver(token) }
        tokens.removeAll()
    }
}

/// `workspace.watch`: the front app, the Space and the displays.
enum Workspace {
    static let state = WatchState()
    private static let observers = Observers()
    private static var started = 0
    /// The watch whose `screens` event is queued.
    private static var screensPending: Int?

    /// Main thread.
    static func watch(_ params: [String: Any]) -> Outcome {
        let enabled = flag(params, "enabled")
        // Turned on, it carries the front app at that moment.
        let answer = enabled ? ["watching": true, "front_pid": pidJSON(NSWorkspace.shared.frontmostApplication)] : ["watching": false]
        guard enabled != state.on else { return .success(answer) }
        if enabled {
            started = state.start()
            let center = NSWorkspace.shared.notificationCenter
            observers.add(center, NSWorkspace.didActivateApplicationNotification) { note in
                send("front_app", started, note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)
            }
            observers.add(center, NSWorkspace.activeSpaceDidChangeNotification) { _ in
                send("space", started, NSWorkspace.shared.frontmostApplication)
            }
            CGDisplayRegisterReconfigurationCallback(displayChanged, nil)
        } else {
            state.stop()
            observers.removeAll()
            CGDisplayRemoveReconfigurationCallback(displayChanged, nil)
        }
        return .success(answer)
    }

    private static func pidJSON(_ app: NSRunningApplication?) -> Any {
        JSON.optional(app.flatMap { $0.processIdentifier > 0 ? Int($0.processIdentifier) : nil })
    }

    private static func send(_ reason: String, _ generation: Int, _ app: NSRunningApplication?) {
        state.send("workspace.changed", ["reason": reason, "front_pid": pidJSON(app)], generation)
    }

    /// One event per reconfiguration, however many displays it touched.
    private static let displayChanged: CGDisplayReconfigurationCallBack = { _, flags, _ in
        let generation = started
        guard !flags.contains(.beginConfigurationFlag), screensPending != generation else { return }
        screensPending = generation
        DispatchQueue.main.async {
            if screensPending == generation { screensPending = nil }
            send("screens", generation, NSWorkspace.shared.frontmostApplication)
        }
    }
}

/// `presence.watch`: the lock, sleep and display notifications, sent as they come.
enum Presence {
    static let state = WatchState()
    private static let observers = Observers()

    /// Main thread.
    static func watch(_ params: [String: Any]) -> Outcome {
        let enabled = flag(params, "enabled")
        guard enabled != state.on else { return .success(["watching": enabled]) }
        if enabled {
            let generation = state.start()
            let workspace = NSWorkspace.shared.notificationCenter
            // com.apple.screenIsLocked/Unlocked are undocumented; the session notifications cover fast user switching.
            let edges: [(NotificationCenter, Notification.Name, String)] = [
                (workspace, NSWorkspace.sessionDidResignActiveNotification, "lock"),
                (workspace, NSWorkspace.sessionDidBecomeActiveNotification, "unlock"),
                (DistributedNotificationCenter.default(), Notification.Name("com.apple.screenIsLocked"), "lock"),
                (DistributedNotificationCenter.default(), Notification.Name("com.apple.screenIsUnlocked"), "unlock"),
                (workspace, NSWorkspace.willSleepNotification, "sleep"),
                (workspace, NSWorkspace.didWakeNotification, "wake"),
                (workspace, NSWorkspace.screensDidSleepNotification, "display_sleep"),
                (workspace, NSWorkspace.screensDidWakeNotification, "display_wake"),
            ]
            for (center, name, edge) in edges {
                observers.add(center, name) { _ in state.send("presence.edge", ["edge": edge], generation) }
            }
        } else {
            state.stop()
            observers.removeAll()
        }
        return .success(["watching": enabled])
    }
}

/// At most one key, scroll or move input.activity per 100 ms, and one more when a move's motion class changes; every mouse
/// press and release goes, so that the main process knows whether a button is down.
struct ActivityThrottle {
    static let interval: TimeInterval = 0.1
    private var last: [String: TimeInterval] = [:]

    mutating func allow(_ kind: String, at now: TimeInterval, changed: Bool = false) -> Bool {
        if kind == "mouse_down" || kind == "mouse_up" { return true }
        if !changed, let then = last[kind], now - then < Self.interval - 1e-9 { return false }
        last[kind] = now
        return true
    }
}

/// Summarize only the current gesture, before throttling. A fast first move or a drag
/// must not be mistaken for a nudge. No cursor position or direction is retained.
struct PointerMotion {
    private var previous = -TimeInterval.infinity
    private var began: TimeInterval = 0
    private var distance = 0.0
    private var lastClass: String?

    mutating func change(at now: TimeInterval, dx: Double, dy: Double, dragging: Bool) -> (motion: String, changed: Bool) {
        if now - previous >= 0.18 {
            began = now
            distance = 0
            lastClass = nil
        }
        previous = now
        distance += hypot(dx, dy)
        let sustained = now - began >= ActivityThrottle.interval || distance > 12 || lastClass == "drag" || lastClass == "continuous"
        let motion = dragging ? "drag" : sustained ? "continuous" : "nudge"
        defer { lastClass = motion }
        return (motion, motion != lastClass)
    }
}

/// `input.watch`: a listen-only event tap for the input kinds computer control watches and the mouse
/// releases. Movement uses relative deltas locally. A key's code is read only when Escape is asked for, to find
/// Escape presses. Only a button press carries a position, for desktop hit testing.
enum InputWatch {
    /// The marker `control.act` sets on the events it generates.
    static let marker: Int64 = 0x454E44464355
    /// An event of this helper: the marker is lost on the way from the HID tap, the process it came from is not.
    static func hers(_ event: CGEvent) -> Bool {
        event.getIntegerValueField(.eventSourceUserData) == marker || event.getIntegerValueField(.eventSourceUnixProcessID) == Int64(getpid())
    }
    static let state = WatchState()
    private static var tap = ListenTap()
    private static var started = 0
    private static var throttle = ActivityThrottle()
    private static var pointer = PointerMotion()
    /// The last enabling request's `own_pids`; nil without them, and then no event carries `own`.
    private static var own: Set<Int32>?
    private static var escape = false
    private static var pressesOnly = false
    /// The window and focus reads of `own` run here, off the main thread that runs the tap's callback, in the events' order.
    private static let reads = DispatchQueue(label: "ac-helper.input-watch")
    private static let buttons: [CGEventType] = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseUp, .rightMouseUp, .otherMouseUp]
    private static let others: [CGEventType] = [.keyDown, .scrollWheel, .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged]

    private static func kind(_ type: CGEventType) -> String {
        switch type {
        case .keyDown: return "key"
        case .scrollWheel: return "scroll"
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged: return "move"
        case .leftMouseUp, .rightMouseUp, .otherMouseUp: return "mouse_up"
        default: return "mouse_down"
        }
    }

    static func activityData(kind: String, motion: String?, own: Set<Int32>?, target: Int32?, escapeAt: TimeInterval? = nil) -> [String: Any] {
        var data: [String: Any] = ["kind": kind]
        if let motion { data["motion"] = motion }
        if let own { data["own"] = target.map(own.contains) ?? false }
        if let escapeAt {
            data["key"] = "escape"
            data["at"] = escapeAt
        }
        return data
    }

    static func escapePress(asked: Bool, type: CGEventType, key: () -> (code: Int64, autorepeat: Int64)) -> Bool {
        guard asked, type == .keyDown else { return false }
        let key = key()
        return key.code == kVK_Escape && key.autorepeat == 0
    }

    /// Two fingers put on a trackpad, or taken off it, are scroll events too.
    static func scrollsNothing(_ type: CGEventType, _ event: CGEvent) -> Bool {
        type == .scrollWheel && event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1) == 0
            && event.getIntegerValueField(.scrollWheelEventPointDeltaAxis2) == 0
    }

    /// Main thread; the tap's callback runs there too.
    static func watch(_ params: [String: Any]) throws(Outcome) -> Outcome {
        let enabled = flag(params, "enabled")
        if enabled { own = params["own_pids"].map(pidsParam) }
        // An enable that does not say keeps the Escape reports of the watch that runs.
        escape = enabled && (JSON.bool(params["escape"]) ?? (state.on && escape))
        let presses = flag(params, "presses_only")
        guard enabled != state.on || enabled && presses != pressesOnly else { return .success(["watching": enabled]) }
        tap.stop()
        guard enabled else {
            state.stop()
            return .success(["watching": false])
        }
        pressesOnly = presses
        // Annotated: only there does a mouse event name the window that takes it; before, that field is 0.
        do throws(Outcome) { try tap.start(.cgAnnotatedSessionEventTap, presses ? buttons : buttons + others, tapped) } catch {
            state.stop()
            throw error
        }
        // A watch that only changes its kinds goes on: a release still on `reads` must follow its press.
        if !state.on { started = state.start() }
        throttle = ActivityThrottle()
        pointer = PointerMotion()
        return .success(["watching": true])
    }

    /// The motion of a user's move that is reported, nil for one the throttle holds back. Main thread.
    static func reported(at now: TimeInterval, dx: Double, dy: Double, dragging: Bool) -> String? {
        let motion = pointer.change(at: now, dx: dx, dy: dy, dragging: dragging)
        return throttle.allow("move", at: now, changed: motion.changed) ? motion.motion : nil
    }

    /// The user's next move starts a gesture of its own, which is reported whatever went out before it. Main thread.
    static func reportNextMove() { pointer = PointerMotion() }

    private static let tapped: CGEventTapCallBack = { _, type, event, _ in
        guard !tap.reenable(type), !hers(event), !scrollsNothing(type, event) else { return Unmanaged.passUnretained(event) }
        let kind = kind(type), now = ProcessInfo.processInfo.systemUptime
        if escapePress(asked: escape, type: type, key: {
            (event.getIntegerValueField(.keyboardEventKeycode), event.getIntegerValueField(.keyboardEventAutorepeat))
        }) {
            send(kind, nil, event, escapeAt: now)
        } else if kind == "move" {
            if let motion = reported(at: now, dx: event.getDoubleValueField(.mouseEventDeltaX),
                                     dy: event.getDoubleValueField(.mouseEventDeltaY), dragging: type != .mouseMoved) {
                send(kind, motion, event)
            }
        } else if throttle.allow(kind, at: now) {
            send(kind, nil, event)
        }
        return Unmanaged.passUnretained(event)
    }

    /// Main thread. With own_pids the event waits for its target's reads on `reads`.
    private static func send(_ kind: String, _ motion: String?, _ event: CGEvent, escapeAt: TimeInterval? = nil) {
        // `reads` may use it while the main thread takes a new list.
        let generation = started, own = own
        // Stamp the press before the asynchronous window lookup, on the same uptime clock as the shell.
        let button = kind == "mouse_down" || kind == "mouse_up" ? event.getIntegerValueField(.mouseEventButtonNumber) : nil
        let press = kind == "mouse_down" ? (Double(event.timestamp) / 1e9, event.location) : nil
        func send(_ target: Int32?, scrolled: Int? = nil) {
            var data = activityData(kind: kind, motion: motion, own: own, target: target, escapeAt: escapeAt)
            if let button { data["button"] = button }
            if let (at, point) = press {
                data["at"] = at
                data["x"] = point.x
                data["y"] = point.y
            }
            if let scrolled { data["window_id"] = scrolled }
            state.send("input.activity", data, generation)
        }
        guard own != nil else { return send(nil) }
        let pid = Int32(truncatingIfNeeded: event.getIntegerValueField(.eventTargetUnixProcessID))
        let window = Int(event.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent)), location = event.location
        reads.async {
            guard state.live(generation) else { return }
            // The window fields of a scroll are 0.
            if kind == "scroll" {
                let window = DirectInput.taker(location, own: []).window
                return send(window?.pid, scrolled: window?.id)
            }
            // The window that takes a click leaves out click-through windows.
            send(kind == "key" ? pid > 0 ? pid : focusedApp() : window > 0 ? Windows.owner(window) : nil)
        }
    }

    /// The app with the keyboard focus: a non-activating panel's app while it has the focus, which is not the front app then.
    static func focusedApp() -> Int32? {
        AXReader(pid: 0, limit: AX.probe).element(AX.systemWide, kAXFocusedApplicationAttribute).flatMap(AX.pid)
    }
}

/// A listen-only event tap on the main run loop, which the input watches' callbacks run on.
struct ListenTap {
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?

    /// The Accessibility grant is checked first, since creating a tap without one can show the Input Monitoring prompt.
    mutating func start(_ location: CGEventTapLocation, _ types: [CGEventType], _ callback: CGEventTapCallBack) throws(Outcome) {
        guard AX.trusted else { throw AX.denied }
        let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
        guard let created = CGEvent.tapCreate(tap: location, place: .tailAppendEventTap, options: .listenOnly,
                                              eventsOfInterest: mask, callback: callback, userInfo: nil) else { throw AX.denied }
        tap = created
        source = CFMachPortCreateRunLoopSource(nil, created, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: created, enable: true)
    }

    mutating func stop() {
        if let tap {
            CGEvent.tapEnable(tap: tap, enable: false)
            // A disabled tap that stays valid keeps its port in the window server until the helper exits.
            CFMachPortInvalidate(tap)
        }
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        tap = nil
        source = nil
    }

    func reenable(_ type: CGEventType) -> Bool {
        guard type == .tapDisabledByTimeout || type == .tapDisabledByUserInput else { return false }
        if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
        return true
    }
}

/// `input.actions`: a listen-only event tap of its own for clicks, context-menu presses, shortcuts and
/// Return, each sent with the control it went to. It reads a click's position and a key press's modifiers and key code;
/// the character only of a shortcut, never of plain typing.
enum ActionWatch {
    struct KeyAction: Equatable {
        let kind: String
        let keys: String
    }

    static let state = WatchState()
    private static var tap = ListenTap()
    private static var started = 0
    /// The AX reads run here, off the main thread that runs the tap's callback, in the events' order.
    private static let reads = DispatchQueue(label: "ac-helper.input-actions")
    /// On `reads`. Repeated clicks on one control within 150 ms are one input.action.
    private static var lastClick: (key: String, at: TimeInterval)?
    private static let ancestors = AncestorCache<AXUIElement>()
    private static let types: [CGEventType] = [.leftMouseUp, .rightMouseDown, .keyDown]
    private static let named: [Int: String] = [
        36: "return", 76: "return", 48: "tab", 49: "space", 51: "delete", 53: "escape",
        117: "forward_delete", 123: "left", 124: "right", 125: "down", 126: "up",
        kVK_F1: "f1", kVK_F2: "f2", kVK_F3: "f3", kVK_F4: "f4", kVK_F5: "f5", kVK_F6: "f6", kVK_F7: "f7", kVK_F8: "f8",
        kVK_F9: "f9", kVK_F10: "f10", kVK_F11: "f11", kVK_F12: "f12", kVK_F13: "f13", kVK_F14: "f14",
        kVK_F15: "f15", kVK_F16: "f16", kVK_F17: "f17", kVK_F18: "f18", kVK_F19: "f19", kVK_F20: "f20",
    ]
    private static let modifiers: [(CGEventFlags, String)] = [(.maskControl, "ctrl"), (.maskAlternate, "alt"), (.maskShift, "shift"),
                                                             (.maskCommand, "cmd")]

    /// Scalars of a clicked static text's label (the timeline keeps 200 of a target field).
    private static let textLabel = 200

    /// A shortcut (with command, control or option) or a submit (Return or Enter without them); nil for every other key,
    /// whose character is not read. Option alone types a character: with it only a named key is a shortcut.
    static func keyAction(flags: CGEventFlags, keyCode: Int64, character: () -> String?) -> KeyAction? {
        let name = named[Int(keyCode)]
        guard flags.contains(.maskControl) || flags.contains(.maskAlternate) || flags.contains(.maskCommand) else {
            // Shift-Return is a line break in most message fields.
            return name == "return" && !flags.contains(.maskShift) ? KeyAction(kind: "submit", keys: "return") : nil
        }
        guard flags.contains(.maskControl) || flags.contains(.maskCommand) || name != nil else { return nil }
        let key = name ?? character().flatMap(printable) ?? "key\(keyCode)"
        return KeyAction(kind: "shortcut", keys: (modifiers.filter { flags.contains($0.0) }.map(\.1) + [key]).joined(separator: "+"))
    }

    private static func printable(_ text: String) -> String? {
        let lower = text.lowercased()
        return lower.isEmpty || lower.unicodeScalars.contains { $0.properties.generalCategory == .control || $0.properties.isWhitespace }
            ? nil : lower
    }

    private static func actionData(kind: String, pid: Int32, target: [String: Any]?, keys: String?) -> [String: Any] {
        var data: [String: Any] = ["kind": kind, "pid": Int(pid), "target": JSON.optional(target)]
        if let keys { data["keys"] = keys }
        return data
    }

    /// A non-activating panel can take the key, and focus can move before the queued read.
    static func keyTarget(_ event: CGEvent) -> Int32? {
        let pid = event.getIntegerValueField(.eventTargetUnixProcessID)
        return pid > 0 ? Int32(exactly: pid) : nil
    }

    /// Main thread; the tap's callback runs there too.
    static func watch(_ params: [String: Any]) throws(Outcome) -> Outcome {
        let enabled = flag(params, "enabled")
        guard enabled != state.on else { return .success(["watching": enabled]) }
        guard enabled else {
            state.stop()
            tap.stop()
            return .success(["watching": false])
        }
        try tap.start(.cgAnnotatedSessionEventTap, types, tapped)
        started = state.start()
        reads.async { lastClick = nil }
        return .success(["watching": true])
    }

    private static let tapped: CGEventTapCallBack = { _, type, event, _ in
        guard !tap.reenable(type), !InputWatch.hers(event) else {
            return Unmanaged.passUnretained(event)
        }
        let generation = started
        if type == .keyDown {
            let code = event.getIntegerValueField(.keyboardEventKeycode)
            guard event.getIntegerValueField(.keyboardEventAutorepeat) == 0 else { return Unmanaged.passUnretained(event) }
            guard let action = keyAction(flags: event.flags, keyCode: code, character: { plainCharacter(code) }),
                  let pid = keyTarget(event) else { return Unmanaged.passUnretained(event) }
            reads.async {
                guard state.live(generation) else { return }
                let focused = AX.skipped(pid) ? nil : AXReader(pid: pid, limit: AX.probe).focus()
                state.send("input.action", actionData(kind: action.kind, pid: pid, target: focused.flatMap { target($0, pid: pid) },
                                                      keys: action.keys), generation)
            }
        } else {
            let kind = type == .rightMouseDown ? "context_menu" : "click", point = event.location, now = ProcessInfo.processInfo.systemUptime
            reads.async {
                // The system-wide element answers for the window that took the click.
                var hit: AXUIElement?
                guard state.live(generation),
                      AXUIElementCopyElementAtPosition(AX.systemWide, Float(point.x), Float(point.y), &hit) == .success, let hit,
                      let pid = AX.pid(hit) else { return }
                if kind == "click" {
                    let key = "\(pid):\(CFHash(hit))"
                    if let lastClick, lastClick.key == key, now - lastClick.at < 0.15 - 1e-9 { return }
                    lastClick = (key, now)
                }
                state.send("input.action", actionData(kind: kind, pid: pid, target: target(hit, pid: pid), keys: nil), generation)
            }
        }
        return Unmanaged.passUnretained(event)
    }

    /// `element` as an `ax_element`, never with its value; nil when the app did not answer. Static text, which has no
    /// title, is labelled by its first `textLabel` characters.
    private static func target(_ element: AXUIElement, pid: Int32) -> [String: Any]? {
        guard !AX.skipped(pid) else { return nil }
        let reader = AXReader(pid: pid, limit: AX.probe)
        let (id, more) = reader.identity(element, [kAXPlaceholderValueAttribute])
        let secure = AXOps.secureOrUnder(element, id, reader, known: ancestors)
        let text = id.role == kAXStaticTextRole && !secure ? reader.string(element, kAXValueAttribute).map { WindowTree.cut($0, textLabel) } : nil
        let w = reader.element(element, kAXWindowAttribute).map { reader.attributes($0, [kAXTitleAttribute, kAXDocumentAttribute]) }
        let info = AXWatch.elementJSON(id, secure: secure, placeholder: AXRules.label([more[0] as? String, text]), key: String(CFHash(element)),
                                       window: (w?[0] as? String, AXRules.doc(w?[1] as? String)),
                                       valueLength: { AXWatch.length(element, reader) }, selected: nil, value: nil,
                                       secureInput: IsSecureEventInputEnabled())
        return reader.timedOut ? nil : info
    }

    /// The key's character on the current keyboard layout without modifiers.
    private static func plainCharacter(_ keyCode: Int64) -> String? {
        guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() else { return nil }
        defer { withExtendedLifetime(source) {} }  // it owns the bytes of `layout`
        guard let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData),
              let bytes = CFDataGetBytePtr(Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue()) else { return nil }
        let layout = UnsafeRawPointer(bytes).assumingMemoryBound(to: UCKeyboardLayout.self)
        var dead: UInt32 = 0, length = 0
        var chars = [UniChar](repeating: 0, count: 4)
        guard UCKeyTranslate(layout, UInt16(truncatingIfNeeded: keyCode), UInt16(kUCKeyActionDisplay), 0, UInt32(LMGetKbdType()),
                             OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, chars.count, &length, &chars) == noErr,
              length > 0 else { return nil }
        return String(utf16CodeUnits: chars, count: length)
    }
}

/// `ax.watch`: one AXObserver on one app. Each notification sends the focused element, with the
/// value's length, and its text only when asked.
enum AXWatch {
    private struct Subscription {
        let observer: AXObserver
        let pid: Int32
        var generation = 0
        let selected: Bool
        let value: Bool
        let geometry: Bool
        let ancestors = AncestorCache<AXUIElement>()
    }

    static let state = WatchState()
    /// Guards `current` and `geometryWindow`.
    private static let lock = NSLock()
    /// Held through a whole ax.watch, so that a stop or a second start waits for one under way.
    private static let replacing = NSLock()
    private static var current: Subscription?
    private static var geometryWindow: AXUIElement?
    /// Element reads run here, off the main thread that delivers the notifications, in their order.
    private static let reads = DispatchQueue(label: "ac-helper.ax-watch")
    private static let names: [String: [String]] = [
        "focus": [kAXFocusedUIElementChangedNotification],
        "window": [kAXFocusedWindowChangedNotification, kAXMainWindowChangedNotification],
        "title": [kAXTitleChangedNotification],
        "value": [kAXValueChangedNotification],
        "selection": [kAXSelectedTextChangedNotification],
        "geometry": [kAXMovedNotification, kAXResizedNotification],
    ]

    static func watch(_ params: [String: Any], _ request: Request) throws(Outcome) -> Outcome {
        replacing.lock()
        defer { replacing.unlock() }
        guard let asked = JSON.int(params["pid"]) else {
            guard request.commit() else { throw .cancelled }
            stop()
            return .success(["watching": false, "pid": NSNull()])
        }
        guard AX.trusted else { throw AX.denied }
        guard let pid = AX.livePid(asked) else { throw AX.gone }
        // The old subscription keeps sending until the new one passes the commit point.
        var created: AXObserver?
        let status = AXObserverCreate(pid, notified, &created)
        guard status == .success, let created else {
            throw status == .apiDisabled ? AX.denied
                : .failure(code: "internal", message: "AXObserverCreate failed with \(status.rawValue)")
        }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, AX.text)
        // Browsers are not switched: a full tree slows their heavy pages.
        AccessibilitySwitch.turnOn(pid, browsers: false)
        let wanted = Set(params["notifications"] as! [String])
        var subscribed: [String] = []
        for (kind, list) in names where wanted.contains(kind) && kind != "geometry" {
            let results = list.map { AXObserverAddNotification(created, app, $0 as CFString, nil) }
            if results.contains(.success) { subscribed.append(kind) }
        }
        var subscription = Subscription(observer: created, pid: pid, selected: flag(params, "read_selected_text"), value: flag(params, "read_value"),
                                        geometry: wanted.contains("geometry"))
        // The focus and the window as the watch starts; a change between this read and the commit sends no notification.
        let skipped = AX.skipped(pid)
        let element = skipped ? nil : focusedElement(subscription)
        let window = skipped ? nil : AXOps.focusedWindow(pid)
        // Its answer is sure to go now, and `answered` to open it; a cancel that came first drops the new observer only.
        guard request.commit() else { throw .cancelled }
        stop()
        subscription.generation = state.start()
        lock.withLock { current = subscription }
        if subscription.geometry && watchGeometry(subscription) { subscribed.append("geometry") }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .commonModes)
        return .success(["watching": true, "pid": Int(pid), "element": JSON.optional(element),
                         "window": JSON.optional(window.map(windowJSON)), "subscribed": subscribed.sorted()])
    }

    /// Also when a start's answer did not go: the page saw a failure, so the watch does not hold its events forever.
    static func stop() {
        state.stop()
        let old = lock.withLock { () -> Subscription? in
            defer { (current, geometryWindow) = (nil, nil) }
            return current
        }
        if let old { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(old.observer), .commonModes) }
    }

    private static func watchGeometry(_ subscription: Subscription) -> Bool {
        let reader = AXReader(pid: subscription.pid, limit: AX.probe)
        let window = reader.element(reader.app(), kAXFocusedWindowAttribute)
        let (live, old) = lock.withLock { (current?.generation == subscription.generation, geometryWindow) }
        guard live else { return false }
        if let old, let window, CFEqual(old, window) { return true }
        // Without `lock`, which `notified` takes on the main thread: each call waits for the app.
        let events = names["geometry"]!
        if let old {
            for name in events { AXObserverRemoveNotification(subscription.observer, old, name as CFString) }
        }
        let results = window.map { window in events.map { AXObserverAddNotification(subscription.observer, window, $0 as CFString, nil) } }
        let watched = results?.contains(.success) == true
        return lock.withLock {
            guard current?.generation == subscription.generation else { return false }
            geometryWindow = watched ? window : nil
            return watched
        }
    }

    private static func windowJSON(_ window: (title: String?, doc: String?)) -> [String: Any] {
        ["title": JSON.optional(window.title), "doc": JSON.optional(window.doc)]
    }

    private static let notified: AXObserverCallback = { observer, source, name, _ in
        guard let current = lock.withLock({ current }), CFEqual(current.observer, observer),
              let kind = names.first(where: { $0.value.contains(name as String) })?.key else { return }
        // The element that sent it: the main process keeps value changes of the focused element only.
        let sourceKey = String(CFHash(source))
        reads.async {
            guard state.live(current.generation) else { return }
            if current.geometry && kind == "window" { _ = watchGeometry(current) }
            if kind == "focus" { current.ancestors.clear() }
            let skipped = AX.skipped(current.pid)
            var data: [String: Any] = ["pid": Int(current.pid), "notification": kind, "source_key": sourceKey,
                                       "element": JSON.optional(skipped || kind == "geometry" ? nil : focusedElement(current))]
            if kind == "window" || kind == "title" { data["window"] = JSON.optional(skipped ? nil : AXOps.focusedWindow(current.pid).map(windowJSON)) }
            state.send("ax.notification", data, current.generation)
        }
    }

    static func length(_ element: AXUIElement, _ reader: AXReader) -> Int? {
        (reader.value(element, kAXNumberOfCharactersAttribute) as? NSNumber)?.intValue
    }

    private static func focusedElement(_ subscription: Subscription) -> [String: Any]? {
        let reader = AXReader(pid: subscription.pid, limit: AX.text)
        guard let element = reader.focus() else { return nil }
        let (id, more) = reader.identity(element, [kAXPlaceholderValueAttribute])
        let secure = AXOps.secureOrUnder(element, id, reader, known: subscription.ancestors)
        let window = reader.element(element, kAXWindowAttribute) ?? reader.element(reader.app(), kAXFocusedWindowAttribute)
        let value = { () -> String? in
            if let count = length(element, reader) {
                if count == 0 { return "" }
                var range = CFRange(location: 0, length: count)
                if let text = reader.parameterized(element, kAXStringForRangeParameterizedAttribute, AXValueCreate(.cfRange, &range)!) as? String { return text }
            }
            return reader.string(element, kAXValueAttribute)
        }
        let info = elementJSON(id, secure: secure, placeholder: more[0] as? String, key: String(CFHash(element)),
                               window: (window.flatMap { reader.string($0, kAXTitleAttribute) },
                                        AXRules.doc(window.flatMap { reader.string($0, kAXDocumentAttribute) })),
                               valueLength: { length(element, reader) },
                               selected: subscription.selected ? { reader.string(element, kAXSelectedTextAttribute) } : nil,
                               value: subscription.value ? value : nil, secureInput: IsSecureEventInputEnabled())
        return reader.timedOut ? nil : info
    }

    /// An `ax_element`. One that may be a password control or in one (`secure`, `AXOps.secureOrUnder`) gives its roles, key and
    /// window only: none of the closures runs for it, and `value` is null when asked. While secure input is on, the
    /// selection and the value are null when asked and not read.
    static func elementJSON(_ id: Identity, secure: Bool, placeholder: String?, key: String, window: (title: String?, doc: String?),
                            valueLength: () -> Int?, selected: (() -> String?)?, value: (() -> String?)?, secureInput: Bool) -> [String: Any] {
        var info: [String: Any] = ["role": JSON.optional(id.role), "subrole": JSON.optional(id.subrole),
                                   "label": NSNull(), "value_length": NSNull(), "window_title": JSON.optional(window.title),
                                   "doc": JSON.optional(window.doc), "element_key": key]
        if secure {
            if value != nil { info["value"] = NSNull() }
            return info
        }
        info["label"] = JSON.optional(AXRules.label([id.title, id.description, placeholder]))
        info["value_length"] = JSON.optional(valueLength())
        if let selected { info["selected_text"] = secureInput ? NSNull() : JSON.optional(selected()) }
        if let value { info["value"] = secureInput ? NSNull() : JSON.optional(value()) }
        return info
    }
}
