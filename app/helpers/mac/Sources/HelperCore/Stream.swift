import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit

/// One complete picture of a display, with the windows it leaves out.
struct DisplaySample {
    let pixels: CVPixelBuffer
    var excluded: [Int] = []
    /// The system uptime when the display showed it: a busy computer hands it on late.
    var shown = ProcessInfo.processInfo.systemUptime
}

/// One display's pacing, only touched on `queue`: the first picture goes, then at most one per `interval`; the
/// newest is held back while the interval or an encode keeps it.
final class FramePacer: @unchecked Sendable {
    struct Frame: @unchecked Sendable {
        let sample: DisplaySample
        let wall: TimeInterval

        init(sample: DisplaySample) {
            self.sample = sample
            wall = Date().timeIntervalSince1970 - (ProcessInfo.processInfo.systemUptime - sample.shown)
        }

        /// What desktop.video tells of it.
        var json: [String: Any] {
            ["captured_at": wall, "capture_ms": (ProcessInfo.processInfo.systemUptime - sample.shown) * 1000]
        }
    }

    /// The most H.264 bytes whose base64 leaves 64 KiB of max_line_bytes for the rest of the event.
    private static let maxBytes = (C12Ops.maxLineBytes - 65536) / 4 * 3

    private let interval: TimeInterval
    private let queue: DispatchQueue
    var running: () -> Bool = { false }
    /// Sends a frame that is due at that uptime.
    var send: (Frame, TimeInterval) -> Void = { _, _ in }
    var end: () -> Void = {}
    /// When the last frame went; nil lets the next one through at once.
    var last: TimeInterval?
    private var encoding = false
    private var held: Frame?
    private var flushing = false

    init(interval: TimeInterval, queue: DispatchQueue) {
        self.interval = interval
        self.queue = queue
    }

    func offer(_ sample: DisplaySample) {
        guard running() else { return }
        decide(Frame(sample: sample))
    }

    private func decide(_ frame: Frame) {
        held = encoding ? frame : nil
        if encoding { return }
        let now = ProcessInfo.processInfo.systemUptime
        if let last, now - last < interval {
            held = frame
            guard !flushing else { return }
            flushing = true
            return queue.asyncAfter(deadline: .now() + last + interval - now) { [self] in
                flushing = false
                next()
            }
        }
        send(frame, now)
    }

    private func next() {
        guard let held, running() else { return }
        self.held = nil
        decide(held)
    }

    /// Submits `frame` to `encoder`; `deliver` takes the event fields of the encoded picture. A picture that fails or is over
    /// `maxBytes` ends the stream. A dropped one lets the next frame through at once, and with no newer frame held goes
    /// again: a still screen sends no other.
    func encode(_ frame: Frame, at now: TimeInterval, by encoder: KeyFrameEncoder, quality: Double,
                deliver: @escaping ([String: Any]) -> Void) {
        let pixels = frame.sample.pixels, width = CVPixelBufferGetWidth(pixels), height = CVPixelBufferGetHeight(pixels)
        encoding = true
        last = now
        let accepted = encoder.submit(pixels, at: now, quality: quality) { [weak self] outcome in
            self?.queue.async {
                guard let self, self.running() else { return }
                self.encoding = false
                switch outcome {
                case let .encoded(bytes) where bytes.count <= Self.maxBytes:
                    deliver(frame.json.merging(["width": width, "height": height, "avc": bytes.base64EncodedString()]) { $1 })
                case .dropped:
                    self.last = nil
                    self.held = self.held ?? frame
                default: return self.end()
                }
                self.next()
            }
        }
        if !accepted { end() }
    }
}

/// desktop.start's max_fps, as the least time between frames, max_side and quality within the op's limits.
struct StreamOptions {
    let interval: TimeInterval
    let maxSide: Int
    let quality: Double

    init(_ params: [String: Any], maxFps mostFps: Int, maxSide mostSide: Int, qualityPercent: Int) throws(Outcome) {
        func bad(_ message: String) -> Outcome { .failure(code: "bad_request", message: message) }
        let fps = JSON.number(params["max_fps"]) ?? Double(mostFps)
        guard fps > 0, fps <= Double(mostFps) else { throw bad("max_fps must be above 0 and at most \(mostFps)") }
        interval = 1 / fps
        maxSide = JSON.int(params["max_side"]) ?? mostSide
        guard maxSide <= mostSide else { throw bad("max_side must be at most \(mostSide)") }
        quality = JSON.number(params["quality"]) ?? Double(qualityPercent) / 100
        guard quality > 0, quality <= 1 else { throw bad("quality must be above 0 and at most 1") }
    }
}

struct CaptureTarget {
    /// A display's id.
    let id: Int
    /// The windows to leave out.
    let exclude: [Int]
    let options: StreamOptions
}

struct TargetGone: Error {}

/// One resident capture whose target can change: ScreenCaptureKit's, or a test's.
protocol StreamCapture: AnyObject {
    /// Captures `target` from now on, starting the capture or moving the running one onto it, and returns the windows its
    /// frames leave out; frames go to `frame` on `queue`, and `stopped` comes when the capture stops by itself. Throws
    /// `TargetGone`.
    func capture(_ target: CaptureTarget, queue: DispatchQueue, frame: @escaping (DisplaySample) -> Void,
                 stopped: @escaping () -> Void) async throws -> [Int]
    /// Stops the capture; nothing is handed on after it.
    func stop() async
}

extension StreamCapture {
    /// `capture` into `pacer`, whose stream may end while it starts: what it started is nobody's then.
    @discardableResult
    func begin(_ target: CaptureTarget, queue: DispatchQueue, _ pacer: FramePacer) async throws -> [Int] {
        let left = try await capture(target, queue: queue, frame: pacer.offer, stopped: { queue.async { pacer.end() } })
        guard pacer.running() else {
            await stop()
            throw CancellationError()
        }
        return left
    }
}

/// Why a capture that did not begin within `limit` seconds did not; `gone` when its target is not there.
func startFailure(_ got: Result<some Any, Error>?, limit: TimeInterval, gone: Outcome) -> Outcome? {
    switch got {
    case .success?: nil
    case nil: .failure(code: "timeout", message: "the capture did not start within \(Int(limit * 1000)) ms")
    case .failure(is TargetGone)?: gone
    case let .failure(error)?: .failure(code: "capture_failed", message: "the capture did not start: \(error)")
    }
}

/// A resident ScreenCaptureKit stream, moved to another exclusion with updateContentFilter, so that the helper
/// never starts a second recorder while one runs.
final class ScreenStream: NSObject, StreamCapture, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var stream: SCStream?
    private var frame: ((DisplaySample) -> Void)?
    private var excluded: [Int] = []
    private var stopped: (() -> Void)?
    private var since: UInt64 = 0  // mach time the last filter change ended: frames shown before it may show a window now left out
    private var closed = false     // stop() came: a capture still under way stops what it made

    /// Throws once stop() came or the start's wait gave up.
    private func checkOpen() throws {
        if lock.withLock({ closed }) || Task.isCancelled { throw CancellationError() }
    }

    func capture(_ target: CaptureTarget, queue: DispatchQueue, frame: @escaping (DisplaySample) -> Void,
                 stopped: @escaping () -> Void) async throws -> [Int] {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        try checkOpen()
        _ = Capture.connected
        let left = content.windows.filter { target.exclude.contains(Int($0.windowID)) }, ids = left.map { Int($0.windowID) }
        guard let display = content.displays.first(where: { Int($0.displayID) == target.id }) else { throw TargetGone() }
        let filter = SCContentFilter(display: display, excludingWindows: left)
        let scale = CGFloat(filter.pointPixelScale)
        let size = Capture.scaledSize(width: Int((CGFloat(display.width) * scale).rounded()), height: Int((CGFloat(display.height) * scale).rounded()),
                                      maxLongSide: target.options.maxSide)
        let configuration = SCStreamConfiguration()
        // H.264 takes even sides.
        configuration.width = max(2, size.width & ~1)
        configuration.height = max(2, size.height & ~1)
        configuration.showsCursor = true
        configuration.minimumFrameInterval = CMTime(seconds: target.options.interval, preferredTimescale: 600)
        configuration.queueDepth = 3
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        let running = lock.withLock { () -> SCStream? in
            self.stopped = stopped
            // An in-flight surface that shows a window now left out may not be delivered through the new callback.
            self.frame = stream == nil ? frame : nil
            excluded = ids
            return stream
        }
        if let running {
            try await running.updateConfiguration(configuration)
            try checkOpen()
            try await running.updateContentFilter(filter)
            try checkOpen()
            lock.withLock {
                guard stream === running else { return }
                since = mach_absolute_time()
                self.frame = frame
            }
            return ids
        }
        let made = SCStream(filter: filter, configuration: configuration, delegate: self)
        try made.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        guard lock.withLock({ () -> Bool in
            if !closed { stream = made }
            return !closed
        }) else { throw CancellationError() }
        try await made.startCapture()
        do {
            try checkOpen()
        } catch {
            try? await made.stopCapture()
            throw error
        }
        return ids
    }

    func stop() async {
        let running = lock.withLock { () -> SCStream? in
            defer {
                closed = true
                (stream, frame, stopped) = (nil, nil, nil)
            }
            return stream
        }
        try? await running?.stopCapture()
    }

    /// Hands on a complete frame shown since the last filter change.
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        let (frame, excluded, since) = lock.withLock { (self.frame, self.excluded, self.since) }
        guard let frame, let pixels = sampleBuffer.imageBuffer,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let info = attachments.first, let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
              let shown = (info[.displayTime] as? NSNumber)?.uint64Value, shown >= since else { return }
        frame(DisplaySample(pixels: pixels, excluded: excluded, shown: CMClockMakeHostTimeFromSystemUnits(shown).seconds))
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.withLock { stopped }?()
    }
}
