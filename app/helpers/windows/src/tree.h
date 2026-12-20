// The window tree control.observe, ax.window_tree and ax.window_text share: one walk of a window's cached UIA subtree,
// its lines in reading order, one element a line, and the diff of two versions of it. UIA thread only.
#pragma once

#include "uia.h"

#include <cstddef>
#include <cstdint>
#include <map>
#include <set>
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

// How the walk keeps elements: password controls, off-screen elements and those wholly outside window are left out
// with what is under them; a structural element with nothing of its own and nothing to press gives its place to its
// children, and a Text or Image control without children whose every name, description and value is in the name of
// the pressable line it goes under gives no line; neither when it is the focus (focused: the focused element's key) or
// selected.
struct Rules {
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
    PATTERNID press = 0;  // press_pattern's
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
    bool secure = false;  // a password control was left out
};

struct Walked {
    std::vector<Line> lines;
    std::vector<size_t> items;    // the item of each line number
    std::vector<size_t> line_of;  // each item's line number, or kNone
    bool truncated = false;
};

// What walk read of a window.
struct Read {
    Items items;
    ComPtr<IUIAutomationElement> focus;  // the focused element, of any app; null when UIA gave none
    // The items of the focus and of the element under the pointer, or of their nearest ancestor that has one; kNone
    // for none.
    size_t focused = kNone, pointed = kNone;
    bool skipped = false;  // a subtree or the text controls' values were not read in time
    // The keys of the Document controls whose text was not read: one neither pattern gave a text of, or one with a
    // password control under it.
    std::set<std::string> unread;
};

// A cache request over scope with the properties a line reads, and the walk's bounds and patterns when observe is set.
ComPtr<IUIAutomationCacheRequest> cache_request(IUIAutomation* automation, bool observe, TreeScope scope);
// The cached RuntimeId's parts in hex; empty without one.
std::string key(IUIAutomationElement* element);
// An element's property from the cache, else, when the cache lacks it, from the element; false when it could not be
// read, and read_bounds also for an empty rectangle.
bool read_control_type(IUIAutomationElement* element, CONTROLTYPEID& out);
bool read_is_password(IUIAutomationElement* element, bool& out);
bool read_is_offscreen(IUIAutomationElement* element, bool& out);
bool read_bounds(IUIAutomationElement* element, RECT& out);
bool read_name(IUIAutomationElement* element, std::wstring& out);
bool read_class_name(IUIAutomationElement* element, std::wstring& out);
// The same of a property by its id: false when the element does not support the property's pattern.
bool cached_bool(IUIAutomationElement* element, PROPERTYID property, bool& out);
bool cached_flag(IUIAutomationElement* element, PROPERTYID property);
// Empty when unread.
std::wstring cached_wide(IUIAutomationElement* element, PROPERTYID property);
// A toggle's state ("0", "1", or "2" for mixed) and a radio button's or tab's selection ("1" or "0") from the cache, as
// AppKit's AXValue of a check box, switch or radio button reads; empty for other elements.
std::string state(IUIAutomationElement* element, CONTROLTYPEID type);
// What control.act's press performs, the first pattern the cache shows: Invoke, Toggle, ExpandCollapse (not of a
// leaf), SelectionItem; 0 for none.
PATTERNID press_pattern(IUIAutomationElement* element);
// The elements from root in preorder that the rules keep; root_children, when given, stand for root's children.
Items gather(IUIAutomationElement* root, const std::map<std::string, std::string>& values, const Rules& rules,
             const std::vector<ComPtr<IUIAutomationElement>>* root_children = nullptr);
// A window as control.observe, ax.window_tree and ax.window_text read it: one subtree cache request (when it times out
// the window's children one at a time, those that do not answer or come after 1500 ms left out), with values the text
// controls' values in one more within control.observe's walk_ms, the focused element and, with pointer, the element
// under the pointer when the window is what is under it; then gather under window's bounds. Fails with window_gone when
// UIA has no element of hwnd, ax_timeout, or cancelled when request was answered first.
Outcome walk(IUIAutomation* automation, HWND hwnd, DWORD pid, const RECT& window, bool values, bool pointer,
             const Request& request, Read& out);
// The lines of items in preorder within max_lines and max_scalars (each line with its newline): all of them, else with
// the middle of each run of over 30 siblings left out but the first 20 and the last 5, else of over 12 but 8 and 2,
// as one unnumbered "… N more" line per gap; else those of the last that fit, truncated. What holds an item of held and
// what is chosen stays in a run.
Walked outline(const Items& items, const Text& text, size_t max_lines, size_t max_scalars,
               const std::vector<size_t>& held);
// One line per element: line breaks are written as \n, tabs as spaces.
std::string flat(const std::string& text);
// + added and - removed lines; a removed and an added line at the same place with the same depth, role and title are
// one ~ line with the new text. Unchanged lines are left out.
std::vector<std::string> diff(const std::vector<Line>& old, const std::vector<Line>& now);

}  // namespace tree
