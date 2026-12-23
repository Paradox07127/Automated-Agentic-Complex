"""Checks JSON values against the schema subset protocol/C6-agentd-api/schemas/README.md lists."""
import base64
import binascii
import json
import re
from pathlib import Path

KINDS = {
    "object": lambda v: isinstance(v, dict),
    "array": lambda v: isinstance(v, list),
    "string": lambda v: isinstance(v, str),
    "number": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
    "integer": lambda v: isinstance(v, int) and not isinstance(v, bool),
    "boolean": lambda v: isinstance(v, bool),
    "null": lambda v: v is None,
}
KEYWORDS = frozenset(("type", "properties", "required", "additionalProperties", "items", "enum", "const", "anyOf",
                      "examples", "minimum", "maximum", "exclusiveMinimum", "minLength", "maxLength", "maxBytes", "pattern",
                      "minItems", "maxItems", "uniqueItems", "prefixItems", "maxProperties", "propertyNames",
                      "dependentRequired", "x-capability", "contentEncoding", "description"))


def load(path):
    """The schema of the JSON file at path, each {"$ref": file} (a path relative to the file naming it) replaced by that
    file's schema without its examples; keywords beside a $ref replace its own, but properties and required join it."""
    path = Path(path).resolve()
    return _resolve(json.loads(path.read_text(encoding="utf-8")), path.parent, (path,))


def _resolve(node, base, seen):
    if isinstance(node, list):
        return [_resolve(item, base, seen) for item in node]
    if not isinstance(node, dict):
        return node
    node = {k: v if k in ("examples", "const", "enum") else _resolve(v, base, seen) for k, v in node.items()}
    ref = node.pop("$ref", None)
    if ref is None:
        return node
    target = (base / ref).resolve()
    if target in seen:
        raise ValueError(f"{target}: $ref cycle")
    merged = {k: v for k, v in _resolve(json.loads(target.read_text(encoding="utf-8")), target.parent,
                                        seen + (target,)).items() if k != "examples"}
    for key, value in node.items():
        if key == "properties":
            merged[key] = {**merged.get(key, {}), **value}
        elif key == "required":
            merged[key] = list(dict.fromkeys([*merged.get(key, []), *value]))
        else:
            merged[key] = value
    return merged


def _kind(value):
    return next(name for name in ("null", "boolean", "integer", "number", "string", "array", "object")
                if KINDS[name](value))


def _same(a, b):
    return type(a) is type(b) and a == b


def problems(schema, value, path=""):
    """Each (path, what) where value breaks schema; path is "" for the root, else like `facts[1].state`.

    A value that matches no anyOf branch gets the problems of the branch it comes closest to. The schema `false` fits no
    value: as a property's schema it says the key is absent."""
    if schema is False:
        yield path, "not allowed"
        return
    unknown = set(schema) - KEYWORDS
    if unknown:
        raise ValueError(f"{path or '$'}: keywords outside the subset: {sorted(unknown)}")
    if "anyOf" in schema:
        found = [list(problems(branch, value, path)) for branch in schema["anyOf"]]
        if all(found):
            yield from min(found, key=len)
            return
    if "const" in schema and not _same(value, schema["const"]):
        yield path, f"expected {schema['const']!r}"
        return
    if "enum" in schema and not any(_same(value, option) for option in schema["enum"]):
        yield path, f"expected one of {schema['enum']!r}"
        return
    kinds = schema.get("type")
    if kinds is not None:
        kinds = [kinds] if isinstance(kinds, str) else kinds
        if not any(KINDS[kind](value) for kind in kinds):
            yield path, f"expected {' or '.join(kinds)}, got {_kind(value)}"
            return
    if isinstance(value, str):
        yield from _string_problems(schema, value, path)
    elif KINDS["number"](value):
        if "minimum" in schema and value < schema["minimum"]:
            yield path, f"below {schema['minimum']}"
        if "maximum" in schema and value > schema["maximum"]:
            yield path, f"above {schema['maximum']}"
        if "exclusiveMinimum" in schema and value <= schema["exclusiveMinimum"]:
            yield path, f"not above {schema['exclusiveMinimum']}"
    elif isinstance(value, dict):
        properties = schema.get("properties", {})
        for key in schema.get("required", ()):
            if key not in value:
                yield path, f"missing {key}"
        for key, needed in schema.get("dependentRequired", {}).items():
            if key in value:
                yield from ((path, f"{key} needs {other}") for other in needed if other not in value)
        if "maxProperties" in schema and len(value) > schema["maxProperties"]:
            yield path, f"more than {schema['maxProperties']} keys"
        extra = schema.get("additionalProperties", {})
        for key, item in value.items():
            child = f"{path}.{key}" if path else key
            if "propertyNames" in schema:
                yield from problems(schema["propertyNames"], key, child)
            if key in properties:
                yield from problems(properties[key], item, child)
            elif extra is False:
                yield child, "not allowed"
            else:
                yield from problems(extra, item, child)
    elif isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            yield path, f"fewer than {schema['minItems']} items"
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            yield path, f"more than {schema['maxItems']} items"
        if schema.get("uniqueItems") and len({json.dumps(item, sort_keys=True) for item in value}) != len(value):
            yield path, "repeats an item"
        prefix = schema.get("prefixItems", ())
        for index, item in enumerate(value):
            item_schema = prefix[index] if index < len(prefix) else schema.get("items")
            if item_schema is not None:
                yield from problems(item_schema, item, f"{path}[{index}]")


def _string_problems(schema, value, path):
    if "minLength" in schema and len(value) < schema["minLength"]:
        yield path, f"shorter than {schema['minLength']} characters"
    if "maxLength" in schema and len(value) > schema["maxLength"]:
        yield path, f"longer than {schema['maxLength']} characters"
    if "maxBytes" in schema:
        # A string with a byte limit is kept as a C string.
        if "\0" in value:
            yield path, "holds a NUL"
        elif len(value.encode("utf-8")) > schema["maxBytes"]:
            yield path, f"longer than {schema['maxBytes']} bytes"
    if "pattern" in schema and not re.search(schema["pattern"], value):
        yield path, f"does not match {schema['pattern']}"
    if schema.get("contentEncoding") == "base64":
        try:
            base64.b64decode(value, validate=True)
        except (binascii.Error, ValueError):
            yield path, "not base64"


def needs(schema, value):
    """The x-capability of each place in schema that value fills, as of a value that fits it: an anyOf names the
    capabilities of the first branch the value fits."""
    if not isinstance(schema, dict):
        return
    if "x-capability" in schema:
        yield schema["x-capability"]
    if "anyOf" in schema:
        branch = next((b for b in schema["anyOf"] if not any(problems(b, value))), None)
        yield from needs(branch, value)
    if isinstance(value, dict):
        properties, extra = schema.get("properties", {}), schema.get("additionalProperties")
        for key, item in value.items():
            yield from needs(properties.get(key, extra), item)
    elif isinstance(value, list):
        prefix = schema.get("prefixItems", ())
        for index, item in enumerate(value):
            yield from needs(prefix[index] if index < len(prefix) else schema.get("items"), item)


def first_problem(schema, value):
    """The path of the first place value breaks schema ("$" for the root), or None."""
    return next((path or "$" for path, _ in problems(schema, value)), None)
