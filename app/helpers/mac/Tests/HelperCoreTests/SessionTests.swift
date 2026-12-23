// The session layer over a pipe with stand-in handlers, the cancellation of the capture and OCR ops, JSON integers and
// a watch's held events.
import CoreGraphics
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

    private func code(_ outcome: Outcome) -> String? {
        if case let .failure(code, _, _) = outcome { return code }
        return nil
    }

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
        let (session, lines) = started(["control.act": Handler(onMain: false, committing: { _, request in
            Control.perform(request) {
                committed.signal()
                posting.wait()
                posted.add("click")
                return .success(["effect": "unverifiable"])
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
            "control.act": Handler(onMain: false, committing: { _, request in
                defer { returned.signal() }
                checked.signal()
                go.wait()
                return Control.perform(request) {
                    add("click")
                    return .success(["effect": "unverifiable"])
                }
            }),
            "ax.watch": Handler(onMain: false, committing: { _, request in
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
            "desktop.start": Handler(onMain: false, committing: { _, request in
                Thread.sleep(forTimeInterval: 0.2)
                recorded.add("start")
                return request.commit() ? .success(["displays": [1], "excluded": [], "capturer_pid": 1]) : .cancelled
            }, answered: { _ in recorded.add("start answered") }, queue: start.queue),
            "desktop.stop": Handler(onMain: false, run: { _ in
                recorded.add("stop")
                return .success(["stopped": true])
            }, queue: stop.queue),
        ])
        for (a, b) in [("stream.start", "stream.stop"), ("ax.watch", "ax.watch")] {
            XCTAssertTrue(Ops.handler(a)?.queue != nil && Ops.handler(a)?.queue === Ops.handler(b)?.queue, a)
        }
        send(session, ["v": 1, "id": 2, "op": "desktop.start", "params": ["displays": [1]]])
        send(session, ["v": 1, "id": 3, "op": "desktop.stop", "params": [:]])
        XCTAssertEqual([lines.next(), lines.next()].map { object($0)["id"] as? Int }, [2, 3])
        XCTAssertEqual(recorded.names, ["start", "start answered", "stop"])
    }

    /// A watch whose start answer is too long to write answers `internal` and stops, so its events are not held forever.
    func testAWatchWhoseStartAnswerCannotBeWrittenStops() {
        let ax = Ops.handler("ax.watch")!
        for (size, watching) in [(C12Ops.maxLineBytes, false), (16, true)] {
            let id = "undelivered-\(size)"
            let state = AXWatch.state(id)
            let (session, lines) = started(["ax.watch": Handler(onMain: false, committing: { _, _ in
                _ = state.start()
                return .success(["watching": true, "pid": 1, "watch_id": id, "element": String(repeating: "a", count: size)])
            }, answered: ax.answered, undelivered: ax.undelivered, queue: ax.queue)])
            send(session, ["v": 1, "id": 2, "op": "ax.watch", "params": ["pid": 1, "notifications": ["focus"], "watch_id": id]])
            let answer = object(lines.next())
            ax.queue!.sync {}
            XCTAssertEqual(code(answer), watching ? nil : "internal", id)
            XCTAssertEqual(state.on, watching, id)
            state.stop()
        }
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

    func testTheCapturesStopWhenCancelled() throws {
        try XCTSkipUnless(ScreenGrant.granted, "the capture checks run only with the Screen Recording grant")
        let window = Ops.handler("capture.window")!.run(["window_id": 2147483000], cancelledRequest)
        XCTAssertEqual(code(window), "timeout", "capture.window went on after its cancel")
    }

    func testOCRStopsWhenCancelled() throws {
        try XCTSkipIf(OCR.languages.isEmpty, "Vision offers no language here")
        let context = CGContext(data: nil, width: 8, height: 8, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        let png = Capture.encode(context.makeImage()!, jpeg: false, maxLongSide: nil)!
        let image: [String: Any] = ["format": "png", "width": 8, "height": 8, "data": png.data.base64EncodedString()]
        XCTAssertNil(code(Ops.handler("ocr.recognize")!.run(["image": image], liveRequest)), "an 8 px image is recognized")
        XCTAssertEqual(code(Ops.handler("ocr.recognize")!.run(["image": image], cancelledRequest)), "cancelled",
                       "ocr.recognize went on after its cancel")
    }

    func testAnAnswerOverMaxLineBytesIsAnInternalError() {
        let around = JSON.dump(["v": 1, "id": 2, "ok": true, "result": ["pad": ""]])!.count
        let fits = C12Ops.maxLineBytes - 1 - around  // the pad of a line of exactly max_line_bytes, newline included
        var pad = 0
        let opened = Recorder()
        let (session, lines) = started(["screens.list": Handler(onMain: false, run: { _ in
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

    func testJSONIntegersOutsideIntAreNotInts() {
        func int(_ text: String) -> Int? { JSON.int(JSON.parse(ArraySlice(Array(text.utf8)))) }
        XCTAssertEqual(int("9223372036854775807"), Int.max)
        XCTAssertEqual(int("-9223372036854775808"), Int.min)
        XCTAssertNil(int("9223372036854775808"))
        XCTAssertNil(int("18446744073709551615"), "UInt64.max wraps to -1")
    }

    /// The stdin thread's pool never drains, so a line must leave nothing in it.
    func testRequestLinesLeaveNothingInTheReadersAutoreleasePool() {
        let session = Session(output: open("/dev/null", O_WRONLY), handlers: { _ in nil })
        func line(_ message: [String: Any]) -> ArraySlice<UInt8> { ArraySlice([UInt8](JSON.dump(message)!)) }
        let lines = (2...20_001).map { line(["v": 1, "id": $0, "op": "no.such_op", "params": ["pid": $0, "name": "attention"]]) }
        func inUse() -> Int {
            var stats = malloc_statistics_t()
            malloc_zone_statistics(nil, &stats)
            return stats.size_in_use
        }
        var grew = 0
        let done = DispatchSemaphore(value: 0)
        Thread {
            session.handleLine(line(["v": 1, "id": 1, "op": "hello", "params": ["protocol": 1, "client": "tests"]]))
            let before = inUse()
            for l in lines { session.handleLine(l) }
            grew = inUse() - before
            done.signal()
        }.start()
        done.wait()
        XCTAssertLessThan(grew, 2_000_000, "20 000 lines kept \(grew) bytes")
    }

    func testTwoAcknowledgementsKeepTheHeldEventsInOrder() {
        let lock = NSLock()
        var sent: [String] = []
        Events.connect { name, _, live in
            guard name.hasPrefix("o."), live() else { return }
            // The first held event takes long enough for a second drainer to overtake it.
            if name == "o.0" { Thread.sleep(forTimeInterval: 0.1) }
            lock.withLock { sent.append(name) }
        }
        let state = WatchState()
        let generation = state.start()
        for k in 0..<4 { state.send("o.\(k)", [:], generation) }
        state.answered()
        state.answered()
        state.send("o.4", [:], generation)
        let deadline = Date().addingTimeInterval(2)
        while lock.withLock({ sent.count }) < 5 && Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
        XCTAssertEqual(lock.withLock { sent }, ["o.0", "o.1", "o.2", "o.3", "o.4"])
        state.stop()
    }
}
