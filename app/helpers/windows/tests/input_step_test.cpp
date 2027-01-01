// control.input's step decoding, a drag's path and the user's moves input.watch reports, without a desktop.
// Builds alone (cl /std:c++17 /EHsc, with json.cpp); prints INPUT-STEP: <passed> passed, <failed> failed.
#include "../src/input_step.h"
#include "../src/pointer_motion.h"

#include <cstdio>

int main() {
    int passed = 0, failed = 0;
    auto check = [&](const char* what, bool ok) {
        ++(ok ? passed : failed);
        if (!ok) std::printf("failed: %s\n", what);
    };
    auto read = [](const char* text, win32::InputStep& out) {
        json::Value step;
        return json::parse(text, step) ? win32::read_step(step, out) : std::string("not JSON");
    };
    win32::InputStep click, scroll, drag, bad;
    check("a click on a screen left of the main one", read(R"({"kind":"click","x":-1200.6,"y":40,"button":"right","count":2,"modifiers":["ctrl"]})", click).empty() &&
          click.points[0].x == -1201 && click.points[0].y == 40 && click.button == "right" && click.count == 2 && click.modifiers.size() == 1);
    check("a scroll past any page", read(R"({"kind":"scroll","x":1,"y":2,"dx":-3,"dy":1e300})", scroll).empty() && scroll.dx == -3 && scroll.dy == 10000);
    check("a drag", read(R"({"kind":"drag","points":[[0,0],[160,0],[160,8]]})", drag).empty() && drag.points.size() == 3);
    check("a number past any double is not JSON", read(R"({"kind":"scroll","x":1e999,"y":2})", bad) == "not JSON");
    const std::vector<POINT> path = win32::drag_path(drag.points);
    check("a drag passes every point given and ends on the last", path.size() == 11 && path[9].x == 160 && path[9].y == 0 && path[10].y == 8);
    for (const char* text : {R"({"kind":"click","x":1})", R"({"kind":"click","x":1,"y":1,"count":4})", R"({"kind":"drag","points":[[1,2]]})",
                             R"({"kind":"drag","points":[[1,2],[3]]})", R"({"kind":"key"})", R"({"kind":"text"})"}) {
        check(text, !read(text, bad).empty());
        bad = {};
    }
    win32::PointerMotion motion;
    auto reported = [&](uint64_t now, double distance, bool dragging, uint64_t gesture) {
        const char* as = motion.reported(now, distance, dragging, gesture);
        return std::string(as ? as : "");
    };
    check("a first move is reported", reported(1000, 1, false, 1) == "nudge");
    check("a move less than 100 ms later is held back", reported(1020, 1, false, 1).empty());
    check("a move after her own is reported at once", reported(1040, 1, false, 2) == "nudge");
    check("only the first move after her own is", reported(1060, 1, false, 2).empty());
    check("a change of the motion is reported at once", reported(1070, 20, false, 2) == "continuous" && reported(1080, 1, true, 2) == "drag");
    check("a pen takes over at once", reported(2000, -1, false, 2) == "continuous");
    std::printf("INPUT-STEP: %d passed, %d failed\n", passed, failed);
    return failed ? 1 : 0;
}
