// browser_private::decide on the names Chrome and Edge give a window's root view, and browser_private::host on what
// their address bars show. Builds alone with any C++17
// compiler (cl /std:c++17 /utf-8 /EHsc, or clang++ -std=c++17); prints BROWSER-PRIVATE: <passed> passed, <failed> failed.
#include "../src/browser_private.h"

#include <cstdio>
#include <optional>
#include <string>

namespace {

int passed = 0, failed = 0;

void expect(const char* what, std::optional<bool> got, std::optional<bool> want) {
    if (got == want) {
        ++passed;
        return;
    }
    ++failed;
    auto show = [](std::optional<bool> v) { return !v ? "null" : *v ? "true" : "false"; };
    std::printf("FAIL %s: got %s, want %s\n", what, show(got), show(want));
}

void expect_host(const wchar_t* shown, std::optional<std::wstring> want) {
    std::optional<std::wstring> got = browser_private::host(shown);
    if (got == want) {
        ++passed;
        return;
    }
    ++failed;
    std::printf("FAIL host of %ls: got %ls, want %ls\n", shown, got ? got->c_str() : L"null", want ? want->c_str() : L"null");
}

}  // namespace

int main() {
    const std::wstring title = L"Example Domain - Google Chrome";
    expect("chrome normal window", browser_private::decide(false, title, title), false);
    expect("chrome empty name", browser_private::decide(false, title, L""), std::nullopt);
    // Chrome's own IDS_ACCESSIBLE_INCOGNITO_WINDOW_TITLE_FORMAT in each locale.
    expect("chrome incognito en", browser_private::decide(false, title, title + L" (Incognito)"), true);
    expect("chrome incognito zh-CN", browser_private::decide(false, title, title + L"（无痕）"), true);
    expect("chrome incognito zh-TW", browser_private::decide(false, title, title + L" (無痕模式)"), true);
    expect("chrome incognito ja", browser_private::decide(false, title, title + L"（シークレット モード）"), true);
    // A page that names the mode in its title is not a private window.
    const std::wstring page = L"无痕 (Incognito) - Google Chrome";
    expect("chrome normal page titled incognito", browser_private::decide(false, page, page), false);
    // More than the title but no known mark (another language, or Chrome's tab state such as audio playing).
    expect("chrome unknown suffix", browser_private::decide(false, title, title + L" (Inkognito)"), std::nullopt);
    expect("edge inprivate title", browser_private::decide(true, L"New tab - [InPrivate] - Microsoft Edge", L""), true);
    expect("edge normal", browser_private::decide(true, L"New tab - Microsoft Edge", L"New tab - Microsoft Edge"),
           false);
    // Title and root view both unreadable: no evidence either way.
    expect("edge nothing readable", browser_private::decide(true, L"", L""), std::nullopt);
    // Typed text says nothing of the page still shown.
    for (const wchar_t* typed : {L"bank login", L"bank", L"foo:bar", L"example.com is down", L"view-source:https://example.com/"}) {
        expect_host(typed, std::nullopt);
    }
    for (const wchar_t* hostless : {L"", L"chrome://settings", L"edge://newtab/", L"about:blank", L"file:///C:/page.html",
                                    L"data:text/html,page"}) {
        expect_host(hostless, L"");
    }
    expect_host(L"example.com/x", L"example.com");
    expect_host(L"https://user@Example.com:8443/x?y", L"example.com");
    expect_host(L"example.com:8080/x", L"example.com");
    expect_host(L"localhost:3000", L"localhost");
    expect_host(L"http://router/", L"router");
    expect_host(L"[::1]:80/x", L"::1");
    std::printf("BROWSER-PRIVATE: %d passed, %d failed\n", passed, failed);
    return failed ? 1 : 0;
}
