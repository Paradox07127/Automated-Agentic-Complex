import AppKit
import CoreGraphics

/// `screens.list`, in CG global points.
enum Screens {
    /// Main thread: NSScreen belongs to it.
    static func list(_ params: [String: Any]) -> Outcome {
        let screens = NSScreen.screens
        // AppKit's screens have a bottom-left origin on the primary screen, which is first and holds the menu bar.
        let mainHeight = screens.first?.frame.height ?? 0
        func flipped(_ r: CGRect) -> CGRect { CGRect(x: r.minX, y: mainHeight - r.maxY, width: r.width, height: r.height) }
        let tiles = dockHides() ? nil : dockTiles()
        let list: [[String: Any]] = screens.compactMap { screen in
            guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return nil }
            let id = number.uint32Value
            let frame = flipped(screen.frame), visible = flipped(screen.visibleFrame)
            var entry: [String: Any] = ["display_id": Int(id), "frame": rectJSON(frame), "visible": rectJSON(visible),
                                        "scale": Double(screen.backingScaleFactor), "primary": CGDisplayIsMain(id) != 0]
            if let dock = dock(tiles, frame: frame, visible: visible) { entry["dock"] = rectJSON(dock) }
            return entry
        }
        return .success(["screens": list])
    }

    /// The bottom Dock on the screen of CG `frame` and `visible`: the tiles' x and width over the band the Dock keeps below
    /// `visible` (its height whatever the magnification); nil unless the tiles' middle is on this screen and that band is
    /// there, which a side Dock does not keep.
    static func dock(_ tiles: CGRect?, frame: CGRect, visible: CGRect) -> CGRect? {
        guard let tiles, frame.contains(CGPoint(x: tiles.midX, y: tiles.midY)), visible.maxY < frame.maxY else { return nil }
        return CGRect(x: tiles.minX, y: visible.maxY, width: tiles.width, height: frame.maxY - visible.maxY)
    }

    /// The Dock auto-hides: no seat, though an older macOS keeps a sliver of band below `visible` that the shown Dock stands in.
    private static func dockHides() -> Bool {
        CFPreferencesAppSynchronize("com.apple.dock" as CFString)
        return CFPreferencesCopyAppValue("autohide" as CFString, "com.apple.dock" as CFString) as? Bool ?? false
    }

    /// macOS has no API for the Dock's frame (NSScreen's visibleFrame leaves out a band as wide as the display): AX's frame of
    /// the Dock process's tile list, CG global points, wherever it stands and shown or not (an auto-hidden one off the
    /// display); nil without the Accessibility grant.
    private static func dockTiles() -> CGRect? {
        guard AX.trusted, let pid = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first?.processIdentifier,
              !AX.skipped(pid) else { return nil }
        let reader = AXReader(pid: pid, limit: AX.probe)
        for child in reader.elements(reader.app(), kAXChildrenAttribute) {
            let d = reader.describe(child)
            if d.role == kAXListRole { return d.frame }
        }
        return nil
    }
}

/// `windows.list` and `windows.at_point` over CGWindowList, front to back.
enum Windows {
    struct Window {
        let id: Int
        let pid: Int32
        let bounds: CGRect
        let layer: Int
        let alpha: Double
        let title: String?
        let owner: String?
    }

    /// On-screen windows without the desktop's own; titles need the screen-recording grant and are nil without it, and
    /// are not read unless `titles`.
    static func onScreen(titles: Bool = true) -> [Window] {
        let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return info.compactMap { window($0, titles: titles) }
    }

    static func window(_ w: [String: Any], titles: Bool) -> Window? {
        guard let id = (w[kCGWindowNumber as String] as? NSNumber)?.intValue, id > 0,
              let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid > 0,
              let dict = w[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: dict) else { return nil }
        return Window(id: id, pid: pid, bounds: bounds, layer: (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0,
                      alpha: (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1,
                      title: titles ? w[kCGWindowName as String] as? String : nil,
                      owner: titles ? w[kCGWindowOwnerName as String] as? String : nil)
    }

    /// Bundle ids by pid, each looked up once per op.
    final class BundleIds {
        private var ids: [Int32: String?] = [:]

        func of(_ pid: Int32) -> String? {
            if let known = ids[pid] { return known }
            let id = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
            ids[pid] = id
            return id
        }
    }

    static func json(_ w: Window, titles: Bool, ids: BundleIds) -> [String: Any] {
        var v: [String: Any] = ["window_id": w.id, "pid": Int(w.pid), "bounds": rectJSON(w.bounds), "layer": w.layer, "alpha": w.alpha]
        if titles {
            v["title"] = JSON.optional(w.title)
            v["app_name"] = JSON.optional(w.owner)
            v["app_id"] = JSON.optional(ids.of(w.pid))
        }
        return v
    }

    static func list(_ params: [String: Any]) -> Outcome {
        let pid = JSON.int(params["pid"])
        let layer0 = flag(params, "layer0_only"), titles = flag(params, "include_titles")
        let ids = BundleIds()
        var windows: [[String: Any]] = []
        for w in onScreen(titles: titles) {
            if let pid, Int(w.pid) != pid { continue }
            if layer0 && w.layer != 0 { continue }
            windows.append(json(w, titles: titles, ids: ids))
        }
        return .success(["windows": windows])
    }

    /// A short horizontal push on a character drop. Refuse a stale or ambiguous window rather than moving a neighbour.
    static func nudge(_ params: [String: Any], _ request: Request) -> Outcome {
        guard let direction = JSON.int(params["direction"]), [-1, 1].contains(direction) else {
            return .failure(code: "bad_request", message: "direction must be -1 or 1")
        }
        guard AX.trusted else { return AX.denied }
        let gone = Outcome.failure(code: "window_gone", message: "window changed before contact")
        guard let pid = AX.livePid(params["pid"]), let id = JSON.int(params["window_id"]),
              let r = params["expected"] as? [String: Any], let x = JSON.number(r["x"]), let y = JSON.number(r["y"]),
              let width = JSON.number(r["width"]), let height = JSON.number(r["height"]) else { return gone }
        let expected = CGRect(x: x, y: y, width: width, height: height)
        let contact = CGPoint(x: direction > 0 ? expected.minX + 1 : expected.maxX - 1, y: JSON.number(params["contact_y"]) ?? .nan)
        let listed = onScreen(titles: false).filter { $0.layer == 0 && $0.alpha > 0 }
        let peers = listed.filter { $0.pid == pid && $0.bounds == expected }
        guard peers.count == 1, peers[0].id == id, expected.contains(contact),
              listed.first(where: { $0.bounds.contains(contact) })?.id == id else { return gone }
        let reader = AXReader(pid: pid, limit: AX.probe)
        let windows = reader.elements(reader.app(), kAXWindowsAttribute)
        guard let index = AXRules.matchWindow(frames: windows.map(reader.frame), target: expected) else {
            return reader.timedOut ? AX.timeout(AX.probe) : gone
        }
        let window = windows[index], fixed = Outcome.success(["moved": false])
        let fields = reader.attributes(window, [kAXSubroleAttribute, "AXFullScreen", kAXMinimizedAttribute])
        guard fields[0] as? String == kAXStandardWindowSubrole, fields[1] as? Bool != true, fields[2] as? Bool != true else { return fixed }
        let work: CGRect? = DispatchQueue.main.sync {
            let screens = NSScreen.screens, top = screens.first?.frame.height ?? 0
            return screens.map { s in
                let v = s.visibleFrame
                return CGRect(x: v.minX, y: top - v.maxY, width: v.width, height: v.height)
            }.first { $0.contains(CGPoint(x: expected.midX, y: expected.midY)) }
        }
        guard let work, expected.width < work.width, !CGEventSource.buttonState(.combinedSessionState, button: .left) else { return fixed }
        let destination = min(work.maxX - width, max(work.minX, x + CGFloat(direction) * 24))
        guard (destination - x) * CGFloat(direction) > 0, abs(destination - x) <= 24 else { return fixed }
        var settable = DarwinBoolean(false), point = CGPoint(x: destination, y: y)
        guard AXUIElementIsAttributeSettable(window, kAXPositionAttribute as CFString, &settable) == .success, settable.boolValue,
              let value = AXValueCreate(.cgPoint, &point), reader.frame(window) == expected else { return fixed }
        guard request.commit() else { return .cancelled }
        let status = AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, value)
        if status == .apiDisabled { return AX.denied }
        if status == .cannotComplete { return AX.timeout(AX.probe) }
        let after = status == .success ? reader.frame(window) : nil
        return .success(["moved": after.map { abs($0.minX - destination) <= 1 } ?? false])
    }

    /// The front-most visible window under `point` (CG global points); fully transparent windows are not under it.
    static func atPoint(_ params: [String: Any]) -> Outcome {
        let point = params["point"] as! [String: Any]
        let p = CGPoint(x: JSON.number(point["x"])!, y: JSON.number(point["y"])!)
        let excluded = Set(((params["exclude_pids"] as? [Any]) ?? []).compactMap { JSON.int($0) })
        let layer0 = flag(params, "layer0_only"), titles = flag(params, "include_titles")
        let found = onScreen(titles: titles).first { w in
            !excluded.contains(Int(w.pid)) && w.alpha > 0 && (!layer0 || w.layer == 0) && w.bounds.contains(p)
        }
        return .success(["window": found.map { json($0, titles: titles, ids: BundleIds()) } ?? NSNull()])
    }
}
