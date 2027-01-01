import AppKit

// The replay's own window for the control ops and ax.watch: a small panel that never takes focus, with a text field and
// a button that writes "pressed" into it, and a password field. Its app tells AX that the field has the focus and the
// panel is the focused window, without taking the keyboard. Prints "<pid> <window number>" once it is on screen; stdin
// lines: "move" moves it 40 points and prints "moved"; "title <text>" retitles the panel, "value <text>" sets the field,
// "other" posts a value change of the button, "focus secret" or "focus field" tells AX that the password field or the
// field has the focus, "focus inner secret" or "focus inner field" that a text element whose AX parent is the password
// field or the field has it, and that a click on the empty strip above the button goes to that element, and "secret off"
// or "secret on" takes the password field out of the panel or puts it back, each
// printing "done"; "click <x> <y>" posts a move, press and release at that CG point without
// control.act's marker, as a person's from the HID state, puts the pointer back and prints "done"; "scroll <x> <y> <dy>" does
// the same with a move and a scroll by dy pixels; stdin closing ends it.
// With the argument "hidden" the panel is never on screen; AX still reads it. With the argument "raised" the panel shows
// at the pop-up menu level. With the argument "cover" it shows, in place of the panel, a transparent window that lets
// clicks through over where the panel shows, a level above that, and prints that window's number.
final class Presser: NSObject {
    let field: NSTextField

    init(_ field: NSTextField) { self.field = field }

    @objc func press(_ sender: Any?) { field.stringValue = "pressed" }
}

let app = NSApplication.shared
// Not .accessory: launched from the front app's process tree, an agent app with a window on screen becomes the front app.
app.setActivationPolicy(.prohibited)
let corner = NSScreen.main.map { $0.visibleFrame.origin } ?? .zero
let panel = NSPanel(contentRect: NSRect(x: corner.x + 20, y: corner.y + 20, width: 220, height: 90),
                    styleMask: [.titled, .nonactivatingPanel], backing: .buffered, defer: false)
panel.title = "c12 replay"
panel.hidesOnDeactivate = false
panel.isReleasedWhenClosed = false
// A click off its fields leaves the keyboard with the app that has it.
panel.becomesKeyOnlyIfNeeded = true
// Above resident desktop overlays, so the replay's clicks land only on its own windows; control ops act on layer 0 only.
if CommandLine.arguments.dropFirst().first == "raised" { panel.level = .popUpMenu }
let field = NSTextField(frame: NSRect(x: 10, y: 50, width: 200, height: 24))
field.stringValue = "c12 replay"
let secret = NSSecureTextField(frame: NSRect(x: 120, y: 13, width: 90, height: 24))
secret.stringValue = "c12-replay-secret"
let presser = Presser(field)
let button = NSButton(title: "Press", target: presser, action: #selector(Presser.press(_:)))
button.frame = NSRect(x: 10, y: 10, width: 100, height: 30)
panel.contentView?.addSubview(field)
panel.contentView?.addSubview(button)
panel.contentView?.addSubview(secret)
// As in apps whose password field holds its text in a child element: one in the password field, one in the field.
let inners: [String: (element: NSAccessibilityElement, parent: NSTextField)] = ["secret": secret, "field": field].mapValues { parent in
    let inner = NSAccessibilityElement()
    inner.setAccessibilityElement(true)
    inner.setAccessibilityRole(.textField)
    inner.setAccessibilityLabel("c12 inner")
    inner.setAccessibilityValue("c12-replay-inner")
    inner.setAccessibilityNumberOfCharacters(16)
    inner.setAccessibilitySelectedText("inner")
    inner.setAccessibilitySelectedTextRange(NSRange(location: 11, length: 5))
    inner.setAccessibilityParent(parent.cell)
    return (inner, parent)
}

/// An empty strip whose AX hit test answers the inner element focused last.
final class Spot: NSView {
    var hit: NSAccessibilityElement?

    override func accessibilityHitTest(_ point: NSPoint) -> Any? { hit ?? super.accessibilityHitTest(point) }
}

let spot = Spot(frame: NSRect(x: 10, y: 76, width: 90, height: 12))
panel.contentView?.addSubview(spot)
let cover = NSWindow(contentRect: panel.frame, styleMask: .borderless, backing: .buffered, defer: false)
cover.isOpaque = false
// Painted: the window server's hit test leaves out clear pixels anyway.
cover.backgroundColor = NSColor.black.withAlphaComponent(0.3)
cover.hasShadow = false
cover.ignoresMouseEvents = true
cover.level = NSWindow.Level(rawValue: NSWindow.Level.popUpMenu.rawValue + 1)
let shown = CommandLine.arguments.dropFirst().first == "cover" ? cover : panel
if CommandLine.arguments.dropFirst().first != "hidden" { shown.orderFrontRegardless() }
app.setAccessibilityApplicationFocusedUIElement(field.cell)
app.setAccessibilityFocusedWindow(panel)

func say(_ line: String) {
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
}

func post(_ types: [CGEventType], at point: CGPoint, scroll dy: Int32? = nil) {
    let back = CGEvent(source: nil)?.location
    let source = CGEventSource(stateID: .hidSystemState)
    func send(_ event: CGEvent?) {
        event?.post(tap: .cghidEventTap)
        usleep(30_000)
    }
    for type in types { send(CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left)) }
    // Made after the move: a scroll event takes the pointer's place as it is made.
    if let dy { send(CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 1, wheel1: dy, wheel2: 0, wheel3: 0)) }
    if let back { CGWarpMouseCursorPosition(back) }
}

DispatchQueue.main.async { say("\(getpid()) \(shown.windowNumber)") }
Thread {
    while let line = readLine() {
        let (command, text) = line.firstIndex(of: " ").map { (String(line[..<$0]), String(line[line.index(after: $0)...])) } ?? (line, "")
        DispatchQueue.main.async {
            switch command {
            case "move":
                panel.setFrameOrigin(NSPoint(x: panel.frame.minX + 40, y: panel.frame.minY))
                say("moved")
            case "title":
                panel.title = text
                NSAccessibility.post(element: panel, notification: .titleChanged)
                say("done")
            case "value":
                field.stringValue = text
                NSAccessibility.post(element: field.cell!, notification: .valueChanged)
                say("done")
            case "other":
                NSAccessibility.post(element: button.cell!, notification: .valueChanged)
                say("done")
            case "focus":
                if let inner = text.hasPrefix("inner ") ? inners[String(text.dropFirst(6))] : nil {
                    inner.element.setAccessibilityFrame(panel.convertToScreen(inner.parent.convert(inner.parent.bounds, to: nil)))
                    spot.hit = inner.element
                    app.setAccessibilityApplicationFocusedUIElement(inner.element)
                } else {
                    app.setAccessibilityApplicationFocusedUIElement(text == "secret" ? secret.cell : field.cell)
                }
                say("done")
            case "secret":
                if text == "off" { secret.removeFromSuperview() } else { panel.contentView?.addSubview(secret) }
                say("done")
            case "click":
                let xy = text.split(separator: " ").compactMap { Double($0) }
                if xy.count == 2 { post([.mouseMoved, .leftMouseDown, .leftMouseUp], at: CGPoint(x: xy[0], y: xy[1])) }
                say("done")
            case "scroll":
                let to = text.split(separator: " ").compactMap { Double($0) }
                if to.count == 3 { post([.mouseMoved], at: CGPoint(x: to[0], y: to[1]), scroll: Int32(to[2])) }
                say("done")
            default:
                break
            }
        }
    }
    exit(0)
}.start()
app.run()
