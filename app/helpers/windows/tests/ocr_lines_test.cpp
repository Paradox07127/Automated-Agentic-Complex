// Two OCR languages' lines made into one reading, without a picture or a recognizer.
// Builds alone on any system (cl /std:c++17 /EHsc); prints OCR-LINES: <passed> passed, <failed> failed.
#include "../src/ocr_lines.h"

#include <cstdio>

int main() {
    int passed = 0, failed = 0;
    // Engine 0 reads Chinese, engine 1 English.
    auto check = [&](const char* what, std::vector<OcrLine> read, const std::string& want) {
        std::string got;
        for (const OcrLine& line : one_reading(std::move(read))) got += line.text + "|";
        ++(got == want ? passed : failed);
        if (got != want) std::printf("failed: %s: %s\n", what, got.c_str());
    };
    check("one place, two languages: the script that fits",
          {{"5ettings", 0.1, 0.1, 0.2, 0.02, 0, false}, {"Settings", 0.1, 0.1, 0.2, 0.02, 1, true}}, "Settings|");
    check("a short line inside a longer one leaves the longer one",
          {{"NEW", 0.1, 0.1, 0.05, 0.02, 0, true}, {"NEW Save the document", 0.1, 0.1, 0.4, 0.02, 1, false}},
          "NEW|NEW Save the document|");
    check("a longer line stands for the short one inside it",
          {{"Save the document", 0.1, 0.1, 0.4, 0.02, 1, true}, {"Save", 0.1, 0.1, 0.05, 0.02, 0, false}},
          "Save the document|");
    check("two halves stand for the whole line",
          {{"left", 0.1, 0.1, 0.2, 0.02, 0, true}, {"right", 0.32, 0.1, 0.18, 0.02, 0, true},
           {"left right", 0.1, 0.1, 0.4, 0.02, 1, false}}, "left|right|");
    check("lines read from the top, then from the left",
          {{"c", 0.1, 0.5, 0.1, 0.02, 0, true}, {"b", 0.6, 0.1, 0.1, 0.02, 1, true}, {"a", 0.1, 0.1, 0.1, 0.02, 0, true}},
          "a|b|c|");
    std::printf("OCR-LINES: %d passed, %d failed\n", passed, failed);
    return failed ? 1 : 0;
}
