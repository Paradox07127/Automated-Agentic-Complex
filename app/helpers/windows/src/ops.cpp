#include "ops.h"

#include <algorithm>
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

namespace {

// Python's base64.b64decode(validate=True): the standard alphabet, padded to a multiple of 4.
bool is_base64(const std::string& s) {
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

bool fits(const json::Value& value, const std::string& type) {
    using json::Type;
    if (type == "string") return value.type == Type::Str;
    if (type == "integer") return value.type == Type::Int;
    if (type == "number") return value.is_number();
    if (type == "boolean") return value.type == Type::Bool;
    if (type == "object") return value.type == Type::Obj;
    if (type == "array") return value.type == Type::Arr;
    return value.type == Type::Null;
}

std::string joined(const std::vector<json::Value>& items, const char* between) {
    std::string out;
    for (const json::Value& item : items) out += (out.empty() ? "" : between) + item.s;
    return out;
}

// The first problem of value against the JSON Schema keywords that params use (gen_c12.py's CHECKED); empty when it fits.
std::string problem_of(const json::Value& shape, const json::Value& value, const std::string& path) {
    const std::vector<json::Value>& types = shape.get("type")->values;
    if (std::none_of(types.begin(), types.end(), [&](const json::Value& type) { return fits(value, type.s); })) {
        return path + ": expected " + joined(types, " or ");
    }
    const json::Value* minimum = shape.get("minimum");
    if (minimum && value.is_number() && value.n < minimum->n) return path + ": below " + json::dump(*minimum);
    if (value.type == json::Type::Str) {
        const json::Value* choices = shape.get("enum");
        if (choices && std::none_of(choices->values.begin(), choices->values.end(),
                                    [&](const json::Value& choice) { return choice.s == value.s; })) {
            return path + ": expected one of " + joined(choices->values, ", ");
        }
        const json::Value* least = shape.get("minLength");
        if (least && std::count_if(value.s.begin(), value.s.end(),
                                   [](char c) { return (static_cast<unsigned char>(c) & 0xC0) != 0x80; }) < least->i) {
            return path + ": shorter than " + json::dump(*least) + " characters";
        }
        if (shape.get("contentEncoding") && !is_base64(value.s)) return path + ": not base64";
    } else if (value.type == json::Type::Obj) {
        if (const json::Value* required = shape.get("required")) {
            for (const json::Value& key : required->values) {
                if (!value.get(key.s)) return path + ": missing " + key.s;
            }
        }
        if (const json::Value* fields = shape.get("properties")) {
            for (size_t k = 0; k < fields->keys.size(); ++k) {
                const json::Value* field = value.get(fields->keys[k]);
                std::string problem = field ? problem_of(fields->values[k], *field, path + "." + fields->keys[k]) : "";
                if (!problem.empty()) return problem;
            }
        }
    } else if (const json::Value* items = shape.get("items"); items && value.type == json::Type::Arr) {
        for (size_t k = 0; k < value.values.size(); ++k) {
            std::string problem = problem_of(*items, value.values[k], path + "[" + std::to_string(k) + "]");
            if (!problem.empty()) return problem;
        }
    }
    return {};
}

}  // namespace

std::string params_problem(const OpSpec& op, const json::Value& params) {
    const std::string path = std::string(op.name) + ".params";
    std::string problem = problem_of(op.params, params, path);
    if (!problem.empty() || op.one_of.empty()) return problem;
    if (std::count_if(op.one_of.begin(), op.one_of.end(), [&](const char* key) { return params.get(key); }) == 1) return {};
    std::string keys;
    for (const char* key : op.one_of) keys += (keys.empty() ? "" : ", ") + std::string(key);
    return path + " needs exactly one of " + keys;
}
