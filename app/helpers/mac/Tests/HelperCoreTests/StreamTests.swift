// desktop.start and desktop.stop over a fake capture and encoder. No screen is captured.
import CoreGraphics
import CoreVideo
@testable import HelperCore
import XCTest

/// A capture that hands on the frames a test shows it. Like ScreenCaptureKit's, one that ends after a stop starts a
/// recording again, and the frame callback moves when the capture ends.
final class FakeCapture: StreamCapture, @unchecked Sendable {
    private struct State {
        var targets: [Int] = [], stops = 0, ended = 0, recording = false, excluded: [Int] = []
        var queue: DispatchQueue?, frame: ((DisplaySample) -> Void)?, lastFrame: ((DisplaySample) -> Void)?, stopped: (() -> Void)?
        var delay: TimeInterval = 0, stopHangs = false
    }

    private let lock = NSLock()
    private var state = State()
    /// The windows a display's capture knows.
    private let onScreen: Set<Int> = [700, 900]

    /// How long a capture takes, whether its task is cancelled or not.
    var delay: TimeInterval { get { lock.withLock { state.delay } } set { lock.withLock { state.delay = newValue } } }
    var stopHangs: Bool { get { lock.withLock { state.stopHangs } } set { lock.withLock { state.stopHangs = newValue } } }
    var stopCount: Int { lock.withLock { state.stops } }
    var targets: [Int] { lock.withLock { state.targets } }
    var isRecording: Bool { lock.withLock { state.recording } }
    var endedCaptures: Int { lock.withLock { state.ended } }

    func capture(_ target: CaptureTarget, queue: DispatchQueue, frame: @escaping (DisplaySample) -> Void,
                 stopped: @escaping () -> Void) async throws -> [Int] {
        let delay = lock.withLock {
            state.targets.append(target.id)
            state.queue = queue
            return state.delay
        }
        if delay > 0 {
            await withCheckedContinuation { done in DispatchQueue.global().asyncAfter(deadline: .now() + delay) { done.resume() } }
        }
        return lock.withLock {
            state.ended += 1
            (state.frame, state.lastFrame, state.stopped, state.recording) = (frame, frame, stopped, true)
            state.excluded = target.exclude.filter(onScreen.contains)
            return state.excluded
        }
    }

    func stop() async {
        lock.withLock {
            state.stops += 1
            (state.frame, state.stopped, state.recording) = (nil, nil, false)
        }
        if stopHangs { await withCheckedContinuation { done in DispatchQueue.global().asyncAfter(deadline: .now() + 4) { done.resume() } } }
    }

    /// Hands `sample` on as ScreenCaptureKit would, on the stream's queue, and returns once it is taken; `late` goes even
    /// after the capture's stop, as a frame already under way would.
    func show(_ sample: DisplaySample, late: Bool = false) {
        let state = lock.withLock { self.state }
        state.queue?.sync { (late ? state.lastFrame : state.frame)?(DisplaySample(pixels: sample.pixels, excluded: state.excluded, shown: sample.shown)) }
    }

    func stopByItself() { lock.withLock { state.stopped }?() }
}

/// The events that went out, live ones only.
final class SentEvents: @unchecked Sendable {
    private let lock = NSLock()
    private var sent: [(name: String, data: [String: Any])] = []

    func add(_ name: String, _ data: [String: Any]) { lock.withLock { sent.append((name, data)) } }
    var all: [(name: String, data: [String: Any])] { lock.withLock { sent } }

    /// Waits up to `seconds` for `count` events.
    func wait(for count: Int, _ seconds: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while lock.withLock({ sent.count }) < count {
            if Date() >= deadline { return false }
            Thread.sleep(forTimeInterval: 0.01)
        }
        return true
    }
}

/// Holds each picture's completion until the test answers it.
final class HeldKeyFrames: KeyFrameEncoder, @unchecked Sendable {
    private let lock = NSLock()
    private var pending: [@Sendable (KeyFrame) -> Void] = []

    func submit(_ pixels: CVPixelBuffer, at uptime: TimeInterval, quality: Double,
                completion: @escaping @Sendable (KeyFrame) -> Void) -> Bool {
        lock.withLock { pending.append(completion) }
        return true
    }

    var waiting: Int { lock.withLock { pending.count } }

    /// Answers the oldest picture waiting, if one is.
    func answer(_ outcome: KeyFrame) { lock.withLock { pending.isEmpty ? nil : pending.removeFirst() }?(outcome) }
}

/// Whether `condition` holds within `seconds`.
func eventually(_ seconds: TimeInterval, _ condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while !condition() {
        if Date() >= deadline { return false }
        Thread.sleep(forTimeInterval: 0.01)
    }
    return true
}

/// A sample of width x height pixels.
func sample(_ width: Int = 64, _ height: Int = 40) throws -> DisplaySample {
    var pixels: CVPixelBuffer?
    XCTAssertEqual(CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &pixels), kCVReturnSuccess)
    return DisplaySample(pixels: try XCTUnwrap(pixels))
}

final class StreamTests: XCTestCase {
    private let request = Request(cancelled: { false }, commit: { true })
    private var events = SentEvents()

    override func setUp() {
        events = SentEvents()
        let sent = events
        Events.connect { name, data, live in if live() { sent.add(name, data) } }
    }

    override func tearDown() { Events.connect { _, _, _ in } }

    private var captures: [FakeCapture] = []

    private func desktop(startLimit: TimeInterval = 5, encoder: KeyFrameEncoder? = nil, _ set: @escaping (FakeCapture) -> Void = { _ in }) -> DesktopStream {
        DesktopStream(make: { [unowned self] in
            let capture = FakeCapture()
            set(capture)
            captures.append(capture)
            return capture
        }, encoder: { encoder ?? FakeKeyFrames() }, granted: { true }, startLimit: startLimit)
    }

    private func started(_ stream: DesktopStream, _ params: [String: Any]) -> [String: Any]? {
        guard case let .success(result)? = try? stream.start(params, request) else { return nil }
        stream.state.answered()
        return result
    }

    func testEachFrameNamesTheWindowsItsCaptureLeftOut() throws {
        let stream = desktop()
        let result = try XCTUnwrap(started(stream, ["displays": [1], "exclude": [700, 701], "max_fps": 30]))
        XCTAssertEqual(result["displays"] as? [Int], [1])
        XCTAssertEqual(result["excluded"] as? [Int], [700], "a window that is not on screen is not reported left out")
        var late = try sample()
        late.shown -= 2
        captures[0].show(late)
        XCTAssertTrue(events.wait(for: 1, 1))
        let frame = try XCTUnwrap(events.all.first?.data)
        XCTAssertEqual(try XCTUnwrap(frame["captured_at"] as? Double), Date().timeIntervalSince1970 - 2, accuracy: 0.9, "a picture handed on late keeps the time it was shown")
        XCTAssertEqual(frame["display_id"] as? Int, 1)
        XCTAssertEqual(frame["excluded"] as? [Int], [700])
        XCTAssertTrue(frame["width"] as? Int == 64 && frame["height"] as? Int == 40)
        XCTAssertEqual(frame["avc"] as? String, Data("w".utf8).base64EncodedString())
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
    }

    func testFramesFollowTheAnswerAtMostOncePerInterval() throws {
        let stream = desktop()
        XCTAssertNil(code { try stream.start(["displays": [1], "max_fps": 2], request) })
        captures[0].show(try sample())
        XCTAssertTrue(events.all.isEmpty, "nothing before the answer")
        stream.state.answered()
        XCTAssertTrue(events.wait(for: 1, 1))
        let sentAt = Date()
        captures[0].show(try sample())
        XCTAssertTrue(events.wait(for: 2, 2), "the picture was not sent once the interval had passed")
        XCTAssertGreaterThan(Date().timeIntervalSince(sentAt), 0.3)
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
        captures[0].show(try sample(), late: true)
        XCTAssertFalse(events.wait(for: 3, 0.3), "a frame follows the stop")
    }

    func testEachDisplayHasItsOwnCaptureAndADroppedOneStops() throws {
        let stream = desktop()
        XCTAssertNotNil(started(stream, ["displays": [1, 2]]))
        XCTAssertEqual(captures.count, 2)
        XCTAssertNotNil(started(stream, ["displays": [2]]))
        XCTAssertEqual(captures.count, 2)
        XCTAssertEqual(captures[0].stopCount, 1)
        captures[1].show(try sample(32, 20))
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.map { $0.data["display_id"] as? Int }, [2])
        _ = stream.stop([:])
        XCTAssertEqual(captures[1].stopCount, 1)
    }

    func testACaptureThatStopsByItselfSendsDesktopEndedAndStopsTheOthers() throws {
        let stream = desktop()
        XCTAssertNotNil(started(stream, ["displays": [1, 2]]))
        captures[0].stopByItself()
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.name, "desktop.ended")
        XCTAssertEqual(events.all.first?.data["display_id"] as? Int, 1)
        XCTAssertTrue(eventually(1) { captures.allSatisfy { $0.stopCount == 1 } })
        captures[1].show(try sample())
        XCTAssertFalse(events.wait(for: 2, 0.3), "no frame follows the end")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
    }

    func testAStartThatFailsItsChecksLeavesNoCapture() {
        let stream = desktop()
        XCTAssertNotNil(started(stream, ["displays": [1]]))
        XCTAssertEqual(code { try stream.start(["displays": [1], "max_fps": 1000], request) }, "bad_request")
        XCTAssertTrue(eventually(1) { captures[0].stopCount == 1 }, "the capture of the earlier start still records")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
    }

    func testAStartThatAnswersTimeoutStopsTheCapturesThatStartAfterIt() {
        let stream = desktop(startLimit: 0.2) { $0.delay = 0.5 }
        XCTAssertEqual(code { try stream.start(["displays": [1, 2]], request) }, "timeout")
        XCTAssertTrue(eventually(3) { captures[0].endedCaptures == 1 && captures.allSatisfy { !$0.isRecording } },
                      "a late capture still records")
    }

    func testAStopThatHangsOnOneDisplayStillStopsTheOthers() {
        let stream = desktop()
        XCTAssertNotNil(started(stream, ["displays": [1, 2]]))
        for capture in captures { capture.stopHangs = true }
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
        XCTAssertEqual(captures.map(\.stopCount), [1, 1], "a display waited for another's stop")
    }

    func testAPictureTheEncoderFailsEndsTheCapture() throws {
        let encoder = HeldKeyFrames()
        let stream = desktop(encoder: encoder)
        XCTAssertNotNil(started(stream, ["displays": [1]]))
        captures[0].show(try sample())
        encoder.answer(.failed)
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.name, "desktop.ended")
    }

    func testAPictureTheEncoderDropsIsSubmittedAgain() throws {
        let encoder = HeldKeyFrames()
        let stream = desktop(encoder: encoder)
        XCTAssertNotNil(started(stream, ["displays": [1]]))
        captures[0].show(try sample())
        XCTAssertTrue(eventually(1) { encoder.waiting == 1 })
        encoder.answer(.dropped)
        XCTAssertTrue(eventually(1) { encoder.waiting == 1 }, "the dropped picture was not submitted again")
        encoder.answer(.encoded(Data("again".utf8)))
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.data["avc"] as? String, Data("again".utf8).base64EncodedString())
    }
}

/// Answers each picture at once.
private final class FakeKeyFrames: KeyFrameEncoder {
    func submit(_ pixels: CVPixelBuffer, at uptime: TimeInterval, quality: Double,
                completion: @escaping @Sendable (KeyFrame) -> Void) -> Bool {
        completion(.encoded(Data("w".utf8)))
        return true
    }
}

extension Outcome {
    var successResult: [String: Any]? {
        if case let .success(result) = self { return result }
        return nil
    }
}
