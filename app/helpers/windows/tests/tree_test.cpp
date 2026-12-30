// tree::gather over a window of this process whose children UI Automation lists, and fails to list: what is under it may
// then be a password control. Needs no visible desktop; build.bat links the helper's objects but main.obj, whose
// functions the ops call are stubs here. Prints TREE: <passed> passed, <failed> failed.
#define NOMINMAX
#include "../src/tree.h"

#include <algorithm>
#include <cstdio>
#include <thread>

std::shared_ptr<Request> this_request() { return std::make_shared<Request>(); }
bool commit(Request&) { return true; }
void send_event(const char*, json::Value, const std::atomic<bool>&) {}
void set_crash_op(const char*) {}
const char* crash_op() { return nullptr; }

int passed = 0, failed = 0;

void expect(bool ok, const char* what) {
    ++(ok ? passed : failed);
    if (!ok) std::printf("FAIL %s\n", what);
}

HRESULT STDMETHODCALLTYPE on_screen(IUIAutomationElement*, BOOL* offscreen) {
    *offscreen = FALSE;
    return S_OK;
}

HRESULT STDMETHODCALLTYPE not_listed(IUIAutomationElement*, IUIAutomationElementArray** found) {
    *found = nullptr;
    return UIA_E_ELEMENTNOTAVAILABLE;
}

// Places in IUIAutomationElement's table of functions.
constexpr size_t kGetCachedChildren = 19, kGetCachedIsOffscreen = 70, kFunctions = 85;

void read(HWND window) {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    uia::ComPtr<IUIAutomation> automation;
    CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&automation));
    auto gathered = [&](bool listed) {
        uia::ComPtr<IUIAutomationElement> root;
        const HRESULT hr = automation->ElementFromHandleBuildCache(
            window, tree::cache_request(automation.Get(), TreeScope_Subtree).Get(), &root);
        expect(SUCCEEDED(hr) && root, "the window has an element");
        if (!root) return tree::Items();
        void**& table = *reinterpret_cast<void***>(root.Get());
        void** const own = table;
        void* changed[kFunctions];
        std::copy(own, own + kFunctions, changed);
        changed[kGetCachedIsOffscreen] = reinterpret_cast<void*>(on_screen);  // as every window is without a visible desktop
        if (!listed) changed[kGetCachedChildren] = reinterpret_cast<void*>(not_listed);
        table = changed;
        tree::Rules rules;
        GetWindowRect(window, &rules.window);
        tree::Items items = tree::gather(root.Get(), {}, rules);
        table = own;
        return items;
    };
    const tree::Items whole = gathered(true), cut = gathered(false);
    expect(!whole.items.empty() && !whole.secure && !whole.lost, "a window with a plain field holds no password control");
    expect(!cut.items.empty() && cut.secure && cut.lost, "a window whose children were not listed may hold one");
}

int main() {
    const HWND window = CreateWindowExW(0, L"STATIC", L"tree test", WS_POPUP | WS_VISIBLE, 0, 0, 200, 100, nullptr, nullptr, nullptr, nullptr);
    CreateWindowExW(0, L"EDIT", L"plain", WS_CHILD | WS_VISIBLE, 10, 10, 100, 24, window, nullptr, nullptr, nullptr);
    const DWORD main_thread = GetCurrentThreadId();
    std::thread reader([=] {
        read(window);
        PostThreadMessageW(main_thread, WM_QUIT, 0, 0);
    });
    MSG message;
    while (GetMessageW(&message, nullptr, 0, 0) > 0) DispatchMessageW(&message);
    reader.join();
    std::printf("TREE: %d passed, %d failed\n", passed, failed);
    std::fflush(stdout);
    ExitProcess(failed ? 1 : 0);  // not return: the cache requests tree.cpp keeps would be released after COM ended
}
