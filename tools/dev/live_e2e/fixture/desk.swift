// The desktop side of life.py: starts apps of its own, places their windows and reads them back. The only input it posts is the mouse move of nudge.
//   desk watch                              one line {"t", "ours"} per keyboard or mouse event, ours when the helper made it; the first line has "idle"
//   desk launch <bundle> <file|-> [args]    a new instance of the app; {"pid"}
//   desk windows <pid>                      {"windows": [{id, title, frame}]}
//   desk place <pid> <window> <x> <y> <w> <h>   moves, sizes and brings the window to the front
//   desk close <pid> <window>               presses its close button
//   desk save <pid>                         presses the menu item whose shortcut is Command-S
//   desk select <pid> <window> <start> <length>  selects characters of the window's text
//   desk read <pid> <window>                {"title", "texts"}: every text of the window
//   desk nudge                              moves the mouse as slightly as a hand may
//   desk front                              {"pid", "bundle", "window"} of the front app and its focused window
//   desk apps                               {"apps": {pid: bundle}} of the apps with a Dock icon
import AppKit
import ApplicationServices

@_silgen_name("_AXUIElementGetWindow")
func windowNumber(_ element: AXUIElement, _ number: UnsafeMutablePointer<CGWindowID>) -> AXError

let marker: Int64 = 0x454E44464355  // InputWatch.marker in app/helpers/mac

func emit(_ value: Any) {
    FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) + Data("\n".utf8))
}

func fail(_ text: String) -> Never {
    FileHandle.standardError.write(Data((text + "\n").utf8))
    exit(1)
}

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func children(_ element: AXUIElement) -> [AXUIElement] { (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }

func number(_ window: AXUIElement) -> Int {
    var id: CGWindowID = 0
    return windowNumber(window, &id) == .success ? Int(id) : 0
}

func windows(_ pid: pid_t) -> [AXUIElement] {
    ((attribute(AXUIElementCreateApplication(pid), kAXWindowsAttribute) as? [AXUIElement]) ?? []).filter { number($0) != 0 }
}

func window(_ pid: pid_t, _ id: String) -> AXUIElement {
    guard let found = windows(pid).first(where: { String(number($0)) == id }) else { fail("no window \(id)") }
    return found
}

func frame(_ window: AXUIElement) -> [Double] {
    var origin = CGPoint.zero, size = CGSize.zero
    if let value = attribute(window, kAXPositionAttribute) { AXValueGetValue(value as! AXValue, .cgPoint, &origin) }
    if let value = attribute(window, kAXSizeAttribute) { AXValueGetValue(value as! AXValue, .cgSize, &size) }
    return [origin.x, origin.y, size.width, size.height]
}

func texts(_ element: AXUIElement, _ depth: Int = 0) -> [String] {
    guard depth < 20 else { return [] }
    var found: [String] = []
    for child in children(element) {
        found += [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute].compactMap { name in
            let value = attribute(child, name)
            return value as? String ?? (value as? NSAttributedString)?.string
        }.filter { !$0.isEmpty }
        found += texts(child, depth + 1)
    }
    return found
}

func first(_ element: AXUIElement, _ test: (AXUIElement) -> Bool) -> AXUIElement? {
    for child in children(element) {
        if test(child) { return child }
        if let found = first(child, test) { return found }
    }
    return nil
}

func press(_ element: AXUIElement) { emit(["pressed": AXUIElementPerformAction(element, kAXPressAction as CFString) == .success]) }

let arguments = Array(CommandLine.arguments.dropFirst())
let pid = arguments.count > 1 ? pid_t(arguments[1]) ?? 0 : 0
switch (arguments.first, arguments.count) {
case ("watch", 1):
    let kinds: [CGEventType] = [.keyDown, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown, .mouseMoved,
                                .leftMouseDragged, .rightMouseDragged, .scrollWheel]
    guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                                      eventsOfInterest: kinds.reduce(0) { $0 | 1 << $1.rawValue }, callback: { _, type, event, _ in
        if type != .tapDisabledByTimeout && type != .tapDisabledByUserInput {
            emit(["t": Date().timeIntervalSince1970, "ours": event.getIntegerValueField(.eventSourceUserData) == marker])
        }
        return nil
    }, userInfo: nil) else { fail("no event tap") }
    CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
    emit(["idle": CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: CGEventType(rawValue: ~0)!)])
    // The system switches a slow tap off; on again.
    Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in CGEvent.tapEnable(tap: tap, enable: true) }
    CFRunLoopRun()
case ("launch", 3...):
    guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: arguments[1]) else { fail("no app \(arguments[1])") }
    let options = NSWorkspace.OpenConfiguration()
    options.createsNewApplicationInstance = true
    options.addsToRecentItems = false
    options.arguments = Array(arguments.dropFirst(3))
    let done: @Sendable (NSRunningApplication?, Error?) -> Void = { running, error in
        guard let running else { fail("not launched: \(String(describing: error))") }
        emit(["pid": Int(running.processIdentifier)])
        exit(0)
    }
    if arguments[2] == "-" {
        NSWorkspace.shared.openApplication(at: app, configuration: options, completionHandler: done)
    } else {
        NSWorkspace.shared.open([URL(fileURLWithPath: arguments[2])], withApplicationAt: app, configuration: options, completionHandler: done)
    }
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 20))
    fail("launch timed out")
case ("windows", 2):
    emit(["windows": windows(pid).map { ["id": number($0), "title": attribute($0, kAXTitleAttribute) as? String ?? "", "frame": frame($0)] as [String: Any] }])
case ("place", 7):
    let target = window(pid, arguments[2]), box = arguments.dropFirst(3).compactMap { Double($0) }
    var origin = CGPoint(x: box[0], y: box[1]), size = CGSize(width: box[2], height: box[3])
    AXUIElementSetAttributeValue(target, kAXPositionAttribute as CFString, AXValueCreate(.cgPoint, &origin)!)
    AXUIElementSetAttributeValue(target, kAXSizeAttribute as CFString, AXValueCreate(.cgSize, &size)!)
    AXUIElementPerformAction(target, kAXRaiseAction as CFString)
    AXUIElementSetAttributeValue(target, kAXMainAttribute as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    emit(["frame": frame(target)])
case ("close", 3):
    guard let button = attribute(window(pid, arguments[2]), kAXCloseButtonAttribute) else { fail("no close button") }
    press(button as! AXUIElement)
case ("save", 2):
    guard let bar = attribute(AXUIElementCreateApplication(pid), kAXMenuBarAttribute),
          let item = first(bar as! AXUIElement, { attribute($0, kAXMenuItemCmdCharAttribute) as? String == "S"
              && attribute($0, kAXMenuItemCmdModifiersAttribute) as? Int == 0 }) else { fail("no save item") }
    press(item)
case ("select", 5):
    guard let area = first(window(pid, arguments[2]), { attribute($0, kAXRoleAttribute) as? String == kAXTextAreaRole }),
          let start = Int(arguments[3]), let length = Int(arguments[4]) else { fail("no text area") }
    var range = CFRange(location: start, length: length)
    AXUIElementSetAttributeValue(area, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(area, kAXSelectedTextRangeAttribute as CFString, AXValueCreate(.cfRange, &range)!)
    emit(["selected": attribute(area, kAXSelectedTextAttribute) as? String ?? ""])
case ("read", 3):
    let target = window(pid, arguments[2])
    emit(["title": attribute(target, kAXTitleAttribute) as? String ?? "", "texts": texts(target)])
case ("nudge", 1):
    let at = CGEvent(source: nil)!.location
    for i in 1...3 {
        CGEvent(mouseEventSource: CGEventSource(stateID: .hidSystemState), mouseType: .mouseMoved,
                mouseCursorPosition: CGPoint(x: at.x + CGFloat(i) * 3, y: at.y + CGFloat(i) * 2), mouseButton: .left)!.post(tap: .cghidEventTap)
        usleep(16_000)
    }
    emit(["from": [at.x, at.y]])
case ("front", 1):
    let app = NSWorkspace.shared.frontmostApplication
    let focused = app.flatMap { attribute(AXUIElementCreateApplication($0.processIdentifier), kAXFocusedWindowAttribute) }
    emit(["pid": Int(app?.processIdentifier ?? 0), "bundle": app?.bundleIdentifier ?? "",
          "window": focused.map { number($0 as! AXUIElement) } ?? 0])
case ("apps", 1):
    emit(["apps": Dictionary(uniqueKeysWithValues: NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
        .map { (String($0.processIdentifier), $0.bundleIdentifier ?? "") })])
default:
    fail("usage: see the head of desk.swift")
}
