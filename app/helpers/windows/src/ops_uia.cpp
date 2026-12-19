// The ax.* ops that read other windows with UI Automation: ax.dialog_buttons, ax.overlays,
// ax.hit_chain, ax.window_text and ax.window_tree; and browser.front_tab. Every UIA call runs on uia.cpp's
// thread; none reads the value of a password control. Coordinates are physical pixels of the virtual screen.
#include "uia.h"
#include "browser_private.h"
#include "tree.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cwchar>
#include <cwctype>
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
using uia::Info;
using uia::Reads;

namespace limits = c12_generated::limits;

RECT rect_param(const json::Value& r) {
    double x = r.get("x")->n, y = r.get("y")->n;
    return {std::lround(x), std::lround(y), std::lround(x + r.get("width")->n), std::lround(y + r.get("height")->n)};
}

// UIA thread only: cached IUIAutomationCacheRequest, condition and walker objects reused across calls.
struct UiaCaches {
    IUIAutomation* owner = nullptr;
    ComPtr<IUIAutomationCacheRequest> dialog_window;
    ComPtr<IUIAutomationCacheRequest> dialog_buttons;
    ComPtr<IUIAutomationCondition> modal_window;
    ComPtr<IUIAutomationCondition> dialog_button_cond;

    ComPtr<IUIAutomationCacheRequest> overlay_window;
    ComPtr<IUIAutomationCacheRequest> overlay_ime;
    ComPtr<IUIAutomationCondition> ime_cond;

    ComPtr<IUIAutomationCacheRequest> hit;
    ComPtr<IUIAutomationCondition> control_view;
    ComPtr<IUIAutomationTreeWalker> control_walker;

    ComPtr<IUIAutomationCacheRequest> focused_text;

    ComPtr<IUIAutomationCacheRequest> tab_name;
    ComPtr<IUIAutomationCacheRequest> tab_value;
    ComPtr<IUIAutomationCondition> browser_root;
    ComPtr<IUIAutomationCondition> omnibox;
};

UiaCaches g_uia_caches;

UiaCaches& caches_for(IUIAutomation* automation) {
    if (g_uia_caches.owner != automation) {
        g_uia_caches = UiaCaches{};
        g_uia_caches.owner = automation;
    }
    return g_uia_caches;
}

ComPtr<IUIAutomationCacheRequest> make_cache(IUIAutomation* automation, std::initializer_list<PROPERTYID> props,
                                             AutomationElementMode mode = AutomationElementMode_Full) {
    ComPtr<IUIAutomationCacheRequest> cache;
    if (FAILED(automation->CreateCacheRequest(&cache)) || !cache) return nullptr;
    if (FAILED(cache->put_TreeScope(TreeScope_Element))) return nullptr;
    if (mode != AutomationElementMode_Full && FAILED(cache->put_AutomationElementMode(mode))) return nullptr;
    for (PROPERTYID id : props) {
        if (FAILED(cache->AddProperty(id))) return nullptr;
    }
    return cache;
}

bool read_cached_bool(IUIAutomationElement* element, PROPERTYID property, bool& out) {
    VARIANT value;
    VariantInit(&value);
    HRESULT hr = element->GetCachedPropertyValue(property, &value);
    if (hr == E_INVALIDARG) {
        VariantClear(&value);
        hr = element->GetCurrentPropertyValue(property, &value);
    }
    bool found = SUCCEEDED(hr) && value.vt == VT_BOOL;
    if (found) out = value.boolVal != VARIANT_FALSE;
    VariantClear(&value);
    return found;
}

bool read_cached_flag(IUIAutomationElement* element, PROPERTYID property) {
    bool on = false;
    return read_cached_bool(element, property, on) && on;
}

bool read_cached_bounds(IUIAutomationElement* element, RECT& out) {
    RECT r{};
    HRESULT hr = element->get_CachedBoundingRectangle(&r);
    if (hr == E_INVALIDARG) hr = element->get_CurrentBoundingRectangle(&r);
    if (FAILED(hr) || r.right <= r.left || r.bottom <= r.top) return false;
    out = r;
    return true;
}

bool read_cached_offscreen(IUIAutomationElement* element) {
    BOOL off = FALSE;
    HRESULT hr = element->get_CachedIsOffscreen(&off);
    if (hr == E_INVALIDARG) hr = element->get_CurrentIsOffscreen(&off);
    return SUCCEEDED(hr) && off != FALSE;
}

std::wstring read_cached_class_name(IUIAutomationElement* element) {
    BSTR text = nullptr;
    HRESULT hr = element->get_CachedClassName(&text);
    if (hr == E_INVALIDARG) {
        if (text) SysFreeString(text);
        text = nullptr;
        hr = element->get_CurrentClassName(&text);
    }
    if (FAILED(hr)) {
        if (text) SysFreeString(text);
        return {};
    }
    return uia::take_wide(text);
}

std::wstring read_cached_automation_id(IUIAutomationElement* element) {
    BSTR text = nullptr;
    HRESULT hr = element->get_CachedAutomationId(&text);
    if (hr == E_INVALIDARG) {
        if (text) SysFreeString(text);
        text = nullptr;
        hr = element->get_CurrentAutomationId(&text);
    }
    if (FAILED(hr)) {
        if (text) SysFreeString(text);
        return {};
    }
    return uia::take_wide(text);
}

std::wstring read_cached_name(IUIAutomationElement* element) {
    BSTR text = nullptr;
    HRESULT hr = element->get_CachedName(&text);
    if (hr == E_INVALIDARG) {
        if (text) SysFreeString(text);
        text = nullptr;
        hr = element->get_CurrentName(&text);
    }
    if (FAILED(hr)) {
        if (text) SysFreeString(text);
        return {};
    }
    return uia::take_wide(text);
}

Info read_hit_info(IUIAutomationElement* element) {
    Info i;
    if (!element) return i;
    HRESULT hr = element->get_CachedControlType(&i.type);
    if (hr == E_INVALIDARG) element->get_CurrentControlType(&i.type);
    i.has_bounds = read_cached_bounds(element, i.bounds);
    BOOL pw = FALSE;
    hr = element->get_CachedIsPassword(&pw);
    if (hr == E_INVALIDARG) hr = element->get_CurrentIsPassword(&pw);
    if (SUCCEEDED(hr)) i.password = pw != FALSE;
    i.offscreen = read_cached_offscreen(element);
    i.modal = read_cached_flag(element, UIA_WindowIsModalPropertyId);
    return i;
}

IUIAutomationCacheRequest* hit_cache(IUIAutomation* automation) {
    UiaCaches& caches = caches_for(automation);
    if (!caches.hit) {
        caches.hit = make_cache(automation, {UIA_ControlTypePropertyId, UIA_BoundingRectanglePropertyId,
                                             UIA_IsPasswordPropertyId, UIA_IsOffscreenPropertyId,
                                             UIA_WindowIsModalPropertyId});
    }
    return caches.hit.Get();
}

IUIAutomationCacheRequest* focused_text_cache(IUIAutomation* automation) {
    UiaCaches& caches = caches_for(automation);
    if (!caches.focused_text) {
        ComPtr<IUIAutomationCacheRequest> base = tree::cache_request(automation, true, TreeScope_Element);
        ComPtr<IUIAutomationCacheRequest> cloned;
        if (base && SUCCEEDED(base->Clone(&cloned)) && cloned &&
            SUCCEEDED(cloned->AddProperty(UIA_ProcessIdPropertyId))) {
            caches.focused_text = cloned;
        }
    }
    return caches.focused_text.Get();
}

// ---- ax.dialog_buttons, ax.overlays

// The default (AutomationId 1) and cancel (2) buttons of the app's front window when it is modal or a
// Win32 dialog, else of a modal window inside it.
Outcome dialog_read(IUIAutomation* automation, DWORD pid) {
    Reads reads;
    reads.pid = pid;
    UiaCaches& caches = caches_for(automation);
    if (!caches.dialog_window) {
        caches.dialog_window = make_cache(automation, {UIA_WindowIsModalPropertyId, UIA_ClassNamePropertyId});
    }
    if (!caches.dialog_buttons) {
        caches.dialog_buttons =
            make_cache(automation, {UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId},
                       AutomationElementMode_None);
    }
    if (!caches.modal_window) {
        VARIANT yes;
        VariantInit(&yes);
        yes.vt = VT_BOOL;
        yes.boolVal = VARIANT_TRUE;
        ComPtr<IUIAutomationCondition> win =
            uia::condition(automation, UIA_ControlTypePropertyId, UIA_WindowControlTypeId);
        ComPtr<IUIAutomationCondition> modal = uia::condition(automation, UIA_WindowIsModalPropertyId, yes);
        if (win && modal) automation->CreateAndCondition(win.Get(), modal.Get(), &caches.modal_window);
    }
    if (!caches.dialog_button_cond) {
        ComPtr<IUIAutomationCondition> button =
            uia::condition(automation, UIA_ControlTypePropertyId, UIA_ButtonControlTypeId);
        ComPtr<IUIAutomationCondition> one = uia::condition(automation, UIA_AutomationIdPropertyId, L"1");
        ComPtr<IUIAutomationCondition> two = uia::condition(automation, UIA_AutomationIdPropertyId, L"2");
        ComPtr<IUIAutomationCondition> either;
        if (button && one && two && SUCCEEDED(automation->CreateOrCondition(one.Get(), two.Get(), &either))) {
            automation->CreateAndCondition(button.Get(), either.Get(), &caches.dialog_button_cond);
        }
    }
    HWND hwnd = uia::front_window(pid);
    ComPtr<IUIAutomationElement> window, owner;
    if (hwnd && caches.dialog_window &&
        reads.ok(automation->ElementFromHandleBuildCache(hwnd, caches.dialog_window.Get(), &window)) && window) {
        if (read_cached_flag(window.Get(), UIA_WindowIsModalPropertyId) ||
            read_cached_class_name(window.Get()) == L"#32770") {
            owner = window;
        }
        if (!owner && caches.modal_window) {
            reads.ok(window->FindFirst(TreeScope_Children, caches.modal_window.Get(), &owner));
        }
    }
    json::Value buttons = json::array();
    ComPtr<IUIAutomationElementArray> found;
    if (owner && caches.dialog_button_cond && caches.dialog_buttons &&
        reads.ok(owner->FindAllBuildCache(TreeScope_Descendants, caches.dialog_button_cond.Get(),
                                          caches.dialog_buttons.Get(), &found))) {
        bool seen_ok = false, seen_cancel = false;
        std::optional<RECT> ok_rect, cancel_rect;
        for (const auto& element : elements(found.Get())) {
            std::wstring id = read_cached_automation_id(element.Get());
            if (!seen_ok && id == L"1") {
                seen_ok = true;
                RECT bounds{};
                if (read_cached_bounds(element.Get(), bounds)) ok_rect = bounds;
            } else if (!seen_cancel && id == L"2") {
                seen_cancel = true;
                RECT bounds{};
                if (read_cached_bounds(element.Get(), bounds)) cancel_rect = bounds;
            }
            if (seen_ok && seen_cancel) break;
        }
        if (ok_rect) buttons.push(uia::rect(*ok_rect));
        if (cancel_rect) buttons.push(uia::rect(*cancel_rect));
    }
    if (reads.timed_out) return uia::timeout();
    return success(uia::result_with("buttons", std::move(buttons)));
}

// A top-level window ax.overlays asks UIA about, and whether it is the text input host's.
struct Overlay {
    HWND hwnd;
    bool input_host;
};

// IME: the candidate and prediction windows among the top-level windows and inside the text input host's windows.
// Each window is asked on its own, so that ax_overlays can leave out the ones that do not answer.
Outcome overlays_read(IUIAutomation* automation, const std::vector<Overlay>& windows, json::Value banners) {
    Reads reads;
    UiaCaches& caches = caches_for(automation);
    if (!caches.overlay_window) {
        caches.overlay_window = make_cache(
            automation, {UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId, UIA_IsOffscreenPropertyId},
            AutomationElementMode_None);
    }
    if (!caches.overlay_ime) {
        caches.overlay_ime =
            make_cache(automation, {UIA_BoundingRectanglePropertyId, UIA_IsOffscreenPropertyId},
                       AutomationElementMode_None);
    }
    if (!caches.ime_cond) {
        ComPtr<IUIAutomationCondition> candidate =
            uia::condition(automation, UIA_AutomationIdPropertyId, L"IME_Candidate_Window");
        ComPtr<IUIAutomationCondition> prediction =
            uia::condition(automation, UIA_AutomationIdPropertyId, L"IME_Prediction_Window");
        if (candidate && prediction) {
            automation->CreateOrCondition(candidate.Get(), prediction.Get(), &caches.ime_cond);
        }
    }
    json::Value ime = json::array();
    if (caches.overlay_window && caches.overlay_ime && caches.ime_cond) {
        for (const Overlay& w : windows) {
            if (reads.timed_out) break;
            ComPtr<IUIAutomationElement> window;
            if (!w.input_host) {
                if (!reads.ok(automation->ElementFromHandleBuildCache(w.hwnd, caches.overlay_window.Get(), &window)) ||
                    !window) {
                    continue;
                }
                std::wstring id = read_cached_automation_id(window.Get());
                if (id != L"IME_Candidate_Window" && id != L"IME_Prediction_Window") continue;
                RECT bounds{};
                if (read_cached_bounds(window.Get(), bounds) && !read_cached_offscreen(window.Get())) {
                    ime.push(uia::rect(bounds));
                }
                continue;
            }
            ComPtr<IUIAutomationElementArray> found;
            if (!reads.ok(automation->ElementFromHandle(w.hwnd, &window)) || !window ||
                !reads.ok(window->FindAllBuildCache(TreeScope_Subtree, caches.ime_cond.Get(),
                                                    caches.overlay_ime.Get(), &found))) {
                continue;
            }
            for (const auto& element : elements(found.Get())) {
                RECT bounds{};
                if (read_cached_bounds(element.Get(), bounds) && !read_cached_offscreen(element.Get())) {
                    ime.push(uia::rect(bounds));
                }
            }
        }
    }
    if (reads.timed_out) return uia::timeout();
    json::Value result = json::object();
    result.set("banners", std::move(banners));
    result.set("ime", std::move(ime));
    return success(std::move(result));
}

// ---- ax.hit_chain

// The element at p inside the top-level window hwnd without asking what is in front of it: its deepest child window
// at p, then the deepest control-view element there.
ComPtr<IUIAutomationElement> descend(IUIAutomation* automation, HWND hwnd, POINT p, Reads& reads) {
    HWND at = hwnd;
    for (int depth = 0; depth < 16; ++depth) {
        POINT inside = p;
        ScreenToClient(at, &inside);
        HWND child = ChildWindowFromPointEx(at, inside, CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT);
        if (!child || child == at) break;
        at = child;
    }
    UiaCaches& caches = caches_for(automation);
    IUIAutomationCacheRequest* cache = hit_cache(automation);
    if (!caches.control_view) automation->get_ControlViewCondition(&caches.control_view);
    ComPtr<IUIAutomationElement> element;
    if (!cache || !reads.ok(automation->ElementFromHandleBuildCache(at, cache, &element)) || !element ||
        !caches.control_view) {
        return element;
    }
    for (int depth = 0; depth < 24; ++depth) {
        ComPtr<IUIAutomationElementArray> children;
        ComPtr<IUIAutomationElement> hit;
        if (!reads.ok(element->FindAllBuildCache(TreeScope_Children, caches.control_view.Get(), cache, &children))) {
            break;
        }
        for (const auto& child : elements(children.Get())) {
            RECT bounds{};
            if (!hit && read_cached_bounds(child.Get(), bounds) && !read_cached_offscreen(child.Get()) &&
                PtInRect(&bounds, p)) {
                hit = child;
            }
        }
        if (!hit) break;
        element = hit;
    }
    return element;
}

// The element at p and up to 3 ancestors, asked of the app whose window is under p.
Outcome hit_read(IUIAutomation* automation, HWND hwnd, DWORD pid, POINT p) {
    Reads reads;
    reads.pid = pid;
    UiaCaches& caches = caches_for(automation);
    IUIAutomationCacheRequest* cache = hit_cache(automation);
    ComPtr<IUIAutomationElement> element, root;
    HWND under = WindowFromPoint(p);
    if (under && GetAncestor(under, GA_ROOT) == hwnd) {
        if (!cache || !reads.ok(automation->ElementFromPointBuildCache(p, cache, &element))) {
            element.Reset();
        }
    } else {
        element = descend(automation, hwnd, p, reads);
    }
    json::Value chain = json::array();
    if (!caches.control_walker) automation->get_ControlViewWalker(&caches.control_walker);
    if (element && cache && caches.control_walker && SUCCEEDED(automation->GetRootElement(&root))) {
        for (int depth = 0; element && depth < 4; ++depth) {
            Info i = read_hit_info(element.Get());
            json::Value hit = json::object();
            hit.set("role", json::str(uia::role(i.type)));
            hit.set("native_role", json::str(uia::native_role(i.type)));
            hit.set("subrole", uia::subrole(i));
            hit.set("frame", uia::frame(i));
            chain.push(std::move(hit));
            ComPtr<IUIAutomationElement> parent;
            BOOL top = FALSE;
            if (depth == 3 || !reads.ok(caches.control_walker->GetParentElementBuildCache(element.Get(), cache, &parent)) ||
                !parent || FAILED(automation->CompareElements(parent.Get(), root.Get(), &top)) || top) {
                break;
            }
            element = parent;
        }
    }
    if (reads.timed_out) return uia::timeout();
    json::Value result = json::object();
    result.set("pid", json::integer(pid));
    result.set("chain", std::move(chain));
    return success(std::move(result));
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

// The one on-screen window of pid within 2 px of target, else nullptr.
HWND matching_window(DWORD pid, const RECT& target) {
    HWND found = nullptr;
    int matches = 0;
    for (const win32::Window& w : win32::screen_windows()) {
        const RECT& b = w.bounds;
        if (w.pid == pid && std::abs(b.left - target.left) <= 2 && std::abs(b.top - target.top) <= 2 &&
            std::abs(b.right - target.right) <= 2 && std::abs(b.bottom - target.bottom) <= 2) {
            found = w.hwnd;
            ++matches;
        }
    }
    return matches == 1 ? found : nullptr;
}

// The window's bounds as windows.list reads them.
RECT window_rect(HWND hwnd) {
    RECT r{};
    if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof r))) GetWindowRect(hwnd, &r);
    return r;
}

Outcome unavailable() { return failure("ax_unavailable", "the app does not answer UI Automation reads of its window"); }

// A line of walked holds its item's value cut to value_scalars.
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
    json::Value v = json::object();
    v.set("status", json::str(truncated ? "truncated" : "complete"));
    v.set("scope", json::str(scope));
    v.set("reasons", std::move(list));
    v.set("captured_nodes", json::integer(static_cast<int64_t>(nodes)));
    v.set("captured_chars", json::integer(static_cast<int64_t>(chars)));
    return v;
}

Outcome text_answer(bool matched, std::string text, json::Value nodes, json::Value covered) {
    json::Value result = json::object();
    result.set("snapshot_id", json::str("s-" + std::to_string(++g_snapshots)));
    result.set("matched", json::boolean(matched));
    result.set("text", json::str(std::move(text)));
    result.set("nodes", std::move(nodes));
    result.set("coverage", std::move(covered));
    return success(std::move(result));
}

// Whether a line of lines is of a Document whose text was not read (tree::Read's unread).
bool shows_unread(const tree::Items& items, const tree::Walked& lines, const std::set<std::string>& unread) {
    for (size_t at : lines.items) {
        if (unread.count(tree::key(items.items[at].element.Get()))) return true;
    }
    return false;
}

// One read of a window through tree::walk: at the window level its lines, at the focused level the focused control's
// line alone without its value, each with the focused control's selection as a last line, cut to what the scalars
// leave; one node per numbered line, the line number its id. The text is not redacted (the main process does).
Outcome text_read(IUIAutomation* automation, const TextParams& p, const Request& request) {
    const char* scope = p.focused_level ? "focused_control" : "visible_window";
    HWND hwnd = p.bounds ? matching_window(p.pid, *p.bounds) : uia::front_window(p.pid);
    if (!hwnd) return text_answer(false, "", json::array(), coverage(scope, false, {}, 0, 0));
    RECT window = window_rect(hwnd);
    size_t max_scalars = p.focused_level ? kFocusedScalars : kWindowScalars;
    Reads reads;
    reads.pid = p.pid;
    tree::Items items;
    ComPtr<IUIAutomationElement> focus;
    size_t focused = tree::kNone;
    bool skipped = false;
    std::set<std::string> unread;
    if (p.focused_level) {
        // The focused control is in this window only while the window has the foreground.
        HWND front = GetForegroundWindow();
        IUIAutomationCacheRequest* one = focused_text_cache(automation);
        if (!one) return failure("internal", "cannot make a UIA cache request");
        if (front && GetAncestor(front, GA_ROOT) == hwnd) {
            ComPtr<IUIAutomationElement> candidate, root;
            if (reads.ok(automation->GetFocusedElementBuildCache(one, &candidate)) && candidate) {
                BOOL desktop = FALSE;
                if (!(SUCCEEDED(automation->GetRootElement(&root)) && root &&
                      SUCCEEDED(automation->CompareElements(candidate.Get(), root.Get(), &desktop)) && desktop)) {
                    int elem_pid = 0;
                    HRESULT hr = candidate->get_CachedProcessId(&elem_pid);
                    if (hr == E_INVALIDARG) hr = candidate->get_CurrentProcessId(&elem_pid);
                    if (SUCCEEDED(hr) && elem_pid > 0 && static_cast<DWORD>(elem_pid) == p.pid) {
                        focus = candidate;
                    }
                }
            }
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
        bool has_text_pattern = true;
        if (!read_cached_bool(focus.Get(), UIA_IsTextPatternAvailablePropertyId, has_text_pattern) ||
            has_text_pattern) {
            selection = uia::selected_text(focus.Get(), uia::info(focus.Get()), reads);
        }
    }
    std::vector<std::string> parts;
    size_t used = 0;
    for (const tree::Line& line : lines.lines) {
        parts.push_back(line.text());
        used += uia::scalars(parts.back()) + 1;
    }
    bool cut = false;
    // The focused node's selection, cut to the room the text's last line has.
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
        json::Value v = json::object();
        v.set("id", json::integer(static_cast<int64_t>(id)));
        v.set("parent", json::integer(item.parent == tree::kNone ? -1 : static_cast<int64_t>(lines.line_of[item.parent])));
        v.set("role", json::str(n.role));
        v.set("native_role", json::str(uia::native_role(item.type)));
        v.set("label", label.empty() ? json::null() : json::str(label));
        v.set("value", n.value.empty() ? json::null() : json::str(uia::first_scalars(n.value, kTextValueScalars)));
        v.set("selection", id == focused_line ? kept_selection : json::null());
        v.set("bounds", item.has_bounds ? uia::rect(item.bounds) : json::null());
        nodes.push(std::move(v));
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

// UIA thread only: the versions previous can name, oldest first.
std::deque<TreeVersion> g_trees;
int g_tree_ids = 0;

json::Value tree_result(bool matched, std::string id, const char* mode, std::string text, size_t lines,
                        bool truncated, bool secure) {
    json::Value result = json::object();
    result.set("matched", json::boolean(matched));
    result.set("tree_id", json::str(std::move(id)));
    result.set("mode", json::str(mode));
    result.set("text", json::str(std::move(text)));
    result.set("lines", json::integer(static_cast<int64_t>(lines)));
    result.set("truncated", json::boolean(truncated));
    result.set("secure", json::boolean(secure));
    return result;
}

// Kept as a new version; against previous when it is a kept version of window and this walk was not truncated, whose
// unread lines a diff would give as removed.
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

// One window's lines through tree::walk, secure when it left out a password control; the text is not redacted (the
// main process does).
Outcome tree_read(IUIAutomation* automation, const TreeParams& p, const Request& request) {
    HWND hwnd = p.bounds ? matching_window(p.pid, *p.bounds) : uia::front_window(p.pid);
    if (!hwnd) return success(tree_result(false, "t-" + std::to_string(++g_tree_ids), "full", "", 0, false, false));
    tree::Read read;
    Outcome walked = tree::walk(automation, hwnd, p.pid, window_rect(hwnd), true, false, request, read);
    if (!walked.ok) return walked.code == "window_gone" ? unavailable() : walked;
    tree::Walked lines = tree::outline(read.items, tree::Text(), kTreeLines, kTreeScalars, {read.focused});
    lines.truncated = lines.truncated || read.skipped || shows_unread(read.items, lines, read.unread);
    std::string window = std::to_string(p.pid) + ":" + std::to_string(reinterpret_cast<uintptr_t>(hwnd));
    return tree_answer(std::move(lines), read.items.secure, window, p.previous);
}

// ---- browser.front_tab

// The front-most window of the Chromium browser whose app id is exe: visible, uncloaked, unowned, of Chromium's
// window class and with a title; minimized counts.
HWND browser_window(const wchar_t* exe) {
    struct Search {
        const wchar_t* exe;
        std::map<DWORD, bool> theirs;
        HWND found;
    } search{exe, {}, nullptr};
    EnumWindows([](HWND hwnd, LPARAM into) -> BOOL {
        auto* s = reinterpret_cast<Search*>(into);
        wchar_t type[32] = {};
        if (!IsWindowVisible(hwnd) || win32::is_cloaked(hwnd) || GetWindow(hwnd, GW_OWNER) ||
            !GetClassNameW(hwnd, type, 32) || std::wcscmp(type, L"Chrome_WidgetWin_1") != 0 ||
            uia::window_title(hwnd).empty()) {
            return TRUE;
        }
        DWORD pid = win32::owner_pid(hwnd);
        auto known = s->theirs.find(pid);
        if (known == s->theirs.end()) {
            HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
            std::wstring id = process ? win32::app_id_of(process, win32::base_name(win32::image_path(process)))
                                      : std::wstring();
            if (process) CloseHandle(process);
            known = s->theirs.emplace(pid, id == s->exe).first;
        }
        if (!known->second) return TRUE;
        s->found = hwnd;
        return FALSE;
    }, reinterpret_cast<LPARAM>(&search));
    return search.found;
}

// The lower-case host of a URL the address bar shows, scheme or not (Chromium leaves out http:// and https://);
// empty when the text is no URL with a host (a search being typed, about:blank).
std::wstring url_host(const std::wstring& shown) {
    size_t start = shown.find_first_not_of(L' '), end = shown.find_last_not_of(L' ');
    if (start == std::wstring::npos) return {};
    std::wstring text = shown.substr(start, end - start + 1);
    for (wchar_t c : text) {
        if (std::iswspace(c)) return {};
    }
    size_t colon = text.find(L':'), from = 0;
    bool scheme = colon != std::wstring::npos && colon > 0 && std::iswalpha(text[0]);
    for (size_t k = 0; scheme && k < colon; ++k) {
        wchar_t c = text[k];
        scheme = c < 0x80 && (std::iswalnum(c) || c == L'+' || c == L'-' || c == L'.');
    }
    if (scheme) {
        if (text.compare(colon, 3, L"://") != 0) return {};
        from = colon + 3;
    }
    std::wstring authority = text.substr(from, text.find_first_of(L"/?#", from) - from);
    size_t at = authority.rfind(L'@');
    if (at != std::wstring::npos) authority = authority.substr(at + 1);
    std::wstring host = authority;
    if (!authority.empty() && authority[0] == L'[') {
        size_t close = authority.find(L']');
        if (close == std::wstring::npos) return {};
        host = authority.substr(1, close - 1);
    } else {
        size_t port = authority.rfind(L':');
        if (port != std::wstring::npos) {
            for (size_t k = port + 1; k < authority.size(); ++k) {
                if (!std::iswdigit(authority[k])) return {};
            }
            host = authority.substr(0, port);
        }
        if (host.empty()) return {};
        // Without a scheme only a dotted name or localhost is an address, not one word of a search.
        bool dotted = host.find(L'.') != std::wstring::npos && host.front() != L'.' && host.back() != L'.';
        if (!scheme && !dotted && win32::lower(host) != L"localhost") return {};
        for (wchar_t c : host) {
            if (c < 0x80 && !std::iswalnum(c) && c != L'.' && c != L'-' && c != L'_') return {};
        }
    }
    return host.empty() ? host : win32::lower(host);
}

// What UIA reads of a browser window, found by Chromium's view class names, which no language changes: the root
// view's accessible name (the window title as Chromium announces it) and the address bar's text.
struct Tab {
    std::wstring name;
    std::optional<std::wstring> address;
};

void tab_read(IUIAutomation* automation, HWND hwnd, DWORD pid, Tab& tab) {
    Reads reads;
    reads.pid = pid;
    UiaCaches& caches = caches_for(automation);
    if (!caches.tab_name) {
        caches.tab_name = make_cache(automation, {UIA_NamePropertyId}, AutomationElementMode_None);
    }
    if (!caches.tab_value) {
        caches.tab_value =
            make_cache(automation, {UIA_ValueValuePropertyId, UIA_IsPasswordPropertyId}, AutomationElementMode_None);
    }
    if (!caches.browser_root) {
        caches.browser_root = uia::condition(automation, UIA_ClassNamePropertyId, L"BrowserRootView");
    }
    if (!caches.omnibox) {
        caches.omnibox = uia::condition(automation, UIA_ClassNamePropertyId, L"OmniboxViewViews");
    }
    ComPtr<IUIAutomationElement> window, view, omnibox;
    if (!reads.ok(automation->ElementFromHandle(hwnd, &window)) || !window) return;
    if (caches.browser_root && caches.tab_name &&
        reads.ok(window->FindFirstBuildCache(TreeScope_Children, caches.browser_root.Get(), caches.tab_name.Get(),
                                             &view)) &&
        view) {
        tab.name = read_cached_name(view.Get());
    }
    if (reads.timed_out || !caches.omnibox || !caches.tab_value ||
        !reads.ok(window->FindFirstBuildCache(TreeScope_Descendants, caches.omnibox.Get(), caches.tab_value.Get(),
                                              &omnibox)) ||
        !omnibox) {
        return;
    }
    BOOL password = FALSE;
    if (FAILED(omnibox->get_CachedIsPassword(&password)) || password != FALSE) return;
    VARIANT text;
    VariantInit(&text);
    if (SUCCEEDED(omnibox->GetCachedPropertyValue(UIA_ValueValuePropertyId, &text)) && text.vt == VT_BSTR &&
        text.bstrVal) {
        tab.address = std::wstring(text.bstrVal, SysStringLen(text.bstrVal));
    }
    VariantClear(&text);
}

// Whether the window is private (browser_private::decide); null when unknown.
json::Value private_window(bool edge, const std::wstring& title, const std::wstring& name) {
    std::optional<bool> known = browser_private::decide(edge, title, name);
    return known ? json::boolean(*known) : json::null();
}

}  // namespace

Outcome ax_dialog_buttons(const json::Value& params) {
    DWORD pid = uia::live_pid(params.get("pid"));
    if (!pid) return uia::gone();
    if (uia::skipped(pid)) return uia::timeout();
    return uia::on_uia(uia::kProbeMs, pid, [pid](IUIAutomation* automation) { return dialog_read(automation, pid); });
}

// Banners: the shell experience host's core windows on screen, where toasts show (what else it shows there opens at
// the user's click). A window whose thread does not answer (uia::answers, once a thread) is left out of the IME read.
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
            banners.push(uia::rect(w.bounds));
        }
        DWORD thread = GetWindowThreadProcessId(w.hwnd, nullptr);
        auto known = answering.find(thread);
        if (known == answering.end()) {
            known = answering.emplace(thread, GetTickCount64() < deadline && uia::answers(w.hwnd)).first;
        }
        if (known->second) windows.push_back({w.hwnd, exe->second == L"textinputhost.exe"});
    }
    ULONGLONG now = GetTickCount64();
    DWORD left = now < deadline ? static_cast<DWORD>(deadline - now) : 0;
    return uia::on_uia(left, 0, [windows, banners](IUIAutomation* automation) {
        return overlays_read(automation, windows, banners);
    });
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
    json::Value result = json::object();
    result.set("pid", json::null());
    result.set("chain", json::array());
    return success(std::move(result));
}

Outcome ax_window_text(const json::Value& params) {
    TextParams p;
    p.pid = uia::live_pid(params.get("pid"));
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
    p.pid = uia::live_pid(params.get("pid"));
    if (!p.pid) return uia::gone();
    if (uia::skipped(p.pid)) return uia::timeout();
    if (const json::Value* bounds = params.get("window_bounds")) p.bounds = rect_param(*bounds);
    if (const json::Value* previous = params.get("previous")) p.previous = previous->s;
    std::shared_ptr<Request> request = this_request();
    return uia::on_uia(uia::kTreeMs, p.pid,
                       [p, request](IUIAutomation* automation) { return tree_read(automation, p, *request); });
}

// Chrome and Edge through UI Automation, which needs no permission; what cannot be read in
// time is null.
Outcome browser_front_tab(const json::Value& params) {
    const std::string& app = params.get("app_id")->s;
    json::Value result = json::object();
    result.set("url_host", json::null());
    result.set("incognito", json::null());
    bool edge = app == "msedge.exe";
    if (!edge && app != "chrome.exe") return success(std::move(result));
    HWND hwnd = browser_window(edge ? L"msedge.exe" : L"chrome.exe");
    if (!hwnd) return failure("process_gone", "the browser has no window");
    DWORD pid = win32::owner_pid(hwnd);
    if (uia::skipped(pid) || !uia::available()) return success(std::move(result));
    wchar_t title[1024] = {};
    int length = GetWindowTextW(hwnd, title, 1024);
    auto tab = std::make_shared<Tab>();
    if (!uia::call(uia::kTabMs, pid, [tab, hwnd, pid](IUIAutomation* automation) {
            tab_read(automation, hwnd, pid, *tab);
        })) {
        return success(std::move(result));
    }
    json::Value incognito =
        private_window(edge, std::wstring(title, length > 0 ? static_cast<size_t>(length) : 0), tab->name);
    result.set("incognito", incognito);
    std::wstring host = incognito.type == json::Type::Bool && !incognito.b && tab->address ? url_host(*tab->address)
                                                                                         : std::wstring();
    if (!host.empty()) result.set("url_host", json::str(uia::utf8(host)));
    return success(std::move(result));
}
