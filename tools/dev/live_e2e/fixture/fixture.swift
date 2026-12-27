// The target window of a live end-to-end run: three named buttons, a notes field and a visible step "Step N of TOTAL".
// Usage: fixture <total steps> <ledger.jsonl>. Every press is appended to the ledger with its wall time; stdin takes
// `front`, `reset`, `poke`, `row`, `moving` and `dots` from the harness, stdout prints one JSON line per state change.
import AppKit

/// A coloured circle that accessibility does not list: only the picture tells where it is.
final class Dot: NSView {
    let color: NSColor, name: String, press: (String) -> Void
    init(_ name: String, _ color: NSColor, press: @escaping (String) -> Void) {
        self.name = name
        self.color = color
        self.press = press
        super.init(frame: NSRect(x: 0, y: 0, width: 56, height: 56))
        setAccessibilityElement(false)
    }
    required init?(coder: NSCoder) { nil }
    override func draw(_ dirtyRect: NSRect) {
        color.setFill()
        NSBezierPath(ovalIn: bounds).fill()
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { press(name) }
}

/// The area of the moving targets. It records a click that hits none of them.
final class Field: NSView {
    var missed: () -> Void = {}
    override func mouseDown(with event: NSEvent) { missed() }
}

final class Fixture: NSObject, NSApplicationDelegate {
    let total: Int
    let ledger: FileHandle
    var step = 1
    var window: NSWindow!
    let label = NSTextField(labelWithString: "")
    let notes = NSTextField(string: "")
    let field = Field()
    var row: NSStackView!
    /// "row": the buttons stand side by side. "moving": they are at new random places after every press. "dots": so are circles
    /// without a name, of which the blue one goes on.
    var layout = "row"

    init(total: Int, ledger: FileHandle) {
        self.total = total
        self.ledger = ledger
    }

    func record(_ event: String, _ extra: [String: Any] = [:]) {
        var line: [String: Any] = ["t": Date().timeIntervalSince1970, "event": event, "step": step]
        line.merge(extra) { $1 }
        guard let data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]) else { return }
        ledger.write(data + Data("\n".utf8))
        FileHandle.standardOutput.write(data + Data("\n".utf8))
    }

    func show() {
        label.stringValue = "Step \(step) of \(total)"
        if layout != "row" { scatter() }
    }

    /// Puts the targets of the layout at new places apart from each other, and the one to press away from where it was.
    func scatter() {
        let old = field.subviews.first?.frame
        field.subviews.forEach { $0.removeFromSuperview() }
        let views: [NSView] = layout == "dots"
            ? [("Next", NSColor.systemBlue), ("Back", .systemRed), ("Reset", .systemGreen)].map { Dot($0, $1) { [unowned self] in self.go($0) } }
            : ["Next", "Back", "Reset"].map(button)
        for view in views {
            let size = view.frame.size
            for _ in 0..<1000 {
                view.setFrameOrigin(NSPoint(x: .random(in: 0...(field.bounds.width - size.width)), y: .random(in: 0...(field.bounds.height - size.height))))
                let near = view.frame.insetBy(dx: -24, dy: -24)
                if !field.subviews.contains(where: { $0.frame.intersects(near) }) && !(view === views[0] && old?.intersects(near) == true) { break }
            }
            field.addSubview(view)
        }
    }

    func arrange(_ kind: String) {
        layout = kind
        row.isHidden = kind != "row"
        notes.isHidden = kind != "row"
        field.isHidden = kind == "row"
        window.setContentSize(kind == "row" ? NSSize(width: 560, height: 260) : NSSize(width: 860, height: 560))
        window.contentView?.layoutSubtreeIfNeeded()
        window.center()
        show()
        record("layout", ["kind": kind])
    }

    func button(_ title: String) -> NSButton {
        let button = NSButton(title: title, target: self, action: #selector(press(_:)))
        button.bezelStyle = .rounded
        button.font = .systemFont(ofSize: 18)
        button.sizeToFit()
        return button
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: 260),
                          styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Live E2E Fixture"
        window.isReleasedWhenClosed = false
        label.font = .systemFont(ofSize: 30, weight: .semibold)
        label.alignment = .center
        notes.placeholderString = "Notes"
        row = NSStackView(views: ["Back", "Next", "Reset"].map(button))
        row.spacing = 24
        field.isHidden = true
        field.missed = { [unowned self] in self.record("miss") }
        let column = NSStackView(views: [label, row, notes, field])
        column.orientation = .vertical
        column.spacing = 22
        column.edgeInsets = NSEdgeInsets(top: 30, left: 40, bottom: 30, right: 40)
        notes.widthAnchor.constraint(equalToConstant: 360).isActive = true
        field.widthAnchor.constraint(equalToConstant: 780).isActive = true
        field.heightAnchor.constraint(equalToConstant: 420).isActive = true
        window.contentView = column
        show()
        window.center()
        window.makeKeyAndOrderFront(nil)
        // No button starts focused: a stray key from the desktop's user must not press one.
        window.makeFirstResponder(nil)
        NSApp.activate(ignoringOtherApps: true)
        record("ready", ["pid": Int(ProcessInfo.processInfo.processIdentifier), "window": window.windowNumber])
        Thread.detachNewThread { self.commands() }
    }

    @objc func press(_ sender: NSButton) { go(sender.title) }

    func go(_ name: String) {
        switch name {
        case "Next": step = min(step + 1, total)
        case "Back": step = max(step - 1, 1)
        default: step = 1
        }
        let at = layout == "row" ? nil : field.subviews.first?.frame.origin
        show()
        record("press", ["button": name].merging(at.map { ["x": Int($0.x), "y": Int($0.y)] } ?? [:]) { $1 })
    }

    /// The user's own input as the helper's watch sees it (no control.act marker): the pointer moves to a blank corner
    /// of this window and clicks once there, only while this app is in front and this window owns that point.
    func poke() {
        let frame = window.frame, top = NSScreen.screens[0].frame.maxY
        let corner = NSPoint(x: frame.minX + 14, y: frame.minY + 14)
        let at = CGPoint(x: corner.x, y: top - corner.y)
        guard NSApp.isActive else { return record("poke_refused", ["check": "front"]) }
        guard NSWindow.windowNumber(at: corner, belowWindowWithWindowNumber: 0) == window.windowNumber else {
            return record("poke_refused", ["check": "point"])
        }
        let from = NSEvent.mouseLocation
        let source = CGEventSource(stateID: .hidSystemState)
        guard let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: at, mouseButton: .left) else {
            return record("poke_refused", ["failed": "move"])
        }
        guard let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: at, mouseButton: .left) else {
            return record("poke_refused", ["failed": "down"])
        }
        guard let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: at, mouseButton: .left) else {
            return record("poke_refused", ["failed": "up"])
        }
        move.setIntegerValueField(.mouseEventDeltaX, value: Int64(at.x - from.x))
        move.setIntegerValueField(.mouseEventDeltaY, value: Int64(at.y - (top - from.y)))
        for event in [move, down, up] { event.post(tap: .cghidEventTap) }
        record("poke")
    }

    func commands() {
        while let line = readLine() {
            DispatchQueue.main.async {
                switch line.trimmingCharacters(in: .whitespaces) {
                case "front":
                    self.window.makeKeyAndOrderFront(nil)
                    NSApp.activate(ignoringOtherApps: true)
                    self.record("front")
                case "reset":
                    self.step = 1
                    self.notes.stringValue = ""
                    self.show()
                    self.record("reset")
                case "poke":
                    self.poke()
                case "row", "moving", "dots":
                    self.arrange(line.trimmingCharacters(in: .whitespaces))
                default:
                    break
                }
            }
        }
        DispatchQueue.main.async { NSApp.terminate(nil) }
    }
}

let arguments = CommandLine.arguments
guard arguments.count == 3, let total = Int(arguments[1]), total > 0,
      FileManager.default.createFile(atPath: arguments[2], contents: nil),
      let ledger = FileHandle(forWritingAtPath: arguments[2]) else {
    FileHandle.standardError.write(Data("usage: fixture <total steps> <ledger.jsonl>\n".utf8))
    exit(2)
}
let app = NSApplication.shared
// No Dock icon or menu bar of its own; it can still be the front app with the key window.
app.setActivationPolicy(.accessory)
let fixture = Fixture(total: total, ledger: ledger)
app.delegate = fixture
app.run()
