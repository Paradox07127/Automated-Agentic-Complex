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
    // Edge's window titles have a zero width space in the browser's name, its root view's names none.
    expect("edge inprivate", browser_private::decide(true, L"New tab - [InPrivate] - Microsoft\u200b Edge",
                                                     L"New tab - Microsoft Edge (InPrivate)"), true);
    expect("edge inprivate title", browser_private::decide(true, L"New tab - [InPrivate] - Microsoft\u200b Edge", L""), true);
    expect("edge inprivate name", browser_private::decide(true, L"", L"New tab - Microsoft Edge (InPrivate)"), true);
    // Finnish writes the name's mark another way.
    expect("edge inprivate fi", browser_private::decide(true, L"Uusi v\u00e4lilehti – [InPrivate] – Microsoft\u200b Edge",
                                                        L"Uusi v\u00e4lilehti – Microsoft Edge (inPrivate)"), true);
    expect("edge normal", browser_private::decide(true, L"New tab - Profile 1 - Microsoft\u200b Edge",
                                                  L"New tab - Microsoft Edge"), false);
    // A page that names the mode in its title counts as private, with a profile's name or without.
    for (const std::wstring named : {L"InPrivate guide", L"Guide - [InPrivate]"}) {
        const std::wstring name = named + L" - Microsoft Edge";
        expect("edge page titled inprivate, no profile named",
               browser_private::decide(true, named + L" - Microsoft\u200b Edge", name), true);
        expect("edge page titled inprivate, a profile named",
               browser_private::decide(true, named + L" - Profile 1 - Microsoft\u200b Edge", name), true);
        expect("edge inprivate window whose mark is spelled another way, page titled inprivate",
               browser_private::decide(true, named + L" - [inPrivate] - Microsoft\u200b Edge", name), true);
        expect("edge inprivate page titled inprivate",
               browser_private::decide(true, named + L" - [InPrivate] - Microsoft\u200b Edge", name + L" (InPrivate)"), true);
    }
    // A root view's name with the same mark as the title, or one that differs from it only behind the mark.
    const std::wstring marked = L"New tab - [InPrivate] - Microsoft";
    expect("edge inprivate, name as the title", browser_private::decide(true, marked + L" Edge", marked + L" Edge"), true);
    expect("edge inprivate, a zero width space apart", browser_private::decide(true, marked + L"\u200b Edge", marked + L" Edge"),
           true);
    expect("edge inprivate, apart behind the mark",
           browser_private::decide(true, marked + L"\u200b Edge", marked + L" Edge, 3 tabs"), true);
    expect("edge inprivate, a zero width space in the mark",
           browser_private::decide(true, L"New tab - [In\u200bPrivate] - Microsoft Edge", L"New tab - Microsoft Edge"), true);
    expect("edge page titled inprivate, name unread",
           browser_private::decide(true, L"InPrivate guide - Profile 1 - Microsoft\u200b Edge", L""), true);
    // Title and root view both unreadable: no evidence either way.
    expect("edge nothing readable", browser_private::decide(true, L"", L""), std::nullopt);
    expect("chrome nothing readable", browser_private::decide(false, L"", L""), std::nullopt);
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
