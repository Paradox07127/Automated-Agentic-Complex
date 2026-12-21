#include "ops.h"

#include <utility>

Outcome success(json::Value result) {
    Outcome out;
    out.result = std::move(result);
    return out;
}

Outcome failure(std::string code, std::string message, bool retryable) {
    Outcome out;
    out.ok = false;
    out.code = std::move(code);
    out.message = std::move(message);
    out.retryable = retryable;
    return out;
}

const OpSpec* find_op(const std::string& name) {
    for (const OpSpec& op : c12_generated::ops()) {
        if (name == op.name) return &op;
    }
    return nullptr;
}

bool c12_generated::is_base64(const std::string& s) {
    if (s.size() % 4 != 0) return false;
    size_t padding = 0;
    for (size_t k = 0; k < s.size(); ++k) {
        char c = s[k];
        if (c == '=') {
            ++padding;
            continue;
        }
        bool letter = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '/';
        if (!letter || padding) return false;
    }
    return padding <= 2;
}

std::string params_error(const OpSpec& op, const json::Value& params) { return op.params(params); }
