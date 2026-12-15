// permissions.request over fake system prompts: the replay never sends it, since a real request may show a system prompt.
@testable import HelperCore
import UserNotifications
import XCTest

final class PermissionsTests: XCTestCase {
    private static let states: [String: String] = ["accessibility": "granted", "screenRecording": "denied", "microphone": "granted",
                                                   "automation": "notDetermined", "inputMonitoring": "denied", "notifications": "granted",
                                                   "browserAutomation": "denied"]

    /// Prompts that record what was called; the microphone answers `micGranted`, the speech permission is `speechUndecided`.
    private func prompts(_ calls: Recorder, micGranted: Bool = true, speechUndecided: Bool = true) -> PermissionPrompts {
        PermissionPrompts(accessibility: { calls.add("accessibility") }, screenRecording: { calls.add("screenRecording") },
                          microphone: { calls.add("microphone"); return micGranted },
                          speechUndecided: { calls.add("speechUndecided"); return speechUndecided }, speech: { calls.add("speech") },
                          automation: { calls.add("automation") }, browserAutomation: { calls.add("browserAutomation") },
                          inputMonitoring: { calls.add("inputMonitoring") },
                          notifications: { calls.add("notifications") }, states: { calls.add("states"); return Self.states })
    }

    func testEachKindAsksItsOwnPromptThenReadsItsState() {
        for kind in ["accessibility", "screenRecording", "automation", "browserAutomation", "inputMonitoring", "microphone", "notifications"] {
            let calls = Recorder()
            let answer = Permissions.request(["kind": kind], prompts(calls, speechUndecided: false))
            let asked = kind == "microphone" ? ["microphone", "speechUndecided"] : [kind]
            XCTAssertEqual(calls.names, asked + ["states"], kind)
            guard case .success(let result) = answer else { return XCTFail("\(kind): \(answer)") }
            XCTAssertEqual(result as? [String: String], ["state": Self.states[kind]!], kind)
        }
    }

    func testTheMicrophoneAsksForSpeechOnlyWhenGrantedAndSpeechUndecided() {
        for (granted, undecided, asked) in [(true, true, ["microphone", "speechUndecided", "speech"]),
                                            (true, false, ["microphone", "speechUndecided"]),
                                            (false, true, ["microphone"])] {
            let calls = Recorder()
            _ = Permissions.request(["kind": "microphone"], prompts(calls, micGranted: granted, speechUndecided: undecided))
            XCTAssertEqual(calls.names, asked + ["states"], "granted \(granted), undecided \(undecided)")
        }
    }

    func testTheBrowsersGrantIsDeniedIfAnyIsThenUndecidedIfAnyIsThenGranted() {
        let granted = OSStatus(noErr), undecided = OSStatus(errAEEventWouldRequireUserConsent)
        let denied = OSStatus(errAEEventNotPermitted), gone = OSStatus(procNotFound)
        for (statuses, state) in [([granted, denied, undecided], "denied"), ([granted, undecided], "notDetermined"),
                                  ([granted, gone], "granted"), ([gone, gone], "notDetermined"), ([], "notDetermined")] {
            XCTAssertEqual(Browser.automation(statuses), state, "\(statuses)")
        }
    }

    func testAnAppThatDoesNotAnswerIsReadOnceAndToldAsNoAnswer() {
        let release = DispatchSemaphore(value: 0), started = DispatchSemaphore(value: 0)
        var reads = 0
        let hung: () -> Int = { reads += 1; started.signal(); release.wait(); return 7 }
        let began = Date()
        XCTAssertNil(Browser.bounded("hung.app", seconds: 0.2, hung))
        XCTAssertEqual(started.wait(timeout: .now() + 1), .success)
        XCTAssertNil(Browser.bounded("hung.app", seconds: 0.2, hung), "its first read is still out: no second one piles up")
        XCTAssertLessThan(Date().timeIntervalSince(began), 1)
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(Browser.bounded("other.app", seconds: 0.2) { 3 }, 3)
        release.signal()
        for _ in 0..<50 where Browser.bounded("hung.app", seconds: 0.2, { 9 }) != 9 { usleep(20_000) }
        XCTAssertEqual(Browser.bounded("hung.app", seconds: 0.2) { 9 }, 9, "it answered: it is read again")
    }

    func testTheFrontTabFailureNamesAnUndecidedGrantApartFromARefusedOne() {
        XCTAssertNil(Browser.failure(OSStatus(noErr)))
        XCTAssertEqual(Browser.failure(OSStatus(errAEEventWouldRequireUserConsent)), "automation_undetermined")
        XCTAssertEqual(Browser.failure(OSStatus(errAEEventNotPermitted)), "automation_denied")
        XCTAssertEqual(Browser.failure(OSStatus(procNotFound)), "process_gone")
    }

    func testTheNotificationGrantReadsAsTheContractStates() {
        for (status, state) in [(UNAuthorizationStatus.authorized, "granted"), (.provisional, "granted"), (.denied, "denied"),
                                (.notDetermined, "notDetermined")] {
            XCTAssertEqual(Permissions.notifications(status), state, "\(status.rawValue)")
        }
    }

    /// The test runner is no app bundle, where the notification center would raise.
    func testOutsideAnAppBundleTheNotificationGrantIsNotApplicable() {
        XCTAssertEqual(Permissions.states()["notifications"], "notApplicable")
    }
}

final class Recorder: @unchecked Sendable {
    private(set) var names: [String] = []
    func add(_ name: String) { names.append(name) }
}
