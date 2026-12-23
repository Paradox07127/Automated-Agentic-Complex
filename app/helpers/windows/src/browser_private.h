// What a Chromium window says of its page: whether it is private, and its host.
#pragma once

#include <cwctype>
#include <optional>
#include <string>

namespace browser_private {

// IDS_ACCESSIBLE_INCOGNITO_WINDOW_TITLE_FORMAT ("$1 (Incognito)") in en, zh-CN, zh-TW and ja, from Chrome's locale.pak.
inline const wchar_t* const kChromeIncognito[] = {L" (Incognito)", L"（无痕）", L" (無痕模式)", L"（シークレット モード）"};

// Without zero width characters: Edge has one in the browser's name.
inline std::wstring visible(std::wstring text) {
    for (size_t at; (at = text.find_first_of(L"\u200b\u200c\u200d\u2060\ufeff")) != std::wstring::npos;) text.erase(at, 1);
    return text;
}

// Edge has the word in its title or name; Chrome one of the marks at its name's end. nullopt: unknown, not normal.
inline std::optional<bool> decide(bool edge, const std::wstring& title, const std::wstring& name) {
    if (edge) {
        if (title.empty() && name.empty()) return std::nullopt;
        const std::wstring mark = L"InPrivate", shown = visible(title), named = visible(name);
        return shown.find(mark) != std::wstring::npos || named.find(mark) != std::wstring::npos;
    }
    if (!name.empty() && name == title) return false;
    for (std::wstring mark : kChromeIncognito) {
        if (name.size() > mark.size() && name.compare(name.size() - mark.size(), mark.size(), mark) == 0) return true;
    }
    return std::nullopt;
}

// Empty for an empty bar and pages without a host; nullopt for other text, such as a search being typed.
inline std::optional<std::wstring> host(const std::wstring& shown) {
    size_t start = shown.find_first_not_of(L' '), end = shown.find_last_not_of(L' ');
    if (start == std::wstring::npos) return std::wstring();
    std::wstring text = shown.substr(start, end - start + 1);
    for (wchar_t& c : text) {
        if (std::iswspace(c)) return std::nullopt;
        if (c >= L'A' && c <= L'Z') c = static_cast<wchar_t>(c - L'A' + L'a');
    }
    for (const wchar_t* hostless : {L"chrome:", L"edge:", L"about:", L"file:", L"data:"}) {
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
    for (wchar_t c : authority) {
        if (c < 0x80 && !std::iswalnum(c) && c != L'.' && c != L'-' && c != L'_') return std::nullopt;
    }
    return authority;
}

}  // namespace browser_private
