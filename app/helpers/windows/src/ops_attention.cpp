// attention.sample and the watches. One hidden window on its own thread receives every notification and Raw Input.
#define NOMINMAX
#include <windows.h>
#include <audiopolicy.h>
#include <mmdeviceapi.h>
#include <objbase.h>
#include <pdh.h>
#include <pdhmsg.h>
#include <roapi.h>
#include <shellapi.h>
#include <shobjidl.h>
#include <windows.foundation.h>
#include <windows.media.control.h>
#include <wrl/wrappers/corewrappers.h>
#include <wtsapi32.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <bitset>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <future>
#include <map>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "json.h"
#include "ops.h"
#include "uia.h"
#include "win32.h"

namespace {

using namespace win32;
using Microsoft::WRL::ComPtr;

// GUID_CONSOLE_DISPLAY_STATE, spelled out so that no library has to define it.
constexpr GUID kConsoleDisplayState = {0x6fe69556, 0x704a, 0x47a0, {0x8f, 0x24, 0xc2, 0x8d, 0x93, 0x6f, 0xda, 0x47}};
constexpr ULONGLONG kMediaMs = 500;  // video_pids' share of attention.sample's 2000 ms timeout_ms
constexpr uint64_t kActivityMs = 100;  // one key or scroll input.activity, one geometry change per 100 ms
constexpr UINT kProbeMessage = WM_APP;  // probe_input, on the watch thread
constexpr UINT kFollowMessage = WM_APP + 1;  // follow_front, on the watch thread
constexpr UINT_PTR kHoldTimer = 1;      // runs while a push-to-talk hold is down
constexpr UINT_PTR kMoveTimer = 2;      // until the next geometry change may go out
constexpr UINT_PTR kFollowTimer = 3;    // follow_front again
constexpr UINT kHoldMs = 200;

std::atomic<bool> g_workspace{false}, g_presence{false}, g_input{false};  // each watch is on
std::atomic<bool> g_started{false};   // the watch window exists
std::atomic<uint64_t> g_input_watch{0};  // a new watch cannot inherit an earlier pointer gesture
std::atomic<bool> g_counting{false};  // Raw Input is registered to it
std::atomic<bool> g_escape{false};    // input.watch's escape: Escape presses are reported
std::atomic<bool> g_presses_only{false};  // input.watch's presses_only: only mouse_down and mouse_up are reported
HWND g_window = nullptr;              // the watch window, set before g_started
std::mutex g_own_lock;
std::optional<std::vector<DWORD>> g_own;  // the last enabling input.watch's own_pids; none: no event carries own

// Counts since the helper started and the tick of the last input of each kind; never which key.
std::atomic<uint64_t> g_keys{0}, g_left_clicks{0}, g_right_clicks{0}, g_scrolls{0}, g_moves{0};
std::atomic<uint64_t> g_last_key{0}, g_last_pointer{0}, g_last_scroll{0}, g_last_click{0};

// Watch thread only.
uint64_t g_key_sent = 0, g_scroll_sent = 0, g_move_sent = 0, g_geometry_sent = 0;
HWINEVENTHOOK g_front_moves = nullptr;
bool g_display_off = false;
GUID g_desktop = GUID_NULL;
ComPtr<IVirtualDesktopManager> g_desktops;

DWORD front_pid() { return owner_pid(GetForegroundWindow()); }

void edge(const char* name) {
    send_event("presence.edge", json::object({{"edge", json::str(name)}}), g_presence);
}

void workspace_changed(const char* reason, DWORD pid) {
    send_event("workspace.changed", json::object({
        {"reason", json::str(reason)},
        {"front_pid", pid ? json::integer(pid) : json::null()},
    }), g_workspace);
}

// A thread of another process attached to the foreground thread can own the window with the focus.
DWORD key_target() {
    GUITHREADINFO info{};
    info.cbSize = sizeof info;
    GetGUIThreadInfo(0, &info);
    return info.hwndFocus ? owner_pid(info.hwndFocus) : front_pid();
}

// WM_INPUT's queued point is in screen pixels. Preserve negative coordinates on secondary monitors.
POINT message_point() {
    const DWORD xy = GetMessagePos();
    return {static_cast<short>(LOWORD(xy)), static_cast<short>(HIWORD(xy))};
}

// sent: the tick of the last event of a throttled kind.
void activity(const char* kind, uint64_t* sent, uint64_t now, const char* motion = nullptr, bool escape = false, int button = -1) {
    if (!g_input || (g_presses_only && std::strncmp(kind, "mouse_", 6) != 0)) return;
    if (sent) {
        if (now - *sent < kActivityMs) return;
        *sent = now;
    }
    json::Value data = json::object({{"kind", json::str(kind)}});
    if (motion) data.set("motion", json::str(motion));
    const POINT point = message_point();
    if (button >= 0) data.set("button", json::integer(button));
    if (std::strcmp(kind, "mouse_down") == 0) {
        data.set("x", json::integer(point.x));
        data.set("y", json::integer(point.y));
        // WM_INPUT may have waited in the queue. Extend its 32-bit message time across tick rollover.
        const LONG age = static_cast<LONG>(static_cast<DWORD>(now) - static_cast<DWORD>(GetMessageTime()));
        data.set("at", json::number(static_cast<double>(static_cast<int64_t>(now) - age) / 1000.0));
    }
    if (escape) {
        data.set("key", json::str("escape"));
        data.set("at", json::number(static_cast<double>(now) / 1000.0));
    }
    std::optional<std::vector<DWORD>> own;
    {
        std::lock_guard<std::mutex> hold(g_own_lock);
        own = g_own;
    }
    if (own) {
        DWORD target = std::strcmp(kind, "key") == 0 ? key_target() : owner_pid(GetAncestor(WindowFromPoint(point), GA_ROOTOWNER));
        data.set("own", json::boolean(std::find(own->begin(), own->end(), target) != own->end()));
    }
    send_event("input.activity", std::move(data), g_input);
}

// Watch thread only: the keys down, to tell a press from its auto-repeat, and the modifiers held (still_held's bits).
std::bitset<256> g_down;
enum : unsigned { kLeftCtrl = 1, kRightCtrl = 2, kLeftAlt = 4, kRightAlt = 8, kLeftShift = 16, kRightShift = 32,
                  kLeftWin = 64, kRightWin = 128 };
unsigned g_modifiers = 0;

// The unmodified character on the foreground window's layout, else key<virtual key code>.
std::string key_name(unsigned vkey) {
    switch (vkey) {
    case VK_RETURN: return "return";
    case VK_TAB: return "tab";
    case VK_SPACE: return "space";
    case VK_BACK: return "delete";
    case VK_DELETE: return "forward_delete";
    case VK_ESCAPE: return "escape";
    case VK_LEFT: return "left";
    case VK_RIGHT: return "right";
    case VK_UP: return "up";
    case VK_DOWN: return "down";
    }
    HKL layout = GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), nullptr));
    // The top bit marks a dead key.
    wchar_t c = static_cast<wchar_t>(MapVirtualKeyExW(vkey, MAPVK_VK_TO_CHAR, layout) & 0x7FFFFFFF);
    if (c <= L' ' || c == 0x7F || (c >= 0x80 && c < 0xA0) || (c >= 0xD800 && c <= 0xDFFF)) {
        return "key" + std::to_string(vkey);
    }
    CharLowerBuffW(&c, 1);
    return utf8(&c, 1);
}

// Whether key is a modifier.
bool track_modifiers(const RAWKEYBOARD& key) {
    bool right = (key.Flags & RI_KEY_E0) != 0;
    unsigned bit = 0;
    if (key.VKey == VK_CONTROL) bit = right ? kRightCtrl : kLeftCtrl;
    else if (key.VKey == VK_MENU) bit = right ? kRightAlt : kLeftAlt;
    else if (key.VKey == VK_SHIFT) bit = key.MakeCode == 0x36 ? kRightShift : kLeftShift;
    else if (key.VKey == VK_LWIN) bit = kLeftWin;
    else if (key.VKey == VK_RWIN) bit = kRightWin;
    g_modifiers = (key.Flags & RI_KEY_BREAK) ? g_modifiers & ~bit : still_held(g_modifiers) | bit;
    return bit != 0;
}

// Only a shortcut's or submit's key is read. A synthetic key (no device) is no action; its modifiers count as held.
void key_action(const RAWKEYBOARD& key, bool modifier, bool synthetic) {
    unsigned vkey = key.VKey;
    if (vkey == 0 || vkey >= 255) return;
    bool up = (key.Flags & RI_KEY_BREAK) != 0, repeat = !up && g_down[vkey];
    g_down[vkey] = !up;
    if (modifier || up || repeat || synthetic || !uia::actions_on()) return;
    // AltGr sends a left Ctrl with the right Alt: neither is a modifier of its own, the key types a character.
    bool altgr = (g_modifiers & kRightAlt) && (g_modifiers & kLeftCtrl);
    bool ctrl = (g_modifiers & kRightCtrl) || ((g_modifiers & kLeftCtrl) && !(g_modifiers & kRightAlt));
    bool alt = (g_modifiers & kLeftAlt) || ((g_modifiers & kRightAlt) && !altgr);
    bool shift = (g_modifiers & (kLeftShift | kRightShift)) != 0;
    bool win = (g_modifiers & (kLeftWin | kRightWin)) != 0;
    if (altgr && !win && !(g_modifiers & kRightCtrl)) return;
    DWORD pid = front_pid();
    if (!pid) return;
    if (!ctrl && !alt && !win) {
        if (vkey == VK_RETURN && !shift) uia::key_action(pid, "submit", "return");
        return;
    }
    std::string keys;
    for (auto held : {std::make_pair(ctrl, "ctrl"), std::make_pair(alt, "alt"), std::make_pair(shift, "shift"),
                      std::make_pair(win, "cmd")}) {
        if (held.first) keys += std::string(held.second) + "+";
    }
    uia::key_action(pid, "shortcut", keys + key_name(vkey));
}

// Relative counts, whatever the pixel scale; absolute pen and remote input has no safe delta and takes over at once.
void pointer_motion(const RAWMOUSE& mouse, uint64_t now, bool dragging) {
    if (!g_input || g_presses_only) return;
    enum class Motion { none, nudge, continuous, drag };
    static Motion prior = Motion::none;
    static uint64_t began = 0, previous = 0, watch = 0;
    static double distance = 0;
    const uint64_t current_watch = g_input_watch;
    if (now - previous >= 180 || !previous || current_watch != watch) {
        watch = current_watch;
        began = now;
        distance = 0;
        prior = Motion::none;
    }
    previous = now;
    bool absolute = (mouse.usFlags & MOUSE_MOVE_ABSOLUTE) != 0;
    if (!absolute) distance += std::hypot(static_cast<double>(mouse.lLastX), static_cast<double>(mouse.lLastY));
    bool sustained = absolute || now - began >= kActivityMs || distance > 12 ||
                     prior == Motion::drag || prior == Motion::continuous;
    Motion current = dragging ? Motion::drag : sustained ? Motion::continuous : Motion::nudge;
    if (current != prior || now - g_move_sent >= kActivityMs) {
        g_move_sent = now;
        activity("move", nullptr, now, dragging ? "drag" : sustained ? "continuous" : "nudge");
    }
    prior = current;
}

// Counts only whether a key went down, never which one.
void count_input(const RAWINPUT& raw, uint64_t now, bool dragging) {
    static uint64_t watch = 0;
    const uint64_t current_watch = g_input_watch;
    if (watch != current_watch) {
        watch = current_watch;
        g_move_sent = g_scroll_sent = g_key_sent = 0;
    }
    bool synthetic = raw.header.hDevice == nullptr;
    if (raw.header.dwType == RIM_TYPEKEYBOARD) {
        // control.act's own keys (SendInput's dwExtraInfo) are no user's.
        if (raw.data.keyboard.ExtraInformation == kInputMarker) return;
        // Read before key_action marks the key down: a held Escape's auto-repeat is no press.
        bool escape = g_escape && raw.data.keyboard.VKey == VK_ESCAPE && !(raw.data.keyboard.Flags & RI_KEY_BREAK) &&
                      !g_down[VK_ESCAPE];
        const bool modifier = track_modifiers(raw.data.keyboard);
        if (ptt_key(raw.data.keyboard.VKey, raw.data.keyboard.Flags, modifier, g_modifiers)) {
            SetTimer(g_window, kHoldTimer, kHoldMs, nullptr);
        }
        key_action(raw.data.keyboard, modifier, synthetic);
        if (raw.data.keyboard.Flags & RI_KEY_BREAK) return;
        ++g_keys;
        g_last_key = now;
        if (escape) activity("key", nullptr, now, nullptr, true);
        else activity("key", &g_key_sent, now);
        return;
    }
    if (raw.header.dwType != RIM_TYPEMOUSE) return;
    const RAWMOUSE& mouse = raw.data.mouse;
    // control.act's own input (SendInput's dwExtraInfo) is no user's.
    if (mouse.ulExtraInformation == kInputMarker) return;
    USHORT buttons = mouse.usButtonFlags;
    // An absolute device (a pen, a remote session) repeats its position with every button change.
    bool moved = (mouse.usFlags & MOUSE_MOVE_ABSOLUTE) ? buttons == 0 : (mouse.lLastX != 0 || mouse.lLastY != 0);
    if (moved) {
        ++g_moves;
        pointer_motion(mouse, now, dragging);
        g_last_pointer = now;
    }
    if (buttons & RI_MOUSE_LEFT_BUTTON_DOWN) ++g_left_clicks;
    if (buttons & RI_MOUSE_RIGHT_BUTTON_DOWN) ++g_right_clicks;
    // A single Raw Input packet can contain changes for multiple buttons.
    constexpr USHORT down[] = {RI_MOUSE_LEFT_BUTTON_DOWN, RI_MOUSE_RIGHT_BUTTON_DOWN, RI_MOUSE_MIDDLE_BUTTON_DOWN,
                               RI_MOUSE_BUTTON_4_DOWN, RI_MOUSE_BUTTON_5_DOWN};
    for (int i = 0; i < 5; ++i) {
        if (buttons & down[i]) {
            g_last_click = now;
            activity("mouse_down", nullptr, now, nullptr, false, i);
        }
        if (buttons & (down[i] << 1)) activity("mouse_up", nullptr, now, nullptr, false, i);
    }
    if (buttons & (RI_MOUSE_WHEEL | RI_MOUSE_HWHEEL)) {
        ++g_scrolls;
        g_last_scroll = now;
        activity("scroll", &g_scroll_sent, now);
    }
    if ((buttons & (RI_MOUSE_LEFT_BUTTON_UP | RI_MOUSE_RIGHT_BUTTON_DOWN)) && !synthetic && uia::actions_on()) {
        const POINT at = message_point();
        if (buttons & RI_MOUSE_LEFT_BUTTON_UP) uia::click_action(at, false);
        if (buttons & RI_MOUSE_RIGHT_BUTTON_DOWN) uia::click_action(at, true);
    }
}

void raw_input(HRAWINPUT handle) {
    RAWINPUT raw{};
    UINT size = sizeof raw;
    if (GetRawInputData(handle, RID_INPUT, &raw, &size, sizeof(RAWINPUTHEADER)) == static_cast<UINT>(-1)) return;
    bool dragging = g_input && !g_presses_only && raw.header.dwType == RIM_TYPEMOUSE &&
                    (key_down(VK_LBUTTON) || key_down(VK_RBUTTON) || key_down(VK_MBUTTON));
    count_input(raw, GetTickCount64(), dragging);
}

// The replay's switch: virtual keys (negative: released), mouse, X,Y (a click), lock, own (control.act's input).
void probe_input() {
    wchar_t steps[256] = {};
    GetEnvironmentVariableW(L"AC_HELPER_INPUT_PROBE", steps, 256);
    std::wistringstream read(steps);
    ULONG extra = 0;
    for (std::wstring step; read >> step;) {
        if (step == L"own") {
            extra ^= kInputMarker;
            continue;
        }
        if (step == L"lock") {
            SendMessageW(g_window, WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK, 0);
            continue;
        }
        if (POINT at{}; swscanf_s(step.c_str(), L"%ld,%ld", &at.x, &at.y) == 2) {
            uia::click_action(at, false);
            continue;
        }
        RAWINPUT raw{};
        raw.header.hDevice = INVALID_HANDLE_VALUE;
        if (step == L"mouse") {
            raw.header.dwType = RIM_TYPEMOUSE;
            raw.data.mouse.usButtonFlags = RI_MOUSE_LEFT_BUTTON_DOWN;
            raw.data.mouse.ulExtraInformation = extra;
        } else {
            int code = static_cast<int>(std::wcstol(step.c_str(), nullptr, 10)), vkey = std::abs(code);
            RAWKEYBOARD& key = raw.data.keyboard;
            raw.header.dwType = RIM_TYPEKEYBOARD;
            key.MakeCode = static_cast<USHORT>(MapVirtualKeyW(vkey, MAPVK_VK_TO_VSC));
            key.Flags = static_cast<USHORT>((code < 0 ? RI_KEY_BREAK : 0) | (vkey == VK_RMENU ? RI_KEY_E0 : 0));
            key.VKey = static_cast<USHORT>(vkey == VK_RMENU ? VK_MENU : vkey);
            key.ExtraInformation = extra;
        }
        count_input(raw, GetTickCount64(), false);
    }
}

// The display's on and off; dimmed counts as on. Registering sends the current state, which is no edge.
void display_state(const POWERBROADCAST_SETTING& setting) {
    if (setting.PowerSetting != kConsoleDisplayState || setting.DataLength < sizeof(DWORD)) return;
    DWORD state = 0;
    std::memcpy(&state, setting.Data, sizeof state);
    bool off = state == 0;
    if (off != g_display_off) edge(off ? "display_sleep" : "display_wake");
    g_display_off = off;
}

void geometry_changed() {
    KillTimer(g_window, kMoveTimer);
    g_geometry_sent = GetTickCount64();
    workspace_changed("geometry", front_pid());
}

// The last step of a move always gets its event, late by kActivityMs at most.
void CALLBACK window_moved(HWINEVENTHOOK, DWORD, HWND hwnd, LONG object, LONG child, DWORD, DWORD) {
    if (hwnd != GetForegroundWindow() || object != OBJID_WINDOW || child != CHILDID_SELF) return;
    const uint64_t since = GetTickCount64() - g_geometry_sent;
    if (since >= kActivityMs) geometry_changed();
    else SetTimer(g_window, kMoveTimer, static_cast<UINT>(kActivityMs - since), nullptr);
}

// The location events of the front window's thread alone: those of all come with every step of the pointer and each caret.
void follow_front(HWND front) {
    if (g_front_moves) UnhookWinEvent(std::exchange(g_front_moves, nullptr));
    if (!g_workspace || !front) return;
    DWORD pid = 0, thread = GetWindowThreadProcessId(front, &pid);
    wchar_t type[32] = {};
    GetClassNameW(front, type, 32);
    // A classic console window gives its program's process and thread, but its events come from the console host's.
    if (std::wcscmp(type, L"ConsoleWindowClass") == 0) pid = thread = 0;
    g_front_moves = SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, nullptr, window_moved, pid,
                                    thread, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
}

// The event also reports windows that did not get the foreground. The first desktop seen is only recorded.
void CALLBACK foreground(HWINEVENTHOOK, DWORD, HWND hwnd, LONG, LONG, DWORD, DWORD) {
    HWND front = GetForegroundWindow();
    follow_front(front);
    // It can also come before the window has the foreground.
    if (front != hwnd) SetTimer(g_window, kFollowTimer, kActivityMs, nullptr);
    if (front && front == hwnd) uia::front_changed(front);
    if (!g_workspace) {
        g_desktop = GUID_NULL;
        return;
    }
    if (!front || front != hwnd) return;
    DWORD pid = owner_pid(front);
    GUID desktop = GUID_NULL;
    if (g_desktops && SUCCEEDED(g_desktops->GetWindowDesktopId(front, &desktop)) && desktop != GUID_NULL) {
        const GUID before = std::exchange(g_desktop, desktop);
        if (before != GUID_NULL && before != desktop) workspace_changed("space", pid);
    }
    workspace_changed("front_app", pid);
}

LRESULT CALLBACK window_proc(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam) {
    switch (message) {
    case WM_INPUT:
        raw_input(reinterpret_cast<HRAWINPUT>(lparam));
        break;  // DefWindowProc frees the input
    case kProbeMessage:
        probe_input();
        return 0;
    case kFollowMessage:
        follow_front(GetForegroundWindow());
        return 0;
    case WM_WTSSESSION_CHANGE:
        if (wparam == WTS_SESSION_LOCK) {
            g_down.reset();
            g_modifiers = 0;
            ptt_lock();
            edge("lock");
        }
        if (wparam == WTS_SESSION_UNLOCK) edge("unlock");
        return 0;
    case WM_TIMER:
        if (wparam == kHoldTimer && !ptt_holding()) KillTimer(hwnd, kHoldTimer);
        if (wparam == kFollowTimer) {
            KillTimer(hwnd, kFollowTimer);
            follow_front(GetForegroundWindow());
        }
        if (wparam == kMoveTimer || wparam == kFollowTimer) geometry_changed();
        return 0;
    case WM_POWERBROADCAST:
        if (wparam == PBT_APMSUSPEND) edge("sleep");
        if (wparam == PBT_APMRESUMEAUTOMATIC) edge("wake");
        if (wparam == PBT_POWERSETTINGCHANGE && lparam) {
            display_state(*reinterpret_cast<const POWERBROADCAST_SETTING*>(lparam));
        }
        return TRUE;
    case WM_DISPLAYCHANGE:
        if (g_workspace) workspace_changed("screens", front_pid());
        return 0;
    }
    return DefWindowProcW(hwnd, message, wparam, lparam);
}

// Hidden, but top-level: a message-only window gets no WM_DISPLAYCHANGE and no power broadcast.
void watch_thread(std::promise<void> started) {
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    WNDCLASSW type{};
    type.lpfnWndProc = window_proc;
    type.hInstance = GetModuleHandleW(nullptr);
    type.lpszClassName = L"AcHelperWatch";
    RegisterClassW(&type);
    HWND window = CreateWindowExW(WS_EX_TOOLWINDOW, type.lpszClassName, L"", WS_POPUP, 0, 0, 0, 0, nullptr, nullptr,
                                  type.hInstance, nullptr);
    if (window) {
        WTSRegisterSessionNotification(window, NOTIFY_FOR_THIS_SESSION);
        RegisterPowerSettingNotification(window, &kConsoleDisplayState, DEVICE_NOTIFY_WINDOW_HANDLE);
        SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, nullptr, foreground, 0, 0,
                        WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
        CoCreateInstance(__uuidof(VirtualDesktopManager), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&g_desktops));
        RAWINPUTDEVICE devices[2] = {{0x01, 0x06, RIDEV_INPUTSINK, window}, {0x01, 0x02, RIDEV_INPUTSINK, window}};
        g_counting = RegisterRawInputDevices(devices, 2, static_cast<UINT>(sizeof(RAWINPUTDEVICE))) != 0;
        g_window = window;
        g_started = true;
    }
    started.set_value();
    if (!window) return;
    MSG message;
    while (GetMessageW(&message, nullptr, 0, 0) > 0) DispatchMessageW(&message);
}

// Each watch's success answer is out before its first event; turning it off drops events from then on.
Outcome watch(const json::Value& params, std::atomic<bool>& on, void (*turn_on)()) {
    if (!g_started) return failure("internal", "the helper's watch window did not start");
    bool enabled = flag(params, "enabled");
    if (!enabled) on = false;
    Outcome out = success(json::object({{"watching", json::boolean(enabled)}}));
    if (enabled) out.answered = turn_on;
    return out;
}

struct Audio {
    bool input = false, output = false;  // has an active session
};

// False when the sessions cannot be read.
bool add_sessions(IMMDevice* device, bool input, std::map<DWORD, Audio>& into) {
    ComPtr<IAudioSessionManager2> manager;
    ComPtr<IAudioSessionEnumerator> sessions;
    int count = 0;
    if (FAILED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr, &manager)) ||
        FAILED(manager->GetSessionEnumerator(&sessions)) || FAILED(sessions->GetCount(&count))) {
        return false;
    }
    for (int k = 0; k < count; ++k) {
        ComPtr<IAudioSessionControl> control;
        ComPtr<IAudioSessionControl2> control2;
        AudioSessionState state = AudioSessionStateExpired;
        DWORD pid = 0;
        if (FAILED(sessions->GetSession(k, &control)) || FAILED(control->GetState(&state))) return false;
        if (state == AudioSessionStateExpired) continue;
        if (FAILED(control.As(&control2)) || FAILED(control2->GetProcessId(&pid))) return false;
        if (!pid) continue;
        Audio& audio = into[pid];
        if (state == AudioSessionStateActive) (input ? audio.input : audio.output) = true;
    }
    return true;
}

// Null while the helper itself records.
json::Value mic_active(IMMDeviceEnumerator* devices) {
    std::map<DWORD, Audio> sessions;
    for (ERole role : {eConsole, eCommunications}) {
        ComPtr<IMMDevice> device;
        if (FAILED(devices->GetDefaultAudioEndpoint(eCapture, role, &device)) ||
            !add_sessions(device.Get(), true, sessions)) {
            return json::null();
        }
    }
    auto mine = sessions.find(GetCurrentProcessId());
    if (mine != sessions.end() && mine->second.input) return json::null();
    for (const auto& session : sessions) {
        if (session.second.input) return json::boolean(true);
    }
    return json::boolean(false);
}

json::Value audio_clients(IMMDeviceEnumerator* devices, Apps& apps) {
    std::map<DWORD, Audio> clients;
    for (EDataFlow flow : {eRender, eCapture}) {
        ComPtr<IMMDeviceCollection> endpoints;
        UINT count = 0;
        if (FAILED(devices->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, &endpoints)) ||
            FAILED(endpoints->GetCount(&count))) {
            return json::null();
        }
        for (UINT k = 0; k < count; ++k) {
            ComPtr<IMMDevice> device;
            if (FAILED(endpoints->Item(k, &device)) || !add_sessions(device.Get(), flow == eCapture, clients)) {
                return json::null();
            }
        }
    }
    json::Value list = json::array();
    for (const auto& client : clients) {
        const App& app = apps.get(client.first);
        list.push(json::object({
            {"pid", json::integer(client.first)},
            {"app_id", app.app_id},
            {"name", app.name},
            {"running_input", json::boolean(client.second.input)},
            {"running_output", json::boolean(client.second.output)},
        }));
    }
    return list;
}

// 0 to 1; null without a reading.
json::Value gpu_busy(DWORD pid) {
    std::optional<std::vector<GpuEngineUse>> engines = gpu_engine_use();
    if (!engines) return json::null();
    std::wstring prefix = L"pid_" + std::to_wstring(pid) + L"_";  // instances are pid_<pid>_luid_..._engtype_<kind>
    double busiest = 0;
    for (const GpuEngineUse& engine : *engines) {
        if (engine.instance.compare(0, prefix.size(), prefix) == 0) busiest = std::max(busiest, engine.percent);
    }
    return json::number(std::min(1.0, busiest / 100));
}

namespace control = ABI::Windows::Media::Control;
using Microsoft::WRL::Wrappers::HString;
using Microsoft::WRL::Wrappers::HStringReference;

std::wstring lower_text(HSTRING text) {
    UINT32 length = 0;
    const wchar_t* raw = WindowsGetStringRawBuffer(text, &length);
    return lower(std::wstring(raw, length));
}

// AUMIDs in lower case; false when the manager does not answer, as in a session without a desktop.
bool playing_sessions(std::vector<std::wstring>& out) {
    ComPtr<control::IGlobalSystemMediaTransportControlsSessionManagerStatics> statics;
    ComPtr<ABI::Windows::Foundation::IAsyncOperation<control::GlobalSystemMediaTransportControlsSessionManager*>> request;
    ComPtr<control::IGlobalSystemMediaTransportControlsSessionManager> manager;
    ComPtr<ABI::Windows::Foundation::Collections::IVectorView<control::GlobalSystemMediaTransportControlsSession*>> list;
    UINT32 count = 0;
    if (FAILED(RoGetActivationFactory(
            HStringReference(RuntimeClass_Windows_Media_Control_GlobalSystemMediaTransportControlsSessionManager).Get(),
            IID_PPV_ARGS(&statics))) ||
        FAILED(statics->RequestAsync(&request)) ||
        !await(request.Get(), GetTickCount64() + kMediaMs) || FAILED(request->GetResults(&manager)) || !manager ||
        FAILED(manager->GetSessions(&list)) || !list || FAILED(list->get_Size(&count))) {
        return false;
    }
    for (UINT32 k = 0; k < count; ++k) {
        ComPtr<control::IGlobalSystemMediaTransportControlsSession> session;
        ComPtr<control::IGlobalSystemMediaTransportControlsSessionPlaybackInfo> info;
        control::GlobalSystemMediaTransportControlsSessionPlaybackStatus status{};
        HString id;
        if (SUCCEEDED(list->GetAt(k, &session)) && session && SUCCEEDED(session->GetPlaybackInfo(&info)) && info &&
            SUCCEEDED(info->get_PlaybackStatus(&status)) &&
            status == control::GlobalSystemMediaTransportControlsSessionPlaybackStatus_Playing &&
            SUCCEEDED(session->get_SourceAppUserModelId(id.GetAddressOf()))) {
            out.push_back(lower_text(id.Get()));
        }
    }
    return true;
}

// Of the windows whose app a playing media session names; browsers report music too. Null without an answer.
json::Value video_pids() {
    std::vector<std::wstring> playing;
    if (!playing_sessions(playing)) return json::null();
    struct Found {
        std::vector<std::wstring>* playing;
        std::map<DWORD, std::wstring> app_ids;  // by pid: the package's AUMID, else the executable's name
        std::vector<DWORD> pids;
    } found{&playing, {}, {}};
    if (!playing.empty()) {
        EnumWindows([](HWND hwnd, LPARAM into) -> BOOL {
            Found& f = *reinterpret_cast<Found*>(into);
            DWORD pid = IsWindowVisible(hwnd) ? owner_pid(hwnd) : 0;
            if (!pid || std::find(f.pids.begin(), f.pids.end(), pid) != f.pids.end()) return TRUE;
            if (!f.app_ids.count(pid)) {
                Handle process = open_process(pid);
                f.app_ids[pid] = lower(app_id_of(process.Get(), base_name(image_path(process.Get()))));
            }
            const std::wstring& own = f.app_ids[pid];
            std::wstring names[] = {lower(window_app_id(hwnd)), own, stem(own)};
            for (const std::wstring& name : names) {
                if (!name.empty() && std::find(f.playing->begin(), f.playing->end(), name) != f.playing->end()) {
                    f.pids.push_back(pid);
                    break;
                }
            }
            return TRUE;
        }, reinterpret_cast<LPARAM>(&found));
    }
    std::sort(found.pids.begin(), found.pids.end());
    json::Value list = json::array();
    for (DWORD pid : found.pids) list.push(json::integer(pid));
    return list;
}

// Not by a maximized window with a title bar, which covers a display without a taskbar.
bool front_covers_display() {
    HWND root = front_root();
    if (!root || is_desktop(root)) return false;
    LONG_PTR ex = GetWindowLongPtrW(root, GWL_EXSTYLE);
    if ((ex & WS_EX_LAYERED) && (ex & WS_EX_TRANSPARENT)) return false;
    if (IsZoomed(root) && (GetWindowLongPtrW(root, GWL_STYLE) & WS_CAPTION) == WS_CAPTION) return false;
    MONITORINFO monitor{};
    monitor.cbSize = sizeof monitor;
    RECT r{};
    if (!GetMonitorInfoW(MonitorFromWindow(root, MONITOR_DEFAULTTONEAREST), &monitor) ||
        FAILED(DwmGetWindowAttribute(root, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof r))) {
        return false;
    }
    const RECT& m = monitor.rcMonitor;
    return r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom;
}

// Null for a screen saver, a locked session or one off the console (QUNS_NOT_PRESENT).
json::Value screen_mode() {
    QUERY_USER_NOTIFICATION_STATE state{};
    if (FAILED(SHQueryUserNotificationState(&state))) return json::null();
    switch (state) {
    case QUNS_BUSY:  // a full-screen app, or the presentation settings
    case QUNS_APP:   // a full-screen Store app
        return json::str("fullscreen");
    case QUNS_RUNNING_D3D_FULL_SCREEN:
        return json::str("exclusive");
    case QUNS_PRESENTATION_MODE:
        return json::str("presentation");
    case QUNS_ACCEPTS_NOTIFICATIONS:
    case QUNS_QUIET_TIME:
        return json::str(front_covers_display() ? "fullscreen" : "windowed");
    default:
        return json::null();
    }
}

bool session_locked() {
    BOOL saver = FALSE;
    if (SystemParametersInfoW(SPI_GETSCREENSAVERRUNNING, 0, &saver, 0) && saver) return true;
    WTSINFOEXW* info = nullptr;
    DWORD bytes = 0;
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTSSessionInfoEx,
                                     reinterpret_cast<LPWSTR*>(&info), &bytes)) {
        return false;
    }
    bool locked = info->Level == 1 && info->Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_LOCK;
    WTSFreeMemory(info);
    return locked;
}

// Null when Windows gives no reading: 0 would read as input just now.
json::Value idle_seconds() {
    LASTINPUTINFO last{};
    last.cbSize = sizeof last;
    if (!GetLastInputInfo(&last)) return json::null();
    return json::number(static_cast<DWORD>(GetTickCount() - last.dwTime) / 1000.0);
}

json::Value front_json(const std::vector<Window>& windows, DWORD pid, HWND front, bool titles, Apps& apps) {
    if (!pid) return json::null();
    const Window* best = nullptr;
    for (const Window& w : windows) {
        if (w.hwnd == front) {
            best = &w;
            break;
        }
        if (!best && w.pid == pid) best = &w;
    }
    const App app = apps.of(front, pid, titles);
    return json::object({
        {"pid", json::integer(pid)},
        {"name", app.name},
        {"app_id", app.app_id},
        {"exe", app.exe},
        {"window", best ? window_json(*best, titles, apps) : json::null()},
        {"category", json::null()},  // Windows apps declare none; agentd's app table names them
    });
}

bool consent_in_use(HKEY key) {
    for (DWORD k = 0;; ++k) {
        wchar_t name[256];
        DWORD length = 256;
        LSTATUS status = RegEnumKeyExW(key, k, name, &length, nullptr, nullptr, nullptr, nullptr);
        if (status == ERROR_NO_MORE_ITEMS) return false;
        uint64_t start = 0, stop = 0;
        DWORD bytes = sizeof start;
        if (status != ERROR_SUCCESS ||
            RegGetValueW(key, name, L"LastUsedTimeStart", RRF_RT_REG_QWORD, nullptr, &start, &bytes) != ERROR_SUCCESS) {
            continue;
        }
        bytes = sizeof stop;
        if (start > 0 &&
            RegGetValueW(key, name, L"LastUsedTimeStop", RRF_RT_REG_QWORD, nullptr, &stop, &bytes) == ERROR_SUCCESS &&
            stop == 0) {
            return true;
        }
    }
}

// The consent store's entry has started and not stopped; desktop apps are under NonPackaged. Null when unreadable.
json::Value camera_active() {
    const wchar_t* webcam =
        L"Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\webcam";
    HKEY store = nullptr;
    LSTATUS opened = RegOpenKeyExW(HKEY_CURRENT_USER, webcam, 0, KEY_READ, &store);
    if (opened == ERROR_FILE_NOT_FOUND) return json::boolean(false);
    if (opened != ERROR_SUCCESS) return json::null();
    bool active = consent_in_use(store);
    HKEY desktop = nullptr;
    if (!active && RegOpenKeyExW(store, L"NonPackaged", 0, KEY_READ, &desktop) == ERROR_SUCCESS) {
        active = consent_in_use(desktop);
        RegCloseKey(desktop);
    }
    RegCloseKey(store);
    return json::boolean(active);
}

json::Value mouse_window(const std::vector<Window>& windows, bool titles, Apps& apps) {
    POINT at{};
    HWND root = GetCursorPos(&at) ? root_at(at) : nullptr;
    for (const Window& w : windows) {
        if (w.hwnd == root) return window_json(w, titles, apps);
    }
    return json::null();
}

json::Value input_counters() {
    return json::object({
        {"keys", json::integer(static_cast<int64_t>(g_keys.load()))},
        {"left_clicks", json::integer(static_cast<int64_t>(g_left_clicks.load()))},
        {"right_clicks", json::integer(static_cast<int64_t>(g_right_clicks.load()))},
        {"scrolls", json::integer(static_cast<int64_t>(g_scrolls.load()))},
        {"moves", json::integer(static_cast<int64_t>(g_moves.load()))},
    });
}

json::Value input_idles() {
    uint64_t now = GetTickCount64();
    auto idle = [now](const std::atomic<uint64_t>& last) {
        uint64_t at = last.load();
        return json::number(at < now ? static_cast<double>(now - at) / 1000.0 : 0.0);
    };
    return json::object({
        {"key", idle(g_last_key)},
        {"pointer", idle(g_last_pointer)},
        {"scroll", idle(g_last_scroll)},
        {"click", idle(g_last_click)},
    });
}

}  // namespace

bool keyboard_watched() { return g_counting; }

void start_watches() {
    uint64_t now = GetTickCount64();
    for (std::atomic<uint64_t>* last : {&g_last_key, &g_last_pointer, &g_last_scroll, &g_last_click}) *last = now;
    std::promise<void> started;
    std::future<void> up = started.get_future();
    std::thread(watch_thread, std::move(started)).detach();
    up.wait();
}

Outcome attention_sample(const json::Value& params) {
    const bool signals_only = flag(params, "signals_only");
    const bool media = !params.get("include_media") || flag(params, "include_media");
    bool titles = flag(params, "include_titles");
    FILETIME now{};
    GetSystemTimePreciseAsFileTime(&now);
    std::vector<Window> windows = signals_only ? std::vector<Window>{} : screen_windows();
    HWND front = GetForegroundWindow();
    DWORD pid = owner_pid(front);
    Apps apps;
    json::Value result = json::object({
        {"ts", json::number(unix_seconds(now))},
        {"front", signals_only ? json::null() : front_json(windows, pid, front, titles, apps)},
        {"mouse_window", signals_only ? json::null() : mouse_window(windows, titles, apps)},
        {"idle_s", idle_seconds()},
        {"locked", json::boolean(session_locked())},
    });
    const bool guard = flag(params, "guard_focus");
    const uia::Focus focus = uia::read_focus(pid, guard, !signals_only);
    result.set("secure_input", focus.blocked ? json::boolean(*focus.blocked) : json::null());
    if (guard) result.set("focus_clear", focus.clear ? json::boolean(*focus.clear) : json::null());
    size_t role = 0;
    for (const char* key : {"focus_role", "focus_window_role", "focus_window_subrole"}) {
        result.set(key, focus.roles[role++]);
    }
    result.set("camera_active", media ? camera_active() : json::null());
    Com com;
    ComPtr<IMMDeviceEnumerator> devices;
    if (media) CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices));
    result.set("mic_active", devices ? mic_active(devices.Get()) : json::null());
    result.set("audio_clients",
               devices && flag(params, "include_audio") ? audio_clients(devices.Get(), apps) : json::null());
    result.set("video_pids", media ? video_pids() : json::null());
    bool counted = flag(params, "include_input") && g_counting;
    result.set("input_counters", counted ? input_counters() : json::null());
    result.set("input_idles", counted ? input_idles() : json::null());
    result.set("front_gpu_busy", media && pid ? gpu_busy(pid) : json::null());
    result.set("capture_indicator", json::null());  // Windows has none to read
    result.set("screen_mode", screen_mode());
    return success(std::move(result));
}

Outcome presence_watch(const json::Value& params) {
    return watch(params, g_presence, [] { g_presence = true; });
}

Outcome input_watch(const json::Value& params) {
    // Each request runs on its own thread, and the shell's watchers can enable at once.
    static std::mutex serial;
    std::lock_guard<std::mutex> one(serial);
    const bool enabled = flag(params, "enabled");
    if (!g_counting && enabled) return failure("internal", "Raw Input could not be registered");
    if (enabled) {
        std::optional<std::vector<DWORD>> own;
        if (const json::Value* pids = params.get("own_pids")) {
            own.emplace();
            for (const json::Value& pid : pids->values) own->push_back(static_cast<DWORD>(pid.i));
        }
        std::lock_guard<std::mutex> hold(g_own_lock);
        g_own = std::move(own);
    }
    // An enable without escape keeps it, also from an earlier enable not answered yet; a stop turns it off.
    const json::Value* escape = params.get("escape");
    g_escape = enabled && (escape ? escape->b : g_escape.load());
    g_presses_only = flag(params, "presses_only");
    return watch(params, g_input, [] {
        if (!g_input) ++g_input_watch;
        g_input = true;
        if (GetEnvironmentVariableW(L"AC_HELPER_INPUT_PROBE", nullptr, 0)) PostMessageW(g_window, kProbeMessage, 0, 0);
    });
}

Outcome workspace_watch(const json::Value& params) {
    Outcome out = watch(params, g_workspace, [] {
        g_workspace = true;
        PostMessageW(g_window, kFollowMessage, 0, 0);
    });
    if (!g_workspace) PostMessageW(g_window, kFollowMessage, 0, 0);
    if (out.ok && flag(params, "enabled")) {
        DWORD pid = front_pid();
        out.result.set("front_pid", pid ? json::integer(pid) : json::null());
    }
    return out;
}

Outcome input_modifiers(const json::Value&) {
    return success(json::object({
        {"alt", json::boolean(key_down(VK_MENU))},
        {"shift", json::boolean(key_down(VK_SHIFT))},
        {"control", json::boolean(key_down(VK_CONTROL))},
        {"meta", json::boolean(key_down(VK_LWIN) || key_down(VK_RWIN))},
    }));
}
