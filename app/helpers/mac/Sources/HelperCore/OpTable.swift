import Foundation

/// One op of ops.json and the check of its params: a handler reads params that fit.
struct Op {
    let name: String
    private let params: Shape
    /// ops.json "params_one_of": exactly one of these keys is there.
    private let oneOf: [String]

    init(_ name: String, _ params: String, oneOf: [String] = []) {
        self.name = name
        self.params = try! JSONDecoder().decode(Shape.self, from: Data(params.utf8))
        self.oneOf = oneOf
    }

    /// The first problem of `value`; nil when it fits.
    func problem(_ value: [String: Any]) -> String? {
        if let problem = params.problem(value, "\(name).params") { return problem }
        if !oneOf.isEmpty, oneOf.filter({ value[$0] != nil }).count != 1 {
            return "\(name).params needs exactly one of \(oneOf.joined(separator: ", "))"
        }
        return nil
    }
}

/// The JSON Schema keywords that params use (gen_c12.py's CHECKED).
private final class Shape: Decodable {
    let type: [String]
    let required: [String]?
    let properties: [String: Shape]?
    let items: Shape?
    let `enum`: [String]?
    let minimum: Double?
    let minLength: Int?
    let contentEncoding: String?

    private static func fits(_ value: Any, _ type: String) -> Bool {
        switch type {
        case "string": value is String
        case "integer": JSON.int(value) != nil
        case "number": JSON.number(value) != nil
        case "boolean": JSON.isBool(value)
        case "object": value is [String: Any]
        case "array": value is [Any]
        default: value is NSNull
        }
    }

    func problem(_ value: Any, _ path: String) -> String? {
        guard type.contains(where: { Self.fits(value, $0) }) else { return "\(path): expected \(type.joined(separator: " or "))" }
        if let minimum, let n = JSON.number(value), n < minimum { return "\(path): below \(minimum)" }
        if let text = value as? String {
            if let choices = self.enum, !choices.contains(text) { return "\(path): expected one of \(choices.joined(separator: ", "))" }
            if let minLength, text.unicodeScalars.count < minLength { return "\(path): shorter than \(minLength) characters" }
            // The standard alphabet, padded to a multiple of 4.
            if contentEncoding == "base64", Data(base64Encoded: text) == nil { return "\(path): not base64" }
        } else if let fields = value as? [String: Any] {
            if let missing = required?.first(where: { fields[$0] == nil }) { return "\(path): missing \(missing)" }
            for (key, item) in fields {
                if let problem = properties?[key]?.problem(item, "\(path).\(key)") { return problem }
            }
        } else if let items, let list = value as? [Any] {
            for (index, item) in list.enumerated() {
                if let problem = items.problem(item, "\(path)[\(index)]") { return problem }
            }
        }
        return nil
    }
}
