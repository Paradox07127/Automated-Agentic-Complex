import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import VideoToolbox

/// A frame's luma on a grid `grid_width` cells wide, its rows keeping the frame's aspect; change_ratio compares two.
struct LumaGrid {
    let width: Int
    let height: Int
    let cells: [UInt8]

    init(width: Int, height: Int, cells: [UInt8]) {
        self.width = width
        self.height = height
        self.cells = cells
    }

    init?(_ image: CGImage) {
        guard image.width > 0, image.height > 0 else { return nil }
        let width = C12Ops.Limits.streamStartGridWidth
        let height = max(1, Int((Double(image.height) * Double(width) / Double(image.width)).rounded()))
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                                      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return nil }
        context.interpolationQuality = .medium
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let data = context.data else { return nil }
        self.init(width: width, height: height,
                  cells: Array(UnsafeBufferPointer(start: data.assumingMemoryBound(to: UInt8.self), count: width * height)))
    }

    /// The share of cells whose luma moved more than cell_delta from `before`'s; 1 when the grids differ in shape.
    func change(from before: LumaGrid) -> Double {
        guard before.width == width, before.height == height, !cells.isEmpty, cells.count == before.cells.count else { return 1 }
        let delta = C12Ops.Limits.streamStartCellDelta
        var moved = 0
        for i in cells.indices where abs(Int(cells[i]) - Int(before.cells[i])) > delta { moved += 1 }
        return Double(moved) / Double(cells.count)
    }
}

/// Emit the first picture, then at most one per interval. One changed cell can be a caret or checkbox.
struct FrameGate {
    enum Decision: Equatable {
        case send(Double)  // with its change_ratio
        case skip
        case wait(TimeInterval)  // too early: decide again then
    }

    let interval: TimeInterval
    private(set) var last: (at: TimeInterval, grid: LumaGrid)?

    init(interval: TimeInterval) { self.interval = interval }

    func decide(_ grid: LumaGrid, at now: TimeInterval) -> Decision {
        guard let last else { return .send(1) }
        if now - last.at < interval { return .wait(last.at + interval) }
        let change = grid.change(from: last.grid)
        return change > 0 ? .send(change) : .skip
    }

    mutating func sent(_ grid: LumaGrid, at now: TimeInterval) { last = (now, grid) }
}

/// One stream target's pacing, only touched on its stream's queue: the gate, an encode under way, and the newest frame
/// held back while the gate or the encode keeps it.
final class FramePacer<Extra>: @unchecked Sendable {
    typealias Frame = (image: WindowSample, extra: Extra, grid: LumaGrid, wall: Double, captured: TimeInterval)
    /// Sends a frame the gate let through, with its change_ratio, at `now`.
    typealias Send = (_ frame: Frame, _ change: Double, _ now: TimeInterval) -> Void

    var gate: FrameGate
    var encoding = false
    private var held: Frame?
    private var sent: Frame?  // the last frame let through, which an encode may drop
    private var flushing = false

    init(interval: TimeInterval) { gate = FrameGate(interval: interval) }

    func decide(_ frame: Frame, on queue: DispatchQueue, running: @escaping () -> Bool, send: @escaping Send) {
        if encoding {
            held = frame
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        switch gate.decide(frame.grid, at: now) {
        case .skip:
            held = nil
        case let .wait(until):
            held = frame
            guard !flushing else { return }
            flushing = true
            queue.asyncAfter(deadline: .now() + max(0, until - now)) { [self] in
                flushing = false
                guard let held, running() else { return }
                self.held = nil
                decide(held, on: queue, running: running, send: send)
            }
        case let .send(change):
            held = nil
            sent = frame
            send(frame, change, now)
        }
    }

    /// An encode came back: false when the stream ends. Else `deliver` takes the encoded bytes; a dropped picture or one
    /// `deliver` refuses lets the next frame through the gate at once, and a held frame goes to `next`. A dropped picture
    /// with no newer frame held goes to `next` again: a still screen sends no other.
    func encoded(_ outcome: KeyFrame, maxBytes: Int, deliver: (Data) -> Bool, next: (Frame) -> Void) -> Bool {
        encoding = false
        let submitted = sent
        sent = nil
        switch outcome {
        case .failed:
            return false
        case .dropped:
            gate = FrameGate(interval: gate.interval)
            if held == nil { held = submitted }
        case let .encoded(bytes):
            guard bytes.count <= maxBytes else { return false }
            if !deliver(bytes) { gate = FrameGate(interval: gate.interval) }
        }
        if let held {
            self.held = nil
            next(held)
        }
        return true
    }
}

/// A complete ScreenCaptureKit frame shown at or after `since` (0 takes any); nil for every other sample.
func completeFrame(_ sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType, since: UInt64) -> WindowSample? {
    guard type == .screen, let pixels = sampleBuffer.imageBuffer,
          let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
          let info = attachments.first, let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
          since == 0 || ((info[.displayTime] as? NSNumber)?.uint64Value ?? 0) >= since else { return nil }
    var image: CGImage?
    guard VTCreateCGImageFromCVPixelBuffer(pixels, options: nil, imageOut: &image) == noErr, let image else { return nil }
    return WindowSample(image: image, pixels: pixels)
}

enum FrameEncoding {
    /// The most JPEG bytes whose base64 leaves 64 KiB of max_line_bytes for the rest of the event.
    static let maxBytes = (C12Ops.maxLineBytes - 65536) / 4 * 3

    /// `image` as a JPEG within `maxSide` at `quality`; while over `maxBytes` encoded again at quality 0.5 and 0.3, then
    /// at half the size each time, and downscaled then. Nil when it cannot be encoded or no long side of 160 fits.
    static func jpeg(_ image: CGImage, maxSide: Int, quality: Double, maxBytes: Int = maxBytes)
        -> (data: Data, width: Int, height: Int, downscaled: Bool)? {
        var steps = [(side: maxSide, quality: quality)]
        for lower in [0.5, 0.3] where lower < quality { steps.append((maxSide, lower)) }
        var side = min(maxSide, max(image.width, image.height)) / 2
        while side >= 160 {
            steps.append((side, min(quality, 0.3)))
            side /= 2
        }
        for (k, step) in steps.enumerated() {
            guard let encoded = Capture.encode(image, jpeg: true, maxLongSide: step.side, quality: step.quality) else { return nil }
            if encoded.data.count <= maxBytes { return (encoded.data, encoded.width, encoded.height, k > 0) }
        }
        return nil
    }
}

/// What a stream's capture is told: the window, the long side of its frames and the least time between them.
struct StreamTarget {
    let windowId: Int
    let maxSide: Int
    let interval: TimeInterval
    let video: Bool
}

struct WindowSample {
    let image: CGImage
    let pixels: CVPixelBuffer?
}

/// One resident capture whose window can change: ScreenCaptureKit's, or a test's.
protocol StreamCapture: AnyObject {
    /// Captures `target` from now on, starting the capture or moving the running one onto it; frames go to `frame` on
    /// `queue`, and `stopped` comes when the capture stops by itself. Throws `WindowStream.Failure.windowGone` when the
    /// window is not there.
    func capture(_ target: StreamTarget, queue: DispatchQueue, frame: @escaping (WindowSample) -> Void,
                 stopped: @escaping (Error?) -> Void) async throws
    /// Stops the capture; nothing is handed on after it.
    func stop() async
}

/// `stream.start` and `stream.stop`: one capture per helper, its frames going out as stream.frame.
final class WindowStream: @unchecked Sendable {
    struct Window {
        let pid: Int
        let bounds: CGRect
    }

    enum Failure: Error {
        case windowGone
    }

    static let shared = WindowStream(make: { ScreenStream() }, encoder: { WindowEncoder() }, lookup: WindowStream.window,
                                     granted: { ScreenGrant.granted })

    /// The streams' generations: a stream.start opens one, whose events follow its answer.
    let state = WatchState()
    private let make: () -> StreamCapture
    private let encoder: () -> KeyFrameEncoder
    private let lookup: (Int) -> Window?
    private let granted: () -> Bool
    private let startLimit: TimeInterval
    private let maxBytes: Int
    private let tick: TimeInterval
    private let queue = DispatchQueue(label: "ac-helper.stream")
    private let starting = NSLock()  // one start or stop at a time
    private let lock = NSLock()      // the fields below
    private var capture: StreamCapture?
    private var running: Target?
    private var timer: DispatchSourceTimer?
    private var seq = 0

    /// One window of the stream. Its bounds and pacer are only touched on `queue`.
    final class Target: @unchecked Sendable {
        let windowId: Int
        let pid: Int
        let maxSide: Int
        let quality: Double
        let generation: Int
        var bounds: CGRect
        let pacer: FramePacer<Void>
        let encoder: KeyFrameEncoder?

        init(windowId: Int, pid: Int, maxSide: Int, quality: Double, generation: Int, bounds: CGRect, interval: TimeInterval,
             encoder: KeyFrameEncoder?) {
            self.encoder = encoder
            self.windowId = windowId
            self.pid = pid
            self.maxSide = maxSide
            self.quality = quality
            self.generation = generation
            self.bounds = bounds
            pacer = FramePacer(interval: interval)
        }

        var stream: StreamTarget {
            StreamTarget(windowId: windowId, maxSide: maxSide, interval: pacer.gate.interval, video: encoder != nil)
        }
    }

    /// `tick`: how often the window is looked for, and its size checked.
    init(make: @escaping () -> StreamCapture, encoder: @escaping () -> KeyFrameEncoder, lookup: @escaping (Int) -> Window?,
         granted: @escaping () -> Bool, startLimit: TimeInterval = Double(C12Ops.Limits.streamStartStartMs) / 1000,
         maxBytes: Int = FrameEncoding.maxBytes, tick: TimeInterval = 1) {
        self.make = make
        self.encoder = encoder
        self.lookup = lookup
        self.granted = granted
        self.startLimit = startLimit
        self.maxBytes = maxBytes
        self.tick = tick
    }

    /// The window's owner and bounds as windows.list gives them; nil once it is gone.
    static func window(_ id: Int) -> Window? {
        guard id <= Int(UInt32.max),
              let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(id)) as? [[String: Any]],
              let found = info.first.flatMap({ Windows.window($0, titles: false) }), found.id == id else { return nil }
        return Window(pid: Int(found.pid), bounds: found.bounds)
    }

    func start(_ params: [String: Any], _ request: Request) -> Outcome {
        let mostFps = Double(C12Ops.Limits.streamStartMaxFps), mostSide = C12Ops.Limits.streamStartMaxSide
        let fps = JSON.number(params["max_fps"]) ?? mostFps
        guard fps > 0, fps <= mostFps else { return .failure(code: "bad_request", message: "max_fps must be above 0 and at most \(C12Ops.Limits.streamStartMaxFps)") }
        let maxSide = JSON.int(params["max_side"]) ?? mostSide
        guard maxSide <= mostSide else { return .failure(code: "bad_request", message: "max_side must be at most \(mostSide)") }
        let quality = JSON.number(params["quality"]) ?? Double(C12Ops.Limits.streamStartQualityPercent) / 100
        guard quality > 0, quality <= 1 else { return .failure(code: "bad_request", message: "quality must be above 0 and at most 1") }
        let id = JSON.int(params["window_id"])!, pid = JSON.int(params["pid"])!
        guard granted() else { return ScreenGrant.denied }
        // CGWindowList also opens the window-server connection SCContentFilter needs.
        guard let window = lookup(id), window.pid == pid else {
            return .failure(code: "window_gone", message: "window \(id) is not a window of process \(pid)")
        }
        let video = params["video"] as? Bool == true ? encoder() : nil
        let encodes = video?.ready() ?? true
        starting.lock()
        defer { starting.unlock() }
        guard request.commit() else { return .cancelled }
        // The contract's "leaves no stream": a running one stops too, without stream.ended.
        guard encodes else {
            if let capture = takeDown() { _ = waitFor(3) { await capture.stop() } }
            return .failure(code: "no_encoder", message: "no hardware H.264 encoder is available")
        }
        let target = Target(windowId: id, pid: pid, maxSide: maxSide, quality: quality, generation: state.start(),
                            bounds: window.bounds, interval: 1 / fps, encoder: video)
        let (capture, replaced) = lock.withLock { () -> (StreamCapture, Bool) in
            let capture = self.capture ?? make()
            defer {
                self.capture = capture
                running = target
            }
            return (capture, running != nil)
        }
        switch waitFor(startLimit, { [self] in try await begin(capture, target) }) {
        case .success?:
            startTimer()
            return .success(["window_id": id, "capturer_pid": Int(getpid()), "replaced": replaced])
        case nil:
            stopInBackground(takeDown())
            return .failure(code: "timeout", message: "the capture did not start within \(Int(startLimit * 1000)) ms")
        case let .failure(error)?:
            stopInBackground(takeDown())
            if case Failure.windowGone = error { return .failure(code: "window_gone", message: "window \(id) is not on screen") }
            return .failure(code: "capture_failed", message: "the capture did not start: \(error)")
        }
    }

    func stop(_ params: [String: Any]) -> Outcome {
        starting.lock()
        defer { starting.unlock() }
        let had = lock.withLock { running != nil }
        if let capture = takeDown() { _ = waitFor(3) { await capture.stop() } }
        return .success(["stopped": had])
    }

    /// Shutdown and stdin closing: the capture stops, waited for a second at most.
    func shutdown() {
        if let capture = takeDown() { _ = waitFor(1) { await capture.stop() } }
    }

    private func begin(_ capture: StreamCapture, _ target: Target) async throws {
        try await capture.capture(target.stream, queue: queue, frame: { [weak self] image in self?.offer(image, target) },
                                  stopped: { [weak self] _ in self?.queue.async { self?.end(target) } })
        // A timeout or an end came while it started: what it started is nobody's.
        guard isRunning(target) else {
            await capture.stop()
            throw CancellationError()
        }
    }

    /// Ends the stream without an event and hands back its capture, which the caller stops.
    private func takeDown() -> StreamCapture? {
        let capture = release() ?? nil
        state.stop()
        return capture
    }

    /// Clears the stream, while `only` is the one running when given, and hands back its capture; nil when `only` is not.
    private func release(only target: Target? = nil) -> StreamCapture?? {
        lock.withLock {
            if let target, running !== target { return nil }
            defer {
                capture = nil
                running = nil
                timer?.cancel()
                timer = nil
            }
            return .some(capture)
        }
    }

    private func nextSeq() -> Int { lock.withLock { seq += 1; return seq } }

    private func stopInBackground(_ capture: StreamCapture?) {
        guard let capture else { return }
        Task.detached { await capture.stop() }
    }

    private func isRunning(_ target: Target) -> Bool { lock.withLock { running === target } }

    private func startTimer() {
        lock.withLock {
            guard timer == nil, running != nil else { return }
            let made = DispatchSource.makeTimerSource(queue: queue)
            made.schedule(deadline: .now() + tick, repeating: tick)
            made.setEventHandler { [weak self] in self?.check() }
            made.resume()
            timer = made
        }
    }

    /// On `queue`: the window went, or its size changed, which the capture's frame size follows.
    private func check() {
        guard let target = lock.withLock({ running }) else { return }
        guard let window = lookup(target.windowId), window.pid == target.pid else { return end(target) }
        let resized = window.bounds.size != target.bounds.size
        target.bounds = window.bounds
        guard resized else { return }
        // Like a start: a stop or a start on another window waits for it, and one that cannot follow ends the stream.
        DispatchQueue.global().async { [self] in
            starting.lock()
            defer { starting.unlock() }
            guard let capture = lock.withLock({ running === target ? self.capture : nil }) else { return }
            guard case .success? = waitFor(startLimit, { [self] in try await begin(capture, target) }) else {
                return queue.async { [self] in end(target) }
            }
        }
    }

    /// On `queue`: a frame of `target`'s window.
    private func offer(_ image: WindowSample, _ target: Target) {
        let at = Date().timeIntervalSince1970, captured = ProcessInfo.processInfo.systemUptime
        guard isRunning(target), let grid = LumaGrid(image.image) else { return }
        decide((image, (), grid, at, captured), target)
    }

    private func decide(_ frame: FramePacer<Void>.Frame, _ target: Target) {
        target.pacer.decide(frame, on: queue, running: { [weak self] in self?.isRunning(target) ?? false }) { [weak self] frame, change, now in
            guard let self else { return }
            if let encoder = target.encoder {
                video(encoder, frame, change, at: now, target)
            } else {
                send(frame, change, at: now, target)
            }
        }
    }

    /// The window's bounds are the ones check() last saw: a frame does not look the window up again.
    private func video(_ encoder: KeyFrameEncoder, _ frame: FramePacer<Void>.Frame, _ change: Double, at now: TimeInterval,
                       _ target: Target) {
        guard let pixels = frame.image.pixels else { return end(target) }
        let width = CVPixelBufferGetWidth(pixels), height = CVPixelBufferGetHeight(pixels)
        let size = target.bounds.size, wall = frame.wall, captured = frame.captured
        target.pacer.encoding = true
        target.pacer.gate.sent(frame.grid, at: now)
        let accepted = encoder.submit(pixels, at: now, quality: target.quality) { [weak self, weak target] outcome in
            guard let self, let target else { return }
            self.queue.async {
                guard self.isRunning(target) else { return }
                let going = target.pacer.encoded(outcome, maxBytes: self.maxBytes, deliver: { bytes in
                    // A move keeps the window's content; a picture of its old size does not go.
                    guard target.bounds.size == size else { return false }
                    self.state.send("stream.video", ["seq": self.nextSeq(), "window_id": target.windowId, "width": width,
                        "height": height, "bounds": rectJSON(target.bounds), "captured_at": wall, "change_ratio": change,
                        "capture_ms": (ProcessInfo.processInfo.systemUptime - captured) * 1000, "avc": bytes.base64EncodedString()],
                        target.generation, key: target.windowId)
                    return true
                }, next: { self.decide($0, target) })
                if !going { self.end(target) }
            }
        }
        if !accepted { end(target) }
    }

    private func send(_ frame: FramePacer<Void>.Frame, _ change: Double, at now: TimeInterval, _ target: Target) {
        guard let jpeg = FrameEncoding.jpeg(frame.image.image, maxSide: target.maxSide, quality: target.quality, maxBytes: maxBytes) else {
            FileHandle.standardError.write(Data("ac-helper: dropped a stream frame that no JPEG fits a line for\n".utf8))
            return
        }
        target.pacer.gate.sent(frame.grid, at: now)
        state.send("stream.frame", ["seq": nextSeq(), "window_id": target.windowId, "width": jpeg.width, "height": jpeg.height,
                                    "bounds": rectJSON(target.bounds), "captured_at": frame.wall, "change_ratio": change,
                                    "capture_ms": (ProcessInfo.processInfo.systemUptime - frame.captured) * 1000,
                                    "jpeg": jpeg.data.base64EncodedString(), "downscaled": jpeg.downscaled],
                   target.generation, key: target.windowId)
    }

    /// On `queue`: the window went or the capture stopped by itself; stream.ended goes and the capture stops.
    private func end(_ target: Target) {
        guard let capture = release(only: target) else { return }
        let reason = lookup(target.windowId)?.pid == target.pid ? "failed" : "window_gone"
        state.send("stream.ended", ["window_id": target.windowId, "reason": reason], target.generation)
        stopInBackground(capture)
    }
}

/// The resident ScreenCaptureKit stream: one SCStream for the helper, moved between windows with updateContentFilter, so
/// that the helper never starts a second recorder while one runs.
final class ScreenStream: NSObject, StreamCapture, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var stream: SCStream?
    private var frame: ((WindowSample) -> Void)?
    private var stopped: ((Error?) -> Void)?
    private var since: UInt64 = 0  // mach time a move to another window began: frames shown before it are the old one's
    private var closed = false     // stop() came: a capture still under way stops what it made

    /// Throws once stop() came or the start's wait gave up.
    private func checkOpen() throws {
        if lock.withLock({ closed }) || Task.isCancelled { throw CancellationError() }
    }

    func capture(_ target: StreamTarget, queue: DispatchQueue, frame: @escaping (WindowSample) -> Void,
                 stopped: @escaping (Error?) -> Void) async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        try checkOpen()
        guard let window = content.windows.first(where: { Int($0.windowID) == target.windowId }) else {
            throw WindowStream.Failure.windowGone
        }
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let scale = CGFloat(filter.pointPixelScale)
        let size = Capture.scaledSize(width: Int((window.frame.width * scale).rounded()),
                                      height: Int((window.frame.height * scale).rounded()), maxLongSide: target.maxSide)
        let configuration = SCStreamConfiguration()
        configuration.width = target.video ? max(2, size.width & ~1) : size.width
        configuration.height = target.video ? max(2, size.height & ~1) : size.height
        configuration.showsCursor = false
        configuration.minimumFrameInterval = CMTime(seconds: target.interval, preferredTimescale: 600)
        configuration.queueDepth = 3
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        let running = lock.withLock { () -> SCStream? in
            self.stopped = stopped
            // Neither an in-flight surface from the old window nor a resize during the switch
            // may be delivered through the new window's callback.
            self.frame = stream == nil ? frame : nil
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
            return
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
    }

    func stop() async {
        let running = lock.withLock { () -> SCStream? in
            defer {
                closed = true
                stream = nil
                frame = nil
                stopped = nil
            }
            return stream
        }
        try? await running?.stopCapture()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        let (frame, since) = lock.withLock { (self.frame, self.since) }
        guard let frame, let sample = completeFrame(sampleBuffer, of: type, since: since) else { return }
        frame(sample)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.withLock { stopped }?(error)
    }
}
