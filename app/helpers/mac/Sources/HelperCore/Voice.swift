import Accelerate
import AudioToolbox
import AVFoundation
import CoreAudio
import Foundation
import Speech

/// At most one event per `interval`.
struct RateLimit {
    let interval: TimeInterval
    private var last: TimeInterval?

    init(interval: TimeInterval) { self.interval = interval }

    mutating func allow(at now: TimeInterval) -> Bool {
        if let last, now - last < interval - 1e-9 { return false }
        last = now
        return true
    }
}

/// The transcript so far: the final pieces, then the volatile one that the next result replaces.
struct Transcript {
    private(set) var final = ""

    /// The text `speech.partial` sends after this result.
    mutating func add(_ piece: String, isFinal: Bool) -> String {
        if isFinal {
            final += piece
            return final
        }
        return final + piece
    }
}

/// mic.start's `end_silence_ms` and `no_speech_ms` over the input's buffers by their level: a buffer at `speechLevel` or
/// louder is speech, and speech is heard once it has lasted `minSpeech` without a quieter buffer.
struct SilenceWatch {
    /// −40 dBFS RMS.
    static let speechLevel = 0.01
    /// The Windows helper's voice activity detector's shortest speech.
    static let minSpeech: TimeInterval = 0.25
    let endSilence: TimeInterval?
    let noSpeech: TimeInterval?
    private var elapsed: TimeInterval = 0
    private var speech: TimeInterval = 0
    private var quiet: TimeInterval = 0
    private var heard = false
    private var answered = false

    init(endSilence: TimeInterval?, noSpeech: TimeInterval?) {
        self.endSilence = endSilence
        self.noSpeech = noSpeech
    }

    /// mic.start's; nil when it asks for neither.
    init?(_ params: [String: Any]) {
        let end = JSON.int(params["end_silence_ms"]), none = JSON.int(params["no_speech_ms"])
        guard end != nil || none != nil else { return nil }
        self.init(endSilence: end.map { Double($0) / 1000 }, noSpeech: none.map { Double($0) / 1000 })
    }

    /// mic.silence's `heard` once one is due; nil before it and ever after.
    mutating func add(level: Double, seconds: TimeInterval) -> Bool? {
        guard !answered else { return nil }
        elapsed += seconds
        if level >= Self.speechLevel {
            speech += seconds
            quiet = 0
            if speech >= Self.minSpeech - 1e-9 { heard = true }
        } else {
            speech = 0
            quiet += seconds
        }
        if heard, let endSilence, quiet >= endSilence - 1e-9 {
            answered = true
            return true
        }
        if !heard, let noSpeech, elapsed >= noSpeech - 1e-9 {
            answered = true
            return false
        }
        return nil
    }
}

/// `mic.devices` and mic.start's `device`: the HAL's audio inputs by their UID, read without opening one.
enum MicInputs {
    struct Input: Equatable {
        let id: String
        let name: String
        let isDefault: Bool
        let object: AudioObjectID
    }

    /// The input `asked` names while it is there, else the default; nil when no input is the default.
    static func choose(_ asked: String?, from inputs: [Input]) -> Input? {
        inputs.first { $0.id == asked } ?? inputs.first { $0.isDefault }
    }

    static func devices(_ params: [String: Any]) -> Outcome {
        .success(["devices": list().map { ["id": $0.id, "name": $0.name, "default": $0.isDefault] }])
    }

    /// The devices with input streams; empty when the HAL does not answer.
    static func list() -> [Input] {
        let system = AudioObjectID(kAudioObjectSystemObject)
        var a = address(kAudioHardwarePropertyDevices)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &a, 0, nil, &size) == noErr else { return [] }
        var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &a, 0, nil, &size, &ids) == noErr else { return [] }
        var fallback = AudioObjectID(kAudioObjectUnknown)
        var b = address(kAudioHardwarePropertyDefaultInputDevice)
        var one = UInt32(MemoryLayout<AudioObjectID>.size)
        _ = AudioObjectGetPropertyData(system, &b, 0, nil, &one, &fallback)
        return ids.prefix(Int(size) / MemoryLayout<AudioObjectID>.size).compactMap { id in
            var streams = address(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput)
            var bytes: UInt32 = 0
            guard AudioObjectGetPropertyDataSize(id, &streams, 0, nil, &bytes) == noErr, bytes > 0,
                  let uid = string(id, kAudioDevicePropertyDeviceUID), !uid.isEmpty else { return nil }
            return Input(id: uid, name: string(id, kAudioObjectPropertyName) ?? "", isDefault: id == fallback, object: id)
        }
    }

    /// Points the engine's input at `input` before it starts; false when the HAL refused.
    static func select(_ input: Input, on engine: AVAudioEngine) -> Bool {
        guard let unit = engine.inputNode.audioUnit else { return false }
        var id = input.object
        return AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &id,
                                    UInt32(MemoryLayout<AudioObjectID>.size)) == noErr
    }

    private static func address(_ selector: AudioObjectPropertySelector,
                                _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    }

    private static func string(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
        var a = address(selector)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &value) == noErr else { return nil }
        return value?.takeRetainedValue() as String?
    }
}

/// `mic.start` and `mic.stop`: an AVAudioEngine
/// input tap feeding SpeechTranscriber through a SpeechAnalyzer, with each buffer's RMS for `mic.level`.
@available(macOS 26, *)
enum Mic {
    private static let environment = ProcessInfo.processInfo.environment
    /// The replay's switches: the no-grant path, and a synthetic tone in place of the microphone.
    private static let deniedForTests = environment["AC_HELPER_MIC_DENIED"] != nil
    static let synthetic = environment["AC_HELPER_MIC_SYNTHETIC"] != nil
    /// With the synthetic tone, AC_HELPER_MIC_TONE_SECONDS stops it after that long; silence follows.
    private static let toneSeconds = environment["AC_HELPER_MIC_TONE_SECONDS"].flatMap(Double.init)
    /// At most 20 mic.level a second.
    static let levelInterval: TimeInterval = 0.05

    private static let lock = NSLock()
    private static var current: Recording?
    private static let levelWriter = DispatchQueue(label: "ac-helper.mic.level")

    private final class LatestLevel: @unchecked Sendable {
        let lock = NSLock()
        var value: Double?
    }

    /// A session from mic.start until mic.stop takes it; `starting` is left once mic.start has answered.
    final class Recording: @unchecked Sendable {
        let id: String
        let starting = DispatchGroup()
        let lock = NSLock()
        /// mic.start's answer is out; its events wait for it (guarded by Mic's lock).
        var answered = false
        var running = false
        var startedAt: TimeInterval = 0
        var engine: AVAudioEngine?
        var tone: DispatchSourceTimer?
        var analyzer: SpeechAnalyzer?
        var input: AsyncStream<AnalyzerInput>.Continuation?
        var text: Task<String, Never>?

        init(_ id: String) {
            self.id = id
            starting.enter()
        }
    }

    /// The helper is recording (attention.sample's mic_active is null then).
    static var active: Bool { lock.withLock { current != nil } }

    /// The new session, or nil when one is open (mic_busy).
    static func reserve(_ id: String) -> Recording? {
        lock.withLock {
            guard current == nil else { return nil }
            let recording = Recording(id)
            current = recording
            return recording
        }
    }

    static func release(_ recording: Recording) {
        lock.withLock { if current === recording { current = nil } }
    }

    static func isCurrent(_ recording: Recording) -> Bool { lock.withLock { current === recording } }

    /// The session's events go out from now on: mic.start's answer has been written.
    static func answered(_ params: [String: Any]) {
        lock.withLock { if current?.id == params["session"] as? String { current?.answered = true } }
    }

    private static func live(_ recording: Recording) -> Bool { lock.withLock { current === recording && recording.answered } }

    private static func asrUnavailable(_ why: String, retryable: Bool = false) -> Outcome {
        .failure(code: "asr_unavailable", message: why, retryable: retryable)
    }

    private enum Failure: Error {
        case localeUnsupported, modelMissing, noFormat, noConverter, noDevice
    }

    static func start(_ params: [String: Any], _ request: Request) -> Outcome {
        let id = params["session"] as! String, asked = params["locale"] as! String
        let transcribe = JSON.bool(params["transcribe"]) ?? true, levels = flag(params, "level_events")
        let watch = SilenceWatch(params)
        guard let recording = reserve(id) else { return .failure(code: "mic_busy", message: "another session is recording") }
        var started = false
        defer {
            if !started { release(recording) }
            recording.starting.leave()
        }
        if !synthetic {
            // Checked before the engine: opening the input without a grant shows the system prompt.
            guard !deniedForTests, AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
                return .failure(code: "permission_denied", message: "the helper lacks the Microphone grant")
            }
            guard AVCaptureDevice.default(for: .audio) != nil else {
                return .failure(code: "no_audio_device", message: "there is no audio input device")
            }
        }
        if transcribe, !SpeechTranscriber.isAvailable { return asrUnavailable("SpeechTranscriber is not available") }
        let inputs = synthetic ? [] : MicInputs.list()
        let got = waitFor(115, cancelled: request.cancelled) {
            try await begin(recording, locale: asked, transcribe: transcribe, preview: flag(params, "live_preview"), levels: levels, watch: watch,
                            input: MicInputs.choose(params["device"] as? String, from: inputs), inputs: inputs)
        }
        switch got {
        case nil:
            release(recording)
            teardown(recording)
            return .failure(code: "timeout", message: "the microphone did not start within 115 s", retryable: true)
        case let .failure(error)?:
            teardown(recording)
            switch error {
            case Failure.localeUnsupported:
                return .failure(code: "locale_unsupported", message: "SpeechTranscriber has no locale like \(asked)")
            case Failure.modelMissing:
                return .failure(code: "model_missing", message: "the speech assets are not installed; speech.fetch installs them")
            case Failure.noDevice:
                return .failure(code: "no_audio_device", message: "the audio input has no format")
            case Failure.noFormat, Failure.noConverter:
                return asrUnavailable("the analyzer takes no format the input converts to")
            default:
                return asrUnavailable("starting failed: \(error)", retryable: true)
            }
        case let .success(answer)?:
            guard kept(recording, request) else { return .cancelled }
            started = true
            return .success(["session": id, "locale": answer.locale, "sample_rate": answer.sampleRate,
                             "device": JSON.optional(answer.device)])
        }
    }

    /// mic.start's last step: true when its answer is sure to go, else the start was cancelled and its input is closed.
    static func kept(_ recording: Recording, _ request: Request) -> Bool {
        if request.commit() { return true }
        release(recording)
        teardown(recording)
        return false
    }

    /// Prepares the transcriber, whose assets only speech.fetch installs, and opens `input`, or the default one when the HAL
    /// refuses it.
    private static func begin(_ recording: Recording, locale asked: String, transcribe: Bool, preview: Bool, levels: Bool, watch: SilenceWatch?,
                              input: MicInputs.Input?, inputs: [MicInputs.Input]) async throws -> (locale: String, sampleRate: Int, device: String?) {
        // A start that was cancelled or timed out meanwhile closes what this task opened, also when it then throws.
        defer { if !isCurrent(recording) { teardown(recording) } }
        var locale = Locale(identifier: asked).identifier(.bcp47)
        var analyzerFormat: AVAudioFormat?
        if transcribe {
            guard let supported = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: asked)) else {
                throw Failure.localeUnsupported
            }
            locale = supported.identifier(.bcp47)
            // Faster hypotheses are only appropriate for editable dictation, never auto-sent chat.
            let transcriber = SpeechTranscriber(locale: supported, transcriptionOptions: [],
                                                reportingOptions: preview ? [.volatileResults, .fastResults] : [.volatileResults],
                                                attributeOptions: [])
            guard await AssetInventory.status(forModules: [transcriber]) == .installed else { throw Failure.modelMissing }
            guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
                throw Failure.noFormat
            }
            let analyzer = SpeechAnalyzer(modules: [transcriber])
            try await analyzer.prepareToAnalyze(in: format)
            let (stream, input) = AsyncStream.makeStream(of: AnalyzerInput.self)
            let text = Task {
                var transcript = Transcript()
                do {
                    for try await result in transcriber.results {
                        let sofar = transcript.add(String(result.text.characters), isFinal: result.isFinal)
                        Events.emit("speech.partial", ["session": recording.id, "text": sofar],
                                    live: { live(recording) })
                    }
                } catch is CancellationError {
                } catch {
                    // The transcript so far still answers; the cut is only visible here.
                    FileHandle.standardError.write(Data("ac-helper: speech recognition ended early: \(error)\n".utf8))
                }
                return transcript.final
            }
            recording.lock.withLock {
                recording.analyzer = analyzer
                recording.input = input
                recording.text = text
            }
            guard isCurrent(recording) else { throw CancellationError() }
            try await analyzer.start(inputSequence: stream)
            analyzerFormat = format
        }
        let source = synthetic ? Tone.format : nil
        let engine = synthetic ? nil : AVAudioEngine()
        var used = input
        if let engine, let input, !input.isDefault, !MicInputs.select(input, on: engine) { used = MicInputs.choose(nil, from: inputs) }
        guard let inputFormat = source ?? engine?.inputNode.outputFormat(forBus: 0), inputFormat.sampleRate > 0 else {
            throw Failure.noDevice
        }
        var converter: AVAudioConverter?
        if let analyzerFormat {
            guard let made = AVAudioConverter(from: inputFormat, to: analyzerFormat) else { throw Failure.noConverter }
            made.primeMethod = .none
            converter = made
        }
        let feed = feeder(recording, converter: converter, input: recording.lock.withLock { recording.input }, levels: levels,
                          watch: watch)
        try open(recording) {
            guard let engine else { return (nil, Tone.start(feed, seconds: toneSeconds)) }
            engine.inputNode.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { buffer, _ in feed(buffer) }
            engine.prepare()
            try engine.start()
            return (engine, nil)
        }
        return (locale, Int(inputFormat.sampleRate), used?.id)
    }

    /// Opens the input with `start` and keeps what it opened; a session mic.start no longer waits for opens nothing.
    static func open(_ recording: Recording, _ start: () throws -> (engine: AVAudioEngine?, tone: DispatchSourceTimer?)) throws {
        guard isCurrent(recording) else { throw CancellationError() }
        let (engine, tone) = try start()
        recording.lock.withLock {
            recording.engine = engine
            recording.tone = tone
            recording.startedAt = ProcessInfo.processInfo.systemUptime
            recording.running = true
        }
    }

    /// Each input buffer's RMS for mic.level and `watch`, and the buffer converted for the analyzer; runs on the audio
    /// thread. The level waits for stdout on `levelWriter`, the newest replacing one not yet written; mic.silence goes
    /// out after the levels before it.
    static func feeder(_ recording: Recording, converter: AVAudioConverter?,
                       input: AsyncStream<AnalyzerInput>.Continuation?, levels: Bool,
                       watch: SilenceWatch? = nil) -> (AVAudioPCMBuffer) -> Void {
        var limit = RateLimit(interval: levelInterval)
        var watch = watch
        let waiting = LatestLevel()
        return { buffer in
            let samples = buffer.floatChannelData?[0], count = Int(buffer.frameLength)
            let measured = levels || watch != nil ? samples.flatMap { count > 0 ? rms($0, count) : nil } : nil
            // The watch counts from mic.start's answer on: its one mic.silence cannot go before that.
            if let measured, watch != nil, live(recording), let heard = watch?.add(level: measured, seconds: Double(count) / buffer.format.sampleRate) {
                levelWriter.async {
                    Events.emit("mic.silence", ["session": recording.id, "heard": heard], live: { live(recording) })
                }
            }
            if levels, let level = measured, limit.allow(at: ProcessInfo.processInfo.systemUptime) {
                if waiting.lock.withLock({ defer { waiting.value = level }; return waiting.value == nil }) {
                    levelWriter.async {
                        guard let level = waiting.lock.withLock({ defer { waiting.value = nil }; return waiting.value }) else { return }
                        Events.emit("mic.level", ["session": recording.id, "rms": level], live: { live(recording) })
                    }
                }
            }
            guard let converter, let input else { return }
            let format = converter.outputFormat
            let capacity = AVAudioFrameCount((Double(buffer.frameLength) * format.sampleRate / buffer.format.sampleRate).rounded(.up))
            guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
            var fed = false
            var error: NSError?
            let status = converter.convert(to: out, error: &error) { _, inputStatus in
                if fed {
                    inputStatus.pointee = .noDataNow
                    return nil
                }
                fed = true
                inputStatus.pointee = .haveData
                return buffer
            }
            if status != .error, out.frameLength > 0 { input.yield(AnalyzerInput(buffer: out)) }
        }
    }

    /// The root mean square of `count` samples, clamped to 0–1.
    static func rms(_ samples: UnsafePointer<Float>, _ count: Int) -> Double {
        var value: Float = 0
        vDSP_rmsqv(samples, 1, &value, vDSP_Length(count))
        return value.isFinite ? min(1, max(0, Double(value))) : 0
    }

    /// Closes the input and the analyzer without waiting for a transcript; safe to call more than once.
    private static func teardown(_ recording: Recording) {
        let (engine, tone, analyzer, input) = recording.lock.withLock { () -> (AVAudioEngine?, DispatchSourceTimer?, SpeechAnalyzer?, AsyncStream<AnalyzerInput>.Continuation?) in
            defer {
                recording.engine = nil
                recording.tone = nil
                recording.analyzer = nil
                recording.input = nil
                recording.running = false
            }
            return (recording.engine, recording.tone, recording.analyzer, recording.input)
        }
        stopAudio(engine, tone)
        input?.finish()
        if let analyzer { Task.detached { await analyzer.cancelAndFinishNow() } }
    }

    private static func stopAudio(_ engine: AVAudioEngine?, _ tone: DispatchSourceTimer?) {
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        tone?.cancel()
    }

    static func stop(_ params: [String: Any]) -> Outcome {
        let id = params["session"] as! String
        let notRecording = Outcome.failure(code: "not_recording", message: "no session with that id is recording")
        guard let recording = lock.withLock({ current?.id == id ? current : nil }) else { return notRecording }
        // A mic.start still running finishes first.
        _ = recording.starting.wait(timeout: .now() + 8)
        let taken = lock.withLock { () -> Bool in
            guard current === recording, recording.lock.withLock({ recording.running }) else { return false }
            current = nil
            return true
        }
        guard taken else { return notRecording }
        let (engine, tone, analyzer, input, text, startedAt) = recording.lock.withLock {
            defer {
                recording.engine = nil
                recording.tone = nil
                recording.analyzer = nil
                recording.input = nil
                recording.text = nil
                recording.running = false
            }
            return (recording.engine, recording.tone, recording.analyzer, recording.input, recording.text, recording.startedAt)
        }
        stopAudio(engine, tone)
        let duration = Int(((ProcessInfo.processInfo.systemUptime - startedAt) * 1000).rounded())
        input?.finish()
        var said = ""
        if let analyzer {
            if flag(params, "discard") {
                Task.detached { await analyzer.cancelAndFinishNow() }
            } else {
                let got = waitFor(8) { () async -> String in
                    try? await analyzer.finalizeAndFinishThroughEndOfInput()
                    return await text?.value ?? ""
                }
                guard case let .success(final)? = got else {
                    Task.detached { await analyzer.cancelAndFinishNow() }
                    return .failure(code: "timeout", message: "the transcript did not finish within 8 s", retryable: true)
                }
                said = final
            }
        }
        return .success(["session": id, "text": said, "duration_ms": max(0, duration)])
    }
}

/// `speech.model` and `speech.fetch`: the system's speech assets of the locale's SpeechTranscriber, which mic.start needs.
/// The system decides their size, so `bytes` is null.
@available(macOS 26, *)
enum SpeechModel {
    /// The replay's switch: speech.fetch sends one speech.download before it looks for assets, as a download would.
    private static let downloadProbe = ProcessInfo.processInfo.environment["AC_HELPER_DOWNLOAD_PROBE"] != nil
    /// The download's progress is read every 250 ms.
    static let downloadInterval: Duration = .milliseconds(250)
    /// Under speech.fetch's timeout_ms.
    static let fetchSeconds: TimeInterval = 1790

    /// One speech.fetch until it answers; its speech.download goes only while it is open.
    final class Answering: @unchecked Sendable {
        private let lock = NSLock()
        private var open = true

        var isOpen: Bool { lock.withLock { open } }
        func end() { lock.withLock { open = false } }
    }

    /// The `state` of the assets' status.
    static func state(_ status: AssetInventory.Status) -> String {
        switch status {
        case .installed: "ready"
        case .supported, .downloading: "missing"
        default: "unsupported"
        }
    }

    /// mic.start's transcriber for `asked`, or nil when SpeechTranscriber has no locale like it.
    private static func transcriber(_ asked: String) async -> SpeechTranscriber? {
        guard SpeechTranscriber.isAvailable,
              let supported = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: asked)) else { return nil }
        return SpeechTranscriber(locale: supported, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
    }

    static func progress(_ session: String, _ p: Progress, _ fetch: Answering) {
        Events.emit("speech.download", ["session": session, "fraction": min(1, max(0, p.fractionCompleted)),
                                        "completed": max(0, Int(p.completedUnitCount)), "total": max(0, Int(p.totalUnitCount))],
                    live: { fetch.isOpen })
    }

    static func model(_ params: [String: Any], _ cancelled: @escaping () -> Bool) -> Outcome {
        let asked = params["locale"] as! String
        let got = waitFor(8, cancelled: cancelled) { () async -> AssetInventory.Status in
            guard let transcriber = await transcriber(asked) else { return .unsupported }
            return await AssetInventory.status(forModules: [transcriber])
        }
        guard case let .success(status)? = got else {
            return cancelled() ? .cancelled
                : .failure(code: "timeout", message: "the speech assets' status did not come within 8 s", retryable: true)
        }
        return .success(["state": state(status), "bytes": NSNull(), "source": "apple"])
    }

    static func fetch(_ params: [String: Any]) -> Outcome {
        let session = params["session"] as! String, asked = params["locale"] as! String
        let fetch = Answering()
        defer { fetch.end() }
        let got = waitFor(fetchSeconds) { () async throws -> Bool in
            if downloadProbe {
                let probe = Progress(totalUnitCount: 2)
                probe.completedUnitCount = 1
                progress(session, probe, fetch)
            }
            guard let transcriber = await transcriber(asked) else { return false }
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                let reader = Task {
                    while !Task.isCancelled {
                        progress(session, request.progress, fetch)
                        try? await Task.sleep(for: downloadInterval, tolerance: .milliseconds(10))
                    }
                }
                defer { reader.cancel() }
                try await request.downloadAndInstall()
            }
            return true
        }
        switch got {
        case nil:
            return .failure(code: "timeout", message: "the speech assets did not install within \(Int(fetchSeconds)) s", retryable: true)
        case .success(false)?:
            return .failure(code: "locale_unsupported", message: "SpeechTranscriber has no locale like \(asked)")
        case let .failure(error)?:
            return .failure(code: "download_failed", message: "the speech assets did not install: \(error)", retryable: true)
        case .success(true)?:
            return .success(["session": session])
        }
    }
}

/// The replay's synthetic microphone (AC_HELPER_MIC_SYNTHETIC): a 440 Hz tone at amplitude 0.25 in 50 ms buffers, for
/// `seconds` when given and then silence.
enum Tone {
    static let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
    static let amplitude: Float = 0.25

    static func start(_ feed: @escaping (AVAudioPCMBuffer) -> Void, seconds: Double? = nil) -> DispatchSourceTimer {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "ac-helper.tone"))
        let frames = AVAudioFrameCount(format.sampleRate / 20)
        let toneFrames = seconds.map { Int($0 * format.sampleRate) } ?? Int.max
        var phase = 0.0, played = 0
        timer.schedule(deadline: .now(), repeating: .milliseconds(50))
        timer.setEventHandler {
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return }
            buffer.frameLength = frames
            let samples = buffer.floatChannelData![0]
            for k in 0..<Int(frames) {
                samples[k] = played < toneFrames ? amplitude * Float(sin(phase)) : 0
                phase += 2 * Double.pi * 440 / format.sampleRate
                played += 1
            }
            feed(buffer)
        }
        timer.resume()
        return timer
    }
}
