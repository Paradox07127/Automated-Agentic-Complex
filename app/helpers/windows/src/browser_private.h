// Whether a Chromium browser window is private, from its window title and its root view's accessible name.
#pragma once

#include <optional>
#include <string>

namespace browser_private {

// What Chrome's IDS_ACCESSIBLE_INCOGNITO_WINDOW_TITLE_FORMAT ("$1 (Incognito)") appends in en, zh-CN, zh-TW and ja, as
// Chrome's own locale.pak has it; no language-independent mark of the window is readable without a permission.
inline const wchar_t* const kChromeIncognito[] = {L" (Incognito)", L"（无痕）", L" (無痕模式)", L"（シークレット モード）"};

// Edge writes InPrivate, a name it does not translate, into its title and its root view's name. Chrome appends one of
// the marks above to its root view's name only: a name that is just the title is a normal window in any language, and
// one with more but none of those marks at its end is unknown (nullopt).
inline std::optional<bool> decide(bool edge, const std::wstring& title, const std::wstring& name) {
    if (edge) {
        if (title.find(L"InPrivate") != std::wstring::npos || name.find(L"InPrivate") != std::wstring::npos) return true;
        if (title.empty() && name.empty()) return std::nullopt;
        return false;
    }
    if (!name.empty() && name == title) return false;
    for (std::wstring mark : kChromeIncognito) {
        if (name.size() > mark.size() && name.compare(name.size() - mark.size(), mark.size(), mark) == 0) return true;
    }
    return std::nullopt;
}

}  // namespace browser_private
