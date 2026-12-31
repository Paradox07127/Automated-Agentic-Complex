// What a browser's window says of its page: whether it is private, and its host.
#pragma once

#include <algorithm>
#include <cwctype>
#include <optional>
#include <string>

#include "ops_table.generated.h"
#include "win32.h"

namespace browser_private {

// Without zero width characters, which Edge has in its name, and the marks of right-to-left text.
inline std::wstring visible(std::wstring text) {
    for (size_t at; (at = text.find_first_of(L"\u200b\u200c\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2060\ufeff")) != std::wstring::npos;) text.erase(at, 1);
    return text;
}

inline const std::wstring kDashes = L"-\u2013\u2014";

// What follows the browser's name where it is the last part of text; nullopt when another part is.
inline std::optional<std::wstring> after(const std::wstring& text, const std::wstring& browser) {
    const size_t at = text.rfind(browser);
    if (at == std::wstring::npos || (at && (at < 2 || text[at - 1] != L' ' || kDashes.find(text[at - 2]) == std::wstring::npos))) {
        return std::nullopt;
    }
    std::wstring rest = text.substr(at + browser.size());
    return rest.find_first_of(kDashes) == std::wstring::npos ? std::optional<std::wstring>(rest) : std::nullopt;
}

// The word of "$1 (Incognito)" at the end of text, lower case; empty without one.
inline std::wstring mark(const std::wstring& text) {
    const size_t open = text.find_last_of(L"(（");
    if (open == std::wstring::npos || (text.back() != L')' && text.back() != L'）')) return {};
    return win32::lower(text.substr(open + 1, text.size() - open - 2));
}

// " (Private)" or " GX (Private)": a mark right after the browser's name, or after the one word of its edition.
inline bool marked(const std::wstring& rest) {
    std::wstring edition = rest.substr(0, rest.find_last_of(L"(（"));
    if (!edition.empty() && edition.back() == L' ') edition.pop_back();
    return !mark(rest).empty() && (edition.empty() || (edition[0] == L' ' && edition.find_first_of(L" (（", 1) == std::wstring::npos));
}

// A mark counts only where the browser itself writes it, for a page can be named like any of them. nullopt: unknown, not
// normal. gecko: a window of Firefox or a browser made from it; exe: the browser's file name, lower case.
inline std::optional<bool> decide(bool gecko, const std::wstring& exe, std::wstring title, std::wstring name) {
    title = visible(title);
    name = visible(name);
    if (gecko) {
        // Its last part is the browser's name, with words for "Private Browsing" before or after it in a private window.
        const size_t dash = title.rfind(L" \u2014 ");
        const std::wstring own = dash == std::wstring::npos ? title : title.substr(dash + 3);
        for (const wchar_t* browser : {L"Mozilla Firefox", L"Firefox Developer Edition", L"Firefox Nightly"}) {
            if (own != browser && own.find(browser) != std::wstring::npos) return true;
        }
        for (const std::wstring words : {L"Private Browsing", L"隐私浏览", L"隱私瀏覽模式", L"プライベートブラウジング"}) {
            if (own.size() >= words.size() && own.compare(own.size() - words.size(), words.size(), words) == 0) return true;
        }
        return std::nullopt;
    }
    const std::wstring edge = L"Microsoft Edge", bracket = L" - [InPrivate]";
    for (const std::wstring& text : {title, name}) {
        if (exe == L"msedge.exe") {
            const size_t at = text.rfind(bracket);
            if (at != std::wstring::npos && (at + bracket.size() == text.size() || text.find(edge, at) != std::wstring::npos)) return true;
            if (after(text, edge) && mark(text) == L"inprivate") return true;
        }
        for (const auto& [program, browser] : {std::pair(L"brave.exe", L"Brave"), std::pair(L"vivaldi.exe", L"Vivaldi"),
                                               std::pair(L"opera.exe", L"Opera")}) {
            const auto rest = exe == program ? after(text, browser) : std::nullopt;
            if (rest && marked(*rest)) return true;
        }
    }
    // The browser adds a mark only to the window's name, so words that the title has too are the page's.
    if (!name.empty() && name == title) return false;
    const auto& words = c12_generated::incognito_words();
    const std::wstring word = mark(name);
    if (word == L"inprivate" || std::find(words.begin(), words.end(), word) != words.end()) return true;
    if (after(title, edge) || after(name, edge)) return false;
    // Chrome puts what the tab does before its own name ("Page - Audio playing - Google Chrome"), the profile's behind a dash.
    const std::wstring chrome = L"Google Chrome";
    const size_t at = exe == L"chrome.exe" ? name.rfind(chrome) : std::wstring::npos;
    if (at != std::wstring::npos) {
        const auto rest = after(name.substr(0, name.find_first_of(kDashes, at)), chrome);
        if (rest == L"" || rest == L" ") return false;
    }
    return std::nullopt;
}

// app_id: of win32::app_id_of, a packaged app's with its package's name before the "_".
inline bool listed(const std::wstring& app_id) {
    const auto& all = c12_generated::browsers();
    return std::find(all.begin(), all.end(), win32::lower(app_id.substr(0, app_id.find(L'_')))) != all.end();
}

// Of a page's address or an address bar's text: empty for an empty bar and pages without a site; nullopt for other text,
// such as a search being typed.
inline std::optional<std::wstring> host(const std::wstring& shown) {
    size_t start = shown.find_first_not_of(L' '), end = shown.find_last_not_of(L' ');
    if (start == std::wstring::npos) return std::wstring();
    std::wstring text = shown.substr(start, end - start + 1);
    for (wchar_t& c : text) {
        if (std::iswspace(c)) return std::nullopt;
        if (c >= L'A' && c <= L'Z') c = static_cast<wchar_t>(c - L'A' + L'a');
    }
    for (const std::wstring wrapper : {L"view-source:", L"blob:", L"filesystem:"}) {
        if (text.rfind(wrapper, 0) == 0) text.erase(0, wrapper.size());
    }
    for (const wchar_t* hostless : {L"about:", L"file:", L"data:"}) {
        if (text.rfind(hostless, 0) == 0) return std::wstring();
    }
    size_t slashes = text.find(L"://");
    bool scheme = slashes != std::wstring::npos && slashes > 0 && text[0] >= L'a' && text[0] <= L'z' &&
                  text.find_first_not_of(L"abcdefghijklmnopqrstuvwxyz0123456789+-.") == slashes;
    size_t from = scheme ? slashes + 3 : 0;
    std::wstring authority = text.substr(from, text.find_first_of(L"/?#", from) - from);
    size_t at = authority.rfind(L'@');
    if (at != std::wstring::npos) authority = authority.substr(at + 1);
    if (!authority.empty() && authority[0] == L'[') {
        size_t close = authority.find(L']');
        if (close == std::wstring::npos || close == 1) return std::nullopt;
        return authority.substr(1, close - 1);
    }
    size_t port = authority.rfind(L':');
    if (port != std::wstring::npos) {
        if (authority.find_first_not_of(L"0123456789", port + 1) != std::wstring::npos) return std::nullopt;
        authority.resize(port);
    }
    if (authority.empty()) return std::nullopt;
    // Without a scheme only a dotted name or localhost is an address, not one word of a search.
    bool dotted = authority.find(L'.') != std::wstring::npos && authority.front() != L'.' && authority.back() != L'.';
    if (!scheme && !dotted && authority != L"localhost") return std::nullopt;
    // chrome://settings and an extension's id are no sites.
    if (scheme && !dotted && text.rfind(L"http", 0) != 0) return std::wstring();
    for (wchar_t c : authority) {
        if (c < 0x80 && !std::iswalnum(c) && c != L'.' && c != L'-' && c != L'_') return std::nullopt;
    }
    return authority;
}

}  // namespace browser_private
