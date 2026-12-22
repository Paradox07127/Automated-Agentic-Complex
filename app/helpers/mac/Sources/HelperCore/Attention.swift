import AppKit
import ApplicationServices
import Carbon
import CoreAudio
import CoreMediaIO
import IOKit
import IOKit.pwr_mgt

/// `attention.sample`: the raw readings; whatever cannot be
/// read is null. The device reads need no camera or microphone grant, so none can prompt.
enum Attention {
    private static let videoTypes: Set<String> = ["PreventUserIdleDisplaySleep", "NoDisplaySleepAssertion"]
    private static let captureIndicator = "com.apple.menuextra.audiovideo"
    private static let menuBarAgent = "com.apple.MenuBarAgent"
    static let screenSaverEngine = "com.apple.ScreenSaver.Engine"
    private static let lock = NSLock()
    private static var categories: [String: String?] = [:]
    private static var gpuBase: (pid: pid_t, gpuNs: UInt64, wallNs: UInt64)?
    private static var gpuLast: Double?

    // Screen sharing explicitly asks for this check. Never request the focused value or selection.
    // A nil focus, a slow owner and an unreadable role cannot establish that an image is safe to transmit.
    static func clearFocus() -> Bool {
        guard AX.trusted else { return false }
        let system = AXReader(pid: 0, limit: AX.probe)
        guard let element = system.element(AX.systemWide, kAXFocusedUIElementAttribute) else { return false }
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success, pid > 0, !AX.skipped(pid) else { return false }
        let reader = AXReader(pid: pid, limit: AX.probe)
        let v = reader.attributes(element, [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute])
        guard let role = v[0] as? String, !role.isEmpty, !reader.timedOut,
              Control.vouched(role: role, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String,
                              failed: reader.failures > 0) else { return false }
        return !AXRules.isSecure(role: role, subrole: v[1] as? String, title: v[2] as? String, description: v[3] as? String)
    }

    // The capture indicator can itself be a layer-zero window above the document it belongs
    // to. Match a unique focused window by geometry, never by a title or arbitrary size cutoff.
    static func frontWindow(_ windows: [Windows.Window], pid: Int32, focused: () -> CGRect?) -> Windows.Window? {
        let candidates = windows.filter { $0.pid == pid && $0.alpha > 0 && !$0.bounds.isEmpty }
        guard candidates.count > 1, let bounds = focused() else { return candidates.first }
        let matches = candidates.filter { $0.bounds == bounds }
        return matches.count == 1 ? matches.first : candidates.first
    }

    static func sample(_ params: [String: Any]) -> Outcome {
        let titles = flag(params, "include_titles")
        let signalsOnly = flag(params, "signals_only")
        let media = params["include_media"] as? Bool != false
        let windows = signalsOnly ? [] : Windows.onScreen(titles: titles).filter { $0.layer == 0 }
        let ids = Windows.BundleIds()
        let frontApp = signalsOnly && !media ? nil : DispatchQueue.main.sync { NSWorkspace.shared.frontmostApplication }
        var front: [String: Any]?
        var mode: String?
        if !signalsOnly, let app = frontApp {
            let pid = app.processIdentifier
            let window = frontWindow(windows, pid: pid) {
                guard AX.trusted, !AX.skipped(pid) else { return nil }
                let reader = AXReader(pid: pid, limit: AX.probe)
                guard let focused = reader.element(reader.app(), kAXFocusedWindowAttribute) else { return nil }
                return reader.frame(focused)
            }
            mode = screenMode(window: window?.bounds, displays: displays())
            front = self.front(pid: pid, name: app.localizedName, appId: app.bundleIdentifier,
                               window: window.map { Windows.json($0, titles: titles, ids: ids) } ?? NSNull(), category: category(app),
                               focusedWindowTitle: titles ? .some(AX.trusted ? AXOps.focusedWindow(pid)?.title : nil) : nil)
        }
        let mouse = signalsOnly ? nil : CGEvent(source: nil)?.location
        let under = mouse.flatMap { p in windows.first { $0.bounds.contains(p) } }
        let focus = signalsOnly ? (role: nil, windowRole: nil, windowSubrole: nil) : focusRoles()
        var result: [String: Any] = [
            "ts": Date().timeIntervalSince1970, "front": front ?? NSNull(),
            "mouse_window": under.map { Windows.json($0, titles: titles, ids: ids) } ?? NSNull(),
            "idle_s": CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!),
            "locked": locked(CGSessionCopyCurrentDictionary() as? [String: Any], screenSaverActive: screenSaverActive()), "secure_input": IsSecureEventInputEnabled(),
            "focus_role": JSON.optional(focus.role), "focus_native_role": JSON.optional(focus.role),
            "focus_window_role": JSON.optional(focus.windowRole), "focus_window_native_role": JSON.optional(focus.windowRole),
            "focus_window_subrole": JSON.optional(focus.windowSubrole),
            "camera_active": JSON.optional(media ? Devices.cameraActive() : nil), "mic_active": JSON.optional(media ? Devices.micActive() : nil),
            "audio_clients": NSNull(), "input_counters": NSNull(), "input_idles": NSNull(),
            "video_pids": JSON.optional(media ? videoPids()?.sorted().map(Int.init) : nil),
            "front_gpu_busy": JSON.optional(media ? frontApp.flatMap { gpuBusy(pid: $0.processIdentifier) } : nil),
            "capture_indicator": JSON.optional(media ? captureIndicatorShown() : nil),
            "screen_mode": JSON.optional(mode),
        ]
        if flag(params, "guard_focus") {
            result["focus_clear"] = !IsSecureEventInputEnabled() && clearFocus()
        }
        if media && flag(params, "include_audio") { result["audio_clients"] = JSON.optional(Devices.audioClients()) }
        if flag(params, "include_input") {
            func count(_ type: CGEventType) -> Int { Int(CGEventSource.counterForEventType(.combinedSessionState, eventType: type)) }
            func idle(_ type: CGEventType) -> Double { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: type) }
            // Event counts only; the counter API never sees which key was pressed.
            result["input_counters"] = ["keys": count(.keyDown), "left_clicks": count(.leftMouseDown), "right_clicks": count(.rightMouseDown),
                                        "scrolls": count(.scrollWheel), "moves": count(.mouseMoved)]
            result["input_idles"] = ["key": idle(.keyDown), "pointer": idle(.mouseMoved), "scroll": idle(.scrollWheel),
                                     "click": min(idle(.leftMouseDown), idle(.rightMouseDown))]
        }
        return .success(result)
    }

    /// `locked` of the session dictionary `CGSessionCopyCurrentDictionary` gives, or an active screen saver without a
    /// lock: the screen is locked, fast user switching took the session off the console, or ScreenSaverEngine is active.
    static func locked(_ session: [String: Any]?, screenSaverActive: Bool = false) -> Bool {
        screenSaverActive || session?["CGSSessionScreenIsLocked"] as? Bool == true || session?[kCGSessionOnConsoleKey] as? Bool == false
    }

    private static func screenSaverActive() -> Bool {
        NSRunningApplication.runningApplications(withBundleIdentifier: screenSaverEngine).contains { !$0.isTerminated }
    }

    /// A `front`; `focused_window_title` only when titles were asked (`focusedWindowTitle` not nil).
    static func front(pid: Int32, name: String?, appId: String?, window: Any, category: String?,
                      focusedWindowTitle: String??) -> [String: Any] {
        var front: [String: Any] = ["pid": Int(pid), "name": JSON.optional(name), "app_id": JSON.optional(appId), "window": window,
                                    "category": JSON.optional(category)]
        if let focusedWindowTitle { front["focused_window_title"] = JSON.optional(focusedWindowTitle) }
        return front
    }

    /// `screen_mode`: fullscreen when the front app's front-most window covers a display, as the shell's coversDisplay
    /// reads it. macOS has no public reading of another app's exclusive or presentation mode.
    static func screenMode(window: CGRect?, displays: [CGRect]) -> String {
        guard let window else { return "windowed" }
        return displays.contains { window.contains($0) } ? "fullscreen" : "windowed"
    }

    private static func displays() -> [CGRect] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
        return ids.prefix(Int(count)).map { CGDisplayBounds($0) }
    }

    /// LSApplicationCategoryType, read once per bundle id.
    private static func category(_ app: NSRunningApplication) -> String? {
        guard let id = app.bundleIdentifier else { return nil }
        if let known = lock.withLock({ categories[id] }) { return known }
        let found = app.bundleURL.flatMap { Bundle(url: $0)?.infoDictionary?["LSApplicationCategoryType"] as? String }
        lock.withLock { categories[id] = .some(found) }
        return found
    }

    /// The focused element's role, and its window's or sheet's: its AXWindow, else the first window or sheet up the
    /// AXParent chain. Nil without the grant.
    private static func focusRoles() -> (role: String?, windowRole: String?, windowSubrole: String?) {
        guard AX.trusted else { return (nil, nil, nil) }
        let reader = AXReader(pid: 0, limit: AX.text)
        guard let focused = reader.element(AX.systemWide, kAXFocusedUIElementAttribute) else { return (nil, nil, nil) }
        let role = reader.string(focused, kAXRoleAttribute)
        if let window = reader.element(focused, kAXWindowAttribute) {
            let d = reader.describe(window)
            return (role, d.role, d.subrole)
        }
        var current = focused
        for _ in 0..<16 {
            guard let parent = reader.element(current, kAXParentAttribute) else { break }
            let d = reader.describe(parent)
            if d.role == "AXWindow" || d.role == "AXSheet" { return (role, d.role, d.subrole) }
            current = parent
        }
        return (role, nil, nil)
    }

    /// Apps holding a display-sleep assertion; one held for another process counts for that process's app.
    private static func videoPids() -> Set<pid_t>? {
        var byPid: Unmanaged<CFDictionary>?
        guard IOPMCopyAssertionsByProcess(&byPid) == kIOReturnSuccess, let all = byPid?.takeRetainedValue() as NSDictionary? else { return nil }
        var pids: Set<pid_t> = []
        for case let (owner as NSNumber, assertions as [[String: Any]]) in all {
            for a in assertions {
                let types = [a[kIOPMAssertionTypeKey as String] as? String, a["AssertionTrueType"] as? String].compactMap { $0 }
                // Display types only: WebKit names audio-only and hidden playback the same, with a System type.
                guard types.contains(where: videoTypes.contains) else { continue }
                if let app = appPid((a["AssertionOnBehalfOfPID"] as? NSNumber)?.int32Value ?? owner.int32Value) { pids.insert(app) }
            }
        }
        return pids
    }

    /// The pid itself or its nearest ancestor that is a regular (Dock) app.
    private static func appPid(_ pid: pid_t) -> pid_t? {
        guard pid > 1 else { return nil }
        if NSRunningApplication(processIdentifier: pid)?.activationPolicy == .regular { return pid }
        return Apps.ancestor(of: pid) { $0.activationPolicy == .regular }?.processIdentifier
    }

    /// The pid's share of GPU time since the previous read, 0...1; nil on the first read for a pid. A read less than
    /// 1 s after the previous one answers the previous share.
    private static func gpuBusy(pid: pid_t) -> Double? {
        let wall = DispatchTime.now().uptimeNanoseconds
        if let answer = lock.withLock({ () -> Double?? in
            // A concurrent sample may have published a base newer than `wall`.
            if let base = gpuBase, base.pid == pid, wall < base.wallNs + 1_000_000_000 { return .some(gpuLast) }
            return nil
        }) { return answer }
        guard let gpu = gpuTimeNs(pid) else { return nil }
        return lock.withLock {
            if let base = gpuBase, base.wallNs >= wall { return base.pid == pid ? gpuLast : nil }
            if let base = gpuBase, base.pid == pid {
                gpuLast = min(1, Double(gpu &- base.gpuNs) / Double(wall - base.wallNs))
            } else {
                gpuLast = nil
            }
            gpuBase = (pid, gpu, wall)
            return gpuLast
        }
    }

    /// Sum of accumulatedGPUTime (ns) over the pid's AGX user clients; 0 without one, nil when the registry can't be read.
    private static func gpuTimeNs(_ pid: pid_t) -> UInt64? {
        var accelerators: io_iterator_t = 0
        guard IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOAccelerator"), &accelerators) == KERN_SUCCESS else { return nil }
        let creator = "pid \(pid),"
        var total: UInt64 = 0
        // User clients aren't registered services, so they are only reached as the accelerator's children.
        forEach(accelerators) { accelerator in
            var clients: io_iterator_t = 0
            guard IORegistryEntryGetChildIterator(accelerator, kIOServicePlane, &clients) == KERN_SUCCESS else { return }
            forEach(clients) { client in
                guard IOObjectConformsTo(client, "AGXDeviceUserClient") != 0,
                      (IORegistryEntryCreateCFProperty(client, "IOUserClientCreator" as CFString, kCFAllocatorDefault, 0)?
                        .takeRetainedValue() as? String)?.hasPrefix(creator) == true,
                      let usage = IORegistryEntryCreateCFProperty(client, "AppUsage" as CFString, kCFAllocatorDefault, 0)?
                        .takeRetainedValue() as? [[String: Any]] else { return }
                for u in usage { total &+= (u["accumulatedGPUTime"] as? NSNumber)?.uint64Value ?? 0 }
            }
        }
        return total
    }

    private static func forEach(_ iterator: io_iterator_t, _ body: (io_registry_entry_t) -> Void) {
        defer { IOObjectRelease(iterator) }
        var entry = IOIteratorNext(iterator)
        while entry != 0 {
            body(entry)
            IOObjectRelease(entry)
            entry = IOIteratorNext(iterator)
        }
    }

    /// The indicator among MenuBarAgent's own items: window > group > hosting view > item. Nil without the grant.
    private static func captureIndicatorShown() -> Bool? {
        guard AX.trusted, let agent = NSRunningApplication.runningApplications(withBundleIdentifier: menuBarAgent).first else { return nil }
        let pid = agent.processIdentifier
        guard !AX.skipped(pid) else { return nil }
        let reader = AXReader(pid: pid, limit: AX.probe)
        var level = reader.elements(reader.app(), kAXWindowsAttribute)
        for depth in 0..<4 {
            var next: [AXUIElement] = []
            for element in level {
                if depth == 3 {
                    if reader.string(element, kAXIdentifierAttribute) == captureIndicator { return true }
                    continue
                }
                // Other apps' status items sit under MenuBarAgent's groups as their own AXApplication.
                next += reader.elements(element, kAXChildrenAttribute).filter { var owner: pid_t = 0; return AXUIElementGetPid($0, &owner) == .success && owner == pid }
            }
            if reader.timedOut { return nil }
            level = next
        }
        return false
    }
}

/// Camera, microphone and audio-client reads from the HAL without opening any device.
enum Devices {
    /// Unknown unless some device is known active or all are known idle.
    static func anyActive(_ states: [Bool?]) -> Bool? {
        if states.contains(true) { return true }
        return states.contains(nil) ? nil : false
    }

    /// A device that also has output may only be playing, so its "running" counts as unknown.
    static func micActive(_ inputs: [(hasOutput: Bool, running: Bool?)]) -> Bool? {
        anyActive(inputs.map { $0.hasOutput && $0.running == true ? nil : $0.running })
    }

    static func cameraActive() -> Bool? {
        let system = CMIOObjectID(kCMIOObjectSystemObject)
        var address = CMIOObjectPropertyAddress(mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyDevices),
                                                mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
                                                mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
        var size: UInt32 = 0
        guard CMIOObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return nil }
        var ids = [CMIOObjectID](repeating: 0, count: Int(size) / MemoryLayout<CMIOObjectID>.size)
        guard CMIOObjectGetPropertyData(system, &address, 0, nil, size, &size, &ids) == noErr else { return nil }
        address.mSelector = CMIOObjectPropertySelector(kCMIODevicePropertyDeviceIsRunningSomewhere)
        return anyActive(ids.map { id in
            var running: UInt32 = 0, used: UInt32 = 0
            guard CMIOObjectGetPropertyData(id, &address, 0, nil, UInt32(MemoryLayout<UInt32>.size), &used, &running) == noErr else { return nil }
            return running != 0
        })
    }

    private static func address(_ selector: AudioObjectPropertySelector,
                                _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    }

    private static func uint32(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32? {
        var a = address(selector)
        var value: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        return AudioObjectGetPropertyData(id, &a, 0, nil, &size, &value) == noErr ? value : nil
    }

    private static func objects(_ selector: AudioObjectPropertySelector) -> [AudioObjectID]? {
        let system = AudioObjectID(kAudioObjectSystemObject)
        var a = address(selector)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &a, 0, nil, &size) == noErr else { return nil }
        var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &a, 0, nil, &size, &ids) == noErr else { return nil }
        return Array(ids.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
    }

    private static func hasStreams(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Bool {
        var a = address(kAudioDevicePropertyStreams, scope)
        var size: UInt32 = 0
        return AudioObjectGetPropertyDataSize(id, &a, 0, nil, &size) == noErr && size > 0
    }

    /// Unknown while the helper records, since its own input would count.
    static func micActive() -> Bool? {
        if #available(macOS 26, *), Mic.active { return nil }
        guard let ids = objects(kAudioHardwarePropertyDevices) else { return nil }
        return micActive(ids.compactMap { id -> (hasOutput: Bool, running: Bool?)? in
            guard hasStreams(id, kAudioObjectPropertyScopeInput) else { return nil }
            return (hasStreams(id, kAudioObjectPropertyScopeOutput), uint32(id, kAudioDevicePropertyDeviceIsRunningSomewhere).map { $0 != 0 })
        })
    }

    /// The HAL's process objects: processes with audio I/O open. Nil when one's pid or input state can't be read.
    static func audioClients() -> [[String: Any]]? {
        guard let ids = objects(kAudioHardwarePropertyProcessObjectList) else { return nil }
        var clients: [[String: Any]] = []
        for id in ids {
            guard let raw = uint32(id, kAudioProcessPropertyPID), let input = uint32(id, kAudioProcessPropertyIsRunningInput) else { return nil }
            let pid = Int32(bitPattern: raw)
            guard pid > 0 else { continue }
            let app = NSRunningApplication(processIdentifier: pid)
            clients.append(["pid": Int(pid), "app_id": JSON.optional(bundleId(id) ?? app?.bundleIdentifier),
                            "name": JSON.optional(app?.localizedName), "running_input": input != 0,
                            "running_output": JSON.optional(uint32(id, kAudioProcessPropertyIsRunningOutput).map { $0 != 0 })])
        }
        return clients
    }

    private static func bundleId(_ id: AudioObjectID) -> String? {
        var a = address(kAudioProcessPropertyBundleID)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &value) == noErr,
              let bundle = value?.takeRetainedValue() as String?, !bundle.isEmpty else { return nil }
        return bundle
    }
}

/// `input.modifiers`.
enum Modifiers {
    static func read(_ params: [String: Any]) -> Outcome {
        let flags = CGEventSource.flagsState(.combinedSessionState)
        return .success(["alt": flags.contains(.maskAlternate), "shift": flags.contains(.maskShift),
                         "control": flags.contains(.maskControl), "meta": flags.contains(.maskCommand)])
    }
}

/// `browser.front_tab`: an AppleScript, sent only when Automation is
/// already granted, so it never prompts.
enum Browser {
    static let safari = "com.apple.Safari"
    static let chrome = "com.google.Chrome"
    // A hung browser must not hold the request past 1 s. Each prints the tab's URL, Chrome's window mode, the front window's
    // bounds and its title, a line each; a script's window id is not known to be a CGWindowID, so bounds and title name it.
    private static let safariSource = """
        with timeout of 1 second
            tell application id "\(safari)"
                set w to front window
                set u to URL of current tab of w
                if u is missing value then set u to ""
                set n to name of w
                if n is missing value then set n to ""
                set b to bounds of w
            end tell
        end timeout
        set {x1, y1, x2, y2} to b
        set AppleScript's text item delimiters to linefeed
        return {u, "", x1, y1, x2, y2, n} as text
        """
    private static let chromeSource = """
        with timeout of 1 second
            tell application id "\(chrome)"
                set w to front window
                set m to mode of w
                set u to ""
                if m is "normal" then set u to URL of active tab of w
                if u is missing value then set u to ""
                set n to name of w
                if n is missing value then set n to ""
                set b to bounds of w
            end tell
        end timeout
        set {x1, y1, x2, y2} to b
        set AppleScript's text item delimiters to linefeed
        return {u, m, x1, y1, x2, y2, n} as text
        """

    /// Off the main thread: AEDeterminePermissionToAutomateTarget can wait on the browser.
    static func frontTab(_ params: [String: Any]) -> Outcome {
        let appId = params["app_id"] as! String
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier: appId)
        guard !apps.isEmpty else {
            return .failure(code: "process_gone", message: "no running app has that app id")
        }
        guard appId == safari || appId == chrome else { return .success(["url_host": NSNull(), "incognito": NSNull(), "window_id": NSNull()]) }
        if let code = failure(permission(appId, ask: false)) { return .failure(code: code, message: "the tab of that app cannot be read") }
        let read = front(appId: appId, output: AppleScript.run(appId == safari ? safariSource : chromeSource).output)
        let info = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let id = read.window.flatMap { window($0.bounds, title: $0.title, in: info.compactMap { Windows.window($0, titles: true) },
                                              pids: Set(apps.map(\.processIdentifier))) }
        return .success(["url_host": JSON.optional(read.tab.host), "incognito": JSON.optional(read.tab.incognito),
                         "window_id": JSON.optional(id)])
    }

    /// The script's output: the tab, and the front window's bounds and title; window nil when they cannot be read.
    static func front(appId: String, output: String?) -> (tab: (host: String?, incognito: Bool?), window: (bounds: CGRect, title: String)?) {
        let lines = output?.components(separatedBy: "\n") ?? []
        guard lines.count >= 7 else { return (tab(appId: appId, url: nil, mode: nil), nil) }
        let tab = tab(appId: appId, url: lines[0], mode: appId == chrome ? lines[1] : nil)
        let edges = lines[2...5].compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
        guard edges.count == 4, edges[2] > edges[0], edges[3] > edges[1] else { return (tab, nil) }
        let bounds = CGRect(x: edges[0], y: edges[1], width: edges[2] - edges[0], height: edges[3] - edges[1])
        return (tab, (bounds, lines[6...].joined(separator: "\n")))
    }

    /// The one layer-0 window of `pids` with these bounds whose title, where the list has one, is `title`; nil when none
    /// or more than one is.
    static func window(_ bounds: CGRect, title: String, in windows: [Windows.Window], pids: Set<Int32>) -> Int? {
        let near = { (a: CGFloat, b: CGFloat) in abs(a - b) <= 1 }
        let found = windows.filter {
            pids.contains($0.pid) && $0.layer == 0 && ($0.title == nil || $0.title == title)
                && near($0.bounds.minX, bounds.minX) && near($0.bounds.minY, bounds.minY)
                && near($0.bounds.width, bounds.width) && near($0.bounds.height, bounds.height)
        }
        return found.count == 1 ? found[0].id : nil
    }

    static let all = [safari, chrome]

    /// With `ask`, shows the Automation prompt for that browser while the decision is still open; waits for the answer.
    /// Without it, a browser that does not answer in 2 s reads as one that is not running: a hung app never answers,
    /// and the op this runs in would never return.
    static func permission(_ appId: String, ask: Bool) -> OSStatus {
        let determine = { Permissions.automate(appId, ask: ask) }
        return ask ? determine() : bounded(appId, seconds: 2, determine) ?? OSStatus(procNotFound)
    }

    /// A read that is out, and its answer once it came.
    private final class Pending {
        let done = DispatchGroup()
        var answer: Any?
    }

    private static let pendingLock = NSLock()
    private static var pending: [String: Pending] = [:]

    /// `read`'s answer, or nil when it does not come within `seconds`. While a read of `key` is still out, none is
    /// started and the call waits for that one's answer, so one hung app holds one thread. Every read of a key gives one type.
    static func bounded<T>(_ key: String, seconds: Double, _ read: @escaping () -> T) -> T? {
        let (out, first) = pendingLock.withLock { () -> (Pending, Bool) in
            if let out = pending[key] { return (out, false) }
            let out = Pending()
            out.done.enter()
            pending[key] = out
            return (out, true)
        }
        if first {
            DispatchQueue.global().async {
                let value = read()
                pendingLock.withLock {
                    out.answer = value
                    pending[key] = nil
                }
                out.done.leave()
            }
        }
        guard out.done.wait(timeout: .now() + seconds) == .success else { return nil }
        return pendingLock.withLock { out.answer as? T }
    }

    /// browser.front_tab's error code for a permission reading, nil when granted.
    static func failure(_ status: OSStatus) -> String? {
        switch Int(status) {
        case Int(noErr): nil
        case Int(procNotFound): "process_gone"
        case Int(errAEEventWouldRequireUserConsent): "automation_undetermined"
        default: "automation_denied"
        }
    }

    /// permissions.status' browserAutomation from the readings of the browsers: one refused is denied, then one undecided
    /// is notDetermined; one that is not running tells nothing.
    static func automation(_ statuses: [OSStatus]) -> String {
        let codes = statuses.map(failure)
        if codes.contains("automation_denied") { return "denied" }
        if codes.contains("automation_undetermined") { return "notDetermined" }
        return codes.contains(where: { $0 == nil }) ? "granted" : "notDetermined"
    }

    /// Safari's dictionary has no private-window property; Chrome's mode is "normal" or "incognito".
    static func tab(appId: String, url: String?, mode: String?) -> (host: String?, incognito: Bool?) {
        let host = url.flatMap { URLComponents(string: $0)?.host }.flatMap { $0.isEmpty ? nil : $0 }
        if appId == safari { return (host, nil) }
        switch mode {
        case "incognito": return (nil, true)
        case "normal": return (host, false)
        default: return (nil, nil)
        }
    }
}
