import AppKit
import Darwin
import Foundation

/// An op's answer: its result, or a common error code or one of the op's `errors`, with a message that never holds
/// what the op read.
enum Outcome: Error, @unchecked Sendable {
    case success([String: Any])
    case failure(code: String, message: String, retryable: Bool = false)

    /// The session dropped the answer already.
    static let cancelled = Outcome.failure(code: "cancelled", message: "the request was cancelled")
}

/// The session layer of ac-helper: NDJSON on stdin and stdout, errors, hello, cancel and
/// exit. Requests other than hello, cancel and shutdown run off the reading thread; one lock guards stdout and the
/// requests in flight, so every request gets exactly one answer and nothing follows the shutdown answer.
public final class Session: @unchecked Sendable {

    private let lock = NSRecursiveLock()  // recursive: an event's `live` may ask whether a request was cancelled
    private var running: [Int: String] = [:]  // id -> op of each request whose handler has not answered yet
    private var committed: Set<Int> = []      // the running requests past their commit, for which a cancel is too late
    private var stopped: Set<Int> = []        // the committed requests a cancel came for since
    private var ready = false                  // hello answered
    private var seq = 0                        // the last event's seq
    private var lastId = 0                     // the reading thread's last request id
    private let work = DispatchQueue(label: "ac-helper.ops", attributes: .concurrent)
    private let output: Int32
    private let handlers: (String) -> Handler?

    public convenience init() { self.init(output: STDOUT_FILENO, handlers: Ops.handler) }

    /// The unit tests' session: lines go to `output`, and the ops run `handlers`.
    init(output: Int32, handlers: @escaping (String) -> Handler?) {
        self.output = output
        self.handlers = handlers
    }

    /// Reads stdin on its own thread and runs NSApplication's event loop, which the ops of AppKit and the watches need:
    /// without it NSScreen keeps the displays of the start and no display change is told. Never returns.
    public func run() -> Never {
        signal(SIGPIPE, SIG_IGN)
        Events.connect { [self] name, data, live in emit(name, data, live) }
        let reader = Thread { [self] in readLoop() }
        reader.name = "ac-helper.stdin"
        reader.start()
        MainActor.assumeIsolated { _ = NSApplication.shared.setActivationPolicy(.prohibited) }
        while true { MainActor.assumeIsolated { NSApp.run() } }
    }

    private func readLoop() -> Never {
        var pending: [UInt8] = []
        var scanned = 0  // pending[0..<scanned] holds no newline
        var chunk = [UInt8](repeating: 0, count: 1 << 16)
        while true {
            guard let newline = pending[scanned...].firstIndex(of: 0x0A) else {
                if pending.count >= C12Ops.maxLineBytes { protocolError("a line is longer than max_line_bytes") }
                scanned = pending.count
                let got = chunk.withUnsafeMutableBytes { read(STDIN_FILENO, $0.baseAddress, $0.count) }
                if got < 0 && errno == EINTR { continue }
                if got <= 0 { break }
                pending.append(contentsOf: chunk[0..<got])
                continue
            }
            if newline + 1 > C12Ops.maxLineBytes { protocolError("a line is longer than max_line_bytes") }
            let line = pending[0..<newline]
            handleLine(line)
            pending.removeFirst(newline + 1)
            scanned = 0
        }
        if !Self.blank(pending[...]) { protocolError("the last line has no newline") }
        // stdin closed: a shutdown without an answer.
        lock.lock()
        rest()
        stopAll()
    }

    /// Nil once the message is out; else what keeps it from being one line, and nothing was written.
    private func write(_ message: [String: Any]) -> String? {
        guard var data = JSON.dump(message) else { return "holds a value JSON cannot write" }
        guard data.count < C12Ops.maxLineBytes else { return "is longer than max_line_bytes" }
        data.append(0x0A)
        _ = writeAll(output, Array(data))  // false when the main process is gone
        return nil
    }

    private static func blank(_ line: ArraySlice<UInt8>) -> Bool { line.allSatisfy { $0 == 0x20 || $0 == 0x09 || $0 == 0x0D } }

    /// False when `internal` went in place of the outcome. Callers hold the lock.
    @discardableResult
    private func answer(_ id: Int, _ outcome: Outcome) -> Bool {
        var message: [String: Any] = ["v": C12Ops.protocolVersion, "id": id]
        switch outcome {
        case let .success(result):
            message["ok"] = true
            message["result"] = result
        case let .failure(code, text, retryable):
            message["ok"] = false
            var error: [String: Any] = ["code": code, "message": text]
            if retryable { error["retryable"] = true }
            message["error"] = error
        }
        guard let problem = write(message) else { return true }
        answer(id, .failure(code: "internal", message: "the answer \(problem)"))
        return false
    }

    func emit(_ name: String, _ data: [String: Any], _ live: () -> Bool) {
        lock.lock()
        defer { lock.unlock() }
        guard ready, live() else { return }
        seq += 1
        if let problem = write(["v": C12Ops.protocolVersion, "event": name, "seq": seq, "data": data]) {
            seq -= 1
            logFault(name, "dropped one that \(problem)")
        }
    }

    private func protocolError(_ why: String) -> Never {
        lock.lock()
        logError("protocol error: \(why)")
        exit(2)
    }

    /// In its own autorelease pool: the stdin thread's never drains.
    func handleLine(_ line: ArraySlice<UInt8>) {
        autoreleasepool {
            if Self.blank(line) { return }
            guard let message = JSON.parse(line) as? [String: Any] else { protocolError("a line is not a JSON object") }
            guard let v = JSON.int(message["v"]), v == C12Ops.protocolVersion else { protocolError("a message has no \"v\": 1") }
            guard let op = message["op"] as? String, message["ok"] == nil, message["event"] == nil else {
                protocolError("a message from the main process is not a request")
            }
            guard let id = JSON.int(message["id"]), id > 0 else { protocolError("a request id is not a positive integer") }
            guard id > lastId else { protocolError("a request id is not above every earlier one") }
            lastId = id
            dispatch(id, op, message["params"])
        }
    }

    private func dispatch(_ id: Int, _ name: String, _ params: Any?) {
        lock.lock()
        defer { lock.unlock() }
        func refuse(_ code: String, _ message: String) { answer(id, .failure(code: code, message: message)) }
        if !ready && name != "hello" { return refuse("not_ready", "the hello request has not been answered") }
        guard let op = C12Ops.ops.first(where: { $0.name == name }) else { return refuse("unknown_op", "this helper does not know the op") }
        guard let params = params as? [String: Any] else { return refuse("bad_request", "params is not an object") }
        if let problem = op.problem(params) { return refuse("bad_request", problem) }
        switch name {
        case "hello": return hello(id, params)
        case "cancel": return cancel(id, JSON.int(params["target"])!)
        case "shutdown": shutdown(id)
        default: break
        }
        guard let handler = handlers(name) else { return refuse("unsupported", "\(name) is not implemented in the macOS helper yet") }
        running[id] = name
        let cancelled = { [self] in lock.withLock { running[id] == nil || stopped.contains(id) } }
        let commit = { [self] in
            lock.withLock { () -> Bool in
                guard running[id] != nil, committed.contains(id) || !stopped.contains(id) else { return false }
                committed.insert(id)
                return true
            }
        }
        let job = { [self] in
            if cancelled() { return }
            let outcome: Outcome
            do throws(Outcome) { outcome = try handler.run(params, Request(cancelled: cancelled, commit: commit)) } catch { outcome = error }
            lock.lock()
            defer { lock.unlock() }
            committed.remove(id)
            stopped.remove(id)
            guard running.removeValue(forKey: id) != nil else { return }
            let wrote = answer(id, outcome)
            guard case .success = outcome else { return }
            if wrote { handler.answered?(params) } else { handler.undelivered?(params) }
        }
        if handler.onMain { DispatchQueue.main.async(execute: job) } else { (handler.queue ?? work).async(execute: job) }
    }

    /// Callers hold the lock.
    private func hello(_ id: Int, _ params: [String: Any]) {
        let asked = JSON.int(params["protocol"])!
        guard asked == C12Ops.protocolVersion else {
            answer(id, .failure(code: "protocol_mismatch", message: "this helper speaks protocol \(C12Ops.protocolVersion)"))
            logError("hello asked for protocol \(asked); this helper speaks \(C12Ops.protocolVersion)")
            exit(3)
        }
        let session: Set = ["hello", "cancel", "shutdown"]
        let ops = C12Ops.ops.map(\.name).filter { session.contains($0) || handlers($0) != nil }
        ready = true
        answer(id, .success([
            "protocol": C12Ops.protocolVersion, "platform": "macos",
            "pid": Int(getpid()), "ops": ops, "events": C12Ops.events.filter { $0.platforms != .windows && handlers($0.op) != nil }.map(\.name),
        ]))
    }

    /// Callers hold the lock. A request past its commit is not cancelled: its own answer follows, and its handler sees the
    /// cancel, so that an action in steps stops at the next one.
    private func cancel(_ id: Int, _ target: Int) {
        if committed.contains(target) { stopped.insert(target) }
        let cancelled = !committed.contains(target) && running.removeValue(forKey: target) != nil
        if cancelled { answer(target, .failure(code: "cancelled", message: "cancelled by request \(id)")) }
        answer(id, .success(["cancelled": cancelled]))
    }

    /// Callers hold the lock. Every request in flight gets its one answer before the shutdown answer.
    private func shutdown(_ id: Int) -> Never {
        rest()
        for target in running.keys.sorted() { answer(target, .failure(code: "cancelled", message: "the helper is shutting down")) }
        answer(id, .success([:]))
        stopAll()
    }

    /// Callers hold the lock, which is free meanwhile. The act at hand stops, lets go what it holds down and gives the clipboard
    /// back, within the second the shell gives a shutdown; none begins after it.
    private func rest() {
        stopped.formUnion(running.keys)
        lock.unlock()
        _ = Control.acting.lock(before: Date().addingTimeInterval(0.9))
        lock.lock()
    }

    private func stopAll() -> Never {
        ControlListen.stop()
        DesktopStream.shared.shutdown()
        exit(0)
    }
}

/// An error the helper goes on after, which the shell makes an error record of (app/electron/src/main/child-faults.ts). `part`: an op
/// or an event of ops.json.
func logFault(_ part: String, _ error: String) {
    FileHandle.standardError.write(Data("fault \(part) \(Int(Date().timeIntervalSince1970)): \(error)\n".utf8))
}

func logError(_ message: String) { FileHandle.standardError.write(Data("ac-helper: \(message)\n".utf8)) }
