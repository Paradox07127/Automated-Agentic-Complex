// The UIA thread and the reads the ax.* handlers share; ax.focused, ax.selected_text, and ax.watch with its event
// handlers and ax.notification; input.actions' reads and attention.sample's focus roles.
#include "uia.h"

#include "ancestors.h"
#include "crash.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <deque>
#include <exception>
#include <map>
#include <mutex>
#include <thread>
#include <utility>
#include <vector>

namespace uia {
namespace {

constexpr HRESULT kUiaTimeout = static_cast<HRESULT>(0x80131505L);  // UIA_E_TIMEOUT
// ConnectionTimeout and TransactionTimeout, kept under 2000 ms.
constexpr DWORD kUiaTimeoutMs = 1000;
constexpr ULONGLONG kBackOffMs = 2000;
constexpr LONG kCaretMargin = 40;
constexpr size_t kLabelScalars = 200;  // a static text's label

struct Done {
    std::mutex lock;
    std::condition_variable finished;
    bool started = false, done = false, abandoned = false, threw = false;
};

struct Task {
    std::function<void(IUIAutomation*)> work;
    std::shared_ptr<Done> done;  // null for posted work
    const char* op = crash_op();  // the queuing thread's
};

std::mutex g_queue_lock;
std::condition_variable g_queue_ready;
std::deque<Task> g_queue;
std::once_flag g_once;
std::atomic<bool> g_available{false};
std::mutex g_skip_lock;
std::map<DWORD, ULONGLONG> g_skip_until;
// UIA thread only.
IUIAutomation* g_automation = nullptr;
IUIAutomationCacheRequest* g_cache = nullptr;

void thread_main(HANDLE started) {
    if (SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) {
        CoCreateInstance(__uuidof(CUIAutomation8), nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&g_automation));
    }
    ComPtr<IUIAutomation2> limits;
    if (g_automation && SUCCEEDED(g_automation->QueryInterface(IID_PPV_ARGS(&limits)))) {
        limits->put_ConnectionTimeout(kUiaTimeoutMs);
        limits->put_TransactionTimeout(kUiaTimeoutMs);
    }
    // Loads what UIA needs before the first op's limit starts; the desktop element answers without asking an app.
    ComPtr<IUIAutomationElement> desktop;
    if (g_automation && cache_request(g_automation)) g_automation->GetRootElementBuildCache(g_cache, &desktop);
    g_available = g_automation != nullptr;
    SetEvent(started);
    for (;;) {
        Task task;
        {
            std::unique_lock<std::mutex> hold(g_queue_lock);
            g_queue_ready.wait(hold, [] { return !g_queue.empty(); });
            task = std::move(g_queue.front());
            g_queue.pop_front();
        }
        if (task.done) {
            std::lock_guard<std::mutex> hold(task.done->lock);
            if (task.done->abandoned) continue;
            task.done->started = true;
        }
        bool threw = false;
        crash_set_op(task.op);
        try {
            task.work(g_automation);
        } catch (const std::exception&) {
            threw = true;
        }
        crash_set_op(nullptr);
        if (task.done) {
            std::lock_guard<std::mutex> hold(task.done->lock);
            task.done->threw = threw;
            task.done->done = true;
            task.done->finished.notify_all();
        }
    }
}

void start() {
    std::call_once(g_once, [] {
        HANDLE started = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!started) return;
        try {
            std::thread(thread_main, started).detach();
            WaitForSingleObject(started, INFINITE);
        } catch (const std::exception&) {
        }
        CloseHandle(started);
    });
}

void enqueue(Task task) {
    {
        std::lock_guard<std::mutex> hold(g_queue_lock);
        g_queue.push_back(std::move(task));
    }
    g_queue_ready.notify_one();
}

// The first rectangle of a text range.
bool range_rect(IUIAutomationTextRange* range, Reads& reads, RECT& out) {
    SAFEARRAY* rects = nullptr;
    if (!reads.ok(range->GetBoundingRectangles(&rects)) || !rects) return false;
    LONG low = 0, high = -1;
    SafeArrayGetLBound(rects, 1, &low);
    SafeArrayGetUBound(rects, 1, &high);
    double v[4] = {};
    bool found = high - low + 1 >= 4;
    for (LONG k = 0; found && k < 4; ++k) {
        LONG at = low + k;
        found = SUCCEEDED(SafeArrayGetElement(rects, &at, &v[k]));
    }
    SafeArrayDestroy(rects);
    if (!found || v[3] <= 0) return false;
    out = {std::lround(v[0]), std::lround(v[1]), std::lround(v[0] + v[2]), std::lround(v[1] + v[3])};
    return true;
}

// The UTF-16 length of the document's text before first's start, read and dropped; -1 when unread or kMaxTextUnits
// or more.
int prefix_units(IUIAutomationTextPattern* pattern, IUIAutomationTextRange* first, Reads& reads) {
    ComPtr<IUIAutomationTextRange> before;
    BSTR head = nullptr;
    int units = -1;
    if (reads.ok(pattern->get_DocumentRange(&before)) && before &&
        reads.ok(before->MoveEndpointByRange(TextPatternRangeEndpoint_End, first, TextPatternRangeEndpoint_Start)) &&
        reads.ok(before->GetText(kMaxTextUnits, &head)) && SysStringLen(head) < kMaxTextUnits) {
        units = static_cast<int>(SysStringLen(head));
    }
    SysFreeString(head);
    return units;
}

// Queues work for the UIA thread without waiting.
void post(std::function<void(IUIAutomation*)> work) {
    start();
    if (g_available) enqueue({std::move(work), nullptr});
}

void back_off(DWORD pid) {
    std::lock_guard<std::mutex> hold(g_skip_lock);
    g_skip_until[pid] = GetTickCount64() + kBackOffMs;
}

}  // namespace

bool call(DWORD limit_ms, DWORD pid, std::function<void(IUIAutomation*)> work) {
    start();
    if (!g_available) return false;
    auto done = std::make_shared<Done>();
    enqueue({std::move(work), done});
    std::unique_lock<std::mutex> hold(done->lock);
    if (done->finished.wait_for(hold, std::chrono::milliseconds(limit_ms), [&] { return done->done; })) {
        return !done->threw;
    }
    done->abandoned = true;
    if (pid && done->started) back_off(pid);
    return false;
}

bool available() {
    start();
    return g_available;
}

bool skipped(DWORD pid) {
    std::lock_guard<std::mutex> hold(g_skip_lock);
    auto found = g_skip_until.find(pid);
    return found != g_skip_until.end() && found->second > GetTickCount64();
}

bool Reads::ok(HRESULT hr) {
    if (SUCCEEDED(hr)) return true;
    if (hr == kUiaTimeout || hr == HRESULT_FROM_WIN32(ERROR_TIMEOUT)) {
        timed_out = true;
        if (pid) back_off(pid);
    }
    return false;
}

Patience::Patience(IUIAutomation* automation, ULONGLONG ms) {
    if (FAILED(automation->QueryInterface(IID_PPV_ARGS(&limits_)))) return;
    auto wait = static_cast<DWORD>(std::clamp<ULONGLONG>(ms, 1, kUiaTimeoutMs));
    limits_->put_ConnectionTimeout(wait);
    limits_->put_TransactionTimeout(wait);
}

Patience::~Patience() {
    if (!limits_) return;
    limits_->put_ConnectionTimeout(kUiaTimeoutMs);
    limits_->put_TransactionTimeout(kUiaTimeoutMs);
}

IUIAutomationCacheRequest* cache_request(IUIAutomation* automation) {
    if (g_cache || FAILED(automation->CreateCacheRequest(&g_cache))) return g_cache;
    for (PROPERTYID id : {UIA_ControlTypePropertyId, UIA_BoundingRectanglePropertyId, UIA_IsPasswordPropertyId,
                          UIA_IsOffscreenPropertyId, UIA_ProcessIdPropertyId, UIA_NamePropertyId,
                          UIA_HelpTextPropertyId, UIA_ClassNamePropertyId, UIA_IsValuePatternAvailablePropertyId,
                          UIA_ValueIsReadOnlyPropertyId, UIA_FrameworkIdPropertyId, UIA_WindowIsModalPropertyId}) {
        g_cache->AddProperty(id);
    }
    return g_cache;
}

bool is_desktop(IUIAutomation* automation, IUIAutomationElement* element) {
    ComPtr<IUIAutomationElement> root;
    BOOL same = FALSE;
    return SUCCEEDED(automation->GetRootElement(&root)) && root &&
           SUCCEEDED(automation->CompareElements(element, root.Get(), &same)) && same;
}

ComPtr<IUIAutomationElement> focused(IUIAutomation* automation, DWORD pid, Reads& reads) {
    ComPtr<IUIAutomationElement> element;
    // UIA asks the app in front for the focus: a timeout of it is not another app's.
    const DWORD app = reads.pid;
    if (win32::owner_pid(GetForegroundWindow()) != app) reads.pid = 0;
    const bool read = reads.ok(automation->GetFocusedElementBuildCache(cache_request(automation), &element));
    reads.pid = app;
    if (!read || !element || is_desktop(automation, element.Get())) return nullptr;
    // In a Store or WebView2 app the focused element is another process's than the window in front.
    if (pid && info(element.Get()).pid != pid && win32::owner_pid(GetForegroundWindow()) != pid) return nullptr;
    return element;
}

ComPtr<IUIAutomationTextPattern> text_pattern(IUIAutomationElement* element, Reads& reads) {
    ComPtr<IUIAutomationTextPattern> pattern;
    if (!reads.ok(element->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&pattern)))) pattern.Reset();
    return pattern;
}

ComPtr<IUIAutomationCondition> secure_keyword(IUIAutomation* automation, std::initializer_list<PROPERTYID> properties) {
    std::vector<ComPtr<IUIAutomationCondition>> made;
    std::vector<IUIAutomationCondition*> any;
    auto flags =
        static_cast<PropertyConditionFlags>(PropertyConditionFlags_IgnoreCase | PropertyConditionFlags_MatchSubstring);
    for (PROPERTYID property : properties) {
        std::vector<const wchar_t*> keywords = c12_generated::secure_keywords();
        if (property != UIA_ClassNamePropertyId) {
            keywords.insert(keywords.end(), c12_generated::secure_words().begin(), c12_generated::secure_words().end());
        }
        for (const wchar_t* keyword : keywords) {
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
    ComPtr<IUIAutomationCondition> either;
    if (FAILED(automation->CreateOrConditionFromNativeArray(any.data(), static_cast<int>(any.size()), &either))) {
        return nullptr;
    }
    return either;
}

namespace {

// UIA thread only: secure() as a condition; null when UIA cannot make it.
IUIAutomationCondition* secure_control(IUIAutomation* automation) {
    static IUIAutomationCondition* made = nullptr;
    if (made) return made;
    VARIANT yes;
    VariantInit(&yes);
    yes.vt = VT_BOOL;
    yes.boolVal = VARIANT_TRUE;
    ComPtr<IUIAutomationCondition> password = condition(automation, UIA_IsPasswordPropertyId, yes);
    ComPtr<IUIAutomationCondition> edit = condition(automation, UIA_ControlTypePropertyId, UIA_EditControlTypeId);
    ComPtr<IUIAutomationCondition> combo = condition(automation, UIA_ControlTypePropertyId, UIA_ComboBoxControlTypeId);
    ComPtr<IUIAutomationCondition> document =
        condition(automation, UIA_ControlTypePropertyId, UIA_DocumentControlTypeId);
    ComPtr<IUIAutomationCondition> fixed = condition(automation, UIA_ValueIsReadOnlyPropertyId, yes);
    ComPtr<IUIAutomationCondition> chromium = condition(automation, UIA_FrameworkIdPropertyId, kPageFramework);
    ComPtr<IUIAutomationCondition> marked = secure_keyword(automation, {UIA_ClassNamePropertyId});
    ComPtr<IUIAutomationCondition> named = secure_keyword(automation, {UIA_NamePropertyId, UIA_HelpTextPropertyId});
    ComPtr<IUIAutomationCondition> page, no_page, typed, field, secret;
    if (!password || !edit || !combo || !document || !fixed || !chromium || !marked || !named ||
        FAILED(automation->CreateAndCondition(chromium.Get(), fixed.Get(), &page)) ||
        FAILED(automation->CreateNotCondition(page.Get(), &no_page)) ||
        FAILED(automation->CreateAndCondition(document.Get(), no_page.Get(), &typed))) {
        return nullptr;
    }
    IUIAutomationCondition* fields[] = {edit.Get(), combo.Get(), typed.Get()};
    if (FAILED(automation->CreateOrConditionFromNativeArray(fields, 3, &field)) ||
        FAILED(automation->CreateAndCondition(named.Get(), field.Get(), &secret))) {
        return nullptr;
    }
    IUIAutomationCondition* any[] = {password.Get(), marked.Get(), secret.Get()};
    if (FAILED(automation->CreateOrConditionFromNativeArray(any, 3, &made))) made = nullptr;
    return made;
}

// The nearest element of type at or above element, else the desktop: with nothing to match UIA fails as it does when it
// cannot search. Null when it could not search. With the properties of cache_request.
ComPtr<IUIAutomationElement> nearest(IUIAutomation* automation, IUIAutomationElement* element, CONTROLTYPEID type,
                                     Reads& reads) {
    ComPtr<IUIAutomationCondition> wanted = condition(automation, UIA_ControlTypePropertyId, type);
    ComPtr<IUIAutomationCondition> desktop =
        condition(automation, UIA_NativeWindowHandlePropertyId,
                  static_cast<int>(reinterpret_cast<intptr_t>(GetDesktopWindow())));
    ComPtr<IUIAutomationCondition> either;
    ComPtr<IUIAutomationTreeWalker> walker;
    ComPtr<IUIAutomationElement> found;
    if (!wanted || !desktop || FAILED(automation->CreateOrCondition(wanted.Get(), desktop.Get(), &either)) ||
        FAILED(automation->CreateTreeWalker(either.Get(), &walker)) ||
        !reads.ok(walker->NormalizeElementBuildCache(element, cache_request(automation), &found))) {
        return nullptr;
    }
    return found;
}

// ancestors::secure_or_under of element (info) up the raw view; its parent the desktop, or none, is the top.
bool ancestor_secure(IUIAutomation* automation, IUIAutomationElement* element, const Info& given, Reads& reads) {
    ComPtr<IUIAutomationTreeWalker> raw;
    ComPtr<IUIAutomationElement> desktop;
    IUIAutomationCacheRequest* cache = cache_request(automation);
    if (!cache || FAILED(automation->get_RawViewWalker(&raw)) || !raw || FAILED(automation->GetRootElement(&desktop)) ||
        !desktop) {
        return true;
    }
    using Node = ComPtr<IUIAutomationElement>;
    const ULONGLONG until = GetTickCount64() + kAncestorMs;
    return ancestors::secure_or_under(
        Node(element), kAncestorLimit,
        [&](const Node& node) { return node.Get() == element ? given.secure : info(node.Get()).secure; },
        [&](const Node& node, Node& up) {
            BOOL top = FALSE;
            if (!reads.ok(raw->GetParentElementBuildCache(node.Get(), cache, &up))) return ancestors::Up::failed;
            if (!up) return ancestors::Up::top;
            if (FAILED(automation->CompareElements(up.Get(), desktop.Get(), &top))) return ancestors::Up::failed;
            return top ? ancestors::Up::top : ancestors::Up::node;
        },
        [&] { return GetTickCount64() >= until; });
}

// UIA thread only: the element secure_or_under last walked above (its pid and key), what it found and when.
struct Above {
    DWORD pid = 0;
    std::string key;
    bool secure = false;
    ULONGLONG at = 0;
};
Above g_above;

}  // namespace

bool secure_or_under(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads) {
    if (info.secure) return true;
    json::Value key = element_key(element);
    const ULONGLONG now = GetTickCount64();
    if (key.type == json::Type::Str && g_above.pid == info.pid && g_above.key == key.s && now - g_above.at < kAncestorKeepMs) {
        return g_above.secure;
    }
    const bool secure = ancestor_secure(automation, element, info, reads);
    if (key.type == json::Type::Str && !reads.timed_out) g_above = {info.pid, key.s, secure, now};
    return secure;
}

void forget_ancestors() { g_above = {}; }

bool reads_selection(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads) {
    if (secure_or_under(automation, element, info, reads)) return false;
    if (info.type == UIA_EditControlTypeId || info.type == UIA_ComboBoxControlTypeId) return true;
    ComPtr<IUIAutomationElement> page(element), held;
    if (info.type != UIA_DocumentControlTypeId) {
        CONTROLTYPEID type = 0;
        page = nearest(automation, element, UIA_DocumentControlTypeId, reads);
        if (!page || FAILED(page->get_CachedControlType(&type))) return false;
        if (type != UIA_DocumentControlTypeId) return true;
    }
    IUIAutomationCondition* secret = secure_control(automation);
    return secret && reads.ok(page->FindFirst(TreeScope_Descendants, secret, &held)) && !held;
}

json::Value selected_text(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads,
                          Selection* range) {
    if (!reads_selection(automation, element, info, reads)) return json::null();
    ComPtr<IUIAutomationTextPattern> pattern = text_pattern(element, reads);
    ComPtr<IUIAutomationTextRangeArray> ranges;
    ComPtr<IUIAutomationTextRange> first;
    int count = 0;
    BSTR text = nullptr;
    if (!pattern || !reads.ok(pattern->GetSelection(&ranges)) || !ranges || FAILED(ranges->get_Length(&count)) ||
        count < 1 || !reads.ok(ranges->GetElement(0, &first)) || !first ||
        !reads.ok(first->GetText(kMaxTextUnits, &text))) {
        return json::null();
    }
    if (range && count == 1 && SysStringLen(text) < kMaxTextUnits) {
        // Compare UTF-16 offsets, as on macOS.
        int start = prefix_units(pattern.Get(), first.Get(), reads);
        if (start >= 0) {
            range->start = start;
            range->length = static_cast<int>(SysStringLen(text));
        }
    }
    std::string selected = win32::utf8(take_wide(text));
    return selected.empty() ? json::null() : json::str(selected);
}

json::Value value_text(IUIAutomationElement* element, const Info& info, int max_units, Reads& reads, bool* cut,
                       bool* unread) {
    if (info.secure) return json::null();
    auto fit = [&](std::wstring text) {
        if (text.size() > static_cast<size_t>(max_units)) {
            text.resize(static_cast<size_t>(max_units));
            if (!text.empty() && IS_HIGH_SURROGATE(text.back())) text.pop_back();
            if (cut) *cut = true;
        }
        return json::str(win32::utf8(text));
    };
    auto by_value = [&]() -> json::Value {
        ComPtr<IUIAutomationValuePattern> pattern;
        BSTR value = nullptr;
        if (!reads.ok(element->GetCurrentPatternAs(UIA_ValuePatternId, IID_PPV_ARGS(&pattern))) || !pattern ||
            !reads.ok(pattern->get_CurrentValue(&value))) {
            return json::null();
        }
        return fit(take_wide(value));
    };
    auto by_text = [&]() -> json::Value {
        ComPtr<IUIAutomationTextPattern> pattern = text_pattern(element, reads);
        ComPtr<IUIAutomationTextRange> document;
        BSTR text = nullptr;
        if (!pattern || !reads.ok(pattern->get_DocumentRange(&document)) || !document ||
            !reads.ok(document->GetText(max_units + 1, &text))) {
            return json::null();
        }
        return fit(take_wide(text));
    };
    bool document = info.type == UIA_DocumentControlTypeId;
    json::Value first = document ? by_text() : by_value();
    if (first.type != json::Type::Null || reads.timed_out) return first;
    json::Value second = document ? by_value() : by_text();
    if (unread && second.type == json::Type::Null) *unread = true;
    return second;
}

namespace {

// By role and subrole as ScreenTargets.isEditable, or a ValuePattern that is not read-only.
bool editable(const Info& info) {
    std::string r = role(info.type);
    return r == "AXTextField" || r == "AXTextArea" || r == "AXComboBox" || info.password || info.editable_value;
}

// The caret at the selection's start when it lies within 40 px of the control, else null.
json::Value caret(IUIAutomationElement* element, const Info& info, Reads& reads) {
    if (info.secure || !info.has_bounds) return json::null();
    ComPtr<IUIAutomationTextRange> at;
    ComPtr<IUIAutomationTextPattern2> two;
    BOOL active = FALSE;
    if (reads.ok(element->GetCurrentPatternAs(UIA_TextPattern2Id, IID_PPV_ARGS(&two))) && two &&
        !reads.ok(two->GetCaretRange(&active, &at))) {
        at.Reset();
    }
    if (!at && !reads.timed_out) {
        ComPtr<IUIAutomationTextPattern> pattern = text_pattern(element, reads);
        ComPtr<IUIAutomationTextRangeArray> ranges;
        ComPtr<IUIAutomationTextRange> first;
        int count = 0;
        if (pattern && reads.ok(pattern->GetSelection(&ranges)) && ranges && SUCCEEDED(ranges->get_Length(&count)) &&
            count > 0 && reads.ok(ranges->GetElement(0, &first)) && first && !reads.ok(first->Clone(&at))) {
            at.Reset();
        }
    }
    if (!at) return json::null();
    RECT r{};
    bool found = false;
    int moved = 0;
    // The selection's start, then the character after it, then the right edge of the one before it.
    if (reads.ok(at->MoveEndpointByRange(TextPatternRangeEndpoint_End, at.Get(), TextPatternRangeEndpoint_Start))) {
        found = range_rect(at.Get(), reads, r) ||
                (reads.ok(at->MoveEndpointByUnit(TextPatternRangeEndpoint_End, TextUnit_Character, 1, &moved)) &&
                 moved == 1 && range_rect(at.Get(), reads, r));
        if (!found && !reads.timed_out &&
            reads.ok(at->MoveEndpointByRange(TextPatternRangeEndpoint_End, at.Get(), TextPatternRangeEndpoint_Start)) &&
            reads.ok(at->MoveEndpointByUnit(TextPatternRangeEndpoint_Start, TextUnit_Character, -1, &moved)) &&
            moved == -1 && range_rect(at.Get(), reads, r)) {
            r.left = r.right;
            found = true;
        }
    }
    RECT zone = {info.bounds.left - kCaretMargin, info.bounds.top - kCaretMargin, info.bounds.right + kCaretMargin,
                 info.bounds.bottom + kCaretMargin};
    if (!found || r.bottom - r.top < 4 || r.left < zone.left || r.top < zone.top || r.right > zone.right ||
        r.bottom > zone.bottom) {
        return json::null();
    }
    r.right = std::max(r.right, r.left + 2);
    return win32::rect(r);
}

// What element_json reads of an element's texts: nothing, the value's length, and with it the selection or the value.
struct Asked {
    bool length = false, selected = false, value = false;
};

// An ax_element of element in the top-level window: roles, label (a Text control's first 200 scalars),
// the window's title and element_key; value_length, selected_text and value only when asked. A password control, or an
// element under one (secure_or_under), gives its roles, window title and key only, and a null value when asked; so does
// the value of a Document that holds one or could not be searched for one, whose text holds theirs.
json::Value element_json(IUIAutomation* automation, IUIAutomationElement* element, HWND window, const Asked& asked,
                         Reads& reads) {
    Info i = info(element);
    i.secure = secure_or_under(automation, element, i, reads);
    json::Value v = json::object();
    v.set("role", json::str(role(i.type)));
    v.set("native_role", json::str(native_role(i.type)));
    v.set("subrole", subrole(i));
    std::string label = win32::utf8(!i.name.empty() ? i.name : i.help);
    if (i.type == UIA_TextControlTypeId) label = first_scalars(label, kLabelScalars);
    v.set("label", i.secure || label.empty() ? json::null() : json::str(label));
    bool cut = false;
    json::Value read = json::null();
    if (asked.length && (i.type != UIA_DocumentControlTypeId || reads_selection(automation, element, i, reads))) {
        read = value_text(element, i, kMaxTextUnits, reads, &cut);
    }
    bool counted = read.type == json::Type::Str && !cut;
    v.set("value_length", counted ? json::integer(static_cast<int64_t>(scalars(read.s))) : json::null());
    std::string title = win32::window_title(window);
    v.set("window_title", title.empty() ? json::null() : json::str(title));
    json::Value key = element_key(element);
    if (key.type == json::Type::Str) v.set("element_key", std::move(key));
    if (asked.selected && !i.secure) v.set("selected_text", selected_text(automation, element, i, reads));
    if (asked.value) v.set("value", std::move(read));
    return reads.timed_out ? json::null() : v;
}

}  // namespace

void set_focus_roles(json::Value& result, DWORD front) {
    static const char* const keys[] = {"focus_role", "focus_native_role", "focus_window_role",
                                       "focus_window_native_role", "focus_window_subrole"};
    auto read = std::make_shared<std::array<json::Value, 5>>();
    auto work = [read, front](IUIAutomation* automation) {
        Reads reads;
        reads.pid = front;
        ComPtr<IUIAutomationElement> element = focused(automation, 0, reads);
        if (!element) return;
        Info i = info(element.Get());
        reads.pid = i.pid;
        Info w = info(nearest(automation, element.Get(), UIA_WindowControlTypeId, reads).Get());
        if (reads.timed_out) return;
        (*read)[0] = json::str(role(i.type));
        (*read)[1] = json::str(native_role(i.type));
        if (w.type != UIA_WindowControlTypeId) return;
        (*read)[2] = json::str(role(w.type));
        (*read)[3] = json::str(native_role(w.type));
        (*read)[4] = subrole(w);
    };
    // No back-off for a wait that other ops' reads made long; a timeout of the app itself backs it off.
    bool done = !(front && skipped(front)) && call(kSampleMs, 0, work);
    for (size_t k = 0; k < 5; ++k) result.set(keys[k], done ? (*read)[k] : json::null());
}

// ---- input.actions

namespace {

constexpr int kMaxActionReads = 16;  // actions waiting for their read on the UIA thread; later ones are dropped
constexpr ULONGLONG kClickRepeatMs = 150;

std::atomic<bool> g_actions_live{false};
std::atomic<unsigned> g_actions_era{0};  // a new one each time input.actions turns on: older reads send nothing
std::atomic<int> g_action_reads{0};
std::atomic<unsigned> g_actions_asked{0};  // input.actions requests started
// UIA thread only: the control of the last click sent, and its tick.
std::string g_last_click;
ULONGLONG g_last_click_at = 0;

void post_action(std::function<void(IUIAutomation*)> read) {
    if (g_action_reads.fetch_add(1) >= kMaxActionReads) {
        --g_action_reads;
        return;
    }
    post([read](IUIAutomation* automation) {
        struct Release {
            ~Release() { --g_action_reads; }
        } release;
        read(automation);
    });
}

void send_action(const char* kind, DWORD pid, json::Value target, const std::string* keys, unsigned era) {
    if (g_actions_era != era) return;
    json::Value data = json::object();
    data.set("kind", json::str(kind));
    data.set("pid", json::integer(pid));
    data.set("target", std::move(target));
    if (keys) data.set("keys", json::str(*keys));
    send_event("input.action", std::move(data), g_actions_live);
}

}  // namespace

bool actions_on() { return g_actions_live; }

// The element at p of the window there as the click came, as the system-wide element answers on macOS; no event
// when UIA finds none. An app on the back-off list is not asked, nor one whose window has left p by the time the UIA
// thread reads: its click goes without a target.
void click_action(POINT p, bool context_menu) {
    unsigned era = g_actions_era;
    ULONGLONG at = GetTickCount64();
    HWND under = WindowFromPoint(p);
    HWND window = under ? GetAncestor(under, GA_ROOT) : nullptr;
    DWORD owner = window ? win32::owner_pid(window) : 0;
    if (!owner) return;
    post_action([p, context_menu, era, at, window, owner](IUIAutomation* automation) {
        if (!g_actions_live || g_actions_era != era) return;
        DWORD pid = owner;
        HWND now = WindowFromPoint(p);
        bool there = now && GetAncestor(now, GA_ROOT) == window;
        json::Value target = json::null();
        std::string control = std::to_string(pid);
        if (there && !skipped(pid)) {
            Reads reads;
            reads.pid = pid;
            ComPtr<IUIAutomationElement> hit;
            if (!reads.ok(automation->ElementFromPointBuildCache(p, cache_request(automation), &hit)) || !hit) return;
            Info i = info(hit.Get());
            if (i.pid) pid = i.pid;
            json::Value key = element_key(hit.Get());
            control = std::to_string(pid) + ":" + (key.type == json::Type::Str ? key.s : std::string());
            target = element_json(automation, hit.Get(), window, {true}, reads);
        }
        if (!context_menu) {
            if (control == g_last_click && at - g_last_click_at < kClickRepeatMs) return;
            g_last_click = control;
            g_last_click_at = at;
        }
        send_action(context_menu ? "context_menu" : "click", pid, std::move(target), nullptr, era);
    });
}

void key_action(DWORD pid, const char* kind, std::string keys) {
    unsigned era = g_actions_era;
    post_action([pid, kind, keys, era](IUIAutomation* automation) {
        if (!g_actions_live || g_actions_era != era) return;
        json::Value target = json::null();
        if (!skipped(pid)) {
            Reads reads;
            reads.pid = pid;
            ComPtr<IUIAutomationElement> element = focused(automation, pid, reads);
            if (element) target = element_json(automation, element.Get(), front_window(pid), {true}, reads);
        }
        send_action(kind, pid, std::move(target), &keys, era);
    });
}

// ---- ax.watch

namespace {

enum Kind { kFocus, kWindow, kTitle, kValue, kSelection, kKinds };
const char* const kKindNames[kKinds] = {"focus", "window", "title", "value", "selection"};

// One watch id's subscription.
struct Watch {
    std::string id;  // "" is the default one
    DWORD pid = 0;
    bool kinds[kKinds] = {};
    bool selected = false, value = false;
    std::atomic<bool> live{false};     // its answer is out and it was not stopped
    std::atomic<bool> queued[kKinds];  // a read of that kind waits on the UIA thread
    std::mutex source_lock;            // queued and source, between a notification and its read
    json::Value source[kKinds];        // the element key of the latest notification of that kind
    HWND front = nullptr;              // with window: the last window of pid that came to the front; under g_front_lock
};

// The app's focused element; no doc on Windows.
json::Value watch_element(IUIAutomation* automation, const Watch& watch) {
    Reads reads;
    reads.pid = watch.pid;
    ComPtr<IUIAutomationElement> element = focused(automation, watch.pid, reads);
    if (!element) return json::null();
    return element_json(automation, element.Get(), front_window(watch.pid), {true, watch.selected, watch.value}, reads);
}

// An ax_window: the app's front window's title; Windows has no document path.
json::Value window_json(DWORD pid) {
    HWND hwnd = front_window(pid);
    if (!hwnd) return json::null();
    std::string title = win32::window_title(hwnd);
    json::Value v = json::object();
    v.set("title", title.empty() ? json::null() : json::str(title));
    v.set("doc", json::null());
    return v;
}

// Queues the read of a kind notification of watch, which names the latest sender noted in its source, for the UIA
// thread.
void post_notification(std::shared_ptr<Watch> watch, int kind) {
    post([watch, kind](IUIAutomation* automation) {
        json::Value source;
        {
            std::lock_guard<std::mutex> hold(watch->source_lock);
            watch->queued[kind] = false;
            source = std::move(watch->source[kind]);
            watch->source[kind] = json::null();
        }
        if (!watch->live) return;
        if (kind == kFocus) forget_ancestors();
        bool skip = skipped(watch->pid);
        json::Value data = json::object();
        data.set("pid", json::integer(watch->pid));
        data.set("notification", json::str(kKindNames[kind]));
        data.set("element", skip ? json::null() : watch_element(automation, *watch));
        if (source.type == json::Type::Str) data.set("source_key", source);
        if (kind == kWindow || kind == kTitle) data.set("window", skip ? json::null() : window_json(watch->pid));
        if (!watch->id.empty()) data.set("watch_id", json::str(watch->id));
        send_event("ax.notification", std::move(data), watch->live);
    });
}

std::mutex g_front_lock;
std::vector<std::weak_ptr<Watch>> g_window_watches;  // the watches with window, stopped ones until they go
std::mutex g_listening_lock;
std::vector<std::shared_ptr<Watch>> g_listening;  // the subscriptions the shared handlers serve

class Listener : public IUIAutomationFocusChangedEventHandler,
                 public IUIAutomationEventHandler,
                 public IUIAutomationPropertyChangedEventHandler {
public:
    virtual ~Listener() = default;

    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG left = --refs_;
        if (!left) delete this;
        return left;
    }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** out) override {
        if (!out) return E_POINTER;
        if (iid == __uuidof(IUnknown) || iid == __uuidof(IUIAutomationFocusChangedEventHandler)) {
            *out = static_cast<IUIAutomationFocusChangedEventHandler*>(this);
        } else if (iid == __uuidof(IUIAutomationEventHandler)) {
            *out = static_cast<IUIAutomationEventHandler*>(this);
        } else if (iid == __uuidof(IUIAutomationPropertyChangedEventHandler)) {
            *out = static_cast<IUIAutomationPropertyChangedEventHandler*>(this);
        } else {
            *out = nullptr;
            return E_NOINTERFACE;
        }
        AddRef();
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE HandleFocusChangedEvent(IUIAutomationElement* sender) override {
        notify(sender, kFocus);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE HandleAutomationEvent(IUIAutomationElement* sender, EVENTID event) override {
        notify(sender, event == UIA_Window_WindowOpenedEventId ? kWindow : kSelection);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE HandlePropertyChangedEvent(IUIAutomationElement* sender, PROPERTYID property,
                                                         VARIANT) override {
        CONTROLTYPEID type = 0;
        if (property == UIA_ValueValuePropertyId) notify(sender, kValue);
        if (property == UIA_NamePropertyId && sender && SUCCEEDED(sender->get_CachedControlType(&type)) &&
            type == UIA_WindowControlTypeId) {
            notify(sender, kTitle);
        }
        return S_OK;
    }

private:
    // On a UIA event thread: reads only the sender's cache and key and queues the rest for the UIA thread, one read
    // per kind and subscription.
    void notify(IUIAutomationElement* sender, int kind) {
        int pid = 0;
        if (!sender || FAILED(sender->get_CachedProcessId(&pid))) return;
        std::vector<std::shared_ptr<Watch>> due;
        {
            std::lock_guard<std::mutex> hold(g_listening_lock);
            for (const std::shared_ptr<Watch>& watch : g_listening) {
                if (watch->live && watch->kinds[kind] && watch->pid == static_cast<DWORD>(pid)) due.push_back(watch);
            }
        }
        if (due.empty()) return;
        json::Value source = element_key(sender);
        for (const std::shared_ptr<Watch>& watch : due) {
            {
                std::lock_guard<std::mutex> hold(watch->source_lock);
                watch->source[kind] = source;
                if (watch->queued[kind].exchange(true)) continue;
            }
            post_notification(watch, kind);
        }
    }

    std::atomic<ULONG> refs_{1};
};

// UIA thread only: one set of handlers for all subscriptions.
ComPtr<IUIAutomationFocusChangedEventHandler> g_listener;
ComPtr<IUIAutomationElement> g_root;
bool g_registered[kKinds] = {};

// Focus changes anywhere and the other kinds under the desktop, each registered the first time a subscription asks
// for it; the listener keeps only the subscribed pids'.
bool add_handlers(IUIAutomation* automation, const Watch& watch) {
    IUIAutomationCacheRequest* cache = cache_request(automation);
    if (!cache || (!g_root && (FAILED(automation->GetRootElement(&g_root)) || !g_root))) return false;
    if (!g_listener) g_listener.Attach(new Listener());
    auto* listener = static_cast<Listener*>(g_listener.Get());
    for (int kind = 0; kind < kKinds; ++kind) {
        if (!watch.kinds[kind] || g_registered[kind]) continue;
        HRESULT hr = E_FAIL;
        if (kind == kFocus) {
            hr = automation->AddFocusChangedEventHandler(cache, listener);
        } else if (kind == kWindow || kind == kSelection) {
            hr = automation->AddAutomationEventHandler(
                kind == kWindow ? UIA_Window_WindowOpenedEventId : UIA_Text_TextSelectionChangedEventId, g_root.Get(),
                TreeScope_Subtree, cache, listener);
        } else {
            PROPERTYID id = kind == kValue ? UIA_ValueValuePropertyId : UIA_NamePropertyId;
            hr = automation->AddPropertyChangedEventHandlerNativeArray(g_root.Get(), TreeScope_Subtree, cache, listener,
                                                                        &id, 1);
        }
        if (FAILED(hr)) return false;
        g_registered[kind] = true;
    }
    return true;
}

// With no subscription left, apps no longer raise the other kinds' events for this process. The focus handler stays for
// the process's life: removing one empties its record while UI Automation's own thread may be handing a focus change to
// it, and that thread then writes through the null record (uiautomationcore.dll, ClientEventManager::NotifyFocusHandlers).
void drop_idle_handlers(IUIAutomation* automation) {
    {
        std::lock_guard<std::mutex> hold(g_listening_lock);
        if (!g_listening.empty()) return;
    }
    auto* listener = static_cast<Listener*>(g_listener.Get());
    if (g_registered[kWindow]) {
        automation->RemoveAutomationEventHandler(UIA_Window_WindowOpenedEventId, g_root.Get(), listener);
    }
    if (g_registered[kSelection]) {
        automation->RemoveAutomationEventHandler(UIA_Text_TextSelectionChangedEventId, g_root.Get(), listener);
    }
    // Both properties' registrations.
    if (g_registered[kTitle] || g_registered[kValue]) {
        automation->RemovePropertyChangedEventHandler(g_root.Get(), listener);
    }
    for (int kind = 0; kind < kKinds; ++kind) g_registered[kind] = g_registered[kind] && kind == kFocus;
}

// No event of it is sent once this returns.
void unsubscribe(const std::shared_ptr<Watch>& watch) {
    watch->live = false;
    post([watch](IUIAutomation* automation) {
        {
            std::lock_guard<std::mutex> hold(g_listening_lock);
            g_listening.erase(std::remove(g_listening.begin(), g_listening.end(), watch), g_listening.end());
        }
        drop_idle_handlers(automation);
    });
}

// The handlers a new subscription needs, registered; null when UIA refused them.
std::shared_ptr<Watch> subscribe(DWORD pid, const json::Value& notifications, bool read_selected_text, bool read_value,
                                 std::string id) {
    auto made = std::make_shared<Watch>();
    made->id = std::move(id);
    made->pid = pid;
    made->selected = read_selected_text;
    made->value = read_value;
    for (int k = 0; k < kKinds; ++k) made->queued[k] = false;
    for (const json::Value& name : notifications.values) {
        for (int k = 0; k < kKinds; ++k) made->kinds[k] = made->kinds[k] || name.s == kKindNames[k];
    }
    auto ok = std::make_shared<bool>(false);
    bool finished = call(kWatchMs, 0, [made, ok](IUIAutomation* automation) {
        *ok = add_handlers(automation, *made);
        if (!*ok) return;
        std::lock_guard<std::mutex> hold(g_listening_lock);
        g_listening.push_back(made);
    });
    if (finished && *ok) return made;
    // Queued after the registration, which may still run.
    unsubscribe(made);
    return nullptr;
}

std::mutex g_watch_lock;  // held through a whole ax.watch
std::map<std::string, std::shared_ptr<Watch>> g_watches;
// The subscription the answer on this op thread starts; Outcome::answered lets its events out.
thread_local std::shared_ptr<Watch> t_starting;

}  // namespace

// UIA has no event for a window of an app becoming its front one; the foreground hook stands in.
void front_changed(HWND hwnd) {
    DWORD pid = win32::owner_pid(hwnd);
    if (!pid) return;
    std::vector<std::shared_ptr<Watch>> due;
    {
        std::lock_guard<std::mutex> hold(g_front_lock);
        for (auto k = g_window_watches.begin(); k != g_window_watches.end();) {
            std::shared_ptr<Watch> watch = k->lock();
            if (!watch) {
                k = g_window_watches.erase(k);
                continue;
            }
            ++k;
            if (!watch->live || watch->pid != pid || watch->front == hwnd) continue;
            watch->front = hwnd;
            due.push_back(std::move(watch));
        }
    }
    for (const std::shared_ptr<Watch>& watch : due) {
        {
            std::lock_guard<std::mutex> hold(watch->source_lock);
            if (watch->queued[kWindow].exchange(true)) continue;
        }
        post_notification(watch, kWindow);
    }
}

namespace {

// ---- ax.focused, ax.selected_text

// selection_empty from the selection's endpoints, without reading the selected text. With it empty, caret_offset in
// UTF-16 units, as selected_text measures a selection's start: the length of the text from the document's start to the
// caret, read and dropped, and left out at kMaxTextUnits or more.
void check_selection(IUIAutomationElement* element, Reads& reads, json::Value& focus) {
    ComPtr<IUIAutomationTextPattern> pattern = text_pattern(element, reads);
    ComPtr<IUIAutomationTextRangeArray> ranges;
    ComPtr<IUIAutomationTextRange> first;
    int count = 0, order = 0;
    if (pattern && reads.ok(pattern->GetSelection(&ranges)) && ranges && SUCCEEDED(ranges->get_Length(&count)) &&
        count == 1 && reads.ok(ranges->GetElement(0, &first)) && first &&
        reads.ok(first->CompareEndpoints(TextPatternRangeEndpoint_Start, first.Get(), TextPatternRangeEndpoint_End, &order))) {
        focus.set("selection_empty", json::boolean(order == 0));
        int offset = order == 0 ? prefix_units(pattern.Get(), first.Get(), reads) : -1;
        if (offset >= 0) focus.set("caret_offset", json::integer(offset));
    }
}

// Never the value; no app_pid on Windows.
Outcome focused_read(IUIAutomation* automation, DWORD pid, bool check) {
    Reads reads;
    reads.pid = pid;
    ComPtr<IUIAutomationElement> element = focused(automation, pid, reads);
    Info i = info(element.Get());
    if (element && !pid && skipped(i.pid)) return timeout();
    reads.pid = i.pid;
    json::Value focus = json::null();
    if (element && i.has_bounds && i.pid) {
        // No caret or selection of a password control's inner text field.
        i.secure = secure_or_under(automation, element.Get(), i, reads);
        bool can_edit = editable(i);
        focus = json::object();
        focus.set("pid", json::integer(i.pid));
        focus.set("role", json::str(role(i.type)));
        focus.set("native_role", json::str(native_role(i.type)));
        focus.set("subrole", subrole(i));
        focus.set("frame", frame(i));
        focus.set("caret", can_edit ? caret(element.Get(), i, reads) : json::null());
        focus.set("editable", json::boolean(can_edit));
        focus.set("element_key", element_key(element.Get()));
        if (check && !reads.timed_out && reads_selection(automation, element.Get(), i, reads)) {
            check_selection(element.Get(), reads, focus);
        }
    }
    if (reads.timed_out) return timeout();
    return success(result_with("focus", std::move(focus)));
}

Outcome selected_read(IUIAutomation* automation, DWORD pid) {
    Reads reads;
    reads.pid = pid;
    ComPtr<IUIAutomationElement> element = focused(automation, pid, reads);
    json::Value text = element ? selected_text(automation, element.Get(), info(element.Get()), reads) : json::null();
    if (reads.timed_out) return timeout();
    return success(result_with("text", std::move(text)));
}

}  // namespace
}  // namespace uia

Outcome ax_focused(const json::Value& params) {
    const json::Value* asked = params.get("pid");
    DWORD pid = asked ? uia::live_pid(*asked) : 0;
    if (asked && !pid) return success(uia::result_with("focus", json::null()));
    if (pid && uia::skipped(pid)) return uia::timeout();
    // UIA asks the foreground window's thread for the focus.
    HWND front = GetForegroundWindow();
    if (front && !uia::answers(front)) return uia::timeout();
    const bool check = win32::flag(params, "check_selection");
    return uia::on_uia(uia::kProbeMs, pid, [pid, check](IUIAutomation* automation) {
        return uia::focused_read(automation, pid, check);
    });
}

// The selection of the focused control when pid owns it.
Outcome ax_selected_text(const json::Value& params) {
    DWORD pid = uia::live_pid(*params.get("pid"));
    if (!pid) return success(uia::result_with("text", json::null()));
    if (uia::skipped(pid)) return uia::timeout();
    return uia::on_uia(uia::kProbeMs, pid, [pid](IUIAutomation* automation) {
        return uia::selected_read(automation, pid);
    });
}

// manual_accessibility has no meaning on Windows; asked for, it answers false.
Outcome ax_watch(const json::Value& params) {
    const json::Value* given = params.get("watch_id");
    std::string id = given ? given->s : std::string();
    const json::Value* asked = params.get("pid");
    bool stop = asked->type == json::Type::Null;
    DWORD pid = stop ? 0 : uia::live_pid(*asked);
    std::lock_guard<std::mutex> hold(uia::g_watch_lock);
    if (!stop && !pid) return uia::gone();
    if (!stop && !uia::available()) return failure("internal", "UI Automation could not start");
    json::Value result = json::object();
    result.set("watching", json::boolean(!stop));
    result.set("pid", stop ? json::null() : json::integer(pid));
    if (!id.empty()) result.set("watch_id", json::str(id));
    // The watch_id's old subscription keeps sending until the new one passes the commit point.
    std::shared_ptr<uia::Watch> watch;
    if (!stop) {
        watch = uia::subscribe(pid, *params.get("notifications"), win32::flag(params, "read_selected_text"),
                               win32::flag(params, "read_value"), id);
        if (!watch) return failure("internal", "UI Automation did not take the event handlers");
        // As on macOS: the kinds that send, geometry not among them on Windows.
        std::vector<std::string> kinds;
        for (int k = 0; k < uia::kKinds; ++k) {
            if (watch->kinds[k]) kinds.push_back(uia::kKindNames[k]);
        }
        std::sort(kinds.begin(), kinds.end());
        json::Value subscribed = json::array();
        for (std::string& kind : kinds) subscribed.push(json::str(std::move(kind)));
        result.set("subscribed", std::move(subscribed));
        // The focus as the watch starts; a read that does not finish in time leaves it null.
        auto read = std::make_shared<json::Value>();
        bool done = !uia::skipped(pid) && uia::call(uia::kWatchReadMs, pid, [watch, read](IUIAutomation* automation) {
            *read = uia::watch_element(automation, *watch);
        });
        result.set("element", done ? *read : json::null());
        result.set("window", uia::window_json(pid));
        if (win32::flag(params, "manual_accessibility")) result.set("manual_accessibility", json::boolean(false));
    }
    if (!commit(*this_request())) {
        if (watch) uia::unsubscribe(watch);
        return failure("cancelled", "the request was answered before the watch took effect");
    }
    auto old = uia::g_watches.find(id);
    if (old != uia::g_watches.end()) {
        uia::unsubscribe(old->second);
        uia::g_watches.erase(old);
    }
    if (stop) return success(std::move(result));
    uia::g_watches[id] = watch;
    if (watch->kinds[uia::kWindow]) {
        std::lock_guard<std::mutex> front(uia::g_front_lock);
        watch->front = uia::front_window(pid);
        uia::g_window_watches.push_back(watch);
    }
    uia::t_starting = watch;
    Outcome out = success(std::move(result));
    out.answered = [] {
        if (uia::t_starting) uia::t_starting->live = true;
        uia::t_starting.reset();
    };
    return out;
}

// The actions come from the watch window's Raw Input, which needs no permission.
Outcome input_actions(const json::Value& params) {
    // Requests run on threads of their own: only the latest one to start turns the actions on.
    unsigned asked = ++uia::g_actions_asked;
    bool enabled = win32::flag(params, "enabled");
    if (enabled && !keyboard_watched()) return failure("internal", "Raw Input could not be registered");
    if (enabled && !uia::available()) return failure("internal", "UI Automation could not start");
    if (!enabled) uia::g_actions_live = false;
    json::Value result = json::object();
    result.set("watching", json::boolean(enabled));
    Outcome out = success(std::move(result));
    if (enabled) {
        out.answered = [asked] {
            if (uia::g_actions_asked != asked) return;
            ++uia::g_actions_era;
            uia::g_actions_live = true;
        };
    }
    return out;
}
