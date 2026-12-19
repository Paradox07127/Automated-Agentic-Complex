// desktop.start and desktop.stop over a fake display capture and encoder: the windows each frame leaves out, moving the
// exclusion, one capture per display, a missing display and a capture that stops by itself. No screen is captured.
import CoreGraphics
import CoreVideo
@testable import HelperCore
import XCTest

/// Holds the first stop of the captures that share it until released; later ones return.
final class StopHang: @unchecked Sendable {
    private let lock = NSLock()
    private var first = true
    private var held: CheckedContinuation<Void, Never>?

    func stop() async {
        guard lock.withLock({ () -> Bool in defer { first = false }; return first }) else { return }
        await withCheckedContinuation { done in lock.withLock { held = done } }
    }

    func release() { lock.withLock { () -> CheckedContinuation<Void, Never>? in defer { held = nil }; return held }?.resume() }
}

/// A display capture that leaves out the requested windows it knows, and hands on the frames a test shows it. Like
/// ScreenCaptureKit's, a capture that ends after a stop starts a recording again.
final class FakeDisplayCapture: DisplayCapture, @unchecked Sendable {
    private let lock = NSLock()
    private let onScreen: Set<Int>
    private var queue: DispatchQueue?
    private var frame: ((WindowSample, [Int]) -> Void)?
    private var stopped: ((Error?) -> Void)?
    private var excluded: [Int] = []
    private var recording = false
    private var ended = 0
    private(set) var stops = 0
    var failure: Error?
    var delay: TimeInterval = 0     // how long a capture takes, whether its task is cancelled or not
    var entered: (() -> Void)?      // called as a capture begins
    var stopHang: StopHang?

    init(onScreen: Set<Int>) { self.onScreen = onScreen }

    func capture(_ target: DisplayTarget, queue: DispatchQueue, frame: @escaping (WindowSample, [Int]) -> Void,
                 stopped: @escaping (Error?) -> Void) async throws -> [Int] {
        if let failure = lock.withLock({ self.failure }) { throw failure }
        entered?()
        if delay > 0 {
            let delay = delay
            await withCheckedContinuation { done in DispatchQueue.global().asyncAfter(deadline: .now() + delay) { done.resume() } }
        }
        return lock.withLock {
            self.queue = queue
            self.frame = frame
            self.stopped = stopped
            excluded = target.exclude.filter(onScreen.contains)
            recording = true
            ended += 1
            return excluded
        }
    }

    func stop() async {
        lock.withLock { stops += 1; frame = nil; stopped = nil; recording = false }
        await stopHang?.stop()
    }

    var stopCount: Int { lock.withLock { stops } }
    var isRecording: Bool { lock.withLock { recording } }
    var endedCaptures: Int { lock.withLock { ended } }

    func show(_ sample: WindowSample) {
        let (queue, frame, excluded) = lock.withLock { (self.queue, self.frame, self.excluded) }
        queue?.sync { frame?(sample, excluded) }
    }

    func stopByItself() {
        let (queue, stopped) = lock.withLock { (self.queue, self.stopped) }
        queue?.sync { stopped?(nil) }
    }
}

/// Answers each picture at once with its width as the access unit's bytes.
final class FakeKeyFrames: KeyFrameEncoder {
    func submit(_ pixels: CVPixelBuffer, at uptime: TimeInterval, quality: Double,
                completion: @escaping @Sendable (KeyFrame) -> Void) -> Bool {
        completion(.encoded(Data("w\(CVPixelBufferGetWidth(pixels))".utf8)))
        return true
    }
}

final class DesktopStreamTests: XCTestCase {
    private let request = Request(cancelled: { false }, commit: { true })
    private var events = SentEvents()
    private var captures: [Int: FakeDisplayCapture] = [:]
    private var made = 0

    override func setUp() {
        events = SentEvents()
        captures = [:]
        made = 0
        let sent = events
        Events.connect { name, data, live in if live() { sent.add(name, data) } }
    }

    override func tearDown() { Events.connect { _, _, _ in } }

    private func stream(onScreen: Set<Int> = [700, 900], startLimit: TimeInterval = 5,
                        encoder: @escaping () -> KeyFrameEncoder = { FakeKeyFrames() },
                        made fake: @escaping (Int, FakeDisplayCapture) -> Void = { _, _ in }) -> DesktopStream {
        DesktopStream(make: { [unowned self] id in
            made += 1
            let capture = FakeDisplayCapture(onScreen: onScreen)
            fake(id, capture)
            captures[id] = capture
            return capture
        }, encoder: encoder, granted: { true }, startLimit: startLimit)
    }

    private func started(_ stream: DesktopStream, _ params: [String: Any]) -> [String: Any]? {
        guard case let .success(result) = stream.start(params, request) else { return nil }
        stream.state.answered()
        return result
    }

    private func sample(_ width: Int = 64, _ height: Int = 40, grey: UInt8 = 128) throws -> WindowSample {
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(gray: CGFloat(grey) / 255, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        var pixels: CVPixelBuffer?
        XCTAssertEqual(CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &pixels), kCVReturnSuccess)
        return WindowSample(image: try XCTUnwrap(context.makeImage()), pixels: try XCTUnwrap(pixels))
    }

    private var videos: [[String: Any]] { events.all.filter { $0.name == "desktop.video" }.map(\.data) }

    func testEachFrameNamesTheWindowsItsCaptureLeftOut() throws {
        let stream = stream()
        let result = try XCTUnwrap(started(stream, ["displays": [1], "exclude": [700, 701], "max_fps": 30]))
        XCTAssertEqual(result["displays"] as? [Int], [1])
        XCTAssertEqual(result["excluded"] as? [Int], [700], "a window that is not on screen is not reported left out")
        XCTAssertEqual(result["capturer_pid"] as? Int, Int(getpid()))
        try XCTUnwrap(captures[1]).show(try sample())
        XCTAssertTrue(events.wait(for: 1, 1))
        let frame = try XCTUnwrap(videos.first)
        XCTAssertEqual(frame["display_id"] as? Int, 1)
        XCTAssertEqual(frame["excluded"] as? [Int], [700])
        XCTAssertTrue(frame["width"] as? Int == 64 && frame["height"] as? Int == 40)
        XCTAssertEqual(frame["change_ratio"] as? Double, 1)
        XCTAssertEqual(frame["avc"] as? String, Data("w64".utf8).base64EncodedString())
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
    }

    func testAStartWhileRunningMovesTheExclusionOnTheSameCapture() throws {
        let stream = stream()
        XCTAssertNotNil(started(stream, ["displays": [1], "exclude": [700]]))
        let result = try XCTUnwrap(started(stream, ["displays": [1], "exclude": [900]]))
        XCTAssertEqual(result["excluded"] as? [Int], [900])
        XCTAssertEqual(made, 1)
        XCTAssertEqual(try XCTUnwrap(captures[1]).stopCount, 0)
        try XCTUnwrap(captures[1]).show(try sample())
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(videos.first?["excluded"] as? [Int], [900])
        XCTAssertEqual(videos.first?["change_ratio"] as? Double, 1, "the moved capture's first frame always goes")
        _ = stream.stop([:])
    }

    func testEachDisplayHasItsOwnCaptureAndADroppedOneStops() throws {
        let stream = stream()
        XCTAssertNotNil(started(stream, ["displays": [1, 2]]))
        XCTAssertEqual(made, 2)
        XCTAssertNotNil(started(stream, ["displays": [2]]))
        XCTAssertEqual(made, 2)
        XCTAssertEqual(try XCTUnwrap(captures[1]).stopCount, 1)
        try XCTUnwrap(captures[2]).show(try sample(32, 20))
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(videos.map { $0["display_id"] as? Int }, [2])
        _ = stream.stop([:])
        XCTAssertEqual(try XCTUnwrap(captures[2]).stopCount, 1)
    }

    func testADisplayThatIsNotThereIsDisplayGoneAndLeavesNoCapture() throws {
        let stream = DesktopStream(make: { _ in
            let capture = FakeDisplayCapture(onScreen: [])
            capture.failure = DesktopStream.Failure.displayGone
            return capture
        }, encoder: { FakeKeyFrames() }, granted: { true })
        guard case let .failure(code, _, _) = stream.start(["displays": [5]], request) else { return XCTFail("started") }
        XCTAssertEqual(code, "display_gone")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
    }

    func testACaptureThatStopsByItselfSendsDesktopEndedAndStopsTheOthers() throws {
        let stream = stream()
        XCTAssertNotNil(started(stream, ["displays": [1, 2]]))
        try XCTUnwrap(captures[1]).stopByItself()
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.name, "desktop.ended")
        XCTAssertEqual(events.all.first?.data["display_id"] as? Int, 1)
        let deadline = Date().addingTimeInterval(1)
        while !captures.values.allSatisfy({ $0.stopCount == 1 }), Date() < deadline { Thread.sleep(forTimeInterval: 0.01) }
        XCTAssertTrue(captures.values.allSatisfy { $0.stopCount == 1 })
        try XCTUnwrap(captures[2]).show(try sample())
        XCTAssertFalse(events.wait(for: 2, 0.3), "no frame follows the end")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, false)
    }

    func testAStartThatAnswersTimeoutStopsTheCapturesThatStartAfterIt() {
        let stream = stream(startLimit: 0.2, made: { _, capture in capture.delay = 0.5 })
        guard case let .failure(code, _, _) = stream.start(["displays": [1, 2]], request) else { return XCTFail("started") }
        XCTAssertEqual(code, "timeout")
        XCTAssertTrue(eventually(3) { captures[1]?.endedCaptures == 1 && captures.values.allSatisfy { !$0.isRecording } },
                      "a late capture still records")
    }

    func testADisplayEndingWhileTheNextStartsAnswersAFailureAndLeavesNoCaptureRecording() {
        let stream = stream(made: { [unowned self] id, capture in
            guard id == 2 else { return }
            capture.delay = 0.3
            capture.entered = { [unowned self] in captures[1]?.stopByItself() }
        })
        if case .success = stream.start(["displays": [1, 2]], request) { XCTFail("a start whose display ended answered success") }
        XCTAssertTrue(eventually(2) { captures[2]?.endedCaptures == 1 && captures.values.allSatisfy { !$0.isRecording } },
                      "the second display's capture still records")
    }

    func testAStopThatHangsOnOneDisplayStillStopsTheOthers() {
        let hang = StopHang()
        defer { hang.release() }
        let stream = stream(made: { _, capture in capture.stopHang = hang })
        XCTAssertNotNil(started(stream, ["displays": [1, 2]]))
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
        XCTAssertEqual(captures.values.map(\.stopCount), [1, 1], "a display waited for another's stop")
    }

    func testAPictureTheEncoderDropsLeavesTheStreamRunningAndTheNextGoes() throws {
        let encoder = HeldKeyFrames()
        let stream = stream(encoder: { encoder })
        XCTAssertNotNil(started(stream, ["displays": [1]]))
        try XCTUnwrap(captures[1]).show(try sample())
        encoder.answer(.dropped)
        XCTAssertFalse(events.wait(for: 1, 0.3), "a dropped picture sent \(events.all.first?.name ?? "")")
        try XCTUnwrap(captures[1]).show(try sample())
        XCTAssertEqual(encoder.waiting, 1, "the next picture, unchanged, is encoded")
        encoder.answer(.encoded(Data("next".utf8)))
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.name, "desktop.video")
        XCTAssertEqual(stream.stop([:]).successResult?["stopped"] as? Bool, true)
    }

    func testAPictureTheEncoderFailsEndsTheStream() throws {
        let encoder = HeldKeyFrames()
        let stream = stream(encoder: { encoder })
        XCTAssertNotNil(started(stream, ["displays": [1]]))
        try XCTUnwrap(captures[1]).show(try sample())
        encoder.answer(.failed)
        XCTAssertTrue(events.wait(for: 1, 1))
        XCTAssertEqual(events.all.first?.name, "desktop.ended")
    }
}
