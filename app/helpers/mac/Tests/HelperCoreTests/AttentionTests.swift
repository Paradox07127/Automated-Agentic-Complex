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

    /// The tab names the CG window whose bounds and title the script read, only when exactly one of the browser's does.
    func testBrowserTabNamesOnlyTheOneMatchingWindow() {
        let read = Browser.front(appId: Browser.chrome, output: "https://bank.example/a, b\nnormal\n0\n25\n1440\n900\nBank, home")
        XCTAssertEqual(read.tab.host, "bank.example")
        XCTAssertEqual(read.tab.incognito, false)
        XCTAssertEqual(read.window?.bounds, CGRect(x: 0, y: 25, width: 1440, height: 875))
        XCTAssertEqual(read.window?.title, "Bank, home")
        XCTAssertNil(Browser.front(appId: Browser.safari, output: "https://a.example/").window, "no bounds: no window")
        XCTAssertNil(Browser.front(appId: Browser.safari, output: nil).tab.host)

        let frame = CGRect(x: 0, y: 25, width: 1440, height: 875)
        func window(_ id: Int, _ pid: Int32, _ rect: CGRect, _ title: String?, layer: Int = 0) -> Windows.Window {
            Windows.Window(id: id, pid: pid, bounds: rect, layer: layer, alpha: 1, title: title, owner: nil)
        }
        let other = window(2, 10, CGRect(x: 100, y: 100, width: 800, height: 600), "Mail")
        let named = [window(7, 10, frame, "Bank, home"), other, window(8, 20, frame, "Bank, home"), window(9, 10, frame, nil, layer: 3)]
        XCTAssertEqual(Browser.window(frame, title: "Bank, home", in: named, pids: [10]), 7)
        XCTAssertNil(Browser.window(frame, title: "Bank, home", in: [other], pids: [10]), "the front window is not listed")
        let twins = [window(7, 10, frame, "Bank, home"), window(5, 10, frame, "Docs")]
        XCTAssertEqual(Browser.window(frame, title: "Docs", in: twins, pids: [10]), 5, "the title tells same-sized windows apart")
        let untitled = [window(7, 10, frame, nil), window(5, 10, frame, nil)]
        XCTAssertNil(Browser.window(frame, title: "Docs", in: untitled, pids: [10]), "two could be it: none is named")
        XCTAssertNil(Browser.window(frame, title: "Docs", in: [window(7, 10, frame, "Bank, home")], pids: [10]))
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
        var reads = 0
        func press(asked: Bool = true, type: CGEventType = .keyDown, code: Int64 = 53, repeats: Int64 = 0) -> Bool {
            InputWatch.escapePress(asked: asked, type: type) {
                reads += 1
                return (code, repeats)
            }
        }
        XCTAssertFalse(press(asked: false))
        XCTAssertFalse(press(type: .leftMouseDown))
        XCTAssertFalse(press(asked: false, type: .scrollWheel))
        XCTAssertEqual(reads, 0, "no key code from unrequested input")
        XCTAssertTrue(press())
        XCTAssertEqual(reads, 1)
        XCTAssertFalse(press(code: 0))
        XCTAssertFalse(press(repeats: 1))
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

    func testPointerInputUsesTheReceivingWindowOrCountsAsUserInput() {
        // A click-through panel of the app over another app's window.
        let owners: [Int: Int32] = [1: 501, 2: 77]
        XCTAssertEqual(InputWatch.pointerTarget(window: 2) { owners[$0] }, 77)
        for id in [0, 3] {
            let target = InputWatch.pointerTarget(window: id) { owners[$0] }
            XCTAssertNil(target)
            XCTAssertEqual(InputWatch.activityData(kind: "mouse_down", motion: nil, own: [501], target: target) as NSDictionary,
                           ["kind": "mouse_down", "own": false] as NSDictionary)
        }
    }
}
