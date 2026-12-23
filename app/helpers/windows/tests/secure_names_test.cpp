// uia::secure's judgement of a typed-in field's Name and HelpText against every case of
// protocol/C12-platform-helper/examples/secure-names.json (its title and description), the file the macOS helper's
// AXRules is tested against. secure_names_test.exe <that file>; prints SECURE-NAMES: <passed> passed, <failed> failed.
#include "../src/uia.h"

#include <cstdio>
#include <fstream>
#include <sstream>
#include <string>

int main(int argc, char** argv) {
    if (argc < 2) return 2;
    std::ifstream file(argv[1], std::ios::binary);
    std::stringstream text;
    text << file.rdbuf();
    json::Value read;
    const json::Value* cases = json::parse(text.str(), read) ? read.get("cases") : nullptr;
    if (!cases || cases->values.empty()) {
        std::printf("SECURE-NAMES: cannot read %s\n", argv[1]);
        return 2;
    }
    int passed = 0, failed = 0;
    for (const json::Value& row : cases->values) {
        const json::Value* title = row.get("title");
        const json::Value* description = row.get("description");
        const bool want = row.get("secure")->b;
        const bool got = uia::secure(false, true, L"", title ? win32::wide(title->s) : L"",
                                     description ? win32::wide(description->s) : L"");
        if (got == want) {
            ++passed;
            continue;
        }
        ++failed;
        std::printf("FAIL %s: title %s, description %s: got %s\n", json::dump(row).c_str(),
                    title ? title->s.c_str() : "-", description ? description->s.c_str() : "-", got ? "true" : "false");
    }
    std::printf("SECURE-NAMES: %d passed, %d failed\n", passed, failed);
    return failed ? 1 : 0;
}
