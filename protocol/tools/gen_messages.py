"""Write or check the files generated from the message definitions of C3, C1 and C2 (protocol/<contract>/messages/).

The shell's C3 types and the check of what the renderer sends as TS; and, beside the renderer sources, one C header and
C++ source per contract: a POD struct per message and a parse that reads a line once, checks it against its definition
and fills the struct.

usage: python3 -I protocol/tools/gen_messages.py --write | --check
"""
from pathlib import Path
import json
import re
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "agent" / "agentd"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from infra import schema  # noqa: E402
from ts_types import ts_str, ts_type  # noqa: E402

PROTOCOL = ROOT / "protocol"
CONTRACTS = {"c3": ("C3-host-ipc", ("a2c", "c2a")), "c1": ("C1-agent-events", (None,)), "c2": ("C2-speech-stream", (None,))}
TS_C3 = ROOT / "app" / "electron" / "src" / "common" / "c3.generated.ts"
COMMON = ROOT / "private" / "renderer" / "common"
C_KEYWORDS = frozenset((
    "auto break case char const continue default do double else enum extern float for goto if inline int long register "
    "restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false "
    "class delete new operator private protected public template this throw try catch namespace using virtual friend "
    "export and or not xor").split())
# C3's line limit; a parse refuses a longer line before reading it.
MAX_LINE = {"c3": 65536}
# A string with at most this many bytes is a char array in its struct, a longer or unbounded one a pointer and length.
INLINE_BYTES = 256


def definitions(contract):
    """(direction, name, definition) of each message of contract, direction None where it has one."""
    folder, directions = CONTRACTS[contract]
    out = []
    for direction in directions:
        base = PROTOCOL / folder / "messages" / (direction or "")
        out += [(direction, p.stem, schema.load(p)) for p in sorted(base.glob("*.json"))]
    return out


SHAPE_KEYWORDS = ("type", "required", "enum", "const", "properties", "items", "prefixItems", "anyOf", "additionalProperties")


def shape(node):
    """node with only what the shell checks: kinds, required keys, enum and const; ranges and lengths are the renderer's."""
    out = {}
    for key in SHAPE_KEYWORDS:
        if key not in node or (key == "additionalProperties" and not isinstance(node[key], dict)):
            continue
        value = node[key]
        if key == "properties":
            value = {k: shape(v) for k, v in value.items() if v is not False}
        elif key in ("items", "additionalProperties"):
            value = shape(value)
        elif key in ("prefixItems", "anyOf"):
            value = [shape(v) for v in value]
        out[key] = value
    return out


TS_CHECK = '''
type Shape = {
  type?: string | string[]; required?: string[]; enum?: unknown[]; const?: unknown; properties?: Record<string, Shape>;
  items?: Shape; prefixItems?: Shape[]; anyOf?: Shape[]; additionalProperties?: Shape;
};

const kindFits = (kind: string, v: unknown): boolean =>
  kind === 'null' ? v === null : kind === 'array' ? Array.isArray(v) : kind === 'integer' ? Number.isInteger(v)
    : kind === 'object' ? typeof v === 'object' && v !== null && !Array.isArray(v) : typeof v === kind;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const at = (path: string, what: string): string => (path === '' ? what : `${path}: ${what}`);

function problem(s: Shape, v: unknown, path: string): string | null {
  if (s.anyOf) {
    const found = s.anyOf.map((b) => problem(b, v, path));
    if (!found.includes(null)) return found[0]!;
  }
  if ('const' in s && !same(s.const, v)) return at(path, `expected ${JSON.stringify(s.const)}`);
  if (s.enum && !s.enum.some((option) => same(option, v))) return at(path, `expected one of ${JSON.stringify(s.enum)}`);
  const kinds = typeof s.type === 'string' ? [s.type] : s.type;
  if (kinds && !kinds.some((kind) => kindFits(kind, v))) return at(path, `expected ${kinds.join(' or ')}`);
  if (kindFits('object', v)) {
    const o = v as Record<string, unknown>;
    const missing = s.required?.find((key) => !Object.hasOwn(o, key));
    if (missing !== undefined) return at(path, `missing ${missing}`);
    for (const [key, item] of Object.entries(o)) {
      const sub = s.properties && Object.hasOwn(s.properties, key) ? s.properties[key] : s.additionalProperties;
      const p = sub && problem(sub, item, path === '' ? key : `${path}.${key}`);
      if (p) return p;
    }
  } else if (Array.isArray(v)) {
    for (const [i, item] of v.entries()) {
      const sub = s.prefixItems?.[i] ?? s.items;
      const p = sub && problem(sub, item, `${path}[${i}]`);
      if (p) return p;
    }
  }
  return null;
}
'''


def render_ts_c3():
    def table(direction):
        key = (lambda name: name if re.fullmatch(r"[A-Za-z_$][\w$]*", name) else ts_str(name))
        return [f"  {key(name)}: {ts_type(d, '  ')};" for dr, name, d in definitions("c3") if dr == direction]

    shapes = [f"  {ts_str(name)}: {json.dumps(shape(d), ensure_ascii=False, separators=(',', ':'))},"
              for dr, name, d in definitions("c3") if dr == "a2c"]
    return "\n".join([
        "// Generated by protocol/tools/gen_messages.py from protocol/C3-host-ipc/messages; do not edit.", "",
        "/** Each message the renderer sends, by `type`. */", "export interface A2c {", *table("a2c"), "}", "",
        "/** Each message this shell sends, by `type`. */", "export interface C2a {", *table("c2a"), "}", "",
        "export type A2cMessage = A2c[keyof A2c];", "export type C2aMessage = C2a[keyof C2a];", TS_CHECK.rstrip("\n"), "",
        "const A2C: Record<string, Shape> = {", *shapes, "};", "",
        "/** The first place `m` breaks its type's definition in kind, required keys, enum or const; null when it fits.",
        " *  Ranges, lengths and capabilities are the renderer's to keep. */",
        "export function a2cProblem(m: { type: string }): string | null {",
        "  const s = Object.hasOwn(A2C, m.type) ? A2C[m.type] : undefined;",
        "  return s === undefined ? `unknown type ${m.type}` : problem(s, m, '');", "}", "",
        "export const isA2c = (m: { type: string }): m is A2cMessage => a2cProblem(m) === null;", ""])


def ident(name):
    text = re.sub(r"[^A-Za-z0-9_]", "_", name)
    text = "_" + text if text[:1].isdigit() else text
    return text + "_" if text in C_KEYWORDS else text


def kinds_of(node):
    """The JSON kinds a schema admits, integer folded into number when both appear."""
    if node is False:
        return set()
    if node is True or not isinstance(node, dict):
        return {"any"}
    if "type" in node:
        kinds = {node["type"]} if isinstance(node["type"], str) else set(node["type"])
    elif "const" in node:
        kinds = {schema._kind(node["const"])}
    elif "enum" in node:
        kinds = {schema._kind(v) for v in node["enum"]}
    elif "anyOf" in node:
        kinds = set().union(*(kinds_of(b) for b in node["anyOf"]))
    else:
        kinds = {"any"}
    if "any" in kinds:
        return {"any"}
    return kinds - {"integer"} if {"integer", "number"} <= kinds else kinds


def strings_of(node):
    """Every string a const, enum or anyOf of them allows, or None when any string fits."""
    if not isinstance(node, dict):
        return None
    if "const" in node:
        return [node["const"]] if isinstance(node["const"], str) else []
    if "enum" in node:
        return [v for v in node["enum"] if isinstance(v, str)]
    if "anyOf" in node:
        found = [strings_of(b) for b in node["anyOf"] if b is not False]
        return None if any(f is None for f in found) else [s for f in found for s in f]
    return None


def merged_properties(node):
    """An object's properties with those only its anyOf branches name."""
    props = dict(node.get("properties", {}))
    for branch in node.get("anyOf", ()):
        if isinstance(branch, dict):
            for key, value in branch.get("properties", {}).items():
                if key not in props and value is not False:
                    props[key] = value
    return props


class Gen:
    """The structs and fill functions of one contract."""

    def __init__(self, prefix):
        self.prefix = prefix
        self.structs = []  # (name, [declaration lines]) in dependency order
        self.fills = []  # C++ fill functions
        self.entries = set()  # the structs of a map's entries

    def struct(self, name, node, skip=()):
        """A struct for an object schema, its fill function `fill_<name>`; returns the C type name."""
        props = merged_properties(node)
        required = set(node.get("required", ()))
        decls, body = [], []
        for key, sub in props.items():
            if key in skip or sub is False:
                continue
            field = ident(key)
            d, f = self.slot(f"{name}_{field}", field, sub, f"o.{field}")
            if not f:
                continue
            body.append(f'    if (const pc::Json* f = j.get("{key}")) {{')
            if key not in required:
                decls.append(f"    uint8_t has_{field};")
                body.append(f"        o.has_{field} = 1;")
            body += ["        " + line for line in f]
            body.append("    }")
            decls += ["    " + line for line in d]
        if not decls:
            decls = ["    uint8_t unused_;"]
        self.structs.append((name, decls))
        self.fills.append(f"void fill_{name}(const pc::Json& j, {name}& o, Arena& a) {{\n    (void)j;\n    (void)o;\n"
                          "    (void)a;\n" + "".join(line + "\n" for line in body) + "}\n")
        return name

    def slot(self, cname, field, node, dest):
        """(declarations, fill lines reading `*f`) of a struct member `field` holding node's value."""
        kinds = kinds_of(node)
        nullable = "null" in kinds
        kinds = kinds - {"null"}
        decls, fill = [], []
        if nullable:
            decls.append(f"uint8_t {field}_null;")
            fill.append(f"if (f->is_null()) {dest}_null = 1;")
            if not kinds:
                return decls, fill
            fill.append("else {")
        if len(kinds) > 1 or kinds == {"any"}:
            decls.append(f"const char* {field}_json;")
            decls.append(f"size_t {field}_json_len;")
            fill += [f"{{ const std::string t = dump(*f); {dest}_json = a.text(t); {dest}_json_len = t.size(); }}"]
        else:
            (kind,) = kinds
            d, fl = self.value(cname, field, node, kind, dest, "*f")
            decls += d
            fill += fl
        if nullable:
            fill.append("}")
        return decls, fill

    def value(self, cname, field, node, kind, dest, src):
        if kind == "boolean":
            return [f"uint8_t {field};"], [f"{dest} = ({src}).boolean ? 1 : 0;"]
        if kind == "integer":
            return [f"int64_t {field};"], [f"{dest} = static_cast<int64_t>(({src}).number);"]
        if kind == "number":
            return [f"double {field};"], [f"{dest} = ({src}).number;"]
        if kind == "string":
            options = strings_of(node)
            limit = node.get("maxBytes") if isinstance(node, dict) else None
            if options is not None and options:
                limit = max(len(s.encode("utf-8")) for s in options)
            if limit is not None and limit <= INLINE_BYTES:
                return [f"char {field}[{limit + 1}];"], [f"copy_text({dest}, sizeof {dest}, ({src}).text);"]
            return ([f"const char* {field};", f"size_t {field}_len;"],
                    [f"{dest} = a.text(({src}).text);", f"{dest}_len = ({src}).text.size();"])
        if kind == "object":
            props = merged_properties(node)
            extra = node.get("additionalProperties")
            if not props and isinstance(extra, dict):
                entry = self.entry_struct(f"{cname}_entry", extra)
                return ([f"const {entry}* {field};", f"size_t {field}_count;"],
                        [f"{{ const pc::Json& m = {src}; {entry}* e = a.make<{entry}>(m.fields.size()); size_t i = 0;",
                         f"  for (const auto& kv : m.fields) {{ fill_{entry}(kv.first, kv.second, e[i++], a); }}",
                         f"  {dest} = e; {dest}_count = m.fields.size(); }}"])
            name = self.struct(cname, node)
            return [f"{name} {field};"], [f"fill_{name}({src}, {dest}, a);"]
        if kind == "array":
            if "prefixItems" in node:
                name = self.tuple_struct(f"{cname}_tuple", node["prefixItems"])
                return [f"{name} {field};"], [f"fill_{name}({src}, {dest}, a);"]
            item = node.get("items", True)
            item_kinds = kinds_of(item)
            if len(item_kinds) == 1 and next(iter(item_kinds)) in ("boolean", "integer", "number", "string"):
                ctype = {"boolean": "uint8_t", "integer": "int64_t", "number": "double", "string": "const char*"}[
                    next(iter(item_kinds))]
                read = {"boolean": "it.boolean ? 1 : 0", "integer": "static_cast<int64_t>(it.number)",
                        "number": "it.number", "string": "a.text(it.text)"}[next(iter(item_kinds))]
                ptr = "const char* const*" if ctype == "const char*" else f"const {ctype}*"
                return ([f"{ptr} {field};", f"size_t {field}_count;"],
                        [f"{{ const pc::Json& l = {src}; {ctype}* e = a.make<{ctype}>(l.items.size());",
                         f"  for (size_t i = 0; i < l.items.size(); ++i) {{ const pc::Json& it = l.items[i]; e[i] = {read}; }}",
                         f"  {dest} = e; {dest}_count = l.items.size(); }}"])
            if item_kinds == {"object"} and (merged_properties(item) or not isinstance(item.get("additionalProperties"), dict)):
                name = self.struct(f"{cname}_item", item)
            else:
                name = self.wrap_struct(f"{cname}_item", item)
            return ([f"const {name}* {field};", f"size_t {field}_count;"],
                    [f"{{ const pc::Json& l = {src}; {name}* e = a.make<{name}>(l.items.size());",
                     f"  for (size_t i = 0; i < l.items.size(); ++i) fill_{name}(l.items[i], e[i], a);",
                     f"  {dest} = e; {dest}_count = l.items.size(); }}"])
        raise ValueError(f"{cname}: no C form for {kind}")

    def wrap_struct(self, name, node):
        """A struct whose one member `value` holds node's value."""
        d, f = self.slot(f"{name}_value", "value", node, "o.value")
        self.structs.append((name, ["    " + line for line in d]))
        self.fills.append(f"void fill_{name}(const pc::Json& j, {name}& o, Arena& a) {{\n    (void)a;\n"
                          f"    const pc::Json* f = &j;\n" + "".join(f"    {line}\n" for line in f) + "}\n")
        return name

    def tuple_struct(self, name, items):
        decls, body = [], []
        for n, item in enumerate(items):
            d, f = self.slot(f"{name}_e{n}", f"e{n}", item, f"o.e{n}")
            decls += ["    " + line for line in d]
            body += [f"    {{ const pc::Json* f = &j.items[{n}];"] + [f"        {line}" for line in f] + ["    }"]
        self.structs.append((name, decls))
        self.fills.append(f"void fill_{name}(const pc::Json& j, {name}& o, Arena& a) {{\n    (void)a;\n"
                          + "".join(line + "\n" for line in body) + "}\n")
        return name

    def entry_struct(self, name, value_node):
        """One key and value of a map object."""
        d, f = self.slot(f"{name}_value", "value", value_node, "o.value")
        self.entries.add(name)
        self.structs.append((name, ["    const char* key;"] + ["    " + line for line in d]))
        self.fills.append(f"void fill_{name}(const std::string& key, const pc::Json& j, {name}& o, Arena& a) {{\n"
                          f"    o.key = a.text(key);\n    const pc::Json* f = &j;\n"
                          + "".join(f"    {line}\n" for line in f) + "}\n")
        return name


def c_string_pieces(text, width=4000):
    """text as adjacent raw string literals, each short enough for MSVC."""
    return "\n".join(f'    R"hcjson({text[i:i + width]})hcjson"' for i in range(0, len(text), width))


VALIDATOR = r'''
struct Arena {
    std::vector<std::unique_ptr<char[]>> blocks;
    char* bytes(size_t n) {
        blocks.emplace_back(new char[n ? n : 1]());
        return blocks.back().get();
    }
    const char* text(const std::string& s) {
        char* p = bytes(s.size() + 1);
        std::memcpy(p, s.data(), s.size());
        return p;
    }
    template <class T>
    T* make(size_t n) {
        T* p = reinterpret_cast<T*>(bytes(sizeof(T) * (n ? n : 1)));
        for (size_t i = 0; i < n; ++i) new (p + i) T();
        return p;
    }
};

void copy_text(char* dest, size_t size, const std::string& s) {
    const size_t n = s.size() < size - 1 ? s.size() : size - 1;
    std::memcpy(dest, s.data(), n);
    dest[n] = '\0';
}

std::string dump(const pc::Json& j) {
    char b[32];
    switch (j.kind) {
        case pc::Json::Kind::kNull: return "null";
        case pc::Json::Kind::kBool: return j.boolean ? "true" : "false";
        case pc::Json::Kind::kNumber: std::snprintf(b, sizeof b, "%.17g", j.number); return b;
        case pc::Json::Kind::kString: return pc::json_string(j.text);
        case pc::Json::Kind::kArray: {
            std::string out = "[";
            for (size_t i = 0; i < j.items.size(); ++i) out += (i ? "," : "") + dump(j.items[i]);
            return out + "]";
        }
        case pc::Json::Kind::kObject: {
            std::string out = "{";
            for (const auto& kv : j.fields) out += (out.size() > 1 ? "," : "") + pc::json_string(kv.first) + ":" + dump(kv.second);
            return out + "}";
        }
    }
    return "null";
}

const char* kind_name(const pc::Json& v) {
    switch (v.kind) {
        case pc::Json::Kind::kNull: return "null";
        case pc::Json::Kind::kBool: return "boolean";
        case pc::Json::Kind::kNumber: return std::floor(v.number) == v.number ? "integer" : "number";
        case pc::Json::Kind::kString: return "string";
        case pc::Json::Kind::kArray: return "array";
        case pc::Json::Kind::kObject: return "object";
    }
    return "null";
}

bool same(const pc::Json& a, const pc::Json& b) {
    if (a.kind != b.kind) return false;
    switch (a.kind) {
        case pc::Json::Kind::kNull: return true;
        case pc::Json::Kind::kBool: return a.boolean == b.boolean;
        case pc::Json::Kind::kNumber: return a.number == b.number;
        case pc::Json::Kind::kString: return a.text == b.text;
        case pc::Json::Kind::kArray:
            if (a.items.size() != b.items.size()) return false;
            for (size_t i = 0; i < a.items.size(); ++i)
                if (!same(a.items[i], b.items[i])) return false;
            return true;
        case pc::Json::Kind::kObject:
            if (a.fields.size() != b.fields.size()) return false;
            for (const auto& kv : a.fields) {
                const pc::Json* other = b.get(kv.first);
                if (!other || !same(kv.second, *other)) return false;
            }
            return true;
    }
    return false;
}

bool kind_fits(const std::string& kind, const pc::Json& v) {
    if (kind == "null") return v.is_null();
    if (kind == "boolean") return v.is_bool();
    if (kind == "number") return v.is_number();
    if (kind == "integer") return v.is_number() && std::floor(v.number) == v.number && std::fabs(v.number) < 9.2e18;
    if (kind == "string") return v.is_string();
    if (kind == "array") return v.is_array();
    if (kind == "object") return v.is_object();
    return false;
}

const std::regex& pattern(const std::string& text) {
    static std::mutex lock;
    static std::map<std::string, std::regex> cache;
    std::lock_guard<std::mutex> hold(lock);
    auto found = cache.find(text);
    if (found == cache.end()) found = cache.emplace(text, std::regex(text, std::regex::ECMAScript)).first;
    return found->second;
}

// MSVC's std::regex lets ^ and $ match at line breaks: a pattern anchored at both ends is matched against the whole
// string, one anchored at its start only from the first character.
bool pattern_fits(const std::string& text, const std::string& source) {
    const std::regex& re = pattern(source);
    const bool start = !source.empty() && source.front() == '^';
    const bool end = source.size() > 1 && source.back() == '$' && source[source.size() - 2] != '\\';
    if (start && end) return std::regex_match(text, re);
    return std::regex_search(text, re, start ? std::regex_constants::match_continuous : std::regex_constants::match_default);
}

bool fail(std::string& why, const std::string& path, const std::string& what) {
    why = path.empty() ? what : path + ": " + what;
    return false;
}

std::string number_text(double n) {
    char b[32];
    std::snprintf(b, sizeof b, "%g", n);
    return b;
}

// Whether v fits the schema s of the subset agent/agentd/infra/schema.py checks; `why` the first place it does not.
bool fits(const pc::Json& s, const pc::Json& v, const std::string& path, std::string& why) {
    if (s.is_bool()) return s.boolean || fail(why, path, "not allowed");
    if (const pc::Json* branches = s.get("anyOf")) {
        std::string first;
        bool one = false;
        for (const pc::Json& b : branches->items) {
            std::string w;
            if (fits(b, v, path, w)) {
                one = true;
                break;
            }
            if (first.empty()) first = w;
        }
        if (!one) return fail(why, "", first);
    }
    if (const pc::Json* c = s.get("const"))
        if (!same(*c, v)) return fail(why, path, "expected " + dump(*c));
    if (const pc::Json* e = s.get("enum")) {
        bool found = false;
        for (const pc::Json& option : e->items) found = found || same(option, v);
        if (!found) return fail(why, path, "expected one of " + dump(*e));
    }
    if (const pc::Json* t = s.get("type")) {
        bool ok = false;
        if (t->is_string()) ok = kind_fits(t->text, v);
        for (const pc::Json& k : t->items) ok = ok || kind_fits(k.text, v);
        if (!ok) return fail(why, path, "expected " + dump(*t) + ", got " + kind_name(v));
    }
    if (v.is_string()) {
        size_t points = 0;
        for (unsigned char c : v.text) points += (c & 0xC0) != 0x80;
        if (const pc::Json* n = s.get("minLength"))
            if (static_cast<double>(points) < n->number) return fail(why, path, "shorter than " + number_text(n->number) + " characters");
        if (const pc::Json* n = s.get("maxLength"))
            if (static_cast<double>(points) > n->number) return fail(why, path, "longer than " + number_text(n->number) + " characters");
        if (const pc::Json* n = s.get("maxBytes")) {
            if (v.text.find('\0') != std::string::npos) return fail(why, path, "holds a NUL");
            if (static_cast<double>(v.text.size()) > n->number) return fail(why, path, "longer than " + number_text(n->number) + " bytes");
        }
        if (const pc::Json* p = s.get("pattern"))
            if (!pattern_fits(v.text, p->text)) return fail(why, path, "does not match " + p->text);
    } else if (v.is_number()) {
        if (const pc::Json* n = s.get("minimum"))
            if (v.number < n->number) return fail(why, path, "below " + number_text(n->number));
        if (const pc::Json* n = s.get("maximum"))
            if (v.number > n->number) return fail(why, path, "above " + number_text(n->number));
        if (const pc::Json* n = s.get("exclusiveMinimum"))
            if (v.number <= n->number) return fail(why, path, "not above " + number_text(n->number));
    } else if (v.is_object()) {
        if (const pc::Json* r = s.get("required"))
            for (const pc::Json& key : r->items)
                if (!v.get(key.text)) return fail(why, path, "missing " + key.text);
        if (const pc::Json* d = s.get("dependentRequired"))
            for (const auto& kv : d->fields)
                if (v.get(kv.first))
                    for (const pc::Json& other : kv.second.items)
                        if (!v.get(other.text)) return fail(why, path, kv.first + " needs " + other.text);
        if (const pc::Json* n = s.get("maxProperties"))
            if (static_cast<double>(v.fields.size()) > n->number) return fail(why, path, "more than " + number_text(n->number) + " keys");
        const pc::Json* props = s.get("properties");
        const pc::Json* extra = s.get("additionalProperties");
        const pc::Json* names = s.get("propertyNames");
        for (const auto& kv : v.fields) {
            const std::string child = path.empty() ? kv.first : path + "." + kv.first;
            if (names) {
                pc::Json key;
                key.kind = pc::Json::Kind::kString;
                key.text = kv.first;
                if (!fits(*names, key, child, why)) return false;
            }
            const pc::Json* sub = props ? props->get(kv.first) : nullptr;
            if (!sub) sub = extra;
            if (sub && !fits(*sub, kv.second, child, why)) return false;
        }
    } else if (v.is_array()) {
        if (const pc::Json* n = s.get("minItems"))
            if (static_cast<double>(v.items.size()) < n->number) return fail(why, path, "fewer than " + number_text(n->number) + " items");
        if (const pc::Json* n = s.get("maxItems"))
            if (static_cast<double>(v.items.size()) > n->number) return fail(why, path, "more than " + number_text(n->number) + " items");
        if (const pc::Json* u = s.get("uniqueItems"))
            if (u->boolean)
                for (size_t i = 0; i < v.items.size(); ++i)
                    for (size_t k = i + 1; k < v.items.size(); ++k)
                        if (same(v.items[i], v.items[k])) return fail(why, path, "repeats an item");
        const pc::Json* prefix = s.get("prefixItems");
        const pc::Json* items = s.get("items");
        for (size_t i = 0; i < v.items.size(); ++i) {
            const pc::Json* sub = prefix && i < prefix->items.size() ? &prefix->items[i] : items;
            if (sub && !fits(*sub, v.items[i], path + "[" + std::to_string(i) + "]", why)) return false;
        }
    }
    return true;
}

void say(char* why, size_t why_len, const std::string& text) {
    if (why && why_len) copy_text(why, why_len, text);
}
'''
NEEDS = r'''
// The x-capability of each place in s that v (which fits s) fills; an anyOf names its first fitting branch's.
void needs(const pc::Json& s, const pc::Json& v, std::vector<std::string>& out) {
    if (!s.is_object()) return;
    if (const pc::Json* c = s.get("x-capability")) out.push_back(c->text);
    if (const pc::Json* branches = s.get("anyOf"))
        for (const pc::Json& b : branches->items) {
            std::string why;
            if (fits(b, v, "", why)) {
                needs(b, v, out);
                break;
            }
        }
    if (v.is_object()) {
        const pc::Json* props = s.get("properties");
        const pc::Json* extra = s.get("additionalProperties");
        for (const auto& kv : v.fields) {
            const pc::Json* sub = props ? props->get(kv.first) : nullptr;
            if (sub || extra) needs(sub ? *sub : *extra, kv.second, out);
        }
    } else if (v.is_array()) {
        const pc::Json* prefix = s.get("prefixItems");
        const pc::Json* items = s.get("items");
        for (size_t i = 0; i < v.items.size(); ++i) {
            const pc::Json* sub = prefix && i < prefix->items.size() ? &prefix->items[i] : items;
            if (sub) needs(*sub, v.items[i], out);
        }
    }
}
'''


def render_c(contract):
    folder = CONTRACTS[contract][0]
    p = f"hc_{contract}"
    P = p.upper()
    gen = Gen(p)
    messages = []  # (kind constant, member, struct, direction, name, schema text)
    skip = {"c3": ("v", "type"), "c2": ("event",), "c1": ()}[contract]
    for direction, name, definition in definitions(contract):
        member = ident(f"{direction}_{name}" if direction else name)
        struct = gen.struct(f"{p}_{member}", definition, skip)
        text = json.dumps({k: v for k, v in definition.items() if k != "examples"}, ensure_ascii=False,
                          separators=(",", ":"))
        messages.append((f"{P}_MSG_{member.upper()}", member, struct, direction, name, text))
    notice = f"Generated by protocol/tools/gen_messages.py from protocol/{folder}/messages; do not edit."
    signature = {
        "c3": "int direction, const char* line, size_t len, const char* const* caps, size_t ncaps",
        "c1": "const char* event, const char* data, size_t len",
        "c2": "const char* line, size_t len"}[contract]
    doc = {
        "c3": f"/* One NDJSON line (len bytes, without its newline) that `direction` ({P}_A2C or {P}_C2A) sends; caps the\n"
              " * sender's hello capabilities (ncaps of them), or NULL to skip that check. 0 with *out (freed with\n"
              f" * {p}_msg_free) when it fits its definition and needs no capability caps lacks; 1 when not, `why` the place and\n"
              " * rule; 2 for a type the direction does not define. */",
        "c1": "/* An SSE `event` and its data (len bytes). 0 with *out (freed with hc_c1_msg_free) when the data fits the event's\n"
              " * definition; 1 when not, `why` the place and rule; 2 for an event that has none. */",
        "c2": "/* One NDJSON line (len bytes, without its newline). 0 with *out (freed with hc_c2_msg_free) when it fits its\n"
              " * event's definition; 1 when not, `why` the place and rule; 2 for an event that has none. */"}[contract]
    h = [f"/* {notice}", " * A POD struct per message: a member `has_<field>` says an optional field is present, `<field>_null` that it",
         " * is null; arrays and maps are a pointer and `_count`, strings over 256 bytes a pointer and `_len`, all owned by the",
         " * message. */", f"#ifndef {P}_GENERATED_H", f"#define {P}_GENERATED_H", "", "#include <stddef.h>",
         "#include <stdint.h>", "", "#ifdef __cplusplus", 'extern "C" {', "#endif", ""]
    if contract == "c3":
        h += [f"#define {P}_A2C 0", f"#define {P}_C2A 1", ""]
    for name, decls in gen.structs:
        h += [f"typedef struct {name} {{"] + decls + [f"}} {name};", ""]
    h += [f"typedef enum {p}_msg_kind {{"] + [f"    {k} = {n + 1}," for n, (k, *_) in enumerate(messages)]
    h += [f"}} {p}_msg_kind;", "", f"typedef struct {p}_msg {{", f"    {p}_msg_kind kind;", "    /* Owned by the message. */",
          "    void* arena_;", "    union {"]
    h += [f"        {struct} {member};" for _, member, struct, *_ in messages]
    h += ["    } as;", f"}} {p}_msg;", "", doc,
          f"int {p}_msg_parse({signature}, {p}_msg** out, char* why, size_t why_len);",
          f"void {p}_msg_free({p}_msg* message);", "", "#ifdef __cplusplus", "}", "#endif", "", f"#endif /* {P}_GENERATED_H */", ""]

    c = [f"// {notice}", f'#include "../include/{p}.generated.h"', "", "#include <cmath>", "#include <cstdio>",
         "#include <cstring>", "#include <exception>", "#include <map>", "#include <memory>", "#include <mutex>",
         "#include <new>", "#include <regex>", "#include <string>", "#include <vector>", "",
         '#include "../../core/src/json.h"', "", "namespace {", VALIDATOR + (NEEDS if contract == "c3" else "")]
    for name, _ in gen.structs:
        key = "const std::string& key, " if name in gen.entries else ""
        c.append(f"void fill_{name}({key}const pc::Json& j, {name}& o, Arena& a);")
    c.append("")
    c += gen.fills
    c += ["struct Message {", "    int direction;", "    const char* name;", "    const char* schema;",
          f"    {p}_msg_kind kind;", f"    void (*fill)(const pc::Json&, {p}_msg&, Arena&);", "};", ""]
    for kind, member, struct, *_ in messages:
        c.append(f"void put_{member}(const pc::Json& j, {p}_msg& m, Arena& a) {{ fill_{struct}(j, m.as.{member}, a); }}")
    c += ["", "const Message kMessages[] = {"]
    for kind, member, struct, direction, name, text in messages:
        d = {"a2c": f"{P}_A2C", "c2a": f"{P}_C2A", None: "0"}[direction]
        c.append(f'    {{{d}, "{name}",\n{c_string_pieces(text)},\n     {kind}, put_{member}}},')
    c += ["};", "const size_t kCount = sizeof kMessages / sizeof kMessages[0];", "",
          "const pc::Json& schema_of(size_t i) {",
          "    static std::vector<pc::Json> parsed;",
          "    static std::once_flag once;",
          "    std::call_once(once, [] {",
          "        parsed.resize(kCount);",
          "        for (size_t n = 0; n < kCount; ++n) pc::parse_json(kMessages[n].schema, parsed[n]);",
          "    });",
          "    return parsed[i];",
          "}", "", "}  // namespace", ""]
    c += [f"int {p}_msg_parse({signature}, {p}_msg** out, char* why, size_t why_len) {{", "    *out = nullptr;",
          '    say(why, why_len, "");', "    try {"]
    if contract == "c3":
        c += [f"        if (len + 1 > {MAX_LINE['c3']}) {{", f'            say(why, why_len, "line longer than {MAX_LINE["c3"]} bytes");',
              "            return 1;", "        }"]
    src = "data" if contract == "c1" else "line"
    c += ["        pc::Json j;", f"        if (!pc::parse_json(std::string({src}, len), j) || !j.is_object()) {{",
          '            say(why, why_len, "not one JSON object");', "            return 1;", "        }"]
    if contract == "c3":
        c += ['        const pc::Json* v = j.get("v");', "        if (!v || !v->is_number() || v->number != 1) {",
              '            say(why, why_len, "v must be 1");', "            return 1;", "        }",
              '        const pc::Json* t = j.get("type");', '        const std::string name = t && t->is_string() ? t->text : "";']
        match = "kMessages[i].direction == direction && name == kMessages[i].name"
    elif contract == "c2":
        c += ['        const pc::Json* t = j.get("event");', '        const std::string name = t && t->is_string() ? t->text : "";']
        match = "name == kMessages[i].name"
    else:
        c += ['        const std::string name = event ? event : "";']
        match = "name == kMessages[i].name"
    c += ["        size_t i = 0;", f"        while (i < kCount && !({match})) ++i;", "        if (i == kCount) {",
          '            say(why, why_len, "unknown " + name);', "            return 2;", "        }",
          "        std::string problem;", "        if (!fits(schema_of(i), j, \"\", problem)) {",
          '            say(why, why_len, name + (problem.compare(0, 1, "[") == 0 || problem.find(": ") == std::string::npos ? ": " : ".") + problem);',
          "            return 1;", "        }"]
    if contract == "c3":
        c += ["        if (caps) {", "            std::vector<std::string> needed;", "            needs(schema_of(i), j, needed);",
              "            for (const std::string& n : needed) {", "                bool listed = false;",
              "                for (size_t k = 0; k < ncaps && !listed; ++k) listed = n == caps[k];",
              "                if (!listed) {", '                    say(why, why_len, name + " needs " + n);',
              "                    return 1;", "                }", "            }", "        }"]
    c += [f"        std::unique_ptr<{p}_msg> m(new {p}_msg());", "        std::unique_ptr<Arena> arena(new Arena());",
          "        m->kind = kMessages[i].kind;", "        kMessages[i].fill(j, *m, *arena);", "        m->arena_ = arena.release();",
          "        *out = m.release();", "        return 0;", "    } catch (const std::exception& e) {",
          '        say(why, why_len, std::string("exception ") + e.what());', "        return 1;", "    }", "}", "",
          f"void {p}_msg_free({p}_msg* message) {{", "    if (!message) return;",
          "    delete static_cast<Arena*>(message->arena_);", "    delete message;", "}", ""]
    return "\n".join(h), "\n".join(c)


def outputs():
    out = [(TS_C3, render_ts_c3)]
    # A public checkout has no renderer sources: without host-common there is no C to generate.
    if COMMON.is_dir():
        for contract in CONTRACTS:
            texts = {}

            def header(contract=contract, texts=texts):
                texts.update(zip(("h", "c"), render_c(contract)))
                return texts["h"]

            out.append((COMMON / "include" / f"hc_{contract}.generated.h", header))
            out.append((COMMON / "src" / f"hc_{contract}.generated.cpp", lambda texts=texts: texts["c"]))
    return out


def main(argv):
    if argv not in (["--write"], ["--check"]):
        print(__doc__.strip().splitlines()[-1], file=sys.stderr)
        return 2
    stale = []
    for path, render in outputs():
        text = render()
        if not path.is_file() or path.read_text(encoding="utf-8") != text:
            if argv == ["--write"]:
                path.write_text(text, encoding="utf-8", newline="\n")
            else:
                stale.append(path.relative_to(ROOT))
    for path in stale:
        print(f"stale: {path}; run python3 -I protocol/tools/gen_messages.py --write", file=sys.stderr)
    return 1 if stale else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
