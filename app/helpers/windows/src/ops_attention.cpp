// The attention ops (attention.sample, presence.watch, input.modifiers, input.watch) and
// workspace.watch, with their events. One hidden window on its own thread receives the session, power,
// display, foreground and Raw Input notifications of all three watches, and the actions of input.actions (uia.cpp).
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
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <exception>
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

// GUID_CONSOLE_DISPLAY_STATE, spelled out so that no library has to define it.
constexpr GUID kConsoleDisplayState = {0x6fe69556, 0x704a, 0x47a0, {0x8f, 0x24, 0xc2, 0x8d, 0x93, 0x6f, 0xda, 0x47}};
constexpr ULONGLONG kMediaMs = 500;  // video_pids' share of attention.sample's 2000 ms timeout_ms
constexpr uint64_t kActivityMs = 100;  // one key or scroll input.activity per 100 ms
constexpr UINT kProbeMessage = WM_APP;  // input_probe's input, fed on the watch thread
constexpr UINT_PTR kHoldTimer = 1;      // runs while a push-to-talk hold is down
constexpr UINT kHoldMs = 200;

std::atomic<bool> g_workspace{false}, g_presence{false}, g_input{false};  // each watch is on
std::atomic<bool> g_started{false};   // the watch window exists
std::atomic<uint64_t> g_input_watch{0};  // a new watch cannot inherit an earlier pointer gesture
std::atomic<bool> g_counting{false};  // Raw Input is registered to it
std::atomic<bool> g_escape{false};    // input.watch's escape: Escape presses are reported
HWND g_window = nullptr;              // the watch window, set before g_started
std::mutex g_own_lock;
std::optional<std::vector<DWORD>> g_own;  // the last enabling input.watch's own_pids; none: no event carries own

// Counts since the helper started and the tick of the last input of each kind; never which key.
std::atomic<uint64_t> g_keys{0}, g_left_clicks{0}, g_right_clicks{0}, g_scrolls{0}, g_moves{0};
std::atomic<uint64_t> g_last_key{0}, g_last_pointer{0}, g_last_scroll{0}, g_last_click{0};

// Watch thread only.
uint64_t g_key_sent = 0, g_scroll_sent = 0, g_move_sent = 0;
bool g_display_off = false;
GUID g_desktop = GUID_NULL;
IVirtualDesktopManager* g_desktops = nullptr;

DWORD front_pid() {
    HWND front = GetForegroundWindow();
    return front ? owner_pid(front) : 0;
}

void edge(const char* name) {
    json::Value data = json::object();
    data.set("edge", json::str(name));
    send_event("presence.edge", std::move(data), g_presence);
}

void workspace_changed(const char* reason, DWORD pid) {
    json::Value data = json::object();
    data.set("reason", json::str(reason));
    data.set("front_pid", pid ? json::integer(pid) : json::null());
    send_event("workspace.changed", std::move(data), g_workspace);
}

// The process a key goes to: that of the window with the keyboard focus, which a thread of another process attached to
// the foreground thread can own, else the foreground window's.
DWORD key_target() {
    GUITHREADINFO info{};
    info.cbSize = sizeof info;
    HWND focus = GetGUIThreadInfo(0, &info) ? info.hwndFocus : nullptr;
    HWND window = focus ? focus : GetForegroundWindow();
    return window ? owner_pid(window) : 0;
}

// The process a pointer input goes to: that of the root owner of the window under the cursor. WindowFromPoint skips
// click-through (layered WS_EX_TRANSPARENT), hidden and disabled windows, as macOS's event names the window able to
// take it. Raw Input carries no target or position, so both are read as the message is handled, where macOS reads the
// event's own.
DWORD pointer_target() {
    POINT at{};
    HWND under = GetCursorPos(&at) ? WindowFromPoint(at) : nullptr;
    HWND root = under ? GetAncestor(under, GA_ROOTOWNER) : nullptr;
    return root ? owner_pid(root) : 0;
}

// sent: the tick of the last event of a throttled kind, else nullptr. escape: the key is an Escape press.
void activity(const char* kind, uint64_t* sent, uint64_t now, const char* motion = nullptr, bool escape = false) {
    if (!g_input) return;
    if (sent) {
        if (now - *sent < kActivityMs) return;
        *sent = now;
    }
    json::Value data = json::object();
    data.set("kind", json::str(kind));
    if (motion) data.set("motion", json::str(motion));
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
        DWORD target = std::strcmp(kind, "key") == 0 ? key_target() : pointer_target();
        data.set("own", json::boolean(std::find(own->begin(), own->end(), target) != own->end()));
    }
    send_event("input.activity", std::move(data), g_input);
}

// The keyboard as Raw Input shows it, watch thread only: the keys down, to tell a press from its auto-repeat, and the
// modifiers held (still_held's bits).
std::bitset<256> g_down;
enum : unsigned { kLeftCtrl = 1, kRightCtrl = 2, kLeftAlt = 4, kRightAlt = 8, kLeftShift = 16, kRightShift = 32,
                  kLeftWin = 64, kRightWin = 128, kWin = kLeftWin | kRightWin };
unsigned g_modifiers = 0;

// The name of a shortcut's main key: the unmodified character on the foreground window's layout, else
// key<virtual key code>.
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
    HWND front = GetForegroundWindow();
    HKL layout = GetKeyboardLayout(front ? GetWindowThreadProcessId(front, nullptr) : 0);
    // The top bit marks a dead key.
    wchar_t c = static_cast<wchar_t>(MapVirtualKeyExW(vkey, MAPVK_VK_TO_CHAR, layout) & 0x7FFFFFFF);
    if (c <= L' ' || c == 0x7F || (c >= 0x80 && c < 0xA0) || (c >= 0xD800 && c <= 0xDFFF)) {
        return "key" + std::to_string(vkey);
    }
    CharLowerBuffW(&c, 1);
    return utf8(&c, 1);
}

// Brings g_modifiers up to key's event; whether key is a modifier.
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

// A shortcut (with Ctrl, Alt or the Windows key) or a submit (Return or keypad Enter without them or Shift) to
// input.actions; no other key's character is read. A synthetic key (SendInput: no device) is no action, but its
// modifiers count as held.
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
    bool win = (g_modifiers & kWin) != 0;
    if (altgr && !win && !(g_modifiers & kRightCtrl)) return;
    HWND front = GetForegroundWindow();
    DWORD pid = front ? owner_pid(front) : 0;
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

// Called on the watch thread. Raw Input supplies relative counts, independent of monitor
// pixel scale. Absolute pen and remote input have no safe delta and take over immediately.
void pointer_motion(const RAWMOUSE& mouse, uint64_t now, bool dragging) {
    if (!g_input) return;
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

// Counts only whether a key went down, never which one; the push-to-talk key is ops_voice.cpp's and the actions are
// key_action's.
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
    if (buttons & (RI_MOUSE_LEFT_BUTTON_DOWN | RI_MOUSE_RIGHT_BUTTON_DOWN | RI_MOUSE_MIDDLE_BUTTON_DOWN |
                   RI_MOUSE_BUTTON_4_DOWN | RI_MOUSE_BUTTON_5_DOWN)) {
        g_last_click = now;
        activity("mouse_down", nullptr, now);
    }
    if (buttons & (RI_MOUSE_LEFT_BUTTON_UP | RI_MOUSE_RIGHT_BUTTON_UP | RI_MOUSE_MIDDLE_BUTTON_UP |
                   RI_MOUSE_BUTTON_4_UP | RI_MOUSE_BUTTON_5_UP)) {
        activity("mouse_up", nullptr, now);
    }
    if (buttons & (RI_MOUSE_WHEEL | RI_MOUSE_HWHEEL)) {
        ++g_scrolls;
        g_last_scroll = now;
        activity("scroll", &g_scroll_sent, now);
    }
    // input.actions: Raw Input has no position, so the cursor's, read as the message is handled.
    POINT at{};
    if ((buttons & (RI_MOUSE_LEFT_BUTTON_UP | RI_MOUSE_RIGHT_BUTTON_DOWN)) && !synthetic && uia::actions_on() &&
        GetCursorPos(&at)) {
        if (buttons & RI_MOUSE_LEFT_BUTTON_UP) uia::click_action(at, false);
        if (buttons & RI_MOUSE_RIGHT_BUTTON_DOWN) uia::click_action(at, true);
    }
}

void raw_input(HRAWINPUT handle) {
    RAWINPUT raw{};
    UINT size = sizeof raw;
    if (GetRawInputData(handle, RID_INPUT, &raw, &size, sizeof(RAWINPUTHEADER)) == static_cast<UINT>(-1)) return;
    bool dragging = g_input && raw.header.dwType == RIM_TYPEMOUSE &&
        ((GetAsyncKeyState(VK_LBUTTON) | GetAsyncKeyState(VK_RBUTTON) | GetAsyncKeyState(VK_MBUTTON)) & 0x8000) != 0;
    count_input(raw, GetTickCount64(), dragging);
}

// The replay's switch: with 1 input.watch feeds count_input control.act's click, wheel turn and key as Raw Input reports
// them, tagged kInputMarker, and then the same untagged, as another program's SendInput comes; with anything else the
// steps it lists (probe_steps). No input is sent.
std::wstring input_probe() {
    wchar_t steps[256] = {};
    GetEnvironmentVariableW(L"AC_HELPER_INPUT_PROBE", steps, 256);
    return steps;
}

// Steps separated by spaces: a virtual-key code is a keyboard's press of that key, a negative one its release, X,Y a
// click at that point of the screen for input.actions, and lock the session's lock.
void probe_steps(const std::wstring& steps) {
    std::wistringstream read(steps);
    for (std::wstring step; read >> step;) {
        if (step == L"lock") {
            SendMessageW(g_window, WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK, 0);
            continue;
        }
        if (POINT at{}; swscanf_s(step.c_str(), L"%ld,%ld", &at.x, &at.y) == 2) {
            uia::click_action(at, false);
            continue;
        }
        int code = static_cast<int>(std::wcstol(step.c_str(), nullptr, 10)), vkey = std::abs(code);
        RAWINPUT key{};
        key.header.dwType = RIM_TYPEKEYBOARD;
        key.header.hDevice = INVALID_HANDLE_VALUE;
        key.data.keyboard.MakeCode = static_cast<USHORT>(MapVirtualKeyW(vkey, MAPVK_VK_TO_VSC));
        key.data.keyboard.Flags = static_cast<USHORT>((code < 0 ? RI_KEY_BREAK : 0) | (vkey == VK_RMENU ? RI_KEY_E0 : 0));
        key.data.keyboard.VKey = static_cast<USHORT>(vkey == VK_RMENU ? VK_MENU : vkey);
        count_input(key, GetTickCount64(), false);
    }
}

void probe_input() {
    std::wstring steps = input_probe();
    if (steps != L"1") return probe_steps(steps);
    const uint64_t now = GetTickCount64();
    for (ULONG extra : {kInputMarker, 0UL}) {
        // No system input: feed a burst, a drag and a new absolute gesture directly into the classifier.
        RAWINPUT move{};
        move.header.dwType = RIM_TYPEMOUSE;
        move.data.mouse.ulExtraInformation = extra;
        move.data.mouse.lLastX = 1;
        count_input(move, now - 330, false);
        count_input(move, now - 320, false);
        move.data.mouse.lLastX = 11;
        count_input(move, now - 310, false);
        count_input(move, now - 300, true);
        for (int buttons : {0, RI_MOUSE_LEFT_BUTTON_DOWN, RI_MOUSE_LEFT_BUTTON_UP, RI_MOUSE_WHEEL}) {
            RAWINPUT raw{};
            raw.header.dwType = RIM_TYPEMOUSE;
            RAWMOUSE& mouse = raw.data.mouse;
            if (!buttons) {
                mouse.usFlags = MOUSE_MOVE_ABSOLUTE | MOUSE_VIRTUAL_DESKTOP;
                mouse.lLastX = mouse.lLastY = 32768;
            }
            mouse.usButtonFlags = static_cast<USHORT>(buttons);
            mouse.usButtonData = buttons == RI_MOUSE_WHEEL ? WHEEL_DELTA : 0;
            mouse.ulExtraInformation = extra;
            count_input(raw, now, false);
        }
        RAWINPUT key{};
        key.header.dwType = RIM_TYPEKEYBOARD;
        key.data.keyboard.VKey = 'A';
        key.data.keyboard.MakeCode = static_cast<USHORT>(MapVirtualKeyW('A', MAPVK_VK_TO_VSC));
        key.data.keyboard.Message = WM_KEYDOWN;
        key.data.keyboard.ExtraInformation = extra;
        count_input(key, now, false);
        // With escape on: an Escape press, its auto-repeat and its release.
        if (!g_escape) continue;
        key.data.keyboard.VKey = VK_ESCAPE;
        key.data.keyboard.MakeCode = static_cast<USHORT>(MapVirtualKeyW(VK_ESCAPE, MAPVK_VK_TO_VSC));
        count_input(key, now, false);
        count_input(key, now, false);
        key.data.keyboard.Flags = RI_KEY_BREAK;
        key.data.keyboard.Message = WM_KEYUP;
        count_input(key, now, false);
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

// EVENT_SYSTEM_FOREGROUND also reports windows that did not get the foreground, so GetForegroundWindow
// must agree. A new virtual desktop shows as the front window's desktop changing; the first change after
// workspace.watch turns on only records the desktop.
void CALLBACK foreground(HWINEVENTHOOK, DWORD, HWND hwnd, LONG, LONG, DWORD, DWORD) {
    HWND front = GetForegroundWindow();
    if (front && front == hwnd) uia::front_changed(front);
    if (!g_workspace) {
        g_desktop = GUID_NULL;
        return;
    }
    if (!front || front != hwnd) return;
    DWORD pid = owner_pid(front);
    GUID desktop = GUID_NULL;
    if (g_desktops && SUCCEEDED(g_desktops->GetWindowDesktopId(front, &desktop)) && desktop != GUID_NULL) {
        bool moved = g_desktop != GUID_NULL && desktop != g_desktop;
        g_desktop = desktop;
        if (moved) workspace_changed("space", pid);
    }
    workspace_changed("front_app", pid);
}

void CALLBACK window_moved(HWINEVENTHOOK, DWORD, HWND hwnd, LONG object, LONG child, DWORD, DWORD) {
    if (g_workspace && hwnd == GetForegroundWindow() && object == OBJID_WINDOW && child == CHILDID_SELF) {
        workspace_changed("geometry", owner_pid(hwnd));
    }
}

LRESULT CALLBACK window_proc(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam) {
    switch (message) {
    case WM_INPUT:
        raw_input(reinterpret_cast<HRAWINPUT>(lparam));
        break;  // DefWindowProc frees the input
    case kProbeMessage:
        probe_input();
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

// A hidden top-level window rather than a message-only one: WM_DISPLAYCHANGE and the power broadcasts go to
// top-level windows only. It is never shown, so no window list or taskbar has it.
void watch_thread(HANDLE started) {
    HRESULT com = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    WNDCLASSW type{};
    type.lpfnWndProc = window_proc;
    type.hInstance = GetModuleHandleW(nullptr);
    type.lpszClassName = L"AcHelperWatch";
    HWND window = RegisterClassW(&type) ? CreateWindowExW(WS_EX_TOOLWINDOW, type.lpszClassName, L"", WS_POPUP, 0, 0,
                                                          0, 0, nullptr, nullptr, type.hInstance, nullptr)
                                        : nullptr;
    if (window) {
        WTSRegisterSessionNotification(window, NOTIFY_FOR_THIS_SESSION);
        RegisterPowerSettingNotification(window, &kConsoleDisplayState, DEVICE_NOTIFY_WINDOW_HANDLE);
        SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, nullptr, foreground, 0, 0,
                        WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
        SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, nullptr, window_moved, 0, 0,
                        WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
        if (SUCCEEDED(com) &&
            FAILED(CoCreateInstance(__uuidof(VirtualDesktopManager), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&g_desktops)))) {
            g_desktops = nullptr;
        }
        RAWINPUTDEVICE devices[2] = {{0x01, 0x06, RIDEV_INPUTSINK, window}, {0x01, 0x02, RIDEV_INPUTSINK, window}};
        g_counting = RegisterRawInputDevices(devices, 2, static_cast<UINT>(sizeof(RAWINPUTDEVICE))) != 0;
        g_window = window;
        g_started = true;
    }
    SetEvent(started);
    if (!window) return;
    MSG message;
    while (GetMessageW(&message, nullptr, 0, 0) > 0) DispatchMessageW(&message);
}

// Each watch's success answer is out before its first event; turning it off drops events from then on.
Outcome watch(const json::Value& params, std::atomic<bool>& on, void (*turn_on)()) {
    if (!g_started) return failure("internal", "the helper's watch window did not start");
    bool enabled = flag(params, "enabled");
    if (!enabled) on = false;
    json::Value result = json::object();
    result.set("watching", json::boolean(enabled));
    Outcome out = success(std::move(result));
    if (enabled) out.answered = turn_on;
    return out;
}

struct Audio {
    bool input = false, output = false;  // has an active session
};

// The processes with a session on device that has not expired; false when the sessions cannot be read.
bool add_sessions(IMMDevice* device, bool input, std::map<DWORD, Audio>& into) {
    IAudioSessionManager2* manager = nullptr;
    IAudioSessionEnumerator* sessions = nullptr;
    int count = 0;
    bool ok = SUCCEEDED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr,
                                         reinterpret_cast<void**>(&manager))) &&
              SUCCEEDED(manager->GetSessionEnumerator(&sessions)) && SUCCEEDED(sessions->GetCount(&count));
    for (int k = 0; ok && k < count; ++k) {
        IAudioSessionControl* control = nullptr;
        IAudioSessionControl2* control2 = nullptr;
        AudioSessionState state = AudioSessionStateExpired;
        DWORD pid = 0;
        if (FAILED(sessions->GetSession(k, &control)) || FAILED(control->GetState(&state))) {
            ok = false;
        } else if (state != AudioSessionStateExpired) {
            if (FAILED(control->QueryInterface(IID_PPV_ARGS(&control2))) || FAILED(control2->GetProcessId(&pid))) {
                ok = false;
            } else if (pid) {
                Audio& audio = into[pid];
                if (state == AudioSessionStateActive) (input ? audio.input : audio.output) = true;
            }
        }
        if (control2) control2->Release();
        if (control) control->Release();
    }
    if (sessions) sessions->Release();
    if (manager) manager->Release();
    return ok;
}

// An active session on the default capture endpoint or the default one for calls; null while the helper itself records.
json::Value mic_active(IMMDeviceEnumerator* devices) {
    std::map<DWORD, Audio> sessions;
    for (ERole role : {eConsole, eCommunications}) {
        IMMDevice* device = nullptr;
        bool ok = SUCCEEDED(devices->GetDefaultAudioEndpoint(eCapture, role, &device)) &&
                  add_sessions(device, true, sessions);
        if (device) device->Release();
        if (!ok) return json::null();
    }
    auto mine = sessions.find(GetCurrentProcessId());
    if (mine != sessions.end() && mine->second.input) return json::null();
    for (const auto& session : sessions) {
        if (session.second.input) return json::boolean(true);
    }
    return json::boolean(false);
}

// The processes with a session on any active playback or capture endpoint.
json::Value audio_clients(IMMDeviceEnumerator* devices, Apps& apps) {
    std::map<DWORD, Audio> clients;
    for (EDataFlow flow : {eRender, eCapture}) {
        IMMDeviceCollection* endpoints = nullptr;
        UINT count = 0;
        if (FAILED(devices->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, &endpoints)) ||
            FAILED(endpoints->GetCount(&count))) {
            if (endpoints) endpoints->Release();
            return json::null();
        }
        bool ok = true;
        for (UINT k = 0; ok && k < count; ++k) {
            IMMDevice* device = nullptr;
            ok = SUCCEEDED(endpoints->Item(k, &device)) && add_sessions(device, flow == eCapture, clients);
            if (device) device->Release();
        }
        endpoints->Release();
        if (!ok) return json::null();
    }
    json::Value list = json::array();
    for (const auto& client : clients) {
        const App& app = apps.get(client.first);
        json::Value entry = json::object();
        entry.set("pid", json::integer(client.first));
        entry.set("app_id", app.app_id);
        entry.set("name", app.name);
        entry.set("running_input", json::boolean(client.second.input));
        entry.set("running_output", json::boolean(client.second.output));
        list.push(std::move(entry));
    }
    return list;
}

// The busiest GPU engine's use by pid, 0-1; null while gpu_engine_use has none.
json::Value gpu_busy(DWORD pid) {
    std::optional<std::vector<GpuEngineUse>> engines = gpu_engine_use();
    if (!engines) return json::null();
    std::wstring prefix = L"pid_" + std::to_wstring(pid) + L"_";  // instances are pid_<pid>_luid_..._engtype_<kind>
    double busiest = 0;
    for (const GpuEngineUse& engine : *engines) {
        if (engine.instance.compare(0, prefix.size(), prefix) == 0) busiest = std::max(busiest, engine.percent);
    }
    return json::number(std::min(1.0, std::max(0.0, busiest / 100)));
}

namespace control = ABI::Windows::Media::Control;
using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Wrappers::HString;
using Microsoft::WRL::Wrappers::HStringReference;

std::wstring lower_text(HSTRING text) {
    UINT32 length = 0;
    const wchar_t* raw = WindowsGetStringRawBuffer(text, &length);
    return lower(std::wstring(raw ? raw : L"", length));
}

// The AUMIDs of the media sessions the system reports playing (GlobalSystemMediaTransportControlsSessionManager), lower
// case; false when the manager does not answer, as in a session without a desktop.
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

// video_pids: the processes of the visible top-level windows whose app a playing media session names, by the window's
// AUMID, its package's or its executable's name with or without .exe. The pid is a window's, as front's is. Windows
// keeps no per-process record of display-required power requests (powercfg /requests needs an administrator), so
// unlike macOS's display assertion this counts music too: browsers report every session as music. Null when the
// session manager does not answer.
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
                HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
                f.app_ids[pid] = process ? lower(app_id_of(process, base_name(image_path(process)))) : std::wstring();
                if (process) CloseHandle(process);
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

// The foreground window's root covers the whole of its display (not only the work area), as macOS's screen_mode reads
// the front window; the desktop's own windows and click-through ones do not count, nor does a maximized window with a
// title bar, which covers a display whose taskbar hides itself or that has none.
bool front_covers_display() {
    HWND front = GetForegroundWindow();
    HWND root = front ? GetAncestor(front, GA_ROOT) : nullptr;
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

// screen_mode from SHQueryUserNotificationState, and fullscreen too when it reports nothing busy but the foreground
// window covers its display (it does not report a browser's full-screen window as busy); null for a screen saver, a
// locked session or one off the console (QUNS_NOT_PRESENT). Windows sends no notice when a full-screen program starts
// or stops, so each sample reads it.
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

// The foreground window's app, with the foreground window, else that app's front-most window on screen.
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
    json::Value v = json::object();
    v.set("pid", json::integer(pid));
    v.set("name", app.name);
    v.set("app_id", app.app_id);
    v.set("window", best ? window_json(*best, titles, apps) : json::null());
    // Windows apps declare no category, and its game list (GamesEnumeration.GameList) fails for apps Microsoft has not
    // provisioned; agentd's app table names the apps.
    v.set("category", json::null());
    return v;
}

// Whether any subkey of key has a LastUsedTimeStart and a LastUsedTimeStop of 0.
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

// An app uses the camera now when its entry in the camera's consent store has started and not stopped;
// packaged apps are the store's subkeys, desktop apps those of its NonPackaged. Null when the store cannot be read.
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

// The top-level window under the cursor, when it is one windows.list would list.
json::Value mouse_window(const std::vector<Window>& windows, bool titles, Apps& apps) {
    POINT at{};
    HWND under = GetCursorPos(&at) ? WindowFromPoint(at) : nullptr;
    HWND root = under ? GetAncestor(under, GA_ROOT) : nullptr;
    for (const Window& w : windows) {
        if (root && w.hwnd == root) return window_json(w, titles, apps);
    }
    return json::null();
}

json::Value input_counters() {
    json::Value v = json::object();
    v.set("keys", json::integer(static_cast<int64_t>(g_keys.load())));
    v.set("left_clicks", json::integer(static_cast<int64_t>(g_left_clicks.load())));
    v.set("right_clicks", json::integer(static_cast<int64_t>(g_right_clicks.load())));
    v.set("scrolls", json::integer(static_cast<int64_t>(g_scrolls.load())));
    v.set("moves", json::integer(static_cast<int64_t>(g_moves.load())));
    return v;
}

json::Value input_idles() {
    uint64_t now = GetTickCount64();
    auto idle = [now](const std::atomic<uint64_t>& last) {
        uint64_t at = last.load();
        return json::number(at < now ? static_cast<double>(now - at) / 1000.0 : 0.0);
    };
    json::Value v = json::object();
    v.set("key", idle(g_last_key));
    v.set("pointer", idle(g_last_pointer));
    v.set("scroll", idle(g_last_scroll));
    v.set("click", idle(g_last_click));
    return v;
}

}  // namespace

// A live picture requires a positive UIA result. The ordinary attention counter keeps its
// original IsPassword semantics. No element value or identifier leaves the helper.
std::optional<bool> focus_blocked(DWORD front, bool guard) {
    auto password = std::make_shared<std::optional<bool>>();
    auto work = [password, front, guard](IUIAutomation* automation) {
        uia::Reads reads;
        reads.pid = front;
        uia::ComPtr<IUIAutomationElement> element;
        if (!reads.ok(automation->GetFocusedElementBuildCache(uia::cache_request(automation), &element))) return;
        // Nothing has the focus: no password control has it, but a live picture needs a focus that is shown clear.
        if (!element || uia::is_desktop(automation, element.Get())) {
            if (!guard) *password = false;
            return;
        }
        const auto info = uia::info(element.Get());
        // The focused element of a Store or WebView2 app is of another process than the window in front.
        if (!info.type || !info.pid) return;
        // Info::password stays false when IsPassword did not come back. AC_HELPER_UNREAD_PASSWORD, the replay's switch,
        // stands for a focused element that does not answer it.
        BOOL on = FALSE;
        if (GetEnvironmentVariableW(L"AC_HELPER_UNREAD_PASSWORD", nullptr, 0) ||
            FAILED(element->get_CachedIsPassword(&on))) {
            return;
        }
        if (!guard) {
            *password = info.password;
            return;
        }
        // A picture shows what an inner text field of a password control holds.
        reads.pid = info.pid;
        const bool secure = uia::secure_or_under(automation, element.Get(), info, reads);
        if (!reads.timed_out) *password = secure;
    };
    if (!uia::available() || (front && uia::skipped(front)) || !uia::call(uia::kSampleMs, 0, work)) return std::nullopt;
    return *password;
}

bool keyboard_watched() { return g_counting; }

void start_watches() {
    uint64_t now = GetTickCount64();
    for (std::atomic<uint64_t>* last : {&g_last_key, &g_last_pointer, &g_last_scroll, &g_last_click}) *last = now;
    HANDLE started = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!started) {
        std::fprintf(stderr, "ac-helper: attention could not create its watch event (%lu)\n", GetLastError());
        std::fflush(stderr);
        return;
    }
    try {
        std::thread(watch_thread, started).detach();
        WaitForSingleObject(started, INFINITE);
    } catch (const std::exception& e) {
        std::fprintf(stderr, "ac-helper: attention could not start its watch thread: %s\n", e.what());
        std::fflush(stderr);
    }
    CloseHandle(started);
}

Outcome attention_sample(const json::Value& params) {
    const bool signals_only = flag(params, "signals_only");
    const bool media = !params.get("include_media") || flag(params, "include_media");
    bool titles = flag(params, "include_titles");
    FILETIME now{};
    GetSystemTimePreciseAsFileTime(&now);
    std::vector<Window> windows = signals_only ? std::vector<Window>{} : screen_windows();
    HWND front = GetForegroundWindow();
    DWORD pid = front ? owner_pid(front) : 0;
    Apps apps;
    json::Value result = json::object();
    result.set("ts", json::number(unix_seconds(now)));
    result.set("front", signals_only ? json::null() : front_json(windows, pid, front, titles, apps));
    result.set("mouse_window", signals_only ? json::null() : mouse_window(windows, titles, apps));
    result.set("idle_s", idle_seconds());
    result.set("locked", json::boolean(session_locked()));
    const bool guard = flag(params, "guard_focus");
    const std::optional<bool> secure = focus_blocked(pid, guard);
    result.set("secure_input", secure ? json::boolean(*secure) : json::null());
    if (guard) result.set("focus_clear", json::boolean(secure == false));
    if (signals_only) {
        for (const char* key : {"focus_role", "focus_native_role", "focus_window_role",
                                "focus_window_native_role", "focus_window_subrole"}) result.set(key, json::null());
    } else {
        uia::set_focus_roles(result, pid);
    }
    result.set("camera_active", media ? camera_active() : json::null());
    HRESULT com = media ? CoInitializeEx(nullptr, COINIT_MULTITHREADED) : E_FAIL;
    IMMDeviceEnumerator* devices = nullptr;
    bool audio = media &&
        SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices)));
    result.set("mic_active", audio ? mic_active(devices) : json::null());
    result.set("audio_clients", audio && flag(params, "include_audio") ? audio_clients(devices, apps) : json::null());
    if (devices) devices->Release();
    result.set("video_pids", media && SUCCEEDED(com) ? video_pids() : json::null());
    if (SUCCEEDED(com)) CoUninitialize();
    bool counted = flag(params, "include_input") && g_counting;
    result.set("input_counters", counted ? input_counters() : json::null());
    result.set("input_idles", counted ? input_idles() : json::null());
    result.set("front_gpu_busy", media && pid ? gpu_busy(pid) : json::null());
    // Windows has no capture indicator to read: Desktop Duplication, GDI and an unpackaged app's Windows.Graphics.Capture
    // need no consent, so the capability consent store does not list them.
    result.set("capture_indicator", json::null());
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
    if (!g_counting && flag(params, "enabled")) return failure("internal", "Raw Input could not be registered");
    if (flag(params, "enabled")) {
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
    g_escape = flag(params, "enabled") && (escape ? flag(params, "escape") : g_escape.load());
    return watch(params, g_input, [] {
        if (!g_input) ++g_input_watch;
        g_input = true;
        if (!input_probe().empty()) PostMessageW(g_window, kProbeMessage, 0, 0);
    });
}

// Turned on, the answer carries the front app at that moment.
Outcome workspace_watch(const json::Value& params) {
    Outcome out = watch(params, g_workspace, [] { g_workspace = true; });
    if (out.ok && flag(params, "enabled")) {
        DWORD pid = front_pid();
        out.result.set("front_pid", pid ? json::integer(pid) : json::null());
    }
    return out;
}

// The keys' state now, as key_down reads it.
Outcome input_modifiers(const json::Value&) {
    json::Value result = json::object();
    result.set("alt", json::boolean(key_down(VK_MENU)));
    result.set("shift", json::boolean(key_down(VK_SHIFT)));
    result.set("control", json::boolean(key_down(VK_CONTROL)));
    result.set("meta", json::boolean(key_down(VK_LWIN) || key_down(VK_RWIN)));
    return success(std::move(result));
}
