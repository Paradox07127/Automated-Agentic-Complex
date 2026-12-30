// The window tree control.observe, ax.window_tree and ax.window_text share. UIA thread only.
#pragma once

#include "uia.h"

#include <cstddef>
#include <map>
#include <set>
#include <string>
#include <vector>

namespace tree {

using uia::ComPtr;

constexpr size_t kNone = SIZE_MAX;

// head: the role and the title; tail: the value, the description and the states. Left-out siblings have no number.
struct Line {
    size_t depth = 0, id = 0;
    std::string head, tail;
    bool numbered = true;

    std::string text() const {
        return std::string(depth, '\t') + (numbered ? std::to_string(id) + " " : std::string()) + head + tail;
    }
    // The line without its number, which every line above an added or removed one shifts.
    std::string key() const { return std::to_string(depth) + '\x1f' + head + '\x1f' + tail; }
    std::string place() const { return std::to_string(depth) + '\x1f' + head; }
};

struct Node {
    std::string role, title, description, value;
    bool selected = false, disabled = false, secure = false;
    int expanded = -1;                     // -1: no such state, else collapsed (0) or expanded (1)
    size_t first = 0, last = 0, total = 0;  // total > 0: only items first..last (from 1) of total are on screen
};

struct Text {
    bool names = true;
    size_t title_scalars = SIZE_MAX;
    size_t value_scalars = c12_generated::limits::ax_window_tree_value_scalars;
};

// focused: the key of the focused element, which always keeps its line.
struct Rules {
    RECT window{};
    std::string focused;
};

struct Item {
    Node node;
    ComPtr<IUIAutomationElement> element;
    CONTROLTYPEID type = 0;
    RECT bounds{};
    bool has_bounds = false;
    PATTERNID press = 0;  // press_pattern's
    bool chosen = false;  // SelectionItem's IsSelected
    size_t parent = kNone;
    std::vector<size_t> children;
};

struct Items {
    std::vector<Item> items;
    std::vector<size_t> roots;
    // Each walked element's item, or the item its children went to (kNone: the top) when it has none.
    std::map<std::string, size_t> keys;
    bool secure = false;  // a password control was left out, or may be under an element whose children were not listed
    bool lost = false;    // an element's children were not listed
};

struct Walked {
    std::vector<Line> lines;
    std::vector<size_t> items;    // the item of each line number
    std::vector<size_t> line_of;  // each item's line number, or kNone
    bool truncated = false;
};

struct Read {
    Items items;
    ComPtr<IUIAutomationElement> focus;  // the focused element, of any app; null when UIA gave none
    // Of the focus and of the element under the pointer, or of their nearest ancestor with an item.
    size_t focused = kNone, pointed = kNone;
    bool skipped = false;  // a subtree or the text controls' values were not read
    // The keys of the Documents with no readable text or with what may be a password control under them.
    std::set<std::string> unread;
};

ComPtr<IUIAutomationCacheRequest> cache_request(IUIAutomation* automation, TreeScope scope);
std::string key(IUIAutomationElement* element);
// A toggle's state ("2": mixed) or a radio button's or tab's selection, as AppKit's AXValue; empty for others.
std::string state(IUIAutomationElement* element, CONTROLTYPEID type);
// What control.act's press performs; 0 for none.
PATTERNID press_pattern(IUIAutomationElement* element);
// root_children, when given, stand for root's children.
Items gather(IUIAutomationElement* root, const std::map<std::string, std::string>& values, const Rules& rules,
             const std::vector<ComPtr<IUIAutomationElement>>* root_children = nullptr);
// Fails with window_gone, ax_timeout, or cancelled when request was answered first. values: the text controls'.
Outcome walk(IUIAutomation* automation, HWND hwnd, DWORD pid, const RECT& window, bool values, bool pointer,
             const Request& request, Read& out);
// Within the limits by leaving out the middle of long runs of siblings (kCuts), never what holds an item of held.
Walked outline(const Items& items, const Text& text, size_t max_lines, size_t max_scalars,
               const std::vector<size_t>& held);
// Line breaks are written as \n, tabs as spaces.
std::string flat(const std::string& text);
// + added, - removed, ~ the same place, depth, role and title with a new tail.
std::vector<std::string> diff(const std::vector<Line>& old, const std::vector<Line>& now);

}  // namespace tree
