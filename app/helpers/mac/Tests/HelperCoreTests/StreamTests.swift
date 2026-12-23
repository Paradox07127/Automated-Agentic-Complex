// stream.start, stream.stop, desktop.start and desktop.stop over a fake capture and encoder. No screen is captured.
import CoreGraphics
import CoreVideo
@testable import HelperCore
import XCTest

/// A capture that hands on the frames a test shows it. Like ScreenCaptureKit's, one that ends after a stop starts a
/// recording again, and the frame callback moves when the capture ends.
final class FakeCapture: StreamCapture, @unchecked Sendable {
    private struct State {
        var targets: [Int] = [], stops = 0, ended = 0, recording = false, excluded: [Int] = []
        var queue: DispatchQueue?, frame: ((WindowSample) -> Void)?, lastFrame: ((WindowSample) -> Void)?, stopped: (() -> Void)?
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

    func capture(_ target: CaptureTarget, queue: DispatchQueue, frame: @escaping (WindowSample) -> Void,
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
            state.excluded = (target.exclude ?? []).filter(onScreen.contains)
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
    func show(_ sample: WindowSample, late: Bool = false) {
        let state = lock.withLock { self.state }
        state.queue?.sync { (late ? state.lastFrame : state.frame)?(WindowSample(image: sample.image, pixels: sample.pixels, excluded: state.excluded)) }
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

    func ready() -> Bool { true }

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

/// A sample of width x height pixels of one grey, with its pixel buffer.
func sample(_ width: Int = 64, _ height: Int = 40, grey: UInt8 = 128) throws -> WindowSample {
    let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
    context.setFillColor(gray: CGFloat(grey) / 255, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    var pixels: CVPixelBuffer?
    XCTAssertEqual(CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &pixels), kCVReturnSuccess)
    return WindowSample(image: try XCTUnwrap(context.makeImage()), pixels: try XCTUnwrap(pixels))
}

final class KnownWindows: @unchecked Sendable {
    private let lock = NSLock()
    private var known: [Int: WindowStream.Window] = [:]

    subscript(id: Int) -> WindowStream.Window? {
        get { lock.withLock { known[id] } }
        set { lock.withLock { known[id] = newValue } }
    }
}

final class StreamTests: XCTestCase {
    private let request = Request(cancelled: { false }, commit: { true })
    private var events = SentEvents()
    private var windows = KnownWindows()
    private let lock = NSLock()
    private var makes = 0
    private var made: Int { lock.withLock { makes } }

    override func setUp() {
        events = SentEvents()
        windows = KnownWindows()
        windows[11] = WindowStream.Window(pid: 501, bounds: CGRect(x: 10, y: 20, width: 640, height: 400))
        windows[12] = WindowStream.Window(pid: 502, bounds: CGRect(x: 0, y: 0, width: 300, height: 600))
        makes = 0
        let sent = events
        Events.connect { name, data, live in if live() { sent.add(name, data) } }
    }

    override func tearDown() { Events.connect { _, _, _ in } }

    private func stream(_ capture: FakeCapture, startLimit: TimeInterval = 2, tick: TimeInterval = 1,
                        encoder: KeyFrameEncoder = HeldKeyFrames()) -> WindowStream {
        let windows = windows
        return WindowStream(make: { [unowned self] in lock.withLock { makes += 1 }; return capture }, encoder: { encoder },
                            lookup: { windows[$0] }, granted: { true }, startLimit: startLimit, tick: tick)
    }

    private func started(_ stream: WindowStream, _ params: [String: Any]) -> [String: Any]? {
        guard case let .success(result)? = try? stream.start(params, request) else { return nil }
        stream.state.answered()
        return result
    }

    func testAFrameOverTheByteLimitIsEncodedAgainLowerThenSmaller() throws {
        var random = SystemRandomNumberGenerator()
        let context = try XCTUnwrap(CGContext(data: nil, width: 1280, height: 800, bitsPerComponent: 8, bytesPerRow: 1280 * 4,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        for k in 0..<1280 * 800 * 4 { context.data!.storeBytes(of: UInt8.random(in: 0...255, using: &random), toByteOffset: k, as: UInt8.self) }
        let noise = try XCTUnwrap(context.makeImage())
        let full = try XCTUnwrap(FrameEncoding.jpeg(noise, maxSide: 1280, quality: 0.9))
        XCTAssertTrue(full.image.width == 1280 && full.image.height == 800 && !full.downscaled)
        let lower = try XCTUnwrap(FrameEncoding.jpeg(noise, maxSide: 1280, quality: 0.9, maxBytes: full.image.data.count * 2 / 3))
        XCTAssertTrue(lower.downscaled && lower.image.data.count <= full.image.data.count * 2 / 3)
        let smaller = try XCTUnwrap(FrameEncoding.jpeg(noise, maxSide: 1280, quality: 0.9, maxBytes: full.image.data.count / 8))
        XCTAssertTrue(smaller.downscaled && smaller.image.width < 1280 && smaller.image.data.count <= full.image.data.count / 8)
        XCTAssertNil(FrameEncoding.jpeg(noise, maxSide: 1280, quality: 0.9, maxBytes: 100))
    }

    func testFramesFollowTheAnswerAtMostOncePerIntervalAndOnlyWhenChanged() throws {
        let capture = FakeCapture()
        let stream = stream(capture)
        XCTAssertNil(code { try stream.start(["pid": 501, "window_id": 11, "max_fps": 2], request) })
        capture.show(try sample(grey: 128))
        XCTAssertTrue(events.all.isEmpty, "nothing before the answer")
        stream.state.answered()
        XCTAssertTrue(events.wait(for: 1, 1))
        let first = try XCTUnwrap(events.all.first?.data)
        XCTAssertTrue(first["width"] as? Int == 64 && first["height"] as? Int == 40)
        XCTAssertEqual(first["bounds"] as? [String: Double], ["x": 10, "y": 20, "width": 640, "height": 400])
        let sentAt = Date()
        capture.show(try sample(grey: 255))
        XCTAssertTrue(events.wait(for: 2, 2), "the change was not sent once the interval had passed")
        XCTAssertGreaterThan(Date().timeIntervalSince(sentAt), 0.3)
        XCTAssertEqual(events.all.last?.data["change_ratio"] as? Double, 1)
        Thread.sleep(forTimeInterval: 0.6)
        capture.show(try sample(grey: 255))
        XCTAssertFalse(events.wait(for: 3, 0.3), "an unchanged frame does not go")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
    }

    func testStopEndsTheStreamAndNothingFollows() throws {
        let capture = FakeCapture()
        let stream = stream(capture)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
        XCTAssertEqual(capture.stopCount, 1)
        capture.show(try sample(), late: true)
        XCTAssertFalse(events.wait(for: 1, 0.3))
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
        XCTAssertEqual(capture.stopCount, 1)
    }

    func testAnotherProcesssWindowIsNotCaptured() {
        let capture = FakeCapture()
        let stream = stream(capture)
        for id in [12, 99] { XCTAssertEqual(code { try stream.start(["pid": 501, "window_id": id], request) }, "window_gone") }
        XCTAssertEqual(capture.targets, [])
    }

    func testTheWindowGoingEndsTheStreamWithStreamEnded() throws {
        let capture = FakeCapture()
        let stream = stream(capture, tick: 0.05)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        windows[11] = nil
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.name, "stream.ended")
        XCTAssertEqual(events.all.first?.data["reason"] as? String, "window_gone")
        XCTAssertEqual(events.all.first?.data["window_id"] as? Int, 11)
        XCTAssertTrue(eventually(1) { capture.stopCount == 1 })
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
    }

    func testAStartThatAnswersTimeoutStopsTheCaptureThatStartsAfterIt() {
        let capture = FakeCapture()
        capture.delay = 0.5
        let stream = stream(capture, startLimit: 0.2)
        XCTAssertEqual(code { try stream.start(["pid": 501, "window_id": 11], request) }, "timeout")
        XCTAssertTrue(eventually(2) { capture.endedCaptures == 1 && !capture.isRecording }, "the late capture still records")
    }

    private func resize(_ id: Int) {
        let old = windows[id]!
        windows[id] = WindowStream.Window(pid: old.pid, bounds: CGRect(origin: old.bounds.origin,
                                                                      size: CGSize(width: old.bounds.width + 100, height: old.bounds.height)))
    }

    func testAResizeUnderWayWhenTheStreamStopsLeavesNoCaptureRecording() {
        let capture = FakeCapture()
        let stream = stream(capture, tick: 0.05)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        capture.delay = 0.5
        resize(11)
        XCTAssertTrue(eventually(2) { capture.targets.count == 2 }, "the resize reached the capture")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
        XCTAssertTrue(eventually(2) { capture.endedCaptures == 2 && !capture.isRecording }, "the resized capture still records")
    }

    func testAResizeUnderWayWhenAStartMovesTheStreamLeavesTheNewWindowItsFrames() throws {
        let capture = FakeCapture()
        let stream = stream(capture, tick: 0.05)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        capture.delay = 0.5
        resize(11)
        XCTAssertTrue(eventually(2) { capture.targets.count == 2 }, "the resize reached the capture")
        capture.delay = 0
        XCTAssertNotNil(started(stream, ["pid": 502, "window_id": 12]))
        XCTAssertTrue(eventually(2) { capture.endedCaptures == 3 })
        capture.show(try sample())
        XCTAssertTrue(events.wait(for: 1, 1), "the new window's frame went nowhere")
        XCTAssertEqual(events.all.last?.data["window_id"] as? Int, 12)
        _ = stream.stop([:])
    }

    func testAWindowThatResizesWhileItsPictureEncodesDropsItAndSendsTheNext() throws {
        let capture = FakeCapture(), encoder = HeldKeyFrames()
        let stream = stream(capture, tick: 0.05, encoder: encoder)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11, "video": true]))
        capture.show(try sample())
        resize(11)
        XCTAssertTrue(eventually(2) { capture.targets.count == 2 }, "the window check saw the resize")
        encoder.answer(.encoded(Data("old size".utf8)))
        XCTAssertFalse(events.wait(for: 1, 0.3), "the picture of the old size went")
        capture.show(try sample())
        XCTAssertEqual(encoder.waiting, 1, "the next picture, unchanged, is encoded")
        encoder.answer(.encoded(Data("new size".utf8)))
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.data["avc"] as? String, Data("new size".utf8).base64EncodedString())
        XCTAssertEqual(events.all.first?.data["bounds"] as? [String: Double], ["x": 10, "y": 20, "width": 740, "height": 400])
        _ = stream.stop([:])
    }

    func testAPictureTheEncoderFailsEndsTheStreamWithFailed() throws {
        let capture = FakeCapture(), encoder = HeldKeyFrames()
        let stream = stream(capture, tick: 60, encoder: encoder)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11, "video": true]))
        capture.show(try sample())
        encoder.answer(.failed)
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.name, "stream.ended")
        XCTAssertEqual(events.all.first?.data["reason"] as? String, "failed")
    }

    func testAVideoStartWithNoEncoderLeavesNoStreamOfTheOneRunning() throws {
        let capture = FakeCapture()
        let stream = stream(capture, tick: 60, encoder: NoKeyFrames())
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        XCTAssertEqual(code { try stream.start(["pid": 502, "window_id": 12, "video": true], request) }, "no_encoder")
        XCTAssertEqual(capture.targets, [11], "the window without an encoder was captured")
        XCTAssertTrue(eventually(1) { capture.stopCount == 1 && !capture.isRecording }, "the running capture still records")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
        capture.show(try sample())
        XCTAssertFalse(events.wait(for: 1, 0.3), "an event followed the answer")
    }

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
        XCTAssertEqual(result["capturer_pid"] as? Int, Int(getpid()))
        captures[0].show(try sample())
        XCTAssertTrue(events.wait(for: 1, 1))
        let frame = try XCTUnwrap(events.all.first?.data)
        XCTAssertEqual(frame["display_id"] as? Int, 1)
        XCTAssertEqual(frame["excluded"] as? [Int], [700])
        XCTAssertTrue(frame["width"] as? Int == 64 && frame["height"] as? Int == 40)
        XCTAssertEqual(frame["change_ratio"] as? Double, 1)
        XCTAssertEqual(frame["avc"] as? String, Data("w".utf8).base64EncodedString())
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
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

    func ready() -> Bool { true }
}

/// A machine with no H.264 encoder.
final class NoKeyFrames: KeyFrameEncoder {
    func submit(_ pixels: CVPixelBuffer, at uptime: TimeInterval, quality: Double,
                completion: @escaping @Sendable (KeyFrame) -> Void) -> Bool { false }

    func ready() -> Bool { false }
}

extension Outcome {
    var successResult: [String: Any]? {
        if case let .success(result) = self { return result }
        return nil
    }
}
