import Accelerate
import AudioToolbox
import AVFoundation
import CoreAudio
import Foundation

/// mic.start's `end_silence_ms` and `no_speech_ms` over the input's buffers by their level: a buffer at `speechLevel` or
/// louder is speech, and speech is heard once it has lasted `minSpeech` without a quieter buffer, or once it gave words.
struct SilenceWatch {
    /// −40 dBFS RMS.
    private static let speechLevel = 0.01
    /// The Windows helper's voice activity detector's shortest speech.
    private static let minSpeech: TimeInterval = 0.25
    /// Words that stay the same this long, or for a longer `endSilence`, end a take whose level never falls or never rose.
    private static let wordsRest: TimeInterval = 1.5
    private let endSilence: TimeInterval?
    private let noSpeech: TimeInterval?
    private var elapsed: TimeInterval = 0
    private var speech: TimeInterval = 0
    private var quiet: TimeInterval = 0
    private var heard = false
    /// Since the words last changed; nil before any.
    private var unchanged: TimeInterval?
    /// Speech was heard: words, since a level alone may be a television or the keys.
    var spoken: Bool { unchanged != nil }
    /// `elapsed` when the first speech began; 0 when only its words were heard, which do not tell their start.
    private var began: TimeInterval = 0
    /// Seconds from the first speech's start to the end of the audio added last.
    var sinceBegan: TimeInterval { elapsed - began }
    private var answered = false

    init(endSilence: TimeInterval?, noSpeech: TimeInterval?) {
        self.endSilence = endSilence
        self.noSpeech = noSpeech
    }

    init?(_ params: [String: Any]) {
        let end = JSON.int(params["end_silence_ms"]), none = JSON.int(params["no_speech_ms"])
        guard end != nil || none != nil else { return nil }
        self.init(endSilence: end.map { Double($0) / 1000 }, noSpeech: none.map { Double($0) / 1000 })
    }

    /// The recognizer's text changed and is not blank.
    mutating func words() { unchanged = 0 }

    /// mic.silence's `heard` once one is due; nil before it and ever after.
    mutating func add(level: Double, seconds: TimeInterval) -> Bool? {
        guard !answered else { return nil }
        elapsed += seconds
        unchanged = unchanged.map { $0 + seconds }
        if level >= Self.speechLevel {
            speech += seconds
            quiet = 0
            if !heard, speech >= Self.minSpeech - 1e-9 {
                heard = true
                began = elapsed - speech
            }
        } else {
            speech = 0
            quiet += seconds
        }
        if let endSilence, heard && quiet >= endSilence - 1e-9 || (unchanged ?? 0) >= max(endSilence, Self.wordsRest) - 1e-9 {
            answered = true
            return true
        }
        if !heard, unchanged == nil, let noSpeech, elapsed >= noSpeech - 1e-9 {
            answered = true
            return false
        }
        return nil
    }
}

/// `mic.devices`, `audio.outputs` and mic.start's `device`: the HAL's audio devices by their UID, read without opening one.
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
        .success(["devices": list().map(row)])
    }

    static func outputs(_ params: [String: Any]) -> Outcome {
        .success(["devices": list(kAudioObjectPropertyScopeOutput, default: kAudioHardwarePropertyDefaultOutputDevice).map(row)])
    }

    private static func row(_ device: Input) -> [String: Any] { ["id": device.id, "name": device.name, "default": device.isDefault] }

    /// The devices with streams in `scope`; empty when the HAL does not answer.
    static func list(_ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeInput,
                     default: AudioObjectPropertySelector = kAudioHardwarePropertyDefaultInputDevice) -> [Input] {
        let fallback = HAL.uint32(HAL.system, `default`)
        return (HAL.objects(kAudioHardwarePropertyDevices) ?? []).compactMap { id in
            guard HAL.hasStreams(id, scope) == true, let uid = HAL.string(id, kAudioDevicePropertyDeviceUID), !uid.isEmpty else { return nil }
            return Input(id: uid, name: HAL.string(id, kAudioObjectPropertyName) ?? "", isDefault: id == fallback, object: id)
        }
    }

    static func select(_ input: Input, on engine: AVAudioEngine, bus: AudioUnitElement) -> Bool {
        guard let unit = engine.inputNode.audioUnit else { return false }
        var id = input.object
        return AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, bus, &id,
                                    UInt32(MemoryLayout<AudioObjectID>.size)) == noErr
    }

}

/// What turns a recording's audio into text. The microphone and what it tells about it are `Mic`'s, the same for each.
protocol SpeechRecognizer: AnyObject, Sendable {
    /// It tells speech.started and mic.silence itself; else `Mic` does, by the level and the words it is told of.
    static var hearsSpeech: Bool { get }
    /// Why a recording in `locale` could have no transcript, as far as it is known before the input opens.
    static func check(_ locale: String) throws(Outcome)
    /// `speech.model`.
    static func model(_ params: [String: Any], _ cancelled: @escaping () -> Bool) throws(Outcome) -> Outcome

    /// For mic.start's `params`, with its model loaded; the input records meanwhile.
    init(_ recording: Mic.Recording, _ params: [String: Any]) async throws
    /// mic.start's locale as the recognizer names it.
    var locale: String { get }
    /// What `take` is given.
    var format: AVAudioFormat { get }
    func start() async throws
    /// The recording's next buffer; runs on the audio thread, so nothing is recognized in it.
    func take(_ buffer: AVAudioPCMBuffer)
    /// A recording timed by its silence got no buffer from a running input for `seconds` more.
    func stalled(_ seconds: TimeInterval)
    /// The text of everything taken.
    func finish() async -> String
    func cancel()
}

/// `mic.start`, `mic.pause` and `mic.stop`: an AVAudioEngine input tap feeding a SpeechRecognizer, with each buffer's RMS
/// for `mic.level`.
enum Mic {
    private static let environment = ProcessInfo.processInfo.environment
    /// Every recording's recognizer: Apple's from macOS 26 on, else SenseVoice. AC_HELPER_SPEECH=sensevoice is the replay's switch.
    static let recognizer: any SpeechRecognizer.Type = {
        if #available(macOS 26, *), environment["AC_HELPER_SPEECH"] != "sensevoice" { return AppleSpeech.self }
        return SenseVoice.self
    }()
    /// The replay's switches: the no-grant path, and a WAV or a synthetic tone in place of the microphone.
    private static let deniedForTests = environment["AC_HELPER_MIC_DENIED"] != nil
    private static let wav = environment["AC_HELPER_MIC_WAV"]
    private static let synthetic = wav != nil || environment["AC_HELPER_MIC_SYNTHETIC"] != nil
    /// With the synthetic tone, AC_HELPER_MIC_TONE_SECONDS stops it after that long; silence follows.
    private static let toneSeconds = environment["AC_HELPER_MIC_TONE_SECONDS"].flatMap(Double.init)
    /// At most 20 mic.level a second.
    private static let levelInterval: TimeInterval = 0.05

    private static let lock = NSLock()
    private static var current: Recording?
    /// The session that records nothing now; mic.pause may come before its mic.start reserves it.
    private static var paused: String?
    /// The microphone events in their order.
    private static let writer = DispatchQueue(label: "ac-helper.mic.level")
    private static let reconfigureQueue = DispatchQueue(label: "ac-helper.mic.reconfigure")
    /// Pause before treating missing audio tap callbacks as a stalled stream.
    private static let stallGrace: TimeInterval = 1.5
    private static let stallTick: TimeInterval = 0.25

    /// Mutable tap state shared across configuration changes so silence detection survives a hot-swap.
    final class Feed: @unchecked Sendable {
        private let lock = NSLock()
        private let levels: Bool
        /// What the recognizer takes, from `connect` on.
        private var recognizer: (format: AVAudioFormat, take: (AVAudioPCMBuffer) -> Void)?
        /// The audio from before `connect`, oldest first; nil after it and in a take without a recognizer.
        private var early: [AVAudioPCMBuffer]?
        private var converter: AVAudioConverter?
        private var watch: SilenceWatch
        /// mic.start asked for end_silence_ms or no_speech_ms; else `watch` only tells the first speech.
        private let timed: Bool
        private var lastBufferAt = ProcessInfo.processInfo.systemUptime
        private var lastLevelAt = -TimeInterval.infinity
        /// speech.started went out.
        private var told = false
        private var waiting: Double?

        init(transcribe: Bool, levels: Bool, watch: SilenceWatch?) {
            self.early = transcribe ? [] : nil
            self.levels = levels
            self.watch = watch ?? SilenceWatch(endSilence: nil, noSpeech: nil)
            self.timed = watch != nil
        }

        func restart() { lock.withLock { lastBufferAt = ProcessInfo.processInfo.systemUptime } }

        /// `take` gets the audio so far, then each buffer as it comes, in `format`.
        func connect(_ format: AVAudioFormat, _ take: @escaping (AVAudioPCMBuffer) -> Void) {
            lock.withLock {
                recognizer = (format, take)
                for buffer in early ?? [] { recognize(buffer) }
                early = nil
            }
        }

        var timeSinceLastBuffer: TimeInterval { lock.withLock { ProcessInfo.processInfo.systemUptime - lastBufferAt } }

        /// Each input buffer's RMS for mic.level and `watch`, and the buffer for the recognizer; runs on the audio thread.
        /// The level waits for stdout on `writer`; mic.silence goes out after the levels before it.
        func process(_ buffer: AVAudioPCMBuffer, for recording: Recording) {
            guard !isPaused(recording) else { return restart() }
            let count = Int(buffer.frameLength), sampleRate = buffer.format.sampleRate
            let isLive = live(recording)
            let now = ProcessInfo.processInfo.systemUptime
            let measured = buffer.floatChannelData.flatMap { count > 0 ? rms($0[0], count) : nil }
            let (heard, began, writes) = lock.withLock { () -> (Bool?, TimeInterval?, Bool) in
                lastBufferAt = now
                if early == nil { recognize(buffer) } else { early?.append(buffer) }
                guard let measured, sampleRate > 0 else { return (nil, nil, false) }
                // A timed watch counts from mic.start's answer on: its one mic.silence cannot go before that.
                let heard = isLive || !timed ? watch.add(level: measured, seconds: Double(count) / sampleRate) : nil
                let starts = isLive && watch.spoken && !told
                told = told || starts
                let began = starts ? Date().timeIntervalSince1970 - watch.sinceBegan : nil
                guard levels, now - lastLevelAt >= levelInterval - 1e-9 else { return (heard, began, false) }
                lastLevelAt = now
                defer { waiting = measured }
                return (heard, began, waiting == nil)
            }
            if let began {
                writer.async { Events.emit("speech.started", ["session": recording.id, "began_at": began], live: { live(recording) }) }
            }
            if let heard { emit("mic.silence", ["heard": heard], of: recording) }
            if writes {
                writer.async { [self] in
                    guard let level = lock.withLock({ defer { waiting = nil }; return waiting }) else { return }
                    Events.emit("mic.level", ["session": recording.id, "rms": level], live: { live(recording) })
                }
            }
        }

        /// `buffer` in the recognizer's format to its `take`, under `lock`; another input format, as after a configuration
        /// change, gets a converter of its own.
        private func recognize(_ buffer: AVAudioPCMBuffer) {
            let from = buffer.format
            guard let (format, take) = recognizer, from.sampleRate > 0 else { return }
            // A channel layout of its own does not make it another format.
            let known = converter?.inputFormat
            if known?.sampleRate != from.sampleRate || known?.channelCount != from.channelCount
                || known?.commonFormat != from.commonFormat || known?.isInterleaved != from.isInterleaved {
                converter = AVAudioConverter(from: from, to: format)
                converter?.primeMethod = .none
            }
            let capacity = AVAudioFrameCount((Double(buffer.frameLength) * format.sampleRate / from.sampleRate).rounded(.up))
            guard let converter, capacity > 0, let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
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
            if status != .error, out.frameLength > 0 { take(out) }
        }

        func words() { lock.withLock { watch.words() } }

        func tickSilence(_ seconds: TimeInterval, for recording: Recording) {
            guard live(recording), let heard = lock.withLock({ watch.add(level: 0, seconds: seconds) }) else { return }
            emit("mic.silence", ["heard": heard], of: recording)
        }
    }

    struct Audio {
        var engine: AVAudioEngine?
        var observer: NSObjectProtocol?
        var echoCancelled = false
        var stallTimer: DispatchSourceTimer?
        var tone: DispatchSourceTimer?

        func stop() {
            if let observer { NotificationCenter.default.removeObserver(observer) }
            stallTimer?.cancel()
            engine?.inputNode.removeTap(onBus: 0)
            engine?.stop()
            tone?.cancel()
        }
    }

    /// A session from mic.start until mic.stop takes it; `starting` is left once mic.start has answered.
    final class Recording: @unchecked Sendable {
        let id: String
        let echoCancel: Bool
        let starting = DispatchGroup()
        /// mic.start's answer is out; its events wait for it (guarded by Mic's lock).
        fileprivate var answered = false
        /// The input was lost before mic.start's answer is out (guarded by Mic's lock).
        fileprivate var lost = false
        let lock = NSLock()
        /// Guarded by `lock`, as all below.
        var running = false
        var audio = Audio()
        var reportedEcho = false
        /// mic.start's device; nil while the recording follows the default input, also because the asked one was not there.
        var askedDevice: String?
        var feed: Feed?
        var recognizer: (any SpeechRecognizer)?

        init(_ id: String, echoCancel: Bool) {
            self.id = id
            self.echoCancel = echoCancel
            starting.enter()
        }

        var isRunning: Bool { lock.withLock { running } }
    }

    /// The helper is recording (attention.sample's mic_active is null then).
    static var active: Bool { lock.withLock { current != nil } }

    static func reserve(_ id: String, echoCancel: Bool = false) -> Recording? {
        lock.withLock {
            guard current == nil else { return nil }
            let recording = Recording(id, echoCancel: echoCancel)
            current = recording
            return recording
        }
    }

    static func release(_ recording: Recording) {
        lock.withLock { if current === recording { current = nil } }
    }

    static func isCurrent(_ recording: Recording) -> Bool { lock.withLock { current === recording } }

    private static func isPaused(_ recording: Recording) -> Bool { lock.withLock { paused == recording.id } }

    static func pause(_ params: [String: Any]) -> Outcome {
        let id = params["session"] as! String, on = flag(params, "on")
        lock.withLock {
            if on { paused = id } else if paused == id { paused = nil }
        }
        return .success(["paused": on])
    }

    static func answered(_ params: [String: Any]) {
        let lost = lock.withLock { () -> Recording? in
            guard let recording = current, recording.id == params["session"] as? String else { return nil }
            recording.answered = true
            recording.lock.withLock {
                reportEchoChange(recording)
                return recording.feed
            }?.restart()
            return recording.lost ? recording : nil
        }
        if let lost { emit("mic.lost", of: lost) }
    }

    // A reopen can fall between taking the answer's snapshot and writing it. Both locks are held.
    private static func reportEchoChange(_ recording: Recording) {
        guard recording.answered, recording.reportedEcho != recording.audio.echoCancelled else { return }
        recording.reportedEcho = recording.audio.echoCancelled
        emit("mic.echo", ["echo_cancelled": recording.reportedEcho], of: recording)
    }

    static func emit(_ event: String, _ data: [String: Any] = [:], of recording: Recording) {
        writer.async {
            var data = data
            data["session"] = recording.id
            Events.emit(event, data, live: { live(recording) })
        }
    }

    static func live(_ recording: Recording) -> Bool { lock.withLock { current === recording && recording.answered } }

    static func asrUnavailable(_ why: String, retryable: Bool = false) -> Outcome {
        .failure(code: "asr_unavailable", message: why, retryable: retryable)
    }

    private enum Failure: Error {
        case noFormat, noDevice, inputRefused
    }

    static func start(_ params: [String: Any], _ request: Request) throws(Outcome) -> Outcome {
        let id = params["session"] as! String, asked = params["locale"] as! String
        let transcribe = JSON.bool(params["transcribe"]) ?? true
        guard let recording = reserve(id, echoCancel: flag(params, "echo_cancel")) else {
            throw .failure(code: "mic_busy", message: "another session is recording")
        }
        var started = false
        defer {
            if !started { release(recording) }
            recording.starting.leave()
        }
        if !synthetic {
            // Checked before the engine: opening the input without a grant shows the system prompt.
            guard !deniedForTests, AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
                throw .failure(code: "permission_denied", message: "the helper lacks the Microphone grant")
            }
            guard AVCaptureDevice.default(for: .audio) != nil else {
                throw .failure(code: "no_audio_device", message: "there is no audio input device")
            }
        }
        if transcribe { try recognizer.check(asked) }
        let device = params["device"] as? String
        let input = synthetic ? nil : MicInputs.choose(device, from: MicInputs.list())
        recording.lock.withLock { recording.askedDevice = input?.id == device ? device : nil }
        let got = waitFor(10, cancelled: request.cancelled) {
            try await begin(recording, params, transcribe: transcribe, input: input)
        }
        switch got {
        case nil:
            release(recording)
            teardown(recording)
            throw .failure(code: "timeout", message: "the microphone did not start within 10 s", retryable: true)
        case let .failure(error)?:
            teardown(recording)
            switch error {
            case let outcome as Outcome:
                throw outcome
            case Failure.noDevice:
                throw .failure(code: "no_audio_device", message: "the audio input has no format")
            case Failure.inputRefused:
                throw .failure(code: "no_audio_device", message: "the asked audio input did not take the recording")
            case Failure.noFormat:
                throw asrUnavailable("the recognizer takes no format the input converts to")
            default:
                throw asrUnavailable("starting failed: \(error)", retryable: true)
            }
        case let .success(locale)?:
            guard kept(recording, request) else { throw .cancelled }
            started = true
            let echo = recording.lock.withLock {
                recording.reportedEcho = recording.audio.echoCancelled
                return recording.reportedEcho
            }
            return .success(["session": id, "locale": locale, "device": JSON.optional(input?.id), "echo_cancelled": echo])
        }
    }

    /// mic.start's last step: true when its answer is sure to go, else the start was cancelled and its input is closed.
    static func kept(_ recording: Recording, _ request: Request) -> Bool {
        if request.commit() { return true }
        release(recording)
        teardown(recording)
        return false
    }

    /// Opens `input`, or the default one when it is nil, then prepares the recognizer: the feed keeps the audio until it
    /// takes it.
    private static func begin(_ recording: Recording, _ params: [String: Any], transcribe: Bool, input: MicInputs.Input?) async throws -> String {
        // A start that was cancelled or timed out meanwhile closes what this task opened, also when it then throws.
        defer { if !isCurrent(recording) { teardown(recording) } }
        var inputFormat = Tone.format
        let watch = SilenceWatch(params)
        let feed = feeder(recording, transcribe: transcribe, levels: flag(params, "level_events"),
                          watch: transcribe && recognizer.hearsSpeech ? nil : watch)
        try open(recording) {
            var audio: Audio
            if let wav {
                (audio, inputFormat) = try Tone.play(wav, feed)
            } else if synthetic {
                audio = Audio(tone: Tone.start(feed, seconds: toneSeconds))
            } else {
                (audio, inputFormat) = try startEngine(input, for: recording, feed: feed)
            }
            if watch != nil { audio.stallTimer = startStallWatch(for: recording) }
            return audio
        }
        guard transcribe else { return Locale(identifier: params["locale"] as! String).identifier(.bcp47) }
        let recognizer = try await recognizer.init(recording, params)
        recording.lock.withLock { recording.recognizer = recognizer }
        guard isCurrent(recording) else { throw CancellationError() }
        guard AVAudioConverter(from: inputFormat, to: recognizer.format) != nil else { throw Failure.noFormat }
        try await recognizer.start()
        recording.lock.withLock { recording.feed }?.connect(recognizer.format, recognizer.take)
        return recognizer.locale
    }

    static func open(_ recording: Recording, _ start: () throws -> Audio) throws {
        guard isCurrent(recording) else { throw CancellationError() }
        let audio = try start()
        recording.lock.withLock {
            recording.audio = audio
            recording.running = true
        }
    }

    static func feeder(_ recording: Recording, transcribe: Bool = false, levels: Bool,
                       watch: SilenceWatch? = nil) -> (AVAudioPCMBuffer) -> Void {
        let feed = Feed(transcribe: transcribe, levels: levels, watch: watch)
        recording.lock.withLock { recording.feed = feed }
        return { buffer in feed.process(buffer, for: recording) }
    }

    private static func startEngine(_ input: MicInputs.Input?, for recording: Recording,
                                    feed: @escaping (AVAudioPCMBuffer) -> Void) throws -> (audio: Audio, format: AVAudioFormat) {
        // Enabling voice processing replaces the I/O unit. Retry with a fresh engine on any failure.
        if recording.echoCancel, let opened = try? startEngine(input, for: recording, processing: true, feed: feed) {
            return opened
        }
        return try startEngine(input, for: recording, processing: false, feed: feed)
    }

    private static func startEngine(_ input: MicInputs.Input?, for recording: Recording, processing: Bool,
                                    feed: @escaping (AVAudioPCMBuffer) -> Void) throws -> (audio: Audio, format: AVAudioFormat) {
        let engine = AVAudioEngine()
        if processing {
            try engine.inputNode.setVoiceProcessingEnabled(true)
            engine.inputNode.voiceProcessingOtherAudioDuckingConfiguration =
                .init(enableAdvancedDucking: false, duckingLevel: .min)
        }
        // On the duplex voice unit bus 0 selects the output.
        if let input, !input.isDefault, !MicInputs.select(input, on: engine, bus: processing ? 1 : 0) { throw Failure.inputRefused }
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw Failure.noDevice }
        let mono: AVAudioFormat?
        if processing && format.channelCount > 1 {
            guard format.commonFormat == .pcmFormatFloat32,
                  let voice = AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 1) else { throw Failure.noFormat }
            mono = voice
        } else {
            mono = nil
        }
        let observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { [weak engine] _ in
            reconfigureQueue.async {
                if let engine { handleConfigurationChange(for: recording, from: engine) }
            }
        }
        do {
            engine.inputNode.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in
                guard let mono else { return feed(buffer) }
                if let voice = voiceChannel(buffer, mono) { feed(voice) }
            }
            engine.prepare()
            try engine.start()
            if processing && (!engine.inputNode.isVoiceProcessingEnabled || engine.inputNode.isVoiceProcessingBypassed) {
                throw Failure.inputRefused
            }
        } catch {
            Audio(engine: engine, observer: observer).stop()
            throw error
        }
        return (Audio(engine: engine, observer: observer, echoCancelled: processing), mono ?? format)
    }

    // VoiceProcessingIO puts the processed microphone on channel zero. Mixing the other channels can bring the echo back.
    static func voiceChannel(_ buffer: AVAudioPCMBuffer, _ mono: AVAudioFormat) -> AVAudioPCMBuffer? {
        guard let voice = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buffer.frameLength) else { return nil }
        voice.frameLength = buffer.frameLength
        let input = buffer.floatChannelData![0], output = voice.floatChannelData![0], stride = buffer.stride
        for frame in 0..<Int(buffer.frameLength) { output[frame] = input[frame * stride] }
        return voice
    }

    private static func startStallWatch(for recording: Recording) -> DispatchSourceTimer {
        let timer = DispatchSource.makeTimerSource(queue: reconfigureQueue)
        timer.schedule(deadline: .now() + stallTick, repeating: stallTick)
        timer.setEventHandler {
            let (running, audio, feed, recognizer) = recording.lock.withLock {
                (recording.running, recording.audio, recording.feed, recording.recognizer)
            }
            guard running, let feed, live(recording), feed.timeSinceLastBuffer >= stallGrace else { return }
            if audio.tone != nil || audio.engine?.isRunning == true {
                feed.tickSilence(stallTick, for: recording)
                recognizer?.stalled(stallTick)
            } else if let engine = audio.engine {
                handleConfigurationChange(for: recording, from: engine)
            }
        }
        timer.resume()
        return timer
    }

    private static func handleConfigurationChange(for recording: Recording, from failedEngine: AVAudioEngine) {
        let taken = recording.lock.withLock { () -> (Audio, String?, Feed)? in
            guard recording.running, recording.audio.engine === failedEngine, let feed = recording.feed else { return nil }
            defer { (recording.audio.engine, recording.audio.observer) = (nil, nil) }
            return (Audio(engine: failedEngine, observer: recording.audio.observer), recording.askedDevice, feed)
        }
        guard let (audio, askedDevice, feed) = taken else { return }
        audio.stop()
        reconfigure(recording) {
            guard let chosen = try MicInputs.reopen(askedDevice, from: MicInputs.list()) else { return nil }
            return try startEngine(chosen, for: recording) { feed.process($0, for: recording) }.audio
        }
    }

    /// Rebuilds the capture engine after a hardware configuration change, or tells mic.lost.
    static func reconfigure(_ recording: Recording, delays: [TimeInterval] = [0, 0.15, 0.25], reopen: () throws -> Audio?) {
        let kept = { isCurrent(recording) && recording.isRunning }
        var lastError: Error?
        for delay in delays {
            Thread.sleep(forTimeInterval: delay)
            guard kept() else { return }
            do {
                guard let opened = try reopen() else { continue }
                recording.lock.withLock { recording.feed }?.restart()
                let taken = lock.withLock {
                    current === recording && recording.lock.withLock {
                        guard recording.running else { return false }
                        (recording.audio.engine, recording.audio.observer) = (opened.engine, opened.observer)
                        recording.audio.echoCancelled = opened.echoCancelled
                        reportEchoChange(recording)
                        return true
                    }
                }
                if !taken { opened.stop() }
                return
            } catch {
                lastError = error
            }
        }
        guard kept() else { return }
        logError("microphone lost after configuration change: \(lastError.map { "\($0)" } ?? "no input device")")
        let answered = lock.withLock {
            recording.lost = true
            return recording.answered
        }
        if answered { emit("mic.lost", of: recording) }
    }

    static func rms(_ samples: UnsafePointer<Float>, _ count: Int) -> Double {
        var value: Float = 0
        vDSP_rmsqv(samples, 1, &value, vDSP_Length(count))
        return value.isFinite ? min(1, max(0, Double(value))) : 0
    }

    private static func teardown(_ recording: Recording) { stopInput(recording)?.cancel() }

    private static func stopInput(_ recording: Recording) -> (any SpeechRecognizer)? {
        let (audio, recognizer) = recording.lock.withLock {
            // The feed holds the recognizer too, and that the recording.
            defer { (recording.audio, recording.running, recording.recognizer, recording.feed) = (Audio(), false, nil, nil) }
            return (recording.audio, recording.recognizer)
        }
        audio.stop()
        return recognizer
    }

    static func stop(_ params: [String: Any]) throws(Outcome) -> Outcome {
        let id = params["session"] as! String
        let notRecording = Outcome.failure(code: "not_recording", message: "no session with that id is recording")
        guard let recording = lock.withLock({ current?.id == id ? current : nil }) else { throw notRecording }
        // A mic.start still running finishes first.
        _ = recording.starting.wait(timeout: .now() + 8)
        let taken = lock.withLock { () -> Bool in
            guard current === recording, recording.isRunning else { return false }
            current = nil
            if paused == id { paused = nil }
            return true
        }
        guard taken else { throw notRecording }
        var said = ""
        if let recognizer = stopInput(recording) {
            if flag(params, "discard") {
                recognizer.cancel()
            } else {
                guard case let .success(final)? = waitFor(8, { await recognizer.finish() }) else {
                    recognizer.cancel()
                    throw .failure(code: "timeout", message: "the transcript did not finish within 8 s", retryable: true)
                }
                said = final
            }
        }
        return .success(["session": id, "text": said])
    }
}

/// The replay's microphone, in 50 ms buffers: a 440 Hz tone at amplitude 0.25 (AC_HELPER_MIC_SYNTHETIC), for `seconds` when
/// given and then silence, or a WAV (AC_HELPER_MIC_WAV) and nothing after it.
enum Tone {
    static let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
    static let amplitude: Float = 0.25

    static func start(_ feed: @escaping (AVAudioPCMBuffer) -> Void, seconds: Double? = nil) -> DispatchSourceTimer {
        let frames = AVAudioFrameCount(format.sampleRate / 20)
        let toneFrames = seconds.map { Int($0 * format.sampleRate) } ?? Int.max
        var phase = 0.0, played = 0
        return timer(feed) {
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return nil }
            buffer.frameLength = frames
            let samples = buffer.floatChannelData![0]
            for k in 0..<Int(frames) {
                samples[k] = played < toneFrames ? amplitude * Float(sin(phase)) : 0
                phase += 2 * Double.pi * 440 / format.sampleRate
                played += 1
            }
            return buffer
        }
    }

    static func play(_ wav: String, _ feed: @escaping (AVAudioPCMBuffer) -> Void) throws -> (Mic.Audio, AVAudioFormat) {
        let file = try AVAudioFile(forReading: URL(fileURLWithPath: wav)), format = file.processingFormat
        let playing = timer(feed) {
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(format.sampleRate / 20)),
                  (try? file.read(into: buffer)) != nil, buffer.frameLength > 0 else { return nil }
            return buffer
        }
        return (Mic.Audio(tone: playing), format)
    }

    private static func timer(_ feed: @escaping (AVAudioPCMBuffer) -> Void, _ next: @escaping () -> AVAudioPCMBuffer?) -> DispatchSourceTimer {
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "ac-helper.tone"))
        timer.schedule(deadline: .now(), repeating: .milliseconds(50))
        timer.setEventHandler {
            if let buffer = next() { feed(buffer) }
        }
        timer.resume()
        return timer
    }
}
