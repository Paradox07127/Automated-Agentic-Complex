// Win32 helpers that more than one ops file uses: text conversion, process names and app ids,
// and the on-screen window list.
#pragma once

#define NOMINMAX
#include <windows.h>
#include <appmodel.h>
#include <dwmapi.h>
#include <propsys.h>
#include <psapi.h>
#include <shellapi.h>
#include <windows.foundation.h>
#include <winver.h>
#include <wrl/client.h>
#include <wrl/event.h>

#include <cstdint>
#include <cwchar>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "json.h"

namespace win32 {

// The dwExtraInfo of the input control.act sends, which input.watch skips: the Mac helper's marker cut to 32 bits, as
// Raw Input reports it in a ULONG.
constexpr ULONG kInputMarker = 0x44464355;

inline std::string utf8(const wchar_t* text, size_t length) {
    if (length == 0) return {};
    int bytes = WideCharToMultiByte(CP_UTF8, 0, text, static_cast<int>(length), nullptr, 0, nullptr, nullptr);
    std::string out(static_cast<size_t>(bytes > 0 ? bytes : 0), '\0');
    if (bytes > 0) WideCharToMultiByte(CP_UTF8, 0, text, static_cast<int>(length), out.data(), bytes, nullptr, nullptr);
    return out;
}

inline std::string utf8(const std::wstring& text) { return utf8(text.data(), text.size()); }

inline std::wstring wide(const std::string& text) {
    if (text.empty()) return {};
    int chars = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
    std::wstring out(static_cast<size_t>(chars > 0 ? chars : 0), L'\0');
    if (chars > 0) MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), chars);
    return out;
}

// Waits until operation completed, before deadline (a GetTickCount64 tick), then cancels it; false unless it completed.
template <typename T>
bool await(ABI::Windows::Foundation::IAsyncOperation<T>* operation, ULONGLONG deadline) {
    namespace foundation = ABI::Windows::Foundation;
    Microsoft::WRL::ComPtr<foundation::IAsyncInfo> info;
    if (!operation || FAILED(operation->QueryInterface(IID_PPV_ARGS(&info)))) return false;
    // The handler may run after a timeout, so it shares the event.
    std::shared_ptr<void> done(CreateEventW(nullptr, TRUE, FALSE, nullptr), [](HANDLE event) {
        if (event) CloseHandle(event);
    });
    if (!done.get()) return false;
    auto handler = Microsoft::WRL::Callback<foundation::IAsyncOperationCompletedHandler<T>>(
        [done](foundation::IAsyncOperation<T>*, foundation::AsyncStatus) {
            SetEvent(done.get());
            return S_OK;
        });
    if (!handler || FAILED(operation->put_Completed(handler.Get()))) return false;
    ULONGLONG now = GetTickCount64();
    if (WaitForSingleObject(done.get(), deadline > now ? static_cast<DWORD>(deadline - now) : 0) != WAIT_OBJECT_0) {
        info->Cancel();
        return false;
    }
    foundation::AsyncStatus status = foundation::AsyncStatus::Started;
    return SUCCEEDED(info->get_Status(&status)) && status == foundation::AsyncStatus::Completed;
}

// COM for one op thread, joined to the multithreaded apartment; declare it before the objects it outlives.
class Com {
public:
    Com() : hr_(CoInitializeEx(nullptr, COINIT_MULTITHREADED)) {}
    ~Com() {
        if (SUCCEEDED(hr_)) CoUninitialize();
    }
    Com(const Com&) = delete;
    Com& operator=(const Com&) = delete;

private:
    HRESULT hr_;
};

inline json::Value rect(const RECT& r) {
    json::Value v = json::object();
    v.set("x", json::integer(r.left));
    v.set("y", json::integer(r.top));
    v.set("width", json::integer(r.right - r.left));
    v.set("height", json::integer(r.bottom - r.top));
    return v;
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

// This executable's path; empty when unreadable.
inline std::wstring exe_path() {
    std::wstring path(512, L'\0');
    for (;;) {
        DWORD length = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
        if (length == 0) return {};
        if (length < path.size()) {
            path.resize(length);
            return path;
        }
        path.resize(path.size() * 2);
    }
}

struct ProcessUse {
    uint64_t cpu_ns = 0;
    uint64_t private_bytes = 0;  // the private working set, Task Manager's Memory column
    uint64_t working_set = 0;
};

// What a live process uses; nullopt when it is gone or unreadable.
inline std::optional<ProcessUse> process_use(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return std::nullopt;
    std::optional<ProcessUse> use;
    DWORD code = 0;
    FILETIME created, exited, kernel, user;
    PROCESS_MEMORY_COUNTERS_EX2 memory{};
    if (GetExitCodeProcess(process, &code) && code == STILL_ACTIVE &&
        GetProcessTimes(process, &created, &exited, &kernel, &user) &&
        GetProcessMemoryInfo(process, reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&memory), sizeof memory)) {
        use = ProcessUse{(ticks(kernel) + ticks(user)) * 100, static_cast<uint64_t>(memory.PrivateWorkingSetSize),
                         static_cast<uint64_t>(memory.WorkingSetSize)};
    }
    CloseHandle(process);
    return use;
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
    UINT32 length = 0;
    if (GetApplicationUserModelId(process, &length, nullptr) != ERROR_INSUFFICIENT_BUFFER) return {};
    std::wstring id(length, L'\0');
    if (GetApplicationUserModelId(process, &length, id.data()) != ERROR_SUCCESS) return {};
    id.resize(wcsnlen(id.c_str(), id.size()));
    return id;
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

// The AUMID of a packaged app, else the lower-case executable name.
inline std::wstring app_id_of(HANDLE process, const std::wstring& exe) {
    std::wstring id = process ? package_app_id(process) : std::wstring();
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
    int length = hwnd ? GetWindowTextW(hwnd, title, 1024) : 0;
    return utf8(title, length > 0 ? static_cast<size_t>(length) : 0);
}

// The AUMID the taskbar groups hwnd by: its own property (Chrome's, Edge's, a Store app's frame); empty without one.
inline std::wstring window_app_id(HWND hwnd) {
    // PKEY_AppUserModel_ID, spelled out so that no library has to define it.
    constexpr PROPERTYKEY key = {{0x9f4c2855, 0x9f79, 0x4b39, {0xa8, 0xd0, 0xe1, 0xd4, 0x2d, 0xe1, 0xd5, 0xf3}}, 5};
    Com com;
    IPropertyStore* store = nullptr;
    std::wstring id;
    if (FAILED(SHGetPropertyStoreForWindow(hwnd, IID_PPV_ARGS(&store)))) return id;
    PROPVARIANT value;
    PropVariantInit(&value);
    if (SUCCEEDED(store->GetValue(key, &value)) && value.vt == VT_LPWSTR && value.pwszVal) id = value.pwszVal;
    PropVariantClear(&value);
    store->Release();
    return id;
}

struct App {
    json::Value name, app_id, path, launched_at;
};

// Names, app ids and paths of processes, each looked up once per op.
class Apps {
public:
    // exe: the executable name when the caller has it (a process this helper may not open still has one).
    const App& get(DWORD pid, const std::wstring& exe = {}) {
        auto found = apps_.find(pid);
        if (found != apps_.end()) return found->second;
        return apps_[pid] = look_up(pid, exe);
    }

    // The app whose window hwnd is, a window of pid. ApplicationFrameHost.exe owns the windows of the Store apps: the
    // name and app id are then the app's own, from the app's window inside (else, with titles, hwnd's title) and hwnd's
    // AUMID.
    App of(HWND hwnd, DWORD pid, bool titles) {
        App app = get(pid);
        wchar_t type[32] = {};
        if (!GetClassNameW(hwnd, type, 32) || std::wcscmp(type, L"ApplicationFrameWindow") != 0) return app;
        std::wstring id = window_app_id(hwnd);
        if (!id.empty()) app.app_id = json::str(utf8(id));
        HWND inside = FindWindowExW(hwnd, nullptr, L"Windows.UI.Core.CoreWindow", nullptr);
        app.name = inside ? get(owner_pid(inside)).name : titles ? json::str(window_title(hwnd)) : json::null();
        return app;
    }

private:
    App look_up(DWORD pid, std::wstring exe) {
        App app;
        std::wstring path, id;
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (process) {
            path = image_path(process);
            FILETIME created, exited, kernel, user;
            if (GetProcessTimes(process, &created, &exited, &kernel, &user)) {
                app.launched_at = json::number(unix_seconds(created));
            }
        }
        if (!path.empty()) {
            exe = base_name(path);
            app.path = json::str(utf8(path));
        }
        if (process || !exe.empty()) id = app_id_of(process, exe);
        if (process) CloseHandle(process);
        if (!id.empty()) app.app_id = json::str(utf8(id));
        std::wstring name = path.empty() ? std::wstring() : description(path);
        if (name.empty()) name = stem(exe);
        if (!name.empty()) app.name = json::str(utf8(name));
        return app;
    }

    std::wstring description(const std::wstring& path) {
        auto found = descriptions_.find(path);
        if (found != descriptions_.end()) return found->second;
        return descriptions_[path] = file_description(path);
    }

    std::map<DWORD, App> apps_;
    std::map<std::wstring, std::wstring> descriptions_;
};

// The key is down now; every key reads up while another desktop (the lock screen, a UAC prompt) has the input.
inline bool key_down(int vkey) { return (GetAsyncKeyState(vkey) & 0x8000) != 0; }

// The bits of held, a set of modifier keys built from Raw Input, whose keys are still down: Raw Input never sees a
// release that goes to another desktop. From the lowest bit: left and right Ctrl, Alt, Shift and Windows key.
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

// Visible, uncloaked top-level windows that are neither minimized, the desktop nor click-through, front to back.
inline std::vector<Window> screen_windows() {
    std::vector<Window> found;
    EnumWindows([](HWND hwnd, LPARAM into) -> BOOL {
        if (!IsWindowVisible(hwnd) || IsIconic(hwnd) || is_cloaked(hwnd) || is_desktop(hwnd)) return TRUE;
        LONG_PTR ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        // Windows' hit testing passes through a layered WS_EX_TRANSPARENT window (an overlay, another window's drop
        // shadow): it covers nothing and nothing stands on it.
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
        reinterpret_cast<std::vector<Window>*>(into)->push_back({hwnd, pid, r, (ex & WS_EX_TOPMOST) ? 1 : 0, alpha});
        return TRUE;
    }, reinterpret_cast<LPARAM>(&found));
    return found;
}

// The process's start in FILETIME ticks, or UINT64_MAX when it cannot be read.
inline uint64_t started(DWORD pid) {
    uint64_t at = UINT64_MAX;
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return at;
    FILETIME created, exited, kernel, user;
    if (GetProcessTimes(process, &created, &exited, &kernel, &user)) at = ticks(created);
    CloseHandle(process);
    return at;
}

inline json::Value window_json(const Window& w, bool titles, Apps& apps) {
    json::Value v = json::object();
    v.set("window_id", handle_id(w.hwnd));
    v.set("pid", json::integer(w.pid));
    v.set("bounds", rect(w.bounds));
    v.set("layer", json::integer(w.layer));
    v.set("alpha", json::number(w.alpha));
    if (titles) {
        v.set("title", json::str(window_title(w.hwnd)));
        const App app = apps.of(w.hwnd, w.pid, titles);
        v.set("app_name", app.name);
        v.set("app_id", app.app_id);
    }
    return v;
}

}  // namespace win32
