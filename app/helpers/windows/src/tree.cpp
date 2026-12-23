#include "tree.h"

#include <algorithm>
#include <set>
#include <utility>

namespace tree {
namespace {

using uia::cached_bool;
using uia::cached_int;
using uia::elements;
using uia::Reads;

// Above this many old-by-new line pairs the changed middle is all - lines, then all + lines.
constexpr size_t kDiffCells = 4000000;
// After it the values are not asked for.
constexpr ULONGLONG kWalkMs = c12_generated::limits::control_observe_walk_ms;
// After it no more of a window's subtrees read one at a time are asked for.
constexpr ULONGLONG kSplitMs = 1500;
constexpr int kOwnerDepth = 32;  // ancestors searched for an element's line

// Of more than over children only the first head, the last tail and the pinned ones show.
struct Cut {
    size_t over = SIZE_MAX, head = 0, tail = 0;
};

constexpr Cut kCuts[] = {Cut(), {30, 20, 5}, {12, 8, 2}};

// AXStaticText -> static text.
std::string role_words(const std::string& role) {
    std::string name;
    char previous = 0;
    for (char c : role.compare(0, 2, "AX") == 0 ? role.substr(2) : role) {
        bool upper = c >= 'A' && c <= 'Z';
        if (upper && ((previous >= 'a' && previous <= 'z') || (previous >= '0' && previous <= '9'))) name += ' ';
        name += upper ? static_cast<char>(c - 'A' + 'a') : c;
        previous = c;
    }
    return name;
}

bool value_role(const std::string& role) {
    static const std::set<std::string> roles = {"AXStaticText", "AXTextField", "AXTextArea", "AXComboBox",
                                                "AXCheckBox", "AXRadioButton", "AXPopUpButton"};
    return roles.count(role) > 0;
}

std::pair<std::string, std::string> describe(const Node& node, const Text& text) {
    const std::string none;
    const std::string& title = text.names ? node.title : none;
    const std::string& description = text.names ? node.description : none;
    std::string head = role_words(node.role);
    const std::string& label = !title.empty() ? title : description;
    if (!label.empty()) head += " " + flat(uia::first_scalars(label, text.title_scalars));
    std::string tail;
    if (text.names && !node.secure && value_role(node.role) && !node.value.empty()) {
        tail += ", Value: " + flat(uia::first_scalars(node.value, text.value_scalars));
    }
    if (!title.empty() && !description.empty() && description != title) {
        tail += ", Description: " + flat(uia::first_scalars(description, text.title_scalars));
    }
    if (node.selected) tail += " (selected)";
    if (node.disabled) tail += " (disabled)";
    if (node.expanded >= 0) tail += node.expanded ? " (expanded)" : " (collapsed)";
    if (node.total) {
        tail += " (showing " + std::to_string(node.first) + "-" + std::to_string(node.last) + " of " +
                std::to_string(node.total) + " items)";
    }
    return {head, tail};
}

bool structural(CONTROLTYPEID type) {
    return type == UIA_PaneControlTypeId || type == UIA_GroupControlTypeId || type == UIA_CustomControlTypeId ||
           type == UIA_ImageControlTypeId || type == UIA_DataItemControlTypeId ||
           type == UIA_SeparatorControlTypeId || type == UIA_ThumbControlTypeId;
}

std::string trimmed(const std::string& text) {
    size_t start = text.find_first_not_of(" \t\r\n"), end = text.find_last_not_of(" \t\r\n");
    return start == std::string::npos ? std::string() : text.substr(start, end - start + 1);
}

// A web button "Send" over a text "Send"; only under a line that can be pressed, else short texts would vanish.
bool repeats_parent(const Item& item, bool childless, size_t parent, const Items& items) {
    if (!childless || parent == kNone || !items.items[parent].press ||
        (item.type != UIA_TextControlTypeId && item.type != UIA_ImageControlTypeId)) {
        return false;
    }
    const Item& above = items.items[parent];
    std::string name = above.type == UIA_TextControlTypeId ? above.node.value : above.node.title;
    if (name.empty()) name = above.node.description;
    bool any = false;
    for (const std::string* own : {&item.node.title, &item.node.description, &item.node.value}) {
        std::string text = trimmed(*own);
        if (text.empty()) continue;
        if (name.find(text) == std::string::npos) return false;
        any = true;
    }
    return any;
}

std::vector<ComPtr<IUIAutomationElement>> children(IUIAutomationElement* element) {
    ComPtr<IUIAutomationElementArray> found;
    if (FAILED(element->GetCachedChildren(&found))) return {};
    return elements(found.Get());
}

bool text_control(CONTROLTYPEID type) {
    return type == UIA_EditControlTypeId || type == UIA_DocumentControlTypeId || type == UIA_ComboBoxControlTypeId;
}

// Of a list with items off screen, kids are the others. The caller has checked !secure.
Node build_node(IUIAutomationElement* element, const uia::Info& info, const std::string& at,
                const std::map<std::string, std::string>& values,
                const std::vector<ComPtr<IUIAutomationElement>>* override_children,
                std::vector<ComPtr<IUIAutomationElement>>& kids) {
    const CONTROLTYPEID type = info.type;
    Node node;
    node.role = uia::role(type);
    BOOL on = TRUE;
    node.disabled = SUCCEEDED(element->get_CachedIsEnabled(&on)) && !on;
    std::string name = win32::utf8(info.name);
    node.description = win32::utf8(info.help);
    (type == UIA_TextControlTypeId ? node.value : node.title) = name;
    if (text_control(type) && !at.empty()) {
        auto found = values.find(at);
        if (found != values.end()) node.value = found->second;
    }
    std::string switched = tree::state(element, type);
    if (!switched.empty()) node.value = switched;
    // A toggle button or switch, which UIA calls a Button, is AppKit's check box.
    if (!switched.empty() && type == UIA_ButtonControlTypeId) node.role = "AXCheckBox";
    node.selected = type != UIA_RadioButtonControlTypeId && type != UIA_TabItemControlTypeId &&
                    cached_bool(element, UIA_SelectionItemIsSelectedPropertyId) == true;
    std::optional<int> state = cached_int(element, UIA_ExpandCollapseExpandCollapseStatePropertyId);
    if (state && state != ExpandCollapseState_LeafNode) node.expanded = state != ExpandCollapseState_Collapsed;
    if (override_children) {
        kids = *override_children;
    } else {
        kids = children(element);
        if (type == UIA_ListControlTypeId || type == UIA_TreeControlTypeId || type == UIA_DataGridControlTypeId ||
            type == UIA_TableControlTypeId) {
            std::vector<ComPtr<IUIAutomationElement>> shown;
            size_t first = 0;
            for (size_t k = 0; k < kids.size(); ++k) {
                BOOL off = FALSE;
                if (SUCCEEDED(kids[k]->get_CachedIsOffscreen(&off)) && off) continue;
                if (shown.empty()) first = k;
                shown.push_back(kids[k]);
            }
            if (!shown.empty() && shown.size() < kids.size()) {
                node.first = first + 1;
                node.last = std::min(first + shown.size(), kids.size());
                node.total = kids.size();
                kids = std::move(shown);
            }
        }
    }
    return node;
}

// The index pairs of a longest common subsequence of a and b.
std::vector<std::pair<size_t, size_t>> common_lines(const std::vector<std::string>& a,
                                                    const std::vector<std::string>& b) {
    if (a.empty() || b.empty() || a.size() * b.size() > kDiffCells) return {};
    std::map<std::string, int> codes;
    std::vector<int> x, y;
    for (const std::string& line : a) x.push_back(codes.emplace(line, static_cast<int>(codes.size())).first->second);
    for (const std::string& line : b) {
        auto found = codes.find(line);
        y.push_back(found == codes.end() ? -1 : found->second);
    }
    size_t width = y.size() + 1;
    std::vector<int32_t> lengths((x.size() + 1) * width, 0);
    for (size_t i = x.size(); i-- > 0;) {
        for (size_t j = y.size(); j-- > 0;) {
            lengths[i * width + j] = x[i] == y[j] ? lengths[(i + 1) * width + j + 1] + 1
                                                  : std::max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
        }
    }
    std::vector<std::pair<size_t, size_t>> pairs;
    for (size_t i = 0, j = 0; i < x.size() && j < y.size();) {
        if (x[i] == y[j]) {
            pairs.emplace_back(i++, j++);
        } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) {
            ++i;
        } else {
            ++j;
        }
    }
    return pairs;
}

// A line that does not fit max_lines or max_scalars ends the lines, truncated.
Walked render(const Items& items, const Text& text, size_t max_lines, size_t max_scalars, const Cut& cut,
              const std::vector<bool>& pinned) {
    Walked out;
    out.line_of.assign(items.items.size(), kNone);
    struct Entry {
        size_t item, depth, more;  // more > 0: the line of that many left-out siblings
    };
    std::vector<Entry> stack;
    auto push = [&](const std::vector<size_t>& row, size_t depth) {
        std::vector<Entry> shown;
        size_t gap = 0;
        for (size_t k = 0; k < row.size(); ++k) {
            if (row.size() <= cut.over || k < cut.head || k + cut.tail >= row.size() ||
                (row[k] < pinned.size() && pinned[row[k]])) {
                if (gap) shown.push_back({kNone, depth, gap});
                gap = 0;
                shown.push_back({row[k], depth, 0});
            } else {
                ++gap;
            }
        }
        if (gap) shown.push_back({kNone, depth, gap});
        stack.insert(stack.end(), shown.rbegin(), shown.rend());
    };
    push(items.roots, 0);
    size_t used = 0;
    while (!stack.empty()) {
        if (out.lines.size() >= max_lines) {
            out.truncated = true;
            break;
        }
        Entry entry = stack.back();
        stack.pop_back();
        Line line;
        line.depth = entry.depth;
        if (entry.more) {
            line.numbered = false;
            line.head = "… " + std::to_string(entry.more) + " more";
        } else {
            std::pair<std::string, std::string> parts = describe(items.items[entry.item].node, text);
            line.id = out.items.size();
            line.head = std::move(parts.first);
            line.tail = std::move(parts.second);
        }
        size_t cost = uia::scalars(line.text()) + 1;
        if (used + cost > max_scalars) {
            out.truncated = true;
            break;
        }
        used += cost;
        out.lines.push_back(std::move(line));
        if (entry.more) continue;
        const Item& item = items.items[entry.item];
        out.line_of[entry.item] = out.items.size();
        out.items.push_back(entry.item);
        push(item.children, entry.depth + 1);
    }
    return out;
}

size_t item_of(IUIAutomation* automation, ComPtr<IUIAutomationElement> element, const Items& items,
               IUIAutomationCacheRequest* cache, Reads& reads) {
    ComPtr<IUIAutomationTreeWalker> walker;
    if (FAILED(automation->get_ControlViewWalker(&walker))) return kNone;
    for (int depth = 0; element && depth < kOwnerDepth; ++depth) {
        auto found = items.keys.find(key(element.Get()));
        if (found != items.keys.end()) return found->second;
        ComPtr<IUIAutomationElement> parent;
        if (!reads.ok(walker->GetParentElementBuildCache(element.Get(), cache, &parent))) return kNone;
        element = parent;
    }
    return kNone;
}

struct Cached {
    ComPtr<IUIAutomationElement> element;
    size_t parent = kNone;
    CONTROLTYPEID type = 0;
    bool secure = false;        // a password control (uia::secure)
    bool holds_secure = false;  // one is under it
};

// root's cached subtree, each element after its parent, without what is under a password control.
std::vector<Cached> cached_subtree(IUIAutomationElement* root) {
    std::vector<Cached> nodes;
    std::vector<std::pair<ComPtr<IUIAutomationElement>, size_t>> stack = {{ComPtr<IUIAutomationElement>(root), kNone}};
    while (!stack.empty()) {
        auto [element, parent] = std::move(stack.back());
        stack.pop_back();
        uia::Info info = uia::info(element.Get());
        size_t index = nodes.size();
        nodes.push_back({element, parent, info.type, info.secure, false});
        if (info.secure) continue;
        for (const auto& child : children(element.Get())) stack.push_back({child, index});
    }
    for (size_t i = nodes.size(); i-- > 1;) {
        if (nodes[i].secure || nodes[i].holds_secure) nodes[nodes[i].parent].holds_secure = true;
    }
    return nodes;
}

// A Document's text holds its descendants', so one over a password control keeps none. False when out of time.
bool read_documents(const std::vector<Cached>& nodes, DWORD pid, ULONGLONG started, bool skip_live,
                    std::map<std::string, std::string>& values, std::set<std::string>& unread) {
    bool complete = !skip_live;
    for (const Cached& node : nodes) {
        if (node.secure || node.type != UIA_DocumentControlTypeId) continue;
        std::string at = key(node.element.Get());
        if (at.empty()) continue;
        if (node.holds_secure) {
            values.erase(at);
            unread.insert(at);
            continue;
        }
        auto found = values.find(at);
        if (found != values.end() && !found->second.empty()) continue;
        if (cached_bool(node.element.Get(), UIA_IsTextPatternAvailablePropertyId) == false &&
            cached_bool(node.element.Get(), UIA_IsValuePatternAvailablePropertyId) == false) {
            unread.insert(at);
            continue;
        }
        if (!complete || GetTickCount64() - started > kWalkMs) {
            complete = false;
            continue;
        }
        Reads reads{pid};
        uia::Info info;
        info.type = node.type;
        bool missed = false;
        json::Value text = uia::value_text(node.element.Get(), info, uia::kMaxTextUnits, reads, nullptr, &missed);
        if (reads.timed_out) {
            complete = false;
            continue;
        }
        if (text.type == json::Type::Str) values[at] = text.s;
        if (missed) unread.insert(at);
    }
    return complete;
}

}  // namespace

std::string state(IUIAutomationElement* element, CONTROLTYPEID type) {
    // An element without the pattern may still answer the property's default, indeterminate.
    if (cached_bool(element, UIA_IsTogglePatternAvailablePropertyId) == true) {
        if (auto toggled = cached_int(element, UIA_ToggleToggleStatePropertyId)) return std::to_string(*toggled);
    }
    if (type == UIA_RadioButtonControlTypeId || type == UIA_TabItemControlTypeId) {
        if (auto selected = cached_bool(element, UIA_SelectionItemIsSelectedPropertyId)) return *selected ? "1" : "0";
    }
    return {};
}

ComPtr<IUIAutomationCacheRequest> cache_request(IUIAutomation* automation, TreeScope scope) {
    static std::map<TreeScope, ComPtr<IUIAutomationCacheRequest>> made;
    ComPtr<IUIAutomationCacheRequest>& kept = made[scope];
    if (kept) return kept;
    // What is under a password control that is no control element would come up in its place: it is in to be left out.
    uia::Condition control_view;
    automation->get_ControlViewCondition(&control_view);
    uia::Condition seen =
        uia::any_of(automation, {control_view, uia::condition(automation, UIA_IsPasswordPropertyId, true)});
    ComPtr<IUIAutomationCacheRequest> cache = uia::make_cache(
        automation, {UIA_ControlTypePropertyId, UIA_NamePropertyId, UIA_HelpTextPropertyId, UIA_ClassNamePropertyId,
                     UIA_IsPasswordPropertyId, UIA_IsEnabledPropertyId, UIA_IsOffscreenPropertyId,
                     UIA_RuntimeIdPropertyId, UIA_ToggleToggleStatePropertyId, UIA_IsTogglePatternAvailablePropertyId,
                     UIA_SelectionItemIsSelectedPropertyId, UIA_ExpandCollapseExpandCollapseStatePropertyId,
                     UIA_ValueIsReadOnlyPropertyId, UIA_FrameworkIdPropertyId, UIA_BoundingRectanglePropertyId,
                     UIA_IsInvokePatternAvailablePropertyId, UIA_IsExpandCollapsePatternAvailablePropertyId,
                     UIA_IsSelectionItemPatternAvailablePropertyId, UIA_IsValuePatternAvailablePropertyId,
                     UIA_IsTextPatternAvailablePropertyId});
    if (!seen || !cache || FAILED(cache->put_TreeFilter(seen.Get())) || FAILED(cache->put_TreeScope(scope))) {
        return nullptr;
    }
    return kept = cache;
}

std::string key(IUIAutomationElement* element) {
    _variant_t value = uia::cached(element, UIA_RuntimeIdPropertyId);
    // runtime_key takes the array.
    return value.vt == (VT_ARRAY | VT_I4) ? uia::runtime_key(value.Detach().parray) : std::string();
}

PATTERNID press_pattern(IUIAutomationElement* element) {
    auto has = [&](PROPERTYID property) { return cached_bool(element, property) == true; };
    if (has(UIA_IsInvokePatternAvailablePropertyId)) return UIA_InvokePatternId;
    if (has(UIA_IsTogglePatternAvailablePropertyId)) return UIA_TogglePatternId;
    if (has(UIA_IsExpandCollapsePatternAvailablePropertyId) &&
        cached_int(element, UIA_ExpandCollapseExpandCollapseStatePropertyId) != ExpandCollapseState_LeafNode) {
        return UIA_ExpandCollapsePatternId;
    }
    return has(UIA_IsSelectionItemPatternAvailablePropertyId) ? UIA_SelectionItemPatternId : 0;
}

namespace {

// No password control's value is asked for. UIA matches words as substrings: "Shipping" is then read on its own.
bool read_values(IUIAutomation* automation, IUIAutomationElement* root, uia::Reads& reads,
                 std::map<std::string, std::string>& values) {
    const std::vector<const wchar_t*>& words = c12_generated::secure_words();
    static const auto cache =
        uia::make_cache(automation, {UIA_RuntimeIdPropertyId, UIA_ValueValuePropertyId}, AutomationElementMode_None);
    static const uia::Condition field = uia::all_of(
        automation, {uia::condition(automation, UIA_IsPasswordPropertyId, false),
                     uia::condition(automation, UIA_IsValuePatternAvailablePropertyId, true),
                     uia::any_of(automation, {uia::of_type(automation, UIA_EditControlTypeId),
                                              uia::of_type(automation, UIA_DocumentControlTypeId),
                                              uia::of_type(automation, UIA_ComboBoxControlTypeId)})});
    static const uia::Condition named =
        uia::secure_keyword(automation, {UIA_ClassNamePropertyId, UIA_NamePropertyId, UIA_HelpTextPropertyId});
    static const uia::Condition plain = uia::all_of(automation, {field, uia::none_of(automation, {named})});
    static const uia::Condition with_word =
        uia::all_of(automation, {field, uia::any_of(automation, {uia::holds(automation, UIA_NamePropertyId, words),
                                                                 uia::holds(automation, UIA_HelpTextPropertyId, words)})});
    if (!plain || !with_word) return false;
    ComPtr<IUIAutomationElementArray> found, worded;
    if (!reads.ok(root->FindAllBuildCache(TreeScope_Subtree, plain.Get(), cache.Get(), &found))) return false;
    for (const auto& element : elements(found.Get())) {
        std::string at = key(element.Get());
        if (!at.empty()) values[at] = win32::utf8(uia::cached_wide(element.Get(), UIA_ValueValuePropertyId).value_or(L""));
    }
    if (!reads.ok(root->FindAllBuildCache(TreeScope_Subtree, with_word.Get(), uia::cache_request(automation), &worded))) {
        return false;
    }
    // Each is judged again as it is right before its value is read; the first timeout ends the reads.
    for (const auto& found_one : elements(worded.Get())) {
        ComPtr<IUIAutomationElement> element;
        if (!reads.ok(found_one->BuildUpdatedCache(uia::cache_request(automation), &element)) || !element ||
            uia::info(element.Get()).secure) {
            if (reads.timed_out) return false;
            continue;
        }
        SAFEARRAY* id = nullptr;
        _variant_t value;
        std::string at = reads.ok(element->GetRuntimeId(&id)) ? uia::runtime_key(id) : std::string();
        if (!at.empty() && reads.ok(element->GetCurrentPropertyValue(UIA_ValueValuePropertyId, &value)) &&
            value.vt == VT_BSTR) {
            values[at] = win32::utf8(std::wstring(value.bstrVal, SysStringLen(value.bstrVal)));
        }
        if (reads.timed_out) return false;
    }
    return true;
}

}  // namespace

Items gather(IUIAutomationElement* root, const std::map<std::string, std::string>& values, const Rules& rules,
             const std::vector<ComPtr<IUIAutomationElement>>* root_children) {
    Items out;
    struct Entry {
        ComPtr<IUIAutomationElement> element;
        size_t parent;  // the item its line goes under
    };
    std::vector<Entry> stack = {{ComPtr<IUIAutomationElement>(root), kNone}};
    while (!stack.empty()) {
        Entry entry = std::move(stack.back());
        stack.pop_back();
        IUIAutomationElement* element = entry.element.Get();
        uia::Info info = uia::info(element);
        if (info.secure) {
            out.secure = true;
            continue;
        }
        if (info.offscreen || (info.has_bounds && !uia::intersects(rules.window, info.bounds))) continue;
        std::vector<ComPtr<IUIAutomationElement>> kids;
        Item item;
        item.type = info.type;
        item.bounds = info.bounds;
        item.has_bounds = info.has_bounds;
        std::string at = key(element);
        item.node = build_node(element, info, at, values, element == root ? root_children : nullptr, kids);
        item.press = press_pattern(element);
        item.chosen = cached_bool(element, UIA_SelectionItemIsSelectedPropertyId) == true;
        const Node& n = item.node;
        bool kept = n.selected || item.chosen || (!at.empty() && at == rules.focused);
        bool gives_place = !kept && ((structural(item.type) && n.title.empty() && n.description.empty() &&
                                      n.value.empty() && !item.press) ||
                                     repeats_parent(item, kids.empty(), entry.parent, out));
        if (gives_place) {
            if (!at.empty()) out.keys[at] = entry.parent;
            for (auto kid = kids.rbegin(); kid != kids.rend(); ++kid) stack.push_back({*kid, entry.parent});
            continue;
        }
        size_t index = out.items.size();
        item.element = entry.element;
        item.parent = entry.parent;
        (entry.parent == kNone ? out.roots : out.items[entry.parent].children).push_back(index);
        if (!at.empty()) out.keys[at] = index;
        out.items.push_back(std::move(item));
        for (auto kid = kids.rbegin(); kid != kids.rend(); ++kid) stack.push_back({*kid, index});
    }
    return out;
}

Outcome walk(IUIAutomation* automation, HWND hwnd, DWORD pid, const RECT& window, bool values, bool pointer,
             const Request& request, Read& out) {
    ULONGLONG started = GetTickCount64();
    static const auto id_only = uia::make_cache(automation, {UIA_RuntimeIdPropertyId});
    ComPtr<IUIAutomationCacheRequest> whole = cache_request(automation, TreeScope_Subtree);
    ComPtr<IUIAutomationCacheRequest> one = cache_request(automation, TreeScope_Element);
    if (!whole || !one) return failure("internal", "cannot make a UIA cache request");
    Reads reads{pid};
    ComPtr<IUIAutomationElement> root;
    std::vector<ComPtr<IUIAutomationElement>> parts;
    bool split = false;
    if (!reads.ok(automation->ElementFromHandleBuildCache(hwnd, whole.Get(), &root)) || !root) {
        if (!reads.timed_out) return failure("window_gone", "UI Automation has no element of that window");
        // A subtree did not answer in time: the window's children one at a time.
        ComPtr<IUIAutomationCacheRequest> shallow =
            cache_request(automation, static_cast<TreeScope>(TreeScope_Element | TreeScope_Children));
        Reads again{pid};
        if (!shallow || !again.ok(automation->ElementFromHandleBuildCache(hwnd, shallow.Get(), &root)) || !root) {
            return again.timed_out ? uia::timeout()
                                   : failure("window_gone", "UI Automation has no element of that window");
        }
        split = true;
        for (const auto& child : children(root.Get())) {
            if (GetTickCount64() - started >= kSplitMs || !request.open) {
                out.skipped = true;
                break;
            }
            Reads part{pid};
            ComPtr<IUIAutomationElement> full;
            if (part.ok(child->BuildUpdatedCache(whole.Get(), &full)) && full) {
                parts.push_back(full);
            } else {
                out.skipped = true;
            }
        }
    }
    if (!request.open) return failure("cancelled", "the request was answered before the window was read");
    std::map<std::string, std::string> read;
    if (values) {
        for (const auto& from : split ? parts : std::vector<ComPtr<IUIAutomationElement>>{root}) {
            if (!request.open) return failure("cancelled", "the request was answered before the window was read");
            std::vector<Cached> nodes = cached_subtree(from.Get());
            bool need_values = std::any_of(nodes.begin(), nodes.end(), [](const Cached& node) {
                return !node.secure && text_control(node.type) &&
                       cached_bool(node.element.Get(), UIA_IsValuePatternAvailablePropertyId) != false;
            });
            bool skip_live = false;
            if (need_values) {
                Reads asked{pid};
                if (GetTickCount64() - started > kWalkMs || !read_values(automation, from.Get(), asked, read)) {
                    out.skipped = true;
                    skip_live = true;
                }
            }
            if (!read_documents(nodes, pid, started, skip_live, read, out.unread)) out.skipped = true;
        }
    }
    if (!request.open) return failure("cancelled", "the request was answered before the window was read");
    // The focus is the app's in front: a timeout of it is not another app's, nor is it in another app's window.
    const bool in_front = win32::owner_pid(GetForegroundWindow()) == pid;
    Reads after{in_front ? pid : 0};
    ComPtr<IUIAutomationElement> hit;
    if (!after.ok(automation->GetFocusedElementBuildCache(one.Get(), &out.focus))) {
        out.skipped = out.skipped || after.timed_out;
    }
    POINT p{};
    if (pointer && !after.timed_out && GetCursorPos(&p) && PtInRect(&window, p)) {
        if (win32::root_at(p) == hwnd) after.ok(automation->ElementFromPointBuildCache(p, id_only.Get(), &hit));
    }
    Rules rules;
    rules.window = window;
    if (out.focus) rules.focused = key(out.focus.Get());
    out.items = gather(root.Get(), read, rules, split ? &parts : nullptr);
    if (in_front && !after.timed_out) out.focused = item_of(automation, out.focus, out.items, id_only.Get(), after);
    if (!after.timed_out) out.pointed = item_of(automation, hit, out.items, id_only.Get(), after);
    return success(json::object());
}

Walked outline(const Items& items, const Text& text, size_t max_lines, size_t max_scalars,
               const std::vector<size_t>& held) {
    std::vector<bool> pinned(items.items.size(), false);
    for (size_t at : held) {
        for (; at != kNone && !pinned[at]; at = items.items[at].parent) pinned[at] = true;
    }
    for (size_t k = 0; k < items.items.size(); ++k) {
        if (!items.items[k].chosen) continue;
        for (size_t at = k; at != kNone && !pinned[at]; at = items.items[at].parent) pinned[at] = true;
    }
    Walked walked;
    for (const Cut& cut : kCuts) {
        walked = render(items, text, max_lines, max_scalars, cut, pinned);
        if (!walked.truncated) break;
    }
    return walked;
}

std::string flat(const std::string& text) {
    std::string out;
    for (size_t k = 0; k < text.size(); ++k) {
        if (text[k] == '\r' || text[k] == '\n') {
            out += "\\n";
            if (text[k] == '\r' && k + 1 < text.size() && text[k + 1] == '\n') ++k;
        } else {
            out += text[k] == '\t' ? ' ' : text[k];
        }
    }
    return out;
}

std::vector<std::string> diff(const std::vector<Line>& old, const std::vector<Line>& now) {
    size_t prefix = 0, suffix = 0;
    while (prefix < old.size() && prefix < now.size() && old[prefix].key() == now[prefix].key()) ++prefix;
    while (suffix < old.size() - prefix && suffix < now.size() - prefix &&
           old[old.size() - 1 - suffix].key() == now[now.size() - 1 - suffix].key()) {
        ++suffix;
    }
    std::vector<const Line*> a, b;
    std::vector<std::string> a_keys, b_keys;
    for (size_t k = prefix; k < old.size() - suffix; ++k) {
        a.push_back(&old[k]);
        a_keys.push_back(old[k].key());
    }
    for (size_t k = prefix; k < now.size() - suffix; ++k) {
        b.push_back(&now[k]);
        b_keys.push_back(now[k].key());
    }
    std::vector<std::pair<size_t, size_t>> pairs = common_lines(a_keys, b_keys);
    pairs.emplace_back(a.size(), b.size());
    std::vector<std::string> out;
    size_t i = 0, j = 0;
    for (const auto& pair : pairs) {
        size_t gone = pair.first - i, came = pair.second - j;
        for (size_t k = 0; k < std::max(gone, came); ++k) {
            const Line* was = k < gone ? a[i + k] : nullptr;
            const Line* is = k < came ? b[j + k] : nullptr;
            if (was && is && was->place() == is->place()) {
                out.push_back("~" + is->text());
                continue;
            }
            if (was) out.push_back("-" + was->text());
            if (is) out.push_back("+" + is->text());
        }
        i = pair.first + 1;
        j = pair.second + 1;
    }
    return out;
}

}  // namespace tree
