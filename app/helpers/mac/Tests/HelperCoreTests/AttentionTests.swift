// What the shell learns of the front window, the lock, the browser tab and the user's input, the clipboard, the talk key and
// the scripts sent to other apps.
import AppKit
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

    /// A private window's address is never told.
    func testBrowserAnswers() {
        for (mode, host, incognito) in [("normal", "example.com", false), ("incognito", nil, true), ("kiosk", nil, nil)] as [(String, String?, Bool?)] {
            let tab = Browser.tab(url: "https://example.com/a", mode: mode)
            XCTAssertEqual(tab.host, host, mode)
            XCTAssertEqual(tab.incognito, incognito, mode)
        }
        XCTAssertEqual(Browser.tab(url: "view-source:https://bank.example/home", mode: "normal").host, "bank.example", "the source of an excluded page is excluded too")
    }

    /// The shell reads a window known not to be private, so one whose site is unread, and may be excluded, is not told as such.
    func testAWindowWhoseSiteIsUnreadIsNotToldAsOrdinary() {
        for (host, incognito, told) in [(nil, false, nil), ("", false, false), ("example.com", false, false), ("example.com", nil, nil), (nil, true, true)] as [(String?, Bool?, Bool?)] {
            XCTAssertEqual(Browser.told(host, incognito: incognito).incognito, told, "\(host ?? "nil")")
        }
        XCTAssertNil(Browser.tab(url: "", mode: "normal").incognito)
    }

    /// macOS asks the user for each browser that is scripted, so Safari, which never tells a private window, is not.
    func testSafariIsNotScripted() {
        XCTAssertFalse(Browser.scripted.contains(Browser.safari))
    }

    /// Only a page's site is told; an address inside another scheme keeps its site, so that an excluded one stays excluded.
    func testAPagesSiteFromItsAddress() {
        for (address, host) in [("https://bank.example/a", "bank.example"), ("http://localhost:3000/", "localhost"), ("view-source:https://bank.example/", "bank.example"),
                                ("blob:https://bank.example/1-2", "bank.example"), ("safari-reader://www.bank.example/a", "www.bank.example"), ("chrome://newtab/", ""),
                                ("chrome-extension://abcdefghij/page.html", ""), ("about:blank", ""), ("file:///Users/a/b.html", ""), ("", nil), (nil, nil)] as [(String?, String?)] {
            XCTAssertEqual(Browser.host(address), host, address ?? "nil")
        }
    }

    /// Only a private window is refused, so a title that says so must be known in each language, and an ordinary page named like
    /// one, or like another browser's, must not count. A title that is not the window's own tells nothing.
    func testAPrivateWindowByItsTitle() {
        let chrome = "com.google.Chrome", edge = "com.microsoft.edgemac", brave = "com.brave.Browser", firefox = "org.mozilla.firefox"
        for (appId, title, expected) in [
            (chrome, "Page - Google Chrome (Incognito)", true), (chrome, "页面 - Google Chrome（无痕）", true), (chrome, "頁面 - Google Chrome (無痕模式)", true),
            (chrome, "ページ - Google Chrome（シークレット モード）", true), (chrome, "Seite - Google Chrome (anonym)", true), (chrome, "페이지 - Chrome (시크릿 모드)", true),
            (chrome, "പേജ് - Google Chrome (ആള്\u{200d}മാറാട്ടം)", true), (chrome + ".canary", "Page – Google Chrome Canary (Navigation privée)", true),
            (chrome, "DevTools - example.com/ (Incognito)", true),
            (edge, "New Tab - [InPrivate] - Microsoft\u{200b} Edge", true), (edge, "Page - Microsoft Edge (InPrivate)", true), (brave, "Page - Brave (Private)", true),
            (firefox, "Page — Private Browsing", true), (firefox, "页面 — 隐私浏览", true), (firefox, "頁面 — 隱私瀏覽模式", true),
            ("net.librewolf.librewolf", "Page — Private Browsing", true),
            (chrome, "Page - Google Chrome", false), (chrome, "What is (Incognito) mode - Google Chrome", false), (chrome, "Page - Google Chrome – Work (DE)", false),
            (chrome, "InPrivate - Google Search - Google Chrome", false), (chrome, "Page - Google Chrome (Guest)", false), (chrome, "페이지 - Chrome", false),
            (edge, "What is InPrivate browsing? - Microsoft Edge", false), (edge, "Page - Profile 1 - Microsoft Edge", false),
            (firefox, "Private Browsing", false), (firefox, "InPrivate", false), ("company.thebrowser.Browser", "The Phantom of the Opera (1986)", false),
            (chrome, "Private Browsing", nil), (chrome, "example.com says", nil), (edge, "example.com says", nil), (chrome, "", nil),
        ] as [(String, String, Bool?)] {
            XCTAssertEqual(Browser.isPrivate(title: title, appId: appId, own: "example.com"), expected, "\(appId) \(title)")
        }
        XCTAssertEqual(Browser.isPrivate(title: "DevTools - example.com/", appId: chrome, own: "DevTools - example.com/"), false)
        for title in ["Page, Private Browsing", "Private Browsing", "页面，无痕浏览", "Seite, „Privates Surfen“", "ページ、プライベートブラウズ"] {
            XCTAssertEqual(Browser.isPrivate(title: title, appId: Browser.safari, own: nil), true, title)
        }
        for title in ["Page", "Private Browsing in Safari explained", "Start Page", ""] {
            XCTAssertEqual(Browser.isPrivate(title: title, appId: Browser.safari, own: nil), false, title)
        }
        XCTAssertTrue(Browser.SafariWords.shared.fields.isSuperset(of: ["smart search field in a private window", "无痕浏览窗口中的智能搜索栏"]))
    }

    /// The tab names the CG window whose bounds and title the script read, only when exactly one of the browser's does.
    func testBrowserTabNamesOnlyTheOneMatchingWindow() {
        let read = Browser.front("https://bank.example/a, b\nnormal\n0\n25\n1440\n900\nBank, home")
        XCTAssertEqual(read.tab.host, "bank.example")
        XCTAssertEqual(read.tab.incognito, false)
        XCTAssertEqual(read.window?.bounds, CGRect(x: 0, y: 25, width: 1440, height: 875))
        XCTAssertEqual(read.window?.title, "Bank, home")
        let frame = CGRect(x: 0, y: 25, width: 1440, height: 875)
        func window(_ id: Int, _ pid: Int32, _ rect: CGRect, _ title: String?, layer: Int = 0) -> Windows.Window {
            Windows.Window(id: id, pid: pid, bounds: rect, layer: layer, alpha: 1, title: title, owner: nil)
        }
        let named = [window(7, 10, frame, "Bank, home"), window(5, 10, frame, "Docs"), window(8, 20, frame, "Docs"), window(9, 10, frame, nil, layer: 3)]
        XCTAssertEqual(Browser.window(frame, title: "Docs", in: named, pids: [10]), 5)
        XCTAssertNil(Browser.window(frame, title: "Mail", in: named, pids: [10]))
        let untitled = [window(7, 10, frame, nil), window(5, 10, frame, nil)]
        XCTAssertNil(Browser.window(frame, title: "Docs", in: untitled, pids: [10]), "two could be it: none is named")
    }

    /// An unread device must not count as silent: she would talk into a call.
    func testARunningDeviceWhoseStreamsWereNotReadLeavesTheMicrophoneUnknown() {
        for (input, output, running, told) in [(true, false, true, true), (true, true, true, nil), (true, nil, true, nil), (nil, false, true, nil),
                                               (nil, nil, false, false), (false, true, true, false), (true, false, nil, nil)] as [(Bool?, Bool?, Bool?, Bool?)] {
            XCTAssertEqual(Devices.recording(input: input, output: output, running: running), told, "\(String(describing: (input, output, running)))")
        }
    }

    /// "Not recorded" from a walk that its time limit cut short would tell that a recording ended.
    func testACaptureIndicatorWalkThatRanOutOfTimeIsUnknown() {
        XCTAssertNil(Attention.captureIndicatorShown(AXReader(pid: 999_999, limit: AX.probe, deadline: Date(timeIntervalSinceNow: -1))))
    }

    /// The system counts GPU time per client of a process, so its sum falls when one closes.
    func testGpuTimeThatFellIsNoBusyShare() {
        XCTAssertEqual(Attention.gpuShare(from: 100, to: 350, over: 1000), 0.25)
        XCTAssertNil(Attention.gpuShare(from: 350, to: 100, over: 1000))
    }

    /// Fast user switching sends the edge `lock`, so a session off the console or an active screen saver reads as locked too.
    func testLockedWhenTheScreenIsLockedOrTheSessionIsOffTheConsole() {
        XCTAssertTrue(Attention.locked(["CGSSessionScreenIsLocked": true, kCGSessionOnConsoleKey: true]))
        XCTAssertTrue(Attention.locked([kCGSessionOnConsoleKey: false]))
        XCTAssertTrue(Attention.locked(nil, screenSaverActive: true))
        XCTAssertFalse(Attention.locked([kCGSessionOnConsoleKey: true]))
    }

    func testActivityIsOwnOnlyWhenItsProcessIsOneOfOwnPids() {
        for (own, target, told) in [([500, 501], 501, true), ([500, 501], 77, false), ([500, 501], nil, false), (nil, 501, nil)] as [(Set<Int32>?, Int32?, Bool?)] {
            XCTAssertEqual(InputWatch.activityData(kind: "key", motion: nil, own: own, target: target)["own"] as? Bool, told)
        }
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
        XCTAssertEqual(reads, 0, "no key code from unrequested input")
        XCTAssertTrue(press())
        XCTAssertFalse(press(code: 0))
        XCTAssertFalse(press(repeats: 1))
    }

    func testAPointerInputWithNoReceivingWindowCountsAsUserInput() {
        XCTAssertEqual(InputWatch.activityData(kind: "mouse_down", motion: nil, own: [501], target: nil) as NSDictionary,
                       ["kind": "mouse_down", "own": false] as NSDictionary)
    }

    /// Two fingers that rest on a trackpad, and the end of a scroll, are scroll events that move nothing.
    func testOnlyAScrollThatMovesSomethingCounts() throws {
        for (dy, dx, moves) in [(0, 0, false), (1, 0, true), (0, -1, true)] as [(Int32, Int32, Bool)] {
            let event = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0))
            XCTAssertEqual(InputWatch.scrollsNothing(.scrollWheel, event), !moves, "\(dy) \(dx)")
        }
        let press = try XCTUnwrap(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: .zero, mouseButton: .left))
        XCTAssertFalse(InputWatch.scrollsNothing(.leftMouseDown, press))
    }

    /// A plain key sends nothing, and its character is not read; Option types a character too.
    func testTypingIsNoActionAndItsCharacterIsNotRead() {
        let unread = { () -> String? in XCTFail("read the character"); return nil }
        for (flags, key) in [([], 0), (.maskShift, 36), ([.maskShift, .maskAlphaShift], 49), (.maskAlternate, 37)] as [(CGEventFlags, Int64)] {
            XCTAssertNil(ActionWatch.keyAction(flags: flags, keyCode: key, character: unread))
        }
        XCTAssertEqual(ActionWatch.keyAction(flags: [], keyCode: 36, character: unread)?.kind, "submit")
        XCTAssertEqual(ActionWatch.keyAction(flags: .maskAlternate, keyCode: 100, character: unread),
                       .init(kind: "shortcut", keys: "alt+f8"))
    }

    func testKeyActionKeepsItsRecipientWhenFocusMoves() throws {
        let hide = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 4, keyDown: true))
        hide.flags = .maskCommand
        hide.setIntegerValueField(.eventTargetUnixProcessID, value: 501)
        XCTAssertEqual(ActionWatch.keyTarget(hide), 501, "Command-H belongs to the app it hid")
        let submit = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 36, keyDown: true))
        submit.setIntegerValueField(.eventTargetUnixProcessID, value: 800)
        XCTAssertEqual(ActionWatch.keyTarget(submit), 800, "Return went to a non-activating panel")
        hide.setIntegerValueField(.eventTargetUnixProcessID, value: 0)
        XCTAssertNil(ActionWatch.keyTarget(hide))
    }

    /// Option held while a key is typed is typing, not speaking, also when the key came just before a poll that saw the
    /// press or the release.
    func testAKeyTypedWhileTheTalkKeyIsHeldIsTyping() {
        let sent = SentEvents()
        Events.connect { name, data, _ in sent.add(name, data) }
        defer { Events.connect { _, _, _ in } }
        for (k, (sinceKey, typed)) in [([9, 0.01, 0.06], true), ([9, 9, 0.01], true), ([9, 0.07, 0.12], true), ([9, 9, 9], false)].enumerated() {
            let before = sent.all.count
            for (n, since) in sinceKey.enumerated() {
                PushToTalk.poll(pressed: n < 2, sinceKey: { since }, now: Double(100 * k) + 0.05 * Double(n))
            }
            XCTAssertEqual(sent.all.dropFirst(before).map(\.name), typed ? ["ptt.down", "ptt.typed", "ptt.up"] : ["ptt.down", "ptt.up"])
        }
    }

    func testAConcealedItemLeavesTheWholePasteboardUnread() {
        let pasteboard = NSPasteboard.withUniqueName()
        defer { pasteboard.releaseGlobally() }
        func read(_ items: [[String: String]]) -> [String: Any] {
            pasteboard.clearContents()
            pasteboard.writeObjects(items.map { strings in
                let item = NSPasteboardItem()
                for (type, value) in strings { item.setString(value, forType: NSPasteboard.PasteboardType(type)) }
                return item
            })
            return Clipboard.read(pasteboard)
        }
        for (item, text) in [(["public.file-url": "file:///tmp/a%20b.txt", "public.utf8-plain-text": "/tmp/a b.txt"], nil),
                             (["public.url": "https://example.com/x", "public.utf8-plain-text": "x"], nil),
                             (["public.utf8-plain-text": "plain"], "plain")] as [([String: String], String?)] {
            let shown = read([item, ["public.utf8-plain-text": "second"]])["items"] as? [[String: Any]]
            XCTAssertEqual(shown?.map { $0["text"] as? String }, [text])
        }
        let hidden = read([["public.utf8-plain-text": "visible"], ["public.utf8-plain-text": "secret", "org.nspasteboard.ConcealedType": ""]])
        XCTAssertEqual((hidden["items"] as? [Any])?.count, 0)
    }

    /// The scripts here send no Apple event to another app.
    func testAScriptGivesItsTextOrNothingWhenItFails() {
        XCTAssertEqual(AppleScript.run("return {\"https://example.com/\", \"normal\"}"), "https://example.com/, normal")
        XCTAssertNil(AppleScript.run("error \"no\" number -1743"))
    }

    func testAnAppThatDoesNotAnswerIsReadOnceAndToldAsNoAnswer() {
        let release = DispatchSemaphore(value: 0)
        XCTAssertNil(Browser.bounded("hung.app", seconds: 0.2) { release.wait() })
        XCTAssertNil(Browser.bounded("hung.app", seconds: 0.2) { XCTFail("a second read piled up") })
        XCTAssertEqual(Browser.bounded("other.app", seconds: 1) { 3 }, 3)
        release.signal()
    }
}
