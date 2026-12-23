// uia::secure_or_under's walk up a tree, apart from UIA: whether an element or one above it may be a password control.
#pragma once

namespace ancestors {

// What asking for a node's parent gave.
enum class Up { node, top, failed };

// Whether start or a node above it may be a password control: secure(node) says it is one or may be. parent(node, up)
// sets up and answers Up::node, or answers Up::top when node is the top-level window, or Up::failed when the parent did
// not come back. A failed parent, limit nodes read without reaching the top (as on a cyclic tree), or expired() before a
// parent is asked for count as a password control.
template <class Node, class Secure, class Parent, class Expired>
bool secure_or_under(Node start, int limit, Secure secure, Parent parent, Expired expired) {
    Node at = start;
    for (int read = 0; read < limit; ++read) {
        if (secure(at)) return true;
        if (expired()) return true;
        Node up{};
        switch (parent(at, up)) {
            case Up::top: return false;
            case Up::failed: return true;
            case Up::node: at = up; break;
        }
    }
    return true;
}

}  // namespace ancestors
