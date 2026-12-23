import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import VideoToolbox

/// A frame's luma on a grid `grid_width` cells wide, its rows keeping the frame's aspect.
struct LumaGrid {
    private let width: Int
    private let height: Int
    private let cells: [UInt8]

    init?(_ image: CGImage) {
        width = C12Ops.Limits.streamStartGridWidth
        height = max(1, Int((Double(image.height) * Double(width) / Double(image.width)).rounded()))
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                                      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return nil }
        context.interpolationQuality = .medium
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let data = context.data else { return nil }
        cells = Array(UnsafeBufferPointer(start: data.assumingMemoryBound(to: UInt8.self), count: width * height))
    }

    /// The share of cells whose luma moved more than cell_delta from `before`'s; 1 when the grids differ in shape.
    func change(from before: LumaGrid) -> Double {
        guard before.width == width, before.height == height else { return 1 }
        let delta = C12Ops.Limits.streamStartCellDelta
        var moved = 0
        for i in cells.indices where abs(Int(cells[i]) - Int(before.cells[i])) > delta { moved += 1 }
        return Double(moved) / Double(cells.count)
    }
}

/// One complete picture of a capture, with the windows a display's leaves out.
struct WindowSample {
    let image: CGImage
    let pixels: CVPixelBuffer?
    var excluded: [Int] = []
}

/// One stream target's pacing, only touched on `queue`: the first picture goes, then at most one per `interval` and only one
/// that changed (one changed cell can be a caret or checkbox); the newest is held back while the interval or an encode
/// keeps it.
final class FramePacer: @unchecked Sendable {
    struct Frame: @unchecked Sendable {
        let sample: WindowSample
        let grid: LumaGrid
        let wall = Date().timeIntervalSince1970
        let captured = ProcessInfo.processInfo.systemUptime

        /// What stream.frame, stream.video and desktop.video tell of it.
        func json(_ change: Double) -> [String: Any] {
            ["captured_at": wall, "change_ratio": change, "capture_ms": (ProcessInfo.processInfo.systemUptime - captured) * 1000]
        }
    }

    private let interval: TimeInterval
    private let queue: DispatchQueue
    var running: () -> Bool = { false }
    /// Sends a frame that is due, with its change_ratio, at that uptime.
    var send: (Frame, Double, TimeInterval) -> Void = { _, _, _ in }
    var end: () -> Void = {}
    /// The frame that went last; nil lets the next one through at once.
    var last: (at: TimeInterval, grid: LumaGrid)?
    private var encoding = false
    private var held: Frame?
    private var flushing = false

    init(interval: TimeInterval, queue: DispatchQueue) {
        self.interval = interval
        self.queue = queue
    }

    func offer(_ sample: WindowSample) {
        guard running(), let grid = LumaGrid(sample.image) else { return }
        decide(Frame(sample: sample, grid: grid))
    }

    private func decide(_ frame: Frame) {
        held = encoding ? frame : nil
        if encoding { return }
        let now = ProcessInfo.processInfo.systemUptime
        if let last, now - last.at < interval {
            held = frame
            guard !flushing else { return }
            flushing = true
            return queue.asyncAfter(deadline: .now() + last.at + interval - now) { [self] in
                flushing = false
                next()
            }
        }
        let change = last.map { frame.grid.change(from: $0.grid) } ?? 1
        if change > 0 { send(frame, change, now) }
    }

    private func next() {
        guard let held, running() else { return }
        self.held = nil
        decide(held)
    }

    /// Submits `frame` to `encoder`; `deliver` takes the event fields of the encoded picture, or refuses it. A picture that
    /// fails or is over `maxBytes` ends the stream. A refused or dropped one lets the next frame through at once, and a
    /// dropped one with no newer frame held goes again: a still screen sends no other.
    func encode(_ frame: Frame, _ change: Double, at now: TimeInterval, by encoder: KeyFrameEncoder, quality: Double,
                deliver: @escaping ([String: Any]) -> Bool) {
        guard let pixels = frame.sample.pixels else { return end() }
        let width = CVPixelBufferGetWidth(pixels), height = CVPixelBufferGetHeight(pixels)
        encoding = true
        last = (now, frame.grid)
        let accepted = encoder.submit(pixels, at: now, quality: quality) { [weak self] outcome in
            self?.queue.async {
                guard let self, self.running() else { return }
                self.encoding = false
                switch outcome {
                case let .encoded(bytes) where bytes.count <= FrameEncoding.maxBytes:
                    let fields = frame.json(change).merging(["width": width, "height": height, "avc": bytes.base64EncodedString()]) { $1 }
                    if !deliver(fields) { self.last = nil }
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

enum FrameEncoding {
    /// The most JPEG or H.264 bytes whose base64 leaves 64 KiB of max_line_bytes for the rest of the event.
    static let maxBytes = (C12Ops.maxLineBytes - 65536) / 4 * 3

    /// `image` as a JPEG within `maxSide` at `quality`; while over `maxBytes` encoded again at quality 0.5 and 0.3, then
    /// at half the size each time, and downscaled then. Nil when it cannot be encoded or no long side of 160 fits.
    static func jpeg(_ image: CGImage, maxSide: Int, quality: Double, maxBytes: Int = maxBytes) -> (image: Capture.Encoded, downscaled: Bool)? {
        var steps = [(side: maxSide, quality: quality)]
        for lower in [0.5, 0.3] where lower < quality { steps.append((maxSide, lower)) }
        var side = min(maxSide, max(image.width, image.height)) / 2
        while side >= 160 {
            steps.append((side, min(quality, 0.3)))
            side /= 2
        }
        for (k, step) in steps.enumerated() {
            guard let encoded = Capture.encode(image, jpeg: true, maxLongSide: step.side, quality: step.quality) else { return nil }
            if encoded.data.count <= maxBytes { return (encoded, k > 0) }
        }
        return nil
    }
}

/// stream.start's and desktop.start's max_fps, as the least time between frames, max_side and quality within the op's limits.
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
    /// A window's id, or a display's when `exclude` names the windows to leave out.
    let id: Int
    var exclude: [Int]?
    let options: StreamOptions
    let video: Bool
}

struct TargetGone: Error {}

/// One resident capture whose target can change: ScreenCaptureKit's, or a test's.
protocol StreamCapture: AnyObject {
    /// Captures `target` from now on, starting the capture or moving the running one onto it, and returns the windows its
    /// frames leave out; frames go to `frame` on `queue`, and `stopped` comes when the capture stops by itself. Throws
    /// `TargetGone`.
    func capture(_ target: CaptureTarget, queue: DispatchQueue, frame: @escaping (WindowSample) -> Void,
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

/// `stream.start` and `stream.stop`: one capture per helper, its frames going out as stream.frame.
final class WindowStream: @unchecked Sendable {
    struct Window {
        let pid: Int
        let bounds: CGRect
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
    private let tick: TimeInterval
    private let queue = DispatchQueue(label: "ac-helper.stream")
    private let starting = NSLock()  // one start or stop at a time
    private let lock = NSLock()      // the fields below
    private var capture: StreamCapture?
    private var running: Target?     // set exactly while `capture` is
    private var timer: DispatchSourceTimer?
    private var seq = 0

    /// One window of the stream. Its bounds and pacer are only touched on `queue`.
    private final class Target: @unchecked Sendable {
        let windowId: Int
        let pid: Int
        let options: StreamOptions
        let encoder: KeyFrameEncoder?
        let generation: Int
        let pacer: FramePacer
        var bounds: CGRect

        init(windowId: Int, window: Window, options: StreamOptions, encoder: KeyFrameEncoder?, generation: Int, queue: DispatchQueue) {
            self.windowId = windowId
            self.options = options
            self.encoder = encoder
            self.generation = generation
            (pid, bounds) = (window.pid, window.bounds)
            pacer = FramePacer(interval: options.interval, queue: queue)
        }

        var capture: CaptureTarget { CaptureTarget(id: windowId, options: options, video: encoder != nil) }
    }

    /// `tick`: how often the window is looked for, and its size checked.
    init(make: @escaping () -> StreamCapture, encoder: @escaping () -> KeyFrameEncoder, lookup: @escaping (Int) -> Window?,
         granted: @escaping () -> Bool, startLimit: TimeInterval = Double(C12Ops.Limits.streamStartStartMs) / 1000, tick: TimeInterval = 1) {
        self.make = make
        self.encoder = encoder
        self.lookup = lookup
        self.granted = granted
        self.startLimit = startLimit
        self.tick = tick
    }

    /// The window's owner and bounds as windows.list gives them; nil once it is gone.
    static func window(_ id: Int) -> Window? {
        guard id <= Int(UInt32.max),
              let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(id)) as? [[String: Any]],
              let found = info.first.flatMap({ Windows.window($0, titles: false) }), found.id == id else { return nil }
        return Window(pid: Int(found.pid), bounds: found.bounds)
    }

    func start(_ params: [String: Any], _ request: Request) throws(Outcome) -> Outcome {
        let options = try StreamOptions(params, maxFps: C12Ops.Limits.streamStartMaxFps, maxSide: C12Ops.Limits.streamStartMaxSide,
                                        qualityPercent: C12Ops.Limits.streamStartQualityPercent)
        let id = JSON.int(params["window_id"])!, pid = JSON.int(params["pid"])!
        guard granted() else { throw ScreenGrant.denied }
        // CGWindowList also opens the window-server connection SCContentFilter needs.
        guard let window = lookup(id), window.pid == pid else {
            throw .failure(code: "window_gone", message: "window \(id) is not a window of process \(pid)")
        }
        let video = flag(params, "video") ? encoder() : nil
        let encodes = video?.ready() ?? true
        starting.lock()
        defer { starting.unlock() }
        guard request.commit() else { throw .cancelled }
        // The contract's "leaves no stream": a running one stops too, without stream.ended.
        guard encodes else {
            if let capture = takeDown() { _ = waitFor(3) { await capture.stop() } }
            throw .failure(code: "no_encoder", message: "no hardware H.264 encoder is available")
        }
        let target = Target(windowId: id, window: window, options: options, encoder: video, generation: state.start(), queue: queue)
        target.pacer.running = { [weak self, weak target] in self?.running(target) ?? false }
        target.pacer.end = { [weak self, weak target] in target.map { self?.end($0) } }
        target.pacer.send = { [weak self, weak target] frame, change, now in target.map { self?.send(frame, change, at: now, $0) } }
        let (capture, replaced) = lock.withLock { () -> (StreamCapture, Bool) in
            let capture = self.capture ?? make()
            defer { (self.capture, running) = (capture, target) }
            return (capture, running != nil)
        }
        let begun = waitFor(startLimit) { [queue] in try await capture.begin(target.capture, queue: queue, target.pacer) }
        if let failure = startFailure(begun, limit: startLimit, gone: .failure(code: "window_gone", message: "window \(id) is not on screen")) {
            stopInBackground(takeDown())
            throw failure
        }
        lock.withLock {
            guard timer == nil, running != nil else { return }
            let made = DispatchSource.makeTimerSource(queue: queue)
            made.schedule(deadline: .now() + tick, repeating: tick)
            made.setEventHandler { [weak self] in self?.check() }
            made.resume()
            timer = made
        }
        return .success(["window_id": id, "capturer_pid": Int(getpid()), "replaced": replaced])
    }

    func stop(_ params: [String: Any]) -> Outcome {
        starting.lock()
        defer { starting.unlock() }
        let capture = takeDown()
        if let capture { _ = waitFor(3) { await capture.stop() } }
        return .success(["stopped": capture != nil])
    }

    /// Shutdown and stdin closing: the capture stops, waited for a second at most.
    func shutdown() {
        if let capture = takeDown() { _ = waitFor(1) { await capture.stop() } }
    }

    /// Ends the stream without an event and hands back its capture, which the caller stops.
    private func takeDown() -> StreamCapture? {
        defer { state.stop() }
        return release()
    }

    /// Clears the stream, while `only` is the one running when given, and hands back its capture.
    private func release(only target: Target? = nil) -> StreamCapture? {
        lock.withLock {
            if let target, running !== target { return nil }
            defer {
                timer?.cancel()
                (capture, running, timer) = (nil, nil, nil)
            }
            return capture
        }
    }

    private func stopInBackground(_ capture: StreamCapture?) {
        if let capture { Task.detached { await capture.stop() } }
    }

    private func running(_ target: Target?) -> Bool { lock.withLock { target != nil && running === target } }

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
            guard case .success? = waitFor(startLimit, { [queue] in try await capture.begin(target.capture, queue: queue, target.pacer) }) else {
                return queue.async { [self] in end(target) }
            }
        }
    }

    /// The window's bounds are the ones check() last saw: a frame does not look the window up again.
    private func send(_ frame: FramePacer.Frame, _ change: Double, at now: TimeInterval, _ target: Target) {
        let size = target.bounds.size
        func emit(_ name: String, _ fields: [String: Any]) {
            let seq = lock.withLock { self.seq += 1; return self.seq }
            state.send(name, fields.merging(["seq": seq, "window_id": target.windowId, "bounds": rectJSON(target.bounds)]) { $1 },
                       target.generation, key: target.windowId)
        }
        if let encoder = target.encoder {
            return target.pacer.encode(frame, change, at: now, by: encoder, quality: target.options.quality) { [weak self, weak target] fields in
                // A move keeps the window's content; a picture of its old size does not go.
                guard self != nil, let target, target.bounds.size == size else { return false }
                emit("stream.video", fields)
                return true
            }
        }
        guard let (jpeg, downscaled) = FrameEncoding.jpeg(frame.sample.image, maxSide: target.options.maxSide, quality: target.options.quality) else {
            return logError("dropped a stream frame that no JPEG fits a line for")
        }
        target.pacer.last = (now, frame.grid)
        emit("stream.frame", frame.json(change).merging(["width": jpeg.width, "height": jpeg.height, "jpeg": jpeg.data.base64EncodedString(),
                                                         "downscaled": downscaled]) { $1 })
    }

    /// On `queue`: the window went or the capture stopped by itself; stream.ended goes and the capture stops.
    private func end(_ target: Target) {
        guard let capture = release(only: target) else { return }
        let reason = lookup(target.windowId)?.pid == target.pid ? "failed" : "window_gone"
        state.send("stream.ended", ["window_id": target.windowId, "reason": reason], target.generation)
        stopInBackground(capture)
    }
}

/// A resident ScreenCaptureKit stream, moved to another window or exclusion with updateContentFilter, so that the helper
/// never starts a second recorder while one runs.
final class ScreenStream: NSObject, StreamCapture, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var stream: SCStream?
    private var frame: ((WindowSample) -> Void)?
    private var excluded: [Int] = []
    private var stopped: (() -> Void)?
    private var since: UInt64 = 0  // mach time the last filter change ended: frames shown before it are the old target's
    private var closed = false     // stop() came: a capture still under way stops what it made

    /// Throws once stop() came or the start's wait gave up.
    private func checkOpen() throws {
        if lock.withLock({ closed }) || Task.isCancelled { throw CancellationError() }
    }

    func capture(_ target: CaptureTarget, queue: DispatchQueue, frame: @escaping (WindowSample) -> Void,
                 stopped: @escaping () -> Void) async throws -> [Int] {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        try checkOpen()
        _ = Capture.connected
        let left = content.windows.filter { target.exclude?.contains(Int($0.windowID)) == true }, ids = left.map { Int($0.windowID) }
        let filter: SCContentFilter, points: CGSize
        if target.exclude != nil {
            guard let display = content.displays.first(where: { Int($0.displayID) == target.id }) else { throw TargetGone() }
            filter = SCContentFilter(display: display, excludingWindows: left)
            points = CGSize(width: display.width, height: display.height)
        } else {
            guard let window = content.windows.first(where: { Int($0.windowID) == target.id }) else { throw TargetGone() }
            filter = SCContentFilter(desktopIndependentWindow: window)
            points = window.frame.size
        }
        let scale = CGFloat(filter.pointPixelScale)
        let size = Capture.scaledSize(width: Int((points.width * scale).rounded()), height: Int((points.height * scale).rounded()),
                                      maxLongSide: target.options.maxSide)
        let configuration = SCStreamConfiguration()
        configuration.width = target.video ? max(2, size.width & ~1) : size.width
        configuration.height = target.video ? max(2, size.height & ~1) : size.height
        configuration.showsCursor = target.exclude != nil
        configuration.minimumFrameInterval = CMTime(seconds: target.options.interval, preferredTimescale: 600)
        configuration.queueDepth = 3
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        let running = lock.withLock { () -> SCStream? in
            self.stopped = stopped
            // Neither an in-flight surface from the old window, one that shows a window now left out, nor a resize during
            // the switch may be delivered through the new callback.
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
              since == 0 || ((info[.displayTime] as? NSNumber)?.uint64Value ?? 0) >= since else { return }
        var image: CGImage?
        guard VTCreateCGImageFromCVPixelBuffer(pixels, options: nil, imageOut: &image) == noErr, let image else { return }
        frame(WindowSample(image: image, pixels: pixels, excluded: excluded))
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.withLock { stopped }?()
    }
}
