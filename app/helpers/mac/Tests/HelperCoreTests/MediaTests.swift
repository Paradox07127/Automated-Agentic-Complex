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
    func testTheLongSideScalesDownOnly() {
        XCTAssertTrue(Capture.scaledSize(width: 2560, height: 1600, maxLongSide: 1280) == (1280, 800))
        XCTAssertTrue(Capture.scaledSize(width: 1000, height: 3001, maxLongSide: 1000) == (333, 1000))
        XCTAssertTrue(Capture.scaledSize(width: 640, height: 480, maxLongSide: 1280) == (640, 480))
        XCTAssertTrue(Capture.scaledSize(width: 640, height: 480, maxLongSide: nil) == (640, 480))
        XCTAssertTrue(Capture.scaledSize(width: 4000, height: 1, maxLongSide: 10) == (10, 1))
    }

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

    func testOCRLinesRunTopToBottomThenLeftToRightWithTopLeftBounds() {
        let lines = OCR.lines([
            (text: "right", box: CGRect(x: 0.6, y: 0.8, width: 0.2, height: 0.1), confidence: 0.5),
            (text: "low", box: CGRect(x: 0.1, y: 0.1, width: 0.3, height: 0.1), confidence: nil),
            (text: "left", box: CGRect(x: 0.1, y: 0.8, width: 0.2, height: 0.1), confidence: 1),
        ])
        XCTAssertEqual(lines.map { $0["text"] as? String }, ["left", "right", "low"])
        let bounds = lines[2]["bounds"] as? [String: Double]
        XCTAssertEqual(bounds?["x"] ?? -1, 0.1, accuracy: 1e-9)
        XCTAssertEqual(bounds?["y"] ?? -1, 0.8, accuracy: 1e-9)
        XCTAssertEqual(bounds?["height"] ?? -1, 0.1, accuracy: 1e-9)
        XCTAssertTrue(lines[2]["confidence"] is NSNull)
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

    @available(macOS 26, *)
    func testLevelsAreRMSClampedAndAtMostTwentyASecond() {
        let half = [Float](repeating: 0.5, count: 8), loud = [Float](repeating: -3, count: 8)
        XCTAssertEqual(half.withUnsafeBufferPointer { Mic.rms($0.baseAddress!, 8) }, 0.5, accuracy: 1e-6)
        XCTAssertEqual(loud.withUnsafeBufferPointer { Mic.rms($0.baseAddress!, 8) }, 1)
        var limit = RateLimit(interval: Mic.levelInterval)
        let sent = stride(from: 0.0, to: 1.0, by: 0.01).filter { limit.allow(at: 100 + $0) }
        XCTAssertEqual(sent.count, 20)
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

    /// Stopping removes the configuration-change observer so late notifications do nothing.
    @available(macOS 26, *)
    func testStopRemovesConfigurationChangeObserver() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-stop-obs"))
        defer { Mic.release(recording) }
        let fired = Recorder()
        let marker = NSObject()
        let observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: marker, queue: nil) { _ in
            fired.add("changed")
        }
        try Mic.open(recording) { (nil, nil) }
        recording.lock.withLock { recording.observer = observer }
        recording.starting.leave()
        let outcome = Mic.stop(["session": "v-stop-obs"])
        guard case .success = outcome else { return XCTFail("mic.stop failed: \(outcome)") }
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: marker)
        XCTAssertEqual(fired.names, [])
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

    /// The feeder sends mic.silence through the levels' writer once the tone has stopped for end_silence_ms.
    @available(macOS 26, *)
    func testTheFeederSendsSilenceAfterTheTone() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-silence"))
        defer { Mic.release(recording) }
        Mic.answered(["session": "v-silence"])
        let sent = expectation(description: "mic.silence")
        let got = Recorder()
        Events.connect { name, data, live in
            guard name == "mic.silence", live() else { return }
            got.add("\(data["session"]!) \(data["heard"]!)")
            sent.fulfill()
        }
        defer { Events.connect { _, _, _ in } }
        let feed = Mic.feeder(recording, converter: nil, input: nil, levels: false, watch: SilenceWatch(endSilence: 0.8, noSpeech: 8))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: Tone.format, frameCapacity: 1600))
        buffer.frameLength = 1600
        for k in 0..<1600 { buffer.floatChannelData![0][k] = 0.25 }
        for _ in 0..<5 { feed(buffer) }
        for k in 0..<1600 { buffer.floatChannelData![0][k] = 0 }
        for _ in 0..<12 { feed(buffer) }
        wait(for: [sent], timeout: 1)
        XCTAssertEqual(got.names, ["v-silence true"])
    }

    /// A silence heard before mic.start's answer is out still goes once it is out.
    @available(macOS 26, *)
    func testASilenceBeforeTheStartsAnswerGoesOnceItIsOut() throws {
        let recording = try XCTUnwrap(Mic.reserve("v-early"))
        defer { Mic.release(recording) }
        let sent = expectation(description: "mic.silence")
        let got = Recorder()
        Events.connect { name, data, live in
            guard name == "mic.silence", live() else { return }
            got.add("\(data["session"]!) \(data["heard"]!)")
            sent.fulfill()
        }
        defer { Events.connect { _, _, _ in } }
        let feed = Mic.feeder(recording, converter: nil, input: nil, levels: false, watch: SilenceWatch(endSilence: 0.8, noSpeech: 0.5))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: Tone.format, frameCapacity: 1600))
        buffer.frameLength = 1600
        for k in 0..<1600 { buffer.floatChannelData![0][k] = 0 }
        for _ in 0..<6 { feed(buffer) }
        // The levels' writer has tried those before the answer.
        Thread.sleep(forTimeInterval: 0.2)
        Mic.answered(["session": "v-early"])
        for _ in 0..<6 { feed(buffer) }
        wait(for: [sent], timeout: 1)
        XCTAssertEqual(got.names, ["v-early false"])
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

    func testPartialsCarryTheFinalPiecesAndTheVolatileOne() {
        var transcript = Transcript()
        XCTAssertEqual(transcript.add("帮我", isFinal: false), "帮我")
        XCTAssertEqual(transcript.add("帮我看", isFinal: true), "帮我看")
        XCTAssertEqual(transcript.add("一下", isFinal: false), "帮我看一下")
        XCTAssertEqual(transcript.add("一下这个窗口", isFinal: true), "帮我看一下这个窗口")
        XCTAssertEqual(transcript.final, "帮我看一下这个窗口")
    }

    func testCombosParse() {
        XCTAssertEqual(PushToTalk.parse("right_option"), .rightOption)
        XCTAssertEqual(PushToTalk.parse("Control+Option+Space"),
                       .carbon(keyCode: UInt32(kVK_Space), modifiers: UInt32(controlKey | optionKey)))
        XCTAssertEqual(PushToTalk.parse("cmd+shift+f12"), .carbon(keyCode: UInt32(kVK_F12), modifiers: UInt32(cmdKey | shiftKey)))
        for bad in ["control+f99", "hyper+a", "control+", "", "option+right_option"] { XCTAssertNil(PushToTalk.parse(bad), bad) }
    }

    /// mic.start's `device`: the input it names while it is there, else the system's default, as when it is left out.
    func testAnInputThatIsGoneRecordsTheDefault() {
        let builtIn = MicInputs.Input(id: "BuiltInMicrophoneDevice", name: "MacBook Pro Microphone", isDefault: true, object: 41)
        let headset = MicInputs.Input(id: "USB-Headset", name: "USB Headset", isDefault: false, object: 77)
        XCTAssertEqual(MicInputs.choose("USB-Headset", from: [builtIn, headset]), headset)
        XCTAssertEqual(MicInputs.choose("USB-Headset", from: [builtIn]), builtIn, "unplugged")
        XCTAssertEqual(MicInputs.choose(nil, from: [headset, builtIn]), builtIn)
        XCTAssertNil(MicInputs.choose("USB-Headset", from: []))
        XCTAssertNil(MicInputs.choose(nil, from: [headset]), "no input is the default")
    }

    /// mic.devices reads the HAL without opening an input: ids, names, at most one default.
    func testDevicesListsTheInputsAndOneDefault() throws {
        guard case let .success(result) = MicInputs.devices([:]) else { return XCTFail("mic.devices did not answer") }
        let devices = try XCTUnwrap(result["devices"] as? [[String: Any]])
        for device in devices {
            XCTAssertFalse((device["id"] as? String ?? "").isEmpty)
            XCTAssertNotNil(device["name"] as? String)
        }
        XCTAssertLessThanOrEqual(devices.filter { $0["default"] as? Bool == true }.count, 1)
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

    /// speech.model of a locale SpeechTranscriber lacks: unsupported, of no size the helper knows, from Apple.
    @available(macOS 26, *)
    func testSpeechModelWordsTheAssetStatus() {
        guard case let .success(result) = SpeechModel.model(["locale": "xx-YY"], { false }) else {
            return XCTFail("speech.model of a locale SpeechTranscriber lacks did not answer")
        }
        XCTAssertEqual(result["state"] as? String, "unsupported")
        XCTAssertTrue(result["bytes"] is NSNull)
        XCTAssertEqual(result["source"] as? String, "apple")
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
