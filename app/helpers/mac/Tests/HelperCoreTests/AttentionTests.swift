// The pure parts of the attention ops: device states, browser answers, modifier flags, input.activity's kinds and rate limit.
import CoreGraphics
@testable import HelperCore
import XCTest

final class AttentionTests: XCTestCase {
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

    /// Fast user switching sends the edge `lock`, so a session off the console reads as locked too.
    func testLockedWhenTheScreenIsLockedOrTheSessionIsOffTheConsole() {
        XCTAssertTrue(Attention.locked(["CGSSessionScreenIsLocked": true, kCGSessionOnConsoleKey: true]))
        XCTAssertTrue(Attention.locked([kCGSessionOnConsoleKey: false]))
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

    func testEveryMousePressAndReleaseIsSent() {
        var throttle = ActivityThrottle()
        for at in [20, 20.01, 20.02] {
            XCTAssertTrue(throttle.allow("mouse_down", at: at))
            XCTAssertTrue(throttle.allow("mouse_up", at: at))
        }
    }
}
