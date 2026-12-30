import AVFoundation
import CryptoKit
import CSherpa
import Foundation

/// SenseVoice-Small int8 through sherpa-onnx, on the CPU: the Windows helper's recognizer with its rules (ops_voice.cpp).
/// agentd downloads its model.
final class SenseVoice: SpeechRecognizer, @unchecked Sendable {
    static let hearsSpeech = true
    private static let locales = ["zh": "zh-CN", "en": "en-US", "ja": "ja-JP", "ko": "ko-KR", "yue": "yue-HK"]
    /// The voice activity detector gets the new audio this often.
    private static let vadInterval = DispatchTimeInterval.milliseconds(200)
    private static let partialInterval: TimeInterval = 0.6

    let locale: String
    let format = AVAudioFormat(standardFormatWithSampleRate: Double(kSampleRate), channels: 1)!
    private let recording: Mic.Recording
    private let preview: Bool
    /// mic.start's end_silence_ms and no_speech_ms in samples.
    private let endSilence, noSpeech: Int?
    private let lock = NSLock()
    /// What was taken since the detector last got audio, under `lock`.
    private var samples: [Float] = []
    /// All below is its own.
    private let queue = DispatchQueue(label: "ac-helper.speech")
    private let segments: Segments
    private let timer: DispatchSourceTimer
    /// speech.started and mic.silence went out.
    private var started = false, silenceSent = false
    private var said = ""
    private var decodedAt = -TimeInterval.infinity

    static func check(_ locale: String) throws(Outcome) {
        if match(locale) == nil { throw .failure(code: "locale_unsupported", message: "SenseVoice has no language like \(locale)") }
        if Sherpa.loaded == nil { throw Mic.asrUnavailable("the sherpa-onnx libraries are missing or do not load") }
        if !Model.missing.isEmpty { throw .failure(code: "model_missing", message: "the model is not downloaded") }
    }

    static func model(_ params: [String: Any], _ cancelled: @escaping () -> Bool) throws(Outcome) -> Outcome {
        let covered = match(params["locale"] as! String) != nil, missing = Model.missing.reduce(0) { $0 + $1.bytes }
        return .success(["state": !covered ? "unsupported" : missing > 0 ? "missing" : "ready",
                         "bytes": covered && missing > 0 ? missing : NSNull(), "source": "huggingface.co, hf-mirror.com"])
    }

    private static func match(_ asked: String) -> String? {
        locales[asked.prefix { $0 != "-" && $0 != "_" }.lowercased()]
    }

    convenience init(_ recording: Mic.Recording, _ params: [String: Any]) async throws {
        let model = Model.load(), vad = model.flatMap { sherpa_vad(&$0.api, Sherpa.folder + "/silero_vad.onnx") }
        guard let model, let vad else {
            if Model.dropDamaged() { throw Outcome.failure(code: "model_missing", message: "a damaged model file is deleted") }
            throw Mic.asrUnavailable("sherpa-onnx could not load the \(model == nil ? "SenseVoice" : "Silero VAD") model")
        }
        self.init(recording, params, model, vad)
    }

    init(_ recording: Mic.Recording, _ params: [String: Any], _ model: Model, _ vad: OpaquePointer) {
        self.recording = recording
        locale = Self.match(params["locale"] as! String)!
        preview = flag(params, "live_preview")
        (endSilence, noSpeech) = (Self.samples(params["end_silence_ms"]), Self.samples(params["no_speech_ms"]))
        segments = Segments(model, vad)
        timer = DispatchSource.makeTimerSource(queue: queue)
        timer.setEventHandler { [weak self] in self?.hear() }
        // Active though `start` may never come: Dispatch ends the process when a source goes before it was activated.
        timer.activate()
    }

    private static func samples(_ milliseconds: Any?) -> Int? { JSON.int(milliseconds).map { $0 * Int(kSampleRate) / 1000 } }

    func start() { timer.schedule(deadline: .now(), repeating: Self.vadInterval) }

    func take(_ buffer: AVAudioPCMBuffer) {
        let taken = UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength))
        lock.withLock { samples += taken }
    }

    func stalled(_ seconds: TimeInterval) {
        lock.withLock { samples += repeatElement(0, count: Int(seconds * format.sampleRate)) }
    }

    /// The voice activity and, with live_preview, the last part decoded again for a partial: SenseVoice does not stream.
    private func hear() {
        guard Mic.live(recording) else { return }
        let (audio, until) = lock.withLock { () -> ([Float], TimeInterval) in
            defer { samples = [] }
            return (samples, Date().timeIntervalSince1970)
        }
        guard !audio.isEmpty else { return }
        segments.feed(audio)
        if segments.heard, !started {
            started = true
            Mic.emit("speech.started", ["began_at": until - Double(segments.fed - segments.began) / format.sampleRate], of: recording)
        }
        if !silenceSent, segments.heard ? segments.quiet >= endSilence ?? .max : segments.fed >= noSpeech ?? .max {
            silenceSent = true
            Mic.emit("mic.silence", ["heard": segments.heard], of: recording)
        }
        let now = ProcessInfo.processInfo.systemUptime
        guard preview, now - decodedAt >= Self.partialInterval else { return }
        decodedAt = now
        let text = segments.partial()
        guard text != said else { return }
        said = text
        Mic.emit("speech.partial", ["text": text], of: recording)
    }

    func finish() async -> String {
        timer.cancel()
        return await withCheckedContinuation { answer in
            queue.async { [self] in
                segments.feed(lock.withLock { samples })
                answer.resume(returning: segments.close())
            }
        }
    }

    func cancel() { timer.cancel() }
}

extension Sherpa {
    /// The libraries and the voice activity model: beside a built helper, in the app's Resources (third_party.sh).
    static let folder = Bundle.main.resourceURL!.path + "/speech"
    /// Nil when the libraries are missing or do not load.
    static let loaded: Sherpa? = {
        var api = Sherpa()
        return sherpa_load(folder + "/libsherpa-onnx-c-api.dylib", &api) ? api : nil
    }()
}

/// The loaded recognizer; each recording's Segments holds it too.
final class Model {
    /// SenseVoice-Small int8 (FunASR's model licence, see NOTICE); agentd's recognizer_manifest.json holds the same sizes and sha256.
    private static let files: [(name: String, bytes: Int, sha256: String)] = [
        ("model.int8.onnx", 239233841, "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51"),
        ("tokens.txt", 315894, "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"),
    ]
    /// Where agentd downloads it. The shell and the replay name it in AC_HELPER_MODELS_DIR; without that, the installed app's.
    private static let folder = URL(fileURLWithPath: ProcessInfo.processInfo.environment["AC_HELPER_MODELS_DIR"]
        ?? NSHomeDirectory() + "/Library/Application Support/AgenticComplex/voice-models")
        .appendingPathComponent("sensevoice-" + files[0].sha256.prefix(8))
    private static let idle: TimeInterval = 10 * 60

    /// Held while a recognizer loads, decodes and goes.
    private static let lock = NSLock()
    private static var current: Model?
    /// When it was last asked for or seen in use.
    private static var usedAt: TimeInterval = 0

    var api: Sherpa
    private let recognizer: OpaquePointer

    init(_ api: Sherpa, _ recognizer: OpaquePointer) {
        self.api = api
        self.recognizer = recognizer
    }

    deinit { api.destroy_recognizer(recognizer) }

    /// agentd checks size and sha256 before a file gets its name.
    static var missing: [(name: String, bytes: Int, sha256: String)] {
        files.filter { !FileManager.default.fileExists(atPath: folder.appendingPathComponent($0.name).path) }
    }

    static func load() -> Model? {
        lock.withLock {
            usedAt = ProcessInfo.processInfo.systemUptime
            if let current { return current }
            let threads = Int32(min(max(ProcessInfo.processInfo.activeProcessorCount / 2, 1), 4))
            guard var api = Sherpa.loaded, let made = sherpa_recognizer(&api, folder.appendingPathComponent(files[0].name).path,
                                                                        folder.appendingPathComponent(files[1].name).path, threads) else { return nil }
            current = Model(api, made)
            releaseWhenIdle()
            return current
        }
    }

    private static func releaseWhenIdle() {
        DispatchQueue.global().asyncAfter(deadline: .now() + idle / 10) {
            lock.withLock {
                let now = ProcessInfo.processInfo.systemUptime
                if !isKnownUniquelyReferenced(&current) { usedAt = now }
                if now - usedAt < idle { releaseWhenIdle() } else { current = nil }
            }
        }
    }

    /// So that agentd gets them again.
    static func dropDamaged() -> Bool {
        files.map { file in
            let path = folder.appendingPathComponent(file.name)
            guard let data = try? Data(contentsOf: path, options: .alwaysMapped),
                  SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() != file.sha256 else { return false }
            return (try? FileManager.default.removeItem(at: path)) != nil
        }.contains(true)
    }

    func transcribe(_ samples: UnsafeBufferPointer<Float>) -> String {
        Self.lock.withLock {
            guard !samples.isEmpty, let stream = api.create_stream(recognizer) else { return "" }
            defer { api.destroy_stream(stream) }
            api.accept(stream, kSampleRate, samples.baseAddress, Int32(samples.count))
            api.decode(recognizer, stream)
            guard let result = api.result(stream) else { return "" }
            defer { api.destroy_result(result) }
            return result.pointee.text.map { String(cString: $0) } ?? ""
        }
    }
}

/// The recording in parts, cut in the pauses the voice activity detector finds. Each part is decoded once; the last one again for a partial.
private final class Segments {
    /// Where speech starts before the detector reports it: sherpa-onnx's start, two windows and the shortest speech back.
    private static let lead = 2 * Int(kVadWindow) + Int(kMinSpeechSeconds * Float(kSampleRate))
    /// A part reaches this far into the silence around its speech: the detector takes softly spoken words for silence.
    private static let margin = Int(kMarginSeconds * Float(kSampleRate))
    private let model: Model
    private let vad: OpaquePointer
    /// In samples: all taken; where the speech heard first starts; the silence since the speech heard last, 0 while speech goes on.
    private(set) var fed = 0, began = 0, quiet = 0
    private(set) var heard = false
    private var speaking = false
    /// Where the speech heard last ended.
    private var ended = 0
    /// The audio from the last part's start on.
    private var audio: [Float] = []
    /// The texts of the parts before it, and its own as decoded last.
    private var kept = "", last = ""
    /// The last part's speech has ended and `last` holds it.
    private var settled = true

    init(_ model: Model, _ vad: OpaquePointer) {
        self.model = model
        self.vad = vad
    }

    deinit { model.api.destroy_vad(vad) }

    /// One window at a time: the detector takes a whole chunk as speech when any window of it is.
    func feed(_ samples: [Float]) {
        for at in stride(from: 0, to: samples.count, by: Int(kVadWindow)) {
            let window = samples[at..<min(at + Int(kVadWindow), samples.count)], was = speaking
            window.withUnsafeBufferPointer { model.api.vad_accept(vad, $0.baseAddress, Int32($0.count)) }
            fed += window.count
            audio += window
            speaking = model.api.vad_detected(vad) != 0
            // The detector ends speech kMinSilenceSeconds into the silence after it.
            quiet = speaking ? 0 : was ? Int(kMinSilenceSeconds * Float(kSampleRate)) : heard ? quiet + window.count : 0
            readEnd()
            if speaking, !was { cut(before: max(fed - Self.lead, ended)) }
            if !heard { drop(before: fed - Self.lead - Self.margin) }
        }
    }

    func partial() -> String {
        if speaking || !settled {
            settled = !speaking
            last = decode(until: fed)
        }
        return Self.join(kept, last)
    }

    func close() -> String {
        !heard ? "" : Self.join(kept, decode(until: speaking ? fed : min(fed, ended + Self.margin)))
    }

    /// Speech starts at `start`: the part before it is cut off halfway through the pause.
    private func cut(before start: Int) {
        var from = start - Self.margin
        if heard {
            let middle = (ended + start) / 2
            kept = Self.join(kept, decode(until: min(middle, ended + Self.margin)))
            from = max(middle, from)
        } else {
            heard = true
            began = max(start, 0)
        }
        drop(before: from)
        settled = false
    }

    private func drop(before sample: Int) {
        let first = fed - audio.count
        if sample > first { audio.removeFirst(sample - first) }
    }

    private func decode(until sample: Int) -> String {
        audio.withUnsafeBufferPointer { model.transcribe(UnsafeBufferPointer(rebasing: $0[..<(sample - (fed - $0.count))])) }
    }

    private func readEnd() {
        while model.api.vad_empty(vad) == 0 {
            if let segment = model.api.vad_front(vad) {
                ended = Int(segment.pointee.start) + Int(segment.pointee.n)
                model.api.destroy_segment(segment)
            }
            model.api.vad_pop(vad)
        }
    }

    /// The parts' texts follow each other as SenseVoice writes them, with a space only where Latin text meets Latin.
    private static func join(_ text: String, _ more: String) -> String {
        guard let last = text.last, let first = more.first, last.isASCII, last != " ", first.isASCII, first.isLetter || first.isNumber else {
            return text + more
        }
        return text + " " + more
    }
}
