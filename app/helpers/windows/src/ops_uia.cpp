// ax.dialog_buttons, ax.overlays, ax.hit_chain, ax.window_text, ax.window_tree and browser.front_tab.
#include "uia.h"
#include "browser_private.h"
#include "tree.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cwchar>
#include <deque>
#include <initializer_list>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace {

using uia::ComPtr;
using uia::elements;
using uia::condition;
using uia::Info;
using uia::make_cache;
using uia::Reads;

namespace limits = c12_generated::limits;

RECT rect_param(const json::Value& r) {
    double x = r.get("x")->n, y = r.get("y")->n;
    return {std::lround(x), std::lround(y), std::lround(x + r.get("width")->n), std::lround(y + r.get("height")->n)};
}

bool on_screen(IUIAutomationElement* element, RECT& bounds) {
    Info i = uia::info(element);
    bounds = i.bounds;
    return i.has_bounds && !i.offscreen;
}

IUIAutomationCacheRequest* hit_cache(IUIAutomation* automation) {
    static const auto cache = make_cache(
        automation, {UIA_ControlTypePropertyId, UIA_BoundingRectanglePropertyId, UIA_IsPasswordPropertyId,
                     UIA_IsOffscreenPropertyId, UIA_WindowIsModalPropertyId});
    return cache.Get();
}

// ---- ax.dialog_buttons, ax.overlays

// Of the front window when it is modal or a Win32 dialog, else of a modal one inside it.
Outcome dialog_read(IUIAutomation* automation, DWORD pid) {
    Reads reads{pid};
    static const auto window_cache = make_cache(automation, {UIA_WindowIsModalPropertyId, UIA_ClassNamePropertyId});
    static const auto button_cache = make_cache(
        automation, {UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId}, AutomationElementMode_None);
    static const uia::Condition modal =
        uia::all_of(automation, {uia::of_type(automation, UIA_WindowControlTypeId),
                                 condition(automation, UIA_WindowIsModalPropertyId, true)});
    static const uia::Condition choices =
        uia::all_of(automation, {uia::of_type(automation, UIA_ButtonControlTypeId),
                                 uia::any_of(automation, {condition(automation, UIA_AutomationIdPropertyId, L"1"),
                                                          condition(automation, UIA_AutomationIdPropertyId, L"2"),
                                                          condition(automation, UIA_AutomationIdPropertyId, L"6"),
                                                          condition(automation, UIA_AutomationIdPropertyId, L"7")})});
    HWND hwnd = uia::front_window(pid);
    ComPtr<IUIAutomationElement> window, owner;
    if (hwnd && reads.ok(automation->ElementFromHandleBuildCache(hwnd, window_cache.Get(), &window)) && window) {
        Info i = uia::info(window.Get());
        if (i.modal || i.class_name == L"#32770") owner = window;
        else reads.ok(window->FindFirst(TreeScope_Children, modal.Get(), &owner));
    }
    json::Value buttons = json::array();
    ComPtr<IUIAutomationElementArray> found;
    if (owner && reads.ok(owner->FindAllBuildCache(TreeScope_Descendants, choices.Get(), button_cache.Get(), &found))) {
        std::map<std::wstring, std::optional<RECT>> by_id;
        for (const auto& element : elements(found.Get())) {
            Info i = uia::info(element.Get());
            by_id.emplace(uia::cached_wide(element.Get(), UIA_AutomationIdPropertyId).value_or(L""),
                          i.has_bounds ? std::optional<RECT>(i.bounds) : std::nullopt);
        }
        for (auto [id, instead] : {std::pair(L"1", L"6"), std::pair(L"2", L"7")}) {
            auto button = by_id.count(id) ? by_id.find(id) : by_id.find(instead);
            if (button != by_id.end() && button->second) buttons.push(win32::rect(*button->second));
        }
    }
    if (reads.timed_out) return uia::timeout();
    return success(json::object({{"buttons", std::move(buttons)}}));
}

constexpr ULONGLONG kOverlaysSpareMs = 50;  // from the last call's timeout to the end of ax.overlays' wait

struct Overlay {
    HWND hwnd;
    bool input_host;
};

Outcome overlays_answer(json::Value banners, json::Value ime) {
    return success(json::object({{"banners", std::move(banners)}, {"ime", std::move(ime)}}));
}

// Each window is asked on its own, until deadline: what was found by then is the answer.
Outcome overlays_read(IUIAutomation* automation, const std::vector<Overlay>& windows, json::Value banners,
                      ULONGLONG deadline) {
    Reads reads;
    static const auto cache = make_cache(
        automation, {UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId, UIA_IsOffscreenPropertyId},
        AutomationElementMode_None);
    static const uia::Condition is_ime =
        uia::any_of(automation, {condition(automation, UIA_AutomationIdPropertyId, L"IME_Candidate_Window"),
                                 condition(automation, UIA_AutomationIdPropertyId, L"IME_Prediction_Window")});
    json::Value ime = json::array();
    auto add = [&](IUIAutomationElement* element) {
        RECT bounds{};
        if (on_screen(element, bounds)) ime.push(win32::rect(bounds));
    };
    for (const Overlay& w : windows) {
        ULONGLONG now = GetTickCount64();
        if (now >= deadline) break;
        uia::Patience patience(automation, deadline - now);
        ComPtr<IUIAutomationElement> window;
        ComPtr<IUIAutomationElementArray> found;
        if (!w.input_host) {
            if (!reads.ok(automation->ElementFromHandleBuildCache(w.hwnd, cache.Get(), &window)) || !window) continue;
            auto id = uia::cached_wide(window.Get(), UIA_AutomationIdPropertyId);
            if (id == L"IME_Candidate_Window" || id == L"IME_Prediction_Window") add(window.Get());
        } else if (reads.ok(automation->ElementFromHandle(w.hwnd, &window)) && window &&
                   reads.ok(window->FindAllBuildCache(TreeScope_Subtree, is_ime.Get(), cache.Get(), &found))) {
            for (const auto& element : elements(found.Get())) add(element.Get());
        }
    }
    return overlays_answer(std::move(banners), std::move(ime));
}

// ---- ax.hit_chain

// Without asking what is in front: the deepest child window at p, then the deepest control-view element there.
ComPtr<IUIAutomationElement> descend(IUIAutomation* automation, HWND hwnd, POINT p, Reads& reads) {
    HWND at = hwnd;
    for (int depth = 0; depth < 16; ++depth) {
        POINT inside = p;
        ScreenToClient(at, &inside);
        HWND child = ChildWindowFromPointEx(at, inside, CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT);
        if (!child || child == at) break;
        at = child;
    }
    IUIAutomationCacheRequest* cache = hit_cache(automation);
    uia::Condition control_view;
    ComPtr<IUIAutomationElement> element;
    if (!reads.ok(automation->ElementFromHandleBuildCache(at, cache, &element)) || !element ||
        FAILED(automation->get_ControlViewCondition(&control_view))) {
        return element;
    }
    for (int depth = 0; depth < 24; ++depth) {
        ComPtr<IUIAutomationElementArray> children;
        if (!reads.ok(element->FindAllBuildCache(TreeScope_Children, control_view.Get(), cache, &children))) break;
        const auto all = elements(children.Get());
        auto hit = std::find_if(all.begin(), all.end(), [p](const auto& child) {
            RECT bounds{};
            return on_screen(child.Get(), bounds) && PtInRect(&bounds, p);
        });
        if (hit == all.end()) break;
        element = *hit;
    }
    return element;
}

Outcome hit_read(IUIAutomation* automation, HWND hwnd, DWORD pid, POINT p) {
    Reads reads{pid};
    IUIAutomationCacheRequest* cache = hit_cache(automation);
    ComPtr<IUIAutomationTreeWalker> walker;
    ComPtr<IUIAutomationElement> element, root;
    if (win32::root_at(p) == hwnd) {
        reads.ok(automation->ElementFromPointBuildCache(p, cache, &element));
    } else {
        element = descend(automation, hwnd, p, reads);
    }
    json::Value chain = json::array();
    if (SUCCEEDED(automation->get_ControlViewWalker(&walker)) && SUCCEEDED(automation->GetRootElement(&root))) {
        for (int depth = 0; element && depth < 4; ++depth) {
            Info i = uia::info(element.Get());
            chain.push(json::object({
                {"role", json::str(uia::role(i.type))},
                {"native_role", json::str(uia::native_role(i.type))},
                {"subrole", uia::subrole(i)},
                {"frame", uia::frame(i)},
            }));
            ComPtr<IUIAutomationElement> parent;
            BOOL top = FALSE;
            if (depth == 3 || !reads.ok(walker->GetParentElementBuildCache(element.Get(), cache, &parent)) ||
                !parent || FAILED(automation->CompareElements(parent.Get(), root.Get(), &top)) || top) {
                break;
            }
            element = parent;
        }
    }
    if (reads.timed_out) return uia::timeout();
    return success(json::object({{"pid", json::integer(pid)}, {"chain", std::move(chain)}}));
}

// ---- ax.window_text

constexpr size_t kTextLines = limits::ax_window_text_max_lines, kWindowScalars = limits::ax_window_text_max_scalars,
                 kTextValueScalars = limits::ax_window_text_value_scalars,
                 kFocusedScalars = limits::ax_window_text_focused_max_scalars;

struct TextParams {
    DWORD pid = 0;
    bool focused_level = false;
    std::optional<RECT> bounds;
};

// UIA thread only.
int g_snapshots = 0;

// The one within 2 px of target, or of several (maximized ones) the foreground window.
HWND matching_window(DWORD pid, const RECT& target) {
    HWND found = nullptr, front = win32::front_root();
    int matches = 0;
    for (const win32::Window& w : win32::screen_windows()) {
        const RECT& b = w.bounds;
        if (w.pid == pid && std::abs(b.left - target.left) <= 2 && std::abs(b.top - target.top) <= 2 &&
            std::abs(b.right - target.right) <= 2 && std::abs(b.bottom - target.bottom) <= 2) {
            if (w.hwnd == front) return front;
            found = w.hwnd;
            ++matches;
        }
    }
    return matches == 1 ? found : nullptr;
}

Outcome unavailable() { return failure("ax_unavailable", "the app does not answer UI Automation reads of its window"); }

bool clips(const tree::Items& items, const tree::Walked& walked, size_t value_scalars) {
    for (size_t at : walked.items) {
        if (uia::scalars(items.items[at].node.value) > value_scalars) return true;
    }
    return false;
}

json::Value coverage(const char* scope, bool truncated, const std::vector<std::string>& reasons, size_t nodes,
                     size_t chars) {
    json::Value list = json::array();
    for (const std::string& reason : reasons) list.push(json::str(reason));
    return json::object({
        {"status", json::str(truncated ? "truncated" : "complete")},
        {"scope", json::str(scope)},
        {"reasons", std::move(list)},
        {"captured_nodes", json::integer(static_cast<int64_t>(nodes))},
        {"captured_chars", json::integer(static_cast<int64_t>(chars))},
    });
}

Outcome text_answer(bool matched, std::string text, json::Value nodes, json::Value covered) {
    return success(json::object({
        {"snapshot_id", json::str("s-" + std::to_string(++g_snapshots))},
        {"matched", json::boolean(matched)},
        {"text", json::str(std::move(text))},
        {"nodes", std::move(nodes)},
        {"coverage", std::move(covered)},
    }));
}

bool shows_unread(const tree::Items& items, const tree::Walked& lines, const std::set<std::string>& unread) {
    for (size_t at : lines.items) {
        if (unread.count(tree::key(items.items[at].element.Get()))) return true;
    }
    return false;
}

// The text is not redacted (the main process does).
Outcome text_read(IUIAutomation* automation, const TextParams& p, const Request& request) {
    const char* scope = p.focused_level ? "focused_control" : "visible_window";
    HWND hwnd = p.bounds ? matching_window(p.pid, *p.bounds) : uia::front_window(p.pid);
    if (!hwnd) return text_answer(false, "", json::array(), coverage(scope, false, {}, 0, 0));
    RECT window = win32::frame_rect(hwnd);
    size_t max_scalars = p.focused_level ? kFocusedScalars : kWindowScalars;
    Reads reads{p.pid};
    tree::Items items;
    ComPtr<IUIAutomationElement> focus;
    size_t focused = tree::kNone;
    bool skipped = false;
    std::set<std::string> unread;
    if (p.focused_level) {
        // The focused control is in this window only while the window has the foreground.
        ComPtr<IUIAutomationCacheRequest> one = tree::cache_request(automation, TreeScope_Element);
        if (!one) return failure("internal", "cannot make a UIA cache request");
        if (win32::front_root() == hwnd) {
            ComPtr<IUIAutomationElement> candidate;
            int owner = 0;
            if (reads.ok(automation->GetFocusedElementBuildCache(one.Get(), &candidate)) && candidate &&
                !uia::is_desktop(automation, candidate.Get()) && reads.ok(candidate->get_CurrentProcessId(&owner)) &&
                static_cast<DWORD>(owner) == p.pid) {
                focus = candidate;
            }
        }
        // A password control's inner text field gives no line, as the control itself does.
        if (focus && uia::secure_or_under(automation, focus.Get(), uia::info(focus.Get()), reads)) {
            focus.Reset();
            items.secure = true;
        }
        if (reads.timed_out) return uia::timeout();
        if (focus) {
            tree::Rules rules;
            rules.window = window;
            rules.focused = tree::key(focus.Get());
            const std::vector<ComPtr<IUIAutomationElement>> none;
            items = tree::gather(focus.Get(), {}, rules, &none);
        }
        if (!items.items.empty()) {
            items.items[0].node.value.clear();
            focused = 0;
        }
    } else {
        tree::Read read;
        Outcome walked = tree::walk(automation, hwnd, p.pid, window, true, false, request, read);
        if (!walked.ok) return walked.code == "window_gone" ? unavailable() : walked;
        items = std::move(read.items);
        focus = read.focus;
        skipped = read.skipped;
        unread = std::move(read.unread);
        auto own = focus ? items.keys.find(tree::key(focus.Get())) : items.keys.end();
        if (own != items.keys.end()) focused = own->second;
    }
    tree::Text shown;
    shown.value_scalars = kTextValueScalars;
    tree::Walked lines = tree::outline(items, shown, p.focused_level ? 1 : kTextLines, max_scalars, {focused});
    size_t focused_line = focused == tree::kNone ? tree::kNone : lines.line_of[focused];
    // A Document left unread (one holding a password control) keeps its selection too.
    json::Value selection = json::null();
    if (focused_line != tree::kNone && focus && !unread.count(tree::key(focus.Get()))) {
        if (uia::cached_bool(focus.Get(), UIA_IsTextPatternAvailablePropertyId) != false) {
            selection = uia::selected_text(automation, focus.Get(), uia::info(focus.Get()), reads);
        }
    }
    std::vector<std::string> parts;
    size_t used = 0;
    for (const tree::Line& line : lines.lines) {
        parts.push_back(line.text());
        used += uia::scalars(parts.back()) + 1;
    }
    bool cut = false;
    json::Value kept_selection = json::null();
    if (selection.type == json::Type::Str) {
        const std::string head = "selected text: ", flat = tree::flat(selection.s);
        used += uia::scalars(head);
        std::string kept = used < max_scalars ? uia::first_scalars(flat, max_scalars - used) : std::string();
        cut = kept.size() < flat.size();
        if (used < max_scalars) {
            parts.push_back(head + kept);
            kept_selection = json::str(uia::first_scalars(selection.s, max_scalars - used));
        }
    }
    std::string text;
    for (const std::string& part : parts) text += (text.empty() ? "" : "\n") + part;
    json::Value nodes = json::array();
    for (size_t id = 0; id < lines.items.size(); ++id) {
        const tree::Item& item = items.items[lines.items[id]];
        const tree::Node& n = item.node;
        const std::string& label = n.title.empty() ? n.description : n.title;
        nodes.push(json::object({
            {"id", json::integer(static_cast<int64_t>(id))},
            {"parent", json::integer(item.parent == tree::kNone ? -1 : static_cast<int64_t>(lines.line_of[item.parent]))},
            {"role", json::str(n.role)},
            {"native_role", json::str(uia::native_role(item.type))},
            {"label", label.empty() ? json::null() : json::str(label)},
            {"value", n.value.empty() ? json::null() : json::str(uia::first_scalars(n.value, kTextValueScalars))},
            {"selection", id == focused_line ? kept_selection : json::null()},
            {"bounds", item.has_bounds ? win32::rect(item.bounds) : json::null()},
        }));
    }
    std::vector<std::string> reasons;
    if (skipped || reads.timed_out) reasons.push_back("ax_time_slice");
    if (lines.truncated || cut || clips(items, lines, kTextValueScalars)) reasons.push_back("char_budget");
    if (shows_unread(items, lines, unread)) reasons.push_back("ax_unreadable_nodes_or_text");
    json::Value covered = coverage(scope, !reasons.empty(), reasons, lines.items.size(), uia::scalars(text));
    return text_answer(true, std::move(text), std::move(nodes), std::move(covered));
}

// ---- ax.window_tree

constexpr size_t kTreeLines = limits::ax_window_tree_max_lines, kTreeScalars = limits::ax_window_tree_max_scalars,
                 kKeptTrees = 8;

struct TreeVersion {
    std::string id, window;
    std::vector<tree::Line> lines;
};

// UIA thread only, oldest first.
std::deque<TreeVersion> g_trees;
int g_tree_ids = 0;

json::Value tree_result(bool matched, std::string id, const char* mode, std::string text, size_t lines,
                        bool truncated, bool secure) {
    return json::object({
        {"matched", json::boolean(matched)},
        {"tree_id", json::str(std::move(id))},
        {"mode", json::str(mode)},
        {"text", json::str(std::move(text))},
        {"lines", json::integer(static_cast<int64_t>(lines))},
        {"truncated", json::boolean(truncated)},
        {"secure", json::boolean(secure)},
    });
}

// No diff of a truncated walk: its unread lines would show as removed.
Outcome tree_answer(tree::Walked walked, bool secure, const std::string& window,
                    const std::optional<std::string>& previous) {
    std::string id = "t-" + std::to_string(++g_tree_ids);
    std::optional<std::vector<tree::Line>> old;
    for (const TreeVersion& version : g_trees) {
        if (previous && version.id == *previous && version.window == window) old = version.lines;
    }
    std::vector<std::string> text;
    const char* mode = "full";
    if (old && !walked.truncated) {
        text = tree::diff(*old, walked.lines);
        mode = text.empty() ? "no_change" : "diff";
    } else {
        for (const tree::Line& line : walked.lines) text.push_back(line.text());
    }
    std::string joined;
    for (const std::string& line : text) joined += (joined.empty() ? "" : "\n") + line;
    size_t count = walked.lines.size();
    g_trees.push_back({id, window, std::move(walked.lines)});
    if (g_trees.size() > kKeptTrees) g_trees.pop_front();
    return success(tree_result(true, std::move(id), mode, std::move(joined), count, walked.truncated, secure));
}

struct TreeParams {
    DWORD pid = 0;
    std::optional<RECT> bounds;
    std::optional<std::string> previous;
};

Outcome tree_read(IUIAutomation* automation, const TreeParams& p, const Request& request) {
    HWND hwnd = p.bounds ? matching_window(p.pid, *p.bounds) : uia::front_window(p.pid);
    if (!hwnd) return success(tree_result(false, "t-" + std::to_string(++g_tree_ids), "full", "", 0, false, false));
    tree::Read read;
    Outcome walked = tree::walk(automation, hwnd, p.pid, win32::frame_rect(hwnd), true, false, request, read);
    if (!walked.ok) return walked.code == "window_gone" ? unavailable() : walked;
    tree::Walked lines = tree::outline(read.items, tree::Text(), kTreeLines, kTreeScalars, {read.focused});
    lines.truncated = lines.truncated || read.skipped || shows_unread(read.items, lines, read.unread);
    std::string window = std::to_string(p.pid) + ":" + std::to_string(reinterpret_cast<uintptr_t>(hwnd));
    return tree_answer(std::move(lines), read.items.secure, window, p.previous);
}

// ---- browser.front_tab

// Minimized counts. theirs: what is known of each pid.
bool browser_of(HWND hwnd, const wchar_t* exe, std::map<DWORD, bool>& theirs) {
    wchar_t type[32] = {};
    if (!IsWindowVisible(hwnd) || win32::is_cloaked(hwnd) || GetWindow(hwnd, GW_OWNER) ||
        !GetClassNameW(hwnd, type, 32) || std::wcscmp(type, L"Chrome_WidgetWin_1") != 0 ||
        win32::window_title(hwnd).empty()) {
        return false;
    }
    DWORD pid = win32::owner_pid(hwnd);
    auto known = theirs.find(pid);
    if (known == theirs.end()) {
        win32::Handle process = win32::open_process(pid);
        std::wstring id = win32::app_id_of(process.Get(), win32::base_name(win32::image_path(process.Get())));
        known = theirs.emplace(pid, id == exe).first;
    }
    return known->second;
}

// An always-on-top picture-in-picture window may lie above the one the user works in.
HWND browser_window(const wchar_t* exe) {
    struct Search {
        const wchar_t* exe;
        std::map<DWORD, bool> theirs;
        HWND found;
    } search{exe, {}, nullptr};
    HWND root = win32::front_root();
    if (browser_of(root, exe, search.theirs)) return root;
    EnumWindows([](HWND hwnd, LPARAM into) -> BOOL {
        auto* s = reinterpret_cast<Search*>(into);
        if (!browser_of(hwnd, s->exe, s->theirs)) return TRUE;
        s->found = hwnd;
        return FALSE;
    }, reinterpret_cast<LPARAM>(&search));
    return search.found;
}

struct Tab {
    std::wstring name;
    std::optional<std::wstring> address;
};

// Found by Chromium's view class names, which no language changes.
void tab_read(IUIAutomation* automation, HWND hwnd, DWORD pid, Tab& tab) {
    Reads reads{pid};
    auto cache = make_cache(automation, {UIA_NamePropertyId, UIA_ValueValuePropertyId, UIA_IsPasswordPropertyId},
                            AutomationElementMode_None);
    uia::Condition root = condition(automation, UIA_ClassNamePropertyId, L"BrowserRootView");
    uia::Condition bar = condition(automation, UIA_ClassNamePropertyId, L"OmniboxViewViews");
    ComPtr<IUIAutomationElement> window, view, omnibox;
    if (!reads.ok(automation->ElementFromHandle(hwnd, &window)) || !window) return;
    if (reads.ok(window->FindFirstBuildCache(TreeScope_Children, root.Get(), cache.Get(), &view)) && view) {
        tab.name = uia::info(view.Get()).name;
    }
    if (reads.timed_out ||
        !reads.ok(window->FindFirstBuildCache(TreeScope_Descendants, bar.Get(), cache.Get(), &omnibox)) || !omnibox) {
        return;
    }
    if (uia::cached_bool(omnibox.Get(), UIA_IsPasswordPropertyId) == false) {
        tab.address = uia::cached_wide(omnibox.Get(), UIA_ValueValuePropertyId);
    }
}

}  // namespace

Outcome ax_dialog_buttons(const json::Value& params) {
    DWORD pid = uia::live_pid(*params.get("pid"));
    if (!pid) return uia::gone();
    if (uia::skipped(pid)) return uia::timeout();
    return uia::on_uia(uia::kProbeMs, pid, [pid](IUIAutomation* automation) { return dialog_read(automation, pid); });
}

// Banners are read without UIA: they are the answer alone when UIA is held up.
Outcome ax_overlays(const json::Value&) {
    // The thread probes and the UIA read share one kProbeMs, under the op's timeout.
    ULONGLONG deadline = GetTickCount64() + uia::kProbeMs;
    json::Value banners = json::array();
    std::vector<Overlay> windows;
    std::map<DWORD, std::wstring> exes;
    std::map<DWORD, bool> answering;
    for (const win32::Window& w : win32::screen_windows()) {
        auto exe = exes.find(w.pid);
        if (exe == exes.end()) exe = exes.emplace(w.pid, uia::exe_name(w.pid)).first;
        wchar_t type[64] = {};
        GetClassNameW(w.hwnd, type, 64);
        if (exe->second == L"shellexperiencehost.exe" && std::wcscmp(type, L"Windows.UI.Core.CoreWindow") == 0) {
            banners.push(win32::rect(w.bounds));
        }
        const bool input_host = exe->second == L"textinputhost.exe";
        // An input method keeps its candidates above every window.
        if (w.layer != 1 && !input_host) continue;
        DWORD thread = GetWindowThreadProcessId(w.hwnd, nullptr);
        auto known = answering.find(thread);
        if (known == answering.end()) {
            known = answering.emplace(thread, GetTickCount64() < deadline && uia::answers(w.hwnd)).first;
        }
        if (known->second) windows.push_back({w.hwnd, input_host});
    }
    // Windows 11's own input methods show theirs in a frame above the desktop's windows, which EnumWindows leaves out.
    HWND frame = nullptr;
    while ((frame = FindWindowExW(nullptr, frame, L"ApplicationFrameWindow", nullptr)) != nullptr) {
        HWND host = IsWindowVisible(frame) && !win32::is_cloaked(frame)
                        ? FindWindowExW(frame, nullptr, L"Windows.UI.Core.CoreWindow", nullptr)
                        : nullptr;
        if (host && uia::exe_name(win32::owner_pid(host)) == L"textinputhost.exe" && uia::answers(host)) {
            windows.push_back({host, true});
        }
    }
    ULONGLONG now = GetTickCount64();
    DWORD left = now < deadline ? static_cast<DWORD>(deadline - now) : 0;
    Outcome out = uia::on_uia(left, 0, [windows, banners, deadline](IUIAutomation* automation) {
        return overlays_read(automation, windows, banners, deadline - kOverlaysSpareMs);
    });
    return out.code == "ax_timeout" ? overlays_answer(std::move(banners), json::array()) : out;
}

Outcome ax_hit_chain(const json::Value& params) {
    const json::Value& point = *params.get("point");
    double x = point.get("x")->n, y = point.get("y")->n;
    std::set<int64_t> excluded;
    if (const json::Value* pids = params.get("exclude_pids")) {
        for (const json::Value& pid : pids->values) excluded.insert(pid.i);
    }
    for (const win32::Window& w : win32::screen_windows()) {
        if (excluded.count(w.pid) || w.alpha <= 0 || x < w.bounds.left || x >= w.bounds.right || y < w.bounds.top ||
            y >= w.bounds.bottom) {
            continue;
        }
        if (uia::skipped(w.pid)) return uia::timeout();
        HWND hwnd = w.hwnd;
        DWORD pid = w.pid;
        POINT p{std::lround(x), std::lround(y)};
        return uia::on_uia(uia::kProbeMs, pid, [hwnd, pid, p](IUIAutomation* automation) {
            return hit_read(automation, hwnd, pid, p);
        });
    }
    return success(json::object({{"pid", json::null()}, {"chain", json::array()}}));
}

Outcome ax_window_text(const json::Value& params) {
    TextParams p;
    p.pid = uia::live_pid(*params.get("pid"));
    if (!p.pid) return uia::gone();
    if (uia::skipped(p.pid)) return uia::timeout();
    p.focused_level = params.get("level")->s == "focused";
    if (const json::Value* bounds = params.get("window_bounds")) p.bounds = rect_param(*bounds);
    std::shared_ptr<Request> request = this_request();
    return uia::on_uia(uia::kTextMs, p.pid,
                       [p, request](IUIAutomation* automation) { return text_read(automation, p, *request); });
}

Outcome ax_window_tree(const json::Value& params) {
    TreeParams p;
    p.pid = uia::live_pid(*params.get("pid"));
    if (!p.pid) return uia::gone();
    if (uia::skipped(p.pid)) return uia::timeout();
    if (const json::Value* bounds = params.get("window_bounds")) p.bounds = rect_param(*bounds);
    if (const json::Value* previous = params.get("previous")) p.previous = previous->s;
    std::shared_ptr<Request> request = this_request();
    return uia::on_uia(uia::kTreeMs, p.pid,
                       [p, request](IUIAutomation* automation) { return tree_read(automation, p, *request); });
}

// What cannot be read in time is null.
Outcome browser_front_tab(const json::Value& params) {
    const std::string& app = params.get("app_id")->s;
    json::Value result = json::object({
        {"url_host", json::null()},
        {"incognito", json::null()},
        {"window_id", json::null()},
    });
    bool edge = app == "msedge.exe";
    if (!edge && app != "chrome.exe") return success(std::move(result));
    HWND hwnd = browser_window(edge ? L"msedge.exe" : L"chrome.exe");
    if (!hwnd) return failure("process_gone", "the browser has no window");
    DWORD pid = win32::owner_pid(hwnd);
    if (uia::skipped(pid) || !uia::available()) return success(std::move(result));
    std::wstring title = win32::wide(win32::window_title(hwnd));
    auto tab = std::make_shared<Tab>();
    if (!uia::call(uia::kTabMs, pid, [tab, hwnd, pid](IUIAutomation* automation) {
            tab_read(automation, hwnd, pid, *tab);
        })) {
        return success(std::move(result));
    }
    result.set("window_id", win32::handle_id(hwnd));
    std::optional<bool> known = browser_private::decide(edge, title, tab->name);
    // Every normal window has an address bar: without a readable one the state is unknown.
    std::optional<std::wstring> host = tab->address ? browser_private::host(*tab->address) : std::nullopt;
    if (!host && known == false) known.reset();
    result.set("incognito", known ? json::boolean(*known) : json::null());
    if (known == false && !host->empty()) result.set("url_host", json::str(win32::utf8(win32::lower(*host))));
    return success(std::move(result));
}
