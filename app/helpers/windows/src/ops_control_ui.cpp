// control.observe, control.act and control.read: observe, act on and read back one window of another
// app through UI Automation, as the Mac helper's Control.swift does, without the grants, the blacklist and the
// redaction, which the main process does. An observation is the window's tree (tree.h) with a line number for each
// element; act and read name the element by it. Snapshots live in this process only. Every UIA call runs on uia.cpp's
// thread; no password control is listed, read or written, and no key or text goes to one. click, right_click,
// double_click, scroll and drag are SendInput at points of the window, which must be in front and uncovered there; key
// and typed text are SendInput to the window in front; select and insert_text go by UIA's text and value patterns.
#define _CRT_RAND_S
#include <stdlib.h>

#include "uia.h"
#include "tree.h"

#include <algorithm>
#include <atomic>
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
// The waits for the UIA thread: the walk leaves control.observe's 5000 ms room for the image; act (with kFrontMs) and
// read stay inside their 3000 ms (after the 250 ms gap) and 2000 ms.
constexpr DWORD kObserveMs = 2500, kActMs = 1500, kReadMs = 1500;
// Between a Chromium process's first read and the one observe answers.
constexpr DWORD kSettleMs = 1000;
constexpr auto kActionGap = std::chrono::milliseconds(limits::control_act_gap_ms);
constexpr int kOwnerDepth = 32;  // ancestors searched for an element's window
// How long an action waits for its window to come to the front and uncovered, as on macOS, and for the keyboard focus
// to land on the element it was given to.
constexpr DWORD kFrontMs = 1000, kFocusMs = 200;
constexpr DWORD kTypeMarginMs = 200;  // left of act's time when typing stops, for the key then going out
constexpr UINT kSendMs = 500;  // each message to a combo box's edit, inside act's kActMs
constexpr int64_t kScrollLimit = 600;  // |delta_y| in pixels, as on macOS
// Pixels a wheel line scrolls, as Chromium and Edge scroll a page; a notch (120) scrolls the user's wheel-scroll lines.
constexpr double kLinePixels = 100.0 / 3.0;
constexpr DWORD kDragMs = limits::control_act_drag_ms;  // from a drag's down to its up
constexpr int kDragSteps = limits::control_act_drag_steps;

Outcome stale() { return failure("stale_snapshot", "no live snapshot has that id; observe again"); }
Outcome target_changed() { return failure("target_changed", "the window moved, changed or closed since the snapshot"); }
// retryable only when no action can have gone out.
Outcome late(bool retryable) {
    return failure("timeout", "the app did not answer UI Automation in time", retryable);
}

// The window an observation was made of; compared again before every act and read.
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

// The window as windows.list shows it now: on screen, of pid and a normal (layer 0) window; false otherwise.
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
    json::Value v = json::object();
    v.set("pid", json::integer(t.pid));
    v.set("app_id", json::str(t.app_id));
    v.set("window_id", win32::handle_id(t.hwnd));
    v.set("bounds", win32::rect(t.bounds));
    v.set("launched_at", json::number(t.launched_at));
    return v;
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

// The observations act and read name: each lives the lifetime it was taken with, at most 16 are kept, and any action
// ends all of them. Ids carry a prefix drawn per process, so an id of an earlier helper is stale here.
class Snapshots {
public:
    Snapshots() {
        unsigned int word = 0;
        if (rand_s(&word) != 0) word = GetTickCount() ^ GetCurrentProcessId();
        do {
            prefix_.insert(prefix_.begin(), "0123456789abcdefghijklmnopqrstuvwxyz"[word % 36]);
            word /= 36;
        } while (word);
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

    // The lines of snapshot id when it is of target's window and observed with include_text as text, ended or not.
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
            auto ended = std::make_shared<Snapshot>();
            ended->target = k.second->target;
            ended->lines = k.second->lines;
            ended->text = k.second->text;
            ended->at = k.second->at;
            ended->lifetime = k.second->lifetime;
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

// One action at a time. Streaming actions are paced by a fresh readback.
std::mutex g_acting;
std::atomic<int64_t> g_last_action{0};  // steady_clock nanoseconds; 0 before the first action

int64_t steady_now() {
    return std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now().time_since_epoch())
        .count();
}

// An action goes out: every snapshot ends and the next action waits kActionGap.
void action_out() {
    ++g_actions;
    snapshots().invalidate();
    g_last_action = steady_now();
}

// UIA thread only: uia.cpp's properties, and those act adds.
IUIAutomationCacheRequest* g_cache = nullptr;

IUIAutomationCacheRequest* control_cache(IUIAutomation* automation) {
    if (g_cache) return g_cache;
    IUIAutomationCacheRequest* base = uia::cache_request(automation);
    if (!base || FAILED(base->Clone(&g_cache))) return g_cache = nullptr;
    for (PROPERTYID id :
         {UIA_IsEnabledPropertyId, UIA_IsInvokePatternAvailablePropertyId, UIA_IsTogglePatternAvailablePropertyId,
          UIA_IsExpandCollapsePatternAvailablePropertyId, UIA_ExpandCollapseExpandCollapseStatePropertyId,
          UIA_IsSelectionItemPatternAvailablePropertyId, UIA_NativeWindowHandlePropertyId}) {
        g_cache->AddProperty(id);
    }
    return g_cache;
}

// What one observation read of the window.
struct Observed {
    std::vector<tree::Line> lines;
    json::Value elements = json::array();
    std::map<std::string, ComPtr<IUIAutomationElement>> refs;  // by element_id
    json::Value focused, pointer, selected;
    uia::Selection selection;
    bool truncated = false;
    bool sensitive = false, populated_document = false;
};

// The element_id of item's line, or of its nearest ancestor's that has one; null for none.
json::Value line_id(size_t item, const tree::Items& items, const tree::Walked& walked) {
    for (; item != tree::kNone; item = items.items[item].parent) {
        if (walked.line_of[item] != tree::kNone) return json::str(std::to_string(walked.line_of[item]));
    }
    return json::null();
}

// The window's tree as tree::walk reads it, with the text controls' values with text, the element under the pointer and
// the focused element's selection. A cancel of request ends it early; its answer is dropped.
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
        json::Value entry = json::object();
        entry.set("element_id", json::str(element_id));
        entry.set("role", json::str(item.node.role));
        entry.set("native_role", json::str(uia::native_role(item.type)));
        entry.set("enabled", json::boolean(!item.node.disabled));
        json::Value actions = json::array();
        if (item.press) actions.push(json::str("AXPress"));
        entry.set("actions", std::move(actions));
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
        Reads after;
        after.pid = target.pid;
        json::Value chosen = uia::selected_text(automation, read.focus.Get(), uia::info(read.focus.Get()), after,
                                                selection_range ? &out.selection : nullptr);
        if (chosen.type == json::Type::Str) out.selected = json::str(uia::first_scalars(chosen.s, kSelectedScalars));
    }
    out.lines = std::move(lines.lines);
    out.truncated = lines.truncated || read.skipped;
    out.sensitive = items.secure || out.truncated;
    if (!out.sensitive && text && read.focused != tree::kNone) {
        for (const auto& item : items.items) {
            if (item.type == UIA_DocumentControlTypeId && item.has_bounds && !item.children.empty()) {
                out.populated_document = true;
                break;
            }
        }
    }
    return success(json::object());
}

// Chromium (browsers and Electron apps) builds its whole UIA tree only once a client reads it: true for a process's
// first observation of a window of Chromium's class. A populated, stable document can finish early.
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

// look on the UIA thread within kObserveMs.
Outcome look_in_time(const Target& target, bool text, const std::shared_ptr<Request>& request, Observed& out,
                     bool selection_range = false) {
    auto observed = std::make_shared<Observed>();
    auto looked = std::make_shared<Outcome>();
    if (!uia::call(kObserveMs, target.pid, [=](IUIAutomation* automation) {
            *looked = look(automation, target, text, *request, *observed, selection_range);
        })) {
        return uia::timeout();
    }
    if (looked->ok) out = std::move(*observed);
    return *looked;
}

// The element's top-level window is window: the root of the first window handle at it or above it.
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

// The element made again from its native window handle when it has one: a Win32 control's provider keeps the
// IsPassword it read when it was made, one made now reads it as it is. False when that fails.
bool remake(IUIAutomation* automation, ComPtr<IUIAutomationElement>& element, Reads& reads) {
    UIA_HWND handle = nullptr;
    ComPtr<IUIAutomationElement> remade;
    if (FAILED(element->get_CachedNativeWindowHandle(&handle)) || !handle) return true;
    IUIAutomationCacheRequest* cache = control_cache(automation);
    if (!cache || !reads.ok(automation->ElementFromHandleBuildCache(static_cast<HWND>(handle), cache, &remade)) ||
        !remade) {
        return false;
    }
    element = remade;
    return true;
}

// The snapshot's element after the checks act and read share, as on macOS: the window has not moved or changed, the
// element still exists in it, and it is no password control; null with why otherwise.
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
    IUIAutomationCacheRequest* cache = control_cache(automation);
    ComPtr<IUIAutomationElement> fresh;
    if (!cache) {
        why = failure("internal", "cannot make a UIA cache request");
        return nullptr;
    }
    if (!reads.ok(found->second->BuildUpdatedCache(cache, &fresh)) || !fresh) {
        why = reads.timed_out ? late(true) : failure("element_gone", "the element no longer exists");
        return nullptr;
    }
    if (!remake(automation, fresh, reads)) {
        why = reads.timed_out ? late(true) : failure("element_gone", "the element no longer exists");
        return nullptr;
    }
    if (!in_window(automation, fresh.Get(), snapshot.target.hwnd, reads)) {
        why = reads.timed_out ? late(true) : failure("target_changed", "the element left the snapshot's window");
        return nullptr;
    }
    if (uia::info(fresh.Get()).secure) {
        why = failure("secure_element", "the element is a password control");
        return nullptr;
    }
    return fresh;
}

Outcome effect(const char* name) { return success(uia::result_with("effect", json::str(name))); }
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

// The mandatory integrity level (a SECURITY_MANDATORY_*_RID) of process's token; 0 when it cannot be read.
DWORD integrity(HANDLE process) {
    HANDLE token = nullptr;
    if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return 0;
    DWORD size = 0, level = 0;
    GetTokenInformation(token, TokenIntegrityLevel, nullptr, 0, &size);
    std::vector<BYTE> label(size);
    if (size && GetTokenInformation(token, TokenIntegrityLevel, label.data(), size, &size)) {
        PSID sid = reinterpret_cast<TOKEN_MANDATORY_LABEL*>(label.data())->Label.Sid;
        level = *GetSidSubAuthority(sid, *GetSidSubAuthorityCount(sid) - 1);
    }
    CloseHandle(token);
    return level;
}

// pid runs above this helper's integrity level, or at one it cannot read: UIPI drops SendInput to it without a word.
bool elevated(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    DWORD theirs = process ? integrity(process) : 0;
    if (process) CloseHandle(process);
    return theirs == 0 || theirs > integrity(GetCurrentProcess());
}

// The foreground window is the target's window, or a part of it.
bool in_front(const Target& target) {
    HWND front = GetForegroundWindow();
    return front && GetAncestor(front, GA_ROOT) == target.hwnd;
}

bool holds_focus(IUIAutomation* automation, IUIAutomationElement* element, Reads& reads,
                 ComPtr<IUIAutomationElement>& focus);

// The edit of element when it is a Win32 editable combo box (CBS_DROPDOWN, as a WinForms ComboBox is too), else null.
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

// set_value and type on a Win32 editable combo box: its owner learns of a new text from the box's edit notifications,
// which a SetValue on the box does not send, so the text replaces the whole of the edit's (EM_SETSEL, EM_REPLACESEL) as
// typing would. As on macOS the box must hold the keyboard focus, given by SetFocus, in the window in front.
Outcome combo_on(IUIAutomation* automation, const Snapshot& snapshot, IUIAutomationElement* element, HWND edit,
                 IUIAutomationValuePattern* pattern, const std::wstring& text, Reads& reads, Request& request) {
    if (!in_front(snapshot.target)) return not_in_front();
    if (!request.open) return answered_before();
    ComPtr<IUIAutomationElement> landed;
    if (!reads.ok(element->SetFocus()) || !holds_focus(automation, element, reads, landed)) {
        // The Mac helper's words: the model reads the same refusal from both.
        return reads.timed_out ? late(true)
                               : failure("action_refused", "the combo box takes a value only with the keyboard focus, "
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
    BSTR back = nullptr;
    bool same = reads.ok(pattern->get_CurrentValue(&back)) && uia::take_wide(back) == text;
    return effect(same ? "confirmed" : "unverifiable");
}

// press is the element's tree::press_pattern: Invoke, Toggle, Expand or Collapse (whichever changes its state), or
// Select; unverifiable. set_value and type are ValuePattern.SetValue (combo_on for a Win32 editable combo box),
// confirmed when the value reads back the same. Once the action is out a UIA timeout leaves it unverifiable.
Outcome act_on(IUIAutomation* automation, const Snapshot& snapshot, const std::string& id, bool press,
               const std::wstring& text, Request& request) {
    Reads reads;
    reads.pid = snapshot.target.pid;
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
        if (!found) {
            return reads.timed_out ? late(true) : failure("action_refused", "the element has no pattern to press");
        }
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
        return reads.timed_out ? late(true) : failure("action_refused", "the element's ValuePattern cannot be set");
    }
    if (HWND edit = combo_edit(element.Get(), i)) {
        return combo_on(automation, snapshot, element.Get(), edit, pattern.Get(), text, reads, request);
    }
    BSTR value = SysAllocStringLen(text.data(), static_cast<UINT>(text.size()));
    if (!value) return failure("internal", "out of memory");
    if (!commit(request)) {
        SysFreeString(value);
        return answered_before();
    }
    action_out();
    HRESULT hr = pattern->SetValue(value);
    SysFreeString(value);
    if (!reads.ok(hr)) {
        return reads.timed_out ? effect("unverifiable")
                               : failure("action_refused", "the element did not take the text");
    }
    BSTR back = nullptr;
    bool same = reads.ok(pattern->get_CurrentValue(&back)) && uia::take_wide(back) == text;
    return effect(same ? "confirmed" : "unverifiable");
}

// The element's current value and title, compared by the main process (desktop_verify).
Outcome read_on(IUIAutomation* automation, const Snapshot& snapshot, const std::string& id) {
    Reads reads;
    reads.pid = snapshot.target.pid;
    Outcome why;
    ComPtr<IUIAutomationElement> element = checked(automation, snapshot, id, reads, why);
    if (!element) return why;
    Info i = uia::info(element.Get());
    bool is_text = i.type == UIA_TextControlTypeId;
    json::Value value = json::null();
    if (is_text) {
        value = json::str(win32::utf8(i.name));
    } else if (i.type != UIA_DocumentControlTypeId || uia::reads_selection(automation, element.Get(), i, reads)) {
        // The text of a Document that holds a password control holds that control's.
        value = uia::value_text(element.Get(), i, uia::kMaxTextUnits, reads);
    }
    // A check box's, switch's or radio button's value is its state, as its line shows it.
    ComPtr<IUIAutomationCacheRequest> states = tree::cache_request(automation, false, TreeScope_Element);
    ComPtr<IUIAutomationElement> stated;
    if (value.type == json::Type::Null && !reads.timed_out && states &&
        reads.ok(element->BuildUpdatedCache(states.Get(), &stated)) && stated) {
        std::string state = tree::state(stated.Get(), i.type);
        if (!state.empty()) value = json::str(state);
    }
    if (reads.timed_out) return late(true);
    json::Value result = json::object();
    result.set("value", std::move(value));
    result.set("title", is_text ? json::null() : json::str(win32::utf8(i.name)));
    return success(std::move(result));
}

// (x, y) of the window, from its top left, as a screen pixel; false when it lies outside the window.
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

// The wheel turn (120 a notch) that scrolls `pixels` at the user's wheel-scroll lines; page scrolling or none counts as
// Windows' default of 3 lines.
LONG wheel_turn(int64_t pixels) {
    UINT lines = 0;
    if (!SystemParametersInfoW(SPI_GETWHEELSCROLLLINES, 0, &lines, 0) || lines == 0 || lines == WHEEL_PAGESCROLL) lines = 3;
    return static_cast<LONG>(std::lround(static_cast<double>(pixels) * WHEEL_DELTA / (lines * kLinePixels)));
}

// control.act's actions at a point of the window.
enum class Pointer { click, right_click, double_click, scroll, drag };

// An absolute move to p, aimed at the middle of its pixel of desk (the virtual screen).
INPUT move_to(POINT p, const RECT& desk) {
    int64_t width = std::max<int64_t>(1, desk.right - desk.left), height = std::max<int64_t>(1, desk.bottom - desk.top);
    LONG dx = static_cast<LONG>(((p.x - desk.left) * 65536LL + 32768) / width);
    LONG dy = static_cast<LONG>(((p.y - desk.top) * 65536LL + 32768) / height);
    return mouse_input(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, dx, dy);
}

// A move to at[0], then the primary button's down and up (swapped: the right one is primary) for a click, twice for a
// double click, the secondary's for a right click, or a wheel turn of delta_y pixels (positive up), clamped, for a
// scroll; for a drag the primary's down there, kDragSteps moves along the line to at[1] and its up there.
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
        LONG turn = wheel_turn(std::max(-kScrollLimit, std::min(kScrollLimit, delta_y)));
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

// A key's virtual key and whether it is an extended key; the modifiers are keys too.
struct KeyCode {
    WORD vk;
    bool extended;
};

// ops.json's key names and cmd, ctrl, alt and shift. Windows has no cmd key: cmd is the Windows key, which
// ops.json's refused_keys refuses.
const std::map<std::string, KeyCode>& key_codes() {
    static const std::map<std::string, KeyCode> table = [] {
        std::map<std::string, KeyCode> codes = {
            {"return", {VK_RETURN, false}}, {"escape", {VK_ESCAPE, false}}, {"tab", {VK_TAB, false}},
            {"space", {VK_SPACE, false}}, {"backspace", {VK_BACK, false}}, {"delete", {VK_DELETE, true}},
            {"up", {VK_UP, true}}, {"down", {VK_DOWN, true}}, {"left", {VK_LEFT, true}}, {"right", {VK_RIGHT, true}},
            {"home", {VK_HOME, true}}, {"end", {VK_END, true}}, {"pageup", {VK_PRIOR, true}},
            {"pagedown", {VK_NEXT, true}}, {"cmd", {VK_LWIN, true}}, {"ctrl", {VK_CONTROL, false}},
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

// The entry of ops.json's refused_keys that refuses key with modifiers: its modifiers are all among them and its key,
// when it names one, is key; nullptr when none does.
const char* refusal(const std::string& key, const std::vector<std::string>& modifiers) {
    for (const char* entry : c12_generated::refused_keys()) {
        std::string combo(entry);
        bool all = true;
        for (size_t from = 0; all;) {
            size_t plus = combo.find('+', from);
            std::string part = combo.substr(from, plus == std::string::npos ? std::string::npos : plus - from);
            all = is_modifier(part) ? std::find(modifiers.begin(), modifiers.end(), part) != modifiers.end()
                                    : part == key;
            if (plus == std::string::npos) break;
            from = plus + 1;
        }
        if (all) return entry;
    }
    return nullptr;
}

// A modifier key the user holds that modifiers does not name: SendInput's input combines with the keyboard's state, which
// the Mac helper's events, of a private event source, do not.
bool held_modifier(const std::vector<std::string>& modifiers) {
    static const std::pair<const char*, int> kHeld[] = {
        {"cmd", VK_LWIN}, {"cmd", VK_RWIN}, {"ctrl", VK_CONTROL}, {"alt", VK_MENU}, {"shift", VK_SHIFT}};
    for (const auto& held : kHeld) {
        if (std::find(modifiers.begin(), modifiers.end(), held.first) == modifiers.end() &&
            (GetAsyncKeyState(held.second) & 0x8000)) {
            return true;
        }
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

// The modifiers down, the key down and up, the modifiers up; false for a name key_codes lacks.
bool key_records(const std::string& key, const std::vector<std::string>& modifiers, std::vector<INPUT>& records) {
    const std::map<std::string, KeyCode>& codes = key_codes();
    auto record = [&](const std::string& name, bool up) {
        auto found = codes.find(name);
        if (found == codes.end()) return false;
        KeyCode code = found->second;
        records.push_back(key_input(code.vk, static_cast<WORD>(MapVirtualKeyW(code.vk, MAPVK_VK_TO_VSC)),
                                    (code.extended ? KEYEVENTF_EXTENDEDKEY : 0) | (up ? KEYEVENTF_KEYUP : 0)));
        return true;
    };
    for (const std::string& name : modifiers) {
        if (!record(name, false)) return false;
    }
    if (!record(key, false) || !record(key, true)) return false;
    for (auto name = modifiers.rbegin(); name != modifiers.rend(); ++name) record(*name, true);
    return true;
}

// Each UTF-16 unit of text down and up as KEYEVENTF_UNICODE, which types it whatever the keyboard layout, one group
// each; a line break (CR LF, CR or LF) is a group of its own, the Enter key's down and up. keyboard_on types no text
// that holds one.
std::vector<std::vector<INPUT>> text_units(const std::wstring& text) {
    std::vector<std::vector<INPUT>> units;
    WORD enter = static_cast<WORD>(MapVirtualKeyW(VK_RETURN, MAPVK_VK_TO_VSC));
    for (size_t k = 0; k < text.size(); ++k) {
        WORD unit = static_cast<WORD>(text[k]);
        if (unit == L'\r' || unit == L'\n') {
            if (unit == L'\r' && k + 1 < text.size() && text[k + 1] == L'\n') ++k;
            units.push_back({key_input(VK_RETURN, enter, 0), key_input(VK_RETURN, enter, KEYEVENTF_KEYUP)});
        } else {
            units.push_back({key_input(0, unit, KEYEVENTF_UNICODE), key_input(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)});
        }
    }
    return units;
}

// The keyboard layout of the foreground window's thread.
HKL front_layout() { return GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), nullptr)); }

// AC_HELPER_INPUT_RECORD's value as milliseconds: the replay's typed groups are recorded that far apart, so that it can
// change the keyboard layout between two of them.
DWORD record_gap() {
    wchar_t value[16] = {};
    return GetEnvironmentVariableW(L"AC_HELPER_INPUT_RECORD", value, 16) ? std::wcstoul(value, nullptr, 10) : 0;
}

// key's combo with modifiers is the push-to-talk combo or a hot key another program holds (the shell's own global
// shortcuts), which Windows hands to that hot key's owner instead of the window in front; nullptr when neither.
const char* own_shortcut(const std::string& key, const std::vector<std::string>& modifiers) {
    auto found = key_codes().find(key);
    if (found == key_codes().end()) return nullptr;
    auto has = [&](const char* name) { return std::find(modifiers.begin(), modifiers.end(), name) != modifiers.end(); };
    if (ptt_is(found->second.vk, has("ctrl"), has("alt"), has("shift"))) return "the push-to-talk combo";
    // Alone only F1 to F11 are asked after: the check takes the key from the user for a moment, and Windows holds F12 for
    // debuggers without taking it from programs.
    const WORD vk = found->second.vk;
    if (modifiers.empty() && !(vk >= VK_F1 && vk <= VK_F11)) return nullptr;
    // Registered and at once given back: a combo another program holds is refused.
    UINT mods = MOD_NOREPEAT | (has("ctrl") ? MOD_CONTROL : 0) | (has("alt") ? MOD_ALT : 0) |
                (has("shift") ? MOD_SHIFT : 0) | (has("cmd") ? MOD_WIN : 0);
    constexpr int kProbeId = 2;
    if (RegisterHotKey(nullptr, kProbeId, mods, found->second.vk)) {
        UnregisterHotKey(nullptr, kProbeId);
        return nullptr;
    }
    return GetLastError() == ERROR_HOTKEY_ALREADY_REGISTERED ? "a global hot key" : nullptr;
}

// The number of records that went out, gap_ms apart when it is not 0, up to the first k at which intact(k), when given,
// is false. Under AC_HELPER_INPUT_RECORD, the replay's switch so that no test sends input into the host's session, each
// record goes to stderr instead and none is sent.
UINT send_input(std::vector<INPUT>& records, DWORD pid, DWORD gap_ms = 0,
                const std::function<bool(size_t)>& intact = nullptr) {
    bool record = GetEnvironmentVariableW(L"AC_HELPER_INPUT_RECORD", nullptr, 0) != 0;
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

// nullopt once the target's window is in front and the top-level window at each of at is it: at once when both hold,
// else once bring_front has made them hold, within kFrontMs (Windows names the new foreground window a moment before it
// is over the windows that covered it); else why the action does not go, answered_before once request is.
std::optional<Outcome> forward(const Request& request, const Target& target, const std::vector<POINT>& at) {
    auto ready = [&] {
        for (POINT p : at) {
            HWND hit = WindowFromPoint(p);
            if (!hit || GetAncestor(hit, GA_ROOT) != target.hwnd) return false;
        }
        return in_front(target);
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

// The wheel turned at p reaches the window there, which is the target's: at once where Windows routes the wheel to the
// window under the pointer (SPI_GETMOUSEWHEELROUTING), else once the keyboard focus is in it, moved there by UIA's
// SetFocus within kFocusMs. The focus moves only once request has committed, which committed then says.
bool wheel_reaches(IUIAutomation* automation, const Target& target, POINT p, Reads& reads, Request& request,
                   bool& committed) {
    UINT routing = MOUSEWHEEL_ROUTING_FOCUS;
    SystemParametersInfoW(SPI_GETMOUSEWHEELROUTING, 0, &routing, 0);
    HWND hit = WindowFromPoint(p);
    if (!hit || GetAncestor(hit, GA_ROOT) != target.hwnd) return false;
    if (routing == MOUSEWHEEL_ROUTING_MOUSE_POS) return true;
    // The wheel goes to the focus, then up its parents.
    auto focused = [hit] {
        GUITHREADINFO info{};
        info.cbSize = sizeof info;
        return hit && GetGUIThreadInfo(GetWindowThreadProcessId(hit, nullptr), &info) && info.hwndFocus &&
               (info.hwndFocus == hit || IsChild(hit, info.hwndFocus));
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

// A pointer action at the points (x, y) of the snapshot's window (one, or a drag's two), as on macOS: the window has
// not moved or changed, each point is in it, it is in front, and at each point the top-level window is the
// snapshot's and the element no password control. The input goes to whatever is at the point, so its effect is
// unverifiable.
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
    Reads reads;
    reads.pid = target.pid;
    IUIAutomationCacheRequest* cache = control_cache(automation);
    if (!cache) return failure("internal", "cannot make a UIA cache request");
    for (POINT p : at) {
        HWND hit = WindowFromPoint(p);
        if (!hit || GetAncestor(hit, GA_ROOT) != target.hwnd) return occluded();
        ComPtr<IUIAutomationElement> element;
        if (!reads.ok(automation->ElementFromPointBuildCache(p, cache, &element)) || !element) {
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
        HWND hit = WindowFromPoint(at[0]);
        if (!in_front(target) || !hit || GetAncestor(hit, GA_ROOT) != target.hwnd) {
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
        // Before record k the pointer is where record k - 1 left it (input_records' steps) and the window in front:
        // otherwise the user has taken the pointer or another window the front, and the drag stops.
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

// start and length in Unicode scalars of text as a UTF-16 offset and count; false past its end.
bool units(const std::wstring& text, int64_t start, int64_t length, size_t& offset, size_t& count) {
    size_t at = 0;
    auto advance = [&](int64_t scalars) {
        for (; scalars > 0; --scalars) {
            if (at >= text.size()) return false;
            at += IS_HIGH_SURROGATE(text[at]) && at + 1 < text.size() ? 2 : 1;
        }
        return true;
    };
    if (start < 0 || length < 0 || !advance(start)) return false;
    offset = at;
    if (!advance(length)) return false;
    count = at - offset;
    return true;
}

// The range of document's text (whole, its text) count UTF-16 units long from offset, moved there by
// TextUnit_Character; null when UIA refuses it or places it elsewhere: a provider's character may be more than one unit
// (a surrogate pair).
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

// select: the element's TextPattern range of start and length, or of the first occurrence of text, selected;
// confirmed when the selection reads back at that offset and length, as that text. An element without a TextPattern is
// unsupported_action; no drag stands in for it.
Outcome select_on(IUIAutomation* automation, const Snapshot& snapshot, const std::string& id, bool by_text,
                  const std::wstring& text, int64_t start, int64_t length, Request& request) {
    Reads reads;
    reads.pid = snapshot.target.pid;
    Outcome why;
    ComPtr<IUIAutomationElement> element = checked(automation, snapshot, id, reads, why);
    if (!element) return why;
    ComPtr<IUIAutomationTextPattern> pattern = uia::text_pattern(element.Get(), reads);
    ComPtr<IUIAutomationTextRange> document;
    BSTR whole = nullptr;
    if (!pattern || !reads.ok(pattern->get_DocumentRange(&document)) || !document ||
        !reads.ok(document->GetText(-1, &whole))) {
        return reads.timed_out ? late(true) : failure("unsupported_action", "the element has no text to select in");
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
    if (!range) {
        return reads.timed_out ? late(true) : failure("unsupported_action", "the element's text has no such range");
    }
    if (!commit(request)) return answered_before();
    action_out();
    if (!reads.ok(range->Select())) {
        return reads.timed_out ? effect("unverifiable")
                               : failure("action_refused", "the element did not take the selection");
    }
    uia::Selection read;
    json::Value chosen = uia::selected_text(automation, element.Get(), uia::info(element.Get()), reads, &read);
    std::string want = win32::utf8(doc.substr(offset, count));
    bool same = !reads.timed_out && read.start == static_cast<int>(offset) && read.length == static_cast<int>(count) &&
                (want.empty() || (chosen.type == json::Type::Str && chosen.s == want));
    return effect(same ? "confirmed" : "unverifiable");
}

// insert_text by UIA: true, with out, when element has an editable ValuePattern and a TextPattern whose text is its
// value: the value with text in place of the selection goes in by SetValue and the caret after text, confirmed when the
// value reads back so; false to type the text instead.
bool splice(IUIAutomationElement* element, const std::wstring& text, Reads& reads, Request& request, Outcome& out) {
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
        return false;
    }
    BSTR again = nullptr;
    if (!reads.ok(value->get_CurrentValue(&again)) || uia::take_wide(again) != all) {
        out = reads.timed_out ? late(true) : target_changed();
        return true;
    }
    std::wstring next = lead + text + all.substr(lead.size() + picked.size());
    BSTR written = SysAllocStringLen(next.data(), static_cast<UINT>(next.size()));
    if (!written) {
        out = failure("internal", "out of memory");
        return true;
    }
    if (!commit(request)) {
        SysFreeString(written);
        out = answered_before();
        return true;
    }
    action_out();
    HRESULT hr = value->SetValue(written);
    SysFreeString(written);
    if (!reads.ok(hr)) {
        out = reads.timed_out ? effect("unverifiable") : failure("action_refused", "the element did not take the text");
        return true;
    }
    ComPtr<IUIAutomationTextRange> fresh, caret;
    bool placed = false;
    if (reads.ok(pattern->get_DocumentRange(&fresh)) && fresh) {
        caret = range_at(fresh.Get(), next, lead.size() + text.size(), 0, reads);
        if (caret) placed = reads.ok(caret->Select());
    }
    BSTR back = nullptr;
    bool same = reads.ok(value->get_CurrentValue(&back)) && uia::take_wide(back) == next && placed;
    out = effect(same ? "confirmed" : "unverifiable");
    return true;
}

// The keyboard focus after the checks a key or typed text needs: null when no control has it, else a control of
// target's window that is no password control; false with why otherwise.
bool focus_in(IUIAutomation* automation, const Target& target, Reads& reads, ComPtr<IUIAutomationElement>& focus,
              Outcome& why) {
    IUIAutomationCacheRequest* cache = control_cache(automation);
    if (!cache) {
        why = failure("internal", "cannot make a UIA cache request");
        return false;
    }
    if (!reads.ok(automation->GetFocusedElementBuildCache(cache, &focus))) {
        why = reads.timed_out ? late(true) : failure("foreground_required", "no control has the keyboard focus");
        return false;
    }
    if (!focus || uia::is_desktop(automation, focus.Get())) {
        focus.Reset();
        return true;
    }
    if (!remake(automation, focus, reads)) {
        why = reads.timed_out ? late(true) : failure("foreground_required", "no control has the keyboard focus");
        return false;
    }
    Info i = uia::info(focus.Get());
    if (i.secure) {
        why = failure("secure_element", "the keyboard focus is on a password control");
        return false;
    }
    if (i.pid != target.pid || !in_window(automation, focus.Get(), target.hwnd, reads)) {
        why = reads.timed_out ? late(true) : failure("foreground_required", "the keyboard focus is in another window");
        return false;
    }
    return true;
}

// The keyboard focus, which focus is then, is element or inside it, within kFocusMs: a provider may move the focus a
// moment after SetFocus.
bool holds_focus(IUIAutomation* automation, IUIAutomationElement* element, Reads& reads,
                 ComPtr<IUIAutomationElement>& focus) {
    IUIAutomationCacheRequest* cache = control_cache(automation);
    ComPtr<IUIAutomationTreeWalker> walker;
    if (!cache || FAILED(automation->get_ControlViewWalker(&walker))) return false;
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

// The control holds an input method's composition, as UIA's TextEditPattern shows it; ImmGetContext answers no
// other process's window.
bool composing(IUIAutomationElement* control, Reads& reads) {
    ComPtr<IUIAutomationTextEditPattern> edit;
    ComPtr<IUIAutomationTextRange> composition;
    return control && reads.ok(control->GetCurrentPatternAs(UIA_TextEditPatternId, IID_PPV_ARGS(&edit))) && edit &&
           reads.ok(edit->GetActiveComposition(&composition)) && composition;
}

// key, and insert_text: the text goes in by splice into the element (or the focused control) when it can, else, as
// key, by SendInput to the snapshot's window, which must be in front, its focus first moved to the element by SetFocus;
// text with a line break goes in only by splice. The focus must be in that window and no password control. Typing stops at
// the tick until, before act gives the work up: nothing could stop it after that.
Outcome keyboard_on(IUIAutomation* automation, const Snapshot& snapshot, const std::string& id, bool key,
                    const std::string& name, const std::vector<std::string>& modifiers, const std::wstring& text,
                    ULONGLONG until, Request& request) {
    const Target& target = snapshot.target;
    Reads reads;
    reads.pid = target.pid;
    Outcome why;
    ComPtr<IUIAutomationElement> element;
    if (!id.empty()) {
        element = checked(automation, snapshot, id, reads, why);
        if (!element) return why;
    } else {
        Target now;
        if (!find_target(target.pid, target.hwnd, now) || !(now == target)) return target_changed();
    }
    Outcome spliced;
    if (!key && element && splice(element.Get(), text, reads, request, spliced)) return spliced;
    if (!input_desktop()) return no_desktop();
    if (elevated(target.pid)) return elevated_target();
    // Before the focus is read: UIA's focus is the foreground window's, and the app in front may answer no UIA call.
    if (!in_front(target)) return not_in_front();
    ComPtr<IUIAutomationElement> focus;
    if (!focus_in(automation, target, reads, focus, why)) return why;
    if (!key && !element) {
        if (!focus) return failure("element_required", "insert_text needs an element_id or a focused control");
        if (splice(focus.Get(), text, reads, request, spliced)) return spliced;
    }
    // Typed, a line break would be an Enter key, which may send or submit what is typed so far.
    if (!key && text.find_first_of(L"\r\n") != std::wstring::npos) {
        return failure("action_refused", "multi-line text goes in only as the field's value");
    }
    if (reads.timed_out) return late(true);
    std::vector<INPUT> records;
    if (key && !key_records(name, modifiers, records)) return failure("internal", "the key has no virtual key");
    ComPtr<IUIAutomationElement> landed = focus;
    if (element) {
        if (!request.open) return answered_before();
        if (!reads.ok(element->SetFocus()) || !holds_focus(automation, element.Get(), reads, landed) ||
            !remake(automation, landed, reads)) {
            return reads.timed_out ? late(true)
                                   : failure("action_refused", "the element did not take the keyboard focus");
        }
        // SetFocus may hand the focus on to a control inside element, which no check has seen yet.
        if (uia::info(landed.Get()).secure) {
            return failure("secure_element", "the keyboard focus is on a password control");
        }
    }
    if (held_modifier(key ? modifiers : std::vector<std::string>())) {
        return failure("action_refused", "a modifier key held down would change the keys; let go of it first", true);
    }
    if (!key && composing(landed.Get(), reads)) {
        return failure("composition_active", "finish choosing text in the input method first");
    }
    if (reads.timed_out) return late(true);
    if (!in_front(target)) return not_in_front();
    if (!commit(request)) return answered_before();
    action_out();
    if (key) {
        if (send_input(records, target.pid) != records.size()) {
            return failure("action_refused", "Windows did not take all of the input");
        }
        return effect("unverifiable");
    }
    // Group by group, so that a keyboard layout the user switches to, another window brought to the front, the focus
    // leaving the control or a cancel meanwhile stops the rest.
    std::vector<std::vector<INPUT>> units = text_units(text);
    HKL layout = front_layout();
    DWORD gap = record_gap();
    for (size_t k = 0; k < units.size(); ++k) {
        if (k > 0 && gap) Sleep(gap);
        if (k > 0 && request.stop) {
            return failure("cancelled", "typing stopped at a cancel; " + std::to_string(k) + " of " +
                                            std::to_string(units.size()) + " keys went out");
        }
        if (k > 0 && (GetTickCount64() >= until || !request.open)) {
            return failure("timeout", "typing stopped at the time limit; " + std::to_string(k) + " of " +
                                          std::to_string(units.size()) + " keys went out");
        }
        if (k > 0 && front_layout() != layout) {
            return failure("layout_changed", "the keyboard layout of the window in front changed while typing; " +
                                                 std::to_string(k) + " of " + std::to_string(units.size()) +
                                                 " keys went out");
        }
        if (k > 0 && !in_front(target)) {
            return failure("target_changed", "the window left the front while typing; " + std::to_string(k) + " of " +
                                                 std::to_string(units.size()) + " keys went out");
        }
        ComPtr<IUIAutomationElement> now;
        BOOL same = FALSE;
        if (k > 0 && (!reads.ok(automation->GetFocusedElement(&now)) || !now ||
                      FAILED(automation->CompareElements(now.Get(), landed.Get(), &same)) || !same)) {
            return failure("target_changed", "the keyboard focus left the control while typing; " + std::to_string(k) +
                                                 " of " + std::to_string(units.size()) + " keys went out");
        }
        if (send_input(units[k], target.pid) != units[k].size()) {
            return failure("action_refused", "Windows did not take all of the input");
        }
    }
    return effect("unverifiable");
}

}  // namespace

// Why a look must not go on now: ax_timeout while the foreground window answers no message (its focus read would hold up
// the UIA thread); secure_input while the focus is in a password control or cannot be read, as with no foreground
// window. Empty when the focus is readable and no password control.
namespace {
std::optional<Outcome> focus_refusal() {
    HWND front = GetForegroundWindow();
    if (front && !uia::answers(front)) return uia::timeout();
    if (!front || focus_blocked(win32::owner_pid(front), false).value_or(true)) {
        return failure("secure_input", "secure event input is on");
    }
    return std::nullopt;
}
}  // namespace

// No 2 s back-off after a timeout (uia::skipped) here: an observation is asked for when it is needed. The focus is
// checked at the start, after a first look's wait and after the picture, as on macOS.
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
    json::Value result = json::object();
    result.set("target", target_json(target));
    result.set("tree", json::str(std::move(joined)));
    result.set("mode", json::str(diffed ? "diff" : "full"));
    result.set("lines", json::integer(static_cast<int64_t>(observed.lines.size())));
    result.set("truncated", json::boolean(observed.truncated));
    result.set("image_sensitive", json::boolean(observed.sensitive));
    if (win32::flag(params, "selection_range")) {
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
    // The main process drops an image the walk cannot vouch for, so none is taken, nor one of a window Windows keeps out of
    // captures.
    if (image && !observed.sensitive && !win32::capture_protected(hwnd)) {
        json::Value shot = json::object();
        shot.set("window_id", *params.get("window_id"));
        shot.set("max_bytes", json::integer(kImageBytes));
        Outcome captured = capture_window(shot);
        if (!captured.ok) {
            return captured.code == "capture_failed" ? failure("internal", captured.message, captured.retryable)
                                                     : captured;
        }
        // A secure desktop (UAC, the lock screen) or a password control may have taken input while the capture ran.
        if (!input_desktop()) {
            return failure("secure_input", "a secure desktop took input while the window was captured");
        }
        if (std::optional<Outcome> refused = focus_refusal()) return *refused;
        result.set("image", *captured.result.get("image"));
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

// press, set_value, type and select act on an element of the snapshot; click, right_click, double_click, scroll and
// drag at points of its window; key and insert_text on the keyboard focus, or the element when one is named.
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
        std::vector<std::string> sorted = modifiers;
        std::sort(sorted.begin(), sorted.end());
        if (std::adjacent_find(sorted.begin(), sorted.end()) != sorted.end()) {
            return failure("invalid_key", "key names a modifier twice");
        }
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
        if (action == "select") {
            bool by_text = text != nullptr, by_range = start || length;
            if (by_text == by_range || (by_text ? text->s.empty() : !(start && length))) {
                return failure("invalid_range", "select needs a non-empty text, or start and length");
            }
        } else if (!press && (!text || text->s.size() > kMaxTextBytes)) {
            return failure("invalid_text",
                           action + " needs a text of at most " + std::to_string(kMaxTextBytes) + " bytes");
        }
    }
    std::lock_guard<std::mutex> hold(g_acting);
    // The wait comes before the checks, so that the action goes out on what they saw.
    int64_t last = g_last_action;
    int64_t wait = last ? last + std::chrono::nanoseconds(kActionGap).count() - steady_now() : 0;
    if (wait > 0 && !win32::flag(params, "streaming")) std::this_thread::sleep_for(std::chrono::nanoseconds(wait));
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
    if (win32::flag(params, "streaming")) {
        work = [=](IUIAutomation* automation) {
            if (!in_front(snapshot->target)) { *out = target_changed(); return; }
            Reads reads;
            reads.pid = snapshot->target.pid;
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
    // These refusals come before anything went out; with the window brought to the front the action is tried again.
    // On the caller's thread: the wait holds no UIA call up.
    if (!out->ok && !win32::flag(params, "streaming") &&
        (out->code == "foreground_required" || out->code == "occluded_target")) {
        std::vector<POINT> at;
        for (const auto& point : points) {
            POINT p{};
            if (screen_point(snapshot->target.bounds, point.first, point.second, p)) at.push_back(p);
        }
        if (std::optional<Outcome> refused = forward(*request, snapshot->target, at)) return *refused;
        ULONGLONG spent = GetTickCount64() - started;
        DWORD left = spent < kActMs + kFrontMs ? static_cast<DWORD>(kActMs + kFrontMs - spent) : 0;
        if (!left) return late(true);
        *until = GetTickCount64() + left - std::min(left, kTypeMarginMs);
        if (!uia::call(left, snapshot->target.pid, work)) return late(false);
    }
    return *out;
}

Outcome control_read(const json::Value& params) {
    std::shared_ptr<Snapshot> snapshot = snapshots().find(params.get("snapshot_id")->s);
    if (!snapshot) return stale();
    if (!uia::available()) return failure("internal", "UI Automation could not start");
    std::string id = params.get("element_id")->s;
    auto out = std::make_shared<Outcome>();
    if (!uia::call(kReadMs, snapshot->target.pid, [=](IUIAutomation* automation) {
            *out = read_on(automation, *snapshot, id);
        })) {
        return late(true);
    }
    return *out;
}
