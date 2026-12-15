// control.observe, control.act and control.read: observe, act on and read back one window of another
// app through UI Automation, as the Mac helper's Control.swift does, without the grants, the blacklist and the
// redaction, which the main process does. An observation is the window's tree (tree.h) with a line number for each
// element; act and read name the element by it. Snapshots live in this process only. Every UIA call runs on uia.cpp's
// thread; no password control is listed, read or written. click and scroll are SendInput at a point of the window,
// which must be in front and uncovered there.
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
// The window's lines whole, then with the middle of runs of over 30 siblings left out, then of over 12.
constexpr tree::Cut kCuts[] = {tree::Cut(), {30, 20, 5}, {12, 8, 2}};
constexpr size_t kMaxTextBytes = limits::control_act_text_bytes;
constexpr int64_t kImageBytes = limits::control_observe_image_bytes;
constexpr ULONGLONG kLifetimeMs = limits::control_observe_snapshot_lifetime_ms;
constexpr size_t kKept = limits::control_observe_snapshots_kept;
constexpr ULONGLONG kWalkMs = limits::control_observe_walk_ms;  // after it the values are not asked for
// After it no more of a window's subtrees read one at a time (look) are asked for.
constexpr ULONGLONG kSplitMs = 1500;
// The waits for the UIA thread: the walk leaves control.observe's 5000 ms room for the image; act and read stay inside
// their 3000 ms (after the 250 ms gap) and 2000 ms.
constexpr DWORD kObserveMs = 2500, kActMs = 1500, kReadMs = 1500;
// Between a Chromium process's first read and the one observe answers.
constexpr DWORD kSettleMs = 1000;
constexpr auto kActionGap = std::chrono::milliseconds(limits::control_act_gap_ms);
constexpr int kOwnerDepth = 32;  // ancestors searched for an element's window or line
constexpr int64_t kScrollLimit = 600;  // |delta_y| in pixels, as on macOS
// Pixels a wheel line scrolls, as Chromium and Edge scroll a page; a notch (120) scrolls the user's wheel-scroll lines.
constexpr double kLinePixels = 100.0 / 3.0;

std::wstring wide(const std::string& text) {
    if (text.empty()) return {};
    int count = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
    std::wstring out(static_cast<size_t>(count > 0 ? count : 0), L'\0');
    if (count > 0) MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), count);
    return out;
}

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
    v.set("bounds", uia::rect(t.bounds));
    v.set("launched_at", json::number(t.launched_at));
    return v;
}

struct Snapshot {
    Target target;
    std::map<std::string, ComPtr<IUIAutomationElement>> elements;  // by element_id
    std::vector<tree::Line> lines;
    ULONGLONG at = 0;
    bool ended = false;  // an action ended it: it has no elements, its lines stay for a diff
};

// The observations act and read name: each lives 15 s, at most 16 are kept, and any action ends all of them. Ids carry
// a prefix drawn per process, so an id of an earlier helper is stale here.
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

    std::string add(std::shared_ptr<Snapshot> snapshot) {
        std::lock_guard<std::mutex> hold(lock_);
        for (auto k = kept_.begin(); k != kept_.end();) {
            k = snapshot->at - k->second->at >= kLifetimeMs ? kept_.erase(k) : std::next(k);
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
        if (found == kept_.end() || found->second->ended || GetTickCount64() - found->second->at >= kLifetimeMs) {
            return nullptr;
        }
        return found->second;
    }

    // The lines of snapshot id when it is of target's window, ended or not.
    std::optional<std::vector<tree::Line>> lines(const std::string& id, const Target& target) {
        std::lock_guard<std::mutex> hold(lock_);
        auto found = kept_.find(id);
        if (found == kept_.end() || GetTickCount64() - found->second->at >= kLifetimeMs ||
            found->second->target.pid != target.pid || found->second->target.hwnd != target.hwnd) {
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
            ended->at = k.second->at;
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

// One action at a time, at least kActionGap apart.
std::mutex g_acting;
std::atomic<int64_t> g_last_action{0};  // steady_clock nanoseconds; 0 before the first action

int64_t steady_now() {
    return std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now().time_since_epoch())
        .count();
}

// An action goes out: every snapshot ends and the next action waits kActionGap.
void action_out() {
    snapshots().invalidate();
    g_last_action = steady_now();
}

// UIA thread only: uia.cpp's properties, and those act adds.
IUIAutomationCacheRequest* g_cache = nullptr;

IUIAutomationCacheRequest* control_cache(IUIAutomation* automation) {
    if (g_cache || FAILED(automation->CreateCacheRequest(&g_cache))) return g_cache;
    for (PROPERTYID id :
         {UIA_ControlTypePropertyId, UIA_BoundingRectanglePropertyId, UIA_IsPasswordPropertyId,
          UIA_IsOffscreenPropertyId, UIA_ProcessIdPropertyId, UIA_NamePropertyId, UIA_HelpTextPropertyId,
          UIA_ClassNamePropertyId, UIA_IsValuePatternAvailablePropertyId, UIA_ValueIsReadOnlyPropertyId,
          UIA_WindowIsModalPropertyId, UIA_IsEnabledPropertyId, UIA_IsInvokePatternAvailablePropertyId,
          UIA_IsTogglePatternAvailablePropertyId, UIA_IsExpandCollapsePatternAvailablePropertyId,
          UIA_ExpandCollapseExpandCollapseStatePropertyId, UIA_IsSelectionItemPatternAvailablePropertyId,
          UIA_NativeWindowHandlePropertyId}) {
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
    bool truncated = false;
};

// The item whose line is element's or its nearest ancestor's; kNone when none of them is in items.
size_t item_of(IUIAutomation* automation, ComPtr<IUIAutomationElement> element, const tree::Items& items,
               IUIAutomationCacheRequest* cache, Reads& reads) {
    ComPtr<IUIAutomationTreeWalker> walker;
    if (!element || FAILED(automation->get_ControlViewWalker(&walker))) return tree::kNone;
    for (int depth = 0; element && depth < kOwnerDepth; ++depth) {
        auto found = items.keys.find(tree::key(element.Get()));
        if (found != items.keys.end()) return found->second;
        ComPtr<IUIAutomationElement> parent;
        if (!reads.ok(walker->GetParentElementBuildCache(element.Get(), cache, &parent))) return tree::kNone;
        element = parent;
    }
    return tree::kNone;
}

// The element_id of item's line, or of its nearest ancestor's that has one; null for none.
json::Value line_id(size_t item, const tree::Items& items, const tree::Walked& walked) {
    for (; item != tree::kNone; item = items.items[item].parent) {
        if (walked.line_of[item] != tree::kNone) return json::str(std::to_string(walked.line_of[item]));
    }
    return json::null();
}

// The window's tree from one subtree cache request (and one more for the text controls' values, with text), the
// focused element, the element under the pointer when the window is what is under it, and the focused element's
// selection. A cancel of request ends it early; its answer is dropped.
Outcome look(IUIAutomation* automation, const Target& target, bool text, const Request& request, Observed& out) {
    ULONGLONG started = GetTickCount64();
    ComPtr<IUIAutomationCacheRequest> whole = tree::cache_request(automation, true, TreeScope_Subtree);
    ComPtr<IUIAutomationCacheRequest> one = tree::cache_request(automation, true, TreeScope_Element);
    if (!whole || !one) return failure("internal", "cannot make a UIA cache request");
    Reads reads;
    reads.pid = target.pid;
    ComPtr<IUIAutomationElement> root;
    std::vector<ComPtr<IUIAutomationElement>> parts;
    bool split = false, skipped = false;
    if (!reads.ok(automation->ElementFromHandleBuildCache(target.hwnd, whole.Get(), &root)) || !root) {
        if (!reads.timed_out) return failure("window_gone", "UI Automation has no element of that window");
        // A subtree did not answer in time: the window's children are read one at a time, and those that do not
        // answer are left out.
        ComPtr<IUIAutomationCacheRequest> shallow =
            tree::cache_request(automation, true, static_cast<TreeScope>(TreeScope_Element | TreeScope_Children));
        Reads again;
        again.pid = target.pid;
        if (!shallow || !again.ok(automation->ElementFromHandleBuildCache(target.hwnd, shallow.Get(), &root)) ||
            !root) {
            return again.timed_out ? uia::timeout()
                                   : failure("window_gone", "UI Automation has no element of that window");
        }
        split = true;
        for (const auto& child : tree::children(root.Get())) {
            if (GetTickCount64() - started >= kSplitMs || !request.open) {
                skipped = true;
                break;
            }
            Reads part;
            part.pid = target.pid;
            ComPtr<IUIAutomationElement> full;
            if (part.ok(child->BuildUpdatedCache(whole.Get(), &full)) && full) {
                parts.push_back(full);
            } else {
                skipped = skipped || part.timed_out;
            }
        }
    }
    if (!request.open) return failure("cancelled", "the request was answered before the window was read");
    std::map<std::string, std::string> values;
    bool unread = false;
    for (const auto& from : split ? parts : std::vector<ComPtr<IUIAutomationElement>>{root}) {
        if (!text || !tree::has_text_controls(from.Get())) continue;
        Reads read;
        read.pid = target.pid;
        if (GetTickCount64() - started > kWalkMs || !tree::read_values(automation, from.Get(), read, values)) {
            unread = true;
        }
    }
    Reads after;
    after.pid = target.pid;
    ComPtr<IUIAutomationElement> focus, hit;
    if (!after.ok(automation->GetFocusedElementBuildCache(one.Get(), &focus))) focus.Reset();
    POINT p{};
    if (GetCursorPos(&p) && PtInRect(&target.bounds, p)) {
        HWND under = WindowFromPoint(p);
        if (under && GetAncestor(under, GA_ROOT) == target.hwnd &&
            !after.ok(automation->ElementFromPointBuildCache(p, one.Get(), &hit))) {
            hit.Reset();
        }
    }
    tree::Rules rules;
    rules.observe = true;
    rules.window = target.bounds;
    if (focus) rules.focused = tree::key(focus.Get());
    tree::Items items = tree::gather(root.Get(), values, rules, split ? &parts : nullptr);
    size_t focused = item_of(automation, focus, items, one.Get(), after);
    size_t pointed = item_of(automation, hit, items, one.Get(), after);
    // What stays in a run of siblings left out: what holds the focus or the pointer, and what is selected.
    std::vector<bool> pinned(items.items.size(), false);
    for (size_t at : {focused, pointed}) {
        for (; at != tree::kNone && !pinned[at]; at = items.items[at].parent) pinned[at] = true;
    }
    for (size_t k = 0; k < items.items.size(); ++k) pinned[k] = pinned[k] || items.items[k].chosen;
    tree::Text shown;
    shown.names = text;
    shown.title_scalars = kTitleScalars;
    shown.value_scalars = kValueScalars;
    tree::Walked walked;
    for (const tree::Cut& cut : kCuts) {
        walked = tree::render(items, shown, kMaxLines, kMaxScalars, cut, pinned);
        if (!walked.truncated) break;
    }
    for (size_t id = 0; id < walked.items.size(); ++id) {
        const tree::Item& item = items.items[walked.items[id]];
        std::string element_id = std::to_string(id);
        out.refs[element_id] = item.element;
        if (!item.has_bounds && !item.press) continue;
        json::Value entry = json::object();
        entry.set("element_id", json::str(element_id));
        entry.set("role", json::str(uia::role(item.type)));
        entry.set("native_role", json::str(uia::native_role(item.type)));
        entry.set("enabled", json::boolean(!item.node.disabled));
        json::Value actions = json::array();
        if (item.press) actions.push(json::str("AXPress"));
        entry.set("actions", std::move(actions));
        if (item.has_bounds) {
            RECT r = item.bounds;
            OffsetRect(&r, -target.bounds.left, -target.bounds.top);
            entry.set("bounds", uia::rect(r));
        }
        out.elements.push(std::move(entry));
    }
    out.focused = line_id(focused, items, walked);
    out.pointer = line_id(pointed, items, walked);
    if (text && focus && out.focused.type == json::Type::Str) {
        json::Value chosen = uia::selected_text(focus.Get(), uia::info(focus.Get()), after);
        if (chosen.type == json::Type::Str) out.selected = json::str(uia::first_scalars(chosen.s, kSelectedScalars));
    }
    out.lines = std::move(walked.lines);
    out.truncated = walked.truncated || skipped || unread;
    return success(json::object());
}

// Chromium (browsers and Electron apps) builds its whole UIA tree only once a client reads it: true for a process's
// first observation of a window of Chromium's class, which reads again after kSettleMs.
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

// look on the UIA thread within kObserveMs.
Outcome look_in_time(const Target& target, bool text, const std::shared_ptr<Request>& request, Observed& out) {
    auto observed = std::make_shared<Observed>();
    auto looked = std::make_shared<Outcome>();
    if (!uia::call(kObserveMs, target.pid, [=](IUIAutomation* automation) {
            *looked = look(automation, target, text, *request, *observed);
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
    // A Win32 control's provider keeps the IsPassword it read when it was made; one made now reads it as it is.
    UIA_HWND handle = nullptr;
    ComPtr<IUIAutomationElement> remade;
    if (SUCCEEDED(fresh->get_CachedNativeWindowHandle(&handle)) && handle) {
        if (!reads.ok(automation->ElementFromHandleBuildCache(static_cast<HWND>(handle), cache, &remade)) || !remade) {
            why = reads.timed_out ? late(true) : failure("element_gone", "the element no longer exists");
            return nullptr;
        }
        fresh = remade;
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

// press is the element's tree::press_pattern: Invoke, Toggle, Expand or Collapse (whichever changes its state), or
// Select; unverifiable. set_value and type are ValuePattern.SetValue, confirmed when the value reads back the same.
// Once the action is out a UIA timeout leaves it unverifiable.
Outcome act_on(IUIAutomation* automation, const Snapshot& snapshot, const std::string& id, bool press,
               const std::wstring& text, Request& request) {
    Reads reads;
    reads.pid = snapshot.target.pid;
    Outcome why;
    ComPtr<IUIAutomationElement> element = checked(automation, snapshot, id, reads, why);
    if (!element) return why;
    if (press) {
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
    if (!uia::info(element.Get()).editable_value ||
        !reads.ok(element->GetCurrentPatternAs(UIA_ValuePatternId, IID_PPV_ARGS(&pattern))) || !pattern) {
        return reads.timed_out ? late(true) : failure("action_refused", "the element's ValuePattern cannot be set");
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
    json::Value value =
        is_text ? json::str(uia::utf8(i.name)) : uia::value_text(element.Get(), i, uia::kMaxTextUnits, reads);
    if (reads.timed_out) return late(true);
    json::Value result = json::object();
    result.set("value", std::move(value));
    result.set("title", is_text ? json::null() : json::str(uia::utf8(i.name)));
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

// An absolute move to p, aimed at the middle of its pixel of desk (the virtual screen), then the primary button's
// down and up (swapped: the right one is primary) for a click, or a wheel turn of delta_y pixels (positive up),
// clamped, for a scroll.
std::vector<INPUT> input_records(bool click, POINT p, const RECT& desk, bool swapped, int64_t delta_y) {
    int64_t width = std::max<int64_t>(1, desk.right - desk.left), height = std::max<int64_t>(1, desk.bottom - desk.top);
    LONG dx = static_cast<LONG>(((p.x - desk.left) * 65536LL + 32768) / width);
    LONG dy = static_cast<LONG>(((p.y - desk.top) * 65536LL + 32768) / height);
    std::vector<INPUT> records = {
        mouse_input(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, dx, dy)};
    if (click) {
        records.push_back(mouse_input(swapped ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN));
        records.push_back(mouse_input(swapped ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP));
    } else {
        LONG turn = wheel_turn(std::max(-kScrollLimit, std::min(kScrollLimit, delta_y)));
        records.push_back(mouse_input(MOUSEEVENTF_WHEEL, 0, 0, static_cast<DWORD>(turn)));
    }
    return records;
}

// The number of records that went out. Under AC_HELPER_INPUT_RECORD, the replay's switch so that no test sends input
// into the host's session, each record goes to stderr instead and none is sent.
UINT send_input(std::vector<INPUT>& records, DWORD pid) {
    if (GetEnvironmentVariableW(L"AC_HELPER_INPUT_RECORD", nullptr, 0) == 0) {
        return SendInput(static_cast<UINT>(records.size()), records.data(), static_cast<int>(sizeof(INPUT)));
    }
    for (const INPUT& in : records) {
        std::fprintf(stderr, "ac-helper: recorded input flags=0x%lx dx=%ld dy=%ld data=%ld extra=0x%llx pid=%lu\n",
                     in.mi.dwFlags, in.mi.dx, in.mi.dy, static_cast<LONG>(in.mi.mouseData),
                     static_cast<unsigned long long>(in.mi.dwExtraInfo), pid);
    }
    std::fflush(stderr);
    return static_cast<UINT>(records.size());
}

Outcome occluded() { return failure("occluded_target", "another window or element is at that point"); }

// click or scroll at (x, y) of the snapshot's window, as on macOS: the window has not moved or changed, the point is
// in it, its app is in front, and the top-level window at the point is the snapshot's and the element there no
// password control. The input goes to whatever is at the point, so its effect is unverifiable.
Outcome input_on(IUIAutomation* automation, const Snapshot& snapshot, bool click, double x, double y, int64_t delta_y,
                 Request& request) {
    const Target& target = snapshot.target;
    Target now;
    if (!find_target(target.pid, target.hwnd, now) || !(now == target)) return target_changed();
    POINT p{};
    if (!screen_point(target.bounds, x, y, p)) return failure("invalid_point", "the point is outside the window");
    HWND front = GetForegroundWindow();
    if (!front || win32::owner_pid(front) != target.pid) {
        return failure("foreground_required", "the target app is not the front app");
    }
    HWND hit = WindowFromPoint(p);
    if (!hit || GetAncestor(hit, GA_ROOT) != target.hwnd) return occluded();
    Reads reads;
    reads.pid = target.pid;
    IUIAutomationCacheRequest* cache = control_cache(automation);
    if (!cache) return failure("internal", "cannot make a UIA cache request");
    ComPtr<IUIAutomationElement> element;
    if (!reads.ok(automation->ElementFromPointBuildCache(p, cache, &element)) || !element) {
        return reads.timed_out ? late(true) : occluded();
    }
    Info i = uia::info(element.Get());
    if (i.secure || i.pid != target.pid) return occluded();
    RECT desk{GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), 0, 0};
    desk.right = desk.left + GetSystemMetrics(SM_CXVIRTUALSCREEN);
    desk.bottom = desk.top + GetSystemMetrics(SM_CYVIRTUALSCREEN);
    std::vector<INPUT> records = input_records(click, p, desk, GetSystemMetrics(SM_SWAPBUTTON) != 0, delta_y);
    if (!commit(request)) return answered_before();
    action_out();
    if (send_input(records, target.pid) != records.size()) {
        return failure("action_refused", "Windows did not take all of the input");
    }
    return effect("unverifiable");
}

}  // namespace

// No 2 s back-off after a timeout (uia::skipped) here: an observation is asked for when it is needed.
Outcome control_observe(const json::Value& params) {
    int64_t asked = params.get("pid")->i;
    DWORD pid = asked > static_cast<int64_t>(MAXDWORD) ? 0 : static_cast<DWORD>(asked);
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(params.get("window_id")->i));
    Target target;
    if (!pid || !find_target(pid, hwnd, target)) {
        return failure("window_gone", "that process has no such window on screen");
    }
    if (!uia::available()) return failure("internal", "UI Automation could not start");
    bool text = win32::flag(params, "include_text"), image = win32::flag(params, "include_image");
    std::shared_ptr<Request> request = this_request();
    Observed observed;
    if (first_chromium_look(target)) {
        Outcome first = look_in_time(target, text, request, observed);
        if (!first.ok) return first;
        for (DWORD waited = 0; waited < kSettleMs && request->open; waited += 50) Sleep(50);
        if (!request->open) return failure("cancelled", "the request was answered before the window was read again");
    }
    Outcome looked = look_in_time(target, text, request, observed);
    if (!looked.ok) return looked;
    std::optional<std::vector<tree::Line>> old;
    if (const json::Value* previous = params.get("previous")) old = snapshots().lines(previous->s, target);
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
    result.set("elements", std::move(observed.elements));
    result.set("focused", std::move(observed.focused));
    result.set("selected_text", std::move(observed.selected));
    result.set("pointer", std::move(observed.pointer));
    if (image) {
        json::Value shot = json::object();
        shot.set("window_id", *params.get("window_id"));
        shot.set("max_bytes", json::integer(kImageBytes));
        Outcome captured = capture_window(shot);
        if (!captured.ok) {
            return captured.code == "capture_failed" ? failure("internal", captured.message, captured.retryable)
                                                     : captured;
        }
        result.set("image", *captured.result.get("image"));
    }
    auto snapshot = std::make_shared<Snapshot>();
    snapshot->target = target;
    snapshot->elements = std::move(observed.refs);
    snapshot->lines = std::move(observed.lines);
    snapshot->at = GetTickCount64();
    result.set("snapshot_id", json::str(snapshots().add(std::move(snapshot))));
    return success(std::move(result));
}

// press, set_value and type act on an element of the snapshot, click and scroll at a point of its window.
Outcome control_act(const json::Value& params) {
    const std::string& action = params.get("action")->s;
    bool pointer = action == "click" || action == "scroll";
    const json::Value *element_id = params.get("element_id"), *text = params.get("text");
    const json::Value *x = params.get("x"), *y = params.get("y"), *delta_y = params.get("delta_y");
    bool press = action == "press";
    if (pointer) {
        if (!x || !y || !std::isfinite(x->n) || !std::isfinite(y->n)) {
            return failure("invalid_point", action + " needs x and y in the window");
        }
        if (action == "scroll" && !delta_y) return failure("invalid_scroll", "scroll needs an integer delta_y");
    } else {
        if (!element_id) return failure("element_required", action + " needs an element_id from the snapshot");
        if (!press && (!text || text->s.size() > kMaxTextBytes)) {
            return failure("invalid_text",
                           action + " needs a text of at most " + std::to_string(kMaxTextBytes) + " bytes");
        }
    }
    std::lock_guard<std::mutex> hold(g_acting);
    // The wait comes before the checks, so that the action goes out on what they saw.
    int64_t last = g_last_action;
    int64_t wait = last ? last + std::chrono::nanoseconds(kActionGap).count() - steady_now() : 0;
    if (wait > 0) std::this_thread::sleep_for(std::chrono::nanoseconds(wait));
    std::shared_ptr<Snapshot> snapshot = snapshots().find(params.get("snapshot_id")->s);
    if (!snapshot) return stale();
    if (!uia::available()) return failure("internal", "UI Automation could not start");
    auto out = std::make_shared<Outcome>();
    std::shared_ptr<Request> request = this_request();
    std::function<void(IUIAutomation*)> work;
    if (pointer) {
        bool click = action == "click";
        double at_x = x->n, at_y = y->n;
        int64_t turn = delta_y ? delta_y->i : 0;
        work = [=](IUIAutomation* automation) {
            *out = input_on(automation, *snapshot, click, at_x, at_y, turn, *request);
        };
    } else {
        std::string id = element_id->s;
        std::wstring value = press ? std::wstring() : wide(text->s);
        work = [=](IUIAutomation* automation) { *out = act_on(automation, *snapshot, id, press, value, *request); };
    }
    if (!uia::call(kActMs, snapshot->target.pid, work)) return late(false);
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
