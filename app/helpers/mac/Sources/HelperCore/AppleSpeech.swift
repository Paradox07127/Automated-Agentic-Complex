import AVFoundation
import Foundation
import Speech

/// The system's recognizer: SpeechTranscriber through a SpeechAnalyzer, on the system's own model.
@available(macOS 26, *)
final class AppleSpeech: SpeechRecognizer, @unchecked Sendable {
    static let hearsSpeech = false
    let locale: String
    let format: AVAudioFormat
    private let analyzer: SpeechAnalyzer
    private let stream: AsyncStream<AnalyzerInput>
    private let input: AsyncStream<AnalyzerInput>.Continuation
    private let text: Task<String, Never>

    static func check(_ locale: String) throws(Outcome) {
        if !SpeechTranscriber.isAvailable { throw Mic.asrUnavailable("SpeechTranscriber is not available") }
    }

    init(_ recording: Mic.Recording, _ params: [String: Any]) async throws {
        let asked = params["locale"] as! String, preview = flag(params, "live_preview")
        guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: asked)) else {
            throw Outcome.failure(code: "locale_unsupported", message: "SpeechTranscriber has no locale like \(asked)")
        }
        // Faster hypotheses are only appropriate for editable dictation, never auto-sent chat; the silence needs them as they change.
        let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [],
                                            reportingOptions: preview ? [.volatileResults, .fastResults] : SilenceWatch(params) != nil ? [.volatileResults] : [],
                                            attributeOptions: [])
        guard await AssetInventory.status(forModules: [transcriber]) == .installed else {
            throw Outcome.failure(code: "model_missing", message: "the speech assets are not installed; speech.fetch installs them")
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
            throw Mic.asrUnavailable("the analyzer takes no audio format")
        }
        self.locale = locale.identifier(.bcp47)
        self.format = format
        analyzer = SpeechAnalyzer(modules: [transcriber])
        try await analyzer.prepareToAnalyze(in: format)
        (stream, input) = AsyncStream.makeStream(of: AnalyzerInput.self)
        text = Task {
            // The final pieces; the volatile one after them, when asked for, gives way to the next result.
            var final = "", last = ""
            do {
                for try await result in transcriber.results {
                    let sofar = final + String(result.text.characters)
                    if result.isFinal { final = sofar }
                    let words = sofar.trimmingCharacters(in: .whitespacesAndNewlines)
                    if words != last {
                        last = words
                        if !words.isEmpty { recording.lock.withLock { recording.feed }?.words() }
                    }
                    if preview { Events.emit("speech.partial", ["session": recording.id, "text": sofar], live: { Mic.live(recording) }) }
                }
            } catch is CancellationError {
            } catch {
                // The transcript so far still answers; the cut is only visible here.
                logError("speech recognition ended early: \(error)")
            }
            return final
        }
    }

    func start() async throws { try await analyzer.start(inputSequence: stream) }

    func take(_ buffer: AVAudioPCMBuffer) { input.yield(AnalyzerInput(buffer: buffer)) }

    func stalled(_ seconds: TimeInterval) {}

    func finish() async -> String {
        input.finish()
        try? await analyzer.finalizeAndFinishThroughEndOfInput()
        return await text.value
    }

    func cancel() {
        input.finish()
        Task.detached { [analyzer] in await analyzer.cancelAndFinishNow() }
    }
}

/// `speech.model` and `speech.fetch`: the system's speech assets of the locale's SpeechTranscriber, which mic.start needs.
/// The system decides their size, so `bytes` is null.
@available(macOS 26, *)
extension AppleSpeech {
    /// Under speech.fetch's timeout_ms.
    private static let fetchSeconds: TimeInterval = 1790

    /// One speech.fetch until it answers; its speech.download goes only while it is open.
    private final class Answering: @unchecked Sendable {
        private let lock = NSLock()
        private var open = true

        var isOpen: Bool { lock.withLock { open } }
        func end() { lock.withLock { open = false } }
    }

    private static func transcriber(_ asked: String) async -> SpeechTranscriber? {
        guard SpeechTranscriber.isAvailable,
              let supported = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: asked)) else { return nil }
        return SpeechTranscriber(locale: supported, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
    }

    static func model(_ params: [String: Any], _ cancelled: @escaping () -> Bool) throws(Outcome) -> Outcome {
        let asked = params["locale"] as! String
        let got = waitFor(8, cancelled: cancelled) { () async -> AssetInventory.Status in
            guard let transcriber = await transcriber(asked) else { return .unsupported }
            return await AssetInventory.status(forModules: [transcriber])
        }
        guard case let .success(status)? = got else {
            throw cancelled() ? .cancelled
                : .failure(code: "timeout", message: "the speech assets' status did not come within 8 s", retryable: true)
        }
        let state = switch status {
        case .installed: "ready"
        case .supported, .downloading: "missing"
        default: "unsupported"
        }
        return .success(["state": state, "bytes": NSNull(), "source": "apple"])
    }

    static func fetch(_ params: [String: Any]) throws(Outcome) -> Outcome {
        let session = params["session"] as! String, asked = params["locale"] as! String
        let fetch = Answering()
        defer { fetch.end() }
        let got = waitFor(fetchSeconds) { () async throws -> Bool in
            guard let transcriber = await transcriber(asked) else { return false }
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                let reader = Task {
                    while !Task.isCancelled {
                        let p = request.progress
                        Events.emit("speech.download", ["session": session, "fraction": min(1, max(0, p.fractionCompleted)),
                                                        "completed": max(0, Int(p.completedUnitCount)), "total": max(0, Int(p.totalUnitCount))],
                                    live: { fetch.isOpen })
                        try? await Task.sleep(for: .milliseconds(250), tolerance: .milliseconds(10))
                    }
                }
                defer { reader.cancel() }
                try await request.downloadAndInstall()
            }
            return true
        }
        switch got {
        case nil: throw .failure(code: "timeout", message: "the speech assets did not install within \(Int(fetchSeconds)) s", retryable: true)
        case .success(false)?: throw .failure(code: "locale_unsupported", message: "SpeechTranscriber has no locale like \(asked)")
        case let .failure(error)?: throw .failure(code: "download_failed", message: "the speech assets did not install: \(error)", retryable: true)
        case .success(true)?: return .success(["session": session])
        }
    }
}
