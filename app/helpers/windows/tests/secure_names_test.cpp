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
        auto text_of = [&](const char* key) { return row.get(key) ? win32::wide(row.get(key)->s) : std::wstring(); };
        const bool ok = uia::secure(false, true, L"", text_of("title"), text_of("description")) == row.get("secure")->b;
        ++(ok ? passed : failed);
        if (!ok) std::printf("FAIL %s\n", json::dump(row).c_str());
    }
    std::printf("SECURE-NAMES: %d passed, %d failed\n", passed, failed);
    return failed ? 1 : 0;
}
