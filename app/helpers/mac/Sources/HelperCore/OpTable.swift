import Foundation

/// An op of the generated `C12Ops` table and the ops.json check of its params.
enum OpTable {
    static func find(_ name: String) -> C12Ops.Op? { C12Ops.ops.first { $0.name == name } }

    /// nil when the params fit the op's params, else the first problem.
    static func paramsError(_ op: C12Ops.Op, _ params: [String: Any]) -> String? { op.params(params) }

    /// Python's base64.b64decode(validate=True): the standard alphabet, padded to a multiple of 4.
    static func isBase64(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        guard bytes.count % 4 == 0 else { return false }
        var padding = 0
        for c in bytes {
            if c == UInt8(ascii: "=") {
                padding += 1
                continue
            }
            let letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 43 || c == 47
            if !letter || padding > 0 { return false }
        }
        return padding <= 2
    }
}
