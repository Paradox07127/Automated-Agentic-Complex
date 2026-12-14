// system.usage: the machine's CPU, memory and GPU, and what each listed pid uses with the processes under it. The GPU
// is the one DXGI lists first for high performance, the adapter the renderer draws on (device.cpp).
#define NOMINMAX
#include <windows.h>
#include <dxgi1_6.h>
#include <pdh.h>
#include <pdhmsg.h>
#include <psapi.h>
#include <tlhelp32.h>
#include <wrl/client.h>

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <map>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "json.h"
#include "ops.h"
#include "win32.h"

namespace {

using namespace win32;

// An adapter with less dedicated memory than this is an integrated GPU, whose dedicated segment is carved from RAM.
constexpr uint64_t kDedicatedMin = 512ull << 20;

struct Adapter {
    std::wstring luid;  // as the GPU counters' instances spell it, lower case: luid_0x<high>_0x<low>
    uint64_t dedicated = 0;
};

const std::optional<Adapter>& adapter() {
    static const std::optional<Adapter> found = [] () -> std::optional<Adapter> {
        Microsoft::WRL::ComPtr<IDXGIFactory6> factory;
        Microsoft::WRL::ComPtr<IDXGIAdapter1> first;
        DXGI_ADAPTER_DESC1 desc{};
        if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory))) ||
            FAILED(factory->EnumAdapterByGpuPreference(0, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, IID_PPV_ARGS(&first))) ||
            FAILED(first->GetDesc1(&desc)) || (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) {
            return std::nullopt;
        }
        wchar_t luid[40] = {};
        std::swprintf(luid, 40, L"luid_0x%08lx_0x%08lx", static_cast<unsigned long>(desc.AdapterLuid.HighPart),
                      static_cast<unsigned long>(desc.AdapterLuid.LowPart));
        return Adapter{luid, static_cast<uint64_t>(desc.DedicatedVideoMemory)};
    }();
    return found;
}

// The pid of an instance named pid_<pid>_..., else 0.
DWORD instance_pid(const std::wstring& name) {
    if (name.compare(0, 4, L"pid_") != 0) return 0;
    return static_cast<DWORD>(std::wcstoul(name.c_str() + 4, nullptr, 10));
}

// Each process that is a root or has one above it, with the nearest such root; a parent loop or a chain past 256
// levels ends without one.
std::map<DWORD, DWORD> owners(const std::map<DWORD, DWORD>& parents, const std::set<DWORD>& roots) {
    std::map<DWORD, DWORD> memo;  // 0: none
    std::map<DWORD, DWORD> owner;
    for (const auto& entry : parents) {
        std::vector<DWORD> chain;
        DWORD pid = entry.first, found = 0;
        while (chain.size() < 256) {
            if (roots.count(pid)) {
                found = pid;
                break;
            }
            auto known = memo.find(pid);
            if (known != memo.end()) {
                found = known->second;
                break;
            }
            chain.push_back(pid);
            memo[pid] = 0;
            auto parent = parents.find(pid);
            if (parent == parents.end() || parent->second == 0 || parent->second == pid) break;
            pid = parent->second;
        }
        for (DWORD link : chain) memo[link] = found;
        if (found) owner[entry.first] = found;
    }
    return owner;
}

std::map<DWORD, DWORD> parent_table(std::map<DWORD, std::string>& names) {
    std::map<DWORD, DWORD> table;
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return table;
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof entry;
    for (BOOL more = Process32FirstW(snapshot, &entry); more; more = Process32NextW(snapshot, &entry)) {
        names[entry.th32ProcessID] = utf8(entry.szExeFile);
        table[entry.th32ProcessID] = entry.th32ParentProcessID;
    }
    CloseHandle(snapshot);
    return table;
}

// CPU time in ns and the private working set, Task Manager's Memory column; nullopt when gone or unreadable.
std::optional<std::pair<uint64_t, uint64_t>> process_use(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return std::nullopt;
    std::optional<std::pair<uint64_t, uint64_t>> use;
    DWORD code = 0;
    FILETIME created, exited, kernel, user;
    PROCESS_MEMORY_COUNTERS_EX2 memory{};
    if (GetExitCodeProcess(process, &code) && code == STILL_ACTIVE &&
        GetProcessTimes(process, &created, &exited, &kernel, &user) &&
        GetProcessMemoryInfo(process, reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&memory), sizeof memory)) {
        use = std::make_pair((ticks(kernel) + ticks(user)) * 100, static_cast<uint64_t>(memory.PrivateWorkingSetSize));
    }
    CloseHandle(process);
    return use;
}

// A counter's raw values by instance; empty when unreadable.
std::vector<std::pair<std::wstring, int64_t>> raw_values(PDH_HCOUNTER counter) {
    std::vector<std::pair<std::wstring, int64_t>> values;
    DWORD bytes = 0, count = 0;
    if (static_cast<DWORD>(PdhGetRawCounterArrayW(counter, &bytes, &count, nullptr)) != PDH_MORE_DATA) return values;
    std::vector<BYTE> buffer(bytes);
    auto* items = reinterpret_cast<PDH_RAW_COUNTER_ITEM_W*>(buffer.data());
    if (PdhGetRawCounterArrayW(counter, &bytes, &count, items) != ERROR_SUCCESS) return values;
    for (DWORD k = 0; k < count; ++k) {
        DWORD valid = items[k].RawValue.CStatus;
        if (valid == PDH_CSTATUS_VALID_DATA || valid == PDH_CSTATUS_NEW_DATA) {
            values.emplace_back(lower(items[k].szName), items[k].RawValue.FirstValue);
        }
    }
    return values;
}

// The dedicated GPU memory in use on the whole adapter and by each process, in bytes, as of now.
struct GpuMemory {
    std::optional<uint64_t> adapter;
    std::map<DWORD, uint64_t> by_pid;
};

GpuMemory gpu_memory(const std::wstring& luid) {
    static std::mutex lock;
    static PDH_HQUERY query = nullptr;
    static PDH_HCOUNTER adapter_counter = nullptr, process_counter = nullptr;
    std::lock_guard<std::mutex> hold(lock);
    if (!query && (PdhOpenQueryW(nullptr, 0, &query) != ERROR_SUCCESS ||
                   PdhAddEnglishCounterW(query, L"\\GPU Adapter Memory(*)\\Dedicated Usage", 0, &adapter_counter) !=
                       ERROR_SUCCESS ||
                   PdhAddEnglishCounterW(query, L"\\GPU Process Memory(*)\\Dedicated Usage", 0, &process_counter) !=
                       ERROR_SUCCESS)) {
        adapter_counter = process_counter = nullptr;
    }
    GpuMemory memory;
    if (!process_counter || PdhCollectQueryData(query) != ERROR_SUCCESS) return memory;
    for (const auto& [name, value] : raw_values(adapter_counter)) {
        if (name.compare(0, luid.size(), luid) == 0) memory.adapter = memory.adapter.value_or(0) + static_cast<uint64_t>(value);
    }
    for (const auto& [name, value] : raw_values(process_counter)) {
        DWORD pid = instance_pid(name);
        if (pid && name.find(L"_" + luid + L"_") != std::wstring::npos) memory.by_pid[pid] += static_cast<uint64_t>(value);
    }
    return memory;
}

}  // namespace

std::optional<std::vector<GpuEngineUse>> gpu_engine_use() {
    static std::mutex lock;
    static PDH_HQUERY query = nullptr;
    static PDH_HCOUNTER counter = nullptr;
    static bool opened = false;
    static uint64_t collected = 0;  // the tick of the last collection
    static std::optional<std::vector<GpuEngineUse>> last;
    std::lock_guard<std::mutex> hold(lock);
    if (!opened) {
        opened = true;
        if (PdhOpenQueryW(nullptr, 0, &query) != ERROR_SUCCESS ||
            PdhAddEnglishCounterW(query, L"\\GPU Engine(*)\\Utilization Percentage", 0, &counter) != ERROR_SUCCESS) {
            counter = nullptr;
        }
    }
    uint64_t now = GetTickCount64();
    if (!counter || (collected && now - collected < 1000)) return last;
    bool first = collected == 0;
    collected = now;
    last.reset();
    if (PdhCollectQueryData(query) != ERROR_SUCCESS || first) return last;
    DWORD bytes = 0, count = 0;
    if (static_cast<DWORD>(PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &bytes, &count, nullptr)) != PDH_MORE_DATA) {
        return last;
    }
    std::vector<BYTE> buffer(bytes);
    auto* items = reinterpret_cast<PDH_FMT_COUNTERVALUE_ITEM_W*>(buffer.data());
    if (PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &bytes, &count, items) != ERROR_SUCCESS) return last;
    std::vector<GpuEngineUse> engines;
    for (DWORD k = 0; k < count; ++k) {
        DWORD valid = items[k].FmtValue.CStatus;
        if (valid == PDH_CSTATUS_VALID_DATA || valid == PDH_CSTATUS_NEW_DATA) {
            engines.push_back({items[k].szName, items[k].FmtValue.doubleValue});
        }
    }
    last = std::move(engines);
    return last;
}

// A listed pid whose process is gone, or that this helper may not open, is left out. GPU use is the busiest engine of
// the adapter: the whole adapter's from every process on it, each process's from its own counters.
Outcome system_usage(const json::Value& params) {
    std::vector<DWORD> listed;
    for (const json::Value& pid : params.get("pids")->values) {
        if (pid.i <= static_cast<int64_t>(MAXDWORD)) listed.push_back(static_cast<DWORD>(pid.i));
    }
    std::map<DWORD, std::string> names;
    const auto parents = parent_table(names);
    const auto owner = owners(parents, std::set<DWORD>(listed.begin(), listed.end()));
    const std::optional<Adapter>& gpu = adapter();
    std::optional<std::vector<GpuEngineUse>> engines = gpu ? gpu_engine_use() : std::nullopt;
    GpuMemory memory = gpu && gpu->dedicated >= kDedicatedMin ? gpu_memory(gpu->luid) : GpuMemory{};

    struct Reading {
        uint64_t cpu = 0, memory = 0, gpu_memory = 0;
        std::map<std::wstring, double> engines;  // by luid_..._eng_<n>
    };
    std::map<DWORD, Reading> readings;
    for (const auto& entry : owner) {
        const DWORD pid = entry.first;
        std::optional<std::pair<uint64_t, uint64_t>> use = process_use(pid);
        if (!use) continue;
        Reading& reading = readings[pid];
        reading.cpu = use->first;
        reading.memory = use->second;
        auto held = memory.by_pid.find(pid);
        if (held != memory.by_pid.end()) reading.gpu_memory = held->second;
    }
    std::map<std::wstring, double> adapter_engines, app_engines;
    if (engines) {
        for (const GpuEngineUse& engine : *engines) {
            std::wstring name = lower(engine.instance);
            size_t at = name.find(gpu->luid);
            if (at == std::wstring::npos) continue;
            std::wstring key = name.substr(at, name.find(L"_engtype_") - at);
            adapter_engines[key] += engine.percent;
            auto process = readings.find(instance_pid(name));
            if (process != readings.end()) {
                process->second.engines[key] += engine.percent;
                app_engines[key] += engine.percent;
            }
        }
    }
    auto busiest = [](const std::map<std::wstring, double>& by_engine) {
        double most = 0;
        for (const auto& entry : by_engine) most = std::max(most, entry.second);
        return std::min(100.0, most);
    };

    json::Value usage = json::array();
    for (const auto& [pid, reading] : readings) {
        json::Value entry = json::object();
        entry.set("pid", json::integer(pid));
        entry.set("root_pid", json::integer(owner.at(pid)));
        entry.set("parent_pid", json::integer(parents.at(pid)));
        entry.set("name", json::str(names.at(pid)));
        entry.set("cpu_time_ns", json::integer(static_cast<int64_t>(reading.cpu)));
        entry.set("memory_bytes", json::integer(static_cast<int64_t>(reading.memory)));
        entry.set("gpu_percent", engines ? json::number(busiest(reading.engines)) : json::null());
        entry.set("gpu_memory_bytes", memory.adapter ? json::integer(static_cast<int64_t>(reading.gpu_memory)) : json::null());
        usage.push(std::move(entry));
    }

    json::Value result = json::object();
    LARGE_INTEGER counter{}, frequency{};
    QueryPerformanceCounter(&counter);
    QueryPerformanceFrequency(&frequency);
    result.set("at_ns", json::integer(static_cast<int64_t>(
        static_cast<double>(counter.QuadPart) * 1e9 / static_cast<double>(frequency.QuadPart))));
    FILETIME idle{}, kernel{}, user{};
    uint64_t total = 0, busy = 0;
    if (GetSystemTimes(&idle, &kernel, &user)) {  // kernel time includes idle time
        total = (ticks(kernel) + ticks(user)) * 100;
        busy = total - ticks(idle) * 100;
    }
    result.set("cpu_busy_ns", json::integer(static_cast<int64_t>(busy)));
    result.set("cpu_total_ns", json::integer(static_cast<int64_t>(total)));
    MEMORYSTATUSEX status{};
    status.dwLength = sizeof status;
    GlobalMemoryStatusEx(&status);
    result.set("memory_total_bytes", json::integer(static_cast<int64_t>(status.ullTotalPhys)));
    result.set("memory_used_bytes", json::integer(static_cast<int64_t>(status.ullTotalPhys - status.ullAvailPhys)));
    if (gpu) {
        json::Value g = json::object();
        g.set("app_percent", engines ? json::number(busiest(app_engines)) : json::null());
        g.set("busy_percent", engines ? json::number(busiest(adapter_engines)) : json::null());
        bool vram = memory.adapter.has_value();
        g.set("memory_total_bytes", vram ? json::integer(static_cast<int64_t>(gpu->dedicated)) : json::null());
        g.set("memory_used_bytes", vram ? json::integer(static_cast<int64_t>(*memory.adapter)) : json::null());
        result.set("gpu", std::move(g));
    } else {
        result.set("gpu", json::null());
    }
    result.set("usage", std::move(usage));
    return success(std::move(result));
}
