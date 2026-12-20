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

    /// Ends the watch when the audio stream is permanently lost: returns `heard` once, nil if already answered.
    mutating func endStream() -> Bool? {
        guard !answered else { return nil }
        answered = true
        return heard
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

    /// The input mic.start was asked for is no longer there or no longer takes the engine.
    struct Gone: Error {}

    /// The input a recording reopens on: the one `asked` names, else, with none asked, the default; nil when there is no
    /// default. Throws Gone when `asked` is not there.
    static func reopen(_ asked: String?, from inputs: [Input]) throws -> Input? {
        guard let asked else { return inputs.first { $0.isDefault } }
        guard let input = inputs.first(where: { $0.id == asked }) else { throw Gone() }
        return input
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
    private static let reconfigureQueue = DispatchQueue(label: "ac-helper.mic.reconfigure")
    /// Pause before treating missing audio tap callbacks as a stalled stream.
    static let stallGrace: TimeInterval = 1.5
    private static let stallTick: TimeInterval = 0.25
    private static let reconfigureDelays: [TimeInterval] = [0, 0.15, 0.25]

    private final class LatestLevel: @unchecked Sendable {
        let lock = NSLock()
        var value: Double?
    }

    /// Mutable tap state shared across configuration changes so silence detection survives a hot-swap.
    final class Feed: @unchecked Sendable {
        let lock = NSLock()
        let input: AsyncStream<AnalyzerInput>.Continuation?
        let levels: Bool
        var converter: AVAudioConverter?
        var watch: SilenceWatch?
        var speechAccum: TimeInterval = 0
        var heardSpeech = false
        var silenceSent = false
        var lastBufferAt: TimeInterval = ProcessInfo.processInfo.systemUptime
        var limit = RateLimit(interval: levelInterval)
        private let waiting = LatestLevel()

        init(converter: AVAudioConverter?, input: AsyncStream<AnalyzerInput>.Continuation?, levels: Bool,
             watch: SilenceWatch?) {
            self.converter = converter
            self.input = input
            self.levels = levels
            self.watch = watch
        }

        func setConverter(_ converter: AVAudioConverter?) {
            lock.withLock { self.converter = converter }
        }

        func resetLastBufferAt(_ now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
            lock.withLock { lastBufferAt = now }
        }

        func timeSinceLastBuffer(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> TimeInterval {
            lock.withLock { max(0, now - lastBufferAt) }
        }

        func process(_ buffer: AVAudioPCMBuffer, for recording: Recording) {
            let samples = buffer.floatChannelData?[0], count = Int(buffer.frameLength)
            let sampleRate = buffer.format.sampleRate
            let isLive = live(recording)
            let now = ProcessInfo.processInfo.systemUptime
            let measured = samples.flatMap { count > 0 ? rms($0, count) : nil }
            let (silenceHeard, sendLevel, activeConverter) = lock.withLock { () -> (Bool?, Double?, AVAudioConverter?) in
                lastBufferAt = now
                var silenceHeard: Bool?
                if let measured, sampleRate > 0 {
                    let seconds = Double(count) / sampleRate
                    if measured >= SilenceWatch.speechLevel {
                        speechAccum += seconds
                        if speechAccum >= SilenceWatch.minSpeech - 1e-9 { heardSpeech = true }
                    } else {
                        speechAccum = 0
                    }
                    // The watch counts from mic.start's answer on: its one mic.silence cannot go before that.
                    if !silenceSent, watch != nil, isLive, let heard = watch?.add(level: measured, seconds: seconds) {
                        silenceSent = true
                        silenceHeard = heard
                    }
                }
                let sendLevel = levels ? measured.flatMap { limit.allow(at: now) ? $0 : nil } : nil
                return (silenceHeard, sendLevel, converter)
            }
            if let heard = silenceHeard {
                emitSilence(recording, heard: heard)
            }
            if let level = sendLevel {
                if waiting.lock.withLock({ defer { waiting.value = level }; return waiting.value == nil }) {
                    levelWriter.async { [waiting] in
                        guard let level = waiting.lock.withLock({ defer { waiting.value = nil }; return waiting.value }) else { return }
                        Events.emit("mic.level", ["session": recording.id, "rms": level], live: { live(recording) })
                    }
                }
            }
            guard let converter = activeConverter, let input,
                  sampleRate > 0, formatsMatch(buffer.format, converter.inputFormat) else { return }
            let format = converter.outputFormat
            let capacity = AVAudioFrameCount((Double(buffer.frameLength) * format.sampleRate / sampleRate).rounded(.up))
            guard capacity > 0, let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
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

        /// Advances `watch` with silence when tap callbacks stop arriving.
        func tickSilence(_ seconds: TimeInterval, for recording: Recording) {
            guard seconds > 0, live(recording) else { return }
            let emit: Bool? = lock.withLock {
                guard !silenceSent, watch != nil else { return nil }
                guard let heard = watch?.add(level: 0, seconds: seconds) else { return nil }
                silenceSent = true
                return heard
            }
            if let heard = emit {
                emitSilence(recording, heard: heard)
            }
        }

        /// Ends the stream permanently, returning `heard` once if `mic.silence` has not yet been sent.
        func endStream() -> Bool? {
            lock.withLock {
                guard !silenceSent else { return nil }
                silenceSent = true
                if watch != nil { return watch?.endStream() }
                return heardSpeech
            }
        }
    }

    /// A session from mic.start until mic.stop takes it; `starting` is left once mic.start has answered.
    final class Recording: @unchecked Sendable {
        let id: String
        let starting = DispatchGroup()
        let lock = NSLock()
        let stopCondition = NSCondition()
        /// mic.start's answer is out; its events wait for it (guarded by Mic's lock).
        var answered = false
        /// Set when the input stream dies permanently before mic.start's answer is out (guarded by Mic's lock).
        var pendingSilence: Bool?
        /// Set when the asked input goes before mic.start's answer is out; mic.lost then goes in place of pendingSilence
        /// (guarded by Mic's lock).
        var pendingLost = false
        var running = false
        var startedAt: TimeInterval = 0
        var engine: AVAudioEngine?
        var observer: NSObjectProtocol?
        var stallTimer: DispatchSourceTimer?
        var tone: DispatchSourceTimer?
        var analyzer: SpeechAnalyzer?
        var analyzerFormat: AVAudioFormat?
        var askedDevice: String?
        var feed: Feed?
        var input: AsyncStream<AnalyzerInput>.Continuation?
        var text: Task<String, Never>?

        init(_ id: String) {
            self.id = id
            starting.enter()
        }

        func signalStop() {
            stopCondition.lock()
            stopCondition.broadcast()
            stopCondition.unlock()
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
        let pending: (Recording, Bool?)? = lock.withLock {
            guard let recording = current, recording.id == params["session"] as? String else { return nil }
            recording.answered = true
            recording.feed?.resetLastBufferAt()
            let heard = recording.pendingSilence
            recording.pendingSilence = nil
            if recording.pendingLost {
                recording.pendingLost = false
                return (recording, nil)
            }
            return heard.map { (recording, $0) }
        }
        guard let (recording, heard) = pending else { return }
        if let heard {
            emitSilence(recording, heard: heard)
        } else {
            emitLost(recording)
        }
    }

    private static func emitSilence(_ recording: Recording, heard: Bool) {
        levelWriter.async {
            Events.emit("mic.silence", ["session": recording.id, "heard": heard], live: { live(recording) })
        }
    }

    private static func formatsMatch(_ a: AVAudioFormat, _ b: AVAudioFormat) -> Bool {
        a.sampleRate == b.sampleRate && a.channelCount == b.channelCount &&
            a.commonFormat == b.commonFormat && a.isInterleaved == b.isInterleaved
    }

    private static func live(_ recording: Recording) -> Bool { lock.withLock { current === recording && recording.answered } }

    private static func asrUnavailable(_ why: String, retryable: Bool = false) -> Outcome {
        .failure(code: "asr_unavailable", message: why, retryable: retryable)
    }

    private enum Failure: Error {
        case localeUnsupported, modelMissing, noFormat, noConverter, noDevice, inputRefused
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
                            askedDevice: params["device"] as? String,
                            input: MicInputs.choose(params["device"] as? String, from: inputs))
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
            case Failure.inputRefused:
                return .failure(code: "no_audio_device", message: "the asked audio input did not take the recording")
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

    /// Prepares the transcriber, whose assets only speech.fetch installs, and opens `input`, or the default one when it is
    /// nil.
    private static func begin(_ recording: Recording, locale asked: String, transcribe: Bool, preview: Bool, levels: Bool, watch: SilenceWatch?,
                              askedDevice: String?, input: MicInputs.Input?) async throws -> (locale: String, sampleRate: Int, device: String?) {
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
        if let engine, let input, !input.isDefault, !MicInputs.select(input, on: engine) { throw Failure.inputRefused }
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
        recording.lock.withLock {
            recording.analyzerFormat = analyzerFormat
            recording.askedDevice = askedDevice
        }
        try open(recording) {
            guard let engine else { return (nil, nil, nil, Tone.start(feed, seconds: toneSeconds)) }
            let observer = observeConfigurationChange(of: engine, for: recording)
            do {
                engine.inputNode.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { buffer, _ in feed(buffer) }
                engine.prepare()
                try engine.start()
            } catch {
                NotificationCenter.default.removeObserver(observer)
                engine.inputNode.removeTap(onBus: 0)
                engine.stop()
                throw error
            }
            let stallTimer = watch != nil ? startStallWatch(for: recording) : nil
            return (engine, observer, stallTimer, nil)
        }
        return (locale, Int(inputFormat.sampleRate), input?.id)
    }

    /// Opens the input with `start` and keeps what it opened; a session mic.start no longer waits for opens nothing.
    static func open(_ recording: Recording, _ start: () throws -> (engine: AVAudioEngine?, tone: DispatchSourceTimer?)) throws {
        try open(recording) {
            let (engine, tone) = try start()
            return (engine, nil, nil, tone)
        }
    }

    private static func open(_ recording: Recording,
                             _ start: () throws -> (engine: AVAudioEngine?, observer: NSObjectProtocol?,
                                                    stallTimer: DispatchSourceTimer?, tone: DispatchSourceTimer?)) throws {
        guard isCurrent(recording) else { throw CancellationError() }
        let (engine, observer, stallTimer, tone) = try start()
        recording.lock.withLock {
            recording.engine = engine
            recording.observer = observer
            recording.stallTimer = stallTimer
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
        let feed = Feed(converter: converter, input: input, levels: levels, watch: watch)
        recording.lock.withLock { recording.feed = feed }
        return { buffer in feed.process(buffer, for: recording) }
    }

    private static func observeConfigurationChange(of engine: AVAudioEngine, for recording: Recording) -> NSObjectProtocol {
        NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { [weak engine] _ in
            reconfigureQueue.async {
                guard let engine else { return }
                handleConfigurationChange(for: recording, from: engine)
            }
        }
    }

    private static func startStallWatch(for recording: Recording) -> DispatchSourceTimer {
        let timer = DispatchSource.makeTimerSource(queue: reconfigureQueue)
        timer.schedule(deadline: .now() + stallTick, repeating: stallTick)
        timer.setEventHandler {
            guard isCurrent(recording) else { return }
            let (running, engine, feed) = recording.lock.withLock { (recording.running, recording.engine, recording.feed) }
            guard running, let engine, let feed, live(recording) else { return }
            let gap = feed.timeSinceLastBuffer()
            guard gap >= stallGrace else { return }
            if !engine.isRunning {
                handleConfigurationChange(for: recording, from: engine)
                return
            }
            feed.tickSilence(stallTick, for: recording)
        }
        timer.resume()
        return timer
    }

    private static func handleConfigurationChange(for recording: Recording, from failedEngine: AVAudioEngine) {
        let state = recording.lock.withLock { () -> (NSObjectProtocol?, String?, AVAudioFormat?, Feed?)? in
            guard recording.running, recording.engine === failedEngine else { return nil }
            let oldObserver = recording.observer
            recording.engine = nil
            recording.observer = nil
            return (oldObserver, recording.askedDevice, recording.analyzerFormat, recording.feed)
        }
        guard let (oldObserver, askedDevice, analyzerFormat, feed) = state else { return }
        if let oldObserver { NotificationCenter.default.removeObserver(oldObserver) }
        failedEngine.inputNode.removeTap(onBus: 0)
        failedEngine.stop()
        guard isCurrent(recording), let feed else { return }
        reconfigure(recording) {
            guard let chosen = try MicInputs.reopen(askedDevice, from: MicInputs.list()) else { return nil }
            let newEngine = AVAudioEngine()
            if !chosen.isDefault, !MicInputs.select(chosen, on: newEngine) { throw MicInputs.Gone() }
            let newFormat = newEngine.inputNode.outputFormat(forBus: 0)
            guard newFormat.sampleRate > 0, newFormat.channelCount > 0 else { return nil }
            var newConverter: AVAudioConverter?
            if let analyzerFormat {
                guard let made = AVAudioConverter(from: newFormat, to: analyzerFormat) else { return nil }
                made.primeMethod = .none
                newConverter = made
            }
            feed.setConverter(newConverter)
            let newObserver = observeConfigurationChange(of: newEngine, for: recording)
            do {
                newEngine.inputNode.installTap(onBus: 0, bufferSize: 4096, format: newFormat) { buffer, _ in
                    feed.process(buffer, for: recording)
                }
                newEngine.prepare()
                try newEngine.start()
            } catch {
                NotificationCenter.default.removeObserver(newObserver)
                newEngine.inputNode.removeTap(onBus: 0)
                newEngine.stop()
                throw error
            }
            return (newEngine, newObserver, newConverter)
        }
    }

    /// Rebuilds the capture engine after a hardware configuration change, or ends the silence watch cleanly so callers
    /// never hang waiting for `mic.silence`.
    static func reconfigure(_ recording: Recording, delays: [TimeInterval] = reconfigureDelays,
                            reopen: () throws -> (engine: AVAudioEngine?, observer: NSObjectProtocol?, converter: AVAudioConverter?)?) {
        var lastError: Error?
        for delay in delays {
            if delay > 0 {
                recording.stopCondition.lock()
                if isCurrent(recording) && recording.lock.withLock({ recording.running }) {
                    _ = recording.stopCondition.wait(until: Date().addingTimeInterval(delay))
                }
                recording.stopCondition.unlock()
            }
            guard isCurrent(recording), recording.lock.withLock({ recording.running }) else { return }
            do {
                guard let opened = try reopen() else { continue }
                recording.feed?.setConverter(opened.converter)
                recording.feed?.resetLastBufferAt()
                let kept = isCurrent(recording) && recording.lock.withLock { () -> Bool in
                    guard recording.running else { return false }
                    recording.engine = opened.engine
                    recording.observer = opened.observer
                    return true
                }
                if !kept {
                    stopAudio(opened.engine, opened.observer, nil, nil)
                }
                return
            } catch {
                lastError = error
            }
        }
        guard isCurrent(recording), recording.lock.withLock({ recording.running }) else { return }
        if lastError is MicInputs.Gone {
            FileHandle.standardError.write(Data("ac-helper: the asked microphone is gone; no other input is taken\n".utf8))
            return loseStream(recording)
        }
        if let lastError {
            FileHandle.standardError.write(Data("ac-helper: microphone lost after configuration change: \(lastError)\n".utf8))
        } else {
            FileHandle.standardError.write(Data("ac-helper: microphone lost after configuration change: no input device\n".utf8))
        }
        failStream(recording)
    }

    private static func failStream(_ recording: Recording) {
        guard let feed = recording.lock.withLock({ recording.feed }),
              let heard = feed.endStream() else { return }
        let sendNow = lock.withLock { () -> Bool in
            guard current === recording else { return false }
            if recording.answered { return true }
            recording.pendingSilence = heard
            return false
        }
        if sendNow {
            emitSilence(recording, heard: heard)
        }
    }

    /// Ends the stream for good with mic.lost, and no mic.silence after it.
    private static func loseStream(_ recording: Recording) {
        _ = recording.lock.withLock({ recording.feed })?.endStream()
        let sendNow = lock.withLock { () -> Bool in
            guard current === recording else { return false }
            if recording.answered { return true }
            recording.pendingLost = true
            return false
        }
        if sendNow {
            emitLost(recording)
        }
    }

    private static func emitLost(_ recording: Recording) {
        levelWriter.async {
            Events.emit("mic.lost", ["session": recording.id], live: { live(recording) })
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
        let (engine, observer, stallTimer, tone, analyzer, input) = recording.lock.withLock { () -> (AVAudioEngine?, NSObjectProtocol?, DispatchSourceTimer?, DispatchSourceTimer?, SpeechAnalyzer?, AsyncStream<AnalyzerInput>.Continuation?) in
            defer {
                recording.engine = nil
                recording.observer = nil
                recording.stallTimer = nil
                recording.tone = nil
                recording.analyzer = nil
                recording.input = nil
                recording.running = false
            }
            return (recording.engine, recording.observer, recording.stallTimer, recording.tone, recording.analyzer, recording.input)
        }
        recording.signalStop()
        stopAudio(engine, observer, stallTimer, tone)
        input?.finish()
        if let analyzer { Task.detached { await analyzer.cancelAndFinishNow() } }
    }

    private static func stopAudio(_ engine: AVAudioEngine?, _ observer: NSObjectProtocol?,
                                  _ stallTimer: DispatchSourceTimer?, _ tone: DispatchSourceTimer?) {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        stallTimer?.cancel()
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
        let (engine, observer, stallTimer, tone, analyzer, input, text, startedAt) = recording.lock.withLock {
            defer {
                recording.engine = nil
                recording.observer = nil
                recording.stallTimer = nil
                recording.tone = nil
                recording.analyzer = nil
                recording.input = nil
                recording.text = nil
                recording.running = false
            }
            return (recording.engine, recording.observer, recording.stallTimer, recording.tone, recording.analyzer, recording.input, recording.text, recording.startedAt)
        }
        recording.signalStop()
        stopAudio(engine, observer, stallTimer, tone)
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
