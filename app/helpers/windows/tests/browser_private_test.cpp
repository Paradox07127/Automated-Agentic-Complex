// browser_private::decide on names that Chrome and Edge give a window here in one language only, and
// browser_private::host on what their address bars show. Builds alone (cl /std:c++17 /utf-8 /EHsc); prints
// BROWSER-PRIVATE: <passed> passed, <failed> failed.
#include "../src/browser_private.h"

#include <cstdio>
#include <optional>
#include <string>

int passed = 0, failed = 0;

void expect(bool ok, const char* what, const std::wstring& of) {
    ++(ok ? passed : failed);
    if (!ok) std::printf("FAIL %s: %ls\n", what, of.c_str());
}

int main() {
    using browser_private::decide;
    using browser_private::host;
    const std::wstring title = L"Example - Google Chrome";
    // Chrome's own IDS_ACCESSIBLE_INCOGNITO_WINDOW_TITLE_FORMAT in each language.
    for (const wchar_t* mark : {L" (Incognito)", L"（无痕）", L" (無痕模式)", L"（シークレット モード）"}) {
        expect(decide(false, title, title + mark) == true, "a private Chrome window", mark);
    }
    expect(decide(false, title, title) == false, "a plain Chrome window", title);
    expect(!decide(false, title, title + L" (Inkognito)"), "a Chrome window in an unknown language", title);
    expect(!decide(false, L"", L"") && !decide(true, L"", L""), "a window whose names were not read", L"");
    // Edge's window titles have a zero width space in the browser's name, and may have one in the mark.
    expect(decide(true, L"New tab - Profile 1 - Microsoft\u200b Edge", L"New tab - Microsoft Edge") == false,
           "a plain Edge window", L"New tab");
    expect(decide(true, L"New tab - [In\u200bPrivate] - Microsoft\u200b Edge", L"") == true, "a private Edge title", L"New tab");
    expect(decide(true, L"", L"New tab - Microsoft Edge (InPrivate)") == true, "a private Edge name", L"New tab");
    // A search being typed is no host.
    for (const wchar_t* typed : {L"bank", L"bank login", L"foo:bar", L"example.com is down"}) {
        expect(!host(typed), "typed text is no host", typed);
    }
    for (const wchar_t* hostless : {L"", L"chrome://settings", L"file:///C:/page.html"}) {
        expect(host(hostless) == L"", "a page without a host", hostless);
    }
    expect(host(L"https://user@Example.com:8443/x?y") == L"example.com", "a whole address", L"example.com");
    expect(host(L"example.com/x") == L"example.com", "an address without its scheme", L"example.com");
    expect(host(L"[::1]:80/x") == L"::1", "an IPv6 address", L"::1");
    std::printf("BROWSER-PRIVATE: %d passed, %d failed\n", passed, failed);
    return failed ? 1 : 0;
}
