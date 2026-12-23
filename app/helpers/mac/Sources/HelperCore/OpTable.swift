import Foundation

/// What the generated `C12Ops` table asks of its caller.
enum OpTable {
    /// The standard alphabet, padded to a multiple of 4.
    static func isBase64(_ text: String) -> Bool { Data(base64Encoded: text) != nil }
}
