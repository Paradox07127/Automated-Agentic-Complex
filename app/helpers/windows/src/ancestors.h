// uia::secure_or_under's walk up a tree, apart from UIA: whether an element or one above it may be a password control.
#pragma once

namespace ancestors {

enum class Up { node, top, failed };

// unfinished is the answer after a failed parent, limit nodes without the top (as on a cyclic tree) or expired().
template <class Node, class Secure, class Parent, class Expired>
bool secure_or_under(Node start, int limit, Secure secure, Parent parent, Expired expired, bool unfinished) {
    Node at = start;
    for (int read = 0; read < limit; ++read) {
        if (secure(at)) return true;
        if (expired()) return unfinished;
        Node up{};
        switch (parent(at, up)) {
            case Up::top: return false;
            case Up::failed: return unfinished;
            case Up::node: at = up; break;
        }
    }
    return unfinished;
}

}  // namespace ancestors
