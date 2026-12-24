import XCTest
@testable import HelperCore

/// The handlers force-cast params: only what fits ops.json reaches them.
final class OpTableTests: XCTestCase {
    private func problem(_ op: String, _ params: String) -> String? {
        C12Ops.ops.first { $0.name == op }!.problem(JSON.parse(Array(params.utf8)[...]) as! [String: Any])
    }

    func testEveryExampleRequestFits() throws {
        let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../protocol/C12-platform-helper/examples").standardizedFileURL
        var read = 0
        for file in try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        where file.lastPathComponent.hasPrefix("ok-") {
            for line in try Data(contentsOf: file).split(separator: 0x0A) {
                guard let message = JSON.parse(ArraySlice(line)) as? [String: Any], let name = message["op"] as? String,
                      let params = message["params"] as? [String: Any] else { continue }
                read += 1
                XCTAssertNil(C12Ops.ops.first { $0.name == name }?.problem(params), "\(file.lastPathComponent): \(name)")
            }
        }
        XCTAssertGreaterThan(read, 0)
    }

    func testWhatDoesNotFitIsRefused() {
        for (op, params) in [
            ("cancel", #"{}"#), ("cancel", #"{"target":"1"}"#), ("cancel", #"{"target":1.0}"#), ("cancel", #"{"target":true}"#),
            ("cancel", #"{"target":0}"#), ("workspace.watch", #"{"enabled":1}"#), ("hello", #"{"protocol":1,"client":""}"#),
            ("windows.at_point", #"{"point":{"x":1}}"#), ("windows.at_point", #"{"point":null}"#),
            ("windows.at_point", #"{"point":{"x":1,"y":2},"exclude_pids":[1,"2"]}"#),
            ("ax.watch", #"{"pid":1,"notifications":["focus","none"]}"#),
            ("ocr.recognize", #"{"image":{"format":"png","width":1,"height":1,"data":"*"}}"#),
            ("apps.activate", #"{}"#), ("apps.activate", #"{"pid":1,"app_id":"a"}"#),
        ] {
            XCTAssertNotNil(problem(op, params), "\(op) \(params)")
        }
        XCTAssertNil(problem("ax.watch", #"{"pid":null,"notifications":["focus"]}"#))
        XCTAssertEqual(problem("windows.at_point", #"{"point":{"x":1,"y":2},"exclude_pids":[1,"2"]}"#),
                       "windows.at_point.params.exclude_pids[1]: expected integer")
    }
}
