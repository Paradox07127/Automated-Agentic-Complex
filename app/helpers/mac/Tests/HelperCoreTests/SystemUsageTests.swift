@testable import HelperCore
import Darwin
import XCTest

final class SystemUsageTests: XCTestCase {
    func testEachProcessCountsToItsNearestListedAncestor() {
        // 1 ─ 10 ─ 11 ─ 12, 10 ─ 13; 20 and 21 name each other.
        let parents: [Int32: Int32] = [1: 0, 10: 1, 11: 10, 12: 11, 13: 10, 20: 21, 21: 20]
        XCTAssertEqual(SystemUsage.owners(parents: parents, roots: [10, 11]), [10: 10, 13: 10, 11: 11, 12: 11])
        XCTAssertEqual(SystemUsage.owners(parents: parents, roots: [99]), [:])
    }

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

    func testCreatorPid() {
        XCTAssertEqual(SystemUsage.creatorPid("pid 712, WindowServer"), 712)
        XCTAssertNil(SystemUsage.creatorPid("WindowServer"))
    }

    func testGpuShareBetweenTwoReads() {
        XCTAssertEqual(SystemUsage.percent(from: (time: 100, at: 1_000), to: (time: 600, at: 2_000)), 50)
        XCTAssertNil(SystemUsage.percent(from: (time: 600, at: 1_000), to: (time: 100, at: 2_000)), "a process of the tree ended")
        XCTAssertNil(SystemUsage.percent(from: (time: 100, at: 1_000), to: (time: 100, at: 1_000)))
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
        let gpu = try XCTUnwrap(second["gpu"] as? [String: Any])
        XCTAssertGreaterThan(int(gpu["memory_total_bytes"]), 0)
        XCTAssertLessThan(int(gpu["memory_used_bytes"]), int(second["memory_total_bytes"]))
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
