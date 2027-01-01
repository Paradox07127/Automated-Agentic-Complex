import AppKit
import CoreGraphics

/// `screens.list`, in CG global points.
enum Screens {
    /// Main thread: NSScreen belongs to it.
    static func list(_ params: [String: Any]) -> Outcome {
        let tiles = dockHides() ? nil : dockTiles()
        let list: [[String: Any]] = NSScreen.screens.compactMap { screen in
            guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return nil }
            let id = number.uint32Value
            let frame = flipped(screen.frame), visible = flipped(screen.visibleFrame)
            var entry: [String: Any] = ["display_id": Int(id), "frame": rectJSON(frame), "visible": rectJSON(visible),
                                        "scale": Double(screen.backingScaleFactor), "primary": CGDisplayIsMain(id) != 0]
            if let uuid = CGDisplayCreateUUIDFromDisplayID(id)?.takeRetainedValue() { entry["stable_key"] = CFUUIDCreateString(nil, uuid) as String }
            if let dock = dock(tiles, frame: frame, visible: visible) { entry["dock"] = rectJSON(dock) }
            return entry
        }
        return .success(["screens": list])
    }

    /// An AppKit rect, whose origin is at the bottom left of the primary screen, which is first and holds the menu bar.
    static func flipped(_ r: CGRect) -> CGRect {
        CGRect(x: r.minX, y: (NSScreen.screens.first?.frame.height ?? 0) - r.maxY, width: r.width, height: r.height)
    }

    /// The bottom Dock on the screen of CG `frame` and `visible`: the tiles' x and width over the band the Dock keeps below
    /// `visible` (its height whatever the magnification); nil unless the tiles' middle is on this screen and that band is
    /// there, which a side Dock does not keep.
    private static func dock(_ tiles: CGRect?, frame: CGRect, visible: CGRect) -> CGRect? {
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

    /// The process that owns the window; nil once it is gone.
    static func owner(_ id: Int) -> Int32? { numbered(id)?.pid }

    /// The window without its titles; nil once it is gone.
    static func numbered(_ id: Int) -> Window? {
        guard id <= Int(UInt32.max),
              let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(id)) as? [[String: Any]],
              let found = info.first.flatMap({ window($0, titles: false) }), found.id == id else { return nil }
        return found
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
        var v: [String: Any] = ["window_id": w.id, "pid": Int(w.pid), "bounds": rectJSON(w.bounds), "layer": w.layer, "alpha": w.alpha,
                                "app_id": JSON.optional(ids.of(w.pid))]
        if titles {
            v["title"] = JSON.optional(w.title)
            v["app_name"] = JSON.optional(w.owner)
        }
        return v
    }

    /// The window server's own query, with what each window is attached to. AppKit tells only of the app's own windows.
    private struct Query {
        let connection: Int32
        let query: @convention(c) (_ connection: Int32, _ ids: CFArray, _ count: Int32) -> Unmanaged<CFTypeRef>?
        let windows: @convention(c) (CFTypeRef) -> Unmanaged<CFTypeRef>?
        let advance: @convention(c) (CFTypeRef) -> Bool
        let id: @convention(c) (CFTypeRef) -> UInt32
        let parent: @convention(c) (CFTypeRef) -> UInt32
    }
    private static let server: Query? = {
        func symbol<T>(_ name: String, _ type: T.Type) -> T? { dlsym(UnsafeMutableRawPointer(bitPattern: -2), name).map { unsafeBitCast($0, to: type) } }
        guard let connection = symbol("CGSMainConnectionID", (@convention(c) () -> Int32).self),
              let query = symbol("SLSWindowQueryWindows", (@convention(c) (Int32, CFArray, Int32) -> Unmanaged<CFTypeRef>?).self),
              let windows = symbol("SLSWindowQueryResultCopyWindows", (@convention(c) (CFTypeRef) -> Unmanaged<CFTypeRef>?).self),
              let advance = symbol("SLSWindowIteratorAdvance", (@convention(c) (CFTypeRef) -> Bool).self),
              let id = symbol("SLSWindowIteratorGetWindowID", (@convention(c) (CFTypeRef) -> UInt32).self),
              let parent = symbol("SLSWindowIteratorGetParentID", (@convention(c) (CFTypeRef) -> UInt32).self) else { return nil }
        return Query(connection: connection(), query: query, windows: windows, advance: advance, id: id, parent: parent)
    }()

    /// The window that each of `ids` belongs to, as a sheet, a child window or a popover does; without those that belong to none,
    /// and empty when this system cannot say.
    static func parents(_ ids: [Int]) -> [Int: Int] {
        guard let server, let found = server.query(server.connection, ids as CFArray, Int32(ids.count))?.takeRetainedValue(),
              let each = server.windows(found)?.takeRetainedValue() else { return [:] }
        var parents: [Int: Int] = [:]
        while server.advance(each) {
            let parent = server.parent(each)
            if parent != 0 { parents[Int(server.id(each))] = Int(parent) }
        }
        return parents
    }

    static func list(_ params: [String: Any]) -> Outcome {
        let pid = JSON.int(params["pid"])
        let layer0 = flag(params, "layer0_only"), titles = flag(params, "include_titles")
        let ids = BundleIds()
        let windows = onScreen(titles: titles).filter { (pid == nil || Int($0.pid) == pid) && (!layer0 || $0.layer == 0) }
        let parents = parents(windows.map(\.id))
        return .success(["windows": windows.map { w in
            json(w, titles: titles, ids: ids).merging(["belongs_to": JSON.optional(parents[w.id])]) { $1 }
        }])
    }

    /// A short horizontal push on a character drop. Refuse a stale or ambiguous window rather than moving a neighbour.
    static func nudge(_ params: [String: Any], _ request: Request) throws(Outcome) -> Outcome {
        let direction = JSON.int(params["direction"])!
        guard [-1, 1].contains(direction) else { throw .failure(code: "bad_request", message: "direction must be -1 or 1") }
        guard AX.trusted else { throw AX.denied }
        let gone = Outcome.failure(code: "window_gone", message: "window changed before contact")
        guard let pid = AX.livePid(params["pid"]) else { throw gone }
        let id = JSON.int(params["window_id"])!, expected = rectParam(params["expected"])!
        let x = expected.origin.x, y = expected.origin.y, width = expected.size.width
        let contact = CGPoint(x: direction > 0 ? expected.minX + 1 : expected.maxX - 1, y: JSON.number(params["contact_y"])!)
        let listed = onScreen(titles: false).filter { $0.layer == 0 && $0.alpha > 0 }
        let peers = listed.filter { $0.pid == pid && $0.bounds == expected }
        guard peers.count == 1, peers[0].id == id, expected.contains(contact),
              listed.first(where: { $0.bounds.contains(contact) })?.id == id else { throw gone }
        let reader = AXReader(pid: pid, limit: AX.probe)
        guard let window = reader.window(matching: expected) else { throw reader.timedOut ? AX.timeout(AX.probe) : gone }
        let fixed = Outcome.success(["moved": false])
        let fields = reader.attributes(window, [kAXSubroleAttribute, "AXFullScreen", kAXMinimizedAttribute])
        guard fields[0] as? String == kAXStandardWindowSubrole, fields[1] as? Bool != true, fields[2] as? Bool != true else { return fixed }
        let work: CGRect? = DispatchQueue.main.sync {
            NSScreen.screens.map { Screens.flipped($0.visibleFrame) }.first { $0.contains(CGPoint(x: expected.midX, y: expected.midY)) }
        }
        guard let work, expected.width < work.width, !CGEventSource.buttonState(.combinedSessionState, button: .left) else { return fixed }
        let destination = min(work.maxX - width, max(work.minX, x + CGFloat(direction) * 24))
        guard (destination - x) * CGFloat(direction) > 0, abs(destination - x) <= 24 else { return fixed }
        var settable = DarwinBoolean(false), point = CGPoint(x: destination, y: y)
        guard AXUIElementIsAttributeSettable(window, kAXPositionAttribute as CFString, &settable) == .success, settable.boolValue,
              let value = AXValueCreate(.cgPoint, &point), reader.frame(window) == expected else { return fixed }
        guard request.commit() else { throw .cancelled }
        let status = AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, value)
        if status == .apiDisabled { throw AX.denied }
        if status == .cannotComplete { throw AX.timeout(AX.probe) }
        let after = status == .success ? reader.frame(window) : nil
        return .success(["moved": after.map { abs($0.minX - destination) <= 1 } ?? false])
    }

    /// The front-most visible ordinary window under `point` (CG global points); fully transparent windows are not under it.
    static func atPoint(_ params: [String: Any]) -> Outcome {
        let p = pointParam(params["point"]), excluded = pidsParam(params["exclude_pids"])
        let found = onScreen(titles: true).first { w in
            !excluded.contains(w.pid) && w.alpha > 0 && w.layer == 0 && w.bounds.contains(p)
        }
        return .success(["window": JSON.optional(found.map { json($0, titles: true, ids: BundleIds()) })])
    }
}
