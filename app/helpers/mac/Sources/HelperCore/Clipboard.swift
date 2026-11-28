import AppKit

/// `clipboard.read`: items in the order file, then URL, then text, the concealed rule, and every item's
/// types, with no drop limits of its own.
enum Clipboard {
    /// nspasteboard.org markers of a password or a one-off item.
    static let skippedTypes: Set<String> = ["org.nspasteboard.ConcealedType", "org.nspasteboard.TransientType"]

    /// Test runs name a private pasteboard here, so that they neither read the user's clipboard nor meet the system's
    /// paste-privacy prompt.
    static let pasteboardName = ProcessInfo.processInfo.environment["AC_HELPER_PASTEBOARD"]

    /// Main thread.
    static func read(_ params: [String: Any]) -> Outcome {
        let pasteboard = pasteboardName.map { NSPasteboard(name: NSPasteboard.Name($0)) } ?? .general
        return .success(read(pasteboard, params))
    }

    static func read(_ pasteboard: NSPasteboard, _ params: [String: Any]) -> [String: Any] {
        let all = pasteboard.pasteboardItems ?? []
        if all.contains(where: { !skippedTypes.isDisjoint(with: $0.types.map(\.rawValue)) }) {
            return ["items": [Any](), "concealed": true, "truncated": false]
        }
        let limit = flag(params, "first_only") ? 1 : Int.max
        let items: [[String: Any]] = all.prefix(limit).map { item in
            var entry: [String: Any] = ["types": item.types.map(\.rawValue)]
            if let s = item.string(forType: NSPasteboard.PasteboardType("public.file-url")), let url = URL(string: s) {
                // A file reference URL (file:///.file/id=…) resolves to its path without opening the file.
                let path = ((url as NSURL).filePathURL ?? url).path
                if !path.isEmpty { entry["file"] = path }
            } else if let s = item.string(forType: NSPasteboard.PasteboardType("public.url")), !s.isEmpty {
                entry["url"] = s
            } else if let s = item.string(forType: NSPasteboard.PasteboardType("public.utf8-plain-text")), !s.isEmpty {
                entry["text"] = s
            }
            return entry
        }
        return ["items": items, "concealed": false, "truncated": false]
    }
}
