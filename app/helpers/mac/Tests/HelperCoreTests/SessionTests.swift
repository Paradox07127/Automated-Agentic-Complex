// The session layer over a pipe with stand-in handlers.
import Darwin
@testable import HelperCore
import XCTest

/// The lines a session writes into a pipe, read on a thread of their own so that a long line cannot block the writer.
private final class Lines: @unchecked Sendable {
    let input: Int32
    private let lock = NSLock()
    private let arrived = DispatchSemaphore(value: 0)
    private var lines: [Data] = []

    init() {
        var fds: [Int32] = [0, 0]
        precondition(pipe(&fds) == 0)
        input = fds[1]
        let output = fds[0]
        Thread { [self] in
            var pending: [UInt8] = []
            var chunk = [UInt8](repeating: 0, count: 1 << 16)
            while true {
                let got = chunk.withUnsafeMutableBytes { read(output, $0.baseAddress, $0.count) }
                if got <= 0 { return }
                var start = pending.count
                pending.append(contentsOf: chunk[0..<got])
                while let newline = pending[start...].firstIndex(of: 0x0A) {
                    let line = Data(pending[0..<newline])
                    pending.removeFirst(newline + 1)
                    start = 0
                    lock.withLock { lines.append(line) }
                    arrived.signal()
                }
            }
        }.start()
    }

    /// The next line without its newline, or nil when none came within `seconds`.
    func next(_ seconds: TimeInterval = 10) -> Data? {
        guard arrived.wait(timeout: .now() + seconds) == .success else { return nil }
        return lock.withLock { lines.removeFirst() }
    }
}

/// A request as its handler sees it once cancelled, and one that is never cancelled.
let cancelledRequest = Request(cancelled: { true }, commit: { false })
let liveRequest = Request(cancelled: { false }, commit: { true })

/// The code of the failure `body` answers or throws, nil when it succeeds.
func code(_ body: () throws -> Any) -> String? {
    let got: Any
    do { got = try body() } catch { got = error }
    if case let .failure(code, _, _)? = got as? Outcome { return code }
    return got is Error && !(got is Outcome) ? "\(got)" : nil
}

final class Recorder: @unchecked Sendable {
    private(set) var names: [String] = []
    func add(_ name: String) { names.append(name) }
}

final class SessionTests: XCTestCase {
    private func started(_ handlers: [String: Handler]) -> (Session, Lines) {
        let lines = Lines()
        let session = Session(output: lines.input, handlers: { handlers[$0] })
        send(session, ["v": 1, "id": 1, "op": "hello", "params": ["protocol": 1, "client": "tests"]])
        XCTAssertNotNil(lines.next(), "hello answers")
        return (session, lines)
    }

    private func send(_ session: Session, _ message: [String: Any]) {
        session.handleLine(ArraySlice([UInt8](JSON.dump(message)!)))
    }

    private func object(_ line: Data?) -> [String: Any] {
        line.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
    }

    private func code(_ message: [String: Any]) -> String? { (message["error"] as? [String: Any])?["code"] as? String }

    func testARequestCancelledBeforeItStartsNeverRuns() {
        var ran = false
        let (session, lines) = started(["screens.list": Handler(onMain: true, run: { _ in
            ran = true
            return .success([:])
        })])
        // The main-thread job waits for this test to give the main run loop a turn.
        send(session, ["v": 1, "id": 2, "op": "screens.list", "params": [:]])
        send(session, ["v": 1, "id": 3, "op": "cancel", "params": ["target": 2]])
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        XCTAssertFalse(ran, "the handler of a cancelled request ran")
        let target = object(lines.next())
        XCTAssertEqual(target["id"] as? Int, 2)
        XCTAssertEqual(code(target), "cancelled")
        XCTAssertEqual(object(lines.next())["result"] as? [String: Bool], ["cancelled": true])
        XCTAssertNil(lines.next(0.2), "one answer each")
    }

    private let act: [String: Any] = ["snapshot_id": "o-t-1", "action": "click", "x": 1, "y": 2]

    func testACancelAfterTheActionsCommitIsTooLateAndItsOwnAnswerGoes() {
        let committed = DispatchSemaphore(value: 0), posting = DispatchSemaphore(value: 0)
        let posted = Recorder()
        let (session, lines) = started(["control.act": Handler(committing: { _, request throws(Outcome) in
            try Control.perform(request) {
                committed.signal()
                posting.wait()
                posted.add("click")
                return false
            }
        })])
        send(session, ["v": 1, "id": 2, "op": "control.act", "params": act])
        XCTAssertEqual(committed.wait(timeout: .now() + 5), .success, "the action did not go")
        send(session, ["v": 1, "id": 3, "op": "cancel", "params": ["target": 2]])
        let cancel = object(lines.next())
        XCTAssertEqual(cancel["id"] as? Int, 3)
        XCTAssertEqual(cancel["result"] as? [String: Bool], ["cancelled": false], "a cancel after the commit cancelled")
        posting.signal()
        let target = object(lines.next())
        XCTAssertEqual(target["id"] as? Int, 2)
        XCTAssertEqual(target["result"] as? [String: String], ["effect": "unverifiable"], "the action's own answer did not go")
        XCTAssertEqual(posted.names, ["click"])
        XCTAssertNil(lines.next(0.2), "one answer each")
    }

    func testACancelBeforeTheCommitStopsTheActionAndTakesBackWhatAWatchOpened() {
        let checked = DispatchSemaphore(value: 0), go = DispatchSemaphore(value: 0), returned = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var done: [String] = []
        func add(_ name: String) { lock.withLock { done.append(name) } }
        let (session, lines) = started([
            "control.act": Handler(committing: { _, request throws(Outcome) in
                defer { returned.signal() }
                checked.signal()
                go.wait()
                return try Control.perform(request) {
                    add("click")
                    return false
                }
            }),
            "ax.watch": Handler(committing: { _, request in
                defer { returned.signal() }
                add("watch opened")
                checked.signal()
                go.wait()
                guard request.commit() else {
                    add("watch taken back")
                    return .cancelled
                }
                return .success(["watching": true, "pid": 1])
            }, answered: { _ in add("watch answered") }),
        ])
        for (id, op, params) in [(2, "control.act", act), (4, "ax.watch", ["pid": 1, "notifications": ["focus"]])] {
            send(session, ["v": 1, "id": id, "op": op, "params": params])
            XCTAssertEqual(checked.wait(timeout: .now() + 5), .success, "\(op) did not run")
            send(session, ["v": 1, "id": id + 1, "op": "cancel", "params": ["target": id]])
            XCTAssertEqual(code(object(lines.next())), "cancelled", op)
            XCTAssertEqual(object(lines.next())["result"] as? [String: Bool], ["cancelled": true], op)
            go.signal()
            XCTAssertEqual(returned.wait(timeout: .now() + 5), .success, "\(op) did not return")
        }
        XCTAssertNil(lines.next(0.2), "a cancelled request answered twice")
        XCTAssertEqual(lock.withLock { done }, ["watch opened", "watch taken back"], "the click went or the watch was not taken back once")
    }

    /// A stream's start and stop run in request order, one at a time, a start's answer and `answered` before the next.
    func testAStreamsStartAndStopRunInRequestOrder() {
        let recorded = Recorder()
        let start = Ops.handler("desktop.start")!, stop = Ops.handler("desktop.stop")!
        XCTAssertTrue(start.queue != nil && start.queue === stop.queue)
        let (session, lines) = started([
            "desktop.start": Handler(committing: { _, request in
                Thread.sleep(forTimeInterval: 0.2)
                recorded.add("start")
                return request.commit() ? .success(["displays": [1], "excluded": []]) : .cancelled
            }, answered: { _ in recorded.add("start answered") }, queue: start.queue),
            "desktop.stop": Handler(run: { _ in
                recorded.add("stop")
                return .success(["stopped": true])
            }, queue: stop.queue),
        ])
        XCTAssertNotNil(Ops.handler("ax.watch")?.queue)
        send(session, ["v": 1, "id": 2, "op": "desktop.start", "params": ["displays": [1]]])
        send(session, ["v": 1, "id": 3, "op": "desktop.stop", "params": [:]])
        XCTAssertEqual([lines.next(), lines.next()].map { object($0)["id"] as? Int }, [2, 3])
        XCTAssertEqual(recorded.names, ["start", "start answered", "stop"])
    }

    func testWaitForCancelsItsTaskWhenCancelledOrPastItsTime() {
        for (seconds, cancelled) in [(5.0, true), (0.2, false)] {
            let stopped = DispatchSemaphore(value: 0)
            let cancelAt = Date().addingTimeInterval(cancelled ? 0.2 : 60)
            let got = waitFor(seconds, cancelled: { Date() >= cancelAt }) { () async -> Bool in
                do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { stopped.signal() }
                return true
            }
            XCTAssertNil(got)
            XCTAssertEqual(stopped.wait(timeout: .now() + 1), .success, "the task is still running (cancelled \(cancelled))")
        }
    }

    func testAnAnswerOverMaxLineBytesIsAnInternalError() {
        let around = JSON.dump(["v": 1, "id": 2, "ok": true, "result": ["pad": ""]])!.count
        let fits = C12Ops.maxLineBytes - 1 - around  // the pad of a line of exactly max_line_bytes, newline included
        var pad = 0
        let opened = Recorder()
        let (session, lines) = started(["screens.list": Handler(run: { _ in
            .success(["pad": String(repeating: "x", count: pad)])
        }, answered: { _ in opened.add("answered") })])
        pad = fits
        send(session, ["v": 1, "id": 2, "op": "screens.list", "params": [:]])
        let exact = lines.next()
        XCTAssertEqual(exact.map { $0.count + 1 }, C12Ops.maxLineBytes)
        XCTAssertEqual(object(exact)["ok"] as? Bool, true)
        pad = fits + 1
        send(session, ["v": 1, "id": 3, "op": "screens.list", "params": [:]])
        let over = lines.next()
        XCTAssertLessThan(over?.count ?? .max, C12Ops.maxLineBytes, "the answer is over max_line_bytes")
        guard (over?.count ?? .max) < C12Ops.maxLineBytes else { return }
        XCTAssertEqual(object(over)["id"] as? Int, 3)
        XCTAssertEqual(code(object(over)), "internal")
        // The cancel is answered under the session's lock, so request 3 is through `answered` by then.
        send(session, ["v": 1, "id": 4, "op": "cancel", "params": ["target": 99]])
        XCTAssertNotNil(lines.next())
        XCTAssertEqual(opened.names, ["answered"], "`answered` ran for the answer that did not go")
    }

    func testAnEventOverMaxLineBytesIsDropped() {
        let (session, lines) = started([:])
        session.emit("workspace.changed", ["pad": String(repeating: "x", count: C12Ops.maxLineBytes)], { true })
        session.emit("workspace.changed", ["reason": "activated", "front_pid": 1], { true })
        let line = lines.next()
        XCTAssertLessThan(line?.count ?? .max, C12Ops.maxLineBytes, "the event over max_line_bytes went out")
        let next = object(line)
        XCTAssertEqual(next["data"] as? [String: AnyHashable], ["reason": "activated", "front_pid": 1],
                       "the event over max_line_bytes went out")
        XCTAssertEqual(next["seq"] as? Int, 1, "a dropped event takes no seq")
    }

    /// The shell compares the text of what it got: a window that stays put must read the same each time.
    func testTheSameValueIsAlwaysTheSameLine() {
        let written = Set((0..<50).map { n in
            var bounds = [String: Any](minimumCapacity: n)
            for (key, value) in [("x", 680), ("y", 220), ("width", 560), ("height", 292)] { bounds[key] = value }
            return JSON.dump(["windows": [["window_id": 1, "bounds": bounds] as [String: Any]]])!
        })
        XCTAssertEqual(written.count, 1, "the order of the fields changed")
    }
}
