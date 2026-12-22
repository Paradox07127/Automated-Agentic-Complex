// stream.start and stream.stop over a fake capture: the change ratio, the throttle, the JPEG's step down, replacing the
// target, stopping, the window going and the start watchdog. No screen is captured.
import CoreGraphics
import CoreVideo
@testable import HelperCore
import ImageIO
import XCTest

/// A capture that hands on the frames a test shows it, and can hang as it starts. Like ScreenCaptureKit's, a capture
/// that ends after a stop starts a recording again, and the frame callback moves when the capture ends.
final class FakeCapture: StreamCapture, @unchecked Sendable {
    private let lock = NSLock()
    private var queue: DispatchQueue?
    private var frame: ((WindowSample) -> Void)?
    private var lastFrame: ((WindowSample) -> Void)?
    private(set) var targets: [Int] = []
    private(set) var stops = 0
    private var recording = false
    private var ended = 0
    private var hangs = false
    private var takes: TimeInterval = 0
    var hang: Bool { get { lock.withLock { hangs } } set { lock.withLock { hangs = newValue } } }
    /// How long a capture takes, whether its task is cancelled or not.
    var delay: TimeInterval { get { lock.withLock { takes } } set { lock.withLock { takes = newValue } } }

    func capture(_ target: StreamTarget, queue: DispatchQueue, frame: @escaping (WindowSample) -> Void,
                 stopped: @escaping (Error?) -> Void) async throws {
        let (hang, delay) = lock.withLock { () -> (Bool, TimeInterval) in
            targets.append(target.windowId)
            self.queue = queue
            return (hangs, takes)
        }
        if hang { try await Task.sleep(for: .seconds(60)) }
        if delay > 0 {
            await withCheckedContinuation { done in DispatchQueue.global().asyncAfter(deadline: .now() + delay) { done.resume() } }
        }
        lock.withLock {
            ended += 1
            self.frame = frame
            lastFrame = frame
            recording = true
        }
    }

    func stop() async {
        lock.withLock {
            stops += 1
            frame = nil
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

    /// Hands `image` to the last capture's frame callback even after its stop, as a frame already under way would.
    func showLate(_ image: CGImage) {
        let (queue, frame) = lock.withLock { (self.queue, self.lastFrame) }
        queue?.sync { frame?(WindowSample(image: image, pixels: nil)) }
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
                        encoder: KeyFrameEncoder = FakeKeyFrames()) -> WindowStream {
        let windows = windows
        return WindowStream(make: { [unowned self] in lock.withLock { makes += 1 }; return capture }, encoder: { encoder },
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

    func testStopEndsTheStreamAndNothingFollows() throws {
        let capture = FakeCapture()
        let stream = stream(capture)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
        XCTAssertEqual(capture.stopCount, 1)
        capture.showLate(try image { _, _ in 128 })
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

    func testAWindowThatResizesWhileItsPictureEncodesDropsItAndSendsTheNext() throws {
        let capture = FakeCapture(), encoder = HeldKeyFrames()
        let stream = stream(capture, tick: 0.05, encoder: encoder)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11, "video": true]))
        capture.show(try videoSample())
        resize(11)
        XCTAssertTrue(eventually(2) { capture.windows.count == 2 }, "the window check saw the resize")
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

    func testAVideoStartWithNoEncoderAnswersNoEncoderBeforeAnyCaptureAndAJpegStartStillGoes() throws {
        let capture = FakeCapture()
        let stream = stream(capture, tick: 60, encoder: NoKeyFrames())
        XCTAssertEqual(code(stream.start(["pid": 501, "window_id": 11, "video": true], request)), "no_encoder")
        XCTAssertEqual(made, 0, "a capture was made")
        XCTAssertEqual(capture.windows, [])
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]), "a start without video never answers no_encoder")
        capture.show(try image { _, _ in 128 })
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.name, "stream.frame")
        _ = stream.stop([:])
    }

    func testAVideoStartWithNoEncoderLeavesNoStreamOfTheOneRunning() throws {
        let capture = FakeCapture()
        let stream = stream(capture, tick: 60, encoder: NoKeyFrames())
        XCTAssertNotNil(started(stream, ["pid": 501, "window_id": 11]))
        XCTAssertEqual(code(stream.start(["pid": 502, "window_id": 12, "video": true], request)), "no_encoder")
        XCTAssertEqual(capture.windows, [11], "the window without an encoder was captured")
        XCTAssertTrue(eventually(1) { capture.stopCount == 1 && !capture.isRecording }, "the running capture still records")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
        capture.show(try image { _, _ in 128 })
        XCTAssertFalse(events.wait(for: 1, 0.3), "an event followed the answer")
    }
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
