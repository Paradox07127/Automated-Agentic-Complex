import AppKit
import ApplicationServices

/// The AX limits: every message has its own timeout, and an app that timed out answers `ax_timeout` for `skipSeconds`
/// without being asked.
enum AX {
    static let probe: Float = 0.05
    static let text: Float = 0.25
    private static let skipSeconds: TimeInterval = 2
    private static let lock = NSLock()
    private static var skipUntil: [Int32: Date] = [:]
    /// The replay's switch: no grant on a Mac that has it.
    private static let deniedForTests = ProcessInfo.processInfo.environment["AC_HELPER_AX_DENIED"] != nil

    /// The non-prompting check only.
    static var trusted: Bool { !deniedForTests && AXIsProcessTrusted() }

    static func skipped(_ pid: Int32) -> Bool {
        lock.withLock {
            guard let until = skipUntil[pid] else { return false }
            if until > Date() { return true }
            skipUntil[pid] = nil
            return false
        }
    }

    static func timedOut(_ pid: Int32) {
        lock.withLock {
            skipUntil = skipUntil.filter { $0.value > Date() }
            skipUntil[pid] = Date().addingTimeInterval(skipSeconds)
        }
    }

    /// Its timeout is the whole process's, which concurrent requests share, so it is set once and never per read.
    static let systemWide: AXUIElement = {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, text)
        return system
    }()

    static let denied = Outcome.failure(code: "permission_denied", message: "the helper lacks the Accessibility grant")
    static let gone = Outcome.failure(code: "process_gone", message: "no process has that pid")

    static func timeout(_ limit: Float) -> Outcome {
        .failure(code: "ax_timeout", message: "the app did not answer within \(Int(limit * 1000)) ms", retryable: true)
    }

    static func pid(_ element: AXUIElement) -> Int32? {
        var pid: pid_t = 0
        return AXUIElementGetPid(element, &pid) == .success && pid > 0 ? pid : nil
    }

    static func livePid(_ value: Any?) -> Int32? {
        guard let pid = JSON.int(value), pid <= Int(Int32.max), Apps.alive(Int32(pid)) else { return nil }
        return Int32(pid)
    }
}

/// What tells a password control: an element's role, subrole, title and description, as one message read them.
struct Identity {
    static let attributes = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute]
    var role: String?
    var subrole: String? = nil
    var title: String? = nil
    var description: String? = nil
    /// The read had an AX error or a timeout, which may hide any of them that is nil.
    var failed = false

    var secure: Bool { AXRules.isSecure(role: role, subrole: subrole, title: title, description: description) }

    /// They name a password control or do not rule one out.
    var maybeSecure: Bool {
        guard let role, !role.isEmpty, !secure else { return true }
        return failed && (subrole == nil || AXRules.isEditable(role: role, subrole: subrole) && (title == nil || description == nil))
    }
}

extension Identity {
    /// `values` begins with the values of `attributes`.
    init(_ values: [CFTypeRef?], failed: Bool) {
        self.init(role: values[0] as? String, subrole: values[1] as? String, title: values[2] as? String,
                  description: values[3] as? String, failed: failed)
    }
}

/// One request's AX reads of one app. The first timeout puts the app on the skip list, unless `brief`, and ends the reads:
/// every later call answers nil at once.
final class AXReader {
    let pid: Int32
    private let limit: Float
    /// A look shorter than other reads allow: that it timed out says nothing for them.
    private let brief: Bool
    /// Ends the reads too, and shortens each message to the time left.
    var deadline: Date?
    private(set) var timedOut = false
    /// The failures other than a timeout or a missing value.
    private(set) var failures = 0

    init(pid: Int32, limit: Float, brief: Bool = false, deadline: Date? = nil) {
        self.pid = pid
        self.limit = limit
        self.brief = brief
        self.deadline = deadline
    }

    /// The reads of an op on the app `pid`, refused while it is on the skip list.
    convenience init(asking pid: Int32, limit: Float) throws(Outcome) {
        guard !AX.skipped(pid) else { throw AX.timeout(limit) }
        self.init(pid: pid, limit: limit)
    }

    convenience init(_ params: [String: Any], limit: Float) throws(Outcome) {
        guard AX.trusted else { throw AX.denied }
        guard let pid = AX.livePid(params["pid"]) else { throw AX.gone }
        try self.init(asking: pid, limit: limit)
    }

    func answer(_ result: [String: Any]) -> Outcome { expired ? AX.timeout(limit) : .success(result) }

    var expired: Bool { timedOut || deadline.map { Date() >= $0 } ?? false }

    func app() -> AXUIElement { AXUIElementCreateApplication(pid) }

    private func prepare(_ element: AXUIElement) -> Bool {
        guard !expired else { return false }
        if CFEqual(element, AX.systemWide) { return true }
        let left = deadline.map { Float(max(0.001, $0.timeIntervalSinceNow)) } ?? limit
        AXUIElementSetMessagingTimeout(element, min(limit, left))
        return true
    }

    @discardableResult
    func note(_ status: AXError) -> Bool {
        switch status {
        case .success: return true
        case .cannotComplete:
            timedOut = true
            if !brief { AX.timedOut(pid) }
        case .noValue, .attributeUnsupported, .parameterizedAttributeUnsupported: break
        default: failures += 1
        }
        return false
    }

    func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        guard prepare(element) else { return nil }
        var value: CFTypeRef?
        return note(AXUIElementCopyAttributeValue(element, attribute as CFString, &value)) ? value : nil
    }

    func element(_ parent: AXUIElement, _ attribute: String) -> AXUIElement? {
        guard let value = value(parent, attribute), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    func parent(_ element: AXUIElement) -> AXUIElement? { self.element(element, kAXParentAttribute) }

    func focus() -> AXUIElement? { element(app(), kAXFocusedUIElementAttribute) }

    func range(_ element: AXUIElement, _ attribute: String) -> CFRange? {
        var range = CFRange()
        guard let value = value(element, attribute), CFGetTypeID(value) == AXValueGetTypeID(),
              AXValueGetValue(value as! AXValue, .cfRange, &range) else { return nil }
        return range
    }

    func elements(_ parent: AXUIElement, _ attribute: String) -> [AXUIElement] {
        (value(parent, attribute) as? [AXUIElement]) ?? []
    }

    func string(_ element: AXUIElement, _ attribute: String) -> String? { value(element, attribute) as? String }

    func identity(_ element: AXUIElement, _ more: [String] = []) -> (id: Identity, more: [CFTypeRef?]) {
        let before = failures
        let values = attributes(element, Identity.attributes + more)
        return (identity(values, since: before), Array(values.dropFirst(Identity.attributes.count)))
    }

    /// The identity `values` begin with, read since there were `before` failures.
    func identity(_ values: [CFTypeRef?], since before: Int) -> Identity { Identity(values, failed: failures > before || timedOut) }

    func hit(_ point: CGPoint) -> AXUIElement? {
        let app = app()
        AXUIElementSetMessagingTimeout(app, limit)
        var found: AXUIElement?
        return note(AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &found)) ? found : nil
    }

    /// One message for several attributes; a missing one is nil.
    func attributes(_ element: AXUIElement, _ names: [String]) -> [CFTypeRef?] {
        let missing = [CFTypeRef?](repeating: nil, count: names.count)
        guard prepare(element) else { return missing }
        var values: CFArray?
        guard note(AXUIElementCopyMultipleAttributeValues(element, names as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &values)),
              let items = values as [AnyObject]? else { return missing }
        return self.values(items, of: names)
    }

    /// The items of a batched read; one that is an AX error is nil and noted.
    func values(_ items: [AnyObject], of names: [String]) -> [CFTypeRef?] {
        names.enumerated().map { k, name -> CFTypeRef? in
            guard k < items.count else { return nil }
            let item = items[k]
            guard CFGetTypeID(item) == AXValueGetTypeID(), AXValueGetType(item as! AXValue) == .axError else { return item }
            var status = AXError.failure
            _ = AXValueGetValue(item as! AXValue, .axError, &status)
            // AppKit's answer for a text area without a description. Counted as a failed read, it makes every plain text area
            // a possible password control.
            if status == .failure, name == kAXDescriptionAttribute, names[0] == kAXRoleAttribute, items[0] as? String == kAXTextAreaRole { return nil }
            note(status)
            return nil
        }
    }

    func parameterized(_ element: AXUIElement, _ attribute: String, _ parameter: CFTypeRef) -> CFTypeRef? {
        guard prepare(element) else { return nil }
        var value: CFTypeRef?
        return note(AXUIElementCopyParameterizedAttributeValue(element, attribute as CFString, parameter, &value)) ? value : nil
    }

    func describe(_ element: AXUIElement) -> (role: String?, subrole: String?, frame: CGRect?) {
        let v = attributes(element, [kAXRoleAttribute, kAXSubroleAttribute, kAXPositionAttribute, kAXSizeAttribute])
        return (v[0] as? String, v[1] as? String, AXReader.rect(v[2], v[3]))
    }

    /// The app's one AX window whose frame is within 2 points of `bounds`.
    func window(matching bounds: CGRect) -> AXUIElement? {
        let windows = elements(app(), kAXWindowsAttribute)
        return AXRules.matchWindow(frames: windows.map { frame($0) }, target: bounds).map { windows[$0] }
    }

    func frame(_ element: AXUIElement) -> CGRect? {
        let v = attributes(element, [kAXPositionAttribute, kAXSizeAttribute])
        return AXReader.rect(v[0], v[1])
    }

    static func rect(_ position: CFTypeRef?, _ size: CFTypeRef?) -> CGRect? {
        guard let position, CFGetTypeID(position) == AXValueGetTypeID(), let size, CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero, dimensions = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &origin), AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { return nil }
        // An app may report infinity or NaN, which the answer's JSON cannot hold.
        guard origin.x.isFinite, origin.y.isFinite, dimensions.width.isFinite, dimensions.height.isFinite else { return nil }
        return CGRect(origin: origin, size: dimensions)
    }
}

/// The rules of the AX ops that need no AX, all in CG global points.
enum AXRules {
    private static let editableRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox"]
    private static let editableSubroles: Set<String> = ["AXSearchField", "AXSecureTextField"]

    /// A role or subrole that names a secret, or an editable input control whose title or description names one.
    static func isSecure(role: String?, subrole: String?, title: String?, description: String?) -> Bool {
        let kind = [role ?? "", subrole ?? ""].joined(separator: " ").lowercased()
        if C12Ops.secureKeywords.contains(where: kind.contains) { return true }
        guard isEditable(role: role, subrole: subrole) else { return false }
        let identity = [title ?? "", description ?? ""].joined(separator: " ").lowercased()
        return C12Ops.secureKeywords.contains(where: identity.contains)
            || C12Ops.secureWords.contains { holds(identity, word: $0) }
    }

    /// Whether a page's field with these names and classes is a terminal, as uia::terminal on Windows.
    static func isTerminal(_ names: [String]) -> Bool {
        let text = names.joined(separator: " ").lowercased()
        return C12Ops.terminalWords.contains(where: text.contains)
    }

    /// `word` in `text` with no ASCII letter or digit right before or after it, as uia::holds_word on Windows.
    static func holds(_ text: String, word: String) -> Bool {
        let scalars = Array(text.unicodeScalars), letters = Array(word.unicodeScalars)
        func wordy(_ at: Int) -> Bool {
            scalars.indices.contains(at) && scalars[at].isASCII && (scalars[at].properties.isAlphabetic || ("0"..."9").contains(scalars[at]))
        }
        guard scalars.count >= letters.count else { return false }
        return (0...(scalars.count - letters.count)).contains { start in
            let end = start + letters.count
            return scalars[start..<end].elementsEqual(letters) && !wordy(start - 1) && !wordy(end)
        }
    }

    /// A secure field counts too; its value is never read.
    static func isEditable(role: String?, subrole: String?) -> Bool {
        if let role, editableRoles.contains(role) { return true }
        if let subrole, editableSubroles.contains(subrole) { return true }
        return false
    }

    /// `bounds` from AXBoundsForRange; nil when it is no usable caret for `field`.
    static func caret(bounds: CGRect?, field: CGRect) -> CGRect? {
        guard let bounds, bounds.height >= 4, field.insetBy(dx: -40, dy: -40).contains(bounds) else { return nil }
        return CGRect(x: bounds.minX, y: bounds.minY, width: max(bounds.width, 2), height: bounds.height)
    }

    /// The one frame within 2 points of `target`; nil when none or several are.
    static func matchWindow(frames: [CGRect?], target: CGRect) -> Int? {
        let matches = frames.indices.filter { frames[$0]?.near(target, 2) == true }
        return matches.count == 1 ? matches[0] : nil
    }

    static func label(_ candidates: [String?]) -> String? {
        candidates.lazy.compactMap { $0 }.first { !$0.isEmpty }
    }

    /// AXDocument as a path when it is a file URL.
    static func doc(_ raw: String?) -> String? {
        guard let raw else { return nil }
        if raw.hasPrefix("file://"), let url = URL(string: raw) { return url.path }
        return raw
    }
}

extension CGRect {
    /// Each edge and side within `points` of `other`'s.
    func near(_ other: CGRect, _ points: CGFloat) -> Bool {
        abs(minX - other.minX) <= points && abs(minY - other.minY) <= points
            && abs(width - other.width) <= points && abs(height - other.height) <= points
    }
}
