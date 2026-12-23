// UI Automation: two MTA threads make every UIA call, each with an IUIAutomation of its own. One reads windows and has the
// event handlers, the other only what has the focus, so that a slow window holds no focus read up.
#pragma once

#define NOMINMAX
#include <windows.h>
#include <comdef.h>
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

namespace uia {

using Microsoft::WRL::ComPtr;

// Waits for a UIA thread, inside the ops' timeout_ms of ops.json.
constexpr DWORD kProbeMs = 800;
constexpr DWORD kWatchMs = 1500;
constexpr DWORD kTextMs = 2500;
constexpr DWORD kWatchReadMs = 300;
constexpr DWORD kTreeMs = 1700;
constexpr DWORD kTabMs = 1500;
constexpr DWORD kSampleMs = 400;
// secure_or_under: the elements read at most, the time it takes at most, and how long its answer is kept.
constexpr int kAncestorLimit = 64;
constexpr ULONGLONG kAncestorMs = 150;
constexpr ULONGLONG kAncestorKeepMs = 2000;
// The most UTF-16 units one value or selection read takes.
constexpr int kMaxTextUnits = 1 << 18;

// Work that starts after limit_ms still runs, so it may only touch what it owns; pid (not 0) gets the back-off.
enum class On { windows, focus };  // which of the two threads
bool call(DWORD limit_ms, DWORD pid, std::function<void(IUIAutomation*)> work, On on = On::windows);
bool available();

// An app that timed out answers ax_timeout for 2 s without being asked.
bool skipped(DWORD pid);

inline Outcome timeout() { return failure("ax_timeout", "the app did not answer UI Automation in time", true); }
inline Outcome gone() { return failure("process_gone", "no process has that pid"); }

inline Outcome on_uia(DWORD limit_ms, DWORD pid, std::function<Outcome(IUIAutomation*)> read, On on = On::windows) {
    if (!available()) return failure("internal", "UI Automation could not start");
    auto out = std::make_shared<Outcome>();
    if (!call(limit_ms, pid, [out, read](IUIAutomation* automation) {
            try {
                *out = read(automation);
            } catch (const std::exception&) {
                *out = failure("internal", "the UI Automation read threw");
            }
        }, on)) {
        return timeout();
    }
    return *out;
}

// The first timeout puts the app on the back-off list.
struct Reads {
    DWORD pid = 0;  // 0 until the app is known
    bool timed_out = false;
    bool ok(HRESULT hr);
};

// While it lives, a UIA call waits at most ms for an app.
class Patience {
public:
    Patience(IUIAutomation* automation, ULONGLONG ms);
    ~Patience();
    Patience(const Patience&) = delete;
    Patience& operator=(const Patience&) = delete;

private:
    IUIAutomation* automation_;
};

ComPtr<IUIAutomationCacheRequest> make_cache(IUIAutomation* automation, std::initializer_list<PROPERTYID> properties,
                                             AutomationElementMode mode = AutomationElementMode_Full);
IUIAutomationCacheRequest* cache_request(IUIAutomation* automation);

using Condition = ComPtr<IUIAutomationCondition>;

// Pass a number as a long: an int would make a VT_INT, which UIA refuses.
inline Condition condition(IUIAutomation* automation, PROPERTYID property, const _variant_t& value,
                           PropertyConditionFlags flags = PropertyConditionFlags_None) {
    Condition made;
    automation->CreatePropertyConditionEx(property, value, flags, &made);
    return made;
}

inline Condition of_type(IUIAutomation* automation, CONTROLTYPEID type) {
    return condition(automation, UIA_ControlTypePropertyId, static_cast<long>(type));
}

// Null when UIA cannot make them or a part is null.
Condition any_of(IUIAutomation* automation, const std::vector<Condition>& parts);
Condition all_of(IUIAutomation* automation, const std::vector<Condition>& parts);
Condition none_of(IUIAutomation* automation, const std::vector<Condition>& parts);
// property holds one of words, in any case and anywhere: UIA cannot bound words.
Condition holds(IUIAutomation* automation, PROPERTYID property, const std::vector<const wchar_t*>& words);
// Holds a keyword of secure(), or a word of it.
Condition secure_keyword(IUIAutomation* automation, std::initializer_list<PROPERTYID> properties);

// The desktop's element, which UIA answers as the focus when nothing has it.
bool is_desktop(IUIAutomation* automation, IUIAutomationElement* element);
// Null when pid (0: any app) does not own the focus, or the read failed.
ComPtr<IUIAutomationElement> focused(IUIAutomation* automation, DWORD pid, Reads& reads);
ComPtr<IUIAutomationTextPattern> text_pattern(IUIAutomationElement* element, Reads& reads);
struct Info;
// element or one above it may be a password control, whose text a child holds; an unfinished walk counts as one.
bool secure_or_under(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads);
// Before typing, not before a read: only a password control found above element counts, an unfinished walk does not.
bool inside_password(IUIAutomation* automation, IUIAutomationElement* element);
// After a focus change.
void forget_ancestors();
// Neither element nor the page around it, whose text holds theirs, has a password control; false when either was not read.
bool page_clear(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads);
// The first selection's text; null when there is none, or when it is refused: in or over a password control, or unread
// around it.
struct Selection { int start = -1, length = 0; };
json::Value selected_text(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads,
                          Selection* range = nullptr, bool* refused = nullptr);
// Never of a password control. cut: there were more than max_units UTF-16 units; unread: neither pattern gave a text.
json::Value value_text(IUIAutomationElement* element, const Info& info, int max_units, Reads& reads,
                       bool* cut = nullptr, bool* unread = nullptr);

struct Focus {
    std::optional<bool> blocked;     // a password control (guard: Info::secure) has the focus; empty: UIA cannot tell
    std::vector<json::Value> roles;  // role, native role, then the window's and its subrole; null where UIA does not answer
};
// Not from a UIA thread.
Focus read_focus(DWORD front, bool guard, bool roles = false);

bool actions_on();
void click_action(POINT p, bool context_menu);
void key_action(DWORD pid, const char* kind, std::string keys);
// From the foreground hook: UIA has no event for a window coming to the front.
void front_changed(HWND hwnd);

// ---- text

inline std::wstring take_wide(BSTR text) {
    std::wstring out = text ? std::wstring(text, SysStringLen(text)) : std::wstring();
    SysFreeString(text);
    return out;
}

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

// A read-only Document of this FrameworkId is a web page (or a PDF in one).
inline const wchar_t* const kPageFramework = L"Chrome";

// A control one types in, as AXRules.isEditable on macOS.
inline bool typed_in(CONTROLTYPEID type, bool page) {
    return type == UIA_EditControlTypeId || type == UIA_ComboBoxControlTypeId ||
           (type == UIA_DocumentControlTypeId && !page);
}

// No ASCII letter or digit right before or after it, as AXRules.holds on macOS.
inline bool holds_word(const std::wstring& text, const wchar_t* word) {
    auto wordy = [&](size_t at) {
        wchar_t c = text[at];
        return (c >= L'a' && c <= L'z') || (c >= L'A' && c <= L'Z') || (c >= L'0' && c <= L'9');
    };
    const size_t length = std::char_traits<wchar_t>::length(word);
    for (size_t at = text.find(word); at != std::wstring::npos; at = text.find(word, at + 1)) {
        if ((at == 0 || !wordy(at - 1)) && (at + length == text.size() || !wordy(at + length))) return true;
    }
    return false;
}

// As AXRules.isSecure on macOS; field: typed_in.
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

// A property that did not come back keeps its default.
struct Info {
    CONTROLTYPEID type = 0;
    RECT bounds{};
    bool has_bounds = false;  // a non-empty bounding rectangle
    bool password = false;    // IsPassword
    bool secure = false;      // by secure(), or one of its reads failed: no read of a value, label or selection
    bool offscreen = false, modal = false, editable_value = false;
    DWORD pid = 0;
    std::wstring name, help, class_name;
};

// The cached_ reads are empty when it is not in the cache or the element does not support its pattern.
inline _variant_t cached(IUIAutomationElement* element, PROPERTYID property) {
    _variant_t value;
    element->GetCachedPropertyValue(property, &value);
    return value;
}

inline std::optional<bool> cached_bool(IUIAutomationElement* element, PROPERTYID property) {
    _variant_t value = cached(element, property);
    return value.vt == VT_BOOL ? std::optional<bool>(value.boolVal != VARIANT_FALSE) : std::nullopt;
}

inline std::optional<int> cached_int(IUIAutomationElement* element, PROPERTYID property) {
    _variant_t value = cached(element, property);
    return value.vt == VT_I4 ? std::optional<int>(value.lVal) : std::nullopt;
}

inline std::optional<std::wstring> cached_wide(IUIAutomationElement* element, PROPERTYID property) {
    _variant_t value = cached(element, property);
    if (value.vt != VT_BSTR || !value.bstrVal) return std::nullopt;
    return std::wstring(value.bstrVal, SysStringLen(value.bstrVal));
}

// Its text takes typing; true when that does not come back. Asks the app.
inline bool typed_text(IUIAutomationElement* element) {
    ComPtr<IUIAutomationTextPattern> pattern;
    ComPtr<IUIAutomationTextRange> document;
    if (FAILED(element->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&pattern)))) return true;
    if (!pattern) return false;
    _variant_t fixed;
    return FAILED(pattern->get_DocumentRange(&document)) || !document ||
           FAILED(document->GetAttributeValue(UIA_IsReadOnlyAttributeId, &fixed)) || fixed.vt != VT_BOOL ||
           fixed.boolVal == VARIANT_FALSE;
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
    auto text = [&](HRESULT (STDMETHODCALLTYPE IUIAutomationElement::*read)(BSTR*), std::wstring& into) {
        BSTR text = nullptr;
        const bool came = SUCCEEDED((element->*read)(&text));
        into = take_wide(text);
        return came;
    };
    all_read &= text(&IUIAutomationElement::get_CachedName, i.name);
    all_read &= text(&IUIAutomationElement::get_CachedHelpText, i.help);
    all_read &= text(&IUIAutomationElement::get_CachedClassName, i.class_name);
    BOOL password = FALSE, offscreen = FALSE;
    all_read &= SUCCEEDED(element->get_CachedIsPassword(&password));
    element->get_CachedIsOffscreen(&offscreen);
    i.password = password != FALSE;
    i.offscreen = offscreen != FALSE;
    int pid = 0;
    element->get_CachedProcessId(&pid);
    i.pid = static_cast<DWORD>(pid);
    // One that does not answer is no page.
    std::wstring framework;
    text(&IUIAutomationElement::get_CachedFrameworkId, framework);
    // TRUE of an element without a value; one that does not answer counts as writable.
    const bool fixed = cached_bool(element, UIA_ValueIsReadOnlyPropertyId) == true;
    i.editable_value = cached_bool(element, UIA_IsValuePatternAvailablePropertyId) == true && !fixed;
    i.modal = cached_bool(element, UIA_WindowIsModalPropertyId) == true;
    // A property secure() reads that did not come back counts as sensitive.
    i.secure = !all_read || secure(i.password, typed_in(i.type, framework == kPageFramework && fixed), i.class_name, i.name, i.help);
    // A contenteditable without a role is a Chromium Group whose text, not a value, takes the typing.
    if (!i.secure && secure(false, true, L"", i.name, i.help)) {
        BOOL focusable = TRUE;
        i.secure = i.editable_value ||
                   ((FAILED(element->get_CurrentIsKeyboardFocusable(&focusable)) || focusable) && typed_text(element));
    }
    return i;
}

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

inline std::string role(CONTROLTYPEID type) {
    const char* const* found = find_type(type);
    return found ? found[1] : "AXUnknown";
}

inline std::string native_role(CONTROLTYPEID type) {
    const char* const* found = find_type(type);
    return found ? found[0] : std::to_string(type);
}

inline json::Value subrole(const Info& info) {
    if (info.password) return json::str("AXSecureTextField");
    if (info.type == UIA_WindowControlTypeId && info.modal) return json::str("AXDialog");
    return json::null();
}

inline json::Value frame(const Info& info) { return info.has_bounds ? win32::rect(info.bounds) : json::null(); }

inline bool intersects(const RECT& a, const RECT& b) {
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

// The opaque element_key: the RuntimeId's parts in hex. Takes id.
inline std::string runtime_key(SAFEARRAY* id) {
    if (!id) return {};
    std::string key;
    for (ULONG k = 0; k < id->rgsabound[0].cElements; ++k) {
        char hex[16];
        std::snprintf(hex, sizeof hex, k ? ".%x" : "%x", static_cast<const unsigned*>(id->pvData)[k]);
        key += hex;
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

// 0 for a process that is gone; one this helper may not open still exists.
inline DWORD live_pid(const json::Value& asked) {
    if (asked.i > static_cast<int64_t>(MAXDWORD)) return 0;
    const DWORD pid = static_cast<DWORD>(asked.i);
    win32::Handle process = win32::open_process(pid);
    if (!process.IsValid()) return GetLastError() == ERROR_ACCESS_DENIED ? pid : 0;
    DWORD code = 0;
    return GetExitCodeProcess(process.Get(), &code) && code == STILL_ACTIVE ? pid : 0;
}

// Lower case; empty when unknown.
inline std::wstring exe_name(DWORD pid) {
    return win32::lower(win32::base_name(win32::image_path(win32::open_process(pid).Get())));
}

// Not pid's always-on-top popup (a fullscreen browser's exit hint), which is not the window the user looks at.
inline HWND front_window(DWORD pid) {
    HWND root = win32::front_root();
    if (win32::owner_pid(root) == pid) return root;
    for (const win32::Window& w : win32::screen_windows()) {
        if (w.pid == pid && w.layer == 0) return w.hwnd;
    }
    return nullptr;
}

// Within 50 ms; a window this helper may not send messages to (a higher integrity level) counts as answering.
inline bool answers(HWND hwnd) {
    SetLastError(ERROR_SUCCESS);
    if (SendMessageTimeoutW(hwnd, WM_NULL, 0, 0, SMTO_ABORTIFHUNG | SMTO_BLOCK, 50, nullptr)) return true;
    return GetLastError() == ERROR_ACCESS_DENIED;
}

// Joined to the input of the thread in front, the call passes the foreground lock; never joined to one that hangs.
inline void bring_front(HWND window) {
    if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
    if (GetForegroundWindow() != window && (!SetForegroundWindow(window) || GetForegroundWindow() != window)) {
        HWND front = GetForegroundWindow();
        DWORD theirs = GetWindowThreadProcessId(front, nullptr), mine = GetCurrentThreadId();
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

}  // namespace uia
