// The pure parts of the capture, OCR and voice ops: sizes and encodings, line order, levels, transcripts, combos and the
// one recording session. No screen is captured and no microphone opened.
import AVFoundation
import Carbon.HIToolbox
import CoreGraphics
import CoreText
@testable import HelperCore
import ImageIO
import Speech
import XCTest

final class MediaTests: XCTestCase {
    func testEncodingsKeepTheirFormatAndScaledSize() throws {
        let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        let context = try XCTUnwrap(CGContext(data: nil, width: 40, height: 20, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let image = try XCTUnwrap(context.makeImage())  // transparent everywhere
        let png = try XCTUnwrap(Capture.encode(image, jpeg: false, maxLongSide: 10))
        XCTAssertTrue(png.width == 10 && png.height == 5)
        XCTAssertEqual(Array(png.data.prefix(4)), [0x89, 0x50, 0x4E, 0x47])
        let jpeg = try XCTUnwrap(Capture.encode(image, jpeg: true, maxLongSide: nil))
        XCTAssertTrue(jpeg.width == 40 && jpeg.height == 20)
        XCTAssertEqual(Array(jpeg.data.prefix(2)), [0xFF, 0xD8])
        // Transparent pixels go on white.
        let decoded = try XCTUnwrap(CGImageSourceCreateWithData(jpeg.data as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) })
        let pixels = try XCTUnwrap(CGContext(data: nil, width: 2, height: 2, bitsPerComponent: 8, bytesPerRow: 8, space: space,
                                             bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        pixels.draw(decoded, in: CGRect(x: 0, y: 0, width: 2, height: 2))
        let bytes = UnsafeBufferPointer(start: try XCTUnwrap(pixels.data).assumingMemoryBound(to: UInt8.self), count: 16)
        XCTAssertTrue(bytes.allSatisfy { $0 > 240 })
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
        let outcome = OCR.recognize(["image": ["format": "png", "width": 480, "height": 96, "data": png.data.base64EncodedString()]])
        guard case let .success(result) = outcome else { return XCTFail("\(outcome)") }
        XCTAssertEqual(result["text"] as? String, "你好世界 42")
        XCTAssertEqual(result["languages"] as? [String], OCR.defaultLanguages)
        let bounds = try XCTUnwrap((result["lines"] as? [[String: Any]])?.first?["bounds"] as? [String: Double])
        XCTAssertTrue(bounds["x"]! > 0 && bounds["y"]! > 0.2 && bounds["y"]! + bounds["height"]! < 0.9, "\(bounds)")
    }

    /// The audio thread never waits for stdout: a level goes out from elsewhere while the main process is not reading.
    @available(macOS 26, *)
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
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: Tone.format, frameCapacity: 800))
        buffer.frameLength = 800
        for k in 0..<800 { buffer.floatChannelData![0][k] = 0.25 }
        let feed = Mic.feeder(recording, converter: nil, input: nil, levels: true)
        let fed = expectation(description: "fed")
        DispatchQueue.global().async {
            feed(buffer)
            fed.fulfill()
        }
        wait(for: [fed], timeout: 1)
        wait(for: [written], timeout: 1)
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

        var endOnly = SilenceWatch(endSilence: 0.8, noSpeech: nil)
        XCTAssertNil(endOnly.add(level: 0, seconds: 30))
        XCTAssertNil(SilenceWatch(["end_silence_ms": NSNull()]), "neither asked for")
        XCTAssertNotNil(SilenceWatch(["no_speech_ms": 8000]))

        var heardStream = SilenceWatch(endSilence: 0.8, noSpeech: 8)
        XCTAssertNil(heardStream.add(level: 0.2, seconds: 0.3))
        XCTAssertEqual(heardStream.endStream(), true)
        XCTAssertNil(heardStream.endStream(), "endStream answers once")
        XCTAssertNil(heardStream.add(level: 0, seconds: 5))

        var silentStream = SilenceWatch(endSilence: 0.8, noSpeech: 8)
        XCTAssertEqual(silentStream.endStream(), false)
        XCTAssertNil(silentStream.endStream())
        XCTAssertNil(quiet.endStream(), "already answered")
    }

    /// Hot-swapping the audio input format swaps the converter and keeps silence state and analyzer output across the transition.
    @available(macOS 26, *)
    func testReconfigureRebuildsConverterAndPreservesSilenceWatch() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-hotswap"))
        defer { Mic.release(recording) }
        try Mic.open(recording) { (nil, nil) }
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
        let analyzerFormat = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true))
        let converter48 = try XCTUnwrap(AVAudioConverter(from: format48, to: analyzerFormat))
        converter48.primeMethod = .none
        let converter16 = try XCTUnwrap(AVAudioConverter(from: format16, to: analyzerFormat))
        converter16.primeMethod = .none
        let (stream, continuation) = AsyncStream.makeStream(of: AnalyzerInput.self)
        let received = Recorder()
        let collected = expectation(description: "converted buffers before and after hot-swap")
        let reader = Task {
            for await item in stream {
                received.add("\(Int(item.buffer.format.sampleRate)):\(item.buffer.frameLength)")
            }
            collected.fulfill()
        }
        defer { reader.cancel() }
        let feed = Mic.feeder(recording, converter: converter48, input: continuation, levels: false,
                              watch: SilenceWatch(endSilence: 0.8, noSpeech: 8))
        let loud48 = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format48, frameCapacity: 4800))
        loud48.frameLength = 4800
        for k in 0..<4800 { loud48.floatChannelData![0][k] = 0.25 }
        for _ in 0..<4 { feed(loud48) }
        Mic.reconfigure(recording, delays: [0]) { (nil, nil, converter16) }
        let quiet16 = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format16, frameCapacity: 1600))
        quiet16.frameLength = 1600
        for k in 0..<1600 { quiet16.floatChannelData![0][k] = 0 }
        for _ in 0..<9 { feed(quiet16) }
        continuation.finish()
        wait(for: [sent, collected], timeout: 2)
        XCTAssertEqual(got.names, ["v-hotswap true"])
        XCTAssertEqual(received.names.count, 13)
        XCTAssertTrue(received.names.allSatisfy { $0 == "16000:1600" }, "\(received.names)")
    }

    /// When hot-swap finds no input device, mic.silence goes once (holding until mic.start answers if needed) and the
    /// session remains stoppable.
    @available(macOS 26, *)
    func testReconfigureFailureEndsSilenceWatchCleanly() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-lost-heard"))
        defer { Mic.release(recording) }
        try Mic.open(recording) { (nil, nil) }
        Mic.answered(["session": "v-lost-heard"])
        let sent = expectation(description: "mic.silence after device loss")
        let got = Recorder()
        Events.connect { name, data, live in
            guard name == "mic.silence", live() else { return }
            got.add("\(data["session"]!) \(data["heard"]!)")
            sent.fulfill()
        }
        defer { Events.connect { _, _, _ in } }
        let feed = Mic.feeder(recording, converter: nil, input: nil, levels: false,
                              watch: SilenceWatch(endSilence: 0.8, noSpeech: 8))
        let loud = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: Tone.format, frameCapacity: 1600))
        loud.frameLength = 1600
        for k in 0..<1600 { loud.floatChannelData![0][k] = 0.25 }
        for _ in 0..<4 { feed(loud) }
        Mic.reconfigure(recording, delays: [0]) { nil }
        wait(for: [sent], timeout: 1)
        XCTAssertEqual(got.names, ["v-lost-heard true"])
        XCTAssertTrue(recording.lock.withLock { recording.running }, "mic.stop still closes the session")
        Mic.release(recording)

        let early = try XCTUnwrap(Mic.reserve("v-lost-early"))
        defer { Mic.release(early) }
        try Mic.open(early) { (nil, nil) }
        let sentEarly = expectation(description: "pending mic.silence flushed on answered")
        let gotEarly = Recorder()
        Events.connect { name, data, live in
            guard name == "mic.silence", live() else { return }
            gotEarly.add("\(data["session"]!) \(data["heard"]!)")
            sentEarly.fulfill()
        }
        _ = Mic.feeder(early, converter: nil, input: nil, levels: false,
                       watch: SilenceWatch(endSilence: 0.8, noSpeech: 8))
        Mic.reconfigure(early, delays: [0]) { nil }
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertEqual(gotEarly.names, [], "nothing goes out before mic.start answers")
        Mic.answered(["session": "v-lost-early"])
        wait(for: [sentEarly], timeout: 1)
        XCTAssertEqual(gotEarly.names, ["v-lost-early false"])
    }

    /// A reopen takes the input mic.start was asked for and no other; without one asked it follows the default.
    @available(macOS 26, *)
    func testReopenKeepsTheAskedInputOrFollowsTheDefault() throws {
        let builtIn = MicInputs.Input(id: "built-in", name: "MacBook Microphone", isDefault: true, object: 1)
        let usb = MicInputs.Input(id: "usb", name: "USB Microphone", isDefault: false, object: 2)
        XCTAssertEqual(try MicInputs.reopen("usb", from: [builtIn, usb]), usb)
        XCTAssertEqual(try MicInputs.reopen(nil, from: [builtIn, usb]), builtIn)
        XCTAssertThrowsError(try MicInputs.reopen("usb", from: [builtIn]), "the asked input is gone") {
            XCTAssertTrue($0 is MicInputs.Gone, "\($0)")
        }
    }

    /// When the asked input is gone, mic.lost goes once in place of mic.silence (holding until mic.start answers if
    /// needed) and the session remains stoppable.
    @available(macOS 26, *)
    func testReconfigureWithTheAskedInputGoneSendsMicLost() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-gone"))
        defer { Mic.release(recording) }
        try Mic.open(recording) { (nil, nil) }
        Mic.answered(["session": "v-gone"])
        let sent = expectation(description: "mic.lost")
        let got = Recorder()
        Events.connect { name, data, live in
            guard name.hasPrefix("mic."), live() else { return }
            got.add("\(name) \(data["session"]!)")
            if name == "mic.lost" { sent.fulfill() }
        }
        defer { Events.connect { _, _, _ in } }
        let feed = Mic.feeder(recording, converter: nil, input: nil, levels: false,
                              watch: SilenceWatch(endSilence: 0.8, noSpeech: 8))
        let loud = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: Tone.format, frameCapacity: 1600))
        loud.frameLength = 1600
        for k in 0..<1600 { loud.floatChannelData![0][k] = 0.25 }
        for _ in 0..<4 { feed(loud) }
        Mic.reconfigure(recording, delays: [0]) { throw MicInputs.Gone() }
        wait(for: [sent], timeout: 1)
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertEqual(got.names, ["mic.lost v-gone"])
        XCTAssertTrue(recording.lock.withLock { recording.running }, "mic.stop still closes the session")
        Mic.release(recording)

        let early = try XCTUnwrap(Mic.reserve("v-gone-early"))
        defer { Mic.release(early) }
        try Mic.open(early) { (nil, nil) }
        let sentEarly = expectation(description: "pending mic.lost flushed on answered")
        let gotEarly = Recorder()
        Events.connect { name, data, live in
            guard name.hasPrefix("mic."), live() else { return }
            gotEarly.add("\(name) \(data["session"]!)")
            if name == "mic.lost" { sentEarly.fulfill() }
        }
        _ = Mic.feeder(early, converter: nil, input: nil, levels: false, watch: SilenceWatch(endSilence: 0.8, noSpeech: 8))
        Mic.reconfigure(early, delays: [0]) { throw MicInputs.Gone() }
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertEqual(gotEarly.names, [], "nothing goes out before mic.start answers")
        Mic.answered(["session": "v-gone-early"])
        wait(for: [sentEarly], timeout: 1)
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertEqual(gotEarly.names, ["mic.lost v-gone-early"])
    }

    /// Wall-clock stall ticks advance the silence watch when tap callbacks stop arriving.
    @available(macOS 26, *)
    func testStallTickFiresSilenceWhenCallbacksStop() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-stall"))
        defer { Mic.release(recording) }
        try Mic.open(recording) { (nil, nil) }
        Mic.answered(["session": "v-stall"])
        let sent = expectation(description: "mic.silence on stall")
        let got = Recorder()
        Events.connect { name, data, live in
            guard name == "mic.silence", live() else { return }
            got.add("\(data["session"]!) \(data["heard"]!)")
            sent.fulfill()
        }
        defer { Events.connect { _, _, _ in } }
        let feed = Mic.feeder(recording, converter: nil, input: nil, levels: false,
                              watch: SilenceWatch(endSilence: 0.8, noSpeech: 8))
        let loud = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: Tone.format, frameCapacity: 1600))
        loud.frameLength = 1600
        for k in 0..<1600 { loud.floatChannelData![0][k] = 0.25 }
        for _ in 0..<4 { feed(loud) }
        recording.lock.withLock { recording.feed }?.tickSilence(0.8, for: recording)
        wait(for: [sent], timeout: 1)
        XCTAssertEqual(got.names, ["v-stall true"])
    }

    /// A mic.start that timed out or was cancelled has released its session; its start task opens no input after that.
    @available(macOS 26, *)
    func testAReleasedSessionOpensNoInput() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-late"))
        Mic.release(recording)
        let opened = Recorder()
        XCTAssertThrowsError(try Mic.open(recording) {
            opened.add("input")
            return (nil, nil)
        })
        XCTAssertEqual(opened.names, [])
        XCTAssertFalse(recording.running)
    }

    /// A mic.start whose commit finds it cancelled closes the input it opened and leaves the microphone free.
    @available(macOS 26, *)
    func testACancelledStartLeavesNothingRecording() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-cancel"))
        defer { Mic.release(recording) }
        try Mic.open(recording) { (nil, Tone.start(Mic.feeder(recording, converter: nil, input: nil, levels: false))) }
        XCTAssertTrue(recording.running)
        XCTAssertFalse(Mic.kept(recording, cancelledRequest))
        XCTAssertFalse(Mic.active, "the session still holds the microphone")
        XCTAssertFalse(recording.lock.withLock { recording.running || recording.tone != nil }, "the input is still open")
        let next = try XCTUnwrap(Mic.reserve("v-after"))
        Mic.release(next)
    }

    @available(macOS 26, *)
    func testOneRecordingAtATimeAndMicActiveIsUnknownMeanwhile() throws {
        let first = try XCTUnwrap(Mic.reserve("v-1"))
        defer { Mic.release(first) }
        XCTAssertNil(Mic.reserve("v-2"))
        XCTAssertTrue(Mic.active)
        XCTAssertNil(Devices.micActive())
        Mic.release(first)
        XCTAssertFalse(Mic.active)
        let second = try XCTUnwrap(Mic.reserve("v-2"))
        XCTAssertTrue(Mic.isCurrent(second))
        Mic.release(second)
    }

    /// speech.fetch of a locale SpeechTranscriber lacks fetches nothing; its speech.download goes only until it answers.
    @available(macOS 26, *)
    func testSpeechFetchSendsItsDownloadOnlyUntilItAnswers() {
        guard case let .failure(code, _, _) = SpeechModel.fetch(["session": "f-none", "locale": "xx-YY"]) else {
            return XCTFail("speech.fetch of a locale SpeechTranscriber lacks succeeded")
        }
        XCTAssertEqual(code, "locale_unsupported")
        let sent = Recorder()
        Events.connect { name, data, live in
            if name == "speech.download", live() { sent.add(data["session"] as? String ?? "") }
        }
        defer { Events.connect { _, _, _ in } }
        let fetch = SpeechModel.Answering()
        let progress = Progress(totalUnitCount: 4)
        progress.completedUnitCount = 1
        SpeechModel.progress("f-1", progress, fetch)
        fetch.end()
        SpeechModel.progress("f-1", progress, fetch)
        XCTAssertEqual(sent.names, ["f-1"])
    }
}
