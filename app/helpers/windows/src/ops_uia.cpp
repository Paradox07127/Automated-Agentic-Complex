// ax.dialog_buttons, ax.overlays, ax.hit_chain, ax.video_rect, ax.window_text, ax.window_tree and browser.front_tab.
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

#include <oleacc.h>
#include <servprov.h>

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

// ---- whether a browser's window is private

struct Frame {
    ComPtr<IUIAutomationElement> window;
    std::wstring name;     // the browser's of the window
    bool browser = false;  // it has Chromium's view of a browser, which an Electron app's window has not
    bool unnamed = true;   // the name, which tells a private window, was not read
};

// Found by Chromium's view class name, which no language changes.
Frame frame_read(IUIAutomation* automation, HWND hwnd, Reads& reads) {
    static const auto cache = make_cache(automation, {UIA_NamePropertyId}, AutomationElementMode_None);
    static const uia::Condition root = condition(automation, UIA_ClassNamePropertyId, L"BrowserRootView");
    Frame frame;
    ComPtr<IUIAutomationElement> view;
    if (!reads.ok(automation->ElementFromHandle(hwnd, &frame.window)) || !frame.window) return frame;
    const bool looked = reads.ok(frame.window->FindFirstBuildCache(TreeScope_Children, root.Get(), cache.Get(), &view));
    frame.browser = view != nullptr;
    if (view) frame.name = uia::cached_wide(view.Get(), UIA_NamePropertyId).value_or(L"");
    frame.unnamed = !looked || (view && frame.name.empty());
    return frame;
}

// name: the Frame's. nullopt: unknown.
std::optional<bool> is_private(HWND hwnd, const std::wstring& name) {
    wchar_t type[32] = {};
    GetClassNameW(hwnd, type, 32);
    return browser_private::decide(std::wcscmp(type, L"MozillaWindowClass") == 0, uia::exe_name(win32::owner_pid(hwnd)),
                                   win32::wide(win32::window_title(hwnd)), name);
}

bool is_browser(DWORD pid) {
    win32::Handle process = win32::open_process(pid);
    return browser_private::listed(win32::app_id_of(process.Get(), win32::base_name(win32::image_path(process.Get()))));
}

// ---- ax.video_rect

constexpr ULONGLONG kBoxesMs = 500;  // for one call to the browser
constexpr ULONGLONG kBuildMs = 400;  // for a browser to build the tree of a page, which it does once a client reads it
constexpr LONG kVideoSide = 100;     // a smaller one is not watched

// IAccessible2, whose proxy comes with Windows (ia2comproxy.dll).
struct __declspec(uuid("E89F726E-C4F4-4C19-BB19-B647D7FA8478")) __declspec(novtable) Accessible2 : IAccessible {
    virtual void STDMETHODCALLTYPE nRelations() = 0;
    virtual void STDMETHODCALLTYPE relation() = 0;
    virtual void STDMETHODCALLTYPE relations() = 0;
    virtual void STDMETHODCALLTYPE role() = 0;
    virtual void STDMETHODCALLTYPE scrollTo() = 0;
    virtual void STDMETHODCALLTYPE scrollToPoint() = 0;
    virtual void STDMETHODCALLTYPE groupPosition() = 0;
    virtual void STDMETHODCALLTYPE states() = 0;
    virtual void STDMETHODCALLTYPE extendedRole() = 0;
    virtual void STDMETHODCALLTYPE localizedExtendedRole() = 0;
    virtual void STDMETHODCALLTYPE nExtendedStates() = 0;
    virtual void STDMETHODCALLTYPE extendedStates() = 0;
    virtual void STDMETHODCALLTYPE localizedExtendedStates() = 0;
    virtual void STDMETHODCALLTYPE uniqueID() = 0;
    virtual void STDMETHODCALLTYPE windowHandle() = 0;
    virtual void STDMETHODCALLTYPE indexInParent() = 0;
    virtual void STDMETHODCALLTYPE locale() = 0;
    virtual HRESULT STDMETHODCALLTYPE get_attributes(BSTR* attributes) = 0;
};

// Chromium's UIA property with an element's child id in IAccessible.
PROPERTYID child_id_property() {
    static const PROPERTYID id = [] {
        const UIAutomationPropertyInfo info{{0xcc7eeb32, 0x4b62, 0x4f4c, {0xaf, 0xf6, 0x1c, 0x2e, 0x57, 0x52, 0xad, 0x8e}},
                                            L"UniqueId", UIAutomationType_String};
        ComPtr<IUIAutomationRegistrar> registrar;
        PROPERTYID made = 0;
        CoCreateInstance(CLSID_CUIAutomationRegistrar, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&registrar));
        if (registrar) registrar->RegisterProperty(&info, &made);
        return made;
    }();
    return id;
}

struct Page {
    ComPtr<IAccessible> root;
    RECT bounds{};
};

std::vector<Page> pages_of(HWND hwnd) {
    std::vector<Page> pages;
    EnumChildWindows(hwnd, [](HWND child, LPARAM into) -> BOOL {
        wchar_t type[32] = {};
        Page page;
        GetClassNameW(child, type, 32);
        if (std::wcscmp(type, L"Chrome_RenderWidgetHostHWND") == 0 && IsWindowVisible(child) && uia::answers(child) &&
            GetWindowRect(child, &page.bounds) &&
            SUCCEEDED(AccessibleObjectFromWindow(child, static_cast<DWORD>(OBJID_CLIENT), IID_PPV_ARGS(&page.root))) && page.root) {
            reinterpret_cast<std::vector<Page>*>(into)->push_back(page);
        }
        return TRUE;
    }, reinterpret_cast<LPARAM>(&pages));
    return pages;
}

// Null when the element is no <video>.
const Page* page_with_video(const std::vector<Page>& pages, long child_id) {
    for (const Page& page : pages) {
        ComPtr<IDispatch> child;
        ComPtr<IServiceProvider> services;
        ComPtr<Accessible2> element;
        BSTR attributes = nullptr;
        if (SUCCEEDED(page.root->get_accChild(_variant_t(child_id), &child)) && child && SUCCEEDED(child.As(&services)) &&
            SUCCEEDED(services->QueryService(__uuidof(Accessible2), IID_PPV_ARGS(&element))) && element &&
            SUCCEEDED(element->get_attributes(&attributes))) {
            return (L";" + uia::take_wide(attributes)).find(L";tag:video;") == std::wstring::npos ? nullptr : &page;
        }
    }
    return nullptr;
}

// The largest <video> in a Chromium window. UI Automation shows one as a group, as it does any box of a page (HTML-AAM), so
// IAccessible2 tells which it is. A <video> has nothing in it, or has the browser's own controls and takes the focus.
std::optional<RECT> video_in(IUIAutomation* automation, HWND hwnd, IUIAutomationElement* window, Reads& reads) {
    static const uia::Condition box = uia::all_of(
        automation, {uia::of_type(automation, UIA_GroupControlTypeId), condition(automation, UIA_IsOffscreenPropertyId, false),
                     condition(automation, UIA_FrameworkIdPropertyId, uia::kPageFrameworks[0])});
    static const auto cache = [automation] {
        auto made = make_cache(automation, {UIA_BoundingRectanglePropertyId, UIA_IsKeyboardFocusablePropertyId, child_id_property()});
        uia::Condition raw;
        automation->get_RawViewCondition(&raw);
        made->put_TreeFilter(raw.Get());
        made->put_TreeScope(static_cast<TreeScope>(TreeScope_Element | TreeScope_Children));
        return made;
    }();
    struct Box {
        long child_id;
        RECT bounds;
        double area() const { return double(bounds.right - bounds.left) * (bounds.bottom - bounds.top); }
    };
    std::vector<Box> boxes;
    ComPtr<IUIAutomationElementArray> found;
    if (!reads.ok(window->FindAllBuildCache(TreeScope_Descendants, box.Get(), cache.Get(), &found))) return std::nullopt;
    for (const auto& element : elements(found.Get())) {
        RECT r{};
        ComPtr<IUIAutomationElementArray> inside;
        element->get_CachedBoundingRectangle(&r);
        element->GetCachedChildren(&inside);
        if (std::min(r.right - r.left, r.bottom - r.top) >= kVideoSide &&
            (elements(inside.Get()).empty() || uia::cached_bool(element.Get(), UIA_IsKeyboardFocusablePropertyId) == true)) {
            boxes.push_back({std::wcstol(uia::cached_wide(element.Get(), child_id_property()).value_or(L"").c_str(), nullptr, 10), r});
        }
    }
    std::sort(boxes.begin(), boxes.end(), [](const Box& a, const Box& b) { return a.area() > b.area(); });
    const std::vector<Page> pages = boxes.empty() ? std::vector<Page>() : pages_of(hwnd);
    for (const Box& b : boxes) {
        // The part of it scrolled out of the page is not on the screen.
        RECT shown{};
        const Page* page = b.child_id ? page_with_video(pages, b.child_id) : nullptr;
        if (page && IntersectRect(&shown, &b.bounds, &page->bounds)) return shown;
    }
    return std::nullopt;
}

// A browser's window is not searched unless it is known to be a normal one.
Outcome video_read(IUIAutomation* automation, DWORD pid) {
    Reads reads;  // the app is not backed off from: a long page only takes longer to search
    uia::Patience patience(automation, kBoxesMs);
    HWND hwnd = uia::front_window(pid);
    const Frame frame = hwnd ? frame_read(automation, hwnd, reads) : Frame();
    std::optional<RECT> video;
    if (!frame.unnamed && (!(frame.browser || is_browser(pid)) || is_private(hwnd, frame.name) == false)) {
        for (const ULONGLONG until = GetTickCount64() + kBuildMs;; Sleep(50)) {
            video = video_in(automation, hwnd, frame.window.Get(), reads);
            if (video || reads.timed_out || GetTickCount64() >= until) break;
        }
    }
    if (reads.timed_out) return uia::timeout();
    // Another window of the app may have come to the front meanwhile.
    const bool shows = video && uia::front_window(pid) == hwnd;
    return success(json::object({{"rect", shows ? win32::rect(*video) : json::null()}}));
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

bool shows_unread(const tree::Items& items, const tree::Walked& lines, const std::set<std::string>& unread) {
    for (size_t at : lines.items) {
        if (unread.count(tree::key(items.items[at].element.Get()))) return true;
    }
    return false;
}

// The text is not redacted (agentd does that).
Outcome text_read(IUIAutomation* automation, const TextParams& p, const Request& request) {
    HWND hwnd = p.bounds ? matching_window(p.pid, *p.bounds) : uia::front_window(p.pid);
    if (!hwnd) return success(json::object({{"matched", json::boolean(false)}, {"text", json::str("")}}));
    RECT window = win32::frame_rect(hwnd);
    size_t max_scalars = p.focused_level ? kFocusedScalars : kWindowScalars;
    Reads reads{p.pid};
    tree::Items items;
    ComPtr<IUIAutomationElement> focus;
    size_t focused = tree::kNone;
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
        if (focus && uia::secure_or_under(automation, focus.Get(), uia::info(focus.Get()), reads)) focus.Reset();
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
    if (selection.type == json::Type::Str) {
        const std::string head = "selected text: ", flat = tree::flat(selection.s);
        used += uia::scalars(head);
        std::string kept = used < max_scalars ? uia::first_scalars(flat, max_scalars - used) : std::string();
        if (used < max_scalars) parts.push_back(head + kept);
    }
    std::string text;
    for (const std::string& part : parts) text += (text.empty() ? "" : "\n") + part;
    json::Value result = json::object({{"matched", json::boolean(true)}, {"text", json::str(std::move(text))}});
    std::set<size_t> parents;
    bool any_bounds = false;
    for (size_t at : lines.items) {
        parents.insert(items.items[at].parent);
        any_bounds = any_bounds || items.items[at].has_bounds;
    }
    json::Value rects = json::array();
    for (size_t at : lines.items) {
        const tree::Item& item = items.items[at];
        const tree::Node& n = item.node;
        const std::string& label = n.title.empty() ? n.description : n.title;
        const bool shows = (label + n.value).find_first_not_of(" \t\r\n") != std::string::npos;
        if (item.has_bounds && !parents.count(at) && shows) rects.push(win32::rect(item.bounds));
    }
    if (any_bounds) result.set("text_rects", std::move(rects));
    return success(std::move(result));
}

// ---- ax.window_tree

constexpr size_t kTreeLines = limits::ax_window_tree_max_lines, kTreeScalars = limits::ax_window_tree_max_scalars;

json::Value tree_result(bool matched, std::string text, bool truncated, bool secure) {
    return json::object({
        {"matched", json::boolean(matched)},
        {"text", json::str(std::move(text))},
        {"truncated", json::boolean(truncated)},
        {"secure", json::boolean(secure)},
    });
}

struct TreeParams {
    DWORD pid = 0;
    std::optional<RECT> bounds;
};

Outcome tree_read(IUIAutomation* automation, const TreeParams& p, const Request& request) {
    HWND hwnd = p.bounds ? matching_window(p.pid, *p.bounds) : uia::front_window(p.pid);
    if (!hwnd) return success(tree_result(false, "", false, false));
    tree::Read read;
    Outcome walked = tree::walk(automation, hwnd, p.pid, win32::frame_rect(hwnd), true, false, request, read);
    if (!walked.ok) return walked.code == "window_gone" ? unavailable() : walked;
    tree::Walked lines = tree::outline(read.items, tree::Text(), kTreeLines, kTreeScalars, {read.focused});
    lines.truncated = lines.truncated || read.skipped || shows_unread(read.items, lines, read.unread);
    std::string text;
    for (const tree::Line& line : lines.lines) text += (text.empty() ? "" : "\n") + line.text();
    return success(tree_result(true, std::move(text), lines.truncated, read.items.secure));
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

// Whether hwnd shows and is app's, by its app id or its program's file name.
bool window_of(HWND hwnd, const std::string& app) {
    win32::Handle process = win32::open_process(win32::owner_pid(hwnd));
    const std::wstring exe = win32::base_name(win32::image_path(process.Get())), asked = win32::wide(app);
    return IsWindowVisible(hwnd) && (win32::app_id_of(process.Get(), exe) == asked || win32::lower(exe) == asked);
}

constexpr ULONGLONG kPageMs = 400;  // for one search of the window

// The site of the largest page shown in window; "" when no page there has one, nullopt when none was found in time.
std::optional<std::wstring> page_host(IUIAutomation* automation, IUIAutomationElement* window, Reads& reads) {
    static const auto cache = make_cache(automation, {UIA_ControlTypePropertyId, UIA_IsOffscreenPropertyId,
                                                      UIA_BoundingRectanglePropertyId, UIA_ValueValuePropertyId});
    uia::Condition any;
    automation->get_ControlViewCondition(&any);
    std::optional<std::wstring> best;
    double area = 0;
    std::deque<ComPtr<IUIAutomationElement>> queue = {ComPtr<IUIAutomationElement>(window)};
    for (const ULONGLONG until = GetTickCount64() + kPageMs; !queue.empty(); queue.pop_front()) {
        ComPtr<IUIAutomationElementArray> found;
        if (GetTickCount64() >= until ||
            !reads.ok(queue.front()->FindAllBuildCache(TreeScope_Children, any.Get(), cache.Get(), &found))) {
            return area > 0 ? best : std::nullopt;
        }
        for (const auto& element : elements(found.Get())) {
            const Info i = uia::info(element.Get());
            if (i.offscreen) continue;
            if (i.type == UIA_DocumentControlTypeId) {
                const std::wstring address = uia::cached_wide(element.Get(), UIA_ValueValuePropertyId).value_or(L"");
                // Vivaldi's own window is a page too, and docked developer tools: the site is another's.
                const bool own = address.rfind(L"chrome-extension:", 0) == 0 || address.rfind(L"devtools:", 0) == 0;
                const auto host = address.empty() || own ? std::nullopt : browser_private::host(address);
                const double size = double(i.bounds.right - i.bounds.left) * (i.bounds.bottom - i.bounds.top);
                if (host && !host->empty()) {
                    if (size > area) best = host, area = size;
                    continue;
                }
                if (host && !best) best = host;
            }
            queue.push_back(element);
        }
    }
    return best;
}

struct Tab {
    std::wstring name;
    bool unnamed = false;  // the browser's name of the window, which tells a private one, was not read
    std::optional<std::wstring> host;
};

// The host is the address bar's, found by its view class name; pages: else by the pages in the window.
void tab_read(IUIAutomation* automation, HWND hwnd, DWORD pid, bool pages, Tab& tab) {
    Reads reads{pid};
    const Frame frame = frame_read(automation, hwnd, reads);
    tab.name = frame.name;
    tab.unnamed = frame.unnamed;
    if (!frame.window || reads.timed_out) return;
    auto cache = make_cache(automation, {UIA_ValueValuePropertyId, UIA_IsPasswordPropertyId}, AutomationElementMode_None);
    uia::Condition bar = condition(automation, UIA_ClassNamePropertyId, L"OmniboxViewViews");
    ComPtr<IUIAutomationElement> omnibox;
    // Without Chromium's view the search would go through a whole page for nothing.
    if (frame.browser || !pages) reads.ok(frame.window->FindFirstBuildCache(TreeScope_Descendants, bar.Get(), cache.Get(), &omnibox));
    if (omnibox && uia::cached_bool(omnibox.Get(), UIA_IsPasswordPropertyId) == false) {
        const auto address = uia::cached_wide(omnibox.Get(), UIA_ValueValuePropertyId);
        if (address) tab.host = browser_private::host(*address);
    }
    if (pages && !tab.host && !reads.timed_out) tab.host = page_host(automation, frame.window.Get(), reads);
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
        if (w.layer == 0 && !input_host) continue;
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
    const std::optional<win32::Window> w = win32::window_at(params, false);
    if (!w) return success(json::object({{"pid", json::null()}, {"chain", json::array()}}));
    if (uia::skipped(w->pid)) return uia::timeout();
    const json::Value& point = *params.get("point");
    return uia::on_uia(uia::kProbeMs, w->pid,
                       [hwnd = w->hwnd, pid = w->pid, p = POINT{std::lround(point.get("x")->n), std::lround(point.get("y")->n)}](
                           IUIAutomation* automation) { return hit_read(automation, hwnd, pid, p); });
}

Outcome ax_video_rect(const json::Value& params) {
    DWORD pid = uia::live_pid(*params.get("pid"));
    if (!pid) return uia::gone();
    // Also right after a read of the tab that timed out: the shell asks again only once the window changes.
    return uia::on_uia(uia::kVideoMs, 0, [pid](IUIAutomation* automation) { return video_read(automation, pid); });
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
    const json::Value* asked = params.get("window_id");
    if (!asked && app != "msedge.exe" && app != "chrome.exe") return success(std::move(result));
    HWND hwnd = asked ? reinterpret_cast<HWND>(static_cast<uintptr_t>(asked->i)) : browser_window(win32::wide(app).c_str());
    if (!hwnd) return failure("process_gone", "the browser has no window");
    if (asked && !window_of(hwnd, app)) return success(std::move(result));
    DWORD pid = win32::owner_pid(hwnd);
    if (uia::skipped(pid) || !uia::available()) return success(std::move(result));
    std::shared_ptr<Request> request = this_request();
    std::shared_ptr<Tab> tab;
    // A browser builds the tree of its pages once a client reads it.
    for (const ULONGLONG until = GetTickCount64() + uia::kTabMs;; Sleep(100)) {
        tab = std::make_shared<Tab>();
        if (!uia::call(static_cast<DWORD>(until - GetTickCount64()), pid, [=](IUIAutomation* automation) {
                tab_read(automation, hwnd, pid, asked != nullptr, *tab);
            })) {
            return success(std::move(result));
        }
        if (!asked || tab->host || !request->open || GetTickCount64() + 2 * kPageMs > until) break;
    }
    result.set("window_id", win32::handle_id(hwnd));
    std::optional<bool> known = is_private(hwnd, tab->name);
    if (tab->unnamed && !known) tab->host.reset();
    // Every normal window has an address bar: without a readable one the state is unknown.
    if (!tab->host && known == false) known.reset();
    result.set("incognito", known ? json::boolean(*known) : json::null());
    if (tab->host && (asked ? known != true : known == false && !tab->host->empty())) {
        result.set("url_host", json::str(win32::utf8(win32::lower(*tab->host))));
    }
    return success(std::move(result));
}
