// control.input's step decoding and a drag's path, without a desktop. Builds alone (cl /std:c++17 /EHsc, with json.cpp);
// prints INPUT-STEP: <passed> passed, <failed> failed.
#include "../src/input_step.h"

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
    const std::vector<POINT> path = win32::drag_path(drag.points);
    check("a drag passes every point given and ends on the last", path.size() == 11 && path[9].x == 160 && path[9].y == 0 && path[10].y == 8);
    for (const char* text : {R"({"kind":"click","x":1})", R"({"kind":"click","x":1,"y":1,"count":4})", R"({"kind":"drag","points":[[1,2]]})",
                             R"({"kind":"drag","points":[[1,2],[3]]})", R"({"kind":"key"})", R"({"kind":"text"})"}) {
        check(text, !read(text, bad).empty());
        bad = {};
    }
    std::printf("INPUT-STEP: %d passed, %d failed\n", passed, failed);
    return failed ? 1 : 0;
}
