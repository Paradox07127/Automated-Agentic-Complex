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

    /// One window of the stream. Its gate and held frame are only touched on `queue`.
    final class Target: @unchecked Sendable {
        let windowId: Int
        let pid: Int
        let maxSide: Int
        let quality: Double
        let generation: Int
        var bounds: CGRect
        var gate: FrameGate
        let encoder: KeyFrameEncoder?
        var encoding = false
        var held: (image: WindowSample, grid: LumaGrid, wall: Double, captured: TimeInterval)?  // replaceable while paced or encoding
        var flushing = false

        init(windowId: Int, pid: Int, maxSide: Int, quality: Double, generation: Int, bounds: CGRect, gate: FrameGate,
             encoder: KeyFrameEncoder?) {
            self.encoder = encoder
            self.windowId = windowId
            self.pid = pid
            self.maxSide = maxSide
            self.quality = quality
            self.generation = generation
            self.bounds = bounds
            self.gate = gate
        }

        var stream: StreamTarget { StreamTarget(windowId: windowId, maxSide: maxSide, interval: gate.interval, video: encoder != nil) }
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

    private static func bad(_ why: String) -> Outcome { .failure(code: "bad_request", message: why) }

    func start(_ params: [String: Any], _ request: Request) -> Outcome {
        let mostFps = Double(C12Ops.Limits.streamStartMaxFps), mostSide = C12Ops.Limits.streamStartMaxSide
        let fps = JSON.number(params["max_fps"]) ?? mostFps
        guard fps > 0, fps <= mostFps else { return Self.bad("max_fps must be above 0 and at most \(C12Ops.Limits.streamStartMaxFps)") }
        let maxSide = JSON.int(params["max_side"]) ?? mostSide
        guard maxSide <= mostSide else { return Self.bad("max_side must be at most \(mostSide)") }
        let quality = JSON.number(params["quality"]) ?? Double(C12Ops.Limits.streamStartQualityPercent) / 100
        guard quality > 0, quality <= 1 else { return Self.bad("quality must be above 0 and at most 1") }
        let id = JSON.int(params["window_id"])!, pid = JSON.int(params["pid"])!
        guard granted() else { return ScreenGrant.denied }
        // CGWindowList also opens the window-server connection SCContentFilter needs.
        guard let window = lookup(id), window.pid == pid else {
            return .failure(code: "window_gone", message: "window \(id) is not a window of process \(pid)")
        }
        starting.lock()
        defer { starting.unlock() }
        guard request.commit() else { return .cancelled }
        let target = Target(windowId: id, pid: pid, maxSide: maxSide, quality: quality, generation: state.start(),
                            bounds: window.bounds, gate: FrameGate(interval: 1 / fps),
                            encoder: params["video"] as? Bool == true ? encoder() : nil)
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
        let capture = lock.withLock { () -> StreamCapture? in
            defer {
                self.capture = nil
                running = nil
                timer?.cancel()
                timer = nil
            }
            return self.capture
        }
        state.stop()
        return capture
    }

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
        decide(image, grid, wall: at, captured: captured, target)
    }

    private func decide(_ image: WindowSample, _ grid: LumaGrid, wall: Double, captured: TimeInterval, _ target: Target) {
        if target.encoding {
            target.held = (image, grid, wall, captured)
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        switch target.gate.decide(grid, at: now) {
        case .skip:
            target.held = nil
        case let .wait(until):
            target.held = (image, grid, wall, captured)
            guard !target.flushing else { return }
            target.flushing = true
            queue.asyncAfter(deadline: .now() + max(0, until - now)) { [weak self] in
                target.flushing = false
                guard let self, let held = target.held, isRunning(target) else { return }
                target.held = nil
                decide(held.image, held.grid, wall: held.wall, captured: held.captured, target)
            }
        case let .send(change):
            target.held = nil
            if let encoder = target.encoder {
                video(encoder, image, grid, change, at: now, wall: wall, captured: captured, target)
            } else {
                send(image.image, grid, change, at: now, wall: wall, captured: captured, target)
            }
        }
    }

    private func video(_ encoder: KeyFrameEncoder, _ image: WindowSample, _ grid: LumaGrid, _ change: Double,
                       at now: TimeInterval, wall: Double, captured: TimeInterval, _ target: Target) {
        guard let pixels = image.pixels, let window = lookup(target.windowId), window.pid == target.pid else { return end(target) }
        let width = CVPixelBufferGetWidth(pixels), height = CVPixelBufferGetHeight(pixels)
        let size = window.bounds.size
        target.encoding = true
        target.gate.sent(grid, at: now)
        let accepted = encoder.submit(pixels, at: now, quality: target.quality) { [weak self, weak target] outcome in
            guard let self, let target else { return }
            self.queue.async {
                guard self.isRunning(target) else { return }
                target.encoding = false
                switch outcome {
                case .failed:
                    return self.end(target)
                case .dropped:
                    target.gate = FrameGate(interval: target.gate.interval)
                case let .encoded(bytes):
                    guard bytes.count <= self.maxBytes else { return self.end(target) }
                    guard let current = self.lookup(target.windowId), current.pid == target.pid else { return self.end(target) }
                    // A move keeps the window's content; a picture of its old size does not go.
                    if current.bounds.size == size {
                        let seq = self.lock.withLock { self.seq += 1; return self.seq }
                        self.state.send("stream.video", ["seq": seq, "window_id": target.windowId, "width": width,
                            "height": height, "bounds": rectJSON(current.bounds), "captured_at": wall, "change_ratio": change,
                            "capture_ms": (ProcessInfo.processInfo.systemUptime - captured) * 1000, "avc": bytes.base64EncodedString()], target.generation)
                    } else {
                        target.gate = FrameGate(interval: target.gate.interval)
                    }
                }
                if let held = target.held {
                    target.held = nil
                    self.decide(held.image, held.grid, wall: held.wall, captured: held.captured, target)
                }
            }
        }
        if !accepted { end(target) }
    }

    private func send(_ image: CGImage, _ grid: LumaGrid, _ change: Double, at now: TimeInterval, wall: Double, captured: TimeInterval, _ target: Target) {
        guard let window = lookup(target.windowId), window.pid == target.pid else { return end(target) }
        guard let jpeg = FrameEncoding.jpeg(image, maxSide: target.maxSide, quality: target.quality, maxBytes: maxBytes) else {
            FileHandle.standardError.write(Data("ac-helper: dropped a stream frame that no JPEG fits a line for\n".utf8))
            return
        }
        target.gate.sent(grid, at: now)
        let seq = lock.withLock { () -> Int in
            self.seq += 1
            return self.seq
        }
        state.send("stream.frame", ["seq": seq, "window_id": target.windowId, "width": jpeg.width, "height": jpeg.height,
                                    "bounds": rectJSON(window.bounds), "captured_at": wall, "change_ratio": change,
                                    "capture_ms": (ProcessInfo.processInfo.systemUptime - captured) * 1000,
                                    "jpeg": jpeg.data.base64EncodedString(), "downscaled": jpeg.downscaled],
                   target.generation)
    }

    /// On `queue`: the window went or the capture stopped by itself; stream.ended goes and the capture stops.
    private func end(_ target: Target) {
        let found = lock.withLock { () -> StreamCapture?? in
            guard running === target else { return nil }
            defer {
                capture = nil
                running = nil
                timer?.cancel()
                timer = nil
            }
            return .some(capture)
        }
        guard let capture = found else { return }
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
        guard type == .screen, let pixels = sampleBuffer.imageBuffer,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let info = attachments.first, let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
        let (frame, since) = lock.withLock { (self.frame, self.since) }
        guard let frame, since == 0 || ((info[.displayTime] as? NSNumber)?.uint64Value ?? 0) >= since else { return }
        var image: CGImage?
        guard VTCreateCGImageFromCVPixelBuffer(pixels, options: nil, imageOut: &image) == noErr, let image else { return }
        frame(WindowSample(image: image, pixels: pixels))
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.withLock { stopped }?(error)
    }
}
