// Window and UIA decisions without a desktop, including a parent that does not come back or never ends. Builds alone
// (cl /std:c++17 /EHsc); prints ANCESTORS: <passed> passed, <failed> failed.
#include "../src/ancestors.h"
#include "../src/window_rules.h"

#include <cstdio>
#include <vector>

constexpr int kTop = -1, kLost = -2;  // above the top-level window, and a parent that does not come back

bool secure(const std::vector<int>& parents, bool late = false, bool unfinished = true, int password = kTop) {
    using ancestors::Up;
    return ancestors::secure_or_under(
        0, 64, [&](int node) { return node == password; },
        [&](int node, int& up) {
            up = parents[node];
            return up == kTop ? Up::top : up == kLost ? Up::failed : Up::node;
        },
        [&] { return late; }, unfinished);
}

int main() {
    using win32::topmost_layer;
    using Clock = std::chrono::steady_clock;
    Request request;
    int changes = 0;
    auto select = [&] { ++changes; return true; };
    const bool late = win32::select_if_current(false, request, Clock::now(), select);
    request.stop = true;
    const bool cancelled = win32::select_if_current(false, request, Clock::time_point::max(), select);
    request.stop = false;
    const bool current = win32::select_if_current(false, request, Clock::time_point::max(), select);
    const struct {
        const char* what;
        bool got, want;
    } cases[] = {{"a field in a plain window", secure({1, 2, kTop}), false},
                 {"a field whose parent did not come back", secure({1, kLost}), true},
                 {"a field in a cyclic tree", secure({1, 0}), true},
                 {"a walk out of time", secure({1, 2, kTop}, true), true},
                 {"typing with a parent that did not come back", secure({1, kLost}, false, false), false},
                 {"typing in a tree too deep", secure({1, 0}, false, false), false},
                 {"typing in a slow program", secure({1, 2, kTop}, true, false), false},
                 {"typing inside a password field", secure({1, 2, kTop}, false, false, 1), true},
                 {"a pinned editor stays selectable above another window", topmost_layer(true, false, true) == 0, true},
                 {"a taskbar, input panel or tooltip stays above the app layer",
                  topmost_layer(true, false, false) && topmost_layer(true, true, true) && topmost_layer(false, false, true), true},
                 {"only the live terminal lookup changes tabs", !late && !cancelled && current && changes == 1, true}};
    int failed = 0;
    for (const auto& row : cases) {
        if (row.got == row.want) continue;
        ++failed;
        std::printf("FAIL %s: got %s\n", row.what, row.got ? "true" : "false");
    }
    std::printf("ANCESTORS: %d passed, %d failed\n", static_cast<int>(std::size(cases)) - failed, failed);
    return failed ? 1 : 0;
}
