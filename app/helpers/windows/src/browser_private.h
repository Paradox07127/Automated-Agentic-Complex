// What a browser's window says of its page: whether it is private, and its host.
#pragma once

#include <cwctype>
#include <optional>
#include <string>

namespace browser_private {

// Without zero width characters, which Edge has in its name, and the marks of right-to-left text.
inline std::wstring visible(std::wstring text) {
    for (size_t at; (at = text.find_first_of(L"\u200b\u200c\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2060\ufeff")) != std::wstring::npos;) text.erase(at, 1);
    return text;
}

// What follows the browser's name where it ends text; nullopt when another part of text does.
inline std::optional<std::wstring> after(const std::wstring& text, const std::wstring& browser) {
    const size_t at = text.rfind(browser);
    if (at == std::wstring::npos) return std::nullopt;
    std::wstring rest = text.substr(at + browser.size());
    return rest.find_first_of(L"-\u2013\u2014") == std::wstring::npos ? std::optional<std::wstring>(rest) : std::nullopt;
}

// A mark counts only where the browser itself writes it, for a page can be named like any of them. nullopt: unknown, not
// normal. gecko: a window of Firefox or a browser made from it.
inline std::optional<bool> decide(bool gecko, std::wstring title, std::wstring name) {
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
        const size_t at = text.rfind(bracket);
        if (at != std::wstring::npos && (at + bracket.size() == text.size() || text.find(edge, at) != std::wstring::npos)) return true;
        // "$1 (Incognito)": a word in brackets, whatever the language, right after the browser's name.
        for (const std::wstring& browser : {edge, std::wstring(L"Google Chrome"), std::wstring(L"Chromium"), std::wstring(L"Brave"),
                                            std::wstring(L"Vivaldi"), std::wstring(L"Opera")}) {
            const std::optional<std::wstring> rest = after(text, browser);
            if (rest && rest->find_first_of(L"(（") != std::wstring::npos && (rest->back() == L')' || rest->back() == L'）')) return true;
        }
    }
    if ((!name.empty() && name == title) || after(title, edge) || after(name, edge)) return false;
    return std::nullopt;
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
