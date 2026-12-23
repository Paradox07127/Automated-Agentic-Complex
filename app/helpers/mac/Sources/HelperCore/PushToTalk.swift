import Carbon.HIToolbox
import CoreGraphics
import Foundation

/// `ptt.register` and `ptt.unregister`: a Carbon hot key
/// with its press and release, or `right_option`'s key state read every 50 ms.
enum PushToTalk {
    private enum Combo: Equatable {
        /// `kVK_*` key code plus `cmdKey`/`optionKey`/`controlKey`/`shiftKey` bits.
        case carbon(keyCode: UInt32, modifiers: UInt32)
        /// The right Option key held on its own; Carbon can't register a modifier alone.
        case rightOption
    }

    private static func parse(_ text: String) -> Combo? {
        if text.lowercased() == "right_option" { return .rightOption }
        let parts = text.lowercased().split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        // Space, a letter, a digit or F1–F12, as the shell's canonicalHotkey takes.
        guard let keyName = parts.last, keyName == "space" || keyName.count == 1 || keyName.hasPrefix("f"),
              let keyCode = ControlKeys.codes[keyName] else { return nil }
        var modifiers = 0
        for part in parts.dropLast() {
            switch part {
            case "command", "cmd": modifiers |= cmdKey
            case "option", "alt": modifiers |= optionKey
            case "control", "ctrl": modifiers |= controlKey
            case "shift": modifiers |= shiftKey
            default: return nil
            }
        }
        return .carbon(keyCode: UInt32(keyCode), modifiers: UInt32(modifiers))
    }

    /// The replay's switch for right_option's no-grant path on a Mac that has Input Monitoring.
    private static let deniedForTests = ProcessInfo.processInfo.environment["AC_HELPER_INPUT_DENIED"] != nil
    private static let state = WatchState()
    private static var combo: Combo?
    private static var hotKey: EventHotKeyRef?
    private static var handler: EventHandlerRef?
    /// right_option's key state poll, or the Carbon event pump: without NSApplication nothing dispatches the hot key events.
    private static var timer: Timer?
    private static var down = false
    private static var started = 0
    /// When the held key went down, and whether ptt.typed went out for this hold.
    private static var pressedAt: TimeInterval = 0
    private static var typed = false

    /// Main thread. A new combo replaces the old one only once it is registered; the same combo again changes nothing.
    static func register(_ params: [String: Any]) throws(Outcome) -> Outcome {
        let name = params["combo"] as! String
        guard let wanted = parse(name) else { throw .failure(code: "bad_hotkey", message: "the combo has a part this helper does not know") }
        if wanted == combo { return .success(["registered": true]) }
        var registered: EventHotKeyRef?
        switch wanted {
        case .rightOption:
            guard !deniedForTests, CGPreflightListenEventAccess() else {
                throw .failure(code: "permission_denied", message: "right_option needs the Input Monitoring grant")
            }
        case let .carbon(keyCode, modifiers):
            installHandler()
            // Exclusive, so that another app's exclusive registration of the combo shows as hotkey_taken.
            let status = RegisterEventHotKey(keyCode, modifiers, EventHotKeyID(signature: OSType(0x4546_5654), id: 1),
                                             GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &registered)
            guard status == noErr, registered != nil else {
                if hotKey == nil, let handler {
                    RemoveEventHandler(handler)
                    self.handler = nil
                }
                throw status == OSStatus(eventHotKeyInvalidErr)
                    ? .failure(code: "bad_hotkey", message: "Carbon refused the combo (\(status))")
                    : .failure(code: "hotkey_taken", message: "another app holds \(name) (\(status))")
            }
        }
        stop(keepingHandler: registered != nil)
        combo = wanted
        hotKey = registered
        started = state.start()
        let pumped = Timer(timeInterval: 0.05, repeats: true) { _ in wanted == .rightOption ? poll() : pump() }
        pumped.tolerance = 0.0025
        RunLoop.main.add(pumped, forMode: .common)
        timer = pumped
        return .success(["registered": true])
    }

    /// Main thread.
    static func unregister(_ params: [String: Any]) -> Outcome {
        let had = combo != nil
        stop(keepingHandler: false)
        return .success(["unregistered": had])
    }

    /// No event of the old combo follows, not even the release of a held key.
    private static func stop(keepingHandler: Bool) {
        state.stop()
        timer?.invalidate()
        timer = nil
        if let hotKey { UnregisterEventHotKey(hotKey) }
        hotKey = nil
        if !keepingHandler, let handler {
            RemoveEventHandler(handler)
            self.handler = nil
        }
        combo = nil
        down = false
    }

    private static func installHandler() {
        guard handler == nil else { return }
        var types = [EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
                     EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased))]
        InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
            guard let event else { return OSStatus(eventNotHandledErr) }
            PushToTalk.changed(GetEventKind(event) == UInt32(kEventHotKeyPressed))
            return noErr
        }, types.count, &types, nil, &handler)
    }

    /// Dispatches the queued Carbon events, the hot key's among them, as NSApplication's event loop would.
    private static func pump() {
        var event: EventRef?
        while ReceiveNextEvent(0, nil, kEventDurationNoWait, true, &event) == noErr, let next = event {
            SendEventToEventTarget(next, GetEventDispatcherTarget())
            ReleaseEvent(next)
            event = nil
        }
    }

    private static func poll() {
        poll(pressed: CGEventSource.keyState(.combinedSessionState, key: CGKeyCode(kVK_RightOption)),
             sinceKey: { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .keyDown) },
             now: ProcessInfo.processInfo.systemUptime)
    }

    /// One read of right_option: whether it is down, and the seconds since the last key went down.
    static func poll(pressed: Bool, sinceKey: () -> TimeInterval, now: TimeInterval) {
        // A key typed since the press means Option typing, not speaking. Read before the release
        // too, for a key typed since the previous poll.
        if down, !typed, sinceKey() < now - pressedAt {
            typed = true
            let generation = started
            Events.emit("ptt.typed", [:], live: { state.live(generation) })
        }
        changed(pressed, at: now)
    }

    /// One ptt.down per press and one ptt.up per release; a held key's repeats send nothing.
    private static func changed(_ pressed: Bool, at now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard pressed != down else { return }
        down = pressed
        if pressed {
            // right_option's press came up to one poll before the poll that saw it.
            pressedAt = now - 0.05
            typed = false
        }
        let generation = started
        Events.emit(pressed ? "ptt.down" : "ptt.up", [:], live: { state.live(generation) })
    }
}
