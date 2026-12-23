@testable import HelperCore
import Darwin
import XCTest

final class SystemUsageTests: XCTestCase {
    func testLiveChildAppearsOnceUnderItsNearestRoot() throws {
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/bin/cat")
        let pipe = Pipe()
        child.standardInput = pipe
        try child.run()
        defer { pipe.fileHandleForWriting.closeFile(); child.waitUntilExit() }
        let me = Int(getpid()), pid = Int(child.processIdentifier)
        for roots in [[me], [me, pid, pid]] {
            let rows = try sample(roots)["usage"] as! [[String: Any]]
            let matches = rows.filter { int($0["pid"]) == pid }
            XCTAssertEqual(matches.count, 1)
            let row = try XCTUnwrap(matches.first)
            XCTAssertEqual(int(row["root_pid"]), roots.last)
            XCTAssertEqual(int(row["parent_pid"]), me)
            XCTAssertEqual(row["name"] as? String, "cat")
        }
    }

    /// The settings' resource page shows what this process and the machine did between two reads.
    func testTwoReadsMeasureTheMachineAndThisProcess() throws {
        let me = Int(getpid()), first = try sample([me, Int(Int32.max)]), started = Date()
        var spin = 0.0
        while Date().timeIntervalSince(started) < 1 { spin += sin(spin) + 1 }
        let second = try sample([me])
        func passed(_ key: String) -> Double { Double(int(second[key]) - int(first[key])) }
        let cores = Double(ProcessInfo.processInfo.activeProcessorCount)
        XCTAssertEqual(passed("cpu_total_ns") / passed("at_ns"), cores, accuracy: cores * 0.2)
        XCTAssertEqual((first["usage"] as! [[String: Any]]).count, 1, "a pid without a process is left out")
        let mine = [first, second].map { ($0["usage"] as! [[String: Any]]).first { int($0["pid"]) == me }! }
        XCTAssertGreaterThan(Double(int(mine[1]["cpu_time_ns"]) - int(mine[0]["cpu_time_ns"])), 0.3e9)
        XCTAssertLessThan(int(second["memory_used_bytes"]), int(second["memory_total_bytes"]))
    }

    private func sample(_ pids: [Int]) throws -> [String: Any] {
        let outcome = SystemUsage.usage(["pids": pids])
        guard case .success(let result) = outcome else { throw Failed(outcome: "\(outcome)") }
        return result
    }

    private func int(_ value: Any?) -> Int { value as! Int }

    private struct Failed: Error { let outcome: String }
}
