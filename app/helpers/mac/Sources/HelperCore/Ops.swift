import Foundation

/// What a running handler asks its session about its request.
struct Request {
    /// The request was cancelled meanwhile: before the commit its answer is dropped then; after it its own answer goes.
    let cancelled: () -> Bool
    /// The handler's step right before a side effect: false when the request was cancelled, else a cancel is too late from
    /// now on and the handler's own answer is written.
    let commit: () -> Bool
}

struct Handler {
    /// AppKit's ops (NSScreen, NSWorkspace, NSPasteboard), the push-to-talk key and the watches run on the main thread.
    let onMain: Bool
    let run: ([String: Any], Request) throws(Outcome) -> Outcome
    /// Runs under the session's lock right after a success answer is written, so that events can follow it.
    var answered: (([String: Any]) -> Void)?
    /// Runs under the session's lock when a success answer could not be written and `internal` went instead.
    var undelivered: (([String: Any]) -> Void)?
    /// The serial queue of ops that run in request order, each one's answer and `answered` before the next one runs.
    var queue: DispatchQueue?

    /// An op that does not stop part way commits as it starts.
    init(onMain: Bool = false, run: @escaping ([String: Any]) throws(Outcome) -> Outcome, answered: (([String: Any]) -> Void)? = nil,
         queue: DispatchQueue? = nil) {
        self.init(onMain: onMain, committing: { params, request throws(Outcome) in request.commit() ? try run(params) : .cancelled },
                  answered: answered, queue: queue)
    }

    /// An op without side effects, which stops when cancelled.
    init(cancellable: @escaping ([String: Any], @escaping () -> Bool) throws(Outcome) -> Outcome) {
        self.init(committing: { params, request throws(Outcome) in try cancellable(params, request.cancelled) })
    }

    /// An op that commits right before its side effect, or takes back what it opened when its commit finds it cancelled.
    init(onMain: Bool = false, committing: @escaping ([String: Any], Request) throws(Outcome) -> Outcome,
         answered: (([String: Any]) -> Void)? = nil, undelivered: (([String: Any]) -> Void)? = nil, queue: DispatchQueue? = nil) {
        self.onMain = onMain
        run = committing
        self.answered = answered
        self.undelivered = undelivered
        self.queue = queue
    }
}

enum Ops {
    /// The ops this helper implements. `hello` lists exactly these; the other ops of ops.json answer `unsupported`.
    private static let handlers: [String: Handler] = {
        let windowStream = DispatchQueue(label: "ac-helper.stream-ops"), desktop = DispatchQueue(label: "ac-helper.desktop-ops")
        let axWatch = DispatchQueue(label: "ac-helper.ax-watch-ops"), listen = DispatchQueue(label: "ac-helper.listen-ops")
        var table: [String: Handler] = [
            "screens.list": Handler(onMain: true, run: Screens.list),
            "windows.list": Handler(run: Windows.list),
            "windows.nudge": Handler(committing: Windows.nudge),
            "windows.at_point": Handler(run: Windows.atPoint),
            "workspace.watch": Handler(onMain: true, run: Workspace.watch, answered: Workspace.state.answered),
            "attention.sample": Handler(run: Attention.sample),
            "presence.watch": Handler(onMain: true, run: Presence.watch, answered: Presence.state.answered),
            "browser.front_tab": Handler(run: Browser.frontTab),
            "input.modifiers": Handler(run: Modifiers.read),
            "input.watch": Handler(onMain: true, run: InputWatch.watch, answered: InputWatch.state.answered),
            "input.actions": Handler(onMain: true, run: ActionWatch.watch, answered: ActionWatch.state.answered),
            "ax.focused": Handler(run: AXOps.focused),
            "ax.dialog_buttons": Handler(run: AXOps.dialogButtons),
            "ax.overlays": Handler(run: AXOps.overlays),
            "ax.hit_chain": Handler(run: AXOps.hitChain),
            "ax.window_text": Handler(cancellable: WindowText.read),
            "ax.window_tree": Handler(cancellable: WindowTree.read),
            "ax.selected_text": Handler(run: AXOps.selectedText),
            "ax.video_rect": Handler(cancellable: AXOps.videoRect),
            "ax.watch": Handler(committing: AXWatch.watch, answered: AXWatch.state.answered,
                                undelivered: { _ in AXWatch.stop() }, queue: axWatch),
            "capture.window": Handler(cancellable: Capture.window),
            "ocr.recognize": Handler(cancellable: OCR.recognize),
            "stream.start": Handler(committing: WindowStream.shared.start,
                                    answered: WindowStream.shared.state.answered, queue: windowStream),
            "stream.stop": Handler(run: WindowStream.shared.stop, queue: windowStream),
            "desktop.start": Handler(committing: DesktopStream.shared.start,
                                     answered: DesktopStream.shared.state.answered, queue: desktop),
            "desktop.stop": Handler(run: DesktopStream.shared.stop, queue: desktop),
            "mic.devices": Handler(run: MicInputs.devices),
            "audio.outputs": Handler(run: MicInputs.outputs),
            "ptt.register": Handler(onMain: true, run: PushToTalk.register),
            "ptt.unregister": Handler(onMain: true, run: PushToTalk.unregister),
            "control.observe": Handler(cancellable: Control.observe),
            "control.act": Handler(committing: Control.act),
            "control.read": Handler(cancellable: Control.read),
            "control.listen": Handler(committing: ControlListen.listen, answered: ControlListen.answered, queue: listen),
            "control.respond": Handler(run: ControlListen.respond),
            "clipboard.read": Handler(onMain: true, run: Clipboard.read),
            "apps.running": Handler(onMain: true, run: Apps.running),
            "apps.activate": Handler(onMain: true, run: Apps.activate),
            "terminal.focus": Handler(run: Terminal.focus),
            "process.usage": Handler(run: Processes.usage),
            "system.usage": Handler(run: SystemUsage.usage),
            "permissions.status": Handler(run: Permissions.status),
            "permissions.request": Handler(run: Permissions.request),
            "permissions.owner": Handler(run: Permissions.owner),
        ]
        // SpeechAnalyzer is macOS 26 and later; below it hello leaves these ops out and they answer unsupported.
        if #available(macOS 26, *) {
            table["speech.model"] = Handler(cancellable: SpeechModel.model)
            table["speech.fetch"] = Handler(run: SpeechModel.fetch)
            table["mic.start"] = Handler(committing: Mic.start, answered: Mic.answered)
            table["mic.stop"] = Handler(run: Mic.stop)
        }
        return table
    }()

    static func handler(_ name: String) -> Handler? { handlers[name] }
}

func rectJSON(_ r: CGRect) -> [String: Any] {
    ["x": Double(r.origin.x), "y": Double(r.origin.y), "width": Double(r.size.width), "height": Double(r.size.height)]
}

/// A `rect` of params, which passed the ops.json check; nil without one.
func rectParam(_ value: Any?) -> CGRect? {
    (value as? [String: Any]).map { r in
        CGRect(origin: pointParam(r), size: CGSize(width: JSON.number(r["width"])!, height: JSON.number(r["height"])!))
    }
}

func pointParam(_ value: Any?) -> CGPoint {
    let p = value as! [String: Any]
    return CGPoint(x: JSON.number(p["x"])!, y: JSON.number(p["y"])!)
}

func pidsParam(_ value: Any?) -> Set<Int32> {
    Set((value as? [Any] ?? []).compactMap { JSON.int($0).flatMap(Int32.init(exactly:)) })
}

func flag(_ params: [String: Any], _ key: String) -> Bool { JSON.bool(params[key]) ?? false }
