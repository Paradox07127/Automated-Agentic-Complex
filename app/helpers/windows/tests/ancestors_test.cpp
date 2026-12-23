// ancestors::secure_or_under over made-up trees. Builds alone with any C++17 compiler (cl /std:c++17 /EHsc, or
// clang++ -std=c++17); prints ANCESTORS: <passed> passed, <failed> failed.
#include "../src/ancestors.h"

#include <cstdio>
#include <vector>

namespace {

int passed = 0, failed = 0;

// A tree as a table: node k's parent, kTop above the top-level window, kLost for one that does not come back.
constexpr int kTop = -1, kLost = -2;
struct Tree {
    std::vector<int> parent;
    std::vector<bool> secure;
};

bool walk(const Tree& tree, int start, bool expire = false) {
    using ancestors::Up;
    return ancestors::secure_or_under(
        start, 64, [&](int node) { return static_cast<bool>(tree.secure[node]); },
        [&](int node, int& up) {
            up = tree.parent[node];
            return up == kTop ? Up::top : up == kLost ? Up::failed : Up::node;
        },
        [&] { return expire; });
}

// A chain of n plain nodes, node 0 at the bottom and node n - 1 the top-level window.
Tree chain(int n) {
    Tree tree{std::vector<int>(n), std::vector<bool>(n, false)};
    for (int k = 0; k < n; ++k) tree.parent[k] = k + 1 < n ? k + 1 : kTop;
    return tree;
}

void expect(const char* what, bool got, bool want) {
    if (got == want) {
        ++passed;
        return;
    }
    ++failed;
    std::printf("FAIL %s: got %s, want %s\n", what, got ? "true" : "false", want ? "true" : "false");
}

}  // namespace

int main() {
    Tree plain = chain(4);
    expect("a plain field under plain containers", walk(plain, 0), false);
    Tree inner = chain(4);
    inner.secure[1] = true;
    expect("an inner text field of a password control", walk(inner, 0), true);
    Tree window = chain(4);
    window.secure[3] = true;
    expect("a field in a window that may be a password control", walk(window, 0), true);
    Tree itself = chain(2);
    itself.secure[0] = true;
    expect("a password control itself", walk(itself, 0), true);
    Tree lost = chain(4);
    lost.parent[1] = kLost;
    expect("a field whose parent did not come back", walk(lost, 0), true);
    Tree cycle = chain(3);
    cycle.parent[2] = 0;
    expect("a field in a cyclic tree", walk(cycle, 0), true);
    expect("a field 64 nodes deep, the window among them", walk(chain(64), 0), false);
    expect("a field 65 nodes deep", walk(chain(65), 0), true);
    expect("a walk out of time", walk(plain, 0, true), true);
    std::printf("ANCESTORS: %d passed, %d failed\n", passed, failed);
    return failed ? 1 : 0;
}
