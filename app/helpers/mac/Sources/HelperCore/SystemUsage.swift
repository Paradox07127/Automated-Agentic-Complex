import Darwin
import Foundation
import IOKit
import Metal

/// `system.usage`: the machine's CPU, memory and GPU, and what each listed pid uses with the processes under it.
enum SystemUsage {
    /// The GPU's working-set limit: on unified memory the share of RAM the GPU may hold.
    static let gpuLimit: UInt64 = MTLCreateSystemDefaultDevice()?.recommendedMaxWorkingSetSize ?? 0
    static let host = mach_host_self()
    /// Each listed tree's GPU time at the previous read, for its share since then.
    static var lastGpu: [Int32: (time: UInt64, at: UInt64)] = [:]
    static let lock = NSLock()

    /// A listed pid whose process is gone, or that this helper may not read, is left out.
    static func usage(_ params: [String: Any]) -> Outcome {
        let listed = (params["pids"] as! [Any]).compactMap { JSON.int($0) }.filter { $0 <= Int(Int32.max) }.map { Int32($0) }
        let owner = owners(parents: parentTable(), roots: Set(listed))
        let gpu = accelerator()
        var trees: [Int32: (cpu: UInt64, memory: UInt64, gpu: UInt64)] = [:]
        var read = Set<Int32>()
        for (pid, root) in owner {
            guard let use = rusage(pid) else { continue }
            if pid == root { read.insert(pid) }
            let sum = trees[root] ?? (0, 0, 0)
            trees[root] = (sum.cpu + use.cpu, sum.memory + use.memory, sum.gpu + (gpu?.time[pid] ?? 0))
        }
        let at = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
        var usage: [[String: Any]] = []
        lock.lock()
        let last = lastGpu
        lastGpu = [:]
        for pid in listed where read.remove(pid) != nil {
            let tree = trees[pid]!
            var share: Double?
            if gpu != nil {
                share = last[pid].flatMap { percent(from: $0, to: (tree.gpu, at)) }
                lastGpu[pid] = (tree.gpu, at)
            }
            usage.append(["pid": Int(pid), "cpu_time_ns": Int(clamping: tree.cpu), "memory_bytes": Int(clamping: tree.memory),
                          "gpu_percent": JSON.optional(share), "gpu_memory_bytes": NSNull()])
        }
        lock.unlock()
        let cpu = cpuTimes()
        var result: [String: Any] = ["at_ns": Int(clamping: at),
                                     "cpu_busy_ns": Int(clamping: cpu.busy), "cpu_total_ns": Int(clamping: cpu.total),
                                     "memory_total_bytes": Int(clamping: ProcessInfo.processInfo.physicalMemory),
                                     "memory_used_bytes": Int(clamping: memoryUsed()), "usage": usage]
        result["gpu"] = gpu.map { ["busy_percent": JSON.optional($0.busy), "memory_total_bytes": gpuLimit > 0 ? Int(clamping: gpuLimit) : NSNull(),
                                   "memory_used_bytes": JSON.optional($0.used.map { Int(clamping: $0) })] as [String: Any] } ?? NSNull()
        return .success(result)
    }

    /// GPU time between two reads as a share of the time between them, in percent; nil when the time went back (a
    /// process of the tree ended) or did not pass.
    static func percent(from: (time: UInt64, at: UInt64), to: (time: UInt64, at: UInt64)) -> Double? {
        guard to.at > from.at, to.time >= from.time else { return nil }
        return min(100, Double(to.time - from.time) / Double(to.at - from.at) * 100)
    }

    /// Each process that is a root or has one above it, with the nearest such root; a parent loop or a chain past
    /// 256 levels ends without one.
    static func owners(parents: [Int32: Int32], roots: Set<Int32>) -> [Int32: Int32] {
        var memo: [Int32: Int32] = [:]  // 0: none
        func find(_ pid: Int32, _ depth: Int) -> Int32 {
            if roots.contains(pid) { return pid }
            if let known = memo[pid] { return known }
            memo[pid] = 0
            guard depth < 256, let parent = parents[pid], parent > 0, parent != pid else { return 0 }
            let found = find(parent, depth + 1)
            memo[pid] = found
            return found
        }
        var owner: [Int32: Int32] = [:]
        for pid in parents.keys {
            let root = find(pid, 0)
            if root != 0 { owner[pid] = root }
        }
        return owner
    }

    /// The pid of an IOUserClientCreator, `pid 712, WindowServer`.
    static func creatorPid(_ creator: String) -> Int32? {
        guard creator.hasPrefix("pid ") else { return nil }
        return Int32(creator.dropFirst(4).prefix { $0.isNumber })
    }

    /// Every process's parent.
    static func parentTable() -> [Int32: Int32] {
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0]
        var size = 0
        guard sysctl(&mib, UInt32(mib.count), nil, &size, nil, 0) == 0 else { return [:] }
        size += size / 8  // room for processes started since
        var procs = [kinfo_proc](repeating: kinfo_proc(), count: size / MemoryLayout<kinfo_proc>.stride)
        guard sysctl(&mib, UInt32(mib.count), &procs, &size, nil, 0) == 0 else { return [:] }
        var table: [Int32: Int32] = [:]
        for proc in procs.prefix(size / MemoryLayout<kinfo_proc>.stride) { table[proc.kp_proc.p_pid] = proc.kp_eproc.e_ppid }
        return table
    }

    /// CPU time and physical footprint, which on unified memory holds the process's GPU memory too.
    static func rusage(_ pid: Int32) -> (cpu: UInt64, memory: UInt64)? {
        var info = rusage_info_v2()
        let status = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_V2, $0) }
        }
        guard status == 0 else { return nil }
        let nanos = Double(info.ri_user_time + info.ri_system_time) * Processes.nanosPerTick
        return (UInt64(nanos.rounded()), info.ri_phys_footprint)
    }

    /// All cores' busy and total time since boot.
    static func cpuTimes() -> (busy: UInt64, total: UInt64) {
        var load = host_cpu_load_info()
        var count = mach_msg_type_number_t(MemoryLayout<host_cpu_load_info>.stride / MemoryLayout<integer_t>.stride)
        let status = withUnsafeMutablePointer(to: &load) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { host_statistics(host, HOST_CPU_LOAD_INFO, $0, &count) }
        }
        guard status == KERN_SUCCESS else { return (0, 0) }
        let tick = UInt64(1_000_000_000 / sysconf(_SC_CLK_TCK))
        let (user, system, idle, nice) = (UInt64(load.cpu_ticks.0), UInt64(load.cpu_ticks.1), UInt64(load.cpu_ticks.2), UInt64(load.cpu_ticks.3))
        return ((user + system + nice) * tick, (user + system + idle + nice) * tick)
    }

    /// Activity Monitor's Memory Used: app memory, wired and compressed.
    static func memoryUsed() -> UInt64 {
        var stats = vm_statistics64()
        var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64>.stride / MemoryLayout<integer_t>.stride)
        let status = withUnsafeMutablePointer(to: &stats) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { host_statistics64(host, HOST_VM_INFO64, $0, &count) }
        }
        guard status == KERN_SUCCESS else { return 0 }
        let pages = UInt64(stats.internal_page_count) - UInt64(min(stats.purgeable_count, stats.internal_page_count))
            + UInt64(stats.wire_count) + UInt64(stats.compressor_page_count)
        return pages * UInt64(vm_kernel_page_size)
    }

    /// The first IOAccelerator's utilization and in-use memory, and each process's GPU time from its user clients; nil
    /// without one, a key it lacks nil (PerformanceStatistics and AppUsage are the driver's own, not an API).
    static func accelerator() -> (busy: Double?, used: UInt64?, time: [Int32: UInt64])? {
        var services: io_iterator_t = 0
        guard IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOAccelerator"), &services) == KERN_SUCCESS else { return nil }
        defer { IOObjectRelease(services) }
        while true {
            let service = IOIteratorNext(services)
            guard service != 0 else { return nil }
            defer { IOObjectRelease(service) }
            guard let stats = property(service, "PerformanceStatistics") as? [String: Any] else { continue }
            var time: [Int32: UInt64] = [:]
            var children: io_iterator_t = 0
            if IORegistryEntryGetChildIterator(service, kIOServicePlane, &children) == KERN_SUCCESS {
                var child = IOIteratorNext(children)
                while child != 0 {
                    if let creator = property(child, "IOUserClientCreator") as? String, let pid = creatorPid(creator),
                       let apps = property(child, "AppUsage") as? [[String: Any]] {
                        time[pid, default: 0] += apps.reduce(0) { $0 + (($1["accumulatedGPUTime"] as? NSNumber)?.uint64Value ?? 0) }
                    }
                    IOObjectRelease(child)
                    child = IOIteratorNext(children)
                }
                IOObjectRelease(children)
            }
            let used = (stats["In use system memory"] as? NSNumber)?.uint64Value
            return ((stats["Device Utilization %"] as? NSNumber)?.doubleValue, used, time)
        }
    }

    static func property(_ entry: io_registry_entry_t, _ key: String) -> Any? {
        IORegistryEntryCreateCFProperty(entry, key as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue()
    }
}
