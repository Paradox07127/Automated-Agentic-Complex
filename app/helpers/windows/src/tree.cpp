// The window tree control.observe, ax.window_tree and ax.window_text share (tree.h).
#include "tree.h"

#include <algorithm>
#include <set>
#include <utility>

namespace tree {
namespace {

using uia::cached_flag;
using uia::elements;
using uia::Reads;

// Above this many old-by-new line pairs the changed middle is all - lines, then all + lines.
constexpr size_t kDiffCells = 4000000;
// After it the values are not asked for.
constexpr ULONGLONG kWalkMs = c12_generated::limits::control_observe_walk_ms;
// After it no more of a window's subtrees read one at a time are asked for.
constexpr ULONGLONG kSplitMs = 1500;
constexpr int kOwnerDepth = 32;  // ancestors searched for an element's line

// A container with more than over child lines shows its first head and last tail children and the pinned ones, and
// one unnumbered line for each run of the others.
struct Cut {
    size_t over = SIZE_MAX, head = 0, tail = 0;
};

// The window's lines whole, then with the middle of runs of over 30 siblings left out, then of over 12.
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

// The types the walk gives no line when they have nothing of their own (Rules).
bool structural(CONTROLTYPEID type) {
    return type == UIA_PaneControlTypeId || type == UIA_GroupControlTypeId || type == UIA_CustomControlTypeId ||
           type == UIA_ImageControlTypeId || type == UIA_DataItemControlTypeId ||
           type == UIA_SeparatorControlTypeId || type == UIA_ThumbControlTypeId;
}

std::string trimmed(const std::string& text) {
    size_t start = text.find_first_not_of(" \t\r\n"), end = text.find_last_not_of(" \t\r\n");
    return start == std::string::npos ? std::string() : text.substr(start, end - start + 1);
}

// A Text or Image control without children whose every name, description and value is in the name of the line it goes
// under, when that line can be pressed (a web button "Send" over a text "Send"). Under a line that cannot, such as the
// window's, a short text would vanish into any longer name.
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

// UIA thread only: cached IUIAutomationCacheRequest, condition and walker objects reused across calls.
struct TreeCaches {
    std::map<std::pair<bool, int>, ComPtr<IUIAutomationCacheRequest>> requests;
    ComPtr<IUIAutomationCacheRequest> runtime_id;
    ComPtr<IUIAutomationCacheRequest> values_cache;
    ComPtr<IUIAutomationCondition> values_cond;
    ComPtr<IUIAutomationCondition> worded_cond;
    ComPtr<IUIAutomationTreeWalker> control_walker;
};

TreeCaches g_tree_caches;

IUIAutomationCacheRequest* runtime_id_cache(IUIAutomation* automation) {
    TreeCaches& caches = g_tree_caches;
    if (!caches.runtime_id) {
        ComPtr<IUIAutomationCacheRequest> cache;
        if (SUCCEEDED(automation->CreateCacheRequest(&cache)) && cache &&
            SUCCEEDED(cache->put_TreeScope(TreeScope_Element)) &&
            SUCCEEDED(cache->AddProperty(UIA_RuntimeIdPropertyId))) {
            caches.runtime_id = cache;
        }
    }
    return caches.runtime_id.Get();
}

IUIAutomationTreeWalker* control_walker(IUIAutomation* automation) {
    TreeCaches& caches = g_tree_caches;
    if (!caches.control_walker) automation->get_ControlViewWalker(&caches.control_walker);
    return caches.control_walker.Get();
}

bool cached_int(IUIAutomationElement* element, PROPERTYID property, int& out) {
    VARIANT value;
    VariantInit(&value);
    bool found = SUCCEEDED(element->GetCachedPropertyValue(property, &value)) && value.vt == VT_I4;
    if (found) out = value.lVal;
    VariantClear(&value);
    return found;
}

}  // namespace

bool cached_bool(IUIAutomationElement* element, PROPERTYID property, bool& out) {
    VARIANT value;
    VariantInit(&value);
    bool found = SUCCEEDED(element->GetCachedPropertyValue(property, &value)) && value.vt == VT_BOOL;
    if (found) out = value.boolVal != VARIANT_FALSE;
    VariantClear(&value);
    return found;
}

std::wstring cached_wide(IUIAutomationElement* element, PROPERTYID property) {
    VARIANT value;
    VariantInit(&value);
    std::wstring text;
    if (SUCCEEDED(element->GetCachedPropertyValue(property, &value)) && value.vt == VT_BSTR && value.bstrVal) {
        text.assign(value.bstrVal, SysStringLen(value.bstrVal));
    }
    VariantClear(&value);
    return text;
}

namespace {

std::vector<ComPtr<IUIAutomationElement>> children(IUIAutomationElement* element) {
    ComPtr<IUIAutomationElementArray> found;
    if (FAILED(element->GetCachedChildren(&found))) return {};
    return elements(found.Get());
}

bool text_control(CONTROLTYPEID type) {
    return type == UIA_EditControlTypeId || type == UIA_DocumentControlTypeId || type == UIA_ComboBoxControlTypeId;
}

// The element's line and the children to walk: a list's on-screen items only, when some are off screen. A Text
// control's name is its value, as AXStaticText's value is its text. Caller has already verified !secure.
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
    int state = 0;
    bool selected = false;
    std::string switched = tree::state(element, type);
    if (!switched.empty()) node.value = switched;
    // A toggle button or switch, which UIA calls a Button, is AppKit's check box.
    if (!switched.empty() && type == UIA_ButtonControlTypeId) node.role = "AXCheckBox";
    if (type != UIA_RadioButtonControlTypeId && type != UIA_TabItemControlTypeId &&
        cached_bool(element, UIA_SelectionItemIsSelectedPropertyId, selected)) {
        node.selected = selected;
    }
    if (cached_int(element, UIA_ExpandCollapseExpandCollapseStatePropertyId, state) &&
        state != ExpandCollapseState_LeafNode) {
        node.expanded = state == ExpandCollapseState_Collapsed ? 0 : 1;
    }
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

// The lines of items in preorder with cut; a line that does not fit max_lines or max_scalars ends them, truncated.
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

// The item whose line is element's or its nearest ancestor's; kNone when none of them is in items.
size_t item_of(IUIAutomation* automation, ComPtr<IUIAutomationElement> element, const Items& items,
               IUIAutomationCacheRequest* cache, Reads& reads) {
    IUIAutomationTreeWalker* walker = control_walker(automation);
    if (!element || !walker || !cache) return kNone;
    for (int depth = 0; element && depth < kOwnerDepth; ++depth) {
        auto found = items.keys.find(key(element.Get()));
        if (found != items.keys.end()) return found->second;
        ComPtr<IUIAutomationElement> parent;
        if (!reads.ok(walker->GetParentElementBuildCache(element.Get(), cache, &parent))) return kNone;
        element = parent;
    }
    return kNone;
}

// An element of a cached subtree.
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

// The text of each Document control of nodes that values holds no text of, through its TextPattern first
// (uia::value_text), until the walk that began at started has taken kWalkMs. A Document's text holds its descendants'
// text, so one with a password control under it keeps no text; it and one neither pattern gave a text of go in unread.
// False when the time ran out or UIA did not answer in time.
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
        bool has_text = false, has_value = false;
        bool known_text = cached_bool(node.element.Get(), UIA_IsTextPatternAvailablePropertyId, has_text);
        bool known_value = cached_bool(node.element.Get(), UIA_IsValuePatternAvailablePropertyId, has_value);
        if (known_text && !has_text && known_value && !has_value) {
            unread.insert(at);
            continue;
        }
        if (!complete || GetTickCount64() - started > kWalkMs) {
            complete = false;
            continue;
        }
        Reads reads;
        reads.pid = pid;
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
    int toggled = 0;
    bool selected = false;
    // An element without the pattern may still answer the property's default, indeterminate.
    if (cached_flag(element, UIA_IsTogglePatternAvailablePropertyId) &&
        cached_int(element, UIA_ToggleToggleStatePropertyId, toggled)) {
        return std::to_string(toggled);
    }
    if ((type == UIA_RadioButtonControlTypeId || type == UIA_TabItemControlTypeId) &&
        cached_bool(element, UIA_SelectionItemIsSelectedPropertyId, selected)) {
        return selected ? "1" : "0";
    }
    return {};
}

ComPtr<IUIAutomationCacheRequest> cache_request(IUIAutomation* automation, bool observe, TreeScope scope) {
    TreeCaches& caches = g_tree_caches;
    auto key_pair = std::make_pair(observe, static_cast<int>(scope));
    auto found = caches.requests.find(key_pair);
    if (found != caches.requests.end()) return found->second;
    ComPtr<IUIAutomationCacheRequest> cache;
    if (FAILED(automation->CreateCacheRequest(&cache)) || !cache) return nullptr;
    cache->put_TreeScope(scope);
    // The control view, and a password control that is no control element: it comes in to be left out with what is
    // under it, which the control view would bring up in its place.
    ComPtr<IUIAutomationCondition> control_view, password, either;
    VARIANT yes;
    VariantInit(&yes);
    yes.vt = VT_BOOL;
    yes.boolVal = VARIANT_TRUE;
    if (FAILED(automation->get_ControlViewCondition(&control_view)) || !control_view ||
        !(password = uia::condition(automation, UIA_IsPasswordPropertyId, yes)) ||
        FAILED(automation->CreateOrCondition(control_view.Get(), password.Get(), &either)) || !either ||
        FAILED(cache->put_TreeFilter(either.Get()))) {
        return nullptr;
    }
    for (PROPERTYID id : {UIA_ControlTypePropertyId, UIA_NamePropertyId, UIA_HelpTextPropertyId,
                          UIA_ClassNamePropertyId, UIA_IsPasswordPropertyId, UIA_IsEnabledPropertyId,
                          UIA_IsOffscreenPropertyId, UIA_RuntimeIdPropertyId, UIA_ToggleToggleStatePropertyId,
                          UIA_IsTogglePatternAvailablePropertyId, UIA_SelectionItemIsSelectedPropertyId,
                          UIA_ExpandCollapseExpandCollapseStatePropertyId, UIA_ValueIsReadOnlyPropertyId,
                          UIA_FrameworkIdPropertyId}) {
        cache->AddProperty(id);
    }
    if (observe) {
        for (PROPERTYID id : {UIA_BoundingRectanglePropertyId, UIA_IsInvokePatternAvailablePropertyId,
                              UIA_IsExpandCollapsePatternAvailablePropertyId,
                              UIA_IsSelectionItemPatternAvailablePropertyId, UIA_IsValuePatternAvailablePropertyId,
                              UIA_IsTextPatternAvailablePropertyId}) {
            cache->AddProperty(id);
        }
    }
    caches.requests.emplace(key_pair, cache);
    return cache;
}

std::string key(IUIAutomationElement* element) {
    VARIANT value;
    VariantInit(&value);
    std::string made;
    if (SUCCEEDED(element->GetCachedPropertyValue(UIA_RuntimeIdPropertyId, &value)) &&
        value.vt == (VT_ARRAY | VT_I4)) {
        made = uia::runtime_key(value.parray);  // takes the array
        value.vt = VT_EMPTY;
    }
    VariantClear(&value);
    return made;
}

PATTERNID press_pattern(IUIAutomationElement* element) {
    int state = 0;
    if (cached_flag(element, UIA_IsInvokePatternAvailablePropertyId)) return UIA_InvokePatternId;
    if (cached_flag(element, UIA_IsTogglePatternAvailablePropertyId)) return UIA_TogglePatternId;
    if (cached_flag(element, UIA_IsExpandCollapsePatternAvailablePropertyId) &&
        !(cached_int(element, UIA_ExpandCollapseExpandCollapseStatePropertyId, state) &&
          state == ExpandCollapseState_LeafNode)) {
        return UIA_ExpandCollapsePatternId;
    }
    if (cached_flag(element, UIA_IsSelectionItemPatternAvailablePropertyId)) return UIA_SelectionItemPatternId;
    return 0;
}

namespace {

// The values of the text controls of root's subtree that are no password control (uia::secure), by element key, in
// one more call: a password control's value is never asked for, nor that of a Document whose Name or HelpText holds a
// keyword, which read_documents reads. The condition matches secure_words() as substrings, as UIA has no word match:
// the fields it leaves out for one ("Shipping") are found in one more call and read one by one when secure() lets
// them. False when UIA did not answer.
bool read_values(IUIAutomation* automation, IUIAutomationElement* root, uia::Reads& reads,
                 std::map<std::string, std::string>& values) {
    TreeCaches& caches = g_tree_caches;
    if (!caches.values_cache) {
        ComPtr<IUIAutomationCacheRequest> cache;
        if (FAILED(automation->CreateCacheRequest(&cache)) || !cache) return false;
        cache->AddProperty(UIA_RuntimeIdPropertyId);
        cache->AddProperty(UIA_ValueValuePropertyId);
        cache->put_AutomationElementMode(AutomationElementMode_None);
        caches.values_cache = cache;
    }
    if (!caches.values_cond) {
        VARIANT no, yes;
        VariantInit(&no);
        VariantInit(&yes);
        no.vt = yes.vt = VT_BOOL;
        no.boolVal = VARIANT_FALSE;
        yes.boolVal = VARIANT_TRUE;
        ComPtr<IUIAutomationCondition> plain = uia::condition(automation, UIA_IsPasswordPropertyId, no);
        ComPtr<IUIAutomationCondition> valued = uia::condition(automation, UIA_IsValuePatternAvailablePropertyId, yes);
        ComPtr<IUIAutomationCondition> edit = uia::condition(automation, UIA_ControlTypePropertyId, UIA_EditControlTypeId);
        ComPtr<IUIAutomationCondition> document =
            uia::condition(automation, UIA_ControlTypePropertyId, UIA_DocumentControlTypeId);
        ComPtr<IUIAutomationCondition> combo =
            uia::condition(automation, UIA_ControlTypePropertyId, UIA_ComboBoxControlTypeId);
        ComPtr<IUIAutomationCondition> named =
            uia::secure_keyword(automation, {UIA_ClassNamePropertyId, UIA_NamePropertyId, UIA_HelpTextPropertyId});
        ComPtr<IUIAutomationCondition> unnamed, either, all;
        if (!plain || !named || !valued || !edit || !document || !combo) return false;
        if (FAILED(automation->CreateNotCondition(named.Get(), &unnamed)) || !unnamed) return false;
        IUIAutomationCondition* types[] = {edit.Get(), document.Get(), combo.Get()};
        if (FAILED(automation->CreateOrConditionFromNativeArray(types, 3, &either))) return false;
        IUIAutomationCondition* parts[] = {plain.Get(), unnamed.Get(), valued.Get(), either.Get()};
        if (FAILED(automation->CreateAndConditionFromNativeArray(parts, 4, &all)) || !all) return false;
        std::vector<ComPtr<IUIAutomationCondition>> made;
        std::vector<IUIAutomationCondition*> any;
        auto flags = static_cast<PropertyConditionFlags>(PropertyConditionFlags_IgnoreCase |
                                                         PropertyConditionFlags_MatchSubstring);
        for (PROPERTYID property : {UIA_NamePropertyId, UIA_HelpTextPropertyId}) {
            for (const wchar_t* word : c12_generated::secure_words()) {
                VARIANT text;
                VariantInit(&text);
                text.vt = VT_BSTR;
                text.bstrVal = SysAllocString(word);
                ComPtr<IUIAutomationCondition> holds;
                HRESULT hr = text.bstrVal ? automation->CreatePropertyConditionEx(property, text, flags, &holds) : E_OUTOFMEMORY;
                VariantClear(&text);
                if (FAILED(hr) || !holds) return false;
                made.push_back(holds);
                any.push_back(holds.Get());
            }
        }
        ComPtr<IUIAutomationCondition> worded, fields;
        if (any.empty() ||
            FAILED(automation->CreateOrConditionFromNativeArray(any.data(), static_cast<int>(any.size()), &worded))) {
            return false;
        }
        IUIAutomationCondition* named_parts[] = {plain.Get(), worded.Get(), valued.Get(), either.Get()};
        if (FAILED(automation->CreateAndConditionFromNativeArray(named_parts, 4, &fields)) || !fields) return false;
        caches.values_cond = all;
        caches.worded_cond = fields;
    }
    ComPtr<IUIAutomationElementArray> found;
    if (!reads.ok(root->FindAllBuildCache(TreeScope_Subtree, caches.values_cond.Get(), caches.values_cache.Get(), &found))) {
        return false;
    }
    for (const auto& element : elements(found.Get())) {
        std::string at = key(element.Get());
        if (!at.empty()) values[at] = win32::utf8(cached_wide(element.Get(), UIA_ValueValuePropertyId));
    }
    ComPtr<IUIAutomationElementArray> worded;
    if (!reads.ok(root->FindAllBuildCache(TreeScope_Subtree, caches.worded_cond.Get(), uia::cache_request(automation),
                                          &worded))) {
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
        VARIANT value;
        VariantInit(&value);
        std::string at = reads.ok(element->GetRuntimeId(&id)) ? uia::runtime_key(id) : std::string();
        if (!at.empty() && reads.ok(element->GetCurrentPropertyValue(UIA_ValueValuePropertyId, &value)) &&
            value.vt == VT_BSTR) {
            values[at] = win32::utf8(std::wstring(value.bstrVal, SysStringLen(value.bstrVal)));
        }
        VariantClear(&value);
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
        cached_bool(element, UIA_SelectionItemIsSelectedPropertyId, item.chosen);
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
    ComPtr<IUIAutomationCacheRequest> whole = cache_request(automation, true, TreeScope_Subtree);
    ComPtr<IUIAutomationCacheRequest> one = cache_request(automation, true, TreeScope_Element);
    IUIAutomationCacheRequest* id_only = runtime_id_cache(automation);
    if (!whole || !one || !id_only) return failure("internal", "cannot make a UIA cache request");
    Reads reads;
    reads.pid = pid;
    ComPtr<IUIAutomationElement> root;
    std::vector<ComPtr<IUIAutomationElement>> parts;
    bool split = false;
    if (!reads.ok(automation->ElementFromHandleBuildCache(hwnd, whole.Get(), &root)) || !root) {
        if (!reads.timed_out) return failure("window_gone", "UI Automation has no element of that window");
        // A subtree did not answer in time: the window's children are read one at a time, and those that do not
        // answer are left out.
        ComPtr<IUIAutomationCacheRequest> shallow =
            cache_request(automation, true, static_cast<TreeScope>(TreeScope_Element | TreeScope_Children));
        Reads again;
        again.pid = pid;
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
            Reads part;
            part.pid = pid;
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
                bool has_value = true;
                return !node.secure && text_control(node.type) &&
                       (!cached_bool(node.element.Get(), UIA_IsValuePatternAvailablePropertyId, has_value) || has_value);
            });
            bool skip_live = false;
            if (need_values) {
                Reads asked;
                asked.pid = pid;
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
    Reads after;
    after.pid = in_front ? pid : 0;
    ComPtr<IUIAutomationElement> hit;
    if (!after.ok(automation->GetFocusedElementBuildCache(one.Get(), &out.focus))) {
        out.focus.Reset();
        if (after.timed_out) out.skipped = true;
    }
    POINT p{};
    if (pointer && !after.timed_out && GetCursorPos(&p) && PtInRect(&window, p)) {
        HWND under = WindowFromPoint(p);
        if (under && GetAncestor(under, GA_ROOT) == hwnd &&
            !after.ok(automation->ElementFromPointBuildCache(p, id_only, &hit))) {
            hit.Reset();
        }
    }
    Rules rules;
    rules.window = window;
    if (out.focus) rules.focused = key(out.focus.Get());
    out.items = gather(root.Get(), read, rules, split ? &parts : nullptr);
    if (in_front && !after.timed_out) out.focused = item_of(automation, out.focus, out.items, id_only, after);
    if (!after.timed_out) out.pointed = item_of(automation, hit, out.items, id_only, after);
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
