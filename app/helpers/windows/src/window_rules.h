// Window and terminal decisions apart from Win32 and UI Automation.
#pragma once

#include <chrono>

#include "ops.h"

namespace win32 {

inline int topmost_layer(bool listed, bool passive, bool app_frame) {
    return listed && !passive && app_frame ? 0 : 1;
}

template <class Select>
bool select_if_current(bool already, const Request& request, std::chrono::steady_clock::time_point deadline, Select select) {
    return already || (request.open && !request.stop && std::chrono::steady_clock::now() < deadline && select());
}

}  // namespace win32
