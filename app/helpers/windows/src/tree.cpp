// The window tree control.observe, ax.window_tree and ax.window_text share (tree.h).
#include "tree.h"

#include <algorithm>
#include <set>
#include <utility>

namespace tree {
namespace {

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
    IUIAutomation* owner = nullptr;
    std::map<std::pair<bool, int>, ComPtr<IUIAutomationCacheRequest>> requests;
    ComPtr<IUIAutomationCacheRequest> runtime_id;
    ComPtr<IUIAutomationCacheRequest> values_cache;
    ComPtr<IUIAutomationCondition> values_cond;
    ComPtr<IUIAutomationTreeWalker> control_walker;
};

TreeCaches g_tree_caches;

TreeCaches& caches_for(IUIAutomation* automation) {
    if (g_tree_caches.owner != automation) {
        g_tree_caches = TreeCaches{};
        g_tree_caches.owner = automation;
    }
    return g_tree_caches;
}

IUIAutomationCacheRequest* runtime_id_cache(IUIAutomation* automation) {
    TreeCaches& caches = caches_for(automation);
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
    TreeCaches& caches = caches_for(automation);
    if (!caches.control_walker) automation->get_ControlViewWalker(&caches.control_walker);
    return caches.control_walker.Get();
}

bool read_control_type(IUIAutomationElement* element, CONTROLTYPEID& out) {
    HRESULT hr = element->get_CachedControlType(&out);
    if (hr == E_INVALIDARG) hr = element->get_CurrentControlType(&out);
    return SUCCEEDED(hr);
}

bool read_is_password(IUIAutomationElement* element, bool& out) {
    BOOL password = FALSE;
    HRESULT hr = element->get_CachedIsPassword(&password);
    if (hr == E_INVALIDARG) hr = element->get_CurrentIsPassword(&password);
    if (FAILED(hr)) return false;
    out = password != FALSE;
    return true;
}

bool read_is_enabled(IUIAutomationElement* element, bool& out) {
    BOOL enabled = TRUE;
    HRESULT hr = element->get_CachedIsEnabled(&enabled);
    if (hr == E_INVALIDARG) hr = element->get_CurrentIsEnabled(&enabled);
    if (FAILED(hr)) return false;
    out = enabled != FALSE;
    return true;
}

bool read_is_offscreen(IUIAutomationElement* element, bool& out) {
    BOOL off = FALSE;
    HRESULT hr = element->get_CachedIsOffscreen(&off);
    if (hr == E_INVALIDARG) hr = element->get_CurrentIsOffscreen(&off);
    if (FAILED(hr)) return false;
    out = off != FALSE;
    return true;
}

bool read_bounds(IUIAutomationElement* element, RECT& out) {
    RECT r{};
    HRESULT hr = element->get_CachedBoundingRectangle(&r);
    if (hr == E_INVALIDARG) hr = element->get_CurrentBoundingRectangle(&r);
    if (FAILED(hr) || r.right <= r.left || r.bottom <= r.top) return false;
    out = r;
    return true;
}

bool read_name(IUIAutomationElement* element, std::wstring& out) {
    BSTR text = nullptr;
    HRESULT hr = element->get_CachedName(&text);
    if (hr == E_INVALIDARG) {
        if (text) SysFreeString(text);
        text = nullptr;
        hr = element->get_CurrentName(&text);
    }
    if (FAILED(hr)) {
        if (text) SysFreeString(text);
        return false;
    }
    out = uia::take_wide(text);
    return true;
}

bool read_help_text(IUIAutomationElement* element, std::wstring& out) {
    BSTR text = nullptr;
    HRESULT hr = element->get_CachedHelpText(&text);
    if (hr == E_INVALIDARG) {
        if (text) SysFreeString(text);
        text = nullptr;
        hr = element->get_CurrentHelpText(&text);
    }
    if (FAILED(hr)) {
        if (text) SysFreeString(text);
        return false;
    }
    out = uia::take_wide(text);
    return true;
}

bool read_class_name(IUIAutomationElement* element, std::wstring& out) {
    BSTR text = nullptr;
    HRESULT hr = element->get_CachedClassName(&text);
    if (hr == E_INVALIDARG) {
        if (text) SysFreeString(text);
        text = nullptr;
        hr = element->get_CurrentClassName(&text);
    }
    if (FAILED(hr)) {
        if (text) SysFreeString(text);
        return false;
    }
    out = uia::take_wide(text);
    return true;
}

bool cached_int(IUIAutomationElement* element, PROPERTYID property, int& out) {
    VARIANT value;
    VariantInit(&value);
    HRESULT hr = element->GetCachedPropertyValue(property, &value);
    if (hr == E_INVALIDARG) {
        VariantClear(&value);
        hr = element->GetCurrentPropertyValue(property, &value);
    }
    bool found = SUCCEEDED(hr) && value.vt == VT_I4;
    if (found) out = value.lVal;
    VariantClear(&value);
    return found;
}

// False when the element does not support the property's pattern.
bool cached_bool(IUIAutomationElement* element, PROPERTYID property, bool& out) {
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

bool cached_flag(IUIAutomationElement* element, PROPERTYID property) {
    bool on = false;
    return cached_bool(element, property, on) && on;
}

std::wstring cached_wide(IUIAutomationElement* element, PROPERTYID property) {
    VARIANT value;
    VariantInit(&value);
    std::wstring text;
    HRESULT hr = element->GetCachedPropertyValue(property, &value);
    if (hr == E_INVALIDARG) {
        VariantClear(&value);
        hr = element->GetCurrentPropertyValue(property, &value);
    }
    if (SUCCEEDED(hr) && value.vt == VT_BSTR && value.bstrVal) {
        text.assign(value.bstrVal, SysStringLen(value.bstrVal));
    }
    VariantClear(&value);
    return text;
}

std::string cached_text(IUIAutomationElement* element, PROPERTYID property) {
    return uia::utf8(cached_wide(element, property));
}

// uia::secure of an element of the tree's cache request; true when one of the properties it reads did not come back.
bool cached_secure(IUIAutomationElement* element, CONTROLTYPEID type) {
    bool password = false;
    std::wstring class_name, name, help;
    bool read = read_is_password(element, password);
    read = read_class_name(element, class_name) && read;
    read = read_name(element, name) && read;
    read = read_help_text(element, help) && read;
    return !read || uia::secure(password, type, class_name, name, help);
}

bool text_control(CONTROLTYPEID type) {
    return type == UIA_EditControlTypeId || type == UIA_DocumentControlTypeId || type == UIA_ComboBoxControlTypeId;
}

// The element's line and the children to walk: a list's on-screen items only, when some are off screen. A Text
// control's name is its value, as AXStaticText's value is its text. Caller has already verified !secure.
Node build_node(IUIAutomationElement* element, CONTROLTYPEID type, const std::wstring& name_wide,
                const std::wstring& help_wide, const std::string& at,
                const std::map<std::string, std::string>& values,
                const std::vector<ComPtr<IUIAutomationElement>>* override_children,
                std::vector<ComPtr<IUIAutomationElement>>& kids) {
    Node node;
    node.role = uia::role(type);
    bool on = true;
    node.disabled = read_is_enabled(element, on) && !on;
    std::string name = uia::utf8(name_wide);
    node.description = uia::utf8(help_wide);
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
                bool off = false;
                if (read_is_offscreen(kids[k].Get(), off) && off) continue;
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

// An element whose class name, Name and HelpText hold no secure keyword of uia::secure (case-blind substrings); null
// when UIA cannot make the condition.
ComPtr<IUIAutomationCondition> no_secure_keyword(IUIAutomation* automation) {
    std::vector<ComPtr<IUIAutomationCondition>> made;
    std::vector<IUIAutomationCondition*> any;
    auto flags =
        static_cast<PropertyConditionFlags>(PropertyConditionFlags_IgnoreCase | PropertyConditionFlags_MatchSubstring);
    for (PROPERTYID property : {UIA_ClassNamePropertyId, UIA_NamePropertyId, UIA_HelpTextPropertyId}) {
        for (const wchar_t* keyword : c12_generated::secure_keywords()) {
            VARIANT value;
            VariantInit(&value);
            value.vt = VT_BSTR;
            value.bstrVal = SysAllocString(keyword);
            ComPtr<IUIAutomationCondition> holds;
            HRESULT hr =
                value.bstrVal ? automation->CreatePropertyConditionEx(property, value, flags, &holds) : E_OUTOFMEMORY;
            VariantClear(&value);
            if (FAILED(hr) || !holds) return nullptr;
            made.push_back(holds);
            any.push_back(holds.Get());
        }
    }
    ComPtr<IUIAutomationCondition> either, none;
    if (FAILED(automation->CreateOrConditionFromNativeArray(any.data(), static_cast<int>(any.size()), &either)) ||
        FAILED(automation->CreateNotCondition(either.Get(), &none))) {
        return nullptr;
    }
    return none;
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

// Scans root's cached subtree (skipping secure subtrees) to see whether a ValuePattern batch read and/or Document
// TextPattern read are needed.
void scan_text_controls(IUIAutomationElement* root, bool& need_values, bool& need_documents) {
    std::vector<ComPtr<IUIAutomationElement>> stack = {ComPtr<IUIAutomationElement>(root)};
    while (!stack.empty() && (!need_values || !need_documents)) {
        ComPtr<IUIAutomationElement> element = std::move(stack.back());
        stack.pop_back();
        CONTROLTYPEID type = 0;
        read_control_type(element.Get(), type);
        if (cached_secure(element.Get(), type)) continue;
        if (text_control(type)) {
            bool has_value = true;
            if (!cached_bool(element.Get(), UIA_IsValuePatternAvailablePropertyId, has_value) || has_value) {
                need_values = true;
            }
            if (type == UIA_DocumentControlTypeId) need_documents = true;
        }
        for (const auto& child : children(element.Get())) stack.push_back(child);
    }
}

// The text of each Document control of root's cached subtree that values holds no text of, through its TextPattern
// first (uia::value_text), until the walk that began at started has taken kWalkMs; neither of nor under a password
// control (uia::secure). A Document's text holds its descendants' text, so one with a password control under it keeps
// no text; it and one neither pattern gave a text of go in unread. False when the time ran out or UIA did not answer
// in time.
bool read_documents(IUIAutomationElement* root, DWORD pid, ULONGLONG started, bool skip_live,
                    std::map<std::string, std::string>& values, std::set<std::string>& unread) {
    struct DocNode {
        ComPtr<IUIAutomationElement> element;
        size_t parent = kNone;
        CONTROLTYPEID type = 0;
        bool secure = false;
        bool has_secure_descendant = false;
    };
    struct Work {
        ComPtr<IUIAutomationElement> element;
        size_t parent;
    };
    std::vector<DocNode> nodes;
    std::vector<Work> stack = {{ComPtr<IUIAutomationElement>(root), kNone}};
    while (!stack.empty()) {
        Work work = std::move(stack.back());
        stack.pop_back();
        CONTROLTYPEID type = 0;
        read_control_type(work.element.Get(), type);
        bool secure = cached_secure(work.element.Get(), type);
        size_t idx = nodes.size();
        nodes.push_back({work.element, work.parent, type, secure, false});
        if (secure) continue;
        for (const auto& child : children(work.element.Get())) stack.push_back({child, idx});
    }
    for (size_t i = nodes.size(); i-- > 0;) {
        if (nodes[i].parent != kNone && (nodes[i].secure || nodes[i].has_secure_descendant)) {
            nodes[nodes[i].parent].has_secure_descendant = true;
        }
    }
    bool complete = !skip_live;
    for (const DocNode& node : nodes) {
        if (node.secure || node.type != UIA_DocumentControlTypeId) continue;
        std::string at = key(node.element.Get());
        if (at.empty()) continue;
        if (node.has_secure_descendant) {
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
    TreeCaches& caches = caches_for(automation);
    auto key_pair = std::make_pair(observe, static_cast<int>(scope));
    auto found = caches.requests.find(key_pair);
    if (found != caches.requests.end()) return found->second;
    ComPtr<IUIAutomationCacheRequest> cache;
    if (FAILED(automation->CreateCacheRequest(&cache)) || !cache) return nullptr;
    cache->put_TreeScope(scope);
    for (PROPERTYID id : {UIA_ControlTypePropertyId, UIA_NamePropertyId, UIA_HelpTextPropertyId,
                          UIA_ClassNamePropertyId, UIA_IsPasswordPropertyId, UIA_IsEnabledPropertyId,
                          UIA_IsOffscreenPropertyId, UIA_RuntimeIdPropertyId, UIA_ToggleToggleStatePropertyId,
                          UIA_IsTogglePatternAvailablePropertyId, UIA_SelectionItemIsSelectedPropertyId,
                          UIA_ExpandCollapseExpandCollapseStatePropertyId}) {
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

std::vector<ComPtr<IUIAutomationElement>> children(IUIAutomationElement* element) {
    ComPtr<IUIAutomationElementArray> found;
    if (FAILED(element->GetCachedChildren(&found))) return {};
    return elements(found.Get());
}

std::string key(IUIAutomationElement* element) {
    VARIANT value;
    VariantInit(&value);
    std::string made;
    HRESULT hr = element->GetCachedPropertyValue(UIA_RuntimeIdPropertyId, &value);
    if (hr == E_INVALIDARG) {
        VariantClear(&value);
        hr = element->GetCurrentPropertyValue(UIA_RuntimeIdPropertyId, &value);
    }
    if (SUCCEEDED(hr) && value.vt == (VT_ARRAY | VT_I4)) {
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

bool has_text_controls(IUIAutomationElement* root) {
    std::vector<ComPtr<IUIAutomationElement>> stack = {ComPtr<IUIAutomationElement>(root)};
    while (!stack.empty()) {
        ComPtr<IUIAutomationElement> element = std::move(stack.back());
        stack.pop_back();
        CONTROLTYPEID type = 0;
        read_control_type(element.Get(), type);
        if (cached_secure(element.Get(), type)) continue;
        if (text_control(type)) return true;
        for (const auto& child : children(element.Get())) stack.push_back(child);
    }
    return false;
}

bool read_values(IUIAutomation* automation, IUIAutomationElement* root, uia::Reads& reads,
                 std::map<std::string, std::string>& values) {
    TreeCaches& caches = caches_for(automation);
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
        ComPtr<IUIAutomationCondition> unnamed = no_secure_keyword(automation);
        ComPtr<IUIAutomationCondition> either, all;
        if (!plain || !unnamed || !valued || !edit || !document || !combo) return false;
        IUIAutomationCondition* types[] = {edit.Get(), document.Get(), combo.Get()};
        if (FAILED(automation->CreateOrConditionFromNativeArray(types, 3, &either))) return false;
        IUIAutomationCondition* parts[] = {plain.Get(), unnamed.Get(), valued.Get(), either.Get()};
        if (FAILED(automation->CreateAndConditionFromNativeArray(parts, 4, &all)) || !all) return false;
        caches.values_cond = all;
    }
    ComPtr<IUIAutomationElementArray> found;
    if (!reads.ok(root->FindAllBuildCache(TreeScope_Subtree, caches.values_cond.Get(), caches.values_cache.Get(), &found))) {
        return false;
    }
    for (const auto& element : elements(found.Get())) {
        std::string at = key(element.Get());
        if (!at.empty()) values[at] = cached_text(element.Get(), UIA_ValueValuePropertyId);
    }
    return true;
}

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
        CONTROLTYPEID type = 0;
        read_control_type(element, type);
        bool password = false;
        std::wstring class_name, name_wide, help_wide;
        bool read = read_is_password(element, password);
        read = read_class_name(element, class_name) && read;
        read = read_name(element, name_wide) && read;
        read = read_help_text(element, help_wide) && read;
        if (!read || uia::secure(password, type, class_name, name_wide, help_wide)) {
            out.secure = true;
            continue;
        }
        bool off = false;
        if (read_is_offscreen(element, off) && off) continue;
        RECT r{};
        bool has_bounds = read_bounds(element, r);
        if (has_bounds && !uia::intersects(rules.window, r)) continue;
        std::vector<ComPtr<IUIAutomationElement>> kids;
        Item item;
        item.type = type;
        item.bounds = r;
        item.has_bounds = has_bounds;
        std::string at = key(element);
        item.node = build_node(element, type, name_wide, help_wide, at, values,
                               element == root ? root_children : nullptr, kids);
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
            bool need_values = false, need_documents = false;
            scan_text_controls(from.Get(), need_values, need_documents);
            if (!need_values && !need_documents) continue;
            bool skip_live = false;
            if (need_values) {
                Reads asked;
                asked.pid = pid;
                if (GetTickCount64() - started > kWalkMs || !read_values(automation, from.Get(), asked, read)) {
                    out.skipped = true;
                    skip_live = true;
                }
            }
            if (need_documents && !read_documents(from.Get(), pid, started, skip_live, read, out.unread)) {
                out.skipped = true;
            }
        }
    }
    Reads after;
    after.pid = pid;
    ComPtr<IUIAutomationElement> hit;
    if (!after.ok(automation->GetFocusedElementBuildCache(one.Get(), &out.focus))) {
        out.focus.Reset();
        if (after.timed_out) out.skipped = true;
    }
    POINT p{};
    if (pointer && GetCursorPos(&p) && PtInRect(&window, p)) {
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
    out.focused = item_of(automation, out.focus, out.items, id_only, after);
    out.pointed = item_of(automation, hit, out.items, id_only, after);
    return success(json::object());
}

Walked outline(const Items& items, const Text& text, size_t max_lines, size_t max_scalars,
               const std::vector<size_t>& held) {
    std::vector<bool> pinned(items.items.size(), false);
    for (size_t at : held) {
        for (; at != kNone && !pinned[at]; at = items.items[at].parent) pinned[at] = true;
    }
    for (size_t k = 0; k < items.items.size(); ++k) pinned[k] = pinned[k] || items.items[k].chosen;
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
