import AppKit

/// `clipboard.read`: the first item's types, and its text when it is neither a file nor a URL; nothing of a pasteboard with
/// a concealed item.
enum Clipboard {
    /// nspasteboard.org markers of a password or a one-off item.
    static let skippedTypes: Set<String> = ["org.nspasteboard.ConcealedType", "org.nspasteboard.TransientType"]

    /// Test runs name a private pasteboard here, so that they neither read the user's clipboard nor meet the system's
    /// paste-privacy prompt.
    static var pasteboardName = ProcessInfo.processInfo.environment["AC_HELPER_PASTEBOARD"]

    /// Main thread.
    static func read(_: [String: Any]) -> Outcome {
        let pasteboard = pasteboardName.map { NSPasteboard(name: NSPasteboard.Name($0)) } ?? .general
        return .success(read(pasteboard))
    }

    static func read(_ pasteboard: NSPasteboard) -> [String: Any] {
        let all = pasteboard.pasteboardItems ?? []
        if all.contains(where: { !skippedTypes.isDisjoint(with: $0.types.map(\.rawValue)) }) {
            return ["items": [Any]()]
        }
        let items: [[String: Any]] = all.prefix(1).map { item in
            func string(_ type: String) -> String? {
                item.string(forType: NSPasteboard.PasteboardType(type)).flatMap { $0.isEmpty ? nil : $0 }
            }
            var entry: [String: Any] = ["types": item.types.map(\.rawValue)]
            // The text beside a file or a URL is its name.
            if string("public.file-url") == nil, string("public.url") == nil { entry["text"] = string("public.utf8-plain-text") }
            return entry
        }
        return ["items": items]
    }
}
