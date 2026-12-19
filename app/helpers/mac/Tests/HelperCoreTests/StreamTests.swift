// stream.start and stream.stop over a fake capture: the change ratio, the throttle, the JPEG's step down, replacing the
// target, stopping, the window going and the start watchdog. No screen is captured.
import CoreGraphics
import CoreVideo
@testable import HelperCore
import ImageIO
import XCTest

/// A capture that hands on the frames a test shows it, and can hang or fail as it starts. Like ScreenCaptureKit's, a
/// capture that ends after a stop starts a recording again, and the frame callback moves when the capture ends.
final class FakeCapture: StreamCapture, @unchecked Sendable {
    private let lock = NSLock()
    private var queue: DispatchQueue?
    private var frame: ((WindowSample) -> Void)?
    private var stopped: ((Error?) -> Void)?
    private(set) var targets: [Int] = []
    private(set) var stops = 0
    private var recording = false
    private var ended = 0
    var hang = false
    var failure: Error?
    var delay: TimeInterval = 0  // how long a capture takes, whether its task is cancelled or not
    var updateFailure: Error?    // thrown by a capture that moves a recording one

    func capture(_ target: StreamTarget, queue: DispatchQueue, frame: @escaping (WindowSample) -> Void,
                 stopped: @escaping (Error?) -> Void) async throws {
        let (hang, failure, delay) = lock.withLock { () -> (Bool, Error?, TimeInterval) in
            targets.append(target.windowId)
            self.queue = queue
            return (self.hang, self.failure, self.delay)
        }
        if hang { try await Task.sleep(for: .seconds(60)) }
        if delay > 0 {
            await withCheckedContinuation { done in DispatchQueue.global().asyncAfter(deadline: .now() + delay) { done.resume() } }
        }
        if let failure { throw failure }
        let refused = lock.withLock { () -> Error? in
            defer { ended += 1 }
            if recording, let updateFailure { return updateFailure }
            self.frame = frame
            self.stopped = stopped
            recording = true
            return nil
        }
        if let refused { throw refused }
    }

    func stop() async {
        lock.withLock {
            stops += 1
            frame = nil
            stopped = nil
            recording = false
        }
    }

    var stopCount: Int { lock.withLock { stops } }
    var windows: [Int] { lock.withLock { targets } }
    var isRecording: Bool { lock.withLock { recording } }
    var endedCaptures: Int { lock.withLock { ended } }

    /// Hands `image` on as ScreenCaptureKit would, on the stream's queue, and returns once it is taken.
    func show(_ image: CGImage) { show(WindowSample(image: image, pixels: nil)) }

    func show(_ sample: WindowSample) {
        let (queue, frame) = lock.withLock { (self.queue, self.frame) }
        queue?.sync { frame?(sample) }
    }

    func stopByItself() {
        let (queue, stopped) = lock.withLock { (self.queue, self.stopped) }
        queue?.sync { stopped?(nil) }
    }
}

/// The events that went out, live ones only.
final class SentEvents: @unchecked Sendable {
    private let lock = NSLock()
    private var sent: [(name: String, data: [String: Any])] = []

    func add(_ name: String, _ data: [String: Any]) { lock.withLock { sent.append((name, data)) } }
    var all: [(name: String, data: [String: Any])] { lock.withLock { sent } }
    var frames: [[String: Any]] { all.filter { $0.name == "stream.frame" }.map(\.data) }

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

/// A sample of width x height pixels of one grey, with the pixel buffer a video stream encodes.
func videoSample(_ width: Int = 64, _ height: Int = 40, grey: UInt8 = 128) throws -> WindowSample {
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
    private var made = 0

    override func setUp() {
        events = SentEvents()
        windows = KnownWindows()
        windows[11] = WindowStream.Window(pid: 501, bounds: CGRect(x: 10, y: 20, width: 640, height: 400))
        windows[12] = WindowStream.Window(pid: 502, bounds: CGRect(x: 0, y: 0, width: 300, height: 600))
        made = 0
        let sent = events
        Events.connect { name, data, live in if live() { sent.add(name, data) } }
    }

    override func tearDown() { Events.connect { _, _, _ in } }

    private func stream(_ capture: FakeCapture, startLimit: TimeInterval = 2, tick: TimeInterval = 1,
                        encoder: KeyFrameEncoder = FakeKeyFrames()) -> WindowStream {
        let windows = windows
        return WindowStream(make: { [unowned self] in made += 1; return capture }, encoder: { encoder },
                            lookup: { windows[$0] }, granted: { true }, startLimit: startLimit, tick: tick)
    }

    /// width x height RGBA pixels of fill(x, y)'s grey.
    private func image(_ width: Int = 640, _ height: Int = 400, _ fill: (Int, Int) -> UInt8) throws -> CGImage {
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        let pixels = try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self)
        for y in 0..<height {
            for x in 0..<width {
                let v = fill(x, y)
                for c in 0..<3 { pixels[(y * width + x) * 4 + c] = v }
            }
        }
        return try XCTUnwrap(context.makeImage())
    }

    private func started(_ stream: WindowStream, _ params: [String: Any]) -> [String: Any]? {
        guard case let .success(result) = stream.start(params, request) else { return nil }
        stream.state.answered()
        return result
    }

    private func code(_ outcome: Outcome) -> String? {
        if case let .failure(code, _, _) = outcome { return code }
        return nil
    }

    func testChangeRatioIsTheShareOfGridCellsThatMoved() throws {
        let grey = try XCTUnwrap(LumaGrid(try image { _, _ in 128 }))
        XCTAssertEqual(grey.width, 128)
        XCTAssertEqual(grey.height, 80)
        XCTAssertEqual(try XCTUnwrap(LumaGrid(try image { _, _ in 130 })).change(from: grey), 0)
        let half = try XCTUnwrap(LumaGrid(try image { x, _ in x < 320 ? 255 : 128 }))
        XCTAssertEqual(half.change(from: grey), 0.5, accuracy: 0.03)
        let other = try XCTUnwrap(LumaGrid(try image(400, 640) { _, _ in 128 }))
        XCTAssertEqual(other.change(from: grey), 1)
    }

    func testTheGateSendsTheFirstThenHoldsBackUntilItsIntervalAndSkipsUnchanged() throws {
        let grey = try XCTUnwrap(LumaGrid(try image { _, _ in 128 }))
        let half = try XCTUnwrap(LumaGrid(try image { x, _ in x < 320 ? 255 : 128 }))
        var gate = FrameGate(interval: 1)
        XCTAssertEqual(gate.decide(grey, at: 100), .send(1))
        gate.sent(grey, at: 100)
        XCTAssertEqual(gate.decide(half, at: 100.4), .wait(101))
        XCTAssertEqual(gate.decide(grey, at: 101), .skip)
        let caret = try XCTUnwrap(LumaGrid(try image { x, y in (100..<103).contains(x) && (60..<85).contains(y) ? 0 : 128 }))
        guard case let .send(delta) = gate.decide(caret, at: 101) else { return XCTFail("missing a caret change") }
        XCTAssertLessThan(delta, 0.01)
        guard case let .send(change) = gate.decide(half, at: 101) else { return XCTFail("a changed frame after its interval goes") }
        XCTAssertEqual(change, 0.5, accuracy: 0.03)
    }

    func testAFrameOverTheByteLimitIsEncodedAgainLowerThenSmaller() throws {
        var random = SystemRandomNumberGenerator()
        let noise = try image(1280, 800) { _, _ in UInt8.random(in: 0...255, using: &random) }
        let full = try XCTUnwrap(FrameEncoding.jpeg(noise, maxSide: 1280, quality: 0.9))
        XCTAssertTrue(full.width == 1280 && full.height == 800 && !full.downscaled)
        let lower = try XCTUnwrap(FrameEncoding.jpeg(noise, maxSide: 1280, quality: 0.9, maxBytes: full.data.count * 2 / 3))
        XCTAssertTrue(lower.downscaled && lower.data.count <= full.data.count * 2 / 3)
        let smaller = try XCTUnwrap(FrameEncoding.jpeg(noise, maxSide: 1280, quality: 0.9, maxBytes: full.data.count / 8))
        XCTAssertTrue(smaller.downscaled && smaller.width < 1280 && smaller.data.count <= full.data.count / 8)
        XCTAssertNil(FrameEncoding.jpeg(noise, maxSide: 1280, quality: 0.9, maxBytes: 100))
    }

    func testFramesFollowTheAnswerAtMostOnceASecondAndOnlyWhenChanged() throws {
        let capture = FakeCapture()
        let stream = stream(capture)
        guard case let .success(result) = stream.start(["pid": 501, "window_id": 11, "max_fps": 1], request) else { return XCTFail("start") }
        XCTAssertEqual(result["window_id"] as? Int, 11)
        XCTAssertEqual(result["capturer_pid"] as? Int, Int(getpid()))
        XCTAssertEqual(result["replaced"] as? Bool, false)
        let grey = try image { _, _ in 128 }, half = try image { x, _ in x < 320 ? 255 : 128 }
        capture.show(grey)
        XCTAssertTrue(events.all.isEmpty, "nothing before the answer")
        stream.state.answered()
        XCTAssertTrue(events.wait(for: 1, 1))
        let first = try XCTUnwrap(events.frames.first)
        XCTAssertEqual(first["seq"] as? Int, 1)
        XCTAssertEqual(first["window_id"] as? Int, 11)
        XCTAssertEqual(first["change_ratio"] as? Double, 1)
        XCTAssertEqual(first["downscaled"] as? Bool, false)
        XCTAssertTrue(first["width"] as? Int == 640 && first["height"] as? Int == 400)
        XCTAssertEqual(first["bounds"] as? [String: Double], ["x": 10, "y": 20, "width": 640, "height": 400])
        let jpeg = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(first["jpeg"] as? String)))
        XCTAssertNotNil(CGImageSourceCreateWithData(jpeg as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) })
        let sentAt = Date()
        capture.show(half)  // held back until a second after the first
        XCTAssertTrue(events.wait(for: 2, 2))
        XCTAssertGreaterThan(Date().timeIntervalSince(sentAt), 0.8)
        let second = try XCTUnwrap(events.frames.last)
        XCTAssertEqual(second["seq"] as? Int, 2)
        XCTAssertEqual(try XCTUnwrap(second["change_ratio"] as? Double), 0.5, accuracy: 0.03)
        Thread.sleep(forTimeInterval: 1.1)
        capture.show(half)
        XCTAssertFalse(events.wait(for: 3, 0.3), "an unchanged frame does not go")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
    }

    func testAStartOnAnotherWindowMovesTheOneCaptureThere() throws {
        let capture = FakeCapture()
        let stream = stream(capture)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        capture.show(try image { _, _ in 128 })
        XCTAssertTrue(events.wait(for: 1, 1))
        let result = try XCTUnwrap(started(stream, ["pid": 502, "window_id": 12, "max_side": 320]))
        XCTAssertEqual(result["replaced"] as? Bool, true)
        XCTAssertEqual(made, 1)
        XCTAssertEqual(capture.windows, [11, 12])
        XCTAssertEqual(capture.stopCount, 0)
        capture.show(try image(300, 600) { _, _ in 128 })
        XCTAssertTrue(events.wait(for: 2, 1))
        let frame = try XCTUnwrap(events.frames.last)
        XCTAssertEqual(frame["window_id"] as? Int, 12)
        XCTAssertEqual(frame["seq"] as? Int, 2)
        XCTAssertEqual(frame["change_ratio"] as? Double, 1)
        XCTAssertTrue(frame["width"] as? Int == 160 && frame["height"] as? Int == 320)
        _ = stream.stop([:])
    }

    func testStopEndsTheStreamAndNothingFollows() throws {
        let capture = FakeCapture()
        let stream = stream(capture)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
        XCTAssertEqual(capture.stopCount, 1)
        capture.show(try image { _, _ in 128 })
        XCTAssertFalse(events.wait(for: 1, 0.3))
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
        XCTAssertEqual(capture.stopCount, 1)
    }

    func testAStartThatHangsAnswersTimeoutAndLeavesNoStream() throws {
        let capture = FakeCapture()
        capture.hang = true
        let stream = stream(capture, startLimit: 0.3)
        let began = Date()
        XCTAssertEqual(code(stream.start(["pid": 501, "window_id": 11], request)), "timeout")
        XCTAssertLessThan(Date().timeIntervalSince(began), 1.5)
        let deadline = Date().addingTimeInterval(1)
        while capture.stopCount == 0 && Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
        XCTAssertEqual(capture.stopCount, 1)
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
        capture.hang = false
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]), "a later start makes a new capture")
        XCTAssertEqual(made, 2)
        _ = stream.stop([:])
    }

    func testAStartTheCaptureRefusesLeavesNoStream() {
        let capture = FakeCapture()
        capture.failure = WindowStream.Failure.windowGone
        let stream = stream(capture)
        XCTAssertEqual(code(stream.start(["pid": 501, "window_id": 11], request)), "window_gone")
        capture.failure = NSError(domain: "test", code: 1)
        XCTAssertEqual(code(stream.start(["pid": 501, "window_id": 11], request)), "capture_failed")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
    }

    func testParamsOutOfRangeAndAnotherProcesssWindowLeaveTheStreamAsItWas() {
        let capture = FakeCapture()
        let stream = stream(capture)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        for params: [String: Any] in [["max_fps": 61], ["max_fps": 0], ["max_side": 1281], ["quality": 0], ["quality": 1.5]] {
            XCTAssertEqual(code(stream.start(params.merging(["pid": 502, "window_id": 12]) { a, _ in a }, request)), "bad_request",
                           "\(params)")
        }
        XCTAssertEqual(code(stream.start(["pid": 501, "window_id": 12], request)), "window_gone")
        XCTAssertEqual(code(stream.start(["pid": 501, "window_id": 99], request)), "window_gone")
        XCTAssertEqual(capture.windows, [11])
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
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
        let deadline = Date().addingTimeInterval(1)
        while capture.stopCount == 0 && Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
        XCTAssertEqual(capture.stopCount, 1)
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
    }

    func testACaptureThatStopsByItselfEndsWithFailed() throws {
        let capture = FakeCapture()
        let stream = stream(capture)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        capture.stopByItself()
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.name, "stream.ended")
        XCTAssertEqual(events.all.first?.data["reason"] as? String, "failed")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
    }

    func testAStartThatAnswersTimeoutStopsTheCaptureThatStartsAfterIt() {
        let capture = FakeCapture()
        capture.delay = 0.5
        let stream = stream(capture, startLimit: 0.2)
        XCTAssertEqual(code(stream.start(["pid": 501, "window_id": 11], request)), "timeout")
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
        XCTAssertTrue(eventually(2) { capture.windows.count == 2 }, "the resize reached the capture")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
        XCTAssertTrue(eventually(2) { capture.endedCaptures == 2 && !capture.isRecording }, "the resized capture still records")
    }

    func testAResizeUnderWayWhenAStartMovesTheStreamLeavesTheNewWindowItsFrames() throws {
        let capture = FakeCapture()
        let stream = stream(capture, tick: 0.05)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        capture.delay = 0.5
        resize(11)
        XCTAssertTrue(eventually(2) { capture.windows.count == 2 }, "the resize reached the capture")
        capture.delay = 0
        XCTAssertNotNil(started(stream, ["pid": 502, "window_id": 12]))
        XCTAssertTrue(eventually(2) { capture.endedCaptures == 3 })
        capture.show(try image(300, 600) { _, _ in 128 })
        XCTAssertTrue(events.wait(for: 1, 1), "the new window's frame went nowhere")
        XCTAssertEqual(events.frames.last?["window_id"] as? Int, 12)
        _ = stream.stop([:])
    }

    func testAResizeTheCaptureCannotFollowEndsTheStreamWithFailed() {
        let capture = FakeCapture()
        let stream = stream(capture, tick: 0.05)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        capture.updateFailure = NSError(domain: "test", code: 2)
        resize(11)
        XCTAssertTrue(events.wait(for: 1, 2), "no stream.ended")
        XCTAssertEqual(events.all.first?.name, "stream.ended")
        XCTAssertEqual(events.all.first?.data["reason"] as? String, "failed")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
    }

    func testAWindowThatMovesWhileItsPictureEncodesGetsItWithTheNewBounds() throws {
        let capture = FakeCapture(), encoder = HeldKeyFrames()
        let stream = stream(capture, tick: 60, encoder: encoder)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11, "video": true]))
        capture.show(try videoSample())
        XCTAssertEqual(encoder.waiting, 1)
        windows[11] = WindowStream.Window(pid: 501, bounds: CGRect(x: 110, y: 70, width: 640, height: 400))
        encoder.answer(.encoded(Data("moved".utf8)))
        XCTAssertTrue(events.wait(for: 1, 1), "the moved window's picture did not go")
        XCTAssertEqual(events.all.first?.name, "stream.video")
        XCTAssertEqual(events.all.first?.data["bounds"] as? [String: Double], ["x": 110, "y": 70, "width": 640, "height": 400])
        _ = stream.stop([:])
    }

    func testAWindowThatResizesWhileItsPictureEncodesDropsItAndSendsTheNext() throws {
        let capture = FakeCapture(), encoder = HeldKeyFrames()
        let stream = stream(capture, tick: 60, encoder: encoder)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11, "video": true]))
        capture.show(try videoSample())
        resize(11)
        encoder.answer(.encoded(Data("old size".utf8)))
        XCTAssertFalse(events.wait(for: 1, 0.3), "the picture of the old size went")
        capture.show(try videoSample())
        XCTAssertEqual(encoder.waiting, 1, "the next picture, unchanged, is encoded")
        encoder.answer(.encoded(Data("new size".utf8)))
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.data["avc"] as? String, Data("new size".utf8).base64EncodedString())
        XCTAssertEqual(events.all.first?.data["bounds"] as? [String: Double], ["x": 10, "y": 20, "width": 740, "height": 400])
        _ = stream.stop([:])
    }

    func testAPictureTheEncoderDropsLeavesTheStreamRunningAndTheNextGoes() throws {
        let capture = FakeCapture(), encoder = HeldKeyFrames()
        let stream = stream(capture, tick: 60, encoder: encoder)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11, "video": true]))
        capture.show(try videoSample())
        encoder.answer(.dropped)
        XCTAssertFalse(events.wait(for: 1, 0.3), "a dropped picture sent \(events.all.first?.name ?? "")")
        capture.show(try videoSample())
        XCTAssertEqual(encoder.waiting, 1, "the next picture, unchanged, is encoded")
        encoder.answer(.encoded(Data("next".utf8)))
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.name, "stream.video")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
    }

    func testAPictureTheEncoderFailsEndsTheStreamWithFailed() throws {
        let capture = FakeCapture(), encoder = HeldKeyFrames()
        let stream = stream(capture, tick: 60, encoder: encoder)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11, "video": true]))
        capture.show(try videoSample())
        encoder.answer(.failed)
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.name, "stream.ended")
        XCTAssertEqual(events.all.first?.data["reason"] as? String, "failed")
    }
}

extension Outcome {
    var successResult: [String: Any]? {
        if case let .success(result) = self { return result }
        return nil
    }
}
