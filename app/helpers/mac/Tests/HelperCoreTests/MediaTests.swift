// OCR of a drawn image, and what ends a recording: silence, a lost input, a cancel. No microphone is opened.
import AVFoundation
import CoreGraphics
import CoreText
import CSherpa
@testable import HelperCore
import XCTest

final class MediaTests: XCTestCase {
    private func buffer(_ frames: AVAudioFrameCount, level: Float, _ format: AVAudioFormat) throws -> AVAudioPCMBuffer {
        let made = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
        made.frameLength = frames
        for k in 0..<Int(frames) { made.floatChannelData![0][k] = level }
        return made
    }

    func testRecognizeReadsTextDrawnIntoAnImage() throws {
        let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        let context = try XCTUnwrap(CGContext(data: nil, width: 480, height: 96, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: 480, height: 96))
        let font = CTFontCreateWithName("Helvetica" as CFString, 48, nil)
        let text = NSAttributedString(string: "你好世界 42", attributes: [
            NSAttributedString.Key(kCTFontAttributeName as String): font,
            NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(red: 0, green: 0, blue: 0, alpha: 1)])
        context.textPosition = CGPoint(x: 24, y: 30)
        CTLineDraw(CTLineCreateWithAttributedString(text), context)
        let png = try XCTUnwrap(Capture.encode(try XCTUnwrap(context.makeImage()), jpeg: false, maxLongSide: nil))
        let outcome = try OCR.recognize(["image": ["format": "png", "width": 480, "height": 96, "data": png.data.base64EncodedString()]])
        guard case let .success(result) = outcome else { return XCTFail("\(outcome)") }
        XCTAssertEqual(result["text"] as? String, "你好世界 42")
        let bounds = try XCTUnwrap((result["lines"] as? [[String: Any]])?.first?["bounds"] as? [String: Double])
        XCTAssertTrue(bounds["x"]! > 0 && bounds["y"]! > 0.2 && bounds["y"]! + bounds["height"]! < 0.9, "\(bounds)")
    }

    /// Asked for the microphone, status asks no browser and no Terminal, one of which may hang.
    func testStatusReadsOnlyTheGrantsAskedFor() {
        XCTAssertEqual(Permissions.status(["kinds": ["microphone"]]).successResult?.keys.sorted(), ["microphone"])
    }

    /// The audio thread never waits for stdout: a level goes out from elsewhere while the main process is not reading.
    func testTheTapDoesNotWaitForStdout() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-tap"))
        defer { Mic.release(recording) }
        Mic.answered(["session": "v-tap"])
        let stdout = DispatchSemaphore(value: 0)
        let written = expectation(description: "mic.level")
        Events.connect { name, _, live in
            if name == "mic.level", live() { written.fulfill() }
            stdout.wait()
        }
        defer {
            Events.connect { _, _, _ in }
            for _ in 0..<4 { stdout.signal() }
        }
        let buffer = try buffer(800, level: 0.25, Tone.format)
        let feed = Mic.feeder(recording, levels: true)
        let fed = expectation(description: "fed")
        DispatchQueue.global().async {
            feed(buffer)
            fed.fulfill()
        }
        wait(for: [fed], timeout: 1)
        wait(for: [written], timeout: 1)
    }

    /// speech.started tells of speech once, also of speech from before mic.start's answer.
    func testTheFirstSpeechIsToldOnce() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-speech"))
        defer { Mic.release(recording) }
        let got = Recorder(), sent = expectation(description: "speech.started")
        Events.connect { name, data, live in
            guard name == "speech.started", live() else { return }
            got.add("\(data["session"]!)")
            XCTAssertLessThan(data["began_at"] as? Double ?? .infinity, Date().timeIntervalSince1970)
            sent.fulfill()
        }
        defer { Events.connect { _, _, _ in } }
        let feed = Mic.feeder(recording, levels: false)
        let loud = try buffer(1600, level: 0.25, Tone.format), quiet = try buffer(1600, level: 0, Tone.format)
        for _ in 0..<4 { feed(loud) }
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertEqual(got.names, [], "nothing goes out before mic.start answers")
        Mic.answered(["session": "v-speech"])
        feed(quiet)
        for _ in 0..<4 { feed(loud) }
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertEqual(got.names, [], "a sound without words is no speech")
        try XCTUnwrap(recording.feed).words()
        for _ in 0..<4 { feed(loud) }
        wait(for: [sent], timeout: 1)
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertEqual(got.names, ["v-speech"])
    }

    /// end_silence_ms counts once speech lasted the shortest speech; no_speech_ms only while none did; one answer only.
    func testSilenceEndsAfterSpeechOrWithoutAny() {
        var watch = SilenceWatch(endSilence: 0.8, noSpeech: 8)
        XCTAssertNil(watch.add(level: 0, seconds: 2), "silence before any speech")
        XCTAssertNil(watch.add(level: 0.2, seconds: 0.1), "a click is no speech")
        XCTAssertNil(watch.add(level: 0, seconds: 0.9))
        XCTAssertNil(watch.add(level: 0.2, seconds: 0.3))
        XCTAssertNil(watch.add(level: 0.005, seconds: 0.5), "a pause")
        XCTAssertNil(watch.add(level: 0.05, seconds: 0.1))
        XCTAssertNil(watch.add(level: 0, seconds: 0.7))
        XCTAssertEqual(watch.add(level: 0, seconds: 0.1), true)
        XCTAssertNil(watch.add(level: 0, seconds: 5), "it answers once")

        var quiet = SilenceWatch(endSilence: 0.8, noSpeech: 8)
        XCTAssertNil(quiet.add(level: 0.004, seconds: 7.9))
        XCTAssertEqual(quiet.add(level: 0.004, seconds: 0.1), false)
        XCTAssertNil(quiet.add(level: 0.3, seconds: 1))
    }

    /// A voice too quiet for the level is speech by its words; in a loud room the words that stay the same end the take.
    func testWordsCountAsSpeechAndEndTheTakeWhenTheyRest() {
        for level in [0.004, 0.2] {
            var watch = SilenceWatch(endSilence: 0.8, noSpeech: 8)
            for _ in 0..<10 {
                watch.words()
                XCTAssertNil(watch.add(level: level, seconds: 1), "still speaking at \(level)")
            }
            XCTAssertEqual(watch.add(level: level, seconds: 0.5), true)
        }
    }

    /// Hot-swapping the audio input format swaps the converter and keeps silence state and the recognizer's input across the transition.
    func testReconfigureRebuildsConverterAndPreservesSilenceWatch() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-hotswap", echoCancel: true))
        defer { Mic.release(recording) }
        try Mic.open(recording) { Mic.Audio() }
        Mic.answered(["session": "v-hotswap"])
        let sent = expectation(description: "mic.silence")
        let got = Recorder()
        Events.connect { name, data, live in
            guard name == "mic.silence", live() else { return }
            got.add("\(data["session"]!) \(data["heard"]!)")
            sent.fulfill()
        }
        defer { Events.connect { _, _, _ in } }
        let format48 = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let format16 = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let int16 = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true))
        let received = Recorder()
        let feed = Mic.feeder(recording, transcribe: true, levels: false, watch: SilenceWatch(endSilence: 0.8, noSpeech: 8))
        recording.feed?.connect(int16) { received.add("\(Int($0.format.sampleRate)):\($0.frameLength)") }
        let loud48 = try buffer(4800, level: 0.25, format48)
        for _ in 0..<4 { feed(loud48) }
        Mic.reconfigure(recording, delays: [0]) { Mic.Audio(echoCancelled: true) }
        // Silence on the processed microphone while the other channel is still loud.
        let stereo = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 2, interleaved: true))
        let pair = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: stereo, frameCapacity: 1600))
        pair.frameLength = 1600
        for frame in 0..<1600 {
            pair.floatChannelData![0][2 * frame] = 0
            pair.floatChannelData![0][2 * frame + 1] = 0.25
        }
        let quiet16 = try XCTUnwrap(Mic.voiceChannel(pair, format16))
        for _ in 0..<9 { feed(quiet16) }
        wait(for: [sent], timeout: 2)
        XCTAssertEqual(got.names, ["v-hotswap true"])
        XCTAssertEqual(received.names.count, 13)
        XCTAssertTrue(received.names.allSatisfy { $0 == "16000:1600" }, "\(received.names)")
    }

    func testEchoChangesFollowTheStartAnswerAndOnlyWhenTheStateChanges() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-echo", echoCancel: true))
        defer { Mic.release(recording) }
        try Mic.open(recording) { Mic.Audio() }
        let got = Recorder(), sent = expectation(description: "mic.echo")
        sent.expectedFulfillmentCount = 2
        Events.connect { name, data, live in
            guard name == "mic.echo" else { return }
            XCTAssertTrue(live())
            got.add("\(data["session"]!) \(data["echo_cancelled"]!)")
            sent.fulfill()
        }
        defer { Events.connect { _, _, _ in } }
        Mic.reconfigure(recording, delays: [0]) { Mic.Audio(echoCancelled: true) }
        Mic.answered(["session": "v-echo"])
        Mic.reconfigure(recording, delays: [0]) { Mic.Audio(echoCancelled: true) }
        Mic.reconfigure(recording, delays: [0]) { Mic.Audio() }
        wait(for: [sent], timeout: 1)
        XCTAssertEqual(got.names, ["v-echo true", "v-echo false"])
    }

    /// What the input heard while the recognizer was prepared reaches it first, in order.
    func testAudioFromBeforeTheRecognizerReachesItFirst() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-first"))
        defer { Mic.release(recording) }
        let format = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true))
        var frames: [AVAudioFrameCount] = []
        let feed = Mic.feeder(recording, transcribe: true, levels: false)
        for frames in [1600, 800] as [AVAudioFrameCount] { feed(try buffer(frames, level: 0.25, Tone.format)) }
        recording.feed?.connect(format) { frames.append($0.frameLength) }
        feed(try buffer(400, level: 0.25, Tone.format))
        XCTAssertEqual(frames, [1600, 800, 400])
    }

    /// What is said between a release and the recognizer being ready is not in the user's words.
    func testAPausedSessionKeepsNothing() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-paused"))
        defer { Mic.release(recording) }
        let format = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true))
        var frames: [AVAudioFrameCount] = []
        let feed = Mic.feeder(recording, transcribe: true, levels: false)
        feed(try buffer(1600, level: 0.25, Tone.format))
        _ = Mic.pause(["session": "v-paused", "on": true])
        feed(try buffer(800, level: 0.25, Tone.format))
        recording.feed?.connect(format) { frames.append($0.frameLength) }
        _ = Mic.pause(["session": "v-paused", "on": false])
        feed(try buffer(400, level: 0.25, Tone.format))
        XCTAssertEqual(frames, [1600, 400])
    }

    /// A take that ended keeps nothing of its recognizer, which holds the take and hundreds of megabytes of model.
    func testAStoppedTakeLetsItsRecognizerGo() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-freed"))
        try Mic.open(recording) { Mic.Audio() }
        _ = Mic.feeder(recording, transcribe: true, levels: false)
        weak var held: Recorder?
        do {
            let recognizer = Recorder()
            held = recognizer
            recording.feed?.connect(Tone.format) { _ in recognizer.add("audio") }
        }
        recording.starting.leave()
        XCTAssertNotNil(held)
        _ = try Mic.stop(["session": "v-freed"])
        XCTAssertNil(held)
    }

    /// A lost input, asked for or the default, never ends the recording as ordinary silence, which would send half a sentence.
    private func checkLostInput(selected: Bool, timed: Bool, beforeAnswer: Bool) throws {
        let session = beforeAnswer ? "v-early" : "v-started"
        let recording = try XCTUnwrap(Mic.reserve(session))
        defer { Mic.release(recording) }
        try Mic.open(recording) { Mic.Audio() }
        if !beforeAnswer { Mic.answered(["session": session]) }

        let sent = expectation(description: "mic.lost for \(session)")
        let got = Recorder()
        Events.connect { name, data, live in
            guard name.hasPrefix("mic."), live() else { return }
            got.add("\(name) \(data["session"]!)")
            if name == "mic.lost" { sent.fulfill() }
        }
        defer { Events.connect { _, _, _ in } }
        let feed = Mic.feeder(recording, levels: false,
                              watch: timed ? SilenceWatch(endSilence: 0.8, noSpeech: 8) : nil)
        if !beforeAnswer {
            let loud = try buffer(1600, level: 0.25, Tone.format)
            for _ in 0..<4 { feed(loud) }
        }
        Mic.reconfigure(recording, delays: [0]) {
            if selected { throw MicInputs.Gone() }
            return nil
        }
        if beforeAnswer {
            Thread.sleep(forTimeInterval: 0.1)
            XCTAssertEqual(got.names, [], "nothing goes out before mic.start answers")
            Mic.answered(["session": session])
        }
        wait(for: [sent], timeout: 1)
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertEqual(got.names, ["mic.lost \(session)"])
        XCTAssertTrue(recording.lock.withLock { recording.running }, "mic.stop still closes the session")
    }

    func testALostInputSendsMicLostAndNoSilence() throws {
        try checkLostInput(selected: false, timed: true, beforeAnswer: false)
        try checkLostInput(selected: false, timed: false, beforeAnswer: false)
        try checkLostInput(selected: true, timed: true, beforeAnswer: false)
        try checkLostInput(selected: false, timed: true, beforeAnswer: true)
    }

    /// A reopen takes the input mic.start was asked for and no other; without one asked it follows the default.
    func testReopenKeepsTheAskedInputOrFollowsTheDefault() throws {
        let builtIn = MicInputs.Input(id: "built-in", name: "MacBook Microphone", isDefault: true, object: 1)
        let usb = MicInputs.Input(id: "usb", name: "USB Microphone", isDefault: false, object: 2)
        XCTAssertEqual(try MicInputs.reopen("usb", from: [builtIn, usb]), usb)
        XCTAssertEqual(try MicInputs.reopen(nil, from: [builtIn, usb]), builtIn)
        XCTAssertThrowsError(try MicInputs.reopen("usb", from: [builtIn]), "the asked input is gone") {
            XCTAssertTrue($0 is MicInputs.Gone, "\($0)")
        }
    }

    /// Wall-clock stall ticks advance the silence watch when tap callbacks stop arriving.
    func testStallTickFiresSilenceWhenCallbacksStop() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-stall"))
        defer { Mic.release(recording) }
        try Mic.open(recording) { Mic.Audio() }
        Mic.answered(["session": "v-stall"])
        let sent = expectation(description: "mic.silence on stall")
        let got = Recorder()
        Events.connect { name, data, live in
            guard name == "mic.silence", live() else { return }
            got.add("\(data["session"]!) \(data["heard"]!)")
            sent.fulfill()
        }
        defer { Events.connect { _, _, _ in } }
        let feed = Mic.feeder(recording, levels: false,
                              watch: SilenceWatch(endSilence: 0.8, noSpeech: 8))
        let loud = try buffer(1600, level: 0.25, Tone.format)
        for _ in 0..<4 { feed(loud) }
        recording.lock.withLock { recording.feed }?.tickSilence(0.8, for: recording)
        wait(for: [sent], timeout: 1)
        XCTAssertEqual(got.names, ["v-stall true"])
    }

    /// A mic.start that timed out or was cancelled has released its session; its start task opens no input after that.
    func testAReleasedSessionOpensNoInput() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-late"))
        Mic.release(recording)
        let opened = Recorder()
        XCTAssertThrowsError(try Mic.open(recording) {
            opened.add("input")
            return Mic.Audio()
        })
        XCTAssertEqual(opened.names, [])
        XCTAssertFalse(recording.running)
    }

    /// A mic.start cancelled while its audio still waits for the recognizer closes the input it opened and leaves the
    /// microphone free.
    func testACancelledStartLeavesNothingRecording() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-cancel"))
        defer { Mic.release(recording) }
        try Mic.open(recording) { Mic.Audio(tone: Tone.start(Mic.feeder(recording, transcribe: true, levels: false))) }
        XCTAssertTrue(recording.running)
        XCTAssertFalse(Mic.kept(recording, cancelledRequest))
        XCTAssertFalse(Mic.active, "the session still holds the microphone")
        XCTAssertFalse(recording.lock.withLock { recording.running || recording.audio.tone != nil }, "the input is still open")
        let next = try XCTUnwrap(Mic.reserve("v-after"))
        Mic.release(next)
    }

    /// A stop that gives up on a start whose input has not opened still ends that session: the input must not open later.
    func testAStopBeforeTheInputOpensEndsTheStart() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-slow"))
        defer { Mic.release(recording) }
        recording.starting.leave()
        XCTAssertThrowsError(try Mic.stop(["session": "v-slow"]))
        XCTAssertFalse(Mic.active, "the session still holds the microphone")
        XCTAssertThrowsError(try Mic.open(recording) { Mic.Audio() })
    }

    /// A mic.start cancelled while SenseVoice loads lets go of a recognizer that never started, without ending the helper.
    func testARecognizerThatNeverStartedGoesQuietly() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-unstarted"))
        defer { Mic.release(recording) }
        var api = Sherpa()
        api.destroy_recognizer = { _ in }
        api.destroy_vad = { _ in }
        weak var held: SenseVoice?
        do {
            let handle = try XCTUnwrap(OpaquePointer(bitPattern: 1))
            let recognizer = SenseVoice(recording, ["locale": "zh-CN"], Model(api, handle), handle)
            held = recognizer
            recognizer.cancel()
        }
        XCTAssertNil(held)
    }
}
