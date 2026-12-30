// What keeps a password control's text and selection unread, over made-up elements; the tests of real AX reads need the
// Accessibility grant.
import ApplicationServices
@testable import HelperCore
import XCTest

final class AXOpsTests: XCTestCase {
    func testAPasswordControlIsOneByItsRoleSubroleOrName() {
        for (role, subrole, title, secure) in [("AXTextField", "AXSecureTextField", nil, true), ("AXSecureTextField", nil, nil, true),
                                               ("AXPasscodeView", nil, nil, true), ("AXTextField", nil, "Password", true),
                                               ("AXStaticText", nil, "Password", false), ("AXTextArea", nil, "Notes", false)] as [(String, String?, String?, Bool)] {
            XCTAssertEqual(Identity(role: role, subrole: subrole, title: title).secure, secure, "\(role) \(subrole ?? "-") \(title ?? "-")")
        }
    }

    /// The Windows helper reads the same table.
    func testFieldNamesOfTheSharedTable() throws {
        let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../protocol/C12-platform-helper/examples/secure-names.json")
        let table = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: path)) as? [String: Any])
        let cases = try XCTUnwrap(table["cases"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)
        for item in cases {
            let id = Identity(role: "AXTextField", title: item["title"] as? String, description: item["description"] as? String)
            XCTAssertEqual(id.secure, try XCTUnwrap(item["secure"] as? Bool), "\(id)")
        }
    }

    func testAnElementWhoseSubroleReadFailedOrTimedOutMayBeAPasswordControl() {
        func maybeSecure(_ subrole: AnyObject) -> Bool {
            let reader = AXReader(pid: 999_999, limit: AX.probe)
            return reader.identity(reader.values(["AXTextField" as NSString, subrole, "Login" as NSString, "Name" as NSString], of: Identity.attributes), since: 0).maybeSecure
        }
        XCTAssertFalse(maybeSecure(axError(.attributeUnsupported)))
        for hidden in ["AXSecureTextField" as NSString, axError(.failure), axError(.cannotComplete)] { XCTAssertTrue(maybeSecure(hidden)) }
    }

    func testABriefLookThatTimedOutKeepsNoOtherReadFromTheApp() {
        for brief in [true, false] {
            let pid: Int32 = brief ? 999_997 : 999_998, reader = AXReader(pid: pid, limit: AX.probe, brief: brief)
            reader.note(.cannotComplete)
            XCTAssertTrue(reader.timedOut)
            XCTAssertEqual(AX.skipped(pid), !brief)
        }
    }

    /// AppKit answers `.failure` for the description of a text area nobody named, as in TextEdit.
    func testATextAreaWithoutADescriptionIsNoPasswordControl() {
        func maybeSecure(_ role: String, _ subrole: AnyObject, _ description: AnyObject) -> Bool {
            let reader = AXReader(pid: 999_999, limit: AX.probe)
            let items = [role as NSString, subrole, axError(.attributeUnsupported), description]
            return reader.identity(reader.values(items, of: Identity.attributes), since: 0).maybeSecure
        }
        let none = axError(.attributeUnsupported)
        XCTAssertFalse(maybeSecure("AXTextArea", none, axError(.failure)))
        for (role, subrole, description) in [("AXTextArea", none, "Password" as NSString), ("AXTextArea", none, axError(.cannotComplete)),
                                             ("AXTextArea", axError(.failure), axError(.failure)), ("AXTextField", none, axError(.failure))] {
            XCTAssertTrue(maybeSecure(role, subrole, description), "\(role) \(subrole) \(description)")
        }
    }

    /// An app that reports infinity must not cost the answer, nor crash.
    func testAFrameWithANonFiniteNumberIsNoFrame() {
        func frame(_ x: CGFloat, _ height: CGFloat) -> CGRect? {
            var origin = CGPoint(x: x, y: 2), size = CGSize(width: 3, height: height)
            return AXReader.rect(AXValueCreate(.cgPoint, &origin), AXValueCreate(.cgSize, &size))
        }
        XCTAssertEqual(frame(1, 4), CGRect(x: 1, y: 2, width: 3, height: 4))
        XCTAssertNil(frame(.infinity, 4))
        XCTAssertNil(frame(1, .nan))
    }

    func testAnotherWindowIsNeverTakenForTheOneAsked() {
        let target = CGRect(x: 200, y: 120, width: 900, height: 600)
        XCTAssertEqual(AXRules.matchWindow(frames: [nil, CGRect(x: 201, y: 118, width: 902, height: 600)], target: target), 1)
        XCTAssertNil(AXRules.matchWindow(frames: [CGRect(x: 203, y: 120, width: 900, height: 600)], target: target))
        XCTAssertNil(AXRules.matchWindow(frames: [target, target], target: target))
    }

    /// An element with what is above it; a nil `above` is a parent that failed to read.
    private struct Element: Equatable {
        var id: Identity
        let path: [Identity?]
        static func == (a: Element, b: Element) -> Bool { a.path.count == b.path.count }
    }

    private func secureOrUnder(_ id: Identity, in path: [Identity?], known: AncestorCache<Element>? = nil, unread: Bool = true, step: TimeInterval = 0) -> Bool {
        AXOps.secureOrUnder(Element(id: id, path: path), id, known: known, unread: unread, identity: { $0.id }, parent: { node in
            Thread.sleep(forTimeInterval: step)
            guard let above = node.path.first else { return (nil, false) }
            return (above.map { Element(id: $0, path: Array(node.path.dropFirst())) }, above == nil)
        })
    }

    private let text = Identity(role: "AXStaticText"), group = Identity(role: "AXGroup"), app = Identity(role: "AXApplication", title: "Password Manager")
    private let password = Identity(role: "AXTextField", subrole: "AXSecureTextField")

    /// A focus inside a password control, or whose chain cannot be read to the app, is taken for one.
    func testAFocusInsideAPasswordControlOrAnUnreadChainMayBeOne() {
        XCTAssertFalse(secureOrUnder(text, in: [group, app]))
        XCTAssertTrue(secureOrUnder(text, in: [group, password, app]), "a text inside a password field was read")
        XCTAssertTrue(secureOrUnder(text, in: [Identity(role: nil, failed: true), app]), "an element above could not be judged")
        XCTAssertTrue(secureOrUnder(text, in: [group, nil]), "a chain that broke off")
        XCTAssertTrue(secureOrUnder(text, in: Array(repeating: group, count: 200)), "a chain past the limit, as in a cycle")
        let start = Date()
        XCTAssertTrue(secureOrUnder(text, in: Array(repeating: group, count: 50) + [app], step: 0.02), "a walk cut short")
        XCTAssertLessThan(Date().timeIntervalSince(start), 0.5, "a slow app held the op")
    }

    /// A picture of the screen stops only for a focus known to be in a password control: a browser whose tree is not built
    /// has none to read, and secure input tells of its password fields.
    func testAPictureStopsOnlyForAFocusKnownToBeInAPasswordControl() {
        XCTAssertNil(Attention.clearFocus(nil), "no focus could be read")
        XCTAssertFalse(secureOrUnder(text, in: [group, nil], unread: false), "a chain that broke off")
        XCTAssertFalse(secureOrUnder(text, in: Array(repeating: group, count: 200), unread: false), "a page deeper than the limit")
        XCTAssertFalse(secureOrUnder(Identity(role: nil, failed: true), in: [app], unread: false), "a focus that could not be judged")
        XCTAssertTrue(secureOrUnder(password, in: [group, app], unread: false))
        XCTAssertTrue(secureOrUnder(text, in: [group, password, app], unread: false))
    }

    /// The burst of notifications of typing walks once, but a focus that becomes a password control is one at once, and one
    /// above it is found when the cache ages or the focus changes.
    func testWhatWasFoundAboveAFocusIsKeptOnlyForItAndAMoment() {
        let known = AncestorCache<Element>(seconds: 0.1)
        XCTAssertFalse(secureOrUnder(text, in: [group, app], known: known))
        XCTAssertFalse(secureOrUnder(text, in: [password, app], known: known), "the walk was made again")
        XCTAssertTrue(secureOrUnder(password, in: [group, app], known: known))
        XCTAssertTrue(secureOrUnder(text, in: [group, password, app], known: known), "another focus took what was kept")
        XCTAssertFalse(secureOrUnder(text, in: [group, app], known: known))
        Thread.sleep(forTimeInterval: 0.12)
        XCTAssertTrue(secureOrUnder(text, in: [password, app], known: known))
        let watched = AncestorCache<AXUIElement>(), focus = AXUIElementCreateApplication(getpid())
        watched.keep(focus, false)
        AXWatch.noted("value", in: watched)
        XCTAssertEqual(watched.verdict(AXUIElementCreateApplication(getpid())), false)
        AXWatch.noted("focus", in: watched)
        XCTAssertNil(watched.verdict(focus), "a focus change kept what was found above the focus")
    }

    /// Of an element in a password control nothing is read; while secure input is on, neither the selection nor the value.
    func testAnElementGivesItsTextOnlyWhenItMayBeRead() {
        for (secure, secureInput, reads) in [(false, false, ["length", "selection", "value"]), (false, true, ["length"]), (true, false, [])] {
            var ran: [String] = []
            let info = AXWatch.elementJSON(Identity(role: "AXTextField", title: "Shown"), secure: secure, placeholder: nil, key: "42",
                                           window: (title: "Sign in", doc: nil), valueLength: { ran.append("length"); return 7 },
                                           selected: { ran.append("selection"); return "b" }, value: { ran.append("value"); return "hunter2" },
                                           secureInput: secureInput)
            XCTAssertEqual(ran, reads)
            XCTAssertEqual(info["value"] as? String, reads.count == 3 ? "hunter2" : nil)
            XCTAssertEqual(info["label"] as? String, secure ? nil : "Shown")
        }
    }

    func testAWatchWhoseCommitFindsItCancelledIsTakenDown() throws {
        try XCTSkipUnless(AX.trusted, "ax.watch subscribes only with the Accessibility grant")
        let params: [String: Any] = ["pid": Int(getpid()), "notifications": ["focus"]]
        XCTAssertEqual(code { try AXWatch.watch(params, cancelledRequest) }, "cancelled")
        XCTAssertFalse(AXWatch.state.on, "the cancelled watch is still on")
        XCTAssertNil(code { try AXWatch.watch(params, liveRequest) })
        XCTAssertTrue(AXWatch.state.on)
        _ = try AXWatch.watch(["pid": NSNull(), "notifications": []], liveRequest)
        XCTAssertFalse(AXWatch.state.on)
    }

    func testACancelledRestartKeepsTheOldSubscription() throws {
        try XCTSkipUnless(AX.trusted, "ax.watch subscribes only with the Accessibility grant")
        let params: [String: Any] = ["pid": Int(getpid()), "notifications": ["focus"]]
        XCTAssertNil(code { try AXWatch.watch(params, liveRequest) })
        XCTAssertEqual(code { try AXWatch.watch(params, cancelledRequest) }, "cancelled")
        XCTAssertTrue(AXWatch.state.on, "the cancelled restart took the old subscription down")
        _ = try AXWatch.watch(["pid": NSNull(), "notifications": []], liveRequest)
        XCTAssertFalse(AXWatch.state.on)
    }

    /// A focus that could not be read may be a password field; an app where nothing has the focus answers so.
    func testOnlyAFocusThatWasReadAsNoneIsClear() {
        for (status, clear) in [(.noValue, true), (.failure, nil), (.cannotComplete, nil)] as [(AXError, Bool?)] {
            let reader = AXReader(pid: 999_996, limit: AX.probe)
            reader.note(status)
            XCTAssertEqual(Attention.focusClear(nil, reader), clear, "\(status.rawValue)")
        }
    }

    /// `ax.selected_text` of a focus inside the replay panel's password field reads no selection, and `control.act` types
    /// nothing there; of one inside its plain field both go on. The panel's app focus stands in for the system-wide one,
    /// which the panel never has.
    func testTheSelectionOfAFocusInsideAPasswordFieldIsNotRead() throws {
        try XCTSkipUnless(AX.trusted, "ax.selected_text reads only with the Accessibility grant")
        let panel = Process()
        panel.executableURL = Bundle(for: Self.self).bundleURL.deletingLastPathComponent().appendingPathComponent("ac-helper-testwindow")
        let input = Pipe(), output = Pipe()
        panel.arguments = ["hidden"]
        panel.standardInput = input
        panel.standardOutput = output
        try panel.run()
        defer {
            try? input.fileHandleForWriting.close()
            panel.waitUntilExit()
        }
        var pending = Data()
        func line() -> String {
            while !pending.contains(UInt8(ascii: "\n")) {
                let more = output.fileHandleForReading.availableData
                if more.isEmpty { break }
                pending += more
            }
            let end = pending.firstIndex(of: UInt8(ascii: "\n")) ?? pending.endIndex
            defer { pending = pending.suffix(from: min(end + 1, pending.endIndex)) }
            return String(decoding: pending[pending.startIndex..<end], as: UTF8.self)
        }
        let pid = try XCTUnwrap(Int32(line().split(separator: " ").first ?? ""), "the replay panel did not start")
        var texts: [String: Any] = [:]
        for parent in ["secret", "field"] {
            input.fileHandleForWriting.write(Data("focus inner \(parent)\n".utf8))
            XCTAssertEqual(line(), "done")
            XCTAssertEqual(Attention.clearFocus(AXReader(pid: pid, limit: AX.probe).focus()), parent == "field")
            let reader = AXReader(pid: pid, limit: AX.text)
            XCTAssertEqual(code { () throws(Outcome) in _ = try Control.focus(reader.app(), reader) } == "secure_element", parent == "secret", parent)
            let outcome = try AXOps.selectedText(["pid": Int(pid)], focus: { $0.focus() })
            guard case let .success(result) = outcome else { return XCTFail("\(outcome)") }
            texts[parent] = result["text"]
        }
        XCTAssertTrue(texts["secret"] is NSNull, "the selection of a focus inside a password field was read")
        XCTAssertEqual(texts["field"] as? String, "inner", "the selection of a focus inside a plain field was not read")
    }
}
