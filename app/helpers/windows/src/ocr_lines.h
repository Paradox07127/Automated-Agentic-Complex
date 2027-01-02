// The lines two OCR languages read in one picture, made into one reading. Standard C++ only, so its test builds anywhere.
#pragma once

#include <algorithm>
#include <cstddef>
#include <string>
#include <utility>
#include <vector>

struct OcrLine {
    std::string text;
    double x = 0, y = 0, width = 0, height = 0;  // normalized, top-left origin
    size_t engine = 0;
    bool fits = false;  // the line has CJK characters exactly when its engine's language is Chinese or Japanese
};

inline double shared_area(const OcrLine& a, const OcrLine& b) {
    double w = std::min(a.x + a.width, b.x + b.width) - std::max(a.x, b.x);
    double h = std::min(a.y + a.height, b.y + b.height) - std::max(a.y, b.y);
    return w > 0 && h > 0 ? w * h : 0;
}

// Where two languages read the same place, the line whose script fits wins, else the earlier language's. A line is left
// out only when lines of another language cover most of it: a short one inside it does not take the rest away.
inline std::vector<OcrLine> one_reading(std::vector<OcrLine> read) {
    std::stable_sort(read.begin(), read.end(), [](const OcrLine& a, const OcrLine& b) {
        return a.fits != b.fits ? a.fits : a.engine < b.engine;
    });
    std::vector<OcrLine> lines;
    for (OcrLine& line : read) {
        double covered = 0;
        for (const OcrLine& kept : lines) {
            if (kept.engine != line.engine) covered += shared_area(kept, line);
        }
        if (covered <= line.width * line.height / 2) lines.push_back(std::move(line));
    }
    std::stable_sort(lines.begin(), lines.end(), [](const OcrLine& a, const OcrLine& b) {
        return a.y != b.y ? a.y < b.y : a.x < b.x;
    });
    return lines;
}
