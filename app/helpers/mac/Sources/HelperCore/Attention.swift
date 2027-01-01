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
    private static let lock = NSLock()
    private static var categories: [String: String?] = [:]
    private static var gpuBase: (pid: pid_t, gpuNs: UInt64, wallNs: UInt64)?
    private static var gpuLast: Double?

    /// Whether the focus is in no password control, which can give it to a plain child: checks the chain without reading
    /// values or selections. Nil when it could not be read, as in a browser whose tree is not built.
    static func clearFocus(_ element: AXUIElement?) -> Bool? {
        guard let element, let pid = AX.pid(element), !AX.skipped(pid) else { return nil }
        let reader = AXReader(pid: pid, limit: AX.probe), begin = Date()
        let id = reader.identity(element).id
        if !AXOps.secureOrUnder(element, id, reader, since: begin), !reader.timedOut { return true }
        return AXOps.secureOrUnder(element, id, reader, unread: false) ? false : nil
    }

    /// `clearFocus` of the focus `reader` just read; true too when it read that nothing has it, as on Windows.
    static func focusClear(_ element: AXUIElement?, _ reader: AXReader) -> Bool? {
        element == nil && !reader.timedOut && reader.failures == 0 ? true : clearFocus(element)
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
        /// Fullscreen when the front window covers a display, as the shell's coversDisplay reads it.
        var mode: String?
        if !signalsOnly, let app = frontApp {
            let pid = app.processIdentifier
            let window = frontWindow(windows, pid: pid) {
                guard AX.trusted, !AX.skipped(pid) else { return nil }
                let reader = AXReader(pid: pid, limit: AX.probe)
                guard let focused = reader.element(reader.app(), kAXFocusedWindowAttribute) else { return nil }
                return reader.frame(focused)
            }
            mode = window.map { w in displays().contains { w.bounds.contains($0) } } == true ? "fullscreen" : "windowed"
            front = ["pid": Int(pid), "name": JSON.optional(app.localizedName), "app_id": JSON.optional(app.bundleIdentifier),
                     "window": JSON.optional(window.map { Windows.json($0, titles: titles, ids: ids) }), "category": JSON.optional(category(app))]
            if titles { front!["focused_window_title"] = JSON.optional(AX.trusted ? AXOps.focusedWindow(pid)?.title : nil) }
        }
        let mouse = signalsOnly ? nil : CGEvent(source: nil)?.location
        let under = mouse.flatMap { p in windows.first { $0.alpha > 0 && $0.bounds.contains(p) } }
        let focus = signalsOnly ? (role: nil, windowRole: nil, windowSubrole: nil) : focusRoles()
        var result: [String: Any] = [
            "ts": Date().timeIntervalSince1970, "front": front ?? NSNull(),
            "mouse_window": under.map { Windows.json($0, titles: titles, ids: ids) } ?? NSNull(),
            "idle_s": CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!),
            "locked": locked(CGSessionCopyCurrentDictionary() as? [String: Any], screenSaverActive: screenSaverActive()), "secure_input": IsSecureEventInputEnabled(),
            "focus_role": JSON.optional(focus.role), "focus_window_role": JSON.optional(focus.windowRole),
            "focus_window_subrole": JSON.optional(focus.windowSubrole),
            "camera_active": JSON.optional(media ? Devices.cameraActive() : nil), "mic_active": JSON.optional(media ? Devices.micActive() : nil),
            "audio_clients": NSNull(), "input_counters": NSNull(), "input_idles": NSNull(),
            "video_pids": JSON.optional(media ? videoPids()?.sorted().map(Int.init) : nil),
            "front_gpu_busy": JSON.optional(media ? frontApp.flatMap { gpuBusy(pid: $0.processIdentifier) } : nil),
            "capture_indicator": JSON.optional(media ? captureIndicatorShown() : nil),
            "screen_mode": JSON.optional(mode),
        ]
        if flag(params, "guard_focus") {
            let reader = AXReader(pid: 0, limit: AX.probe)
            result["focus_clear"] = JSON.optional(IsSecureEventInputEnabled() ? false : AX.trusted
                ? focusClear(reader.element(AX.systemWide, kAXFocusedUIElementAttribute), reader) : nil)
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
        NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.ScreenSaver.Engine").contains { !$0.isTerminated }
    }

    private static func displays() -> [CGRect] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
        return ids.prefix(Int(count)).map { CGDisplayBounds($0) }
    }

    private static func category(_ app: NSRunningApplication) -> String? {
        guard let id = app.bundleIdentifier else { return nil }
        if let known = lock.withLock({ categories[id] }) { return known }
        let found = app.bundleURL.flatMap { Bundle(url: $0)?.infoDictionary?["LSApplicationCategoryType"] as? String }
        lock.withLock { categories[id] = .some(found) }
        return found
    }

    /// The focused element's role, and its window's or sheet's: its AXWindow, else the first window or sheet from itself up
    /// the AXParent chain. Nil without the grant.
    private static func focusRoles() -> (role: String?, windowRole: String?, windowSubrole: String?) {
        guard AX.trusted else { return (nil, nil, nil) }
        guard let focused = AXReader(pid: 0, limit: AX.text).element(AX.systemWide, kAXFocusedUIElementAttribute),
              let pid = AX.pid(focused), !AX.skipped(pid) else { return (nil, nil, nil) }
        let reader = AXReader(pid: pid, limit: AX.text, deadline: Date().addingTimeInterval(0.5))
        let role = reader.string(focused, kAXRoleAttribute)
        if let window = reader.element(focused, kAXWindowAttribute) {
            let d = reader.describe(window)
            return (role, d.role, d.subrole)
        }
        var current: AXUIElement? = focused
        for _ in 0...16 {
            guard let element = current else { break }
            let d = reader.describe(element)
            if d.role == "AXWindow" || d.role == "AXSheet" { return (role, d.role, d.subrole) }
            current = reader.parent(element)
        }
        return (role, nil, nil)
    }

    /// Apps holding a display-sleep assertion; one held for another process counts for that process's app.
    private static func videoPids() -> Set<pid_t>? {
        var byPid: Unmanaged<CFDictionary>?
        guard IOPMCopyAssertionsByProcess(&byPid) == kIOReturnSuccess else { return nil }
        // No dictionary: no process holds one.
        let all = byPid?.takeRetainedValue() as NSDictionary? ?? [:]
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
        guard let accelerator = SystemUsage.accelerator(of: [pid]) else { return nil }
        let gpu = accelerator.time[pid] ?? 0
        return lock.withLock {
            if let base = gpuBase, base.wallNs >= wall { return base.pid == pid ? gpuLast : nil }
            if let base = gpuBase, base.pid == pid {
                gpuLast = gpuShare(from: base.gpuNs, to: gpu, over: wall - base.wallNs)
            } else {
                gpuLast = nil
            }
            gpuBase = (pid, gpu, wall)
            return gpuLast
        }
    }

    /// Nil when the process's sum fell: it is over its open GPU clients, and one closed.
    static func gpuShare(from before: UInt64, to now: UInt64, over wallNs: UInt64) -> Double? {
        now >= before ? min(1, Double(now - before) / Double(wallNs)) : nil
    }

    /// The indicator among MenuBarAgent's own items: window > group > hosting view > item. Nil without the grant.
    private static func captureIndicatorShown() -> Bool? {
        guard AX.trusted, let agent = NSRunningApplication.runningApplications(withBundleIdentifier: menuBarAgent).first else { return nil }
        let pid = agent.processIdentifier
        guard !AX.skipped(pid) else { return nil }
        return captureIndicatorShown(AXReader(pid: pid, limit: AX.probe, deadline: Date().addingTimeInterval(0.5)))
    }

    /// Nil too when `reader` ended before every item was read.
    static func captureIndicatorShown(_ reader: AXReader) -> Bool? {
        var level = reader.elements(reader.app(), kAXWindowsAttribute)
        for depth in 0..<4 {
            var next: [AXUIElement] = []
            for element in level {
                if depth == 3 {
                    if reader.string(element, kAXIdentifierAttribute) == captureIndicator { return true }
                    continue
                }
                // Other apps' status items sit under MenuBarAgent's groups as their own AXApplication.
                next += reader.elements(element, kAXChildrenAttribute).filter { AX.pid($0) == reader.pid }
            }
            if reader.expired || reader.failures > 0 { return nil }
            level = next
        }
        return false
    }
}

/// Camera, microphone and audio-client reads from the HAL without opening any device.
enum Devices {
    private static func anyActive(_ states: [Bool?]) -> Bool? {
        if states.contains(true) { return true }
        return states.contains(nil) ? nil : false
    }

    static func cameraActive() -> Bool? {
        let system = CMIOObjectID(kCMIOObjectSystemObject)
        var address = CMIOObjectPropertyAddress(mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyDevices),
                                                mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
                                                mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
        var size: UInt32 = 0, used: UInt32 = 0
        guard CMIOObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return nil }
        var ids = [CMIOObjectID](repeating: 0, count: Int(size) / MemoryLayout<CMIOObjectID>.size)
        guard CMIOObjectGetPropertyData(system, &address, 0, nil, size, &used, &ids) == noErr else { return nil }
        address.mSelector = CMIOObjectPropertySelector(kCMIODevicePropertyDeviceIsRunningSomewhere)
        return anyActive(ids.prefix(Int(used) / MemoryLayout<CMIOObjectID>.size).map { id in
            var running: UInt32 = 0, used: UInt32 = 0
            guard CMIOObjectGetPropertyData(id, &address, 0, nil, UInt32(MemoryLayout<UInt32>.size), &used, &running) == noErr else { return nil }
            return running != 0
        })
    }

    /// Unknown while the helper records, since its own input would count.
    static func micActive() -> Bool? {
        if Mic.active { return nil }
        guard let ids = HAL.objects(kAudioHardwarePropertyDevices) else { return nil }
        return anyActive(ids.map { id in
            recording(input: HAL.hasStreams(id, kAudioObjectPropertyScopeInput), output: HAL.hasStreams(id, kAudioObjectPropertyScopeOutput),
                      running: HAL.uint32(id, kAudioDevicePropertyDeviceIsRunningSomewhere).map { $0 != 0 })
        })
    }

    /// Whether a device records, from which streams it has and whether it runs; nil when one that could not be read decides it.
    static func recording(input: Bool?, output: Bool?, running: Bool?) -> Bool? {
        if input == false || running == false { return false }
        // A device that also has output may only be playing.
        return input == true && output == false ? running : nil
    }

    /// The HAL's process objects: processes with audio I/O open. Nil when one's pid or input state can't be read.
    static func audioClients() -> [[String: Any]]? {
        guard let ids = HAL.objects(kAudioHardwarePropertyProcessObjectList) else { return nil }
        var clients: [[String: Any]] = []
        for id in ids {
            guard let raw = HAL.uint32(id, kAudioProcessPropertyPID), let input = HAL.uint32(id, kAudioProcessPropertyIsRunningInput) else { return nil }
            let pid = Int32(bitPattern: raw)
            guard pid > 0 else { continue }
            let app = NSRunningApplication(processIdentifier: pid)
            clients.append(["pid": Int(pid), "app_id": JSON.optional(HAL.string(id, kAudioProcessPropertyBundleID).flatMap { $0.isEmpty ? nil : $0 } ?? app?.bundleIdentifier),
                            "name": JSON.optional(app?.localizedName), "running_input": input != 0,
                            "running_output": JSON.optional(HAL.uint32(id, kAudioProcessPropertyIsRunningOutput).map { $0 != 0 })])
        }
        return clients
    }

}

enum HAL {
    static let system = AudioObjectID(kAudioObjectSystemObject)

    private static func address(_ selector: AudioObjectPropertySelector,
                                _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    }

    static func uint32(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32? {
        var a = address(selector)
        var value: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        return AudioObjectGetPropertyData(id, &a, 0, nil, &size, &value) == noErr ? value : nil
    }

    static func string(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
        var a = address(selector)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        return AudioObjectGetPropertyData(id, &a, 0, nil, &size, &value) == noErr ? value?.takeRetainedValue() as String? : nil
    }

    static func objects(_ selector: AudioObjectPropertySelector) -> [AudioObjectID]? {
        var a = address(selector)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &a, 0, nil, &size) == noErr else { return nil }
        var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &a, 0, nil, &size, &ids) == noErr else { return nil }
        return Array(ids.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
    }

    static func hasStreams(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Bool? {
        var a = address(kAudioDevicePropertyStreams, scope)
        var size: UInt32 = 0
        return AudioObjectGetPropertyDataSize(id, &a, 0, nil, &size) == noErr ? size > 0 : nil
    }
}

enum Modifiers {
    static func read(_ params: [String: Any]) -> Outcome {
        let flags = CGEventSource.flagsState(.combinedSessionState)
        return .success(["alt": flags.contains(.maskAlternate), "shift": flags.contains(.maskShift),
                         "control": flags.contains(.maskControl), "meta": flags.contains(.maskCommand)])
    }
}

/// `browser.front_tab`. Its AppleScripts are sent only when Automation is already granted, so it never prompts.
enum Browser {
    static let safari = "com.apple.Safari"
    static let chrome = "com.google.Chrome"
    /// The browsers whose script tells a private window; the shell's `ASKED` names the same ones.
    static let scripted = [chrome]
    // A hung browser must not hold the request past 1 s. It prints the tab's URL, the window's mode, the front window's
    // bounds and its title, a line each; a script's window id is not known to be a CGWindowID, so bounds and title name it.
    private static func source(_ appId: String) -> String { """
        with timeout of 1 second
            tell application id "\(appId)"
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
        """ }

    /// Off the main thread: AEDeterminePermissionToAutomateTarget can wait on the browser.
    static func frontTab(_ params: [String: Any], _ cancelled: () -> Bool) throws(Outcome) -> Outcome {
        let appId = params["app_id"] as! String
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier: appId)
        guard !apps.isEmpty else { throw .failure(code: "process_gone", message: "no running app has that app id") }
        let pids = Set(apps.map(\.processIdentifier))
        if let id = JSON.int(params["window_id"]) { return .success(page(of: id, appId: appId, pids: pids, cancelled)) }
        guard scripted.contains(appId) else { return .success(["url_host": NSNull(), "incognito": NSNull(), "window_id": NSNull()]) }
        if let code = failure(permission(appId)) { throw .failure(code: code, message: "the tab of that app cannot be read") }
        let read = front(AppleScript.run(source(appId)))
        let info = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let id = read.window.flatMap { window($0.bounds, title: $0.title, in: info.compactMap { Windows.window($0, titles: true) }, pids: pids) }
        return .success(["url_host": JSON.optional(read.tab.host), "incognito": JSON.optional(read.tab.incognito),
                         "window_id": JSON.optional(id)])
    }

    static func front(_ output: String?) -> (tab: (host: String?, incognito: Bool?), window: (bounds: CGRect, title: String)?) {
        let lines = output?.components(separatedBy: "\n") ?? []
        guard lines.count >= 7 else { return ((nil, nil), nil) }
        let tab = tab(url: lines[0], mode: lines[1])
        let edges = lines[2...5].compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
        guard edges.count == 4, edges[2] > edges[0], edges[3] > edges[1] else { return (tab, nil) }
        let bounds = CGRect(x: edges[0], y: edges[1], width: edges[2] - edges[0], height: edges[3] - edges[1])
        return (tab, (bounds, lines[6...].joined(separator: "\n")))
    }

    /// The one layer-0 window of `pids` with these bounds whose title, where the list has one, is `title`; nil when none
    /// or more than one is.
    static func window(_ bounds: CGRect, title: String, in windows: [Windows.Window], pids: Set<Int32>) -> Int? {
        let found = windows.filter {
            pids.contains($0.pid) && $0.layer == 0 && ($0.title == nil || $0.title == title) && $0.bounds.near(bounds, 1)
        }
        return found.count == 1 ? found[0].id : nil
    }

    private static let privateLock = NSLock()
    /// Whether each window is private as its browser's script told, by window id: a window never changes it.
    private static var privates: [Int: Bool] = [:]
    /// The windows whose own title was read without the mark of a private one. A title with it is read again each time, for a
    /// page can bring such words.
    private static var plain: Set<Int> = []

    /// The answer for the window `id`: its page by Accessibility, else by the script while it is the app's front window. A
    /// private window's site is not told.
    private static func page(of id: Int, appId: String, pids: Set<Int32>, _ cancelled: () -> Bool) -> [String: Any] {
        let windows = Windows.onScreen().filter { pids.contains($0.pid) && $0.layer == 0 }
        guard let window = windows.first(where: { $0.id == id }) else {
            return ["url_host": NSNull(), "incognito": NSNull(), "window_id": NSNull()]
        }
        var secret = privateLock.withLock { privates[id] }, host: String?, titled: Bool?
        if secret != true, AX.trusted {
            (host, titled) = page(window, appId: appId, known: privateLock.withLock { secret == false || plain.contains(id) }, cancelled)
            if titled == true { secret = true } else if titled == false { privateLock.withLock { _ = plain.insert(id) } }
        }
        if secret != true, host == nil || secret == nil, scripted.contains(appId), windows.first?.id == id, !cancelled(),
           failure(permission(appId)) == nil {
            let read = front(AppleScript.run(source(appId)))
            if let seen = read.window, self.window(seen.bounds, title: seen.title, in: windows, pids: pids) == id {
                host = host ?? read.tab.host
                secret = secret ?? read.tab.incognito
                if let told = read.tab.incognito { privateLock.withLock { privates[id] = told } }
            }
        }
        let tab = told(host, incognito: secret)
        return ["url_host": JSON.optional(tab.host), "incognito": JSON.optional(tab.incognito), "window_id": id]
    }

    /// The window's site, and whether it is private by its title or, in Safari, its address field: false only where the browser
    /// always marks its title. While the title is not the window's own the site is nil, unless the window is `known` not to be
    /// private. Asks again while a browser just told to builds its first tree, within the op's 2 s.
    private static func page(_ window: Windows.Window, appId: String, known: Bool, _ cancelled: () -> Bool) -> (host: String?, isPrivate: Bool?) {
        AccessibilitySwitch.turnOn(window.pid, browsers: true)
        let end = Date().addingTimeInterval(1.2)
        while true {
            guard !cancelled(), !AX.skipped(window.pid) else { return (nil, nil) }
            let reader = AXReader(pid: window.pid, limit: AX.text, deadline: Date().addingTimeInterval(0.5))
            if let element = element(of: window, reader) {
                let told = known ? false : isPrivate(title: reader.string(element, kAXTitleAttribute), appId: appId, own: window.title)
                if told == true { return (nil, true) }
                if let told {
                    var host = host(reader.string(element, kAXDocumentAttribute))
                    if host == nil || appId == safari {
                        let read = walk(element, reader)
                        if appId == safari, read.fields.contains(where: SafariWords.shared.fields.contains) { return (nil, true) }
                        host = host ?? read.host
                    }
                    if host != nil { return (host, nameOf(appId) == nil ? nil : told) }
                }
            }
            guard AccessibilitySwitch.settling(window.pid) != nil, Date() < end else { return (nil, nil) }
            Thread.sleep(forTimeInterval: 0.1)
        }
    }

    /// The AX window of `window`; of several with its frame, the one whose title begins as its own does.
    private static func element(of window: Windows.Window, _ reader: AXReader) -> AXUIElement? {
        let found = reader.elements(reader.app(), kAXWindowsAttribute).filter { reader.frame($0)?.near(window.bounds, 2) == true }
        if found.count < 2 { return found.first }
        guard let title = window.title, !title.isEmpty else { return nil }
        let named = found.filter { reader.string($0, kAXTitleAttribute)?.hasPrefix(title) == true }
        return named.count == 1 ? named[0] : nil
    }

    /// The site of the largest page in the window, and what its text fields outside the pages are called.
    private static func walk(_ window: AXUIElement, _ reader: AXReader) -> (host: String?, fields: [String]) {
        var queue = [window], next = 0, fields: [String] = [], best: (host: String, area: CGFloat)?
        while next < queue.count, next < 400, !reader.expired {
            let item = queue[next]
            next += 1
            let values = reader.attributes(item, [kAXRoleAttribute, kAXChildrenAttribute, kAXDescriptionAttribute, "AXURL"])
            switch values[0] as? String {
            case "AXWebArea":
                guard let host = host((values[3] as? URL)?.absoluteString) else { continue }
                let size = reader.frame(item).map { $0.width * $0.height } ?? 0
                // A page without a site beside one that has one, such as developer tools, does not stand for the window.
                if best == nil || best!.host.isEmpty && !host.isEmpty || best!.host.isEmpty == host.isEmpty && size > best!.area { best = (host, size) }
            case kAXTextFieldRole, kAXComboBoxRole:
                if let name = values[2] as? String { fields.append(name) }
            default: queue += (values[1] as? [AXUIElement]) ?? []
            }
        }
        return (best?.host, fields)
    }

    /// The site of a page's address: "" for a page without one, nil without an address.
    static func host(_ address: String?) -> String? {
        guard var address, !address.isEmpty else { return nil }
        for wrapper in ["view-source:", "blob:", "filesystem:"] where address.hasPrefix(wrapper) { address.removeFirst(wrapper.count) }
        guard let url = URLComponents(string: address), let host = url.host else { return "" }
        // `chrome://settings` and an extension's id are no sites; Safari's reader keeps the site under a scheme of its own.
        return ["http", "https"].contains(url.scheme?.lowercased()) || host.contains(".") ? host : ""
    }

    /// The browsers that write their name after a normal window's title, and that name.
    private static func nameOf(_ appId: String) -> String? {
        [("com.google.Chrome", "Chrom"), ("org.chromium.Chromium", "Chrom"), ("com.microsoft.edgemac", "Microsoft Edge"), ("com.brave.Browser", "Brave")]
            .first { appId.hasPrefix($0.0) }?.1
    }

    /// Whether the AX title of a window says that it is private; `own` is its title in the window list, where a browser adds
    /// nothing. nil: the title is not the window's, as while a dialog in it has the focus. Each browser is judged by its own
    /// marks at the place it writes them, for a page can be named like any of them.
    static func isPrivate(title: String?, appId: String, own: String?) -> Bool? {
        func visible(_ text: String?) -> String {
            String(String.UnicodeScalarView((text ?? "").unicodeScalars.filter { !(0x200b...0x200f).contains($0.value) && $0 != "\u{2060}" && $0 != "\u{feff}" }))
        }
        let title = visible(title), own = visible(own)
        func has(_ pattern: String) -> Bool { title.range(of: pattern, options: .regularExpression) != nil }
        if appId == safari { return SafariWords.shared.titles.contains { title == $0.whole || title.hasPrefix($0.before) && title.hasSuffix($0.after) } }
        if ["org.mozilla.", "org.torproject.", "app.zen-browser.", "net.waterfox.", "net.librewolf.", "io.gitlab.librewolf"].contains(where: appId.hasPrefix) {
            // browser-main-private-suffix-for-content in Firefox's browser.ftl: en, zh-CN, zh-TW, ja.
            return ["Private Browsing", "隐私浏览", "隱私瀏覽模式", "プライベートブラウジング"].contains { title.hasSuffix(" — " + $0) }
        }
        guard let name = nameOf(appId) else {
            return (appId.hasPrefix("com.vivaldi.") || appId.hasPrefix("com.operasoftware.")) && has(#"[-–—] (Vivaldi|Opera)( \w+)? ?[(（][^()（）]+[)）]$"#)
        }
        if !title.isEmpty, title == own { return false }
        switch name {
        case "Chrom":
            if let mark = title.range(of: #"[(（][^()（）]+[)）]$"#, options: .regularExpression),
               C12Ops.incognitoWords.contains(title[mark].dropFirst().dropLast().lowercased()) { return true }
        case "Brave": if has(#"[-–—] Brave( \w+)? ?[(（][^()（）]+[)）]$"#) { return true }
        default: if has(#" - \[InPrivate\]( [-–—] .*Microsoft Edge.*)?$|[(（]InPrivate[)）]$"#) { return true }
        }
        return has(#"[-–—:]\s.*"# + name) ? false : nil
    }

    /// Safari's own words for a private window in every language macOS has, read from its framework.
    struct SafariWords {
        static let shared = SafariWords(resources: "/System/Library/PrivateFrameworks/Safari.framework/Versions/A/Resources")
        /// A window title without a page, and what stands around the page's name in one with a page.
        var titles: [(whole: String, before: String, after: String)] = []
        var fields: Set<String> = []

        init(resources: String) {
            let folders = (try? FileManager.default.contentsOfDirectory(atPath: resources)) ?? []
            for folder in folders where folder.hasSuffix(".lproj") {
                guard let words = NSDictionary(contentsOfFile: "\(resources)/\(folder)/Localizable.strings") as? [String: Any] else { continue }
                if let field = words["smart search field in a private window"] as? String { fields.insert(field) }
                let parts = (words["%@, Private Browsing"] as? String)?.components(separatedBy: "%@") ?? []
                if parts.count == 2, let whole = words["Private Browsing (window title)"] as? String, !(parts[0] + parts[1]).isEmpty {
                    titles.append((whole, parts[0], parts[1]))
                }
            }
        }
    }

    /// The Automation decision for the browser. One that does not answer in 2 s reads as one that is not running: a hung app
    /// never answers, and the op this runs in would never return.
    static func permission(_ appId: String) -> OSStatus {
        bounded(appId, seconds: 2) { Permissions.automate(appId, ask: false) } ?? OSStatus(procNotFound)
    }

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

    private static func failure(_ status: OSStatus) -> String? {
        switch Int(status) {
        case Int(noErr): nil
        case Int(procNotFound): "process_gone"
        case Int(errAEEventWouldRequireUserConsent): "automation_undetermined"
        default: "automation_denied"
        }
    }

    /// permissions.status' browserAutomation: one browser refused is denied, then one undecided is notDetermined; one that is
    /// not running tells nothing.
    static func automation() -> String {
        let codes = scripted.map { failure(permission($0)) }
        return codes.contains("automation_denied") ? "denied"
            : codes.contains("automation_undetermined") || !codes.contains(nil) ? "notDetermined" : "granted"
    }

    /// The site is told only for a window known not to be private.
    static func tab(url: String, mode: String) -> (host: String?, incognito: Bool?) {
        switch mode {
        case "incognito": return (nil, true)
        case "normal": return told(host(url), incognito: false)
        default: return (nil, nil)
        }
    }

    /// Without its site a window is not told as ordinary, whatever was known of it before: the site may be excluded.
    static func told(_ host: String?, incognito: Bool?) -> (host: String?, incognito: Bool?) {
        incognito == true ? (nil, true) : (host, host == nil ? nil : incognito)
    }
}
