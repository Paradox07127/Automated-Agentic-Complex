// Read-back through accessibility and the window list, independent of the app under test. One JSON object on stdout.
//   ax trusted              {"trusted": bool}: whether this process may read other apps' accessibility trees
//   ax tree <pid>           the app's windows with their buttons, texts and fields (role, title, value)
//   ax front                the front app and the topmost on-screen layer-0 window
//   ax windows <pid>...     the on-screen windows of those processes (number, layer, bounds, name)
//   ax press <pid> <title>  presses the first button titled <title> in that app's windows (its dialogs)
import AppKit
import ApplicationServices

func emit(_ value: Any) {
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func text(_ element: AXUIElement, _ name: String) -> String? {
    attribute(element, name) as? String
}

func frame(_ element: AXUIElement) -> [String: Double]? {
    guard let position = attribute(element, kAXPositionAttribute), let size = attribute(element, kAXSizeAttribute) else { return nil }
    var point = CGPoint.zero, extent = CGSize.zero
    AXValueGetValue(position as! AXValue, .cgPoint, &point)
    AXValueGetValue(size as! AXValue, .cgSize, &extent)
    return ["x": point.x, "y": point.y, "width": extent.width, "height": extent.height]
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

/// Buttons, static texts and text fields under `element`, depth first.
func controls(_ element: AXUIElement, depth: Int = 0) -> [[String: Any]] {
    guard depth < 12 else { return [] }
    var found: [[String: Any]] = []
    for child in children(element) {
        let role = text(child, kAXRoleAttribute) ?? ""
        if ["AXButton", "AXStaticText", "AXTextField", "AXTextArea"].contains(role) {
            var entry: [String: Any] = ["role": role]
            if let title = text(child, kAXTitleAttribute), !title.isEmpty { entry["title"] = title }
            if let value = text(child, kAXValueAttribute) { entry["value"] = value }
            if let subrole = text(child, kAXSubroleAttribute) { entry["subrole"] = subrole }
            found.append(entry)
        }
        found += controls(child, depth: depth + 1)
    }
    return found
}

func windows(of pid: pid_t) -> [AXUIElement] {
    (attribute(AXUIElementCreateApplication(pid), kAXWindowsAttribute) as? [AXUIElement]) ?? []
}

func windowList() -> [[String: Any]] {
    (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
}

func describe(_ info: [String: Any]) -> [String: Any] {
    var entry: [String: Any] = ["number": info[kCGWindowNumber as String] ?? 0, "pid": info[kCGWindowOwnerPID as String] ?? 0,
                                "layer": info[kCGWindowLayer as String] ?? 0]
    if let bounds = info[kCGWindowBounds as String] { entry["bounds"] = bounds }
    if let name = info[kCGWindowName as String] { entry["name"] = name }
    if let owner = info[kCGWindowOwnerName as String] { entry["owner"] = owner }
    return entry
}

let arguments = Array(CommandLine.arguments.dropFirst())
switch arguments.first {
case "trusted":
    emit(["trusted": AXIsProcessTrusted()])
case "tree" where arguments.count == 2:
    let pid = pid_t(arguments[1]) ?? 0
    emit(["pid": Int(pid), "windows": windows(of: pid).map { window -> [String: Any] in
        var entry: [String: Any] = ["title": text(window, kAXTitleAttribute) ?? "", "controls": controls(window)]
        if let rect = frame(window) { entry["frame"] = rect }
        if let subrole = text(window, kAXSubroleAttribute) { entry["subrole"] = subrole }
        return entry
    }])
case "front":
    let app = NSWorkspace.shared.frontmostApplication
    let top = windowList().first { ($0[kCGWindowLayer as String] as? Int) == 0 }
    emit(["pid": Int(app?.processIdentifier ?? 0), "bundle": app?.bundleIdentifier ?? "", "top": top.map(describe) ?? [:]])
case "windows" where arguments.count >= 2:
    let pids = Set(arguments.dropFirst().compactMap { Int($0) })
    emit(["windows": windowList().filter { pids.contains(($0[kCGWindowOwnerPID as String] as? Int) ?? -1) }.map(describe)])
case "press" where arguments.count == 3:
    let pid = pid_t(arguments[1]) ?? 0
    var pressed = false
    search: for window in windows(of: pid) {
        var queue = children(window)
        while !queue.isEmpty {
            let element = queue.removeFirst()
            if text(element, kAXRoleAttribute) == "AXButton" && text(element, kAXTitleAttribute) == arguments[2] {
                pressed = AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
                break search
            }
            queue += children(element)
        }
    }
    emit(["pressed": pressed])
default:
    FileHandle.standardError.write(Data("usage: ax trusted | tree <pid> | front | windows <pid>... | press <pid> <title>\n".utf8))
    exit(2)
}
