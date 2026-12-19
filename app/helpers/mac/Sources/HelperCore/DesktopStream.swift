import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit
import VideoToolbox

/// What a display capture is told: the display, the windows to leave out, the long side of its frames and the least time
/// between them.
struct DisplayTarget {
    let displayId: Int
    let exclude: [Int]
    let maxSide: Int
    let interval: TimeInterval
}

/// One resident capture of one display: ScreenCaptureKit's, or a test's.
protocol DisplayCapture: AnyObject {
    /// Captures `target` from now on, starting the capture or moving the running one onto it, and returns the windows its
    /// frames leave out from now on; each frame goes to `frame` on `queue` with the windows it leaves out. Throws
    /// `DesktopStream.Failure.displayGone` when the display is not there.
    func capture(_ target: DisplayTarget, queue: DispatchQueue, frame: @escaping (WindowSample, [Int]) -> Void,
                 stopped: @escaping (Error?) -> Void) async throws -> [Int]
    /// Stops the capture; nothing is handed on after it.
    func stop() async
}

/// One independent Annex B key frame per picture: WindowEncoder, or a test's.
protocol KeyFrameEncoder: AnyObject {
    func submit(_ pixels: CVPixelBuffer, at uptime: TimeInterval, quality: Double,
                completion: @escaping @Sendable (KeyFrame) -> Void) -> Bool
}

extension WindowEncoder: KeyFrameEncoder {}

/// `desktop.start` and `desktop.stop`: one capture per display with the given windows left out, its frames going out as
/// desktop.video. The shell shares the desktop from these on macOS, where Chromium's display capture cannot leave out a
/// window and ScreenCaptureKit ignores `NSWindow.sharingType` since macOS 15.4.
final class DesktopStream: @unchecked Sendable {
    enum Failure: Error {
        case displayGone
    }

    static let shared = DesktopStream(make: { _ in ScreenDisplayStream() }, encoder: { WindowEncoder() },
                                      granted: { ScreenGrant.granted })

    let state = WatchState()
    private let make: (Int) -> DisplayCapture
    private let encoder: () -> KeyFrameEncoder
    private let granted: () -> Bool
    private let startLimit: TimeInterval
    private let queue = DispatchQueue(label: "ac-helper.desktop")
    private let starting = NSLock()  // one start or stop at a time
    private let lock = NSLock()      // the fields below
    private var captures: [Int: DisplayCapture] = [:]
    private var running: [Int: Target] = [:]
    private var seq = 0

    /// One display of one start. Its gate and held frame are only touched on `queue`.
    final class Target: @unchecked Sendable {
        let displayId: Int
        let generation: Int
        let quality: Double
        let encoder: KeyFrameEncoder
        var gate: FrameGate
        var encoding = false
        var held: (image: WindowSample, excluded: [Int], grid: LumaGrid, wall: Double, captured: TimeInterval)?
        var flushing = false

        init(displayId: Int, generation: Int, quality: Double, encoder: KeyFrameEncoder, interval: TimeInterval) {
            self.displayId = displayId
            self.generation = generation
            self.quality = quality
            self.encoder = encoder
            gate = FrameGate(interval: interval)
        }
    }

    init(make: @escaping (Int) -> DisplayCapture, encoder: @escaping () -> KeyFrameEncoder, granted: @escaping () -> Bool,
         startLimit: TimeInterval = Double(C12Ops.Limits.desktopStartStartMs) / 1000) {
        self.make = make
        self.encoder = encoder
        self.granted = granted
        self.startLimit = startLimit
    }

    private static func bad(_ why: String) -> Outcome { .failure(code: "bad_request", message: why) }

    func start(_ params: [String: Any], _ request: Request) -> Outcome {
        let mostFps = Double(C12Ops.Limits.desktopStartMaxFps), mostSide = C12Ops.Limits.desktopStartMaxSide
        let fps = JSON.number(params["max_fps"]) ?? mostFps
        guard fps > 0, fps <= mostFps else { return Self.bad("max_fps must be above 0 and at most \(C12Ops.Limits.desktopStartMaxFps)") }
        let maxSide = JSON.int(params["max_side"]) ?? mostSide
        guard maxSide <= mostSide else { return Self.bad("max_side must be at most \(mostSide)") }
        let quality = JSON.number(params["quality"]) ?? Double(C12Ops.Limits.desktopStartQualityPercent) / 100
        guard quality > 0, quality <= 1 else { return Self.bad("quality must be above 0 and at most 1") }
        let ids = ((params["displays"] as? [Any]) ?? []).compactMap { JSON.int($0) }
        guard !ids.isEmpty, Set(ids).count == ids.count else { return Self.bad("displays must name each display once") }
        let exclude = ((params["exclude"] as? [Any]) ?? []).compactMap { JSON.int($0) }
        guard granted() else { return ScreenGrant.denied }
        starting.lock()
        defer { starting.unlock() }
        guard request.commit() else { return .cancelled }
        let generation = state.start()
        let targets = ids.map { Target(displayId: $0, generation: generation, quality: quality, encoder: encoder(), interval: 1 / fps) }
        let (kept, dropped) = lock.withLock { () -> ([Int: DisplayCapture], [DisplayCapture]) in
            var kept: [Int: DisplayCapture] = [:]
            for id in ids { kept[id] = captures[id] ?? make(id) }
            let dropped = captures.filter { kept[$0.key] == nil }.map(\.value)
            captures = kept
            running = Dictionary(uniqueKeysWithValues: targets.map { ($0.displayId, $0) })
            return (kept, dropped)
        }
        let begun = waitFor(startLimit) { [self] () -> [Int] in
            for capture in dropped { await capture.stop() }
            var excluded = Set(exclude)
            for target in targets {
                let capture = kept[target.displayId]!
                let left = try await capture.capture(
                    DisplayTarget(displayId: target.displayId, exclude: exclude, maxSide: maxSide, interval: 1 / fps), queue: queue,
                    frame: { [weak self] image, excluded in self?.offer(image, excluded, target) },
                    stopped: { [weak self] _ in self?.queue.async { self?.end(target) } })
                // A timeout, a stop or a display's end came while it started: what it started is nobody's.
                guard isRunning(target) else {
                    await capture.stop()
                    throw CancellationError()
                }
                excluded.formIntersection(left)
            }
            return excluded.sorted()
        }
        switch begun {
        case let .success(excluded)?:
            return .success(["displays": ids, "excluded": excluded, "capturer_pid": Int(getpid())])
        case nil:
            stopInBackground(takeDown())
            return .failure(code: "timeout", message: "the capture did not start within \(Int(startLimit * 1000)) ms")
        case let .failure(error)?:
            stopInBackground(takeDown())
            if case Failure.displayGone = error { return .failure(code: "display_gone", message: "a display in \(ids) is not there") }
            return .failure(code: "capture_failed", message: "the capture did not start: \(error)")
        }
    }

    func stop(_ params: [String: Any]) -> Outcome {
        starting.lock()
        defer { starting.unlock() }
        let had = lock.withLock { !running.isEmpty }
        let captures = takeDown()
        _ = waitFor(3) { await Self.stopAll(captures) }
        return .success(["stopped": had])
    }

    /// Shutdown and stdin closing: the captures stop, waited for a second at most.
    func shutdown() {
        let captures = takeDown()
        _ = waitFor(1) { await Self.stopAll(captures) }
    }

    /// Stops the captures side by side: one whose stop hangs leaves the others' to go through.
    private static func stopAll(_ captures: [DisplayCapture]) async {
        await withTaskGroup(of: Void.self) { group in
            for capture in captures { group.addTask { await capture.stop() } }
        }
    }

    /// Ends the captures without an event and hands them back; the caller stops them.
    private func takeDown() -> [DisplayCapture] {
        let taken = lock.withLock { () -> [DisplayCapture] in
            defer {
                captures = [:]
                running = [:]
            }
            return Array(captures.values)
        }
        state.stop()
        return taken
    }

    private func stopInBackground(_ captures: [DisplayCapture]) {
        guard !captures.isEmpty else { return }
        Task.detached { await Self.stopAll(captures) }
    }

    private func isRunning(_ target: Target) -> Bool { lock.withLock { running[target.displayId] === target } }

    /// On `queue`: a frame of `target`'s display, leaving out `excluded`.
    private func offer(_ image: WindowSample, _ excluded: [Int], _ target: Target) {
        let at = Date().timeIntervalSince1970, captured = ProcessInfo.processInfo.systemUptime
        guard isRunning(target), let grid = LumaGrid(image.image) else { return }
        decide(image, excluded, grid, wall: at, captured: captured, target)
    }

    private func decide(_ image: WindowSample, _ excluded: [Int], _ grid: LumaGrid, wall: Double, captured: TimeInterval,
                        _ target: Target) {
        if target.encoding {
            target.held = (image, excluded, grid, wall, captured)
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        switch target.gate.decide(grid, at: now) {
        case .skip:
            target.held = nil
        case let .wait(until):
            target.held = (image, excluded, grid, wall, captured)
            guard !target.flushing else { return }
            target.flushing = true
            queue.asyncAfter(deadline: .now() + max(0, until - now)) { [weak self] in
                target.flushing = false
                guard let self, let held = target.held, isRunning(target) else { return }
                target.held = nil
                decide(held.image, held.excluded, held.grid, wall: held.wall, captured: held.captured, target)
            }
        case let .send(change):
            target.held = nil
            encode(image, excluded, grid, change, at: now, wall: wall, captured: captured, target)
        }
    }

    private func encode(_ image: WindowSample, _ excluded: [Int], _ grid: LumaGrid, _ change: Double, at now: TimeInterval,
                        wall: Double, captured: TimeInterval, _ target: Target) {
        guard let pixels = image.pixels else { return end(target) }
        let width = CVPixelBufferGetWidth(pixels), height = CVPixelBufferGetHeight(pixels)
        target.encoding = true
        target.gate.sent(grid, at: now)
        let accepted = target.encoder.submit(pixels, at: now, quality: target.quality) { [weak self, weak target] outcome in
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
                    guard bytes.count <= FrameEncoding.maxBytes else { return self.end(target) }
                    let seq = self.lock.withLock { self.seq += 1; return self.seq }
                    self.state.send("desktop.video", ["seq": seq, "display_id": target.displayId, "width": width, "height": height,
                        "captured_at": wall, "change_ratio": change, "excluded": excluded,
                        "capture_ms": (ProcessInfo.processInfo.systemUptime - captured) * 1000,
                        "avc": bytes.base64EncodedString()], target.generation)
                }
                if let held = target.held {
                    target.held = nil
                    self.decide(held.image, held.excluded, held.grid, wall: held.wall, captured: held.captured, target)
                }
            }
        }
        if !accepted { end(target) }
    }

    /// On `queue`: a display's capture failed or stopped by itself; desktop.ended goes and every display's capture stops.
    private func end(_ target: Target) {
        let taken = lock.withLock { () -> [DisplayCapture]? in
            guard running[target.displayId] === target else { return nil }
            defer {
                captures = [:]
                running = [:]
            }
            return Array(captures.values)
        }
        guard let taken else { return }
        state.send("desktop.ended", ["display_id": target.displayId], target.generation)
        stopInBackground(taken)
    }
}

/// One display's ScreenCaptureKit stream, its exclusion moved with updateContentFilter.
final class ScreenDisplayStream: NSObject, DisplayCapture, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var stream: SCStream?
    private var frame: ((WindowSample, [Int]) -> Void)?
    private var excluded: [Int] = []
    private var stopped: ((Error?) -> Void)?
    private var since: UInt64 = 0  // mach time the last filter change began: frames shown before it may hold an old window
    private var closed = false     // stop() came: a capture still under way stops what it made

    /// Throws once stop() came or the start's wait gave up.
    private func checkOpen() throws {
        if lock.withLock({ closed }) || Task.isCancelled { throw CancellationError() }
    }

    func capture(_ target: DisplayTarget, queue: DispatchQueue, frame: @escaping (WindowSample, [Int]) -> Void,
                 stopped: @escaping (Error?) -> Void) async throws -> [Int] {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        try checkOpen()
        guard let display = content.displays.first(where: { Int($0.displayID) == target.displayId }) else {
            throw DesktopStream.Failure.displayGone
        }
        let left = content.windows.filter { target.exclude.contains(Int($0.windowID)) }
        Capture.connect()
        let filter = SCContentFilter(display: display, excludingWindows: left)
        let scale = CGFloat(filter.pointPixelScale)
        let size = Capture.scaledSize(width: Int((CGFloat(display.width) * scale).rounded()),
                                      height: Int((CGFloat(display.height) * scale).rounded()), maxLongSide: target.maxSide)
        let configuration = SCStreamConfiguration()
        configuration.width = max(2, size.width & ~1)
        configuration.height = max(2, size.height & ~1)
        configuration.showsCursor = true
        configuration.minimumFrameInterval = CMTime(seconds: target.interval, preferredTimescale: 600)
        configuration.queueDepth = 3
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        let ids = left.map { Int($0.windowID) }
        let running = lock.withLock { () -> SCStream? in
            self.stopped = stopped
            // A surface captured under the old filter must not go out as one that leaves out the new windows.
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
        let (frame, excluded, since) = lock.withLock { (self.frame, self.excluded, self.since) }
        guard let frame, since == 0 || ((info[.displayTime] as? NSNumber)?.uint64Value ?? 0) >= since else { return }
        var image: CGImage?
        guard VTCreateCGImageFromCVPixelBuffer(pixels, options: nil, imageOut: &image) == noErr, let image else { return }
        frame(WindowSample(image: image, pixels: pixels), excluded)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.withLock { stopped }?(error)
    }
}
