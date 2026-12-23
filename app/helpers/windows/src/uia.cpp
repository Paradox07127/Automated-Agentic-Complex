// The UIA threads, the reads the ax.* handlers share, ax.focused, ax.selected_text, ax.watch and input.actions.
#include "uia.h"

#include "ancestors.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <deque>
#include <exception>
#include <future>
#include <map>
#include <mutex>
#include <thread>
#include <utility>
#include <vector>

#include <wrl/implements.h>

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

// One thread with its own IUIAutomation, taking its tasks in order.
struct Queue {
    std::mutex lock;
    std::condition_variable ready;
    std::deque<Task> tasks;
};
Queue g_reads, g_focus_reads;
std::mutex g_skip_lock;
std::map<DWORD, ULONGLONG> g_skip_until;

void set_patience(IUIAutomation* automation, DWORD ms) {
    ComPtr<IUIAutomation2> limits;
    if (FAILED(automation->QueryInterface(IID_PPV_ARGS(&limits)))) return;
    limits->put_ConnectionTimeout(ms);
    limits->put_TransactionTimeout(ms);
}

void thread_main(Queue& queue, std::promise<bool> started) {
    win32::Com com;
    ComPtr<IUIAutomation> automation;
    CoCreateInstance(__uuidof(CUIAutomation8), nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&automation));
    if (automation) {
        set_patience(automation.Get(), kUiaTimeoutMs);
        // Loads what UIA needs before the first op's limit starts; the desktop element answers without asking an app.
        ComPtr<IUIAutomationElement> desktop;
        automation->GetRootElementBuildCache(cache_request(automation.Get()), &desktop);
    }
    started.set_value(automation != nullptr);
    for (;;) {
        Task task;
        {
            std::unique_lock<std::mutex> hold(queue.lock);
            queue.ready.wait(hold, [&] { return !queue.tasks.empty(); });
            task = std::move(queue.tasks.front());
            queue.tasks.pop_front();
        }
        if (task.done) {
            std::lock_guard<std::mutex> hold(task.done->lock);
            if (task.done->abandoned) continue;
            task.done->started = true;
        }
        bool threw = false;
        set_crash_op(task.op);
        try {
            task.work(automation.Get());
        } catch (const std::exception&) {
            threw = true;
        }
        set_crash_op(nullptr);
        if (task.done) {
            std::lock_guard<std::mutex> hold(task.done->lock);
            task.done->threw = threw;
            task.done->done = true;
            task.done->finished.notify_all();
        }
    }
}

void enqueue(Queue& queue, Task task) {
    {
        std::lock_guard<std::mutex> hold(queue.lock);
        queue.tasks.push_back(std::move(task));
    }
    queue.ready.notify_one();
}

bool range_rect(IUIAutomationTextRange* range, Reads& reads, RECT& out) {
    SAFEARRAY* rects = nullptr;
    if (!reads.ok(range->GetBoundingRectangles(&rects)) || !rects) return false;
    const double* v = static_cast<const double*>(rects->pvData);
    const bool found = rects->rgsabound[0].cElements >= 4 && v[3] > 0;
    if (found) {
        out = {std::lround(v[0]), std::lround(v[1]), std::lround(v[0] + v[2]), std::lround(v[1] + v[3])};
    }
    SafeArrayDestroy(rects);
    return found;
}

// Null when there is none or it was not read.
ComPtr<IUIAutomationTextRange> first_selection(IUIAutomationTextPattern* pattern, Reads& reads, int& count) {
    ComPtr<IUIAutomationTextRangeArray> ranges;
    ComPtr<IUIAutomationTextRange> first;
    if (!pattern || !reads.ok(pattern->GetSelection(&ranges)) || !ranges || FAILED(ranges->get_Length(&count)) ||
        count < 1 || !reads.ok(ranges->GetElement(0, &first))) {
        return nullptr;
    }
    return first;
}

// -1 when unread or kMaxTextUnits or more.
int prefix_units(IUIAutomationTextPattern* pattern, IUIAutomationTextRange* first, Reads& reads) {
    ComPtr<IUIAutomationTextRange> before;
    BSTR head = nullptr;
    if (!reads.ok(pattern->get_DocumentRange(&before)) || !before ||
        !reads.ok(before->MoveEndpointByRange(TextPatternRangeEndpoint_End, first, TextPatternRangeEndpoint_Start)) ||
        !reads.ok(before->GetText(kMaxTextUnits, &head))) {
        return -1;
    }
    const int units = static_cast<int>(take_wide(head).size());
    return units < kMaxTextUnits ? units : -1;
}

void post(std::function<void(IUIAutomation*)> work) {
    if (available()) enqueue(g_reads, {std::move(work), nullptr});
}

void back_off(DWORD pid) {
    std::lock_guard<std::mutex> hold(g_skip_lock);
    g_skip_until[pid] = GetTickCount64() + kBackOffMs;
}

}  // namespace

bool call(DWORD limit_ms, DWORD pid, std::function<void(IUIAutomation*)> work, On on) {
    if (!available()) return false;
    auto done = std::make_shared<Done>();
    enqueue(on == On::focus ? g_focus_reads : g_reads, {std::move(work), done});
    std::unique_lock<std::mutex> hold(done->lock);
    if (done->finished.wait_for(hold, std::chrono::milliseconds(limit_ms), [&] { return done->done; })) {
        return !done->threw;
    }
    done->abandoned = true;
    if (pid && done->started) back_off(pid);
    return false;
}

bool available() {
    static const bool started = [] {
        // One after the other: started together, one of them often gets no cache request from UIA, and then reads nothing.
        for (Queue* queue : {&g_reads, &g_focus_reads}) {
            std::promise<bool> up;
            std::future<bool> answer = up.get_future();
            std::thread(thread_main, std::ref(*queue), std::move(up)).detach();
            if (!answer.get()) return false;
        }
        return true;
    }();
    return started;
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

Patience::Patience(IUIAutomation* automation, ULONGLONG ms) : automation_(automation) {
    set_patience(automation, static_cast<DWORD>(std::clamp<ULONGLONG>(ms, 1, kUiaTimeoutMs)));
}

Patience::~Patience() { set_patience(automation_, kUiaTimeoutMs); }

ComPtr<IUIAutomationCacheRequest> make_cache(IUIAutomation* automation, std::initializer_list<PROPERTYID> properties,
                                             AutomationElementMode mode) {
    ComPtr<IUIAutomationCacheRequest> cache;
    if (FAILED(automation->CreateCacheRequest(&cache))) return nullptr;
    cache->put_AutomationElementMode(mode);
    for (PROPERTYID id : properties) cache->AddProperty(id);
    return cache;
}

IUIAutomationCacheRequest* cache_request(IUIAutomation* automation) {
    // Each thread's own, made with its automation.
    static thread_local const auto cache = make_cache(
        automation, {UIA_ControlTypePropertyId, UIA_BoundingRectanglePropertyId, UIA_IsPasswordPropertyId,
                     UIA_IsOffscreenPropertyId, UIA_ProcessIdPropertyId, UIA_NamePropertyId, UIA_HelpTextPropertyId,
                     UIA_ClassNamePropertyId, UIA_IsValuePatternAvailablePropertyId, UIA_ValueIsReadOnlyPropertyId,
                     UIA_FrameworkIdPropertyId, UIA_WindowIsModalPropertyId});
    return cache.Get();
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
    reads.ok(element->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&pattern)));
    return pattern;
}

namespace {

Condition join(IUIAutomation* automation, const std::vector<Condition>& parts,
               decltype(&IUIAutomation::CreateOrConditionFromNativeArray) made_by) {
    std::vector<IUIAutomationCondition*> raw;
    for (const Condition& part : parts) {
        if (!part) return nullptr;
        raw.push_back(part.Get());
    }
    Condition made;
    (automation->*made_by)(raw.data(), static_cast<int>(raw.size()), &made);
    return made;
}

}  // namespace

Condition any_of(IUIAutomation* automation, const std::vector<Condition>& parts) {
    return join(automation, parts, &IUIAutomation::CreateOrConditionFromNativeArray);
}

Condition all_of(IUIAutomation* automation, const std::vector<Condition>& parts) {
    return join(automation, parts, &IUIAutomation::CreateAndConditionFromNativeArray);
}

Condition none_of(IUIAutomation* automation, const std::vector<Condition>& parts) {
    Condition made, any = any_of(automation, parts);
    if (any) automation->CreateNotCondition(any.Get(), &made);
    return made;
}

Condition holds(IUIAutomation* automation, PROPERTYID property, const std::vector<const wchar_t*>& words) {
    constexpr auto flags =
        static_cast<PropertyConditionFlags>(PropertyConditionFlags_IgnoreCase | PropertyConditionFlags_MatchSubstring);
    std::vector<Condition> any;
    for (const wchar_t* word : words) any.push_back(condition(automation, property, word, flags));
    return any_of(automation, any);
}

Condition secure_keyword(IUIAutomation* automation, std::initializer_list<PROPERTYID> properties) {
    std::vector<Condition> any;
    for (PROPERTYID property : properties) {
        any.push_back(holds(automation, property, c12_generated::secure_keywords()));
        if (property != UIA_ClassNamePropertyId) {
            any.push_back(holds(automation, property, c12_generated::secure_words()));
        }
    }
    return any_of(automation, any);
}

namespace {

// UIA threads only. Null when UIA cannot make it.
IUIAutomationCondition* secure_control(IUIAutomation* automation) {
    static thread_local const Condition made = [automation] {
        Condition page = all_of(automation, {condition(automation, UIA_FrameworkIdPropertyId, kPageFramework),
                                             condition(automation, UIA_ValueIsReadOnlyPropertyId, true)});
        Condition typed = all_of(automation, {of_type(automation, UIA_DocumentControlTypeId),
                                              none_of(automation, {page})});
        Condition field = any_of(automation, {of_type(automation, UIA_EditControlTypeId),
                                              of_type(automation, UIA_ComboBoxControlTypeId), typed});
        Condition named = secure_keyword(automation, {UIA_NamePropertyId, UIA_HelpTextPropertyId});
        return any_of(automation, {condition(automation, UIA_IsPasswordPropertyId, true),
                                   secure_keyword(automation, {UIA_ClassNamePropertyId}),
                                   all_of(automation, {named, field})});
    }();
    return made.Get();
}

// The desktop when none matches: with nothing to match UIA fails as when it cannot search (null).
ComPtr<IUIAutomationElement> nearest(IUIAutomation* automation, IUIAutomationElement* element, CONTROLTYPEID type,
                                     Reads& reads) {
    const long desktop = static_cast<long>(reinterpret_cast<intptr_t>(GetDesktopWindow()));
    Condition either = any_of(automation, {of_type(automation, type),
                                           condition(automation, UIA_NativeWindowHandlePropertyId, desktop)});
    ComPtr<IUIAutomationTreeWalker> walker;
    ComPtr<IUIAutomationElement> found;
    if (!either || FAILED(automation->CreateTreeWalker(either.Get(), &walker)) ||
        !reads.ok(walker->NormalizeElementBuildCache(element, cache_request(automation), &found))) {
        return nullptr;
    }
    return found;
}

using Node = ComPtr<IUIAutomationElement>;

bool walk_up(IUIAutomation* automation, IUIAutomationElement* element, const std::function<bool(const Node&)>& secure,
             Reads& reads, bool unfinished) {
    ComPtr<IUIAutomationTreeWalker> raw;
    ComPtr<IUIAutomationElement> desktop;
    if (FAILED(automation->get_RawViewWalker(&raw)) || FAILED(automation->GetRootElement(&desktop))) return unfinished;
    const ULONGLONG until = GetTickCount64() + kAncestorMs;
    return ancestors::secure_or_under(
        Node(element), kAncestorLimit, secure,
        [&](const Node& node, Node& up) {
            BOOL top = FALSE;
            if (!reads.ok(raw->GetParentElementBuildCache(node.Get(), cache_request(automation), &up))) {
                return ancestors::Up::failed;
            }
            if (!up) return ancestors::Up::top;
            if (FAILED(automation->CompareElements(up.Get(), desktop.Get(), &top))) return ancestors::Up::failed;
            return top ? ancestors::Up::top : ancestors::Up::node;
        },
        [&] { return GetTickCount64() >= until; }, unfinished);
}

// What secure_or_under found last.
struct Above {
    DWORD pid = 0;
    std::string key;
    bool secure = false;
    ULONGLONG at = 0;
};
std::mutex g_above_lock;
Above g_above;

}  // namespace

bool secure_or_under(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads) {
    if (info.secure) return true;
    json::Value key = element_key(element);
    const ULONGLONG now = GetTickCount64();
    if (key.type == json::Type::Str) {
        std::lock_guard<std::mutex> hold(g_above_lock);
        if (g_above.pid == info.pid && g_above.key == key.s && now - g_above.at < kAncestorKeepMs) return g_above.secure;
    }
    const bool secure = walk_up(
        automation, element,
        [&](const Node& node) { return node.Get() == element ? info.secure : uia::info(node.Get()).secure; }, reads, true);
    if (key.type == json::Type::Str && !reads.timed_out) {
        std::lock_guard<std::mutex> hold(g_above_lock);
        g_above = {info.pid, key.s, secure, now};
    }
    return secure;
}

void forget_ancestors() {
    std::lock_guard<std::mutex> hold(g_above_lock);
    g_above = {};
}

bool inside_password(IUIAutomation* automation, IUIAutomationElement* element) {
    Patience brief(automation, kAncestorMs);
    Reads own;  // an app slow to give a parent is not backed off from, nor its action refused
    return walk_up(automation, element, [](const Node& node) { return info(node.Get()).password; }, own, false);
}

bool page_clear(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads) {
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

namespace {

// None of selection's text is a password control's. False too when what is around or in it could not be read.
bool selection_clear(IUIAutomation* automation, IUIAutomationTextPattern* pattern, IUIAutomationTextRange* selection,
                     Reads& reads) {
    ComPtr<IUIAutomationElement> bare, around;
    ComPtr<IUIAutomationElementArray> secrets;
    IUIAutomationCondition* secret = secure_control(automation);
    int count = 0;
    if (!secret || !reads.ok(selection->GetEnclosingElement(&bare)) || !bare ||
        !reads.ok(bare->BuildUpdatedCache(cache_request(automation), &around)) || !around ||
        secure_or_under(automation, around.Get(), info(around.Get()), reads) ||
        !reads.ok(around->FindAll(TreeScope_Descendants, secret, &secrets)) || !secrets ||
        FAILED(secrets->get_Length(&count))) {
        return false;
    }
    // GetChildren would give only the outermost of the elements in the range, not a password control inside one.
    for (int k = 0; k < count; ++k) {
        ComPtr<IUIAutomationElement> control;
        ComPtr<IUIAutomationTextRange> its;
        int from = 0, to = 0;
        if (FAILED(secrets->GetElement(k, &control)) || !reads.ok(pattern->RangeFromChild(control.Get(), &its)) || !its ||
            !reads.ok(selection->CompareEndpoints(TextPatternRangeEndpoint_Start, its.Get(), TextPatternRangeEndpoint_End, &from)) ||
            !reads.ok(selection->CompareEndpoints(TextPatternRangeEndpoint_End, its.Get(), TextPatternRangeEndpoint_Start, &to)) ||
            (from < 0 && to > 0)) {
            return false;
        }
    }
    return true;
}

}  // namespace

json::Value selected_text(IUIAutomation* automation, IUIAutomationElement* element, const Info& info, Reads& reads,
                          Selection* range, bool* refused) {
    auto refuse = [refused] {
        if (refused) *refused = true;
        return json::null();
    };
    if (secure_or_under(automation, element, info, reads)) return refuse();
    ComPtr<IUIAutomationTextPattern> pattern = text_pattern(element, reads);
    int count = 0, length = 0;
    BSTR read = nullptr;
    ComPtr<IUIAutomationTextRange> first = first_selection(pattern.Get(), reads, count);
    if (!first) return json::null();
    const bool field = info.type == UIA_EditControlTypeId || info.type == UIA_ComboBoxControlTypeId;
    const bool caret = reads.ok(first->CompareEndpoints(TextPatternRangeEndpoint_Start, first.Get(),
                                                        TextPatternRangeEndpoint_End, &length)) && length == 0;
    if (!field && !caret && !selection_clear(automation, pattern.Get(), first.Get(), reads)) return refuse();
    if (!reads.ok(first->GetText(kMaxTextUnits, &read))) return json::null();
    const std::wstring text = take_wide(read);
    // The offset is counted in all the text before the selection.
    if (range && count == 1 && text.size() < kMaxTextUnits && page_clear(automation, element, info, reads)) {
        // Compare UTF-16 offsets, as on macOS.
        range->start = prefix_units(pattern.Get(), first.Get(), reads);
        range->length = range->start < 0 ? 0 : static_cast<int>(text.size());
    }
    return text.empty() ? json::null() : json::str(win32::utf8(text));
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

// As ScreenTargets.isEditable on macOS.
bool editable(const Info& info) {
    std::string r = role(info.type);
    return r == "AXTextField" || r == "AXTextArea" || r == "AXComboBox" || info.password || info.editable_value;
}

// Null unless within kCaretMargin of the control.
json::Value caret(IUIAutomationElement* element, const Info& info, Reads& reads) {
    if (info.secure || !info.has_bounds) return json::null();
    ComPtr<IUIAutomationTextRange> at;
    ComPtr<IUIAutomationTextPattern2> two;
    BOOL active = FALSE;
    if (reads.ok(element->GetCurrentPatternAs(UIA_TextPattern2Id, IID_PPV_ARGS(&two))) && two) {
        reads.ok(two->GetCaretRange(&active, &at));
    }
    if (!at && !reads.timed_out) {
        int count = 0;
        at = first_selection(text_pattern(element, reads).Get(), reads, count);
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

struct Asked {
    bool length = false, selected = false, value = false;
};

// A password control, or what is under one, gives its roles, window title and key only.
json::Value element_json(IUIAutomation* automation, IUIAutomationElement* element, HWND window, const Asked& asked,
                         Reads& reads) {
    Info i = info(element);
    i.secure = secure_or_under(automation, element, i, reads);
    json::Value v = json::object({
        {"role", json::str(role(i.type))},
        {"native_role", json::str(native_role(i.type))},
        {"subrole", subrole(i)},
    });
    std::string label = win32::utf8(!i.name.empty() ? i.name : i.help);
    if (i.type == UIA_TextControlTypeId) label = first_scalars(label, kLabelScalars);
    v.set("label", i.secure || label.empty() ? json::null() : json::str(label));
    bool cut = false;
    json::Value read = json::null();
    if (asked.length && (i.type != UIA_DocumentControlTypeId || page_clear(automation, element, i, reads))) {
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

Focus read_focus(DWORD front, bool guard, bool roles) {
    struct Found {
        std::atomic<std::optional<bool>> blocked{std::nullopt};  // counts also when the roles after it come too late
        std::vector<json::Value> roles;
    };
    auto found = std::make_shared<Found>();
    auto work = [found, front, guard, roles](IUIAutomation* automation) {
        Reads reads{front};
        ComPtr<IUIAutomationElement> element;
        if (!reads.ok(automation->GetFocusedElementBuildCache(cache_request(automation), &element))) return;
        // Nothing has the focus: no password control has it, but a live picture needs a focus that is shown clear.
        if (!element || is_desktop(automation, element.Get())) {
            if (!guard) found->blocked = false;
            return;
        }
        const Info i = info(element.Get());
        // The focused element of a Store or WebView2 app is of another process than the window in front.
        reads.pid = i.pid;
        // Info::password stays false when IsPassword did not come back.
        BOOL on = FALSE;
        if (i.type && i.pid && SUCCEEDED(element->get_CachedIsPassword(&on))) {
            // A picture shows what an inner text field of a password control holds.
            const bool blocked = guard ? secure_or_under(automation, element.Get(), i, reads) : i.password;
            if (!reads.timed_out) found->blocked = blocked;
        }
        if (!roles) return;
        const Info w = info(nearest(automation, element.Get(), UIA_WindowControlTypeId, reads).Get());
        if (reads.timed_out) return;
        found->roles = {json::str(role(i.type)), json::str(native_role(i.type))};
        if (w.type != UIA_WindowControlTypeId) return;
        for (json::Value v : {json::str(role(w.type)), json::str(native_role(w.type)), subrole(w)}) found->roles.push_back(v);
    };
    // No back-off for a wait that another read made long; a timeout of the app itself backs it off.
    const bool done = !(front && skipped(front)) && call(kSampleMs, 0, work, On::focus);
    Focus focus{found->blocked, done ? found->roles : std::vector<json::Value>()};
    focus.roles.resize(5);
    return focus;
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
    json::Value data = json::object({
        {"kind", json::str(kind)},
        {"pid", json::integer(pid)},
        {"target", std::move(target)},
    });
    if (keys) data.set("keys", json::str(*keys));
    send_event("input.action", std::move(data), g_actions_live);
}

}  // namespace

bool actions_on() { return g_actions_live; }

// An app on the back-off list, or whose window has left p by the time of the read: the click goes without a target.
void click_action(POINT p, bool context_menu) {
    unsigned era = g_actions_era;
    ULONGLONG at = GetTickCount64();
    HWND window = win32::root_at(p);
    DWORD owner = win32::owner_pid(window);
    if (!owner) return;
    post_action([p, context_menu, era, at, window, owner](IUIAutomation* automation) {
        if (!g_actions_live || g_actions_era != era) return;
        DWORD pid = owner;
        json::Value target = json::null();
        std::string control = std::to_string(pid);
        if (win32::root_at(p) == window && !skipped(pid)) {
            Reads reads{pid};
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
            Reads reads{pid};
            ComPtr<IUIAutomationElement> element = focused(automation, pid, reads);
            if (element) target = element_json(automation, element.Get(), front_window(pid), {true}, reads);
        }
        send_action(kind, pid, std::move(target), &keys, era);
    });
}

// ---- ax.watch

namespace {

// Alphabetical, as ax.watch answers them.
enum Kind { kFocus, kSelection, kTitle, kValue, kWindow, kKinds };
const char* const kKindNames[kKinds] = {"focus", "selection", "title", "value", "window"};

struct Watch {
    std::string id;  // "" is the default one
    DWORD pid = 0;
    bool kinds[kKinds] = {};
    bool selected = false, value = false;
    std::atomic<bool> live{false};     // its answer is out and it was not stopped
    std::atomic<bool> queued[kKinds] = {};  // a read of that kind waits on the UIA thread
    std::mutex source_lock;            // queued and source, between a notification and its read
    json::Value source[kKinds];        // the element key of the latest notification of that kind
    HWND front = nullptr;              // the last window of pid that came to the front; under g_listening_lock
};

json::Value watch_element(IUIAutomation* automation, const Watch& watch) {
    Reads reads{watch.pid};
    ComPtr<IUIAutomationElement> element = focused(automation, watch.pid, reads);
    if (!element) return json::null();
    return element_json(automation, element.Get(), front_window(watch.pid), {true, watch.selected, watch.value}, reads);
}

// Windows has no document path.
json::Value window_json(DWORD pid) {
    HWND hwnd = front_window(pid);
    if (!hwnd) return json::null();
    std::string title = win32::window_title(hwnd);
    return json::object({{"title", title.empty() ? json::null() : json::str(title)}, {"doc", json::null()}});
}

void post_notification(std::shared_ptr<Watch> watch, int kind) {
    post([watch, kind](IUIAutomation* automation) {
        json::Value source;
        {
            std::lock_guard<std::mutex> hold(watch->source_lock);
            watch->queued[kind] = false;
            source = std::exchange(watch->source[kind], json::null());
        }
        if (!watch->live) return;
        if (kind == kFocus) forget_ancestors();
        bool skip = skipped(watch->pid);
        json::Value data = json::object({
            {"pid", json::integer(watch->pid)},
            {"notification", json::str(kKindNames[kind])},
            {"element", skip ? json::null() : watch_element(automation, *watch)},
        });
        if (source.type == json::Type::Str) data.set("source_key", source);
        if (kind == kWindow || kind == kTitle) data.set("window", skip ? json::null() : window_json(watch->pid));
        if (!watch->id.empty()) data.set("watch_id", json::str(watch->id));
        send_event("ax.notification", std::move(data), watch->live);
    });
}

std::mutex g_listening_lock;
std::vector<std::shared_ptr<Watch>> g_listening;  // the subscriptions the shared handlers serve

// One queued read per kind and subscription. sender is null when front came to the front.
void notify(DWORD pid, Kind kind, IUIAutomationElement* sender, HWND front) {
    std::vector<std::shared_ptr<Watch>> due;
    {
        std::lock_guard<std::mutex> hold(g_listening_lock);
        for (const std::shared_ptr<Watch>& watch : g_listening) {
            if (!watch->live || !watch->kinds[kind] || watch->pid != pid) continue;
            if (front && std::exchange(watch->front, front) == front) continue;
            due.push_back(watch);
        }
    }
    if (due.empty()) return;
    json::Value source = element_key(sender);
    for (const std::shared_ptr<Watch>& watch : due) {
        {
            std::lock_guard<std::mutex> hold(watch->source_lock);
            if (sender) watch->source[kind] = source;
            if (watch->queued[kind].exchange(true)) continue;
        }
        post_notification(watch, kind);
    }
}

// On a UIA event thread: reads only the sender's cache and key.
class Listener : public Microsoft::WRL::RuntimeClass<
                     Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>, IUIAutomationFocusChangedEventHandler,
                     IUIAutomationEventHandler, IUIAutomationPropertyChangedEventHandler> {
public:
    HRESULT STDMETHODCALLTYPE HandleFocusChangedEvent(IUIAutomationElement* sender) override {
        sent(sender, kFocus);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE HandleAutomationEvent(IUIAutomationElement* sender, EVENTID event) override {
        sent(sender, event == UIA_Window_WindowOpenedEventId ? kWindow : kSelection);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE HandlePropertyChangedEvent(IUIAutomationElement* sender, PROPERTYID property,
                                                         VARIANT) override {
        CONTROLTYPEID type = 0;
        if (property == UIA_ValueValuePropertyId) sent(sender, kValue);
        if (property == UIA_NamePropertyId && sender && SUCCEEDED(sender->get_CachedControlType(&type)) &&
            type == UIA_WindowControlTypeId) {
            sent(sender, kTitle);
        }
        return S_OK;
    }

private:
    void sent(IUIAutomationElement* sender, Kind kind) {
        int pid = 0;
        if (sender && SUCCEEDED(sender->get_CachedProcessId(&pid))) {
            notify(static_cast<DWORD>(pid), kind, sender, nullptr);
        }
    }
};

// UIA thread only: one set of handlers for all subscriptions.
ComPtr<Listener> g_listener;
ComPtr<IUIAutomationElement> g_root;
bool g_registered[kKinds] = {};

// Each kind is registered under the desktop once a subscription first asks for it.
bool add_handlers(IUIAutomation* automation, const Watch& watch) {
    IUIAutomationCacheRequest* cache = cache_request(automation);
    if (!g_root && FAILED(automation->GetRootElement(&g_root))) return false;
    if (!g_listener) g_listener = Microsoft::WRL::Make<Listener>();
    Listener* listener = g_listener.Get();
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

// The focus handler stays: removing it crashes UI Automation's own thread (ClientEventManager::NotifyFocusHandlers).
void drop_idle_handlers(IUIAutomation* automation) {
    {
        std::lock_guard<std::mutex> hold(g_listening_lock);
        if (!g_listening.empty()) return;
    }
    Listener* listener = g_listener.Get();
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

// Null when UIA refused the handlers.
std::shared_ptr<Watch> subscribe(DWORD pid, const json::Value& notifications, bool read_selected_text, bool read_value,
                                 std::string id) {
    auto made = std::make_shared<Watch>();
    made->id = std::move(id);
    made->pid = pid;
    made->selected = read_selected_text;
    made->value = read_value;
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

}  // namespace

void front_changed(HWND hwnd) { notify(win32::owner_pid(hwnd), kWindow, nullptr, hwnd); }

namespace {

// ---- ax.focused, ax.selected_text

// caret_offset is in UTF-16 units; the text before it is read and dropped.
void check_selection(IUIAutomationElement* element, Reads& reads, json::Value& focus) {
    ComPtr<IUIAutomationTextPattern> pattern = text_pattern(element, reads);
    int count = 0, order = 0;
    ComPtr<IUIAutomationTextRange> first = first_selection(pattern.Get(), reads, count);
    if (first && count == 1 &&
        reads.ok(first->CompareEndpoints(TextPatternRangeEndpoint_Start, first.Get(), TextPatternRangeEndpoint_End,
                                         &order))) {
        focus.set("selection_empty", json::boolean(order == 0));
        int offset = order == 0 ? prefix_units(pattern.Get(), first.Get(), reads) : -1;
        if (offset >= 0) focus.set("caret_offset", json::integer(offset));
    }
}

Outcome focused_read(IUIAutomation* automation, DWORD pid, bool check) {
    Reads reads{pid};
    ComPtr<IUIAutomationElement> element = focused(automation, pid, reads);
    Info i = info(element.Get());
    if (element && !pid && skipped(i.pid)) return timeout();
    reads.pid = i.pid;
    json::Value focus = json::null();
    if (element && i.has_bounds && i.pid) {
        // No caret or selection of a password control's inner text field.
        i.secure = secure_or_under(automation, element.Get(), i, reads);
        bool can_edit = editable(i);
        focus = json::object({
            {"pid", json::integer(i.pid)},
            {"role", json::str(role(i.type))},
            {"native_role", json::str(native_role(i.type))},
            {"subrole", subrole(i)},
            {"frame", frame(i)},
            {"caret", can_edit ? caret(element.Get(), i, reads) : json::null()},
            {"editable", json::boolean(can_edit)},
            {"element_key", element_key(element.Get())},
        });
        if (check && !reads.timed_out && page_clear(automation, element.Get(), i, reads)) {
            check_selection(element.Get(), reads, focus);
        }
    }
    if (reads.timed_out) return timeout();
    return success(json::object({{"focus", std::move(focus)}}));
}

Outcome selected_read(IUIAutomation* automation, DWORD pid) {
    Reads reads{pid};
    ComPtr<IUIAutomationElement> element = focused(automation, pid, reads);
    bool refused = false;
    json::Value text = element ? selected_text(automation, element.Get(), info(element.Get()), reads, nullptr, &refused)
                               : json::null();
    if (reads.timed_out && !refused) return timeout();
    json::Value result = json::object({{"text", std::move(text)}});
    if (refused) result.set("refused", json::boolean(true));
    return success(std::move(result));
}

}  // namespace
}  // namespace uia

Outcome ax_focused(const json::Value& params) {
    const json::Value* asked = params.get("pid");
    DWORD pid = asked ? uia::live_pid(*asked) : 0;
    if (asked && !pid) return success(json::object({{"focus", json::null()}}));
    if (pid && uia::skipped(pid)) return uia::timeout();
    // UIA asks the foreground window's thread for the focus.
    HWND front = GetForegroundWindow();
    if (front && !uia::answers(front)) return uia::timeout();
    const bool check = win32::flag(params, "check_selection");
    return uia::on_uia(uia::kProbeMs, pid, [pid, check](IUIAutomation* automation) {
        return uia::focused_read(automation, pid, check);
    }, uia::On::focus);
}

Outcome ax_selected_text(const json::Value& params) {
    DWORD pid = uia::live_pid(*params.get("pid"));
    if (!pid) return success(json::object({{"text", json::null()}}));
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
    json::Value result = json::object({
        {"watching", json::boolean(!stop)},
        {"pid", stop ? json::null() : json::integer(pid)},
    });
    if (!id.empty()) result.set("watch_id", json::str(id));
    // The watch_id's old subscription keeps sending until the new one passes the commit point.
    std::shared_ptr<uia::Watch> watch;
    if (!stop) {
        watch = uia::subscribe(pid, *params.get("notifications"), win32::flag(params, "read_selected_text"),
                               win32::flag(params, "read_value"), id);
        if (!watch) return failure("internal", "UI Automation did not take the event handlers");
        // As on macOS: the kinds that send, geometry not among them on Windows.
        json::Value subscribed = json::array();
        for (int k = 0; k < uia::kKinds; ++k) {
            if (watch->kinds[k]) subscribed.push(json::str(uia::kKindNames[k]));
        }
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
    {
        std::lock_guard<std::mutex> listening(uia::g_listening_lock);
        watch->front = uia::front_window(pid);
    }
    Outcome out = success(std::move(result));
    out.answered = [watch] { watch->live = true; };
    return out;
}

Outcome input_actions(const json::Value& params) {
    // Requests run on threads of their own: only the latest one to start turns the actions on.
    unsigned asked = ++uia::g_actions_asked;
    bool enabled = win32::flag(params, "enabled");
    if (enabled && !keyboard_watched()) return failure("internal", "Raw Input could not be registered");
    if (enabled && !uia::available()) return failure("internal", "UI Automation could not start");
    if (!enabled) uia::g_actions_live = false;
    Outcome out = success(json::object({{"watching", json::boolean(enabled)}}));
    if (enabled) {
        out.answered = [asked] {
            if (uia::g_actions_asked != asked) return;
            ++uia::g_actions_era;
            uia::g_actions_live = true;
        };
    }
    return out;
}
