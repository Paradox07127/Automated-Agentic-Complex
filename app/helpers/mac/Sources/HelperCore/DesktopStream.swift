import Foundation

/// `desktop.start` and `desktop.stop`: one capture per display with the given windows left out, its frames going out as
/// desktop.video. The shell shares the desktop from these on macOS, where Chromium's display capture cannot leave out a
/// window and ScreenCaptureKit ignores `NSWindow.sharingType` since macOS 15.4.
final class DesktopStream: @unchecked Sendable {
    static let shared = DesktopStream(make: { ScreenStream() }, encoder: { WindowEncoder() }, granted: { ScreenGrant.granted })

    let state = WatchState()
    private let make: () -> StreamCapture
    private let encoder: () -> KeyFrameEncoder
    private let granted: () -> Bool
    private let startLimit: TimeInterval
    private let queue = DispatchQueue(label: "ac-helper.desktop")
    private let starting = NSLock()  // one start or stop at a time
    private let lock = NSLock()      // the fields below
    /// Each display's capture and the pacer of its running start.
    private var displays: [Int: (capture: StreamCapture, pacer: FramePacer)] = [:]
    private var seq = 0

    init(make: @escaping () -> StreamCapture, encoder: @escaping () -> KeyFrameEncoder, granted: @escaping () -> Bool,
         startLimit: TimeInterval = Double(C12Ops.Limits.desktopStartStartMs) / 1000) {
        self.make = make
        self.encoder = encoder
        self.granted = granted
        self.startLimit = startLimit
    }

    /// Every failed start leaves no capture, also one that fails its checks.
    func start(_ params: [String: Any], _ request: Request) throws(Outcome) -> Outcome {
        let ids = (params["displays"] as! [Any]).compactMap { JSON.int($0) }
        let options = Result { () throws(Outcome) -> StreamOptions in
            let options = try StreamOptions(params, maxFps: C12Ops.Limits.desktopStartMaxFps, maxSide: C12Ops.Limits.desktopStartMaxSide,
                                            qualityPercent: C12Ops.Limits.desktopStartQualityPercent)
            guard !ids.isEmpty, Set(ids).count == ids.count else { throw .failure(code: "bad_request", message: "displays must name each display once") }
            guard granted() else { throw ScreenGrant.denied }
            return options
        }
        starting.lock()
        defer { starting.unlock() }
        guard request.commit() else { throw .cancelled }
        do throws(Outcome) {
            return try begin(ids, exclude: ((params["exclude"] as? [Any]) ?? []).compactMap { JSON.int($0) }, options.get())
        } catch {
            let captures = takeDown()
            Task.detached { await Self.stopAll(captures) }
            throw error
        }
    }

    private func begin(_ ids: [Int], exclude: [Int], _ options: StreamOptions) throws(Outcome) -> Outcome {
        let generation = state.start()
        let pacers = ids.map { id in
            let pacer = FramePacer(interval: options.interval, queue: queue), encoder = encoder()
            pacer.running = { [weak self, weak pacer] in self.map { s in s.lock.withLock { pacer != nil && s.displays[id]?.pacer === pacer } } ?? false }
            pacer.end = { [weak self, weak pacer] in
                // The display's capture failed or stopped by itself: every display's stops.
                guard let self, let pacer, let captures = release(only: (id, pacer)) else { return }
                state.send("desktop.ended", ["display_id": id], generation)
                Task.detached { await Self.stopAll(captures) }
            }
            pacer.send = { [weak self, weak pacer] frame, change, now in
                pacer?.encode(frame, change, at: now, by: encoder, quality: options.quality) { fields in
                    guard let self else { return false }
                    let seq = self.lock.withLock { self.seq += 1; return self.seq }
                    self.state.send("desktop.video", fields.merging(["seq": seq, "display_id": id, "excluded": frame.sample.excluded]) { $1 },
                                    generation, key: id)
                    return true
                }
            }
            return pacer
        }
        let (captures, dropped) = lock.withLock { () -> ([StreamCapture], [StreamCapture]) in
            let old = displays
            let captures = ids.map { old[$0]?.capture ?? make() }
            displays = Dictionary(uniqueKeysWithValues: zip(ids, zip(captures, pacers).map { ($0, $1) }))
            return (captures, old.filter { !ids.contains($0.key) }.map(\.value.capture))
        }
        let begun = waitFor(startLimit) { [queue] () -> [Int] in
            await Self.stopAll(dropped)
            var excluded = Set(exclude)
            for (k, id) in ids.enumerated() {
                excluded.formIntersection(try await captures[k].begin(CaptureTarget(id: id, exclude: exclude, options: options, video: true),
                                                                      queue: queue, pacers[k]))
            }
            return excluded.sorted()
        }
        if let failure = startFailure(begun, limit: startLimit, gone: .failure(code: "display_gone", message: "a display in \(ids) is not there")) { throw failure }
        guard case let .success(excluded)? = begun else { throw .cancelled }
        return .success(["displays": ids, "excluded": excluded, "capturer_pid": Int(getpid())])
    }

    func stop(_ params: [String: Any]) -> Outcome {
        starting.lock()
        defer { starting.unlock() }
        let captures = takeDown()
        _ = waitFor(3) { await Self.stopAll(captures) }
        return .success(["stopped": !captures.isEmpty])
    }

    /// Shutdown and stdin closing: the captures stop, waited for a second at most.
    func shutdown() {
        let captures = takeDown()
        _ = waitFor(1) { await Self.stopAll(captures) }
    }

    /// Stops the captures side by side: one whose stop hangs leaves the others' to go through.
    private static func stopAll(_ captures: [StreamCapture]) async {
        await withTaskGroup(of: Void.self) { group in
            for capture in captures { group.addTask { await capture.stop() } }
        }
    }

    /// Ends the captures without an event and hands them back; the caller stops them.
    private func takeDown() -> [StreamCapture] {
        defer { state.stop() }
        return release()!
    }

    /// Nil when `only` is given and its pacer is not the display's any more.
    private func release(only: (id: Int, pacer: FramePacer)? = nil) -> [StreamCapture]? {
        lock.withLock {
            if let only, displays[only.id]?.pacer !== only.pacer { return nil }
            defer { displays = [:] }
            return displays.values.map(\.capture)
        }
    }
}
