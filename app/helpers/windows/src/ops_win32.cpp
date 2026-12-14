// The C12 ops this helper implements with plain Win32 and COM: screens, windows, permissions, clipboard.read
// (files, URL, text), apps.running, apps.activate, console.focus, ax.video_rect and process.usage.
#define NOMINMAX
#include <windows.h>
#include <appmodel.h>
#include <audioclient.h>
#include <dwmapi.h>
#include <mmdeviceapi.h>
#include <objbase.h>
#include <psapi.h>
#include <roapi.h>
#include <shellapi.h>
#include <shellscalingapi.h>
#include <tlhelp32.h>
#include <windows.ui.notifications.h>
#include <winver.h>
#include <wrl/client.h>
#include <wrl/wrappers/corewrappers.h>

#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <cwchar>
#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "json.h"
#include "ops.h"
#include "uia.h"
#include "win32.h"

namespace {

using namespace win32;

std::wstring wide(const std::string& text) {
    if (text.empty()) return {};
    int chars = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
    std::wstring out(static_cast<size_t>(chars > 0 ? chars : 0), L'\0');
    if (chars > 0) MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), chars);
    return out;
}

// A window the taskbar shows: visible, uncloaked, not the desktop, and unowned and not a tool window, or marked
// as an app window.
bool is_app_window(HWND hwnd) {
    if (!IsWindowVisible(hwnd) || is_cloaked(hwnd) || is_desktop(hwnd)) return false;
    LONG_PTR ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    if (ex & WS_EX_APPWINDOW) return true;
    return !GetWindow(hwnd, GW_OWNER) && !(ex & WS_EX_TOOLWINDOW);
}

std::set<DWORD> pids_with_app_windows() {
    std::set<DWORD> pids;
    EnumWindows([](HWND hwnd, LPARAM into) -> BOOL {
        if (is_app_window(hwnd)) reinterpret_cast<std::set<DWORD>*>(into)->insert(owner_pid(hwnd));
        return TRUE;
    }, reinterpret_cast<LPARAM>(&pids));
    return pids;
}

// The front-most app window of pid, or nullptr.
HWND app_window(DWORD pid) {
    std::pair<DWORD, HWND> search{pid, nullptr};
    EnumWindows([](HWND hwnd, LPARAM into) -> BOOL {
        auto* s = reinterpret_cast<std::pair<DWORD, HWND>*>(into);
        if (owner_pid(hwnd) != s->first || !is_app_window(hwnd)) return TRUE;
        s->second = hwnd;
        return FALSE;
    }, reinterpret_cast<LPARAM>(&search));
    return search.second;
}

DWORD current_session() {
    DWORD session = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), &session);
    return session;
}

// Every process in this helper's session: (pid, parent pid, executable name).
struct Process {
    DWORD pid, parent;
    std::wstring exe;
};

std::vector<Process> session_processes() {
    std::vector<Process> found;
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return found;
    DWORD session = current_session();
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof entry;
    for (BOOL more = Process32FirstW(snapshot, &entry); more; more = Process32NextW(snapshot, &entry)) {
        DWORD theirs = 0;
        if (!entry.th32ProcessID || !ProcessIdToSessionId(entry.th32ProcessID, &theirs) || theirs != session) continue;
        found.push_back({entry.th32ProcessID, entry.th32ParentProcessID, entry.szExeFile});
    }
    CloseHandle(snapshot);
    return found;
}

// A process that exists; one this helper may not open still exists.
bool alive(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return GetLastError() == ERROR_ACCESS_DENIED;
    DWORD code = 0;
    bool running = GetExitCodeProcess(process, &code) && code == STILL_ACTIVE;
    CloseHandle(process);
    return running;
}

// The process's start in FILETIME ticks, or UINT64_MAX when it cannot be read.
uint64_t started(DWORD pid) {
    uint64_t at = UINT64_MAX;
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return at;
    FILETIME created, exited, kernel, user;
    if (GetProcessTimes(process, &created, &exited, &kernel, &user)) at = ticks(created);
    CloseHandle(process);
    return at;
}

// The taskbars' window rects, wherever they stand: Shell_TrayWnd is the primary display's, Shell_SecondaryTrayWnd each
// other display's while the taskbar shows on all displays. None while they auto-hide: one setting for all of them.
std::vector<RECT> taskbars() {
    APPBARDATA state{};
    state.cbSize = sizeof state;
    if (SHAppBarMessage(ABM_GETSTATE, &state) & ABS_AUTOHIDE) return {};
    std::vector<RECT> found;
    for (const wchar_t* name : {L"Shell_TrayWnd", L"Shell_SecondaryTrayWnd"}) {
        for (HWND w = FindWindowExW(nullptr, nullptr, name, nullptr); w; w = FindWindowExW(nullptr, w, name, nullptr)) {
            RECT r{};
            if (IsWindowVisible(w) && GetWindowRect(w, &r) && r.right > r.left && r.bottom > r.top) found.push_back(r);
        }
    }
    return found;
}

// The monitor device path (DISPLAYCONFIG_TARGET_DEVICE_NAME.monitorDevicePath) of each active display path by its source's
// GDI device name (MONITORINFOEX.szDevice), the first path of a cloned source. It names the monitor across restarts.
std::map<std::wstring, std::wstring> monitor_paths() {
    std::map<std::wstring, std::wstring> found;
    std::vector<DISPLAYCONFIG_PATH_INFO> paths;
    std::vector<DISPLAYCONFIG_MODE_INFO> modes;
    LONG status = ERROR_INSUFFICIENT_BUFFER;
    // A display that comes or goes between the two calls changes the sizes.
    while (status == ERROR_INSUFFICIENT_BUFFER) {
        UINT32 path_count = 0, mode_count = 0;
        if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &path_count, &mode_count) != ERROR_SUCCESS) return found;
        paths.resize(path_count);
        modes.resize(mode_count);
        status = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &path_count, paths.data(), &mode_count, modes.data(), nullptr);
        paths.resize(path_count);
    }
    if (status != ERROR_SUCCESS) return found;
    for (const DISPLAYCONFIG_PATH_INFO& path : paths) {
        DISPLAYCONFIG_SOURCE_DEVICE_NAME source{};
        source.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
        source.header.size = sizeof source;
        source.header.adapterId = path.sourceInfo.adapterId;
        source.header.id = path.sourceInfo.id;
        DISPLAYCONFIG_TARGET_DEVICE_NAME target{};
        target.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
        target.header.size = sizeof target;
        target.header.adapterId = path.targetInfo.adapterId;
        target.header.id = path.targetInfo.id;
        if (DisplayConfigGetDeviceInfo(&source.header) != ERROR_SUCCESS || DisplayConfigGetDeviceInfo(&target.header) != ERROR_SUCCESS ||
            !target.monitorDevicePath[0]) {
            continue;
        }
        found.emplace(source.viewGdiDeviceName, target.monitorDevicePath);
    }
    return found;
}

Outcome screens_list(const json::Value&) {
    struct Into {
        json::Value screens;
        std::vector<RECT> bars;
        std::map<std::wstring, std::wstring> paths;
    } into{json::array(), taskbars(), monitor_paths()};
    EnumDisplayMonitors(nullptr, nullptr, [](HMONITOR monitor, HDC, LPRECT, LPARAM to) -> BOOL {
        Into& into = *reinterpret_cast<Into*>(to);
        MONITORINFOEXW info{};
        info.cbSize = sizeof info;
        if (!GetMonitorInfoW(monitor, &info)) return TRUE;
        UINT dpi_x = 96, dpi_y = 96;
        if (FAILED(GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &dpi_x, &dpi_y))) dpi_x = 96;
        json::Value screen = json::object();
        screen.set("display_id", handle_id(monitor));
        auto path = into.paths.find(info.szDevice);
        if (path != into.paths.end()) screen.set("stable_key", json::str(utf8(path->second)));
        screen.set("frame", rect(info.rcMonitor));
        screen.set("visible", rect(info.rcWork));
        screen.set("scale", json::number(dpi_x / 96.0));
        screen.set("primary", json::boolean((info.dwFlags & MONITORINFOF_PRIMARY) != 0));
        // The taskbar whose middle is on this display, at its bottom: a side one spans the display's height from its top.
        for (const RECT& r : into.bars) {
            if (PtInRect(&info.rcMonitor, POINT{(r.left + r.right) / 2, (r.top + r.bottom) / 2}) && r.top > info.rcMonitor.top &&
                r.bottom >= info.rcMonitor.bottom) {
                screen.set("dock", rect(r));
                break;
            }
        }
        into.screens.push(std::move(screen));
        return TRUE;
    }, reinterpret_cast<LPARAM>(&into));
    json::Value& screens = into.screens;
    json::Value result = json::object();
    result.set("screens", std::move(screens));
    return success(std::move(result));
}

Outcome windows_list(const json::Value& params) {
    const json::Value* pid = params.get("pid");
    bool layer0 = flag(params, "layer0_only"), titles = flag(params, "include_titles");
    Apps apps;
    json::Value windows = json::array();
    for (const Window& w : screen_windows()) {
        if ((pid && w.pid != pid->i) || (layer0 && w.layer != 0)) continue;
        windows.push(window_json(w, titles, apps));
    }
    json::Value result = json::object();
    result.set("windows", std::move(windows));
    return success(std::move(result));
}

Outcome windows_nudge(const json::Value& params) {
    const int64_t direction = params.get("direction")->i;
    if (direction != -1 && direction != 1) return failure("bad_request", "direction must be -1 or 1");
    auto moved = [](bool yes) {
        json::Value result = json::object();
        result.set("moved", json::boolean(yes));
        return success(std::move(result));
    };
    const auto id = static_cast<uintptr_t>(params.get("window_id")->i);
    const HWND hwnd = reinterpret_cast<HWND>(id);
    const auto& expected = *params.get("expected");
    const double hand_y = params.get("contact_y")->n;
    const double hand_x = expected.get("x")->n + (direction > 0 ? 1 : expected.get("width")->n - 1);
    for (const Window& w : screen_windows()) {
        if (w.layer || w.alpha <= 0 || hand_x < w.bounds.left || hand_x >= w.bounds.right ||
            hand_y < w.bounds.top || hand_y >= w.bounds.bottom) continue;
        if (w.hwnd != hwnd || w.pid != params.get("pid")->i) break;
        const RECT& b = w.bounds;
        if (b.left != expected.get("x")->n || b.top != expected.get("y")->n ||
            b.right-b.left != expected.get("width")->n || b.bottom-b.top != expected.get("height")->n) break;
        if (!is_app_window(hwnd) || IsZoomed(hwnd) || GetAncestor(hwnd, GA_ROOT) != hwnd || (GetAsyncKeyState(VK_LBUTTON) & 0x8000))
            return moved(false);
        MONITORINFO info{sizeof(info)};
        RECT r{};
        const HMONITOR monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if (!GetMonitorInfoW(monitor, &info) || !GetWindowRect(hwnd, &r)) break;
        LONG room = direction > 0 ? info.rcWork.right-b.right : b.left-info.rcWork.left;
        if (room <= 0 || b.right-b.left >= info.rcWork.right-info.rcWork.left) return moved(false);
        UINT dpi_x = 96, dpi_y = 96;
        if (FAILED(GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &dpi_x, &dpi_y))) dpi_x = GetDpiForWindow(hwnd);
        const LONG shift = static_cast<LONG>(direction) * std::min<LONG>(room, MulDiv(24, dpi_x, 96));
        if (!shift || owner_pid(hwnd) != w.pid) break;
        if (!commit(*this_request())) return failure("cancelled", "push cancelled");
        if (!SetWindowPos(hwnd, nullptr, r.left+shift, r.top, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER))
            return GetLastError() == ERROR_ACCESS_DENIED ? failure("permission_denied", "window refused movement") : moved(false);
        // Read the same DWM bounds used to choose the target. A DPI transition can round either border by a pixel.
        for (int sample = 0; sample < 12 && owner_pid(hwnd) == w.pid; ++sample) {
            RECT after{};
            if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &after, sizeof after))) {
                const LONG actual = after.left - b.left;
                if (actual * direction > 0 && std::abs(actual - shift) <= 2) return moved(true);
            } else if (GetWindowRect(hwnd, &after) && (after.left-r.left)*direction > 0 && std::abs(after.left-r.left-shift) <= 2) {
                return moved(true);
            }
            Sleep(8);
        }
        return moved(false);
    }
    return failure("window_gone", "window changed before contact");
}

Outcome windows_at_point(const json::Value& params) {
    const json::Value& point = *params.get("point");
    double x = point.get("x")->n, y = point.get("y")->n;
    std::set<int64_t> excluded;
    if (const json::Value* pids = params.get("exclude_pids")) {
        for (const json::Value& pid : pids->values) excluded.insert(pid.i);
    }
    bool layer0 = flag(params, "layer0_only");
    Apps apps;
    json::Value window = json::null();
    for (const Window& w : screen_windows()) {
        if (excluded.count(w.pid) || (layer0 && w.layer != 0)) continue;
        if (x >= w.bounds.left && x < w.bounds.right && y >= w.bounds.top && y < w.bounds.bottom) {
            window = window_json(w, flag(params, "include_titles"), apps);
            break;
        }
    }
    json::Value result = json::object();
    result.set("window", std::move(window));
    return success(std::move(result));
}

std::string format_name(UINT format) {
    static const std::map<UINT, const char*> standard = {
        {CF_TEXT, "CF_TEXT"}, {CF_BITMAP, "CF_BITMAP"}, {CF_METAFILEPICT, "CF_METAFILEPICT"}, {CF_SYLK, "CF_SYLK"},
        {CF_DIF, "CF_DIF"}, {CF_TIFF, "CF_TIFF"}, {CF_OEMTEXT, "CF_OEMTEXT"}, {CF_DIB, "CF_DIB"},
        {CF_PALETTE, "CF_PALETTE"}, {CF_PENDATA, "CF_PENDATA"}, {CF_RIFF, "CF_RIFF"}, {CF_WAVE, "CF_WAVE"},
        {CF_UNICODETEXT, "CF_UNICODETEXT"}, {CF_ENHMETAFILE, "CF_ENHMETAFILE"}, {CF_HDROP, "CF_HDROP"},
        {CF_LOCALE, "CF_LOCALE"}, {CF_DIBV5, "CF_DIBV5"}};
    auto found = standard.find(format);
    if (found != standard.end()) return found->second;
    wchar_t name[256] = {};
    int length = GetClipboardFormatNameW(format, name, 256);
    return length > 0 ? utf8(name, static_cast<size_t>(length)) : "#" + std::to_string(format);
}

// Monitors must not read a clipboard marked private.
bool clipboard_concealed() {
    UINT exclude = RegisterClipboardFormatW(L"ExcludeClipboardContentFromMonitorProcessing");
    if (exclude && IsClipboardFormatAvailable(exclude)) return true;
    UINT history = RegisterClipboardFormatW(L"CanIncludeInClipboardHistory");
    if (!history || !IsClipboardFormatAvailable(history)) return false;
    HANDLE data = GetClipboardData(history);
    const void* value = data ? GlobalLock(data) : nullptr;
    if (!value) return false;
    bool refused = GlobalSize(data) >= sizeof(DWORD) && *static_cast<const DWORD*>(value) == 0;
    GlobalUnlock(data);
    return refused;
}

// A wide-string clipboard format up to its first NUL; empty when the format is absent.
std::string clipboard_wide(UINT format) {
    HANDLE data = format && IsClipboardFormatAvailable(format) ? GetClipboardData(format) : nullptr;
    const wchar_t* chars = data ? static_cast<const wchar_t*>(GlobalLock(data)) : nullptr;
    if (!chars) return {};
    std::string text = utf8(chars, wcsnlen(chars, GlobalSize(data) / sizeof(wchar_t)));
    GlobalUnlock(data);
    return text;
}

// The Windows clipboard holds one item, or one per file of its CF_HDROP. As on macOS an item carries its file's
// full path, else the URL of UniformResourceLocatorW, else CF_UNICODETEXT's text.
Outcome clipboard_read(const json::Value& params) {
    bool open = false;
    for (int attempt = 0; attempt < 10 && !(open = OpenClipboard(nullptr) != 0); ++attempt) Sleep(20);
    if (!open) return failure("internal", "another program holds the clipboard open", true);
    json::Value items = json::array();
    bool concealed = clipboard_concealed();
    if (!concealed) {
        json::Value types = json::array();
        for (UINT format = EnumClipboardFormats(0); format; format = EnumClipboardFormats(format)) {
            types.push(json::str(format_name(format)));
        }
        HDROP drop = IsClipboardFormatAvailable(CF_HDROP) ? static_cast<HDROP>(GetClipboardData(CF_HDROP)) : nullptr;
        UINT files = drop ? DragQueryFileW(drop, 0xFFFFFFFF, nullptr, 0) : 0;
        if (files > 1 && flag(params, "first_only")) files = 1;
        for (UINT index = 0; index < files; ++index) {
            UINT length = DragQueryFileW(drop, index, nullptr, 0);
            std::wstring path(length + 1, L'\0');
            json::Value item = json::object();
            item.set("types", types);
            if (length && DragQueryFileW(drop, index, path.data(), length + 1) == length) {
                item.set("file", json::str(utf8(path.data(), length)));
            }
            items.push(std::move(item));
        }
        if (!files && !types.values.empty()) {
            json::Value item = json::object();
            item.set("types", std::move(types));
            std::string url = clipboard_wide(RegisterClipboardFormatW(L"UniformResourceLocatorW"));
            std::string text = url.empty() ? clipboard_wide(CF_UNICODETEXT) : std::string();
            if (!url.empty()) item.set("url", json::str(std::move(url)));
            else if (!text.empty()) item.set("text", json::str(std::move(text)));
            items.push(std::move(item));
        }
    }
    CloseClipboard();
    json::Value result = json::object();
    result.set("items", std::move(items));
    result.set("concealed", json::boolean(concealed));
    result.set("truncated", json::boolean(false));
    return success(std::move(result));
}

// The processes of this helper's session; regular ones have a window the taskbar shows.
Outcome apps_running(const json::Value& params) {
    bool regular_only = flag(params, "regular_only");
    std::set<DWORD> regular = pids_with_app_windows();
    Apps apps;
    json::Value list = json::array();
    for (const Process& process : session_processes()) {
        bool is_regular = regular.count(process.pid) > 0;
        if (regular_only && !is_regular) continue;
        const App& app = apps.get(process.pid, process.exe);
        json::Value entry = json::object();
        entry.set("pid", json::integer(process.pid));
        entry.set("name", app.name);
        entry.set("app_id", app.app_id);
        entry.set("path", app.path);
        entry.set("launched_at", app.launched_at);
        entry.set("regular", json::boolean(is_regular));
        list.push(std::move(entry));
    }
    json::Value result = json::object();
    result.set("apps", std::move(list));
    return success(std::move(result));
}

// The process in this session whose app id is app_id, preferring one with an app window; 0 when none runs.
DWORD running_app(const std::string& app_id) {
    std::wstring wanted = wide(app_id);
    DWORD fallback = 0;
    for (const Process& process : session_processes()) {
        HANDLE handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, process.pid);
        std::wstring id = app_id_of(handle, process.exe);
        if (handle) CloseHandle(handle);
        if (CompareStringOrdinal(id.c_str(), -1, wanted.c_str(), -1, TRUE) != CSTR_EQUAL) continue;
        if (app_window(process.pid)) return process.pid;
        if (!fallback) fallback = process.pid;
    }
    return fallback;
}

// The nearest ancestor of pid with an app window, or 0. Ancestors started after their child are a reused pid.
DWORD app_ancestor(DWORD pid, HWND& window) {
    std::map<DWORD, DWORD> parents;
    for (const Process& process : session_processes()) parents[process.pid] = process.parent;
    uint64_t born = started(pid);
    for (int step = 0; step < 64; ++step) {
        auto up = parents.find(pid);
        if (up == parents.end() || !up->second) return 0;
        uint64_t parent_born = started(up->second);
        if (parent_born == UINT64_MAX || parent_born > born) return 0;
        pid = up->second;
        born = parent_born;
        if ((window = app_window(pid)) != nullptr) return pid;
    }
    return 0;
}

// Brings the app's front-most window forward; the foreground lock may refuse, which is activated: false.
Outcome apps_activate(const json::Value& params) {
    DWORD pid = 0;
    if (const json::Value* given = params.get("pid")) {
        if (given->i > static_cast<int64_t>(MAXDWORD) || !alive(static_cast<DWORD>(given->i))) {
            return failure("process_gone", "no process has that pid");
        }
        pid = static_cast<DWORD>(given->i);
    } else {
        pid = running_app(params.get("app_id")->s);
    }
    HWND window = pid ? app_window(pid) : nullptr;
    if (!window && pid && flag(params, "ancestors")) pid = app_ancestor(pid, window);
    json::Value result = json::object();
    if (!window) {
        result.set("activated", json::boolean(false));
        result.set("pid", json::null());
        return success(std::move(result));
    }
    if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
    bool activated = SetForegroundWindow(window) && GetForegroundWindow() == window;
    result.set("activated", json::boolean(activated));
    result.set("pid", json::integer(pid));
    return success(std::move(result));
}

// The console window of pid's console and that console's title, read by `ac-helper.exe --console-of <pid>`: attaching
// to another console replaces a process's standard handles, which this one's protocol runs on.
HWND console_window(DWORD pid, std::wstring& title) {
    std::wstring exe(512, L'\0');
    for (;;) {
        DWORD length = GetModuleFileNameW(nullptr, exe.data(), static_cast<DWORD>(exe.size()));
        if (length == 0) return nullptr;
        if (length < exe.size()) {
            exe.resize(length);
            break;
        }
        exe.resize(exe.size() * 2);
    }
    SECURITY_ATTRIBUTES inherit{sizeof inherit, nullptr, TRUE};
    HANDLE read = nullptr, write = nullptr;
    if (!CreatePipe(&read, &write, &inherit, 1 << 13)) return nullptr;
    SetHandleInformation(read, HANDLE_FLAG_INHERIT, 0);
    // Only the pipe is inherited: other ops' threads may start processes at the same time.
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    std::vector<char> list(size);
    auto* attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(list.data());
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof startup;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdOutput = write;
    startup.lpAttributeList = attributes;
    PROCESS_INFORMATION child{};
    std::wstring command = L"\"" + exe + L"\" --console-of " + std::to_wstring(pid);
    bool listed = InitializeProcThreadAttributeList(attributes, 1, 0, &size) != FALSE;
    bool started = listed &&
                   UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &write, sizeof write,
                                             nullptr, nullptr) &&
                   CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, TRUE,
                                  DETACHED_PROCESS | EXTENDED_STARTUPINFO_PRESENT, nullptr, nullptr,
                                  &startup.StartupInfo, &child);
    if (listed) DeleteProcThreadAttributeList(attributes);
    CloseHandle(write);
    if (!started) {
        CloseHandle(read);
        return nullptr;
    }
    DWORD code = 1;
    if (WaitForSingleObject(child.hProcess, 2000) != WAIT_OBJECT_0) TerminateProcess(child.hProcess, 1);
    else GetExitCodeProcess(child.hProcess, &code);
    CloseHandle(child.hThread);
    CloseHandle(child.hProcess);
    std::string out;
    char chunk[4096];
    DWORD got = 0;
    while (ReadFile(read, chunk, sizeof chunk, &got, nullptr) && got) out.append(chunk, got);
    CloseHandle(read);
    size_t newline = out.find('\n');
    if (code != 0 || newline == std::string::npos) return nullptr;
    title = wide(out.substr(newline + 1));
    return reinterpret_cast<HWND>(static_cast<uintptr_t>(std::strtoull(out.c_str(), nullptr, 10)));
}

// Selects the one TabItem of window named title (a terminal names a tab after its console's title); false when no tab
// or more than one has that name, or UIA does not answer in time.
bool select_tab(HWND window, const std::wstring& title) {
    if (title.empty() || !uia::available()) return false;
    auto selected = std::make_shared<bool>(false);
    bool answered = uia::call(uia::kTabMs, owner_pid(window), [selected, window, title](IUIAutomation* automation) {
        uia::ComPtr<IUIAutomationElement> root;
        uia::ComPtr<IUIAutomationElementArray> found;
        auto tabs = uia::condition(automation, UIA_ControlTypePropertyId, UIA_TabItemControlTypeId);
        if (!tabs || FAILED(automation->ElementFromHandle(window, &root)) || !root ||
            FAILED(root->FindAll(TreeScope_Descendants, tabs.Get(), &found))) {
            return;
        }
        std::vector<uia::ComPtr<IUIAutomationElement>> named;
        for (const auto& tab : uia::elements(found.Get())) {
            BSTR name = nullptr;
            if (SUCCEEDED(tab->get_CurrentName(&name)) && uia::take_wide(name) == title) named.push_back(tab);
        }
        uia::ComPtr<IUIAutomationSelectionItemPattern> item;
        if (named.size() != 1 ||
            FAILED(named[0]->GetCurrentPatternAs(UIA_SelectionItemPatternId, IID_PPV_ARGS(&item))) || !item) {
            return;
        }
        BOOL already = FALSE;
        *selected = (SUCCEEDED(item->get_CurrentIsSelected(&already)) && already) || SUCCEEDED(item->Select());
    });
    return answered && *selected;
}

// The window pid's session shows in: its console's own window, else the terminal window that owns its pseudo console
// (Windows Terminal's), its tab selected, else the window of pid or its nearest ancestor with one (an IDE's).
Outcome console_focus(const json::Value& params) {
    const json::Value* given = params.get("pid");
    if (given->i > static_cast<int64_t>(MAXDWORD) || !alive(static_cast<DWORD>(given->i))) {
        return failure("process_gone", "no process has that pid");
    }
    DWORD pid = static_cast<DWORD>(given->i);
    std::wstring title;
    HWND console = console_window(pid, title), window = nullptr;
    const char* kind = nullptr;
    bool terminal = false;
    if (console && is_app_window(console)) {
        window = console;
        kind = "console";
    } else if (console) {
        HWND host = GetWindow(console, GW_OWNER);
        while (host && GetWindow(host, GW_OWNER)) host = GetWindow(host, GW_OWNER);
        host = host ? GetAncestor(host, GA_ROOT) : nullptr;
        if (host && is_app_window(host)) {
            window = host;
            kind = "terminal";
            terminal = true;
        }
    }
    if (!window && ((window = app_window(pid)) != nullptr || app_ancestor(pid, window))) kind = "app";
    json::Value result = json::object();
    result.set("window", kind ? json::str(kind) : json::null());
    result.set("pid", window ? json::integer(owner_pid(window)) : json::null());
    result.set("tab_selected", terminal ? json::boolean(select_tab(window, title)) : json::null());
    bool activated = false;
    if (window) {
        if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
        if (!SetForegroundWindow(window) || GetForegroundWindow() != window) {
            // The foreground lock refuses a process that had no recent input; one joined to the input of the
            // foreground window's thread may take it. Not of a thread that answers no message: the switch would wait
            // on it.
            HWND front = GetForegroundWindow();
            DWORD theirs = front ? GetWindowThreadProcessId(front, nullptr) : 0, mine = GetCurrentThreadId();
            bool joined = theirs && theirs != mine && uia::answers(front) && AttachThreadInput(mine, theirs, TRUE);
            BringWindowToTop(window);
            SetForegroundWindow(window);
            if (joined) AttachThreadInput(mine, theirs, FALSE);
        }
        // The switch can land a moment after the call.
        for (int wait = 0; wait < 10 && GetForegroundWindow() != window; ++wait) Sleep(20);
        activated = GetForegroundWindow() == window;
    }
    result.set("activated", json::boolean(activated));
    return success(std::move(result));
}

// ax.video_rect: the app's front window when it covers its whole display (a fullscreen player or browser) gives that
// display's rect, else null. UIA names no video: Chromium's <video> is a plain Group, its controls' names translated.
Outcome ax_video_rect(const json::Value& params) {
    DWORD pid = uia::live_pid(params.get("pid"));
    if (!pid) return uia::gone();
    HWND hwnd = uia::front_window(pid);
    MONITORINFO monitor{};
    monitor.cbSize = sizeof monitor;
    RECT r{};
    json::Value found = json::null();
    if (hwnd && GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &monitor)) {
        if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof r))) GetWindowRect(hwnd, &r);
        const RECT& m = monitor.rcMonitor;
        if (r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom) found = rect(m);
    }
    json::Value result = json::object();
    result.set("rect", std::move(found));
    return success(std::move(result));
}

// Processes that are gone, or that this helper may not open, are left out.
Outcome process_usage(const json::Value& params) {
    json::Value usage = json::array();
    std::set<int64_t> seen;
    for (const json::Value& pid : params.get("pids")->values) {
        if (pid.i > static_cast<int64_t>(MAXDWORD) || !seen.insert(pid.i).second) continue;
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(pid.i));
        if (!process) continue;
        DWORD code = 0;
        FILETIME created, exited, kernel, user;
        PROCESS_MEMORY_COUNTERS memory{};
        if (GetExitCodeProcess(process, &code) && code == STILL_ACTIVE &&
            GetProcessTimes(process, &created, &exited, &kernel, &user) &&
            GetProcessMemoryInfo(process, &memory, sizeof memory)) {
            json::Value entry = json::object();
            entry.set("pid", json::integer(pid.i));
            entry.set("cpu_time_ns", json::integer(static_cast<int64_t>((ticks(kernel) + ticks(user)) * 100)));
            entry.set("resident_bytes", json::integer(static_cast<int64_t>(memory.WorkingSetSize)));
            usage.push(std::move(entry));
        }
        CloseHandle(process);
    }
    json::Value result = json::object();
    result.set("usage", std::move(usage));
    return success(std::move(result));
}

bool registry_denies(HKEY root, const wchar_t* key) {
    wchar_t value[16] = {};
    DWORD size = sizeof value;
    if (RegGetValueW(root, key, L"Value", RRF_RT_REG_SZ, nullptr, value, &size) != ERROR_SUCCESS) return false;
    return std::wcscmp(value, L"Deny") == 0;
}

// The microphone is denied when the device switch, the user's switch or the desktop-apps switch is off.
bool microphone_denied() {
    const wchar_t* microphone =
        L"Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone";
    const wchar_t* desktop_apps =
        L"Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged";
    return registry_denies(HKEY_LOCAL_MACHINE, microphone) || registry_denies(HKEY_CURRENT_USER, microphone) ||
           registry_denies(HKEY_CURRENT_USER, desktop_apps);
}

// The toast setting of the shell's AppUserModelID (config.ts IDS.appId): denied when the user, a group policy or the
// manifest turned its toasts off; notDetermined when Windows has no setting for it.
std::string notifications_state() {
    namespace notifications = ABI::Windows::UI::Notifications;
    using Microsoft::WRL::ComPtr;
    using Microsoft::WRL::Wrappers::HStringReference;
    HRESULT com = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    std::string state = "notDetermined";
    {
        ComPtr<notifications::IToastNotificationManagerStatics> manager;
        ComPtr<notifications::IToastNotifier> notifier;
        notifications::NotificationSetting setting = notifications::NotificationSetting_Enabled;
        if (SUCCEEDED(RoGetActivationFactory(
                HStringReference(RuntimeClass_Windows_UI_Notifications_ToastNotificationManager).Get(),
                IID_PPV_ARGS(&manager))) &&
            SUCCEEDED(manager->CreateToastNotifierWithId(HStringReference(L"local.agenticcomplex.companion").Get(),
                                                         &notifier)) &&
            SUCCEEDED(notifier->get_Setting(&setting))) {
            state = setting == notifications::NotificationSetting_Enabled ? "granted" : "denied";
        }
    }
    if (SUCCEEDED(com)) CoUninitialize();
    return state;
}

// Windows has no switch for the other four.
Outcome permissions_status(const json::Value&) {
    json::Value result = json::object();
    result.set("accessibility", json::str("notApplicable"));
    result.set("screenRecording", json::str("notApplicable"));
    result.set("microphone", json::str(microphone_denied() ? "denied" : "granted"));
    result.set("automation", json::str("notApplicable"));
    result.set("inputMonitoring", json::str("notApplicable"));
    result.set("notifications", json::str(notifications_state()));
    return success(std::move(result));
}

// Starts and stops a shared-mode capture on the default microphone; without a device or access it does nothing.
void open_microphone_once() {
    HRESULT com = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    IMMDeviceEnumerator* devices = nullptr;
    IMMDevice* device = nullptr;
    IAudioClient* client = nullptr;
    WAVEFORMATEX* format = nullptr;
    const REFERENCE_TIME one_second = 10000000;  // in 100 ns
    if (SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices))) &&
        SUCCEEDED(devices->GetDefaultAudioEndpoint(eCapture, eConsole, &device)) &&
        SUCCEEDED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&client))) &&
        SUCCEEDED(client->GetMixFormat(&format)) &&
        SUCCEEDED(client->Initialize(AUDCLNT_SHAREMODE_SHARED, 0, one_second, 0, format, nullptr)) &&
        SUCCEEDED(client->Start())) {
        client->Stop();
    }
    CoTaskMemFree(format);
    if (client) client->Release();
    if (device) device->Release();
    if (devices) devices->Release();
    if (SUCCEEDED(com)) CoUninitialize();
}

// The other four answer notApplicable at once. Opening the microphone lets a system with a per-app
// switch show its first-use prompt; the state is read after that.
Outcome permissions_request(const json::Value& params) {
    std::string state = "notApplicable";
    if (params.get("kind")->s == "microphone") {
        open_microphone_once();
        state = microphone_denied() ? "denied" : "granted";
    }
    json::Value result = json::object();
    result.set("state", json::str(state));
    return success(std::move(result));
}

}  // namespace

Handler find_handler(const std::string& name) {
    static const std::map<std::string, Handler> handlers = {
        {"screens.list", screens_list},
        {"windows.list", windows_list},
        {"windows.nudge", windows_nudge},
        {"windows.at_point", windows_at_point},
        {"clipboard.read", clipboard_read},
        {"apps.running", apps_running},
        {"apps.activate", apps_activate},
        {"console.focus", console_focus},
        {"process.usage", process_usage},
        {"system.usage", system_usage},
        {"permissions.status", permissions_status},
        {"permissions.request", permissions_request},
        {"workspace.watch", workspace_watch},
        {"attention.sample", attention_sample},
        {"presence.watch", presence_watch},
        {"browser.front_tab", browser_front_tab},
        {"input.modifiers", input_modifiers},
        {"input.watch", input_watch},
        {"input.actions", input_actions},
        {"capture.window", capture_window},
        {"ocr.recognize", ocr_recognize},
        {"ax.focused", ax_focused},
        {"ax.dialog_buttons", ax_dialog_buttons},
        {"ax.overlays", ax_overlays},
        {"ax.hit_chain", ax_hit_chain},
        {"ax.window_text", ax_window_text},
        {"ax.window_tree", ax_window_tree},
        {"ax.selected_text", ax_selected_text},
        {"ax.video_rect", ax_video_rect},
        {"ax.watch", ax_watch},
        {"control.observe", control_observe},
        {"control.act", control_act},
        {"control.read", control_read},
        {"control.listen", control_listen},
        {"control.respond", control_respond},
        {"speech.model", speech_model},
        {"speech.fetch", speech_fetch},
        {"mic.devices", mic_devices},
        {"mic.start", mic_start},
        {"mic.stop", mic_stop},
        {"ptt.register", ptt_register},
        {"ptt.unregister", ptt_unregister},
    };
    auto found = handlers.find(name);
    return found == handlers.end() ? nullptr : found->second;
}

int console_of(const wchar_t* pid) {
    // AttachConsole replaces the standard handles; the answer goes to the pipe the helper gave.
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    FreeConsole();
    if (!AttachConsole(static_cast<DWORD>(std::wcstoul(pid, nullptr, 10)))) return 1;
    HWND window = GetConsoleWindow();
    wchar_t title[1024] = {};
    GetConsoleTitleW(title, 1024);
    FreeConsole();
    std::string line = std::to_string(reinterpret_cast<uintptr_t>(window)) + "\n" + win32::utf8(title, std::wcslen(title));
    DWORD written = 0;
    return WriteFile(out, line.data(), static_cast<DWORD>(line.size()), &written, nullptr) ? 0 : 1;
}
