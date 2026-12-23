// UI Automation for the ax.* ops: one dedicated MTA thread owns IUIAutomation and makes every UIA
// call; the AX role names of UIA's ControlTypes; the element reads the ax.* handlers share.
#pragma once

#define NOMINMAX
#include <windows.h>
#include <uiautomation.h>
#include <wrl/client.h>

#include <cstdio>
#include <functional>
#include <initializer_list>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "json.h"
#include "ops.h"
#include "win32.h"

// uia.cpp
Outcome ax_focused(const json::Value& params);
Outcome ax_selected_text(const json::Value& params);
Outcome ax_watch(const json::Value& params);
Outcome input_actions(const json::Value& params);
// ops_uia.cpp
Outcome ax_dialog_buttons(const json::Value& params);
Outcome ax_overlays(const json::Value& params);
Outcome ax_hit_chain(const json::Value& params);
Outcome ax_window_text(const json::Value& params);
Outcome ax_window_tree(const json::Value& params);
Outcome browser_front_tab(const json::Value& params);
// ops_control_ui.cpp
Outcome control_observe(const json::Value& params);
Outcome control_act(const json::Value& params);
Outcome control_read(const json::Value& params);
// ops_attention.cpp: without guard, the focused element is a password control (UIA's IsPassword), as macOS's secure
// event input is on while one has the focus (false when nothing has it); with guard, it is secure (Info::secure).
// Empty when UIA cannot tell: it does not answer in time, the app is backed off, the focus read fails or the focused
// element's type or process does not come back; with guard also when nothing has the focus. front: the foreground app.
// Calls the UIA thread, so never from it.
std::optional<bool> focus_blocked(DWORD front, bool guard);

namespace uia {

using Microsoft::WRL::ComPtr;

// How long an op waits for its work on the UIA thread: inside the 1000, 2000 and 3000 ms timeout_ms of ops.json.
constexpr DWORD kProbeMs = 800;
constexpr DWORD kWatchMs = 1500;
constexpr DWORD kTextMs = 2500;
// ax.watch's read at subscription, after kWatchMs; ax.window_tree and browser.front_tab of 2000 ms; attention.sample's
// focus read, beside its other reads.
constexpr DWORD kWatchReadMs = 300;
constexpr DWORD kTreeMs = 1700;
constexpr DWORD kTabMs = 1500;
constexpr DWORD kSampleMs = 400;
// secure_or_under: the most elements it reads, the focus and those above it, how long it asks for them, and how long
// what it found above one element is kept.
constexpr int kAncestorLimit = 64;
constexpr ULONGLONG kAncestorMs = 150;
constexpr ULONGLONG kAncestorKeepMs = 2000;
// The most UTF-16 units one value or selection read takes.
constexpr int kMaxTextUnits = 1 << 18;

// Runs work on the UIA thread and waits up to limit_ms for it. False when it did not finish in time (pid, when not 0,
// then gets the 2 s back-off, unless the work was still queued behind other ops'), threw, or UIA could not start; work
// that starts late still runs, so it may only touch what it owns.
bool call(DWORD limit_ms, DWORD pid, std::function<void(IUIAutomation*)> work);
bool available();

// An app that timed out answers ax_timeout for 2 s without being asked.
bool skipped(DWORD pid);

inline Outcome timeout() { return failure("ax_timeout", "the app did not answer UI Automation in time", true); }
inline Outcome gone() { return failure("process_gone", "no process has that pid"); }

// read's outcome on the UIA thread within limit_ms, else ax_timeout; internal when read threw.
inline Outcome on_uia(DWORD limit_ms, DWORD pid, std::function<Outcome(IUIAutomation*)> read) {
    if (!available()) return failure("internal", "UI Automation could not start");
    auto out = std::make_shared<Outcome>();
    if (!call(limit_ms, pid, [out, read](IUIAutomation* automation) {
            try {
                *out = read(automation);
            } catch (const std::exception&) {
                *out = failure("internal", "the UI Automation read threw");
            }
        })) {
        return timeout();
    }
    return *out;
}

// One op's UIA reads of one app; the first timeout puts the app on the back-off list.
struct Reads {
    DWORD pid = 0;  // 0 until the app is known
    bool timed_out = false;
    bool ok(HRESULT hr);
};

// While it lives, a UIA call waits no longer than ms (at least 1) for an app, nor than it does without one. UIA thread
// only.
class Patience {
public:
    Patience(IUIAutomation* automation, ULONGLONG ms);
    ~Patience();
    Patience(const Patience&) = delete;
    Patience& operator=(const Patience&) = delete;

private:
    ComPtr<IUIAutomation2> limits_;
};

// The UIA thread's one cache request with the properties Info holds.
IUIAutomationCacheRequest* cache_request(IUIAutomation* automation);

// A property condition on an int (VT_I4) or a string (VT_BSTR) property.
inline ComPtr<IUIAutomationCondition> condition(IUIAutomation* automation, PROPERTYID property, VARIANT value) {
    ComPtr<IUIAutomationCondition> made;
    if (FAILED(automation->CreatePropertyCondition(property, value, &made))) made.Reset();
    VariantClear(&value);
    return made;
}

inline ComPtr<IUIAutomationCondition> condition(IUIAutomation* automation, PROPERTYID property, int value) {
    VARIANT v;
    VariantInit(&v);
    v.vt = VT_I4;
    v.lVal = value;
    return condition(automation, property, v);
}

inline ComPtr<IUIAutomationCondition> condition(IUIAutomation* automation, PROPERTYID property, const wchar_t* value) {
    VARIANT v;
    VariantInit(&v);
    v.vt = VT_BSTR;
    v.bstrVal = SysAllocString(value);
    return v.bstrVal ? condition(automation, property, v) : nullptr;
}

// An element whose properties (class name, Name, HelpText) hold a secure keyword of secure(), as case-blind substrings;
// in Name and HelpText its words too, which UIA cannot bound, so the condition takes in more names than secure() does.
// Null when UIA cannot make the condition.
ComPtr<IUIAutomationCondition> secure_keyword(IUIAutomation* automation, std::initializer_list<PROPERTYID> properties);

// The desktop's element, which UIA answers as the focus when nothing has it.
bool is_desktop(IUIAutomation* automation, IUIAutomationElement* element);
// The focused element when pid (0: any app) owns it, else null; reads says why when it is null.
ComPtr<IUIAutomationElement> focused(IUIAutomation* automation, DWORD pid, Reads& reads);
ComPtr<IUIAutomationTextPattern> text_pattern(IUIAutomationElement* element, Reads& reads);
struct Info;
// element (info) or an element above it, up to its top-level window, may be a password control (Info::secure): the
// text of a child of a password control (an inner text field, a static text) is the password's. The walk goes up the
// raw view, which holds every ancestor the control view holds and those that are no control element; a parent that
// does not come back, kAncestorLimit elements (as on a cyclic tree) or kAncestorMs count as one. What it found above
// one element is kept for kAncestorKeepMs, until forget_ancestors.
bool secure_or_under(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads);
// After a focus change the elements above the focus are walked again. UIA thread only.
void forget_ancestors();
// The selection of element may be read: element is no password control nor under one (secure_or_under), nor is one in
// the page around it, the nearest Document at or above it, whose text holds theirs; false too when the page could not
// be searched. A text control in a page (Edit, ComboBox) has only its own text.
bool reads_selection(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads);
// The first selection's text, null when there is none, it is empty or reads_selection refuses it.
struct Selection { int start = -1, length = 0; };
json::Value selected_text(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads,
                          Selection* range = nullptr);
// A text control's value (ValuePattern, else TextPattern; a Document the other way round), at most max_units UTF-16
// units, cut set when there was more; null when it has none. Never of a password control.
// unread, when given, is set when neither pattern gave a text.
json::Value value_text(IUIAutomationElement* element, const Info& info, int max_units, Reads& reads,
                       bool* cut = nullptr, bool* unread = nullptr);

// attention.sample's focus_* fields: the focused element's roles and those of the first Window up from
// it; null where UIA does not answer. front: the foreground app.
void set_focus_roles(json::Value& result, DWORD front);

// input.actions is on; ops_attention.cpp's Raw Input asks before it reads an action.
bool actions_on();
// A user's release of the left button (click) or press of the right one (context_menu) at p; the control under it is
// read on the UIA thread.
void click_action(POINT p, bool context_menu);
// A shortcut or submit (kind) with its keys, sent to pid, the foreground app; its focused control is read on the UIA
// thread.
void key_action(DWORD pid, const char* kind, std::string keys);
// hwnd came to the front: a window notification to each ax.watch of its owner with window, when hwnd is not the last
// window of it that did.
void front_changed(HWND hwnd);

// ---- text

inline std::wstring take_wide(BSTR text) {
    std::wstring out = text ? std::wstring(text, SysStringLen(text)) : std::wstring();
    SysFreeString(text);
    return out;
}


// The number of Unicode scalars of UTF-8 text, and its first n of them.
inline size_t scalars(const std::string& text) {
    size_t count = 0;
    for (unsigned char c : text) count += (c & 0xC0) != 0x80;
    return count;
}

inline std::string first_scalars(const std::string& text, size_t n) {
    size_t at = 0;
    for (size_t seen = 0; at < text.size(); ++at) {
        if ((static_cast<unsigned char>(text[at]) & 0xC0) != 0x80 && seen++ == n) break;
    }
    return text.substr(0, at);
}

// ---- elements

// The FrameworkId of Chromium's elements: a read-only Document of it is a page (or a PDF in one), whose Name is its title.
inline const wchar_t* const kPageFramework = L"Chrome";

// A control one types in, as AXRules.isEditable: Edit, ComboBox, or a Document, a RichEdit's or a multi-line edit's,
// also a read-only one as an AXTextArea, unless it is a page (`page`), macOS's AXWebArea.
inline bool typed_in(CONTROLTYPEID type, bool page) {
    return type == UIA_EditControlTypeId || type == UIA_ComboBoxControlTypeId ||
           (type == UIA_DocumentControlTypeId && !page);
}

// word in text with no ASCII letter or digit right before or after it, as AXRules.holds on macOS.
inline bool holds_word(const std::wstring& text, const wchar_t* word) {
    auto wordy = [&](size_t at) {
        wchar_t c = text[at];
        return (c >= L'a' && c <= L'z') || (c >= L'A' && c <= L'Z') || (c >= L'0' && c <= L'9');
    };
    const size_t length = std::char_traits<wchar_t>::length(word);
    if (length == 0) return false;
    for (size_t at = text.find(word); at != std::wstring::npos; at = text.find(word, at + 1)) {
        if ((at == 0 || !wordy(at - 1)) && (at + length == text.size() || !wordy(at + length))) return true;
    }
    return false;
}

// IsPassword, or a substring of ops.json's secure_keywords in the class name or, of a field one types in (typed_in), the
// Name or HelpText, or one of its words in that Name or HelpText, as AXRules.isSecure reads the role and subrole of
// every element and the title and description of an editable one.
inline bool secure(bool password, bool field, const std::wstring& class_name, const std::wstring& name,
                   const std::wstring& help) {
    if (password) return true;
    std::wstring identity = win32::lower(field ? class_name + L" " + name + L" " + help : class_name);
    for (const wchar_t* keyword : c12_generated::secure_keywords()) {
        if (identity.find(keyword) != std::wstring::npos) return true;
    }
    if (!field) return false;
    std::wstring named = win32::lower(name + L" " + help);
    for (const wchar_t* word : c12_generated::secure_words()) {
        if (holds_word(named, word)) return true;
    }
    return false;
}

// The cached properties of an element, as cache_request() asks for them; one that did not come back keeps its default.
struct Info {
    CONTROLTYPEID type = 0;
    RECT bounds{};
    bool has_bounds = false;  // a non-empty bounding rectangle
    bool password = false;    // IsPassword
    bool secure = false;      // by secure(), or one of its reads failed: no read of a value, label or selection
                              // touches it
    bool offscreen = false, modal = false, editable_value = false;
    DWORD pid = 0;
    std::wstring name, help, class_name;
};

inline bool cached_flag(IUIAutomationElement* element, PROPERTYID property) {
    VARIANT value;
    VariantInit(&value);
    bool on = SUCCEEDED(element->GetCachedPropertyValue(property, &value)) && value.vt == VT_BOOL &&
              value.boolVal != VARIANT_FALSE;
    VariantClear(&value);
    return on;
}

// element's TextPattern takes typing: its document range is not read-only; true when that does not come back. False
// without a TextPattern. Asks the app.
inline bool typed_text(IUIAutomationElement* element) {
    ComPtr<IUIAutomationTextPattern> pattern;
    ComPtr<IUIAutomationTextRange> document;
    if (FAILED(element->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&pattern)))) return true;
    if (!pattern) return false;
    VARIANT fixed;
    VariantInit(&fixed);
    bool typed = FAILED(pattern->get_DocumentRange(&document)) || !document ||
                 FAILED(document->GetAttributeValue(UIA_IsReadOnlyAttributeId, &fixed)) || fixed.vt != VT_BOOL ||
                 fixed.boolVal == VARIANT_FALSE;
    VariantClear(&fixed);
    return typed;
}

inline Info info(IUIAutomationElement* element) {
    Info i;
    if (!element) return i;
    bool all_read = SUCCEEDED(element->get_CachedControlType(&i.type)) && i.type;
    RECT r{};
    if (SUCCEEDED(element->get_CachedBoundingRectangle(&r)) && r.right > r.left && r.bottom > r.top) {
        i.bounds = r;
        i.has_bounds = true;
    }
    BOOL on = FALSE;
    bool read = SUCCEEDED(element->get_CachedIsPassword(&on));
    if (read) i.password = on != FALSE;
    all_read = all_read && read;
    on = FALSE;
    if (SUCCEEDED(element->get_CachedIsOffscreen(&on))) i.offscreen = on != FALSE;
    int pid = 0;
    if (SUCCEEDED(element->get_CachedProcessId(&pid)) && pid > 0) i.pid = static_cast<DWORD>(pid);
    BSTR text = nullptr;
    read = SUCCEEDED(element->get_CachedName(&text));
    if (read) i.name = take_wide(text);
    all_read = all_read && read;
    text = nullptr;
    read = SUCCEEDED(element->get_CachedHelpText(&text));
    if (read) i.help = take_wide(text);
    all_read = all_read && read;
    text = nullptr;
    read = SUCCEEDED(element->get_CachedClassName(&text));
    if (read) i.class_name = take_wide(text);
    all_read = all_read && read;
    text = nullptr;
    // One that does not answer is no page.
    const bool chromium = SUCCEEDED(element->get_CachedFrameworkId(&text)) && take_wide(text) == kPageFramework;
    // TRUE of an element without a value; one that does not answer counts as writable.
    const bool fixed = cached_flag(element, UIA_ValueIsReadOnlyPropertyId);
    i.editable_value = cached_flag(element, UIA_IsValuePatternAvailablePropertyId) && !fixed;
    i.modal = cached_flag(element, UIA_WindowIsModalPropertyId);
    // A property secure() reads that did not come back counts as sensitive.
    i.secure = !all_read || secure(i.password, typed_in(i.type, chromium && fixed), i.class_name, i.name, i.help);
    // Of any other type, a control one types in is one too when a secure name makes it secure: a contenteditable
    // without a role is a Chromium Group whose text, not a value, takes the typing.
    if (!i.secure && secure(false, true, L"", i.name, i.help)) {
        BOOL focusable = TRUE;
        i.secure = i.editable_value ||
                   ((FAILED(element->get_CurrentIsKeyboardFocusable(&focusable)) || focusable) && typed_text(element));
    }
    return i;
}

// The native name and the AX role of each UIA ControlType; null for a type the table lacks.
inline const char* const* find_type(CONTROLTYPEID id) {
    static const char* const types[][2] = {
        {"Button", "AXButton"}, {"Calendar", "AXUnknown"}, {"CheckBox", "AXCheckBox"}, {"ComboBox", "AXComboBox"},
        {"Edit", "AXTextField"}, {"Hyperlink", "AXLink"}, {"Image", "AXImage"}, {"ListItem", "AXRow"},
        {"List", "AXList"}, {"Menu", "AXMenu"}, {"MenuBar", "AXMenuBar"}, {"MenuItem", "AXMenuItem"},
        {"ProgressBar", "AXProgressIndicator"}, {"RadioButton", "AXRadioButton"}, {"ScrollBar", "AXScrollBar"},
        {"Slider", "AXSlider"}, {"Spinner", "AXIncrementor"}, {"StatusBar", "AXGroup"}, {"Tab", "AXTabGroup"},
        {"TabItem", "AXRadioButton"}, {"Text", "AXStaticText"}, {"ToolBar", "AXToolbar"}, {"ToolTip", "AXHelpTag"},
        {"Tree", "AXOutline"}, {"TreeItem", "AXRow"}, {"Custom", "AXUnknown"}, {"Group", "AXGroup"},
        {"Thumb", "AXUnknown"}, {"DataGrid", "AXTable"}, {"DataItem", "AXRow"}, {"Document", "AXTextArea"},
        {"SplitButton", "AXMenuButton"}, {"Window", "AXWindow"}, {"Pane", "AXGroup"}, {"Header", "AXUnknown"},
        {"HeaderItem", "AXUnknown"}, {"Table", "AXTable"}, {"TitleBar", "AXUnknown"}, {"Separator", "AXUnknown"},
        {"SemanticZoom", "AXUnknown"}, {"AppBar", "AXUnknown"},
    };
    // The ControlType ids run from UIA_ButtonControlTypeId (50000) to UIA_AppBarControlTypeId in the table's order.
    static_assert(static_cast<size_t>(UIA_AppBarControlTypeId - UIA_ButtonControlTypeId + 1) ==
                          sizeof types / sizeof types[0] &&
                      UIA_EditControlTypeId == UIA_ButtonControlTypeId + 4 &&
                      UIA_TextControlTypeId == UIA_ButtonControlTypeId + 20 &&
                      UIA_WindowControlTypeId == UIA_ButtonControlTypeId + 32,
                  "the ControlType table is out of order");
    if (id < UIA_ButtonControlTypeId || id > UIA_AppBarControlTypeId) return nullptr;
    return types[id - UIA_ButtonControlTypeId];
}

// The AX role (AXUnknown for a type the table lacks) and the UIA name (the id for such a type).
inline std::string role(CONTROLTYPEID type) {
    const char* const* found = find_type(type);
    return found ? found[1] : "AXUnknown";
}

inline std::string native_role(CONTROLTYPEID type) {
    const char* const* found = find_type(type);
    return found ? found[0] : std::to_string(type);
}

// AXSecureTextField for IsPassword, AXDialog for a modal window, else null.
inline json::Value subrole(const Info& info) {
    if (info.password) return json::str("AXSecureTextField");
    if (info.type == UIA_WindowControlTypeId && info.modal) return json::str("AXDialog");
    return json::null();
}

inline json::Value frame(const Info& info) { return info.has_bounds ? win32::rect(info.bounds) : json::null(); }

inline bool intersects(const RECT& a, const RECT& b) {
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

// The opaque element_key: the RuntimeId's parts in hex; empty without one. Takes id.
inline std::string runtime_key(SAFEARRAY* id) {
    if (!id) return {};
    LONG low = 0, high = -1;
    SafeArrayGetLBound(id, 1, &low);
    SafeArrayGetUBound(id, 1, &high);
    std::string key;
    for (LONG k = low; k <= high; ++k) {
        int part = 0;
        if (FAILED(SafeArrayGetElement(id, &k, &part))) break;
        char hex[16];
        std::snprintf(hex, sizeof hex, "%x", static_cast<unsigned>(part));
        key += (key.empty() ? "" : ".") + std::string(hex);
    }
    SafeArrayDestroy(id);
    return key;
}

inline json::Value element_key(IUIAutomationElement* element) {
    SAFEARRAY* id = nullptr;
    if (!element || FAILED(element->GetRuntimeId(&id))) return json::null();
    std::string key = runtime_key(id);
    return key.empty() ? json::null() : json::str(key);
}

// ---- processes and windows

// A process that exists; one this helper may not open still exists.
inline bool alive(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return GetLastError() == ERROR_ACCESS_DENIED;
    DWORD code = 0;
    bool running = GetExitCodeProcess(process, &code) && code == STILL_ACTIVE;
    CloseHandle(process);
    return running;
}

// A pid param of a live process, else 0.
inline DWORD live_pid(const json::Value& pid) {
    if (pid.i > static_cast<int64_t>(MAXDWORD)) return 0;
    return alive(static_cast<DWORD>(pid.i)) ? static_cast<DWORD>(pid.i) : 0;
}

// Lower case; empty when unknown.
inline std::wstring exe_name(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return {};
    std::wstring name = win32::lower(win32::base_name(win32::image_path(process)));
    CloseHandle(process);
    return name;
}

// The foreground window when pid owns it, else pid's front-most normal window on screen, else nullptr: an always-on-top
// popup of it (a fullscreen browser's exit hint) is not the window the user looks at.
inline HWND front_window(DWORD pid) {
    HWND front = GetForegroundWindow();
    HWND root = front ? GetAncestor(front, GA_ROOT) : nullptr;
    if (root && win32::owner_pid(root) == pid) return root;
    for (const win32::Window& w : win32::screen_windows()) {
        if (w.pid == pid && w.layer == 0) return w.hwnd;
    }
    return nullptr;
}

// The window's thread answers a message within 50 ms. UIA's calls into a window whose thread is busy or hung wait up
// to its ConnectionTimeout; one this helper may not send messages to (a higher integrity level) counts as answering.
inline bool answers(HWND hwnd) {
    SetLastError(ERROR_SUCCESS);
    if (SendMessageTimeoutW(hwnd, WM_NULL, 0, 0, SMTO_ABORTIFHUNG | SMTO_BLOCK, 50, nullptr)) return true;
    return GetLastError() == ERROR_ACCESS_DENIED;
}

// Asks for window, restored when minimized, as the foreground window and on top of the others; the switch may land a
// moment later. Windows' foreground lock refuses SetForegroundWindow to a process without the user's last input, which
// the shell's helper never has; the same call from this thread joined to the input of the foreground window's thread
// passes it. That join shares the two threads' key state and focus for this call only; the other ways past the lock
// send input (a synthetic Alt press), change a system setting (SPI_SETFOREGROUNDLOCKTIMEOUT) or minimize and restore
// the window. No join with a thread that answers no message: the switch would wait on it.
inline void bring_front(HWND window) {
    if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
    if (GetForegroundWindow() != window && (!SetForegroundWindow(window) || GetForegroundWindow() != window)) {
        HWND front = GetForegroundWindow();
        DWORD theirs = front ? GetWindowThreadProcessId(front, nullptr) : 0, mine = GetCurrentThreadId();
        bool joined = theirs && theirs != mine && answers(front) && AttachThreadInput(mine, theirs, TRUE);
        BringWindowToTop(window);
        SetForegroundWindow(window);
        if (joined) AttachThreadInput(mine, theirs, FALSE);
    }
    BringWindowToTop(window);
}

inline std::vector<ComPtr<IUIAutomationElement>> elements(IUIAutomationElementArray* found) {
    std::vector<ComPtr<IUIAutomationElement>> out;
    int count = 0;
    if (!found || FAILED(found->get_Length(&count))) return out;
    for (int k = 0; k < count; ++k) {
        ComPtr<IUIAutomationElement> element;
        if (SUCCEEDED(found->GetElement(k, &element)) && element) out.push_back(element);
    }
    return out;
}

inline json::Value result_with(const char* key, json::Value value) {
    json::Value result = json::object();
    result.set(key, std::move(value));
    return result;
}

}  // namespace uia
