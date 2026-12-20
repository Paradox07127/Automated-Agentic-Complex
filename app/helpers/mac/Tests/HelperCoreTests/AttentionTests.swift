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
            InputWatch.escapePress(asked: asked, type: type, userData: data) { (code, repeats) }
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

    func testNoKeyCodeIsReadUnlessEscapeIsAsked() {
        var reads = 0
        func press(asked: Bool, type: CGEventType) -> Bool {
            InputWatch.escapePress(asked: asked, type: type, userData: 0) {
                reads += 1
                return (53, 0)
            }
        }
        XCTAssertFalse(press(asked: false, type: .keyDown))
        XCTAssertFalse(press(asked: true, type: .leftMouseDown))
        XCTAssertFalse(press(asked: false, type: .scrollWheel))
        XCTAssertEqual(reads, 0)
        XCTAssertTrue(press(asked: true, type: .keyDown))
        XCTAssertEqual(reads, 1)
    }

    func testEscapeReportsFollowTheEnableThatAsksAndEndWithTheWatch() {
        XCTAssertTrue(InputWatch.escapeWanted(enabled: true, asked: true, running: false, was: false))
        XCTAssertTrue(InputWatch.escapeWanted(enabled: true, asked: nil, running: true, was: true))
        XCTAssertFalse(InputWatch.escapeWanted(enabled: true, asked: false, running: true, was: true))
        XCTAssertFalse(InputWatch.escapeWanted(enabled: true, asked: nil, running: false, was: true))
        XCTAssertFalse(InputWatch.escapeWanted(enabled: false, asked: true, running: true, was: true))
    }

    func testAPointerInputGoesToTheWindowThatTakesItElseTheTopVisibleOneUnderIt() {
        func window(_ id: Int, _ pid: Int32, alpha: Double = 1) -> Windows.Window {
            Windows.Window(id: id, pid: pid, bounds: CGRect(x: 0, y: 0, width: 400, height: 300), layer: 0, alpha: alpha,
                           title: nil, owner: nil)
        }
        // A click-through panel of the app over another app's window.
        let windows = [window(1, 501), window(2, 77)]
        XCTAssertEqual(InputWatch.pointerTarget(window: 2, in: windows), 77)
        XCTAssertNil(InputWatch.pointerTarget(window: 0, in: windows))
        XCTAssertNil(InputWatch.pointerTarget(window: 3, in: windows))
    }

    func testAPointerInputWithoutItsWindowCountsAsTheUsers() {
        let target = InputWatch.pointerTarget(window: 0, in: [window(1, 501), window(2, 77)])
        XCTAssertEqual(InputWatch.activityData(kind: "mouse_down", motion: nil, own: [501], target: target) as NSDictionary,
                       ["kind": "mouse_down", "own": false] as NSDictionary)
    }

    private func window(_ id: Int, _ pid: Int32) -> Windows.Window {
        Windows.Window(id: id, pid: pid, bounds: CGRect(x: 0, y: 0, width: 400, height: 300), layer: 0, alpha: 1,
                       title: nil, owner: nil)
    }
}
