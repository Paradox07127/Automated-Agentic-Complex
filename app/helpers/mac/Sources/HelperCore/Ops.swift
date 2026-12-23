import Foundation

/// What a running handler asks its session about its request.
struct Request {
    /// The request was cancelled meanwhile: before the commit its answer is dropped then; after it its own answer goes.
    let cancelled: () -> Bool
    /// The handler's step right before a side effect: false when the request was cancelled, else a cancel is too late from
    /// now on and the handler's own answer is written.
    let commit: () -> Bool
}

/// An implemented op. `params` has passed the ops.json check, so required fields are there with their types.
struct Handler {
    /// AppKit's ops (NSScreen, NSWorkspace, NSPasteboard), the push-to-talk key and the watches run on the main thread; the others on a
    /// concurrent queue.
    let onMain: Bool
    let run: ([String: Any], Request) -> Outcome
    /// Runs under the session's lock right after a success answer is written, so that events can follow it.
    var answered: (([String: Any]) -> Void)?
    /// Runs under the session's lock when a success answer could not be written and `internal` went instead.
    var undelivered: (([String: Any]) -> Void)?
    /// The serial queue of ops that run in request order, each one's answer and `answered` before the next one runs.
    var queue: DispatchQueue?

    /// An op that does not stop part way commits as it starts.
    init(onMain: Bool, run: @escaping ([String: Any]) -> Outcome, answered: (([String: Any]) -> Void)? = nil,
         queue: DispatchQueue? = nil) {
        self.onMain = onMain
        self.run = { params, request in request.commit() ? run(params) : .cancelled }
        self.answered = answered
        self.queue = queue
    }

    /// An op without side effects, which stops when cancelled.
    init(onMain: Bool, cancellable: @escaping ([String: Any], @escaping () -> Bool) -> Outcome) {
        self.onMain = onMain
        run = { params, request in cancellable(params, request.cancelled) }
    }

    /// An op that commits right before its side effect, or takes back what it opened when its commit finds it cancelled.
    init(onMain: Bool, committing: @escaping ([String: Any], Request) -> Outcome, answered: (([String: Any]) -> Void)? = nil,
         undelivered: (([String: Any]) -> Void)? = nil, queue: DispatchQueue? = nil) {
        self.onMain = onMain
        run = committing
        self.answered = answered
        self.undelivered = undelivered
        self.queue = queue
    }
}

enum Ops {
    /// The ops this helper implements. `hello` lists exactly these; the other ops of ops.json answer `unsupported`.
    static let handlers: [String: Handler] = {
        let windowStream = DispatchQueue(label: "ac-helper.stream-ops"), desktop = DispatchQueue(label: "ac-helper.desktop-ops")
        let axWatch = DispatchQueue(label: "ac-helper.ax-watch-ops")
        var table: [String: Handler] = [
            "screens.list": Handler(onMain: true, run: Screens.list),
            "windows.list": Handler(onMain: false, run: Windows.list),
            "windows.nudge": Handler(onMain: false, committing: Windows.nudge),
            "windows.at_point": Handler(onMain: false, run: Windows.atPoint),
            "workspace.watch": Handler(onMain: true, run: Workspace.watch, answered: Workspace.state.answered),
            "attention.sample": Handler(onMain: false, run: Attention.sample),
            "presence.watch": Handler(onMain: true, run: Presence.watch, answered: Presence.state.answered),
            "browser.front_tab": Handler(onMain: false, run: Browser.frontTab),
            "input.modifiers": Handler(onMain: false, run: Modifiers.read),
            "input.watch": Handler(onMain: true, run: InputWatch.watch, answered: InputWatch.state.answered),
            "input.actions": Handler(onMain: true, run: ActionWatch.watch, answered: ActionWatch.state.answered),
            "ax.focused": Handler(onMain: false, run: AXOps.focused),
            "ax.dialog_buttons": Handler(onMain: false, run: AXOps.dialogButtons),
            "ax.overlays": Handler(onMain: false, run: AXOps.overlays),
            "ax.hit_chain": Handler(onMain: false, run: AXOps.hitChain),
            "ax.window_text": Handler(onMain: false, cancellable: WindowText.read),
            "ax.window_tree": Handler(onMain: false, cancellable: WindowTree.read),
            "ax.selected_text": Handler(onMain: false, run: AXOps.selectedText),
            "ax.video_rect": Handler(onMain: false, cancellable: AXOps.videoRect),
            "ax.watch": Handler(onMain: false, committing: AXWatch.watch, answered: AXWatch.answered,
                                undelivered: AXWatch.undelivered, queue: axWatch),
            "capture.window": Handler(onMain: false, cancellable: Capture.window),
            "ocr.recognize": Handler(onMain: false, cancellable: OCR.recognize),
            "stream.start": Handler(onMain: false, committing: { WindowStream.shared.start($0, $1) },
                                    answered: { WindowStream.shared.state.answered($0) }, queue: windowStream),
            "stream.stop": Handler(onMain: false, run: { WindowStream.shared.stop($0) }, queue: windowStream),
            "desktop.start": Handler(onMain: false, committing: { DesktopStream.shared.start($0, $1) },
                                     answered: { DesktopStream.shared.state.answered($0) }, queue: desktop),
            "desktop.stop": Handler(onMain: false, run: { DesktopStream.shared.stop($0) }, queue: desktop),
            "mic.devices": Handler(onMain: false, run: MicInputs.devices),
            "audio.outputs": Handler(onMain: false, run: MicInputs.outputs),
            "ptt.register": Handler(onMain: true, run: PushToTalk.register),
            "ptt.unregister": Handler(onMain: true, run: PushToTalk.unregister),
            "control.observe": Handler(onMain: false, cancellable: Control.observe),
            "control.act": Handler(onMain: false, committing: Control.act),
            "control.read": Handler(onMain: false, cancellable: Control.read),
            "control.listen": Handler(onMain: false, committing: ControlListen.listen, answered: ControlListen.answered),
            "control.respond": Handler(onMain: false, run: ControlListen.respond),
            "clipboard.read": Handler(onMain: true, run: Clipboard.read),
            "apps.running": Handler(onMain: true, run: Apps.running),
            "apps.activate": Handler(onMain: true, run: Apps.activate),
            "terminal.focus": Handler(onMain: false, run: { Terminal.focus($0, .live) }),
            "process.usage": Handler(onMain: false, run: Processes.usage),
            "system.usage": Handler(onMain: false, run: SystemUsage.usage),
            "permissions.status": Handler(onMain: false, run: Permissions.status),
            "permissions.request": Handler(onMain: false, run: { Permissions.request($0, .live) }),
            "permissions.owner": Handler(onMain: false, run: Permissions.owner),
        ]
        // SpeechAnalyzer is macOS 26 and later; below it hello leaves these ops out and they answer unsupported.
        if #available(macOS 26, *) {
            table["speech.model"] = Handler(onMain: false, cancellable: SpeechModel.model)
            table["speech.fetch"] = Handler(onMain: false, run: SpeechModel.fetch)
            table["mic.start"] = Handler(onMain: false, committing: Mic.start, answered: Mic.answered)
            table["mic.stop"] = Handler(onMain: false, run: Mic.stop)
        }
        return table
    }()

    static func handler(_ name: String) -> Handler? { handlers[name] }
}

func rectJSON(_ r: CGRect) -> [String: Any] {
    ["x": Double(r.origin.x), "y": Double(r.origin.y), "width": Double(r.size.width), "height": Double(r.size.height)]
}

/// A `rect` of params, which passed the ops.json check.
func rectParam(_ value: Any?) -> CGRect? {
    guard let r = value as? [String: Any], let x = JSON.number(r["x"]), let y = JSON.number(r["y"]),
          let width = JSON.number(r["width"]), let height = JSON.number(r["height"]) else { return nil }
    return CGRect(x: x, y: y, width: width, height: height)
}

func flag(_ params: [String: Any], _ key: String) -> Bool { JSON.bool(params[key]) ?? false }
