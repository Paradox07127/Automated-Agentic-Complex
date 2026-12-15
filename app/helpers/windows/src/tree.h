// The window tree ax.window_tree and control.observe share: a window's cached UIA subtree as indented lines in reading
// order, one element a line, and the diff of two versions of it. UIA thread only.
#pragma once

#include "uia.h"

#include <cstddef>
#include <cstdint>
#include <map>
#include <string>
#include <vector>

namespace tree {

using uia::ComPtr;

constexpr size_t kNone = SIZE_MAX;

// One line: head is the role and the title, tail the value, the description and the states. A line of left-out
// siblings has no number.
struct Line {
    size_t depth = 0, id = 0;
    std::string head, tail;
    bool numbered = true;

    std::string text() const {
        return std::string(depth, '\t') + (numbered ? std::to_string(id) + " " : std::string()) + head + tail;
    }
    // The line without its number, which every line above an added or removed one shifts.
    std::string key() const { return std::to_string(depth) + '\x1f' + head + '\x1f' + tail; }
    // What a ~ line keeps.
    std::string place() const { return std::to_string(depth) + '\x1f' + head; }
};

// What one element gives its line; empty texts are none.
struct Node {
    std::string role, title, description, value;
    bool selected = false, disabled = false, secure = false;
    int expanded = -1;                     // -1: no such state, else collapsed (0) or expanded (1)
    size_t first = 0, last = 0, total = 0;  // total > 0: only items first..last (from 1) of total are on screen
};

// What a line shows of an element's texts: the title and description cut to title_scalars and the value to
// value_scalars, or none of them.
struct Text {
    bool names = true;
    size_t title_scalars = SIZE_MAX;
    size_t value_scalars = c12_generated::limits::ax_window_tree_value_scalars;
};

// How the walk keeps elements. ax.window_tree's (observe unset): every element, and a container with nothing of its
// own and one child gives its place to the child. control.observe's: password controls, off-screen elements and those
// wholly outside window are left out with what is under them; a structural element with nothing of its own and
// nothing to press gives its place to its children, and a Text or Image control without children whose every name,
// description and value is in the name of the pressable line it goes under gives no line; neither when it is the
// focus (focused: the focused element's key) or selected.
struct Rules {
    bool observe = false;
    RECT window{};
    std::string focused;
};

// An element that has a line, and the items under it.
struct Item {
    Node node;
    ComPtr<IUIAutomationElement> element;
    CONTROLTYPEID type = 0;
    RECT bounds{};
    bool has_bounds = false;
    PATTERNID press = 0;  // press_pattern's, under control.observe's rules
    bool chosen = false;  // SelectionItem's IsSelected
    size_t parent = kNone;
    std::vector<size_t> children;
};

struct Items {
    std::vector<Item> items;
    std::vector<size_t> roots;
    // The key of each element walked and not left out: its own item, or the item its children went to (kNone at the
    // top) when it gave its place to them.
    std::map<std::string, size_t> keys;
};

// A container with more than over child lines shows its first head and last tail children and the pinned ones, and
// one unnumbered line for each run of the others.
struct Cut {
    size_t over = SIZE_MAX, head = 0, tail = 0;
};

struct Walked {
    std::vector<Line> lines;
    std::vector<size_t> items;    // the item of each line number
    std::vector<size_t> line_of;  // each item's line number, or kNone
    bool truncated = false, secure = false;
};

// A cache request over scope with the properties the walk reads, and control.observe's when observe is set.
ComPtr<IUIAutomationCacheRequest> cache_request(IUIAutomation* automation, bool observe, TreeScope scope);
std::vector<ComPtr<IUIAutomationElement>> children(IUIAutomationElement* element);
// The cached RuntimeId's parts in hex; empty without one.
std::string key(IUIAutomationElement* element);
// A toggle's state ("0", "1", or "2" for mixed) and a radio button's or tab's selection ("1" or "0") from the cache, as
// AppKit's AXValue of a check box, switch or radio button reads; empty for other elements.
std::string state(IUIAutomationElement* element, CONTROLTYPEID type);
// What control.act's press performs, the first pattern the cache shows: Invoke, Toggle, ExpandCollapse (not of a
// leaf), SelectionItem; 0 for none.
PATTERNID press_pattern(IUIAutomationElement* element);
// Whether the cached tree of root (root included) holds a text control that is no password.
bool has_text_controls(IUIAutomationElement* root);
// The values of the text controls of root's subtree that are no password control (uia::secure), by element key, in
// one more call: a password control's value is never asked for. False when UIA did not answer.
bool read_values(IUIAutomation* automation, IUIAutomationElement* root, uia::Reads& reads,
                 std::map<std::string, std::string>& values);
// The elements from root in preorder that the rules keep; root_children, when given, stand for root's children.
Items gather(IUIAutomationElement* root, const std::map<std::string, std::string>& values, const Rules& rules,
             const std::vector<ComPtr<IUIAutomationElement>>* root_children = nullptr);
// The lines of items in preorder; a line that does not fit max_lines or max_scalars (each line with its newline) ends
// the walk, truncated.
Walked render(const Items& items, const Text& text, size_t max_lines, size_t max_scalars, const Cut& cut = Cut(),
              const std::vector<bool>& pinned = {});
// + added and - removed lines; a removed and an added line at the same place with the same depth, role and title are
// one ~ line with the new text. Unchanged lines are left out.
std::vector<std::string> diff(const std::vector<Line>& old, const std::vector<Line>& now);

}  // namespace tree
