// browser_private::decide on names that browsers give a window here in one language only, browser_private::listed on app
// ids and browser_private::host on addresses. Prints BROWSER-PRIVATE: <passed> passed, <failed> failed.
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
    for (const wchar_t* mark : {L" (Incognito)", L"（无痕）", L" (無痕模式)", L"（シークレット モード）", L" (Inkognito)", L" (Navigation privée)",
                                L" (\u05d2\u05dc\u05d9\u05e9\u05d4 \u05d1\u05e1\u05ea\u05e8)\u200f\u202c"}) {
        expect(decide(false, L"chrome.exe", title, title + mark) == true, "a private Chrome window", mark);
    }
    expect(decide(false, L"chrome.exe", title, title) == false, "a plain Chrome window", title);
    // As while its page plays sound, and with the profile's name.
    for (const wchar_t* name : {L"Example - Audio playing - Google Chrome", L"Example - 正在播放音频 - Google Chrome", L"Example - Google Chrome \u2013 Work (example.com)",
                                L"Example - Audio playing - Google Chrome - Work"}) {
        expect(decide(false, L"chrome.exe", title, name) == false, "a plain Chrome window", name);
    }
    expect(decide(false, L"chrome.exe", title, L"Example - Audio playing - Google Chrome (Incognito)") == true, "a private Chrome window with sound", title);
    expect(!decide(false, L"chrome.exe", title, L"Example - Audio playing - Google Chrome (unlisted word)"), "a Chrome window with another mark", title);
    // While a dialog in the window has the focus, the name is the dialog's.
    expect(!decide(false, L"chrome.exe", title, L"example.com says"), "a Chrome window with a dialog", title);
    expect(!decide(false, L"brave.exe", L"New tab - Brave", L"New tab - Brave - Work"), "another browser's plain window", L"Brave");
    expect(decide(false, L"brave.exe", L"New tab - Brave", L"New tab - Brave (Private)") == true, "a private Brave window", L"Brave");
    expect(decide(false, L"opera.exe", L"New tab - Opera", L"New tab - Opera GX (Private)") == true, "a private Opera window", L"Opera");
    expect(!decide(false, L"chrome.exe", title, title + L" (Guest)"), "a guest's Chrome window", title);
    // An installed web app's window has the page's title alone.
    for (const wchar_t* page : {L"YouTube - A Night at the Opera (Live)", L"YouTube - Brave (2012) Trailer (HD)", L"Help (Incognito)"}) {
        for (const wchar_t* exe : {L"chrome.exe", L"msedge.exe", L"brave.exe"}) {
            expect(decide(false, exe, page, page) == false, "a web app's plain window", page);
        }
    }
    expect(!decide(false, L"chrome.exe", L"", L"") && !decide(true, L"firefox.exe", L"", L""), "a window whose names were not read", L"");
    // Edge's window titles have a zero width space in the browser's name, and may have one in the mark.
    const std::wstring edge = L" - Microsoft\u200b Edge";
    expect(decide(false, L"msedge.exe", L"New tab - Profile 1" + edge, L"New tab - Microsoft Edge") == false, "a plain Edge window", L"New tab");
    for (const wchar_t* page : {L"InPrivate - Google Search", L"What is InPrivate browsing?", L"Microsoft Edge (InPrivate)"}) {
        expect(decide(false, L"msedge.exe", page + edge, L"") == false, "a plain Edge window with a page about private ones", page);
    }
    expect(decide(false, L"msedge.exe", L"New tab - [In\u200bPrivate]" + edge, L"") == true, "a private Edge title", L"New tab");
    expect(decide(false, L"msedge.exe", L"", L"New tab - Microsoft Edge (InPrivate)") == true, "a private Edge name", L"New tab");
    for (const wchar_t* own : {L"Mozilla Firefox Private Browsing", L"Navigation privée de Mozilla Firefox",
                               L"Firefox Nightly Private Browsing", L"LibreWolf Private Browsing"}) {
        expect(decide(true, L"firefox.exe", own, L"") == true && decide(true, L"firefox.exe", std::wstring(L"Example \u2014 ") + own, L"") == true,
               "a private Firefox window", own);
    }
    for (const wchar_t* page : {L"Mozilla Firefox", L"Mozilla Firefox Private Browsing \u2014 Mozilla Firefox"}) {
        expect(!decide(true, L"firefox.exe", page, L""), "a plain Firefox window", page);
    }
    for (const wchar_t* app : {L"chrome.exe", L"vivaldi.exe", L"Mozilla.Firefox_n80bbvh6b1yt2!App"}) expect(browser_private::listed(app), "a browser", app);
    for (const wchar_t* app : {L"slack.exe", L"Spotify.Spotify_zpdnekdrzrea0!Spotify", L""}) expect(!browser_private::listed(app), "no browser", app);
    // A search being typed is no host.
    for (const wchar_t* typed : {L"bank", L"bank login", L"foo:bar", L"example.com is down"}) {
        expect(!host(typed), "typed text is no host", typed);
    }
    for (const wchar_t* hostless : {L"", L"chrome://settings", L"chrome-extension://abcdef/page.html", L"about:newtab",
                                    L"file:///C:/page.html"}) {
        expect(host(hostless) == L"", "a page without a host", hostless);
    }
    expect(host(L"https://user@Example.com:8443/x?y") == L"example.com", "a whole address", L"example.com");
    expect(host(L"view-source:https://example.com/") == L"example.com", "a page's source", L"example.com");
    expect(host(L"example.com/x") == L"example.com", "an address without its scheme", L"example.com");
    expect(host(L"[::1]:80/x") == L"::1", "an IPv6 address", L"::1");
    std::printf("BROWSER-PRIVATE: %d passed, %d failed\n", passed, failed);
    return failed ? 1 : 0;
}
