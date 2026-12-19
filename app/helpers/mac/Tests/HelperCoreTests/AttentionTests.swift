// The pure parts of the attention ops: device states, browser answers, modifier flags, input.activity's kinds and rate limit.
import CoreGraphics
@testable import HelperCore
import XCTest

final class AttentionTests: XCTestCase {
    func testCaptureIndicatorOverTheDocumentDoesNotReplaceTheFocusedWindow() {
        let bounds = CGRect(x: 405, y: 160, width: 1110, height: 792)
        func window(_ id: Int, _ pid: Int32, _ rect: CGRect) -> Windows.Window {
            Windows.Window(id: id, pid: pid, bounds: rect, layer: 0, alpha: 1, title: nil, owner: nil)
        }
        let badge = CGRect(x: 411, y: 166, width: 66, height: 20)
        let windows = [window(1, 20, bounds), window(2, 10, badge), window(3, 10, bounds)]
        XCTAssertEqual(Attention.frontWindow(windows, pid: 10) { bounds }?.id, 3)
        XCTAssertEqual(Attention.frontWindow(windows, pid: 10) { badge }?.id, 2)
        XCTAssertEqual(Attention.frontWindow(windows, pid: 20) { XCTFail("no extra AX read"); return nil }?.id, 1)
    }

    func testDeviceStatesAreUnknownUnlessOneIsActiveOrAllAreIdle() {
        XCTAssertEqual(Devices.anyActive([false, nil, true]), true)
        XCTAssertNil(Devices.anyActive([false, nil]))
        XCTAssertEqual(Devices.anyActive([]), false)
        XCTAssertNil(Devices.micActive([(hasOutput: true, running: true)]))
        XCTAssertEqual(Devices.micActive([(hasOutput: false, running: true), (hasOutput: true, running: false)]), true)
        XCTAssertEqual(Devices.micActive([(hasOutput: false, running: false)]), false)
    }

    func testBrowserAnswers() {
        let safari = Browser.tab(appId: Browser.safari, url: "https://github.com/a/b", mode: nil)
        XCTAssertEqual(safari.host, "github.com")
        XCTAssertNil(safari.incognito)
        let chrome = Browser.tab(appId: Browser.chrome, url: "https://example.com/", mode: "normal")
        XCTAssertEqual(chrome.host, "example.com")
        XCTAssertEqual(chrome.incognito, false)
        let hidden = Browser.tab(appId: Browser.chrome, url: "", mode: "incognito")
        XCTAssertNil(hidden.host)
        XCTAssertEqual(hidden.incognito, true)
        let unknown = Browser.tab(appId: Browser.chrome, url: "https://example.com/", mode: "kiosk")
        XCTAssertNil(unknown.host)
        XCTAssertNil(unknown.incognito)
        XCTAssertNil(Browser.tab(appId: Browser.safari, url: "about:blank", mode: nil).host)
    }

    /// osascript prints Chrome's {URL, mode} as "URL, mode"; a URL never holds ", ".
    func testBrowserOutputs() {
        XCTAssertEqual(Browser.tab(appId: Browser.safari, output: "https://github.com/a/b").host, "github.com")
        let normal = Browser.tab(appId: Browser.chrome, output: "https://example.com/a,b, normal")
        XCTAssertEqual(normal.host, "example.com")
        XCTAssertEqual(normal.incognito, false)
        let hidden = Browser.tab(appId: Browser.chrome, output: ", incognito")
        XCTAssertNil(hidden.host)
        XCTAssertEqual(hidden.incognito, true)
        let failed = Browser.tab(appId: Browser.chrome, output: nil)
        XCTAssertNil(failed.host)
        XCTAssertNil(failed.incognito)
    }

    /// A second reading of a browser while one is out waits for that one's answer.
    func testAReadingWhileOneIsOutGetsItsAnswer() {
        let started = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0), group = DispatchGroup()
        let lock = NSLock()
        var first: Int?, second: Int?
        DispatchQueue.global().async(group: group) {
            let got = Browser.bounded("t-shared", seconds: 2) { () -> Int in
                started.signal()
                release.wait()
                return 7
            }
            lock.withLock { first = got }
        }
        XCTAssertEqual(started.wait(timeout: .now() + 2), .success)
        DispatchQueue.global().async(group: group) {
            let got = Browser.bounded("t-shared", seconds: 2) { 8 }
            lock.withLock { second = got }
        }
        Thread.sleep(forTimeInterval: 0.1)
        release.signal()
        XCTAssertEqual(group.wait(timeout: .now() + 5), .success)
        XCTAssertEqual(lock.withLock { first }, 7)
        XCTAssertEqual(lock.withLock { second }, 7, "the second reading answered nothing while the first was out")
    }

    /// A reading that does not answer holds one thread, and every reading of it in the meantime answers nil in time.
    func testAHungReadingHoldsOneThread() {
        let release = DispatchSemaphore(value: 0), reads = Recorder()
        defer { release.signal() }
        let start = Date()
        XCTAssertNil(Browser.bounded("t-hung", seconds: 0.1) { () -> Int in
            reads.add("read")
            release.wait()
            return 1
        })
        XCTAssertNil(Browser.bounded("t-hung", seconds: 0.1) { () -> Int in
            reads.add("read")
            return 2
        })
        XCTAssertLessThan(Date().timeIntervalSince(start), 1)
        XCTAssertEqual(reads.names, ["read"])
    }

    /// Fast user switching sends the edge `lock`, so a session off the console or an active screen saver reads as locked too.
    func testLockedWhenTheScreenIsLockedOrTheSessionIsOffTheConsole() {
        XCTAssertTrue(Attention.locked(["CGSSessionScreenIsLocked": true, kCGSessionOnConsoleKey: true]))
        XCTAssertTrue(Attention.locked([kCGSessionOnConsoleKey: false]))
        XCTAssertTrue(Attention.locked([kCGSessionOnConsoleKey: true], screenSaverActive: true))
        XCTAssertTrue(Attention.locked(nil, screenSaverActive: true))
        XCTAssertFalse(Attention.locked([kCGSessionOnConsoleKey: true]))
        XCTAssertFalse(Attention.locked([:]))
        XCTAssertFalse(Attention.locked(nil))
    }

    /// A front window that covers one of the displays is fullscreen, as the shell's coversDisplay reads it.
    func testScreenModeIsFullscreenWhenTheFrontWindowCoversADisplay() {
        let displays = [CGRect(x: 0, y: 0, width: 1440, height: 900), CGRect(x: 1440, y: 0, width: 1920, height: 1080)]
        XCTAssertEqual(Attention.screenMode(window: CGRect(x: 1440, y: 0, width: 1920, height: 1080), displays: displays), "fullscreen")
        XCTAssertEqual(Attention.screenMode(window: CGRect(x: -2, y: -2, width: 1444, height: 904), displays: displays), "fullscreen")
        XCTAssertEqual(Attention.screenMode(window: CGRect(x: 0, y: 25, width: 1440, height: 875), displays: displays), "windowed")
        XCTAssertEqual(Attention.screenMode(window: nil, displays: displays), "windowed")
        XCTAssertEqual(Attention.screenMode(window: CGRect(x: 0, y: 0, width: 1440, height: 900), displays: []), "windowed")
    }

    func testModifiers() {
        let both = Modifiers.json([.maskAlternate, .maskCommand])
        XCTAssertEqual(both as NSDictionary, ["alt": true, "shift": false, "control": false, "meta": true] as NSDictionary)
        XCTAssertEqual(Modifiers.json([.maskShift, .maskControl]) as NSDictionary,
                       ["alt": false, "shift": true, "control": true, "meta": false] as NSDictionary)
    }

    func testOneActivityOfAKindPerHundredMilliseconds() {
        var throttle = ActivityThrottle()
        XCTAssertTrue(throttle.allow("key", at: 10))
        XCTAssertFalse(throttle.allow("key", at: 10.05))
        XCTAssertTrue(throttle.allow("mouse_down", at: 10.05))
        XCTAssertTrue(throttle.allow("key", at: 10.1))
        XCTAssertFalse(throttle.allow("key", at: 10.15))
    }

    func testMotionClassEscalatesBeforeTheNextThrottleIntervalAndResetsAfterQuiet() {
        var p = PointerMotion()
        XCTAssertEqual(p.change(at: 10, dx: -1, dy: 1, dragging: false).motion, "nudge")
        XCTAssertFalse(p.change(at: 10.01, dx: 2, dy: -1, dragging: false).changed)
        let fast = p.change(at: 10.02, dx: -11, dy: 2, dragging: false)
        XCTAssertEqual(fast.motion, "continuous")
        XCTAssertTrue(fast.changed)
        XCTAssertEqual(p.change(at: 10.03, dx: 0, dy: 1, dragging: true).motion, "drag")
        XCTAssertEqual(p.change(at: 10.3, dx: 1, dy: 0, dragging: false).motion, "nudge")
        XCTAssertEqual(p.change(at: 10.41, dx: 1, dy: 0, dragging: false).motion, "continuous")
        XCTAssertEqual(p.change(at: 10.7, dx: -30, dy: 0, dragging: false).motion, "continuous")
    }

    func testEveryMousePressAndReleaseIsSent() {
        var throttle = ActivityThrottle()
        for at in [20, 20.01, 20.02] {
            XCTAssertTrue(throttle.allow("mouse_down", at: at))
            XCTAssertTrue(throttle.allow("mouse_up", at: at))
        }
    }

    func testActivityIsOwnOnlyWhenItsProcessIsOneOfOwnPids() {
        let own: Set<Int32> = [500, 501]
        XCTAssertEqual(InputWatch.activityData(kind: "key", motion: nil, own: own, target: 501) as NSDictionary,
                       ["kind": "key", "own": true] as NSDictionary)
        XCTAssertEqual(InputWatch.activityData(kind: "move", motion: "nudge", own: own, target: 77) as NSDictionary,
                       ["kind": "move", "motion": "nudge", "own": false] as NSDictionary)
        XCTAssertEqual(InputWatch.activityData(kind: "scroll", motion: nil, own: own, target: nil) as NSDictionary,
                       ["kind": "scroll", "own": false] as NSDictionary)
        XCTAssertEqual(InputWatch.activityData(kind: "mouse_down", motion: nil, own: nil, target: 501) as NSDictionary,
                       ["kind": "mouse_down"] as NSDictionary)
    }

    func testOnlyAnAskedFirstRealEscapePressIsReportedWithItsTime() {
        func press(asked: Bool = true, type: CGEventType = .keyDown, code: Int64 = 53, repeats: Int64 = 0, data: Int64 = 0) -> Bool {
            InputWatch.escapePress(asked: asked, type: type, keyCode: code, autorepeat: repeats, userData: data)
        }
        XCTAssertTrue(press())
        XCTAssertFalse(press(asked: false))
        XCTAssertFalse(press(code: 0))
        XCTAssertFalse(press(repeats: 1))
        XCTAssertFalse(press(data: InputWatch.marker))
        XCTAssertFalse(press(type: .leftMouseDown))
        XCTAssertEqual(InputWatch.activityData(kind: "key", motion: nil, own: [500], target: 77, escapeAt: 12.5) as NSDictionary,
                       ["kind": "key", "own": false, "key": "escape", "at": 12.5] as NSDictionary)
    }

    func testEscapeReportsFollowTheEnableThatAsksAndEndWithTheWatch() {
        XCTAssertTrue(InputWatch.escapeWanted(enabled: true, asked: true, running: false, was: false))
        XCTAssertTrue(InputWatch.escapeWanted(enabled: true, asked: nil, running: true, was: true))
        XCTAssertFalse(InputWatch.escapeWanted(enabled: true, asked: false, running: true, was: true))
        XCTAssertFalse(InputWatch.escapeWanted(enabled: true, asked: nil, running: false, was: true))
        XCTAssertFalse(InputWatch.escapeWanted(enabled: false, asked: true, running: true, was: true))
    }

    func testAKeyGoesToItsEventsTargetElseTheFocusedApp() {
        XCTAssertEqual(InputWatch.keyTarget(event: 501, focused: { XCTFail("focus read"); return 77 }), 501)
        XCTAssertEqual(InputWatch.keyTarget(event: 0, focused: { 77 }), 77)
        XCTAssertNil(InputWatch.keyTarget(event: 0, focused: { nil }))
    }

    func testAPointerInputGoesToTheWindowThatTakesItElseTheTopVisibleOneUnderIt() {
        func window(_ id: Int, _ pid: Int32, alpha: Double = 1) -> Windows.Window {
            Windows.Window(id: id, pid: pid, bounds: CGRect(x: 0, y: 0, width: 400, height: 300), layer: 0, alpha: alpha,
                           title: nil, owner: nil)
        }
        // A click-through panel of the app over another app's window.
        let windows = [window(1, 501), window(2, 77)]
        XCTAssertEqual(InputWatch.pointerTarget(window: 2, at: CGPoint(x: 10, y: 10), in: windows), 77)
        XCTAssertEqual(InputWatch.pointerTarget(window: 0, at: CGPoint(x: 10, y: 10), in: windows), 501)
        XCTAssertEqual(InputWatch.pointerTarget(window: 0, at: CGPoint(x: 10, y: 10), in: [window(1, 501, alpha: 0), window(2, 77)]), 77)
        XCTAssertNil(InputWatch.pointerTarget(window: 0, at: CGPoint(x: 900, y: 10), in: windows))
    }
}
