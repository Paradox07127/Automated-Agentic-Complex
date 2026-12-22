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

    /// Two reads around a second of work: the CPU totals advance by every core's time and this process's tree by
    /// what the kernel counts for it, inside the busy time.
    func testTwoReadsMeasureTheMachineAndThisProcess() throws {
        let me = Int(getpid())
        let before = ownCpuNs()
        let first = try sample([me, Int(Int32.max)])
        let started = Date()
        var spin = 0.0
        while Date().timeIntervalSince(started) < 1 { spin += sin(spin) + 1 }
        XCTAssertGreaterThan(spin, 0)
        let second = try sample([me])
        let after = ownCpuNs()

        let wall = Double(int(second["at_ns"]) - int(first["at_ns"]))
        let total = Double(int(second["cpu_total_ns"]) - int(first["cpu_total_ns"]))
        let busy = Double(int(second["cpu_busy_ns"]) - int(first["cpu_busy_ns"]))
        let cores = Double(ProcessInfo.processInfo.activeProcessorCount)
        XCTAssertEqual(total / wall, cores, accuracy: cores * 0.2)
        let mine = [first, second].map { ($0["usage"] as! [[String: Any]]).first { int($0["pid"]) == me }! }
        let worked = Double(int(mine[1]["cpu_time_ns"]) - int(mine[0]["cpu_time_ns"]))
        XCTAssertEqual(worked, after - before, accuracy: (after - before) * 0.1)
        XCTAssertLessThanOrEqual(worked, busy * 1.05)
        XCTAssertEqual((first["usage"] as! [[String: Any]]).count, 1, "a pid without a process is left out")
        XCTAssertGreaterThan(int(mine[1]["memory_bytes"]), 1 << 20)

        XCTAssertLessThan(int(second["memory_used_bytes"]), int(second["memory_total_bytes"]))
        XCTAssertGreaterThan(int(second["memory_used_bytes"]), 0)
        // Without a Metal device or an accelerator reading the helper sends null, as replay.py allows.
        if let gpu = second["gpu"] as? [String: Any], let limit = gpu["memory_total_bytes"] as? Int {
            XCTAssertGreaterThan(limit, 0)
            if let used = gpu["memory_used_bytes"] as? Int { XCTAssertLessThanOrEqual(used, limit) }
        }
    }

    private func sample(_ pids: [Int]) throws -> [String: Any] {
        let outcome = SystemUsage.usage(["pids": pids])
        guard case .success(let result) = outcome else { throw Failed(outcome: "\(outcome)") }
        return result
    }

    private func int(_ value: Any?) -> Int { value as! Int }

    private func ownCpuNs() -> Double {
        var use = rusage()
        getrusage(RUSAGE_SELF, &use)
        return Double(use.ru_utime.tv_sec + use.ru_stime.tv_sec) * 1e9 + Double(use.ru_utime.tv_usec + use.ru_stime.tv_usec) * 1e3
    }

    private struct Failed: Error { let outcome: String }
}
