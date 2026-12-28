// control.input's step as its params give it, which passed ops.json's shape.
#pragma once

#define NOMINMAX
#include <windows.h>

#include <algorithm>
#include <cmath>
#include <string>
#include <vector>

#include "json.h"

namespace win32 {

struct InputStep {
    std::string kind, button = "left", key, text;
    std::vector<POINT> points;
    std::vector<std::string> modifiers;
    int64_t count = 1;
    int64_t dx = 0, dy = 0;
};

// Empty on success, else what the step lacks that ops.json's shape cannot say.
inline std::string read_step(const json::Value& step, InputStep& out) {
    out.kind = step.get("kind")->s;
    auto lacks = [&](const char* what) { return out.kind + " needs " + what; };
    auto pixel = [](double at) { return static_cast<LONG>(std::lround(std::clamp(at, -1e6, 1e6))); };
    if (const json::Value* button = step.get("button")) out.button = button->s;
    if (const json::Value* count = step.get("count")) out.count = count->i;
    if (const json::Value* held = step.get("modifiers")) {
        for (const json::Value& name : held->values) out.modifiers.push_back(name.s);
    }
    if (out.kind == "drag") {
        const json::Value* points = step.get("points");
        for (const json::Value& point : points ? points->values : std::vector<json::Value>()) {
            if (point.values.size() != 2) return lacks("points, at least two [x, y]");
            out.points.push_back({pixel(point.values[0].n), pixel(point.values[1].n)});
        }
        return out.points.size() < 2 ? lacks("points, at least two [x, y]") : std::string();
    }
    if (out.kind == "key") {
        const json::Value* key = step.get("key");
        if (!key) return lacks("a key name");
        out.key = key->s;
        return {};
    }
    if (out.kind == "text") {
        const json::Value* text = step.get("text");
        if (!text) return lacks("a text");
        out.text = text->s;
        return {};
    }
    const json::Value *x = step.get("x"), *y = step.get("y");
    if (!x || !y) return lacks("x and y");
    out.points = {{pixel(x->n), pixel(y->n)}};
    if (out.kind == "click" && out.count > 3) return lacks("a count of 1 to 3");
    auto turn = [&](const char* name) {
        const json::Value* value = step.get(name);
        return value ? static_cast<int64_t>(std::clamp(value->n, -10000.0, 10000.0)) : 0;
    };
    out.dx = turn("dx");
    out.dy = turn("dy");
    return {};
}

// The points a drag passes after its first, 16 pixels apart, further on a long way so that they are 150 or so in all.
inline std::vector<POINT> drag_path(const std::vector<POINT>& points) {
    double length = 0;
    auto leg = [&](size_t k) { return std::hypot(points[k].x - points[k - 1].x, points[k].y - points[k - 1].y); };
    for (size_t k = 1; k < points.size(); ++k) length += leg(k);
    const double stride = std::max(16.0, length / 150);
    std::vector<POINT> path;
    for (size_t k = 1; k < points.size(); ++k) {
        const POINT from = points[k - 1], to = points[k];
        const int steps = std::max(1, static_cast<int>(std::ceil(leg(k) / stride)));
        for (int s = 1; s <= steps; ++s) path.push_back({from.x + (to.x - from.x) * s / steps, from.y + (to.y - from.y) * s / steps});
    }
    return path;
}

}  // namespace win32
