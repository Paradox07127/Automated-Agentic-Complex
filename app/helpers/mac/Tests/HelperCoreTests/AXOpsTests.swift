// ax.video_rect's walk over a scripted tree and clock, and the password check of batched reads: no app is asked.
import ApplicationServices
@testable import HelperCore
import XCTest

final class AXOpsTests: XCTestCase {
    /// A window with `width` children, each with `width` leaves; the last leaf is the video.
    private func tree(_ width: Int) -> [Int: [Int]] {
        var children: [Int: [Int]] = [0: Array(1...width)]
        for k in 1...width { children[k] = Array((k * width + 1)...(k * width + width)) }
        return children
    }

    /// Every app answers within its 50 ms, but hundreds of answers would pass the op's 1 s.
    func testTheWalkStopsAtTheOpsDeadline() {
        let children = tree(19)
        var clock = Date(timeIntervalSince1970: 1000)
        let start = clock
        var asked = 0
        let found = AXOps.firstVideo(below: 0, read: { node -> (subrole: String?, children: [Int])? in
            asked += 1
            clock += 0.005
            return (node == 380 ? "AXVideo" : nil, children[node] ?? [])
        }, cancelled: { false }, deadline: start.addingTimeInterval(AXOps.videoSeconds), now: { clock })
        guard case .timedOut = found else { return XCTFail("\(found) after \(asked) reads") }
        XCTAssertLessThanOrEqual(clock.timeIntervalSince(start), AXOps.videoSeconds + 0.005)
    }

    /// An item of a batched read that is an AX error.
    private func error(_ status: AXError) -> AnyObject {
        var status = status
        return AXValueCreate(.axError, &status)!
    }

    /// `ax.focused` and `ax.selected_text` treat a focus whose subrole read failed or timed out as a password control, so
    /// neither its caret offset nor its selection is read; a plain text field's are.
    func testAFocusWhoseSubroleReadFailedOrTimedOutMayBeAPasswordControl() {
        func secure(_ items: [AnyObject]) -> Bool {
            let reader = AXReader(pid: 999_999, limit: AX.probe)
            let failures = reader.failures
            return AXOps.secure(reader.values(items, count: 4), reader: reader, since: failures)
        }
        let field = "AXTextField" as NSString, login = "Login" as NSString, name = "Name" as NSString
        XCTAssertFalse(secure([field, error(.attributeUnsupported), login, name]), "a plain text field was taken for a password control")
        XCTAssertTrue(secure([field, "AXSecureTextField" as NSString, login, name]))
        XCTAssertTrue(secure([field, error(.failure), login, name]), "a text field whose subrole read failed was not secure")
        XCTAssertTrue(secure([field, error(.cannotComplete), login, name]), "a text field whose subrole read timed out was not secure")
        XCTAssertFalse(secure(["AXButton" as NSString, "AXCloseButton" as NSString, error(.failure), name]),
                       "a button whose title read failed was taken for a password control")
    }

    /// An element as `secureOrUnder` reads it: its batched role, subrole, title and description, and its AXParent read.
    private final class Element {
        var items: [AnyObject]
        var parent: Element?
        var parentFails = false
        var reads = 0
        var parentReads = 0

        init(_ items: [AnyObject], in parent: Element? = nil) {
            self.items = items
            self.parent = parent
        }
    }

    /// The made-up app's clock; each request to it takes `step`.
    private var clock: TimeInterval = 1000
    private var step: TimeInterval = 0

    /// `AXOps.secureOrUnder` over made-up elements, read through a reader as AX reads them: a parent that fails to read is
    /// an AX error of the reader.
    private func secureOrUnder(_ element: Element, known: AncestorCache<Element>? = nil) -> Bool {
        let reader = AXReader(pid: 999_999, limit: AX.probe)
        return AXOps.secureOrUnder(element, reader: reader, values: { node in
            node.reads += 1
            self.clock += self.step
            return reader.values(node.items, count: 4)
        }, parent: { node in
            node.parentReads += 1
            self.clock += self.step
            if node.parentFails { reader.note(.failure) }
            return node.parentFails ? nil : node.parent
        }, known: known, now: { self.clock })
    }

    private func cache() -> AncestorCache<Element> { AncestorCache(same: { $0 === $1 }, now: { self.clock }) }

    /// The AX requests `secureOrUnder` made of `elements`.
    private func asked(_ elements: [Element]) -> Int { elements.reduce(0) { $0 + $1.reads + $1.parentReads } }

    private func names(_ role: String, _ subrole: String? = nil, title: String? = nil) -> [AnyObject] {
        [role as NSString, subrole.map { $0 as NSString } ?? error(.attributeUnsupported),
         title.map { $0 as NSString } ?? error(.noValue), error(.noValue)]
    }

    /// `ax.selected_text`, `ax.watch`'s focus and `input.watch`'s target take a focus inside a password control (a field
    /// that holds its text in a child) for one, also several levels down; a field with no password control above it is
    /// read up to the app, and a deep but ending chain still is.
    func testAFocusInsideAPasswordControlMayBeOne() {
        let app = Element(names("AXApplication", title: "Password Manager"))
        let window = Element(names("AXWindow", "AXStandardWindow", title: "Sign in"), in: app)
        let secret = Element(names("AXTextField", "AXSecureTextField"), in: Element(names("AXGroup"), in: window))
        let inner = Element(names("AXStaticText"), in: secret)
        XCTAssertTrue(secureOrUnder(inner), "a text inside a password field was read")
        XCTAssertTrue(secureOrUnder(Element(names("AXTextField", title: "Name"), in: Element(names("AXGroup"), in: inner))),
                      "a field two levels inside a password field was read")
        XCTAssertTrue(secureOrUnder(Element(names("AXStaticText"), in: Element(names("AXTextField", title: "Password"), in: window))),
                      "a text inside a field named as a password field was read")
        let plain = Element(names("AXTextField", title: "Name"), in: Element(names("AXGroup"), in: window))
        XCTAssertFalse(secureOrUnder(plain), "a plain field was taken for one inside a password control")
        XCTAssertEqual(app.reads, 1, "the walk did not end at the app")
        var deep = window
        for _ in 0..<(AXOps.ancestorLimit - 4) { deep = Element(names("AXGroup"), in: deep) }
        XCTAssertFalse(secureOrUnder(Element(names("AXTextArea"), in: deep)), "a field in a deep tree was taken for a password control")
    }

    /// An element above the focus that cannot be judged, a parent that cannot be read, a cycle or a chain past the limit
    /// leaves the focus taken for one inside a password control, and the walk ends.
    func testAFocusWhoseChainCannotBeReadToItsEndMayBeInAPasswordControl() {
        let app = Element(names("AXApplication"))
        let window = Element(names("AXWindow"), in: app)
        let unread = Element([error(.failure), error(.noValue), error(.noValue), error(.noValue)], in: window)
        XCTAssertTrue(secureOrUnder(Element(names("AXStaticText"), in: unread)), "a text under an element whose role read failed was read")
        let timedOut = Element([("AXGroup" as NSString), error(.cannotComplete), error(.noValue), error(.noValue)], in: window)
        XCTAssertTrue(secureOrUnder(Element(names("AXStaticText"), in: timedOut)), "a text under an element whose read timed out was read")
        let lost = Element(names("AXGroup"), in: window)
        lost.parentFails = true
        XCTAssertTrue(secureOrUnder(Element(names("AXStaticText"), in: lost)), "a text whose chain broke off was read")
        let a = Element(names("AXGroup")), b = Element(names("AXGroup"), in: a)
        a.parent = b
        let text = Element(names("AXStaticText"), in: a)
        XCTAssertTrue(secureOrUnder(text), "a text in a cyclic tree was read")
        XCTAssertEqual(text.reads + a.reads + b.reads, AXOps.ancestorLimit, "the walk of a cyclic tree did not stop at the limit")
        var deep = window
        for _ in 0..<AXOps.ancestorLimit { deep = Element(names("AXGroup"), in: deep) }
        XCTAssertTrue(secureOrUnder(Element(names("AXStaticText"), in: deep)), "a text whose chain passed the limit was read")
        a.parent = nil
    }

    /// Notifications of one focus, as typing sends: 20 of them ask for the elements above it once and for the focus each
    /// time. Another focus is walked at once, and a focus that becomes a password control is one at once.
    func testTheElementsAboveAFocusAreAskedForOnceWhileItStays() {
        let known = cache()
        let app = Element(names("AXApplication"))
        let window = Element(names("AXWindow", "AXStandardWindow"), in: app)
        let group = Element(names("AXGroup"), in: window)
        let field = Element(names("AXTextField", title: "Name"), in: group)
        let chain = [app, window, group, field]
        for _ in 0..<20 {
            XCTAssertFalse(secureOrUnder(field, known: known), "a plain field was taken for one inside a password control")
            clock += 0.05
        }
        XCTAssertEqual(asked(chain), 2 * chain.count - 1 + 19, "AX requests of 20 notifications of one focus")
        XCTAssertEqual(field.reads, 20, "the focus was not read for each notification")
        let other = Element(names("AXTextArea"), in: group)
        var before = asked(chain)
        XCTAssertFalse(secureOrUnder(other, known: known))
        XCTAssertEqual(asked(chain + [other]) - before, 2 * chain.count - 1, "another focus was not walked at once")
        XCTAssertFalse(secureOrUnder(field, known: known))
        field.items = names("AXTextField", "AXSecureTextField")
        before = asked(chain)
        XCTAssertTrue(secureOrUnder(field, known: known), "a focus that became a password control was not one at once")
        XCTAssertEqual(asked(chain) - before, 1)
        let inner = Element(names("AXStaticText"), in: field)
        XCTAssertTrue(secureOrUnder(inner, known: known))
        before = asked([inner, field])
        XCTAssertTrue(secureOrUnder(inner, known: known), "a focus kept as inside a password control was read")
        XCTAssertEqual(asked([inner, field]) - before, 1)
    }

    /// What was found above one accessibility element answers for that element only.
    func testWhatWasFoundAboveOneElementIsNotAnotherElements() {
        let known = AncestorCache.ofElements()
        let one = AXUIElementCreateApplication(getpid()), other = AXUIElementCreateApplication(1)
        known.keep(one, false)
        XCTAssertEqual(known.verdict(AXUIElementCreateApplication(getpid())), false)
        XCTAssertNil(known.verdict(other), "a plain element's verdict answered for another element")
    }

    /// What was found above a focus is asked for again once it is `ancestorCacheSeconds` old.
    func testWhatWasFoundAboveAFocusAges() {
        let known = cache()
        let app = Element(names("AXApplication"))
        let group = Element(names("AXGroup"), in: Element(names("AXWindow"), in: app))
        let field = Element(names("AXTextField"), in: group)
        let chain = [app, group.parent!, group, field]
        XCTAssertFalse(secureOrUnder(field, known: known))
        clock += AXOps.ancestorCacheSeconds - 0.01
        var before = asked(chain)
        XCTAssertFalse(secureOrUnder(field, known: known))
        XCTAssertEqual(asked(chain) - before, 1, "what was found above a young focus was asked for again")
        clock += 0.02
        group.items = names("AXTextField", "AXSecureTextField")
        before = asked(chain)
        XCTAssertTrue(secureOrUnder(field, known: known), "a password control above an old focus was not found")
        XCTAssertEqual(asked(chain) - before, 3, "the focus, its parent and the password control")
    }

    /// An app that answers each request in 20 ms: the walk stops asking after `ancestorSeconds` and takes the focus for one
    /// in a password control, which it keeps; a deep tree that answers in 1 ms is walked to the app.
    func testTheWalkAboveAFocusEndsInTime() {
        var deep = Element(names("AXWindow"), in: Element(names("AXApplication")))
        var chain = [deep.parent!, deep]
        for _ in 0..<50 {
            deep = Element(names("AXGroup"), in: deep)
            chain.append(deep)
        }
        let field = Element(names("AXTextField"), in: deep)
        chain.append(field)
        let known = cache()
        step = 0.02
        let start = clock
        XCTAssertTrue(secureOrUnder(field, known: known), "a walk cut short took the focus for a plain field")
        XCTAssertLessThanOrEqual(asked(chain), Int(AXOps.ancestorSeconds / step) + 1, "requests of a slow walk")
        XCTAssertLessThanOrEqual(clock - start, AXOps.ancestorSeconds + step)
        let before = asked(chain)
        XCTAssertTrue(secureOrUnder(field, known: known), "a focus kept as maybe inside a password control was read")
        XCTAssertEqual(asked(chain) - before, 1)
        step = 0.001
        for element in chain { element.reads = 0; element.parentReads = 0 }
        XCTAssertFalse(secureOrUnder(field), "a deep plain field that answers quickly was taken for one in a password control")
        XCTAssertEqual(asked(chain), 2 * chain.count - 1)
    }

    /// `ax.selected_text` of a focus inside the replay panel's password field reads no selection; of one inside its plain
    /// field it does. The panel's app focus stands in for the system-wide one, which the panel never has.
    func testTheSelectionOfAFocusInsideAPasswordFieldIsNotRead() throws {
        try XCTSkipUnless(AX.trusted, "ax.selected_text reads only with the Accessibility grant")
        let panel = Process()
        panel.executableURL = Bundle(for: Self.self).bundleURL.deletingLastPathComponent().appendingPathComponent("ac-helper-testwindow")
        let input = Pipe(), output = Pipe()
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
        let pid = Int(line().split(separator: " ").first ?? "")
        XCTAssertNotNil(pid, "the replay panel did not start")
        var texts: [String: Any] = [:]
        for parent in ["secret", "field"] {
            input.fileHandleForWriting.write(Data("focus inner \(parent)\n".utf8))
            XCTAssertEqual(line(), "done")
            let outcome = AXOps.selectedText(["pid": pid ?? 0], focus: { $0.element($0.app(), kAXFocusedUIElementAttribute) })
            guard case let .success(result) = outcome else { return XCTFail("\(outcome)") }
            texts[parent] = result["text"]
        }
        XCTAssertTrue(texts["secret"] is NSNull, "the selection of a focus inside a password field was read")
        XCTAssertEqual(texts["field"] as? String, "inner", "the selection of a focus inside a plain field was not read")
    }
}
