// control.observe, control.act, control.input. The grants and the blacklist are the main process's, the redaction agentd's.
#define _CRT_RAND_S
#include <stdlib.h>

#include "uia.h"
#include "browser_private.h"
#include "input_step.h"
#include "tree.h"

#include <algorithm>
#include <atomic>
#include <charconv>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <iterator>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace {

using uia::ComPtr;
using uia::Info;
using uia::Reads;

namespace limits = c12_generated::limits;

constexpr size_t kMaxLines = limits::control_observe_max_lines, kMaxScalars = limits::control_observe_max_scalars,
                 kSelectedScalars = limits::control_observe_selected_text_scalars,
                 kTitleScalars = limits::control_observe_title_scalars,
                 kValueScalars = limits::control_observe_value_scalars;
constexpr size_t kMaxTextBytes = limits::control_act_text_bytes;
constexpr int64_t kImageBytes = limits::control_observe_image_bytes;
constexpr int64_t kMinLifetimeMs = limits::control_observe_min_lifetime_ms,
                  kMaxLifetimeMs = limits::control_observe_max_lifetime_ms;
constexpr size_t kKept = limits::control_observe_snapshots_kept;
// Waits for the UIA thread, inside the ops' timeout_ms with room for the image and kFrontMs.
constexpr DWORD kObserveMs = 2500, kActMs = 1500;
// Between a Chromium process's first read and the one observe answers.
constexpr DWORD kSettleMs = 1000;
constexpr int kOwnerDepth = 32;  // ancestors searched for an element's window
// For a window to come to the front uncovered, as on macOS, and for the keyboard focus to land.
constexpr DWORD kFrontMs = 1000, kFocusMs = 200;
constexpr DWORD kTypeMarginMs = 200;  // left of act's time when typing stops, for the key then going out
constexpr UINT kSendMs = 500;  // each message to a combo box's edit, inside act's kActMs
// Pixels a wheel line scrolls, as Chromium and Edge scroll a page; a notch (120) scrolls the user's wheel-scroll lines.
constexpr double kLinePixels = 100.0 / 3.0;
constexpr DWORD kDragMs = limits::control_act_drag_ms;  // from a drag's down to its up
constexpr int kDragSteps = limits::control_act_drag_steps;
// control.input's: the hit test before a click, the rests after the pointer came, between a click's down and up (menus and
// the taskbar ignore a press of no length), at a drag's start and end and between its moves, before a window of this app's
// own takes the mouse again, and for one that follows the pointer (30 times a second) to let go of it by itself.
constexpr DWORD kAimMs = 60, kHoverMs = 12, kPressMs = 35, kHoldMs = 80, kDragGapMs = 8, kBeneathMs = 50, kOwnMs = 80;

Outcome stale() { return failure("stale_snapshot", "no live snapshot has that id; observe again"); }
Outcome target_changed() { return failure("target_changed", "the window moved, changed or closed since the snapshot"); }
// retryable only when no action can have gone out.
Outcome late(bool retryable) {
    return failure("timeout", "the app did not answer UI Automation in time", retryable);
}
// Before an action: why a read of the app failed.
Outcome unread(const Reads& reads, const char* code, const char* message) {
    return reads.timed_out ? late(true) : failure(code, message);
}
Outcome effect(const char* name) { return success(json::object({{"effect", json::str(name)}})); }
// After an action went out: a UIA timeout leaves it unverifiable.
Outcome not_taken(const Reads& reads, const char* message) {
    return reads.timed_out ? effect("unverifiable") : failure("action_refused", message);
}

struct Target {
    DWORD pid = 0;
    HWND hwnd = nullptr;
    RECT bounds{};
    std::string app_id;
    double launched_at = 0;

    bool operator==(const Target& o) const {
        return pid == o.pid && hwnd == o.hwnd && EqualRect(&bounds, &o.bounds) && app_id == o.app_id &&
               launched_at == o.launched_at;
    }
};

// False unless hwnd is on screen, of pid and a normal (layer 0) window.
bool find_target(DWORD pid, HWND hwnd, Target& out) {
    for (const win32::Window& w : win32::screen_windows()) {
        if (w.hwnd != hwnd) continue;
        if (w.pid != pid || w.layer != 0) return false;
        win32::Apps apps;
        const win32::App& app = apps.get(pid);
        out.pid = pid;
        out.hwnd = hwnd;
        out.bounds = w.bounds;
        out.app_id = app.app_id.type == json::Type::Str ? app.app_id.s : std::string();
        out.launched_at = app.launched_at.is_number() ? app.launched_at.n : 0;
        return true;
    }
    return false;
}

json::Value target_json(const Target& t) {
    return json::object({
        {"pid", json::integer(t.pid)},
        {"app_id", json::str(t.app_id)},
        {"window_id", win32::handle_id(t.hwnd)},
        {"bounds", win32::rect(t.bounds)},
        {"launched_at", json::number(t.launched_at)},
    });
}

struct Snapshot {
    Target target;
    std::map<std::string, ComPtr<IUIAutomationElement>> elements;  // by element_id
    std::vector<tree::Line> lines;
    bool text = false;  // observed with include_text
    ULONGLONG at = 0, lifetime = 0;
    bool ended = false;  // an action ended it: it has no elements, its lines stay for a diff

    bool alive(ULONGLONG now) const { return now >= at && now - at < lifetime; }
};

// Actions that went out since the helper started, counted before their snapshots end.
std::atomic<uint64_t> g_actions{0};

// An id carries a prefix drawn per process: one of an earlier helper is stale here.
class Snapshots {
public:
    Snapshots() {
        unsigned int word = 0;
        rand_s(&word);
        char text[8];
        prefix_.assign(text, std::to_chars(text, std::end(text), word, 36).ptr);
    }

    // actions is g_actions as the observation began: one read before an action since is added ended.
    std::string add(std::shared_ptr<Snapshot> snapshot, uint64_t actions) {
        std::lock_guard<std::mutex> hold(lock_);
        if (g_actions != actions) {
            snapshot->elements.clear();
            snapshot->ended = true;
        }
        for (auto k = kept_.begin(); k != kept_.end();) {
            k = k->second->alive(snapshot->at) ? std::next(k) : kept_.erase(k);
        }
        if (kept_.size() >= kKept) {
            auto oldest = std::min_element(kept_.begin(), kept_.end(),
                                           [](const auto& a, const auto& b) { return a.second->at < b.second->at; });
            kept_.erase(oldest);
        }
        std::string id = "o-" + prefix_ + "-" + std::to_string(++counter_);
        kept_[id] = std::move(snapshot);
        return id;
    }

    std::shared_ptr<Snapshot> find(const std::string& id) {
        std::lock_guard<std::mutex> hold(lock_);
        auto found = kept_.find(id);
        if (found == kept_.end() || found->second->ended || !found->second->alive(GetTickCount64())) {
            return nullptr;
        }
        return found->second;
    }

    // Of an ended snapshot too.
    std::optional<std::vector<tree::Line>> lines(const std::string& id, const Target& target, bool text) {
        std::lock_guard<std::mutex> hold(lock_);
        auto found = kept_.find(id);
        if (found == kept_.end() || !found->second->alive(GetTickCount64()) ||
            found->second->target.pid != target.pid || found->second->target.hwnd != target.hwnd ||
            found->second->text != text) {
            return std::nullopt;
        }
        return found->second->lines;
    }

    // Each snapshot is replaced, so that an act or read that holds one is not changed under it.
    void invalidate() {
        std::lock_guard<std::mutex> hold(lock_);
        for (auto& k : kept_) {
            auto ended = std::make_shared<Snapshot>(*k.second);
            ended->elements.clear();
            ended->ended = true;
            k.second = std::move(ended);
        }
    }

private:
    std::mutex lock_;
    std::string prefix_;
    int counter_ = 0;
    std::map<std::string, std::shared_ptr<Snapshot>> kept_;
};

Snapshots& snapshots() {
    static Snapshots kept;
    return kept;
}

// One action at a time.
std::mutex g_acting;

void action_out() {
    ++g_actions;
    snapshots().invalidate();
}

IUIAutomationCacheRequest* control_cache(IUIAutomation* automation) {
    static const auto cache = [automation] {
        ComPtr<IUIAutomationCacheRequest> made;
        uia::cache_request(automation)->Clone(&made);
        for (PROPERTYID id :
             {UIA_IsEnabledPropertyId, UIA_IsInvokePatternAvailablePropertyId, UIA_IsTogglePatternAvailablePropertyId,
              UIA_IsExpandCollapsePatternAvailablePropertyId, UIA_ExpandCollapseExpandCollapseStatePropertyId,
              UIA_IsSelectionItemPatternAvailablePropertyId, UIA_NativeWindowHandlePropertyId}) {
            made->AddProperty(id);
        }
        return made;
    }();
    return cache.Get();
}

struct Observed {
    std::vector<tree::Line> lines;
    json::Value elements = json::array();
    std::map<std::string, ComPtr<IUIAutomationElement>> refs;  // by element_id
    json::Value focused, pointer, selected;
    uia::Selection selection;
    bool truncated = false;
    bool sensitive = false, populated_document = false;
};

json::Value line_id(size_t item, const tree::Items& items, const tree::Walked& walked) {
    for (; item != tree::kNone; item = items.items[item].parent) {
        if (walked.line_of[item] != tree::kNone) return json::str(std::to_string(walked.line_of[item]));
    }
    return json::null();
}

// A cancel of request ends it early.
Outcome look(IUIAutomation* automation, const Target& target, bool text, const Request& request, Observed& out,
             bool selection_range) {
    tree::Read read;
    Outcome walked = tree::walk(automation, target.hwnd, target.pid, target.bounds, text, true, request, read);
    if (!walked.ok) return walked;
    const tree::Items& items = read.items;
    tree::Text shown;
    shown.names = text;
    shown.title_scalars = kTitleScalars;
    shown.value_scalars = kValueScalars;
    tree::Walked lines = tree::outline(items, shown, kMaxLines, kMaxScalars, {read.focused, read.pointed});
    for (size_t id = 0; id < lines.items.size(); ++id) {
        const tree::Item& item = items.items[lines.items[id]];
        std::string element_id = std::to_string(id);
        out.refs[element_id] = item.element;
        if (!item.has_bounds && !item.press) continue;
        json::Value actions = json::array();
        if (item.press) actions.push(json::str("AXPress"));
        json::Value entry = json::object({
            {"element_id", json::str(element_id)},
            {"role", json::str(item.node.role)},
            {"enabled", json::boolean(!item.node.disabled)},
            {"actions", std::move(actions)},
        });
        if (item.has_bounds) {
            RECT r = item.bounds;
            OffsetRect(&r, -target.bounds.left, -target.bounds.top);
            entry.set("bounds", win32::rect(r));
        }
        out.elements.push(std::move(entry));
    }
    out.focused = line_id(read.focused, items, lines);
    out.pointer = line_id(read.pointed, items, lines);
    if (text && read.focus && out.focused.type == json::Type::Str) {
        Reads after{target.pid};
        json::Value chosen = uia::selected_text(automation, read.focus.Get(), uia::info(read.focus.Get()), after,
                                                selection_range ? &out.selection : nullptr);
        if (chosen.type == json::Type::Str) out.selected = json::str(uia::first_scalars(chosen.s, kSelectedScalars));
    }
    out.lines = std::move(lines.lines);
    out.truncated = lines.truncated || read.skipped;
    // Every element is checked for a password control before the line budget cuts the lines.
    out.sensitive = items.secure || read.skipped;
    out.populated_document = !out.sensitive && text && read.focused != tree::kNone &&
                             std::any_of(items.items.begin(), items.items.end(), [](const tree::Item& item) {
                                 return item.type == UIA_DocumentControlTypeId && item.has_bounds &&
                                        !item.children.empty();
                             });
    return success(json::object());
}

// Chromium builds its whole UIA tree only once a client reads it.
std::mutex g_chromium_lock;
std::map<DWORD, double> g_chromium;  // the launched_at of each process seen

bool first_chromium_look(const Target& target) {
    wchar_t type[32] = {};
    if (!GetClassNameW(target.hwnd, type, 32) || std::wcscmp(type, L"Chrome_WidgetWin_1") != 0) return false;
    std::lock_guard<std::mutex> hold(g_chromium_lock);
    auto found = g_chromium.find(target.pid);
    if (found != g_chromium.end() && found->second == target.launched_at) return false;
    g_chromium[target.pid] = target.launched_at;
    return true;
}

// A partial tree or a missing focus can never shorten the startup wait.
bool stable_document(const Observed& a, const Observed& b) {
    return a.populated_document && b.populated_document &&
           a.focused.type == json::Type::Str && b.focused.type == json::Type::Str && a.focused.s == b.focused.s &&
           !a.lines.empty() && a.lines.size() == b.lines.size() &&
           std::equal(a.lines.begin(), a.lines.end(), b.lines.begin(),
                      [](const tree::Line& x, const tree::Line& y) { return x.key() == y.key(); });
}

Outcome look_in_time(const Target& target, bool text, const std::shared_ptr<Request>& request, Observed& out,
                     bool selection_range = false) {
    auto observed = std::make_shared<Observed>();
    Outcome looked = uia::on_uia(kObserveMs, target.pid, [=](IUIAutomation* automation) {
        return look(automation, target, text, *request, *observed, selection_range);
    });
    if (looked.ok) out = std::move(*observed);
    return looked;
}

// By the first window handle at it or above it.
bool in_window(IUIAutomation* automation, IUIAutomationElement* element, HWND window, Reads& reads) {
    ComPtr<IUIAutomationTreeWalker> walker;
    if (FAILED(automation->get_ControlViewWalker(&walker))) return false;
    ComPtr<IUIAutomationElement> at(element);
    for (int depth = 0; at && depth < kOwnerDepth; ++depth) {
        UIA_HWND handle = nullptr;
        if (SUCCEEDED(at->get_CachedNativeWindowHandle(&handle)) && handle) {
            return GetAncestor(static_cast<HWND>(handle), GA_ROOT) == window;
        }
        ComPtr<IUIAutomationElement> parent;
        if (!reads.ok(walker->GetParentElementBuildCache(at.Get(), control_cache(automation), &parent))) return false;
        at = parent;
    }
    return false;
}

// A Win32 control's provider keeps the IsPassword it read when it was made: one made now reads it as it is.
bool remake(IUIAutomation* automation, ComPtr<IUIAutomationElement>& element, Reads& reads) {
    UIA_HWND handle = nullptr;
    ComPtr<IUIAutomationElement> remade;
    if (FAILED(element->get_CachedNativeWindowHandle(&handle)) || !handle) return true;
    if (!reads.ok(automation->ElementFromHandleBuildCache(static_cast<HWND>(handle), control_cache(automation),
                                                          &remade)) || !remade) {
        return false;
    }
    element = remade;
    return true;
}

// The window has not changed, the element still is in it and is no password control; else null with why.
ComPtr<IUIAutomationElement> checked(IUIAutomation* automation, const Snapshot& snapshot, const std::string& id,
                                     Reads& reads, Outcome& why) {
    Target now;
    if (!find_target(snapshot.target.pid, snapshot.target.hwnd, now) || !(now == snapshot.target)) {
        why = target_changed();
        return nullptr;
    }
    auto found = snapshot.elements.find(id);
    if (found == snapshot.elements.end()) {
        why = failure("element_gone", "the snapshot has no such element");
        return nullptr;
    }
    ComPtr<IUIAutomationElement> fresh;
    if (!reads.ok(found->second->BuildUpdatedCache(control_cache(automation), &fresh)) || !fresh ||
        !remake(automation, fresh, reads)) {
        why = unread(reads, "element_gone", "the element no longer exists");
        return nullptr;
    }
    if (!in_window(automation, fresh.Get(), snapshot.target.hwnd, reads)) {
        why = unread(reads, "target_changed", "the element left the snapshot's window");
        return nullptr;
    }
    if (uia::info(fresh.Get()).secure) {
        why = failure("secure_element", "the element is a password control");
        return nullptr;
    }
    return fresh;
}

// A cancel, the shutdown or the handler's own timeout answered the request first; nobody reads this.
Outcome answered_before() { return failure("cancelled", "the request was answered before its action went out"); }
Outcome occluded() { return failure("occluded_target", "another window or element is at that point"); }
Outcome not_in_front() { return failure("foreground_required", "the target window did not come to the front"); }
Outcome no_desktop() {
    return failure("desktop_unavailable", "the input desktop is not the default one: a secure system prompt or the lock "
                                          "screen may be up", true);
}
Outcome elevated_target() {
    return failure("elevated_window", "the target runs at a higher integrity level, which Windows keeps this input from");
}

// The desktop that takes input is the default one, not a secure desktop (UAC, Ctrl+Alt+Del, the lock screen).
bool input_desktop() {
    HDESK desk = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!desk) return false;
    wchar_t name[64] = {};
    bool ok = GetUserObjectInformationW(desk, UOI_NAME, name, static_cast<DWORD>(sizeof name), nullptr) && _wcsicmp(name, L"Default") == 0;
    CloseDesktop(desk);
    return ok;
}

// A SECURITY_MANDATORY_*_RID; 0 when it cannot be read.
DWORD integrity(HANDLE process) {
    win32::Handle token;
    alignas(TOKEN_MANDATORY_LABEL) BYTE label[sizeof(TOKEN_MANDATORY_LABEL) + SECURITY_MAX_SID_SIZE];
    DWORD size = 0;
    if (!OpenProcessToken(process, TOKEN_QUERY, token.GetAddressOf()) ||
        !GetTokenInformation(token.Get(), TokenIntegrityLevel, label, sizeof label, &size)) {
        return 0;
    }
    PSID sid = reinterpret_cast<TOKEN_MANDATORY_LABEL*>(label)->Label.Sid;
    return *GetSidSubAuthority(sid, *GetSidSubAuthorityCount(sid) - 1);
}

// pid runs above this helper's integrity level, or at one it cannot read: UIPI drops SendInput to it without a word.
bool elevated(DWORD pid) {
    DWORD theirs = integrity(win32::open_process(pid).Get());
    return theirs == 0 || theirs > integrity(GetCurrentProcess());
}

bool in_front(const Target& target) { return win32::front_root() == target.hwnd; }

bool holds_focus(IUIAutomation* automation, IUIAutomationElement* element, Reads& reads,
                 ComPtr<IUIAutomationElement>& focus);

// Of a Win32 editable combo box (CBS_DROPDOWN, as a WinForms ComboBox is too), else null.
HWND combo_edit(IUIAutomationElement* element, const Info& i) {
    UIA_HWND handle = nullptr;
    if (i.type != UIA_ComboBoxControlTypeId || FAILED(element->get_CachedNativeWindowHandle(&handle)) || !handle) {
        return nullptr;
    }
    COMBOBOXINFO combo{};
    combo.cbSize = sizeof combo;
    wchar_t name[8] = {};
    if (!GetComboBoxInfo(static_cast<HWND>(handle), &combo) || !combo.hwndItem ||
        !GetClassNameW(combo.hwndItem, name, 8) || _wcsicmp(name, L"Edit") != 0) {
        return nullptr;
    }
    return combo.hwndItem;
}

bool has_value(IUIAutomationValuePattern* pattern, const std::wstring& text, Reads& reads) {
    BSTR value = nullptr;
    return reads.ok(pattern->get_CurrentValue(&value)) && uia::take_wide(value) == text;
}

// The box's owner learns of a new text from the edit's notifications, which SetValue does not send.
Outcome combo_on(IUIAutomation* automation, const Snapshot& snapshot, IUIAutomationElement* element, HWND edit,
                 IUIAutomationValuePattern* pattern, const std::wstring& text, Reads& reads, Request& request) {
    if (!in_front(snapshot.target)) return not_in_front();
    if (!request.open) return answered_before();
    ComPtr<IUIAutomationElement> landed;
    if (!reads.ok(element->SetFocus()) || !holds_focus(automation, element, reads, landed)) {
        // The Mac helper's words: the model reads the same refusal from both.
        return unread(reads, "action_refused", "the combo box takes a value only with the keyboard focus, "
                                               "which AX cannot give it; click it first");
    }
    if (uia::info(landed.Get()).secure || (GetWindowLongW(edit, GWL_STYLE) & ES_PASSWORD)) {
        return failure("secure_element", "the keyboard focus is on a password control");
    }
    if (!commit(request)) return answered_before();
    action_out();
    DWORD_PTR ignored = 0;
    if (!SendMessageTimeoutW(edit, EM_SETSEL, 0, -1, SMTO_ABORTIFHUNG, kSendMs, &ignored) ||
        !SendMessageTimeoutW(edit, EM_REPLACESEL, TRUE, reinterpret_cast<LPARAM>(text.c_str()), SMTO_ABORTIFHUNG,
                             kSendMs, &ignored)) {
        return GetLastError() == ERROR_TIMEOUT ? effect("unverifiable")
                                               : failure("action_refused", "the element did not take the text");
    }
    return effect(has_value(pattern, text, reads) ? "confirmed" : "unverifiable");
}

// nullopt once pattern has taken text, else why not.
std::optional<Outcome> set_value(IUIAutomationValuePattern* pattern, const std::wstring& text, Reads& reads,
                                 Request& request) {
    _bstr_t value(SysAllocStringLen(text.data(), static_cast<UINT>(text.size())), false);
    if (!commit(request)) return answered_before();
    action_out();
    if (!reads.ok(pattern->SetValue(value))) return not_taken(reads, "the element did not take the text");
    return std::nullopt;
}

Outcome act_on(IUIAutomation* automation, const Snapshot& snapshot, const std::string& id, bool press,
               const std::wstring& text, Request& request) {
    Reads reads{snapshot.target.pid};
    Outcome why;
    ComPtr<IUIAutomationElement> element = checked(automation, snapshot, id, reads, why);
    if (!element) return why;
    if (press) {
        // A control that acts on the keyboard focus (a toolbar's) does nothing to a window that is not in front.
        if (!in_front(snapshot.target)) return not_in_front();
        PATTERNID kind = tree::press_pattern(element.Get());
        ComPtr<IUIAutomationInvokePattern> invoke;
        ComPtr<IUIAutomationTogglePattern> toggle;
        ComPtr<IUIAutomationExpandCollapsePattern> expand;
        ComPtr<IUIAutomationSelectionItemPattern> select;
        ExpandCollapseState state = ExpandCollapseState_Collapsed;
        bool found = false;
        if (kind == UIA_InvokePatternId) {
            found = reads.ok(element->GetCurrentPatternAs(kind, IID_PPV_ARGS(&invoke))) && invoke;
        } else if (kind == UIA_TogglePatternId) {
            found = reads.ok(element->GetCurrentPatternAs(kind, IID_PPV_ARGS(&toggle))) && toggle;
        } else if (kind == UIA_ExpandCollapsePatternId) {
            found = reads.ok(element->GetCurrentPatternAs(kind, IID_PPV_ARGS(&expand))) && expand &&
                    reads.ok(expand->get_CurrentExpandCollapseState(&state));
        } else if (kind == UIA_SelectionItemPatternId) {
            found = reads.ok(element->GetCurrentPatternAs(kind, IID_PPV_ARGS(&select))) && select;
        }
        if (!found) return unread(reads, "action_refused", "the element has no pattern to press");
        if (!commit(request)) return answered_before();
        action_out();
        HRESULT hr = invoke   ? invoke->Invoke()
                     : toggle ? toggle->Toggle()
                     : expand ? (state == ExpandCollapseState_Expanded ? expand->Collapse() : expand->Expand())
                              : select->Select();
        if (!reads.ok(hr) && !reads.timed_out) return failure("action_refused", "the element did not take the press");
        return effect("unverifiable");
    }
    ComPtr<IUIAutomationValuePattern> pattern;
    Info i = uia::info(element.Get());
    if (!i.editable_value ||
        !reads.ok(element->GetCurrentPatternAs(UIA_ValuePatternId, IID_PPV_ARGS(&pattern))) || !pattern) {
        return unread(reads, "action_refused", "the element's ValuePattern cannot be set");
    }
    if (HWND edit = combo_edit(element.Get(), i)) {
        return combo_on(automation, snapshot, element.Get(), edit, pattern.Get(), text, reads, request);
    }
    if (std::optional<Outcome> refused = set_value(pattern.Get(), text, reads, request)) return *refused;
    return effect(has_value(pattern.Get(), text, reads) ? "confirmed" : "unverifiable");
}

bool screen_point(const RECT& bounds, double x, double y, POINT& out) {
    if (!(x >= 0 && y >= 0 && x < bounds.right - bounds.left && y < bounds.bottom - bounds.top)) return false;
    out = {bounds.left + static_cast<LONG>(x), bounds.top + static_cast<LONG>(y)};
    return true;
}

INPUT mouse_input(DWORD flags, LONG dx = 0, LONG dy = 0, DWORD data = 0) {
    INPUT in{};
    in.type = INPUT_MOUSE;
    in.mi.dx = dx;
    in.mi.dy = dy;
    in.mi.mouseData = data;
    in.mi.dwFlags = flags;
    in.mi.dwExtraInfo = win32::kInputMarker;
    return in;
}

// WHEEL_DELTA a notch; page scrolling or none counts as Windows' default of 3 lines, or characters with SPI_GETWHEELSCROLLCHARS.
LONG wheel_turn(int64_t pixels, UINT setting = SPI_GETWHEELSCROLLLINES) {
    UINT lines = 0;
    if (!SystemParametersInfoW(setting, 0, &lines, 0) || lines == 0 || lines == WHEEL_PAGESCROLL) lines = 3;
    return static_cast<LONG>(std::lround(static_cast<double>(pixels) * WHEEL_DELTA / (lines * kLinePixels)));
}

enum class Pointer { click, right_click, double_click, scroll, drag };

// Aimed at the middle of p's pixel of desk (the virtual screen).
INPUT move_to(POINT p, const RECT& desk) {
    LONG dx = static_cast<LONG>(((p.x - desk.left) * 65536LL + 32768) / (desk.right - desk.left));
    LONG dy = static_cast<LONG>(((p.y - desk.top) * 65536LL + 32768) / (desk.bottom - desk.top));
    return mouse_input(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, dx, dy);
}

// swapped: the right button is primary. delta_y in pixels, positive up. A drag goes along the line to at[1].
std::vector<INPUT> input_records(Pointer kind, const std::vector<POINT>& at, const RECT& desk, bool swapped,
                                 int64_t delta_y) {
    DWORD primary_down = swapped ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
    DWORD primary_up = swapped ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
    std::vector<INPUT> records = {move_to(at[0], desk)};
    switch (kind) {
    case Pointer::click:
    case Pointer::double_click:
        for (int k = kind == Pointer::click ? 1 : 2; k > 0; --k) {
            records.push_back(mouse_input(primary_down));
            records.push_back(mouse_input(primary_up));
        }
        break;
    case Pointer::right_click:
        records.push_back(mouse_input(swapped ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_RIGHTDOWN));
        records.push_back(mouse_input(swapped ? MOUSEEVENTF_LEFTUP : MOUSEEVENTF_RIGHTUP));
        break;
    case Pointer::scroll: {
        LONG turn = wheel_turn(delta_y);
        records.push_back(mouse_input(MOUSEEVENTF_WHEEL, 0, 0, static_cast<DWORD>(turn)));
        break;
    }
    case Pointer::drag:
        records.push_back(mouse_input(primary_down));
        for (int k = 1; k <= kDragSteps; ++k) {
            records.push_back(move_to({at[0].x + (at[1].x - at[0].x) * k / kDragSteps,
                                       at[0].y + (at[1].y - at[0].y) * k / kDragSteps}, desk));
        }
        records.push_back(mouse_input(primary_up));
        break;
    }
    return records;
}

struct KeyCode {
    WORD vk;
    bool extended;
};

// cmd is the Windows key, which refused_keys refuses.
const std::map<std::string, KeyCode>& key_codes() {
    static const std::map<std::string, KeyCode> table = [] {
        std::map<std::string, KeyCode> codes = {
            {"return", {VK_RETURN, false}}, {"escape", {VK_ESCAPE, false}}, {"tab", {VK_TAB, false}},
            {"space", {VK_SPACE, false}}, {"backspace", {VK_BACK, false}}, {"delete", {VK_DELETE, true}},
            {"up", {VK_UP, true}}, {"down", {VK_DOWN, true}}, {"left", {VK_LEFT, true}}, {"right", {VK_RIGHT, true}},
            {"home", {VK_HOME, true}}, {"end", {VK_END, true}}, {"pageup", {VK_PRIOR, true}},
            {"pagedown", {VK_NEXT, true}}, {"=", {VK_OEM_PLUS, false}}, {"-", {VK_OEM_MINUS, false}},
            {",", {VK_OEM_COMMA, false}}, {".", {VK_OEM_PERIOD, false}}, {"/", {VK_OEM_2, false}}, {";", {VK_OEM_1, false}},
            {"'", {VK_OEM_7, false}}, {"[", {VK_OEM_4, false}}, {"]", {VK_OEM_6, false}}, {"\\", {VK_OEM_5, false}},
            {"`", {VK_OEM_3, false}}, {"cmd", {VK_LWIN, true}}, {"ctrl", {VK_CONTROL, false}},
            {"alt", {VK_MENU, false}}, {"shift", {VK_SHIFT, false}}};
        for (char c = 'a'; c <= 'z'; ++c) codes[std::string(1, c)] = {static_cast<WORD>('A' + (c - 'a')), false};
        for (char c = '0'; c <= '9'; ++c) codes[std::string(1, c)] = {static_cast<WORD>(c), false};
        for (int n = 1; n <= 12; ++n) codes["f" + std::to_string(n)] = {static_cast<WORD>(VK_F1 + n - 1), false};
        return codes;
    }();
    return table;
}

bool is_modifier(const std::string& name) {
    return name == "cmd" || name == "ctrl" || name == "alt" || name == "shift";
}

bool among(const std::vector<std::string>& modifiers, const std::string& name) {
    return std::find(modifiers.begin(), modifiers.end(), name) != modifiers.end();
}

// The entry of ops.json's refused_keys that refuses the combo, else nullptr.
const char* refusal(const std::string& key, const std::vector<std::string>& modifiers) {
    for (const char* entry : c12_generated::refused_keys()) {
        std::string combo(entry);
        bool all = true;
        for (size_t from = 0; all;) {
            size_t plus = combo.find('+', from);
            std::string part = combo.substr(from, plus == std::string::npos ? std::string::npos : plus - from);
            all = is_modifier(part) ? among(modifiers, part) : part == key;
            if (plus == std::string::npos) break;
            from = plus + 1;
        }
        if (all) return entry;
    }
    return nullptr;
}

// SendInput's input combines with the keyboard's state.
bool held_modifier(const std::vector<std::string>& modifiers) {
    static const std::pair<const char*, int> kHeld[] = {
        {"cmd", VK_LWIN}, {"cmd", VK_RWIN}, {"ctrl", VK_CONTROL}, {"alt", VK_MENU}, {"shift", VK_SHIFT}};
    for (const auto& held : kHeld) {
        if (!among(modifiers, held.first) && win32::key_down(held.second)) return true;
    }
    return false;
}

INPUT key_input(WORD vk, WORD scan, DWORD flags) {
    INPUT in{};
    in.type = INPUT_KEYBOARD;
    in.ki.wVk = vk;
    in.ki.wScan = scan;
    in.ki.dwFlags = flags;
    in.ki.dwExtraInfo = win32::kInputMarker;
    return in;
}

HKL front_layout() { return GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), nullptr)); }

INPUT key_event(KeyCode code, bool up) {
    return key_input(code.vk, static_cast<WORD>(MapVirtualKeyExW(code.vk, MAPVK_VK_TO_VSC, front_layout())),
                     (code.extended ? KEYEVENTF_EXTENDEDKEY : 0) | (up ? KEYEVENTF_KEYUP : 0));
}

struct Stroke {
    KeyCode code;
    std::vector<std::string> modifiers;
};

// A sign's key, and the modifiers it takes, are those of the layout in front. A shortcut whose sign takes a modifier there keeps
// the American key, which is how programs name it.
Stroke stroke_of(const std::string& key, const std::vector<std::string>& modifiers) {
    Stroke stroke{key_codes().at(key), modifiers};
    if (key.size() != 1 || std::isalnum(static_cast<unsigned char>(key[0]))) return stroke;
    const SHORT typed = VkKeyScanExW(static_cast<wchar_t>(key[0]), front_layout());
    const int level = HIBYTE(typed);  // 1 Shift, 2 Ctrl, 4 Alt; 255 when the layout lacks the sign
    const bool shortcut = among(modifiers, "ctrl") || among(modifiers, "alt") || among(modifiers, "cmd");
    if (level > 7 || (level && shortcut)) return stroke;
    stroke.code = {LOBYTE(typed), false};
    static const std::pair<int, const char*> kLevels[] = {{1, "shift"}, {2, "ctrl"}, {4, "alt"}};
    for (const auto& [bit, name] : kLevels) {
        if ((level & bit) && !among(modifiers, name)) stroke.modifiers.push_back(name);
    }
    return stroke;
}

std::vector<INPUT> key_records(const std::string& key, const std::vector<std::string>& modifiers) {
    const Stroke stroke = stroke_of(key, modifiers);
    std::vector<INPUT> records;
    for (const std::string& name : stroke.modifiers) records.push_back(key_event(key_codes().at(name), false));
    records.push_back(key_event(stroke.code, false));
    records.push_back(key_event(stroke.code, true));
    for (auto name = stroke.modifiers.rbegin(); name != stroke.modifiers.rend(); ++name) {
        records.push_back(key_event(key_codes().at(*name), true));
    }
    return records;
}

// Each UTF-16 unit on its own, typed whatever the keyboard layout; a line break as Shift+Enter, for Enter alone may send
// what is typed so far.
std::vector<std::vector<INPUT>> text_units(const std::wstring& text) {
    std::vector<std::vector<INPUT>> units;
    for (size_t k = 0; k < text.size(); ++k) {
        const wchar_t unit = text[k];
        if (unit == L'\r' && k + 1 < text.size() && text[k + 1] == L'\n') continue;
        if (unit == L'\r' || unit == L'\n') {
            units.push_back(key_records("return", {"shift"}));
            continue;
        }
        units.push_back({key_input(0, unit, KEYEVENTF_UNICODE), key_input(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)});
    }
    return units;
}

// The replay's switch: send_input writes each record to stderr instead.
bool recording() { return GetEnvironmentVariableW(L"AC_HELPER_INPUT_RECORD", nullptr, 0) != 0; }

// Whose hot key's owner would get the combo instead of the window in front; nullptr when nobody holds it.
const char* own_shortcut(const std::string& key, const std::vector<std::string>& modifiers) {
    const Stroke stroke = stroke_of(key, modifiers);
    const WORD vk = stroke.code.vk;
    auto has = [&](const char* name) { return among(stroke.modifiers, name); };
    if (ptt_is(vk, has("ctrl"), has("alt"), has("shift"))) return "the push-to-talk combo";
    // Alone only F1 to F11: the check takes the key for a moment, and F12 is Windows' own for debuggers.
    if (stroke.modifiers.empty() && !(vk >= VK_F1 && vk <= VK_F11)) return nullptr;
    // Registered and at once given back: a combo another program holds is refused.
    UINT mods = MOD_NOREPEAT | (has("ctrl") ? MOD_CONTROL : 0) | (has("alt") ? MOD_ALT : 0) |
                (has("shift") ? MOD_SHIFT : 0) | (has("cmd") ? MOD_WIN : 0);
    constexpr int kProbeId = 2;
    if (RegisterHotKey(nullptr, kProbeId, mods, vk)) {
        UnregisterHotKey(nullptr, kProbeId);
        return nullptr;
    }
    return GetLastError() == ERROR_HOTKEY_ALREADY_REGISTERED ? "a global hot key" : nullptr;
}

UINT send_input(std::vector<INPUT>& records, DWORD pid, DWORD gap_ms = 0,
                const std::function<bool(size_t)>& intact = nullptr) {
    const bool record = recording();
    if (!record && gap_ms == 0) {
        return SendInput(static_cast<UINT>(records.size()), records.data(), static_cast<int>(sizeof(INPUT)));
    }
    UINT sent = 0;
    for (INPUT& in : records) {
        if (sent > 0 && gap_ms > 0) Sleep(gap_ms);
        if (!record && sent > 0 && intact && !intact(sent)) return sent;
        if (!record) {
            if (SendInput(1, &in, static_cast<int>(sizeof(INPUT))) != 1) return sent;
        } else if (in.type == INPUT_KEYBOARD) {
            std::fprintf(stderr, "ac-helper: recorded input key vk=0x%x scan=0x%x flags=0x%lx extra=0x%llx pid=%lu\n",
                         in.ki.wVk, in.ki.wScan, in.ki.dwFlags, static_cast<unsigned long long>(in.ki.dwExtraInfo),
                         pid);
        } else {
            std::fprintf(stderr, "ac-helper: recorded input flags=0x%lx dx=%ld dy=%ld data=%ld extra=0x%llx pid=%lu\n",
                         in.mi.dwFlags, in.mi.dx, in.mi.dy, static_cast<LONG>(in.mi.mouseData),
                         static_cast<unsigned long long>(in.mi.dwExtraInfo), pid);
        }
        ++sent;
    }
    if (record) std::fflush(stderr);
    return sent;
}

// nullopt once the target is in front and uncovered at each of at, else why not.
std::optional<Outcome> forward(const Request& request, const Target& target, const std::vector<POINT>& at) {
    auto ready = [&] {
        return in_front(target) && std::all_of(at.begin(), at.end(),
                                               [&](POINT p) { return win32::root_at(p) == target.hwnd; });
    };
    if (ready()) return std::nullopt;
    if (!request.open) return answered_before();
    uia::bring_front(target.hwnd);
    for (ULONGLONG until = GetTickCount64() + kFrontMs; !ready(); Sleep(20)) {
        if (!request.open) return answered_before();
        if (GetTickCount64() >= until) return in_front(target) ? occluded() : not_in_front();
    }
    return std::nullopt;
}

HWND focus_of(HWND window) {
    GUITHREADINFO info{};
    info.cbSize = sizeof info;
    return GetGUIThreadInfo(GetWindowThreadProcessId(window, nullptr), &info) ? info.hwndFocus : nullptr;
}

// Not every app puts the focus back on its control when its window comes to the front again.
void give_back(HWND window, HWND focus) {
    uia::bring_front(window);
    const DWORD mine = GetCurrentThreadId(), theirs = GetWindowThreadProcessId(window, nullptr);
    if (GetForegroundWindow() != window || !focus || focus_of(window) == focus || !uia::answers(window) ||
        !AttachThreadInput(mine, theirs, TRUE)) {
        return;
    }
    SetFocus(focus);
    AttachThreadInput(mine, theirs, FALSE);
}

// At once where Windows routes the wheel to the pointer's window, else once the focus, moved after a commit, is in it.
bool wheel_reaches(IUIAutomation* automation, const Target& target, POINT p, Reads& reads, Request& request,
                   bool& committed) {
    UINT routing = MOUSEWHEEL_ROUTING_FOCUS;
    SystemParametersInfoW(SPI_GETMOUSEWHEELROUTING, 0, &routing, 0);
    HWND hit = WindowFromPoint(p);
    if (GetAncestor(hit, GA_ROOT) != target.hwnd) return false;
    if (routing == MOUSEWHEEL_ROUTING_MOUSE_POS) return true;
    // The wheel goes to the focus, then up its parents.
    auto focused = [hit] {
        HWND focus = focus_of(hit);
        return focus && (focus == hit || IsChild(hit, focus));
    };
    if (focused()) return true;
    ComPtr<IUIAutomationElement> element;
    if (!reads.ok(automation->ElementFromHandle(hit, &element)) || !element || !commit(request)) return false;
    committed = true;
    action_out();
    if (!reads.ok(element->SetFocus())) return false;
    for (ULONGLONG until = GetTickCount64() + kFocusMs; !focused(); Sleep(20)) {
        if (GetTickCount64() >= until) return false;
    }
    return true;
}

// As on macOS. The input goes to whatever is at the point, so its effect is unverifiable.
Outcome input_on(IUIAutomation* automation, const Snapshot& snapshot, Pointer kind,
                 const std::vector<std::pair<double, double>>& points, int64_t delta_y, Request& request) {
    const Target& target = snapshot.target;
    Target now;
    if (!find_target(target.pid, target.hwnd, now) || !(now == target)) return target_changed();
    std::vector<POINT> at;
    for (const auto& point : points) {
        POINT p{};
        if (!screen_point(target.bounds, point.first, point.second, p)) {
            return failure("invalid_point", "the point is outside the window");
        }
        at.push_back(p);
    }
    if (!input_desktop()) return no_desktop();
    if (elevated(target.pid)) return elevated_target();
    if (!in_front(target)) return not_in_front();
    Reads reads{target.pid};
    for (POINT p : at) {
        if (win32::root_at(p) != target.hwnd) return occluded();
        ComPtr<IUIAutomationElement> element;
        if (!reads.ok(automation->ElementFromPointBuildCache(p, control_cache(automation), &element)) || !element) {
            return reads.timed_out ? late(true) : occluded();
        }
        Info i = uia::info(element.Get());
        if (i.secure || i.pid != target.pid) return occluded();
    }
    if (held_modifier({})) {
        return failure("action_refused", "a modifier key held down would change the click or scroll; let go of it first",
                       true);
    }
    bool committed = false;
    if (kind == Pointer::scroll) {
        if (!request.open) return answered_before();
        if (!wheel_reaches(automation, target, at[0], reads, request, committed)) {
            if (!committed && !request.open) return answered_before();
            return reads.timed_out ? late(!committed)
                                   : failure("wheel_route", "Windows routes the wheel to the keyboard focus, which did "
                                                            "not move to the window under the point");
        }
        // The focus wait may have let another window come to the front or over the point.
        if (!in_front(target) || win32::root_at(at[0]) != target.hwnd) {
            if (committed) {
                return failure("action_refused", "another window came to the front or over the point before the wheel "
                                                 "turned");
            }
            return in_front(target) ? occluded() : not_in_front();
        }
    }
    RECT desk{GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), 0, 0};
    desk.right = desk.left + GetSystemMetrics(SM_CXVIRTUALSCREEN);
    desk.bottom = desk.top + GetSystemMetrics(SM_CYVIRTUALSCREEN);
    std::vector<INPUT> records = input_records(kind, at, desk, GetSystemMetrics(SM_SWAPBUTTON) != 0, delta_y);
    DWORD gap = kind == Pointer::drag ? kDragMs / static_cast<DWORD>(records.size() - 1) : 0;
    std::function<bool(size_t)> intact;
    if (kind == Pointer::drag) {
        // Else the user has taken the pointer, or another window the front.
        intact = [&](size_t k) {
            int step = k < 2 ? 0 : static_cast<int>(k) - 2;
            POINT want{at[0].x + (at[1].x - at[0].x) * step / kDragSteps,
                       at[0].y + (at[1].y - at[0].y) * step / kDragSteps};
            POINT now{};
            return !request.stop && request.open && in_front(target) && GetCursorPos(&now) && std::abs(now.x - want.x) <= 1 &&
                   std::abs(now.y - want.y) <= 1;
        };
    }
    if (!committed) {
        if (!commit(request)) return answered_before();
        action_out();
    }
    UINT sent = send_input(records, target.pid, gap, intact);
    if (sent != records.size()) {
        if (kind == Pointer::drag && sent >= 2) {
            std::vector<INPUT> up = {records.back()};  // the primary button is down
            send_input(up, target.pid);
            if (request.stop) return failure("cancelled", "the drag stopped at a cancel");
            return failure("action_refused", "the drag stopped: the pointer moved or another window came to the front");
        }
        return failure("action_refused", "Windows did not take all of the input");
    }
    return effect("unverifiable");
}

// From Unicode scalars to UTF-16 units; false past the text's end.
bool units(const std::wstring& text, int64_t start, int64_t length, size_t& offset, size_t& count) {
    size_t at = 0;
    auto advance = [&](int64_t scalars) {
        for (; scalars > 0; --scalars) {
            if (at >= text.size()) return false;
            at += IS_HIGH_SURROGATE(text[at]) && at + 1 < text.size() ? 2 : 1;
        }
        return true;
    };
    if (!advance(start)) return false;
    offset = at;
    if (!advance(length)) return false;
    count = at - offset;
    return true;
}

// Null when UIA places it elsewhere: a provider's character may be more than one unit (a surrogate pair).
ComPtr<IUIAutomationTextRange> range_at(IUIAutomationTextRange* document, const std::wstring& whole, size_t offset,
                                        size_t count, Reads& reads) {
    ComPtr<IUIAutomationTextRange> range, before;
    int moved = 0, stretched = 0;
    BSTR head = nullptr, inside = nullptr;
    bool placed =
        reads.ok(document->Clone(&range)) && range &&
        reads.ok(range->MoveEndpointByRange(TextPatternRangeEndpoint_End, document, TextPatternRangeEndpoint_Start)) &&
        (offset == 0 || (reads.ok(range->Move(TextUnit_Character, static_cast<int>(offset), &moved)) &&
                         moved == static_cast<int>(offset))) &&
        (count == 0 || (reads.ok(range->MoveEndpointByUnit(TextPatternRangeEndpoint_End, TextUnit_Character,
                                                           static_cast<int>(count), &stretched)) &&
                        stretched == static_cast<int>(count))) &&
        reads.ok(document->Clone(&before)) && before &&
        reads.ok(before->MoveEndpointByRange(TextPatternRangeEndpoint_End, range.Get(),
                                             TextPatternRangeEndpoint_Start)) &&
        reads.ok(before->GetText(-1, &head)) && reads.ok(range->GetText(-1, &inside));
    std::wstring lead = uia::take_wide(head), within = uia::take_wide(inside);
    if (!placed || lead != whole.substr(0, offset) || within != whole.substr(offset, count)) return nullptr;
    return range;
}

Outcome select_on(IUIAutomation* automation, const Snapshot& snapshot, const std::string& id, bool by_text,
                  const std::wstring& text, int64_t start, int64_t length, Request& request) {
    Reads reads{snapshot.target.pid};
    Outcome why;
    ComPtr<IUIAutomationElement> element = checked(automation, snapshot, id, reads, why);
    if (!element) return why;
    ComPtr<IUIAutomationTextPattern> pattern = uia::text_pattern(element.Get(), reads);
    ComPtr<IUIAutomationTextRange> document;
    BSTR whole = nullptr;
    if (!pattern || !reads.ok(pattern->get_DocumentRange(&document)) || !document ||
        !reads.ok(document->GetText(-1, &whole))) {
        return unread(reads, "unsupported_action", "the element has no text to select in");
    }
    std::wstring doc = uia::take_wide(whole);
    size_t offset = 0, count = 0;
    if (by_text) {
        offset = doc.find(text);
        count = text.size();
        if (offset == std::wstring::npos) return failure("invalid_range", "the element's text has no such text");
    } else if (!units(doc, start, length, offset, count)) {
        return failure("invalid_range", "the element's text is shorter than that range");
    }
    ComPtr<IUIAutomationTextRange> range = range_at(document.Get(), doc, offset, count, reads);
    if (!range) return unread(reads, "unsupported_action", "the element's text has no such range");
    if (!commit(request)) return answered_before();
    action_out();
    if (!reads.ok(range->Select())) return not_taken(reads, "the element did not take the selection");
    uia::Selection read;
    json::Value chosen = uia::selected_text(automation, element.Get(), uia::info(element.Get()), reads, &read);
    std::string want = win32::utf8(doc.substr(offset, count));
    bool same = !reads.timed_out && read.start == static_cast<int>(offset) && read.length == static_cast<int>(count) &&
                (want.empty() || (chosen.type == json::Type::Str && chosen.s == want));
    return effect(same ? "confirmed" : "unverifiable");
}

// nullopt: the element's text is not its value, or cannot be set; the text is typed instead.
std::optional<Outcome> splice(IUIAutomationElement* element, const std::wstring& text, Reads& reads,
                              Request& request) {
    ComPtr<IUIAutomationValuePattern> value;
    ComPtr<IUIAutomationTextPattern> pattern = uia::text_pattern(element, reads);
    ComPtr<IUIAutomationTextRange> document, before, selection;
    ComPtr<IUIAutomationTextRangeArray> ranges;
    BSTR current = nullptr, whole = nullptr, head = nullptr, chosen = nullptr;
    int count = 0;
    bool read = uia::info(element).editable_value && pattern &&
                reads.ok(element->GetCurrentPatternAs(UIA_ValuePatternId, IID_PPV_ARGS(&value))) && value &&
                reads.ok(value->get_CurrentValue(&current)) && reads.ok(pattern->get_DocumentRange(&document)) &&
                document && reads.ok(document->GetText(-1, &whole)) && reads.ok(pattern->GetSelection(&ranges)) &&
                ranges && SUCCEEDED(ranges->get_Length(&count)) && count > 0 &&
                reads.ok(ranges->GetElement(0, &selection)) && selection && reads.ok(document->Clone(&before)) &&
                before &&
                reads.ok(before->MoveEndpointByRange(TextPatternRangeEndpoint_End, selection.Get(),
                                                     TextPatternRangeEndpoint_Start)) &&
                reads.ok(before->GetText(-1, &head)) && reads.ok(selection->GetText(-1, &chosen));
    std::wstring all = uia::take_wide(current), doc = uia::take_wide(whole), lead = uia::take_wide(head),
                 picked = uia::take_wide(chosen);
    if (!read || all != doc || lead.size() + picked.size() > all.size() || all.compare(0, lead.size(), lead) != 0 ||
        all.compare(lead.size(), picked.size(), picked) != 0) {
        return std::nullopt;
    }
    if (!has_value(value.Get(), all, reads)) return reads.timed_out ? late(true) : target_changed();
    std::wstring next = lead + text + all.substr(lead.size() + picked.size());
    if (std::optional<Outcome> refused = set_value(value.Get(), next, reads, request)) return refused;
    ComPtr<IUIAutomationTextRange> fresh, caret;
    if (reads.ok(pattern->get_DocumentRange(&fresh)) && fresh) {
        caret = range_at(fresh.Get(), next, lead.size() + text.size(), 0, reads);
    }
    bool placed = caret && reads.ok(caret->Select());
    return effect(has_value(value.Get(), next, reads) && placed ? "confirmed" : "unverifiable");
}

// focus is null when no control has it; false with why when it is a password control or in another window.
bool focus_in(IUIAutomation* automation, const Target& target, Reads& reads, ComPtr<IUIAutomationElement>& focus,
              Outcome& why) {
    if (!reads.ok(automation->GetFocusedElementBuildCache(control_cache(automation), &focus))) {
        why = unread(reads, "foreground_required", "no control has the keyboard focus");
        return false;
    }
    if (!focus || uia::is_desktop(automation, focus.Get())) {
        focus.Reset();
        return true;
    }
    if (!remake(automation, focus, reads)) {
        why = unread(reads, "foreground_required", "no control has the keyboard focus");
        return false;
    }
    Info i = uia::info(focus.Get());
    if (i.secure) {
        why = failure("secure_element", "the keyboard focus is on a password control");
        return false;
    }
    if (i.pid != target.pid || !in_window(automation, focus.Get(), target.hwnd, reads)) {
        why = unread(reads, "foreground_required", "the keyboard focus is in another window");
        return false;
    }
    if (uia::inside_password(automation, focus.Get())) {
        why = failure("secure_element", "the keyboard focus is on a password control");
        return false;
    }
    return true;
}

// A provider may move the focus a moment after SetFocus.
bool holds_focus(IUIAutomation* automation, IUIAutomationElement* element, Reads& reads,
                 ComPtr<IUIAutomationElement>& focus) {
    IUIAutomationCacheRequest* cache = control_cache(automation);
    ComPtr<IUIAutomationTreeWalker> walker;
    if (FAILED(automation->get_ControlViewWalker(&walker))) return false;
    for (ULONGLONG until = GetTickCount64() + kFocusMs;; Sleep(20)) {
        if (!reads.ok(automation->GetFocusedElementBuildCache(cache, &focus))) return false;
        ComPtr<IUIAutomationElement> at = focus;
        for (int depth = 0; at && depth < kOwnerDepth; ++depth) {
            BOOL same = FALSE;
            if (SUCCEEDED(automation->CompareElements(at.Get(), element, &same)) && same) return true;
            ComPtr<IUIAutomationElement> parent;
            if (!reads.ok(walker->GetParentElementBuildCache(at.Get(), cache, &parent))) return false;
            at = parent;
        }
        if (GetTickCount64() >= until) return false;
    }
}

// An input method's composition; ImmGetContext answers no other process's window.
bool composing(IUIAutomationElement* control, Reads& reads) {
    ComPtr<IUIAutomationTextEditPattern> edit;
    ComPtr<IUIAutomationTextRange> composition;
    return control && reads.ok(control->GetCurrentPatternAs(UIA_TextEditPatternId, IID_PPV_ARGS(&edit))) && edit &&
           reads.ok(edit->GetActiveComposition(&composition)) && composition;
}

// A multi-line field of a website, where Shift+Enter breaks the line; not a terminal in a page, which runs each line.
bool takes_lines(IUIAutomation* automation, IUIAutomationElement* field, Reads& reads) {
    const Info i = uia::info(field);
    if (uia::terminal(i.class_name, i.name, i.help)) return false;
    _variant_t aria;
    if (!reads.ok(field->GetCurrentPropertyValue(UIA_AriaPropertiesPropertyId, &aria)) || aria.vt != VT_BSTR ||
        !aria.bstrVal || !std::wcsstr(aria.bstrVal, L"multiline=true")) {
        return false;
    }
    static const auto cache = uia::make_cache(automation, {UIA_ValueValuePropertyId});
    static const uia::Condition document = uia::of_type(automation, UIA_DocumentControlTypeId);
    ComPtr<IUIAutomationTreeWalker> walker;
    ComPtr<IUIAutomationElement> page, up;
    if (!document || FAILED(automation->CreateTreeWalker(document.Get(), &walker)) ||
        !reads.ok(walker->NormalizeElementBuildCache(field, cache.Get(), &page))) {
        return false;
    }
    // An editor may be in a frame without an address of its own.
    for (int depth = 0; page && depth < kOwnerDepth; ++depth) {
        const auto host = browser_private::host(uia::cached_wide(page.Get(), UIA_ValueValuePropertyId).value_or(L""));
        if (host && !host->empty()) return true;
        if (!reads.ok(walker->GetParentElementBuildCache(page.Get(), cache.Get(), &up))) return false;
        page = up;
    }
    return false;
}

// Without what a page adds: a line break at the end, and characters of no width that hold an empty line open.
std::wstring shown(const std::wstring& text) {
    std::wstring out;
    for (size_t k = 0; k < text.size(); ++k) {
        if (text[k] == L'\u200b' || text[k] == L'\ufeff' || (text[k] == L'\r' && k + 1 < text.size() && text[k + 1] == L'\n')) continue;
        out += text[k] == L'\r' ? L'\n' : text[k];
    }
    out.erase(out.find_last_not_of(L'\n') + 1);
    return out;
}

// nullopt when it was not read.
std::optional<std::wstring> shown_in(IUIAutomationElement* field, Reads& reads) {
    const json::Value read = uia::value_text(field, uia::info(field), uia::kMaxTextUnits, reads);
    return read.type == json::Type::Str ? std::optional<std::wstring>(shown(win32::wide(read.s))) : std::nullopt;
}

// Typing stops at the tick until, before act gives the work up: nothing could stop it after that.
Outcome keyboard_on(IUIAutomation* automation, const Snapshot& snapshot, const std::string& id, bool key,
                    const std::string& name, const std::vector<std::string>& modifiers, const std::wstring& text,
                    ULONGLONG until, Request& request) {
    const Target& target = snapshot.target;
    Reads reads{target.pid};
    Outcome why;
    ComPtr<IUIAutomationElement> element;
    if (!id.empty()) {
        element = checked(automation, snapshot, id, reads, why);
        if (!element) return why;
    } else {
        Target now;
        if (!find_target(target.pid, target.hwnd, now) || !(now == target)) return target_changed();
    }
    if (!key && element) {
        if (auto spliced = splice(element.Get(), text, reads, request)) return *spliced;
    }
    if (!input_desktop()) return no_desktop();
    if (elevated(target.pid)) return elevated_target();
    // Before the focus is read: UIA's focus is the foreground window's, and the app in front may answer no UIA call.
    if (!in_front(target)) return not_in_front();
    ComPtr<IUIAutomationElement> focus;
    if (!focus_in(automation, target, reads, focus, why)) return why;
    if (!key && !element) {
        if (!focus) return failure("element_required", "insert_text needs an element_id or a focused control");
        if (auto spliced = splice(focus.Get(), text, reads, request)) return *spliced;
    }
    if (!key && text.find_first_of(L"\r\n") != std::wstring::npos &&
        !takes_lines(automation, element ? element.Get() : focus.Get(), reads)) {
        if (reads.timed_out) return late(true);
        return failure("action_refused", "multi-line text goes in only as the field's value");
    }
    if (reads.timed_out) return late(true);
    ComPtr<IUIAutomationElement> landed = focus;
    if (element) {
        if (!request.open) return answered_before();
        if (!reads.ok(element->SetFocus()) || !holds_focus(automation, element.Get(), reads, landed) ||
            !remake(automation, landed, reads)) {
            return unread(reads, "action_refused", "the element did not take the keyboard focus");
        }
        // SetFocus may hand the focus on to a control inside element, which no check has seen yet.
        if (uia::info(landed.Get()).secure || uia::inside_password(automation, landed.Get())) {
            return failure("secure_element", "the keyboard focus is on a password control");
        }
    }
    if (held_modifier(key ? modifiers : std::vector<std::string>())) {
        return failure("action_refused", "a modifier key held down would change the keys; let go of it first", true);
    }
    if (!key && composing(landed.Get(), reads)) {
        return failure("composition_active", "finish choosing text in the input method first");
    }
    // Only what is typed into an empty field can be read back whole.
    const bool empty = !key && landed && shown_in(landed.Get(), reads) == L"";
    if (reads.timed_out) return late(true);
    if (!in_front(target)) return not_in_front();
    if (!commit(request)) return answered_before();
    action_out();
    if (key) {
        std::vector<INPUT> records = key_records(name, modifiers);
        if (send_input(records, target.pid) != records.size()) {
            return failure("action_refused", "Windows did not take all of the input");
        }
        return effect("unverifiable");
    }
    // Unit by unit: a layout switch, another window in front, the focus leaving the control or a cancel stops the rest.
    std::vector<std::vector<INPUT>> units = text_units(text);
    HKL layout = front_layout();
    const DWORD gap = recording() ? 60 : 0;  // so that the replay can act between two groups
    for (size_t k = 0; k < units.size(); ++k) {
        if (k > 0) {
            auto stopped = [&](const char* code, const char* cause) {
                return failure(code, std::string(cause) + "; " + std::to_string(k) + " of " +
                                         std::to_string(units.size()) + " keys went out");
            };
            if (gap) Sleep(gap);
            if (request.stop) return stopped("cancelled", "typing stopped at a cancel");
            if (GetTickCount64() >= until || !request.open) {
                return stopped("timeout", "typing stopped at the time limit");
            }
            if (front_layout() != layout) {
                return stopped("layout_changed", "the keyboard layout of the window in front changed while typing");
            }
            if (!in_front(target)) return stopped("target_changed", "the window left the front while typing");
            ComPtr<IUIAutomationElement> now;
            BOOL same = FALSE;
            if (!reads.ok(automation->GetFocusedElement(&now)) || !now ||
                FAILED(automation->CompareElements(now.Get(), landed.Get(), &same)) || !same) {
                return stopped("target_changed", "the keyboard focus left the control while typing");
            }
        }
        if (send_input(units[k], target.pid) != units[k].size()) {
            return failure("action_refused", "Windows did not take all of the input");
        }
    }
    // The app takes the keys on its own time.
    uia::Patience brief(automation, kTypeMarginMs / 2);
    Reads after;
    for (int k = 0; empty && k < 10 && !after.timed_out && GetTickCount64() < until; ++k) {
        if (shown_in(landed.Get(), after) == shown(text)) return effect("confirmed");
        Sleep(30);
    }
    return effect("unverifiable");
}

// One control.input step's events, sent to whatever is under the pointer or has the keyboard, as a person's are.
class Hand {
public:
    explicit Hand(const Request& request) : request_(request) {
        desk_ = {GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), 0, 0};
        desk_.right = desk_.left + GetSystemMetrics(SM_CXVIRTUALSCREEN);
        desk_.bottom = desk_.top + GetSystemMetrics(SM_CYVIRTUALSCREEN);
    }

    bool cancelled() const { return request_.stop || !request_.open; }
    bool cut() const { return cut_; }  // a cancel left events out
    bool refused() const { return refused_; }
    double at() const { return at_; }

    void move(POINT p) { post(move_to(p, desk_)); }

    void step(const win32::InputStep& step) {
        if (step.kind == "text") {
            for (std::vector<INPUT>& unit : text_units(win32::wide(step.text))) {
                if (!post(unit)) return;
            }
            return;
        }
        std::vector<std::string> held;
        if (!step.points.empty()) post(move_to(step.points[0], desk_), kHoverMs);
        const Stroke stroke = step.kind == "key" ? stroke_of(step.key, step.modifiers) : Stroke{{}, step.modifiers};
        for (const std::string& name : stroke.modifiers) {
            if (!post(key_event(key_codes().at(name), false))) break;
            held.push_back(name);
        }
        if (step.kind == "click") click(step);
        else if (step.kind == "drag") drag(step);
        else if (step.kind == "scroll") scroll(step);
        else if (step.kind == "key") {
            for (int64_t k = 0; k < step.count; ++k) {
                std::vector<INPUT> press = {key_event(stroke.code, false), key_event(stroke.code, true)};
                if (!post(press)) break;
            }
        }
        for (; !held.empty(); held.pop_back()) send(key_event(key_codes().at(held.back()), true));
    }

private:
    // Without the cancel check: for what lets go.
    void send(std::vector<INPUT>& records, DWORD rest = 0) {
        if (send_input(records, 0) != records.size()) refused_ = true;
        FILETIME now{};
        GetSystemTimePreciseAsFileTime(&now);
        at_ = win32::unix_seconds(now);
        if (rest) Sleep(rest);
    }
    void send(INPUT record) {
        std::vector<INPUT> one = {record};
        send(one);
    }
    bool post(std::vector<INPUT>& records, DWORD rest = 0) {
        if (refused_) return false;
        if (cancelled()) {
            cut_ = true;
            return false;
        }
        send(records, rest);
        return !refused_;
    }
    bool post(INPUT record, DWORD rest = 0) {
        std::vector<INPUT> one = {record};
        return post(one, rest);
    }

    void click(const win32::InputStep& step) {
        const bool swapped = GetSystemMetrics(SM_SWAPBUTTON) != 0;
        const bool middle = step.button == "middle", left = (step.button == "left") != swapped;
        const DWORD down = middle ? MOUSEEVENTF_MIDDLEDOWN : left ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_RIGHTDOWN;
        const DWORD up = middle ? MOUSEEVENTF_MIDDLEUP : left ? MOUSEEVENTF_LEFTUP : MOUSEEVENTF_RIGHTUP;
        for (int64_t k = 0; k < step.count && post(mouse_input(down), kPressMs); ++k) send(mouse_input(up));
    }

    void drag(const win32::InputStep& step) {
        const bool swapped = GetSystemMetrics(SM_SWAPBUTTON) != 0;
        if (!post(mouse_input(swapped ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN), kHoldMs)) return;
        for (POINT p : win32::drag_path(step.points)) {
            if (!post(move_to(p, desk_), kDragGapMs)) break;
        }
        if (!cancelled()) Sleep(kHoldMs);
        send(mouse_input(swapped ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP));
    }

    void scroll(const win32::InputStep& step) {
        if (step.dy) post(mouse_input(MOUSEEVENTF_WHEEL, 0, 0, static_cast<DWORD>(wheel_turn(step.dy))));
        // Windows' horizontal wheel turns to the right above 0.
        if (step.dx) post(mouse_input(MOUSEEVENTF_HWHEEL, 0, 0, static_cast<DWORD>(-wheel_turn(step.dx, SPI_GETWHEELSCROLLCHARS))));
    }

    const Request& request_;
    RECT desk_{};
    double at_ = 0;
    bool refused_ = false, cut_ = false;
};

// While it lives, this app's own windows over points let the mouse through to the window beneath: Windows sends mouse input
// to no window by its process, and what is posted to one is not taken by every app.
class Beneath {
public:
    Beneath(const std::vector<POINT>& points, const std::vector<int64_t>& own, Hand& hand) {
        constexpr LONG_PTR through = WS_EX_LAYERED | WS_EX_TRANSPARENT;
        auto ours = [&](HWND top) {
            return top && std::find(own.begin(), own.end(), static_cast<int64_t>(win32::owner_pid(top))) != own.end();
        };
        // The shell sets the same bits by where the pointer is: set by it during the step, they would be taken off here.
        if (!points.empty() && ours(win32::root_at(points[0]))) {
            hand.move(points[0]);
            for (const ULONGLONG until = GetTickCount64() + kOwnMs; ours(win32::root_at(points[0])) && GetTickCount64() < until;) Sleep(10);
        }
        for (POINT p : points) {
            for (;;) {
                const HWND top = win32::root_at(p);
                if (!ours(top)) break;
                const LONG_PTR was = GetWindowLongPtrW(top, GWL_EXSTYLE);
                if ((was & through) == through) break;
                SetWindowLongPtrW(top, GWL_EXSTYLE, was | through);
                if (!(was & WS_EX_LAYERED)) SetLayeredWindowAttributes(top, 0, 255, LWA_ALPHA);  // else it is not drawn
                if ((GetWindowLongPtrW(top, GWL_EXSTYLE) & through) != through) break;
                changed_.push_back({top, through & ~was});
            }
        }
    }
    ~Beneath() {
        // The input is routed after SendInput returns.
        if (!changed_.empty()) Sleep(kBeneathMs);
        for (const auto& [window, added] : changed_) {
            SetWindowLongPtrW(window, GWL_EXSTYLE, GetWindowLongPtrW(window, GWL_EXSTYLE) & ~added);
        }
    }
    Beneath(const Beneath&) = delete;
    Beneath& operator=(const Beneath&) = delete;

private:
    std::vector<std::pair<HWND, LONG_PTR>> changed_;
};

struct Snapped {
    POINT at;
    std::string role, label;
};

// The middle of the small control at p a click presses; nullopt when there is none or the app does not say in kAimMs.
std::optional<Snapped> aim(POINT p) {
    // No Hyperlink: one that breaks over two lines has its middle off its text. No SplitButton: its middle is not its arrow.
    static const std::set<CONTROLTYPEID> kPressable = {UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId, UIA_RadioButtonControlTypeId,
                                                       UIA_MenuItemControlTypeId, UIA_TabItemControlTypeId};
    const HWND root = win32::root_at(p);
    const DWORD pid = root ? win32::owner_pid(root) : 0;
    if (!pid || uia::skipped(pid)) return std::nullopt;
    const LONG dpi = static_cast<LONG>(GetDpiForWindow(root));
    auto found = std::make_shared<std::optional<Snapped>>();
    // Without the pid: an app slower than this short look is not backed off from.
    const bool answered = uia::call(kAimMs, 0, [=](IUIAutomation* automation) {
        uia::Patience brief(automation, kAimMs);
        Reads reads;
        ComPtr<IUIAutomationElement> element;
        if (!reads.ok(automation->ElementFromPointBuildCache(p, control_cache(automation), &element)) || !element) return;
        const Info i = uia::info(element.Get());
        const LONG width = i.bounds.right - i.bounds.left, height = i.bounds.bottom - i.bounds.top;
        if (i.secure || !i.has_bounds || !PtInRect(&i.bounds, p) || !kPressable.count(i.type) || width > MulDiv(400, dpi, 96) ||
            height > MulDiv(120, dpi, 96)) return;
        *found = Snapped{{i.bounds.left + width / 2, i.bounds.top + height / 2}, uia::role(i.type),
                          uia::first_scalars(win32::utf8(i.name), kTitleScalars)};
    });
    return answered ? *found : std::nullopt;
}

// Why a look must not go on: the window in front hangs, or a password control has the focus or may have it.
std::optional<Outcome> focus_refusal() {
    HWND front = GetForegroundWindow();
    if (front && !uia::answers(front)) return uia::timeout();
    if (!front || uia::read_focus(win32::owner_pid(front), false).blocked.value_or(true)) {
        return failure("secure_input", "secure event input is on");
    }
    return std::nullopt;
}

}  // namespace

// An observation is asked for when it is needed, so no back-off after a timeout (uia::skipped).
Outcome control_observe(const json::Value& params) {
    int64_t lifetime = params.get("lifetime_ms")->i;
    if (lifetime < kMinLifetimeMs || lifetime > kMaxLifetimeMs) {
        return failure("bad_request", "lifetime_ms must be " + std::to_string(kMinLifetimeMs) + " to " +
                                          std::to_string(kMaxLifetimeMs));
    }
    int64_t asked = params.get("pid")->i;
    DWORD pid = asked > static_cast<int64_t>(MAXDWORD) ? 0 : static_cast<DWORD>(asked);
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(params.get("window_id")->i));
    Target target;
    if (!pid || !find_target(pid, hwnd, target)) {
        return failure("window_gone", "that process has no such window on screen");
    }
    if (!uia::available()) return failure("internal", "UI Automation could not start");
    if (std::optional<Outcome> refused = focus_refusal()) return *refused;
    bool text = win32::flag(params, "include_text"), image = win32::flag(params, "include_image");
    std::shared_ptr<Request> request = this_request();
    const uint64_t actions = g_actions;
    Observed observed;
    const auto begin = std::chrono::steady_clock::now();
    const bool starting = first_chromium_look(target);
    const bool selection_range = win32::flag(params, "selection_range");
    auto tree_start = begin;
    bool ready = false;
    if (starting) {
        Observed initial;
        Outcome first = look_in_time(target, text, request, initial);
        if (!first.ok) return first;
        const auto end = std::chrono::steady_clock::now() + std::chrono::milliseconds(kSettleMs);
        if (selection_range && initial.populated_document && request->open) {
            Sleep(50);
            if (!request->open) return failure("cancelled", "the request ended during startup");
            tree_start = std::chrono::steady_clock::now();
            Outcome sample = look_in_time(target, text, request, observed, true);
            if (!sample.ok) return sample;
            ready = stable_document(initial, observed);
        }
        while (!ready && request->open && std::chrono::steady_clock::now() < end) {
            std::this_thread::sleep_until(std::min(end, std::chrono::steady_clock::now() + std::chrono::milliseconds(50)));
        }
        if (!request->open) return failure("cancelled", "the request was answered before the window was read again");
        if (std::optional<Outcome> refused = focus_refusal()) return *refused;
        Target current;
        if (!find_target(pid, hwnd, current) || current.pid != target.pid || current.hwnd != target.hwnd ||
            current.app_id != target.app_id || current.launched_at != target.launched_at) {
            return target_changed();
        }
        // A new window may finish its opening animation meanwhile: its bounds now, and a read made within them.
        if (!EqualRect(&current.bounds, &target.bounds)) ready = false;
        target = current;
    }
    if (!ready) {
        tree_start = std::chrono::steady_clock::now();
        Outcome looked = look_in_time(target, text, request, observed, selection_range);
        if (!looked.ok) return looked;
    }
    const auto tree_end = std::chrono::steady_clock::now();
    std::optional<std::vector<tree::Line>> old;
    if (const json::Value* previous = params.get("previous")) old = snapshots().lines(previous->s, target, text);
    // A truncated walk is answered whole: a diff would give its unread lines as removed.
    bool diffed = old && !observed.truncated;
    std::vector<std::string> shown;
    if (diffed) {
        shown = tree::diff(*old, observed.lines);
    } else {
        for (const tree::Line& line : observed.lines) shown.push_back(line.text());
    }
    std::string joined;
    for (const std::string& line : shown) joined += (joined.empty() ? "" : "\n") + line;
    json::Value result = json::object({
        {"target", target_json(target)},
        {"tree", json::str(std::move(joined))},
        {"mode", json::str(diffed ? "diff" : "full")},
        {"lines", json::integer(static_cast<int64_t>(observed.lines.size()))},
        {"truncated", json::boolean(observed.truncated)},
        {"image_sensitive", json::boolean(observed.sensitive)},
    });
    if (selection_range) {
        using Millis = std::chrono::duration<double, std::milli>;
        if (starting) result.set("ax_startup_ms", json::number(Millis(tree_start - begin).count()));
        result.set("ax_tree_ms", json::number(Millis(tree_end - tree_start).count()));
    }
    result.set("elements", std::move(observed.elements));
    result.set("focused", std::move(observed.focused));
    result.set("selected_text", std::move(observed.selected));
    if (observed.selection.start >= 0) {
        result.set("selection_start", json::integer(observed.selection.start));
        result.set("selection_length", json::integer(observed.selection.length));
    }
    result.set("pointer", std::move(observed.pointer));
    // The main process drops an image the walk cannot vouch for.
    if (image && !observed.sensitive && !win32::capture_protected(hwnd)) {
        Outcome captured = capture_window(json::object({{"window_id", *params.get("window_id")}}));
        if (!captured.ok) {
            return captured.code == "capture_failed" ? failure("internal", captured.message, captured.retryable)
                                                     : captured;
        }
        const json::Value& picture = *captured.result.get("image");
        if (static_cast<int64_t>(picture.get("data")->s.size() / 4 * 3) > kImageBytes) {
            return failure("too_large", "the window image has more than " + std::to_string(kImageBytes) + " bytes");
        }
        // A secure desktop (UAC, the lock screen) or a password control may have taken input while the capture ran.
        if (!input_desktop()) {
            return failure("secure_input", "a secure desktop took input while the window was captured");
        }
        if (std::optional<Outcome> refused = focus_refusal()) return *refused;
        result.set("image", picture);
    }
    auto snapshot = std::make_shared<Snapshot>();
    snapshot->target = target;
    snapshot->elements = std::move(observed.refs);
    snapshot->lines = std::move(observed.lines);
    snapshot->text = text;
    snapshot->at = GetTickCount64();
    snapshot->lifetime = static_cast<ULONGLONG>(lifetime);
    result.set("snapshot_id", json::str(snapshots().add(std::move(snapshot), actions)));
    return success(std::move(result));
}

Outcome control_act(const json::Value& params) {
    const std::string& action = params.get("action")->s;
    static const std::map<std::string, Pointer> kPointers = {
        {"click", Pointer::click}, {"right_click", Pointer::right_click}, {"double_click", Pointer::double_click},
        {"scroll", Pointer::scroll}, {"drag", Pointer::drag}};
    auto pointer = kPointers.find(action);
    bool keyboard = action == "key" || action == "insert_text";
    const json::Value *element_id = params.get("element_id"), *text = params.get("text");
    const json::Value *x = params.get("x"), *y = params.get("y"), *delta_y = params.get("delta_y");
    const json::Value *to_x = params.get("to_x"), *to_y = params.get("to_y"), *key = params.get("key");
    const json::Value *start = params.get("start"), *length = params.get("length");
    bool press = action == "press";
    auto finite = [](const json::Value* a, const json::Value* b) {
        return a && b && std::isfinite(a->n) && std::isfinite(b->n);
    };
    std::vector<std::string> modifiers;
    if (const json::Value* held = params.get("modifiers")) {
        for (const json::Value& m : held->values) modifiers.push_back(m.s);
    }
    if (pointer != kPointers.end()) {
        if (!finite(x, y) || (pointer->second == Pointer::drag && !finite(to_x, to_y))) {
            return failure("invalid_point", pointer->second == Pointer::drag
                                                ? std::string("drag needs x, y, to_x and to_y in the window")
                                                : action + " needs x and y in the window");
        }
        if (action == "scroll" && !delta_y) return failure("invalid_scroll", "scroll needs an integer delta_y");
    } else if (action == "key") {
        if (!key) return failure("invalid_key", "key needs a key name");
        if (const char* entry = refusal(key->s, modifiers)) {
            std::string combo;
            for (const std::string& m : modifiers) combo += m + "+";
            return failure("action_refused",
                           combo + key->s + " is refused as " + entry + ": it acts outside the target window");
        }
        if (const char* held = own_shortcut(key->s, modifiers)) {
            return failure("own_shortcut", std::string("the combo is ") + held + ", which Windows would hand to its "
                                           "owner instead of the target window");
        }
    } else if (action == "insert_text") {
        if (!text || text->s.empty() || text->s.size() > kMaxTextBytes) {
            return failure("invalid_text",
                           "insert_text needs a text of 1 to " + std::to_string(kMaxTextBytes) + " bytes");
        }
    } else {
        if (!element_id) return failure("element_required", action + " needs an element_id from the snapshot");
        if (action != "select" && !press && (!text || text->s.size() > kMaxTextBytes)) {
            return failure("invalid_text",
                           action + " needs a text of at most " + std::to_string(kMaxTextBytes) + " bytes");
        }
    }
    std::lock_guard<std::mutex> hold(g_acting);
    const bool streaming = win32::flag(params, "streaming");
    std::shared_ptr<Snapshot> snapshot = snapshots().find(params.get("snapshot_id")->s);
    if (!snapshot) return stale();
    if (!uia::available()) return failure("internal", "UI Automation could not start");
    auto out = std::make_shared<Outcome>();
    std::shared_ptr<Request> request = this_request();
    std::function<void(IUIAutomation*)> work;
    auto until = std::make_shared<std::atomic<ULONGLONG>>(0);  // keyboard_on's
    std::vector<std::pair<double, double>> points;
    if (pointer != kPointers.end()) {
        Pointer kind = pointer->second;
        points = {{x->n, y->n}};
        if (kind == Pointer::drag) points.emplace_back(to_x->n, to_y->n);
        int64_t turn = delta_y ? delta_y->i : 0;
        work = [=](IUIAutomation* automation) { *out = input_on(automation, *snapshot, kind, points, turn, *request); };
    } else if (keyboard) {
        std::string id = element_id ? element_id->s : std::string(), name = key ? key->s : std::string();
        std::wstring typed = text ? win32::wide(text->s) : std::wstring();
        bool is_key = action == "key";
        work = [=](IUIAutomation* automation) {
            *out = keyboard_on(automation, *snapshot, id, is_key, name, modifiers, typed, *until, *request);
        };
    } else if (action == "select") {
        std::string id = element_id->s;
        bool by_text = text != nullptr;
        std::wstring wanted = by_text ? win32::wide(text->s) : std::wstring();
        int64_t from = start ? start->i : 0, count = length ? length->i : 0;
        work = [=](IUIAutomation* automation) {
            *out = select_on(automation, *snapshot, id, by_text, wanted, from, count, *request);
        };
    } else {
        std::string id = element_id->s;
        std::wstring value = press ? std::wstring() : win32::wide(text->s);
        work = [=](IUIAutomation* automation) { *out = act_on(automation, *snapshot, id, press, value, *request); };
    }
    if (streaming) {
        work = [=](IUIAutomation* automation) {
            if (!in_front(snapshot->target)) { *out = target_changed(); return; }
            Reads reads{snapshot->target.pid};
            auto focus = uia::focused(automation, reads.pid, reads);
            if (focus && !uia::info(focus.Get()).secure && composing(focus.Get(), reads)) {
                *out = failure("composition_active", "finish choosing text in the input method first");
                return;
            }
            if (reads.timed_out) { *out = late(true); return; }
            work(automation);
        };
    }
    // No action of any kind while a secure desktop takes input, as macOS refuses every act under secure input.
    if (!input_desktop()) return no_desktop();
    ULONGLONG started = GetTickCount64();
    *until = started + kActMs - kTypeMarginMs;
    if (!uia::call(kActMs, snapshot->target.pid, work)) return late(false);
    // Refused before anything went out: again with the window in front. On this thread the wait holds up no UIA call.
    if (!out->ok && !streaming && (out->code == "foreground_required" || out->code == "occluded_target")) {
        std::vector<POINT> at;
        for (const auto& point : points) {
            POINT p{};
            if (screen_point(snapshot->target.bounds, point.first, point.second, p)) at.push_back(p);
        }
        const HWND was = GetForegroundWindow(), focus = focus_of(was);
        if (std::optional<Outcome> refused = forward(*request, snapshot->target, at)) {
            *out = *refused;
        } else {
            ULONGLONG spent = GetTickCount64() - started;
            DWORD left = spent < kActMs + kFrontMs ? static_cast<DWORD>(kActMs + kFrontMs - spent) : 0;
            *until = GetTickCount64() + left - std::min(left, kTypeMarginMs);
            if (!left) *out = late(true);
            else if (!uia::call(left, snapshot->target.pid, work)) return late(false);
        }
        // Refused with nothing sent: the user goes on where they were.
        if (!out->ok && !request->committed && was != snapshot->target.hwnd && in_front(snapshot->target) &&
            IsWindowVisible(was) && !win32::is_cloaked(was)) {
            give_back(was, focus);
        }
    }
    return *out;
}

constexpr ULONGLONG kFieldMs = 700;
constexpr ULONGLONG kRestMs = 800;  // within the second the shell gives a shutdown
ULONGLONG g_opened = 0;  // under g_acting: the tick of the last control.input but typing

Outcome control_input(const json::Value& params) {
    win32::InputStep step;
    const std::string lacking = win32::read_step(*params.get("step"), step);
    if (!lacking.empty()) return failure("bad_request", lacking);
    std::vector<int64_t> own;
    if (const json::Value* pids = params.get("own_pids")) {
        for (const json::Value& pid : pids->values) own.push_back(pid.i);
    }
    std::lock_guard<std::mutex> hold(g_acting);
    std::shared_ptr<Request> request = this_request();
    if (!request->open) return answered_before();
    // After a press or a key the field it opens takes the keyboard a little later.
    while (step.kind == "text" && GetTickCount64() - g_opened < kFieldMs && request->open) {
        static const std::set<std::string> kFields = {"AXTextField", "AXTextArea", "AXComboBox", "AXWebArea"};
        if (const HWND front = GetForegroundWindow()) {
            const uia::Focus focus = uia::read_focus(win32::owner_pid(front), false, true);
            if (focus.roles[0].type != json::Type::Str || kFields.count(focus.roles[0].s)) break;
        }
        Sleep(20);
    }
    if (!input_desktop()) return no_desktop();
    std::optional<Snapped> snapped;
    const bool typed = step.points.empty();
    Hand hand(*request);
    {
        Beneath beneath(step.kind == "move" ? std::vector<POINT>() : step.points, own, hand);
        const HWND taker = typed ? GetForegroundWindow() : win32::root_at(step.points[0]);
        if (taker && elevated(win32::owner_pid(taker))) return elevated_target();
        if (step.kind == "click") snapped = aim(step.points[0]);
        // The middle may lie under another window than the one checked.
        if (snapped && win32::root_at(snapped->at) != taker) snapped.reset();
        if (snapped) step.points[0] = snapped->at;
        if (!commit(*request)) return answered_before();
        action_out();
        hand.step(step);
        if (step.kind != "text") g_opened = GetTickCount64();
    }
    if (hand.cut()) return failure("cancelled", "the step was cancelled; what it held down was let go");
    if (hand.refused()) return failure("action_refused", "Windows did not take all of the input");
    return success(json::object({
        {"at", json::number(hand.at())},
        {"snapped", snapped ? json::object({{"x", json::integer(snapped->at.x)}, {"y", json::integer(snapped->at.y)},
                                            {"role", json::str(snapped->role)},
                                            {"label", snapped->label.empty() ? json::null() : json::str(snapped->label)}})
                            : json::null()},
    }));
}

void control_rest() {
    for (const ULONGLONG until = GetTickCount64() + kRestMs; !g_acting.try_lock() && GetTickCount64() < until;) Sleep(10);
}
