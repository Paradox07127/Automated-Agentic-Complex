// Win32 helpers that more than one ops file uses.
#pragma once

#define NOMINMAX
#include <windows.h>
#include <appmodel.h>
#include <dwmapi.h>
#include <propsys.h>
#include <psapi.h>
#include <shellapi.h>
#include <tlhelp32.h>
#include <windows.foundation.h>
#include <winver.h>
#include <wrl/client.h>
#include <wrl/event.h>
#include <wrl/wrappers/corewrappers.h>

#include <cstdint>
#include <cwchar>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "json.h"
#include "window_rules.h"

namespace win32 {


// A null HANDLE is none, as CreateEventW and OpenProcess fail.
using Handle = Microsoft::WRL::Wrappers::HandleT<Microsoft::WRL::Wrappers::HandleTraits::HANDLENullTraits>;

// Null when pid is gone or may not be opened.
inline Handle open_process(DWORD pid) { return Handle(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid)); }

// dwExtraInfo of control.act's input, which input.watch skips: the Mac helper's marker cut to Raw Input's 32 bits.
constexpr ULONG kInputMarker = 0x44464355;

inline std::string utf8(const wchar_t* text, size_t length) {
    int bytes = WideCharToMultiByte(CP_UTF8, 0, text, static_cast<int>(length), nullptr, 0, nullptr, nullptr);
    std::string out(static_cast<size_t>(bytes), '\0');
    WideCharToMultiByte(CP_UTF8, 0, text, static_cast<int>(length), out.data(), bytes, nullptr, nullptr);
    return out;
}

inline std::string utf8(const std::wstring& text) { return utf8(text.data(), text.size()); }

inline std::wstring wide(const std::string& text) {
    int chars = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
    std::wstring out(static_cast<size_t>(chars), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), chars);
    return out;
}

// deadline is a GetTickCount64 tick. False, the operation cancelled, unless it completed.
template <typename T>
bool await(ABI::Windows::Foundation::IAsyncOperation<T>* operation, ULONGLONG deadline) {
    namespace foundation = ABI::Windows::Foundation;
    Microsoft::WRL::ComPtr<foundation::IAsyncInfo> info;
    if (!operation || FAILED(operation->QueryInterface(IID_PPV_ARGS(&info)))) return false;
    // The handler may run after a timeout, so it shares the event.
    auto done = std::make_shared<Handle>(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    auto handler = Microsoft::WRL::Callback<foundation::IAsyncOperationCompletedHandler<T>>(
        [done](foundation::IAsyncOperation<T>*, foundation::AsyncStatus) {
            SetEvent(done->Get());
            return S_OK;
        });
    if (FAILED(operation->put_Completed(handler.Get()))) return false;
    ULONGLONG now = GetTickCount64();
    if (WaitForSingleObject(done->Get(), deadline > now ? static_cast<DWORD>(deadline - now) : 0) != WAIT_OBJECT_0) {
        info->Cancel();
        return false;
    }
    foundation::AsyncStatus status = foundation::AsyncStatus::Started;
    return SUCCEEDED(info->get_Status(&status)) && status == foundation::AsyncStatus::Completed;
}

// Declare it before the COM objects it outlives.
struct Com : Microsoft::WRL::Wrappers::RoInitializeWrapper {
    Com() : RoInitializeWrapper(RO_INIT_MULTITHREADED) {}
};

inline json::Value rect(const RECT& r) {
    return json::object({
        {"x", json::integer(r.left)},
        {"y", json::integer(r.top)},
        {"width", json::integer(r.right - r.left)},
        {"height", json::integer(r.bottom - r.top)},
    });
}

inline bool flag(const json::Value& params, const char* key) {
    const json::Value* v = params.get(key);
    return v && v->b;
}

inline json::Value handle_id(const void* handle) {
    return json::integer(static_cast<int64_t>(reinterpret_cast<uintptr_t>(handle)));
}

inline uint64_t ticks(const FILETIME& t) {
    return (static_cast<uint64_t>(t.dwHighDateTime) << 32) | t.dwLowDateTime;
}

// FILETIME counts 100 ns from 1601-01-01.
inline double unix_seconds(const FILETIME& t) {
    return (static_cast<double>(ticks(t)) - 116444736000000000.0) / 1e7;
}

inline std::wstring base_name(const std::wstring& path) {
    size_t slash = path.find_last_of(L"\\/");
    return slash == std::wstring::npos ? path : path.substr(slash + 1);
}

inline std::wstring stem(const std::wstring& name) {
    size_t dot = name.find_last_of(L'.');
    return dot == std::wstring::npos || dot == 0 ? name : name.substr(0, dot);
}

inline std::wstring lower(std::wstring text) {
    if (!text.empty()) CharLowerBuffW(text.data(), static_cast<DWORD>(text.size()));
    return text;
}

inline std::wstring exe_path() {
    std::wstring path(32768, L'\0');
    path.resize(GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size())));
    return path;
}

struct ProcessUse {
    uint64_t cpu_ns = 0;
    uint64_t private_bytes = 0;  // the private working set, Task Manager's Memory column
};

// nullopt when it is gone or unreadable.
inline std::optional<ProcessUse> process_use(DWORD pid) {
    Handle process = open_process(pid);
    DWORD code = 0;
    FILETIME created, exited, kernel, user;
    PROCESS_MEMORY_COUNTERS_EX2 memory{};
    if (!GetExitCodeProcess(process.Get(), &code) || code != STILL_ACTIVE ||
        !GetProcessTimes(process.Get(), &created, &exited, &kernel, &user) ||
        !GetProcessMemoryInfo(process.Get(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&memory), sizeof memory)) {
        return std::nullopt;
    }
    return ProcessUse{(ticks(kernel) + ticks(user)) * 100, memory.PrivateWorkingSetSize};
}

inline std::wstring image_path(HANDLE process) {
    std::wstring path(32768, L'\0');
    DWORD size = static_cast<DWORD>(path.size());
    if (!QueryFullProcessImageNameW(process, 0, path.data(), &size)) return {};
    path.resize(size);
    return path;
}

// The AUMID of a packaged app's process; empty for other processes.
inline std::wstring package_app_id(HANDLE process) {
    wchar_t id[APPLICATION_USER_MODEL_ID_MAX_LENGTH] = {};
    UINT32 length = APPLICATION_USER_MODEL_ID_MAX_LENGTH;
    return GetApplicationUserModelId(process, &length, id) == ERROR_SUCCESS ? id : std::wstring();
}

inline std::wstring file_description(const std::wstring& path) {
    DWORD ignored = 0;
    DWORD size = GetFileVersionInfoSizeW(path.c_str(), &ignored);
    if (!size) return {};
    std::vector<BYTE> data(size);
    if (!GetFileVersionInfoW(path.c_str(), 0, size, data.data())) return {};
    struct Language { WORD language, code_page; };
    Language* languages = nullptr;
    UINT bytes = 0;
    if (!VerQueryValueW(data.data(), L"\\VarFileInfo\\Translation", reinterpret_cast<void**>(&languages), &bytes) ||
        bytes < sizeof(Language)) {
        return {};
    }
    wchar_t key[64];
    swprintf(key, 64, L"\\StringFileInfo\\%04x%04x\\FileDescription", languages[0].language, languages[0].code_page);
    wchar_t* text = nullptr;
    UINT length = 0;
    if (!VerQueryValueW(data.data(), key, reinterpret_cast<void**>(&text), &length) || !length) return {};
    std::wstring description(text, wcsnlen(text, length));
    size_t last = description.find_last_not_of(L' ');
    return last == std::wstring::npos ? std::wstring() : description.substr(0, last + 1);
}

// file_description, kept across requests until the file changes.
inline std::wstring kept_description(const std::wstring& path) {
    struct Kept {
        uint64_t modified;
        std::wstring text;
    };
    static std::mutex lock;  // each request has its own thread; free while a file is read, which can take long
    static std::map<std::wstring, Kept> all;
    WIN32_FILE_ATTRIBUTE_DATA file{};
    GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &file);
    const uint64_t modified = ticks(file.ftLastWriteTime);
    {
        std::lock_guard<std::mutex> hold(lock);
        auto found = all.find(path);
        if (found != all.end() && found->second.modified == modified) return found->second.text;
    }
    Kept read{modified, file_description(path)};
    std::lock_guard<std::mutex> hold(lock);
    // Programs that ended leave with all the others, and those still running are read again.
    if (all.size() >= 256) all.clear();
    return (all[path] = std::move(read)).text;
}

// The AUMID of a packaged app, else the lower-case executable name.
inline std::wstring app_id_of(HANDLE process, const std::wstring& exe) {
    std::wstring id = package_app_id(process);
    return id.empty() ? lower(exe) : id;
}

inline DWORD owner_pid(HWND hwnd) {
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    return pid;
}

// GetWindowTextW reads another process's caption without sending it a message, so a hung window cannot block this.
inline std::string window_title(HWND hwnd) {
    wchar_t title[1024] = {};
    return utf8(title, static_cast<size_t>(GetWindowTextW(hwnd, title, 1024)));
}

// Null without a window there.
inline HWND root_at(POINT p) { return GetAncestor(WindowFromPoint(p), GA_ROOT); }
inline HWND front_root() { return GetAncestor(GetForegroundWindow(), GA_ROOT); }

// The AUMID the taskbar groups hwnd by (Chrome's, Edge's, a Store app's frame); empty without one.
inline std::wstring window_app_id(HWND hwnd) {
    // PKEY_AppUserModel_ID, spelled out so that no library has to define it.
    constexpr PROPERTYKEY key = {{0x9f4c2855, 0x9f79, 0x4b39, {0xa8, 0xd0, 0xe1, 0xd4, 0x2d, 0xe1, 0xd5, 0xf3}}, 5};
    Com com;
    Microsoft::WRL::ComPtr<IPropertyStore> store;
    std::wstring id;
    if (FAILED(SHGetPropertyStoreForWindow(hwnd, IID_PPV_ARGS(&store)))) return id;
    PROPVARIANT value;
    PropVariantInit(&value);
    if (SUCCEEDED(store->GetValue(key, &value)) && value.vt == VT_LPWSTR && value.pwszVal) id = value.pwszVal;
    PropVariantClear(&value);
    return id;
}

struct App {
    json::Value name, app_id, exe, path, launched_at;
};

class Apps {
public:
    // Without names App::name is null, which spares a look at every program's file.
    explicit Apps(bool names = true) : names_(names) {}

    // exe: the executable name when the caller has it (a process this helper may not open still has one).
    const App& get(DWORD pid, const std::wstring& exe = {}) {
        auto found = apps_.find(pid);
        if (found != apps_.end()) return found->second;
        return apps_[pid] = look_up(pid, exe);
    }

    // ApplicationFrameHost.exe owns the Store apps' windows: name, app id and exe are those of the app inside.
    App of(HWND hwnd, DWORD pid, bool titles) {
        App app = get(pid);
        wchar_t type[32] = {};
        if (!GetClassNameW(hwnd, type, 32) || std::wcscmp(type, L"ApplicationFrameWindow") != 0) return app;
        std::wstring id = window_app_id(hwnd);
        if (!id.empty()) app.app_id = json::str(utf8(id));
        HWND inside = FindWindowExW(hwnd, nullptr, L"Windows.UI.Core.CoreWindow", nullptr);
        app.name = inside ? get(owner_pid(inside)).name : titles ? json::str(window_title(hwnd)) : json::null();
        app.exe = inside ? get(owner_pid(inside)).exe : json::null();
        return app;
    }

private:
    App look_up(DWORD pid, std::wstring exe) {
        App app;
        Handle process = open_process(pid);
        const std::wstring path = image_path(process.Get());
        FILETIME created, exited, kernel, user;
        if (GetProcessTimes(process.Get(), &created, &exited, &kernel, &user)) {
            app.launched_at = json::number(unix_seconds(created));
        }
        if (!path.empty()) {
            exe = base_name(path);
            app.path = json::str(utf8(path));
        }
        if (!exe.empty()) app.exe = json::str(utf8(exe));
        const std::wstring id = app_id_of(process.Get(), exe);
        if (!id.empty()) app.app_id = json::str(utf8(id));
        if (!names_) return app;
        std::wstring name = kept_description(path);
        if (name.empty()) name = stem(exe);
        if (!name.empty()) app.name = json::str(utf8(name));
        return app;
    }

    bool names_;
    std::map<DWORD, App> apps_;
};

// The key is down now; every key reads up while another desktop (the lock screen, a UAC prompt) has the input.
inline bool key_down(int vkey) { return (GetAsyncKeyState(vkey) & 0x8000) != 0; }

// Raw Input never sees a release that goes to another desktop. Bits: left and right Ctrl, Alt, Shift, Windows key.
inline unsigned still_held(unsigned held) {
    unsigned bit = 1;
    for (int vkey : {VK_LCONTROL, VK_RCONTROL, VK_LMENU, VK_RMENU, VK_LSHIFT, VK_RSHIFT, VK_LWIN, VK_RWIN}) {
        if ((held & bit) && !key_down(vkey)) held &= ~bit;
        bit <<= 1;
    }
    return held;
}

inline bool is_cloaked(HWND hwnd) {
    DWORD cloaked = 0;
    return SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof cloaked)) && cloaked;
}

// The desktop's own windows (wallpaper and icons).
inline bool is_desktop(HWND hwnd) {
    wchar_t name[32] = {};
    GetClassNameW(hwnd, name, 32);
    return std::wcscmp(name, L"Progman") == 0 || std::wcscmp(name, L"WorkerW") == 0;
}

// The window's frame without its drop shadow, else its window rect.
inline RECT frame_rect(HWND hwnd) {
    RECT r{};
    if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof r))) GetWindowRect(hwnd, &r);
    return r;
}

// The window's display affinity has Windows leave its picture out of captures, or black.
inline bool capture_protected(HWND hwnd) {
    DWORD affinity = WDA_NONE;
    return GetWindowDisplayAffinity(hwnd, &affinity) && affinity != WDA_NONE;
}

struct Window {
    HWND hwnd;
    DWORD pid;
    RECT bounds;
    int layer;
    double alpha;
};

inline bool taskbar_window(HWND hwnd, LONG_PTR ex) {
    return (ex & WS_EX_APPWINDOW) || (!GetWindow(hwnd, GW_OWNER) && !(ex & WS_EX_TOOLWINDOW));
}

constexpr int kMenuLayer = 101;  // as macOS has its menus

// Front to back, without the desktop and minimized, cloaked and click-through windows.
inline std::vector<Window> screen_windows() {
    std::vector<Window> found;
    EnumWindows([](HWND hwnd, LPARAM into) -> BOOL {
        if (!IsWindowVisible(hwnd) || IsIconic(hwnd) || is_cloaked(hwnd) || is_desktop(hwnd)) return TRUE;
        LONG_PTR ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        // Windows' hit testing passes through it (an overlay, another window's drop shadow).
        if ((ex & WS_EX_LAYERED) && (ex & WS_EX_TRANSPARENT)) return TRUE;
        DWORD pid = owner_pid(hwnd);
        RECT r = frame_rect(hwnd);
        if (!pid || r.right <= r.left || r.bottom <= r.top) return TRUE;
        double alpha = 1;
        BYTE level = 255;
        DWORD flags = 0;
        if ((ex & WS_EX_LAYERED) && GetLayeredWindowAttributes(hwnd, nullptr, &level, &flags) && (flags & LWA_ALPHA)) {
            alpha = level / 255.0;
        }
        int layer = 0;
        if (ex & WS_EX_TOPMOST) {
            const bool passive = (ex & (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW)) != 0;
            const bool frame = (ex & WS_EX_APPWINDOW) || (GetWindowLongPtrW(hwnd, GWL_STYLE) & WS_CAPTION) == WS_CAPTION;
            layer = topmost_layer(taskbar_window(hwnd, ex), passive, frame);
        }
        wchar_t type[8] = {};
        if (GetClassNameW(hwnd, type, 8) && std::wcscmp(type, L"#32768") == 0) layer = kMenuLayer;
        reinterpret_cast<std::vector<Window>*>(into)->push_back({hwnd, pid, r, layer, alpha});
        return TRUE;
    }, reinterpret_cast<LPARAM>(&found));
    return found;
}

// The front-most window under params' point that shows and is of none of its exclude_pids.
inline std::optional<Window> window_at(const json::Value& params, bool layer0) {
    const json::Value& point = *params.get("point");
    const double x = point.get("x")->n, y = point.get("y")->n;
    std::set<int64_t> excluded;
    if (const json::Value* pids = params.get("exclude_pids")) {
        for (const json::Value& pid : pids->values) excluded.insert(pid.i);
    }
    for (const Window& w : screen_windows()) {
        if (excluded.count(w.pid) || (layer0 && w.layer != 0) || w.alpha <= 0) continue;
        if (x >= w.bounds.left && x < w.bounds.right && y >= w.bounds.top && y < w.bounds.bottom) return w;
    }
    return std::nullopt;
}

struct Process {
    DWORD pid, parent;
    std::wstring exe;
};

inline std::vector<Process> processes() {
    std::vector<Process> found;
    Microsoft::WRL::Wrappers::FileHandle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof entry;
    for (BOOL more = Process32FirstW(snapshot.Get(), &entry); more; more = Process32NextW(snapshot.Get(), &entry)) {
        found.push_back({entry.th32ProcessID, entry.th32ParentProcessID, entry.szExeFile});
    }
    return found;
}

// In FILETIME ticks; UINT64_MAX when unreadable.
inline uint64_t started(DWORD pid) {
    FILETIME created, exited, kernel, user;
    return GetProcessTimes(open_process(pid).Get(), &created, &exited, &kernel, &user) ? ticks(created) : UINT64_MAX;
}

inline json::Value window_json(const Window& w, bool titles, Apps& apps) {
    json::Value v = json::object({
        {"window_id", handle_id(w.hwnd)},
        {"pid", json::integer(w.pid)},
        {"bounds", rect(w.bounds)},
        {"layer", json::integer(w.layer)},
        {"alpha", json::number(w.alpha)},
    });
    const App app = apps.of(w.hwnd, w.pid, titles);
    v.set("app_id", app.app_id);
    v.set("exe", app.exe);
    if (titles) {
        v.set("title", json::str(window_title(w.hwnd)));
        v.set("app_name", app.name);
    }
    return v;
}

}  // namespace win32
