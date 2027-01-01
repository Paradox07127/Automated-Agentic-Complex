import AppKit
import Carbon

/// `control.input`: one step of the mouse or the keyboard in CG global points, posted to the whole session as a person's
/// input is, each event marked so that `input.watch` skips it.
enum DirectInput {
    enum Step {
        case click(CGPoint, CGMouseButton, count: Int, modifiers: [String])
        case move(CGPoint)
        case drag([CGPoint], modifiers: [String])
        case scroll(CGPoint, dx: Int32, dy: Int32)
        case key(String, modifiers: [String], count: Int)
        case text(String)
    }

    struct Snapped {
        let point: CGPoint
        let role: String
        let label: String?
    }

    private static let cancelled = Outcome.failure(code: "cancelled", message: "the step was cancelled; what it held down was let go")
    private static let unmade = Outcome.failure(code: "action_refused", message: "the system did not make all of the input")
    /// Between two events: some apps lose or swap events posted back to back. A typed character's need less than Shift and Return.
    private static let gap: TimeInterval = 0.004, typedGap: TimeInterval = 0.002
    /// For an app to see the pointer arrive before the press.
    private static let hover: TimeInterval = 0.012
    /// From a click's down to its up: Dock items and menus ignore a press of no length.
    private static let press: TimeInterval = 0.035
    /// How long a drag holds at its start and its end: apps take up a drag, and find what it is over, on their own time.
    private static let hold: TimeInterval = 0.08
    /// The most characters typed into a plain field; longer text is pasted.
    private static let typedMost = 20
    /// How long the app may take to begin reading what is pasted, and to finish then.
    private static let pasteWait: TimeInterval = 1, pasteRest: TimeInterval = 0.05
    /// The most of `pasteWait` left once the step is stopped: a helper that ends waits 0.9 s for the clipboard to be given back.
    private static let pasteStop: TimeInterval = 0.5

    /// After a press or a key, how long the field it opens may take to get the keyboard: text sent to Finder before its name field
    /// opens becomes a file.
    private static let fieldWait: TimeInterval = 0.7
    /// When the last step but typing went out. Under `Control.acting`.
    private static var opened = Date.distantPast

    // MARK: The step

    /// What ops.json's shape cannot say, checked here once.
    static func step(_ s: [String: Any]) throws(Outcome) -> Step {
        let kind = s["kind"] as! String, modifiers = s["modifiers"] as? [String] ?? [], count = JSON.int(s["count"]) ?? 1
        func lacks(_ what: String) -> Outcome { .failure(code: "bad_request", message: "\(kind) needs \(what)") }
        func at() throws(Outcome) -> CGPoint {
            guard let x = JSON.number(s["x"]), let y = JSON.number(s["y"]) else { throw lacks("x and y") }
            return CGPoint(x: x, y: y)
        }
        switch kind {
        case "click":
            guard count <= 3 else { throw lacks("a count of 1 to 3") }
            let buttons: [String: CGMouseButton] = ["right": .right, "middle": .center]
            return .click(try at(), buttons[s["button"] as? String ?? "left"] ?? .left, count: count, modifiers: modifiers)
        case "move": return .move(try at())
        case "drag":
            let points = s["points"] as? [[Any]] ?? []
            guard points.count >= 2, points.allSatisfy({ $0.count == 2 }) else { throw lacks("points, at least two [x, y]") }
            return .drag(points.map { CGPoint(x: JSON.number($0[0])!, y: JSON.number($0[1])!) }, modifiers: modifiers)
        case "scroll":
            func turn(_ key: String) -> Int32 { Int32(max(-10_000, min(10_000, JSON.number(s[key]) ?? 0))) }
            return .scroll(try at(), dx: turn("dx"), dy: turn("dy"))
        case "key":
            guard let key = s["key"] as? String else { throw lacks("a key name") }
            return .key(key, modifiers: modifiers, count: count)
        default:
            guard let text = s["text"] as? String else { throw lacks("a text") }
            return .text(text)
        }
    }

    static func input(_ params: [String: Any], _ request: Request) throws(Outcome) -> Outcome {
        let step = try step(params["step"] as! [String: Any])
        guard AX.trusted else { throw AX.denied }
        return try run(step, own: pidsParam(params["own_pids"]), request)
    }

    /// Not on the main thread, which it asks.
    static func run(_ step: Step, own: Set<Int32>, _ request: Request) throws(Outcome) -> Outcome {
        Control.acting.lock()
        defer { Control.acting.unlock() }
        var snapped: Snapped?, scrolled: Int?
        let hand: Hand
        defer { if case .text = step {} else { opened = Date() } }
        switch step {
        case let .click(point, button, count, modifiers):
            let (window, past) = try target(point, own: own)
            snapped = window.flatMap { aim(point, pid: $0.pid) }
            // The middle may lie under another window than the one checked.
            if let middle = snapped, case let there = taker(middle.point, own: own), there.window?.id != window?.id || there.covered != (past != nil) { snapped = nil }
            hand = try Hand(request, past: past)
            defer { hand.letGo(modifiers) }
            try hand.click(snapped?.point ?? point, button, count, flags(modifiers))
        case let .move(point):
            hand = try Hand(request)
            try hand.move(point)
            // A countdown may begin here, and the user's first move stops it.
            DispatchQueue.main.async { InputWatch.reportNextMove() }
        case let .drag(points, modifiers):
            hand = try Hand(request, past: try target(points[0], own: own).past)
            defer { hand.letGo(modifiers) }
            try hand.drag(points, flags(modifiers))
        case let .scroll(point, dx, dy):
            let (window, past) = try target(point, own: own)
            scrolled = window?.id
            hand = try Hand(request, past: past)
            try hand.scroll(point, dx, dy)
        case let .key(key, modifiers, count):
            hand = try Hand(request)
            try hand.key(key, modifiers, count)
        case let .text(text):
            while Date().timeIntervalSince(opened) < fieldWait, focusTakesText() == false, !request.cancelled() { Thread.sleep(forTimeInterval: 0.02) }
            let typed = typable(text, layout: plainLayout, editable: { focusTakesText() == true }) || Control.secureInputOn() || focusClear() != true
            hand = try Hand(request)
            if typed { try hand.type(text) } else { try hand.paste(text) }
        }
        if hand.refused { throw unmade }
        var result: [String: Any] = ["at": hand.at, "snapped": snapped.map {
            ["x": Double($0.point.x), "y": Double($0.point.y), "role": $0.role, "label": JSON.optional($0.label)] as [String: Any]
        } ?? NSNull()]
        if let scrolled { result["window_id"] = scrolled }
        return .success(result)
    }

    static func flags(_ modifiers: [String]) -> CGEventFlags { CGEventFlags(modifiers.compactMap { ControlKeys.flags[$0] }) }

    // MARK: Where it goes

    /// The window server's own hit test: the window at a point, or with order -1 the one there under another. AppKit's
    /// (NSWindow.windowNumber(at:belowWindowWithWindowNumber:)) finds nothing without an NSApplication, which the unit tests have not.
    private typealias FindWindow = @convention(c) (_ connection: Int32, _ other: UInt32, _ order: Int32, _ options: Int32, UnsafePointer<CGPoint>,
                                                   UnsafeMutablePointer<CGPoint>, UnsafeMutablePointer<UInt32>, UnsafeMutablePointer<Int32>) -> Int32
    private typealias WindowTags = @convention(c) (_ connection: Int32, _ window: UInt32, UnsafeMutablePointer<UInt64>, _ bits: Int32) -> Int32
    private static let windowServer: (find: FindWindow, tags: WindowTags, connection: Int32)? = {
        let any = UnsafeMutableRawPointer(bitPattern: -2)
        guard let find = dlsym(any, "CGSFindWindowByGeometry"), let tags = dlsym(any, "CGSGetWindowTags"),
              let connection = dlsym(any, "CGSMainConnectionID") else { return nil }
        return (unsafeBitCast(find, to: FindWindow.self), unsafeBitCast(tags, to: WindowTags.self),
                unsafeBitCast(connection, to: (@convention(c) () -> Int32).self)())
    }()
    /// The tag of NSWindow.ignoresMouseEvents. The hit test answers with such a window where it has painted.
    private static let clickThrough: UInt64 = 1 << 9

    /// The window that takes a press at `point`, windows that let clicks through left out, past those of `own`, and whether
    /// one of those lies over it; nil when there is none or this system cannot say.
    static func taker(_ point: CGPoint, own: Set<Int32>) -> (window: Windows.Window?, covered: Bool) {
        guard let (find, tags, connection) = windowServer else { return (nil, false) }
        var point = point, inside = CGPoint.zero, id: UInt32 = 0, owner: Int32 = 0, covered = false
        while true {
            let above = id
            guard find(connection, above, above == 0 ? 1 : -1, 0, &point, &inside, &id, &owner) == 0, id > 0, id != above,
                  let window = Windows.numbered(Int(id)) else { return (nil, covered) }
            var tag: UInt64 = 0
            if own.contains(window.pid) { covered = true } else if tags(connection, id, &tag, 64) != 0 || tag & clickThrough == 0 { return (window, covered) }
        }
    }

    /// The window that takes a press at `point`, and the same as `past` when one of `own` lies over it.
    private static func target(_ point: CGPoint, own: Set<Int32>) throws(Outcome) -> (window: Windows.Window?, past: Windows.Window?) {
        let (window, covered) = taker(point, own: own)
        if covered, window == nil { throw .failure(code: "action_refused", message: "only this app's own window is at that point") }
        return (window, covered ? window : nil)
    }

    /// No links: one that breaks over two lines has its middle off its text.
    private static let pressable: Set<String> = [kAXButtonRole, kAXRadioButtonRole, kAXCheckBoxRole, kAXPopUpButtonRole, kAXMenuButtonRole,
                                                 kAXMenuItemRole, kAXMenuBarItemRole, kAXDisclosureTriangleRole, kAXDockItemRole]

    /// The middle of the small control of `pid` at `point`; nil when there is none or the app does not say in 60 ms. Asks
    /// the app, not the system-wide element, which answers with this app's own window where that lies on top.
    private static func aim(_ point: CGPoint, pid owner: Int32) -> Snapped? {
        // The menu bar is the window server's, its items the front app's.
        let pid = NSRunningApplication(processIdentifier: owner) == nil ? NSWorkspace.shared.frontmostApplication?.processIdentifier ?? owner : owner
        guard !AX.skipped(pid) else { return nil }
        let reader = AXReader(pid: pid, limit: 0.06, brief: true, deadline: Date().addingTimeInterval(0.06))
        guard let hit = reader.hit(point) else { return nil }
        let v = reader.attributes(hit, [kAXRoleAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXTitleAttribute, kAXDescriptionAttribute])
        return snap(point, role: v[0] as? String, frame: AXReader.rect(v[1], v[2]), label: AXRules.label([v[3] as? String, v[4] as? String]))
    }

    static func snap(_ point: CGPoint, role: String?, frame: CGRect?, label: String?) -> Snapped? {
        guard let role, pressable.contains(role), let frame, frame.width <= 400, frame.height <= 120, frame.contains(point) else { return nil }
        return Snapped(point: CGPoint(x: frame.midX, y: frame.midY), role: role, label: label.map { String($0.prefix(C12Ops.Limits.controlObserveTitleScalars)) })
    }

    // MARK: Text

    /// Whether `text` goes as keys: short plain ASCII on one line, where no input method would compose it. An input method
    /// has no part in a control that is no text field, such as Calculator's, whose digits and signs must be keys.
    static func typable(_ text: String, layout: Bool, editable: () -> Bool) -> Bool {
        guard text.count <= typedMost, text.unicodeScalars.allSatisfy({ (0x20...0x7E).contains($0.value) }) else { return false }
        return layout || (text.allSatisfy { "0123456789+-*/=.,()%^ ".contains($0) } && !editable())
    }

    /// The input source is a keyboard layout, not an input method.
    private static var plainLayout: Bool {
        DispatchQueue.main.sync {
            let source = TISCopyCurrentKeyboardInputSource().takeRetainedValue()
            guard let type = TISGetInputSourceProperty(source, kTISPropertyInputSourceType) else { return false }
            return CFEqual(Unmanaged<CFString>.fromOpaque(type).takeUnretainedValue(), kTISTypeKeyboardLayout)
        }
    }

    private static func focused() -> AXUIElement? { AXReader(pid: 0, limit: AX.probe).element(AX.systemWide, kAXFocusedUIElementAttribute) }

    /// Nil when what has the focus cannot be read. This and `focusClear` are the tests' switches.
    static var focusTakesText: () -> Bool? = {
        guard let id = focused().map({ AXReader(pid: 0, limit: AX.probe).identity($0).id }), id.role != nil else { return nil }
        return AXRules.isEditable(role: id.role, subrole: id.subrole)
    }

    /// Whether the focus is in no password field; nil when it cannot be read. Text passes the pasteboard only when it is true.
    static var focusClear: () -> Bool? = { Attention.clearFocus(focused()) }

    /// Items onto a cleared pasteboard; false when they did not go, as when another app wrote to it since. The tests' switch.
    static var put: (NSPasteboard, [NSPasteboardItem]) -> Bool = { $0.writeObjects($1) }

    private static func giveBack(_ kept: [NSPasteboardItem], to board: NSPasteboard) {
        board.clearContents()
        if !kept.isEmpty, !put(board, kept) { logFault("control.act", "the clipboard could not be given back") }
    }

    /// Text on the pasteboard that tells when an app reads it.
    private final class Pasted: NSObject, NSPasteboardItemDataProvider {
        let text: String
        let read = DispatchSemaphore(value: 0)

        init(_ text: String) { self.text = text }

        func pasteboard(_ pasteboard: NSPasteboard?, item: NSPasteboardItem, provideDataForType type: NSPasteboard.PasteboardType) {
            item.setString(text, forType: type)
            read.signal()
        }
    }

    // MARK: The events

    /// Posts one step's events. Its commit is made: from then on a cancel stops at the next event, and what is held down is let go.
    private final class Hand {
        private let request: Request
        /// The window under one of this app's own: it gets the events through its process, which leaves the pointer where it is.
        private let past: Windows.Window?
        private let source = CGEventSource(stateID: .privateState)
        private(set) var at = Date().timeIntervalSince1970
        /// An event could not be made.
        private(set) var refused = false

        init(_ request: Request, past: Windows.Window? = nil) throws(Outcome) {
            guard request.commit(), !request.cancelled() else { throw .cancelled }
            (self.request, self.past) = (request, past)
            // The user's own mouse and keys go on beside these events.
            source?.localEventsSuppressionInterval = 0
        }

        /// Without the cancel check: for what lets go.
        private func send(_ event: CGEvent?, rest: TimeInterval = gap) {
            guard let made = past.map({ ControlInput.aimed([event], at: $0.id, origin: $0.bounds.origin) }) ?? ControlInput.marked([event]) else {
                refused = true
                return
            }
            for event in made { ControlInput.send(event, to: past?.pid) }
            at = Date().timeIntervalSince1970
            Thread.sleep(forTimeInterval: rest)
        }

        private func post(_ event: CGEvent?, rest: TimeInterval = gap) throws(Outcome) {
            if request.cancelled() { throw cancelled }
            send(event, rest: rest)
            if refused { throw unmade }
        }

        private func mouse(_ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton = .left, click: Int = 0, _ flags: CGEventFlags = []) -> CGEvent? {
            let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button)
            event?.setIntegerValueField(.mouseEventClickState, value: Int64(click))
            event?.flags = flags
            return event
        }

        func move(_ point: CGPoint, _ flags: CGEventFlags = []) throws(Outcome) {
            try post(mouse(.mouseMoved, point, .left, flags), rest: hover)
        }

        func click(_ point: CGPoint, _ button: CGMouseButton, _ count: Int, _ flags: CGEventFlags) throws(Outcome) {
            let (down, up): (CGEventType, CGEventType) = switch button {
            case .left: (.leftMouseDown, .leftMouseUp)
            case .right: (.rightMouseDown, .rightMouseUp)
            default: (.otherMouseDown, .otherMouseUp)
            }
            try move(point, flags)
            for click in 1...count {
                try post(mouse(down, point, button, click: click, flags), rest: press)
                send(mouse(up, point, button, click: click, flags))
            }
            if let past, button == .left { follow(past) }
        }

        /// A press sent through its process leaves the app behind, where a person's brings it to the front with the window.
        private func follow(_ window: Windows.Window) {
            guard !ControlInput.record, NSWorkspace.shared.frontmostApplication?.processIdentifier != window.pid else { return }
            let reader = AXReader(pid: window.pid, limit: AX.probe, brief: true)
            let pressed = reader.window(matching: window.bounds)
            // The user may have gone on elsewhere meanwhile.
            if request.cancelled() { return }
            if let pressed { AXUIElementPerformAction(pressed, kAXRaiseAction as CFString) }
            AXUIElementSetAttributeValue(reader.app(), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }

        func drag(_ points: [CGPoint], _ flags: CGEventFlags) throws(Outcome) {
            var last = points[0]
            try move(last, flags)
            try post(mouse(.leftMouseDown, last, click: 1, flags), rest: hold)
            defer { send(mouse(.leftMouseUp, last, click: 1, flags)) }
            for point in DirectInput.path(points) {
                try post(mouse(.leftMouseDragged, point, click: 1, flags), rest: 0.008)
                last = point
            }
            Thread.sleep(forTimeInterval: hold)
        }

        func scroll(_ point: CGPoint, _ dx: Int32, _ dy: Int32) throws(Outcome) {
            try move(point)
            let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)
            event?.location = point
            try post(event)
        }

        private func key(_ code: Int, down: Bool, _ flags: CGEventFlags) -> CGEvent? {
            let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down)
            // The arrow and function keys keep the flags that say so, which the system's own shortcuts ask for.
            event?.flags = (event?.flags ?? []).subtracting([.maskCommand, .maskControl, .maskAlternate, .maskShift]).union(flags)
            return event
        }

        private static let codes = ["cmd": kVK_Command, "ctrl": kVK_Control, "alt": kVK_Option, "shift": kVK_Shift]

        /// The system takes a modifier marked on a mouse event for held until told otherwise, also for the user's own keys.
        func letGo(_ modifiers: [String]) {
            for modifier in modifiers.reversed() { send(key(Self.codes[modifier]!, down: false, [])) }
        }

        func key(_ key: String, _ modifiers: [String], _ count: Int) throws(Outcome) {
            var held: [String] = []
            defer {
                while let modifier = held.popLast() { send(self.key(Self.codes[modifier]!, down: false, flags(held))) }
            }
            for modifier in modifiers {
                try post(self.key(Self.codes[modifier]!, down: true, flags(held + [modifier])))
                held.append(modifier)
            }
            for _ in 0..<count {
                try post(self.key(ControlKeys.codes[key]!, down: true, flags(held)))
                send(self.key(ControlKeys.codes[key]!, down: false, flags(held)))
            }
        }

        /// A line break as Shift and Return, which sends no message.
        func type(_ text: String) throws(Outcome) {
            for (n, line) in text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).enumerated() {
                if n > 0 { try key("return", ["shift"], 1) }
                guard let events = ControlInput.typed(line, 1) else { throw unmade }
                for (k, event) in events.enumerated() {
                    if k % 2 == 0 { try post(event, rest: typedGap) } else { send(event, rest: typedGap) }
                }
            }
        }

        /// The app pastes `text`, line breaks as they are, so that no Return goes out that may send it; then the pasteboard has
        /// what it had, unless something new was copied meanwhile. What cannot be kept is left there, and `text` typed, as when
        /// it does not get onto the pasteboard.
        func paste(_ text: String) throws(Outcome) {
            let pasted = Pasted(text)
            let taken: (board: NSPasteboard, kept: [NSPasteboardItem], count: Int)? = DispatchQueue.main.sync {
                let board = Clipboard.pasteboardName.map { NSPasteboard(name: NSPasteboard.Name($0)) } ?? .general
                let was = board.changeCount
                guard let items = board.pasteboardItems else { return nil }
                var kept: [NSPasteboardItem] = []
                for item in items {
                    let copy = NSPasteboardItem()
                    for type in item.types {
                        guard let data = item.data(forType: type), copy.setData(data, forType: type) else { return nil }
                    }
                    guard !copy.types.isEmpty else { return nil }
                    kept.append(copy)
                }
                guard board.changeCount == was else { return nil }
                let item = NSPasteboardItem()
                item.setDataProvider(pasted, forTypes: [.string])
                // Clipboard histories, clipboard.read among them, leave it out.
                item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
                let cleared = board.clearContents()
                guard put(board, [item]) else {
                    if board.changeCount == cleared { giveBack(kept, to: board) }
                    return nil
                }
                return (board, kept, board.changeCount)
            }
            guard let (board, kept, count) = taken else { return try type(text) }
            defer {
                DispatchQueue.main.sync {
                    if board.changeCount == count { giveBack(kept, to: board) }
                }
            }
            try key("v", ["cmd"], 1)
            let sent = at
            var until = Date().addingTimeInterval(pasteWait), stopped = false, read = false
            while !read, Date() < until {
                if !stopped, request.cancelled() {
                    stopped = true
                    until = min(until, Date().addingTimeInterval(pasteStop))
                }
                read = pasted.read.wait(timeout: .now() + 0.02) == .success
            }
            if read { Thread.sleep(forTimeInterval: pasteRest) }
            at = sent
        }
    }

    /// The points a drag passes after its first, 16 points apart, further on a long way so that they are 150 or so in all.
    static func path(_ points: [CGPoint]) -> [CGPoint] {
        let legs = zip(points, points.dropFirst()).map { ($0, $1, hypot($1.x - $0.x, $1.y - $0.y)) }
        let stride = max(16, legs.reduce(0) { $0 + $1.2 } / 150)
        return legs.flatMap { from, to, length -> [CGPoint] in
            let steps = max(1, Int((length / stride).rounded(.up)))
            return (1...steps).map { CGPoint(x: from.x + (to.x - from.x) * CGFloat($0) / CGFloat(steps), y: from.y + (to.y - from.y) * CGFloat($0) / CGFloat(steps)) }
        }
    }
}
