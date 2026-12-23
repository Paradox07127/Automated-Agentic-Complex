"""TS types of schemas in the subset protocol/C6-agentd-api/schemas/README.md lists, for the generators that write TS."""
import json
import re


def ts_str(text):
    return "'" + text.replace("\\", "\\\\").replace("'", "\\'") + "'"


def ts_key(name):
    return name if re.fullmatch(r"[A-Za-z_$][\w$]*", name) else ts_str(name)


def _ts_literal(value):
    return ts_str(value) if isinstance(value, str) else json.dumps(value)


def ts_type(schema, indent, refs=None):
    """The TS type of a schema; refs names the TS type a {"$ref": …} stands for; an anyOf beside a `type` only narrows
    that type and is left out."""
    if "$ref" in schema:
        name = refs(schema["$ref"])
        return name + " | null" if "null" in schema.get("type", ()) else name
    if "anyOf" in schema and "type" not in schema:
        return " | ".join(dict.fromkeys(ts_type(branch, indent, refs) for branch in schema["anyOf"]))
    if "const" in schema:
        return _ts_literal(schema["const"])
    if "enum" in schema:
        return " | ".join(_ts_literal(value) for value in schema["enum"])
    kinds = schema.get("type")
    if kinds is None:
        return "unknown"
    kinds = [kinds] if isinstance(kinds, str) else kinds
    text = " | ".join(_ts_kind(kind, schema, indent, refs) for kind in kinds if kind != "null")
    return (text + " | null" if text else "null") if "null" in kinds else text


def _ts_kind(kind, schema, indent, refs):
    if kind == "array":
        if "prefixItems" in schema:
            return "[" + ", ".join(ts_type(item, indent, refs) for item in schema["prefixItems"]) + "]"
        item = ts_type(schema["items"], indent, refs) if "items" in schema else "unknown"
        return item + "[]" if re.fullmatch(r"\w+", item) else f"Array<{item}>"
    if kind == "object":
        if "properties" in schema:
            return _ts_object(schema, indent, refs)
        extra = schema.get("additionalProperties")
        return f"Record<string, {ts_type(extra, indent, refs) if isinstance(extra, dict) else 'unknown'}>"
    return {"string": "string", "number": "number", "integer": "number", "boolean": "boolean"}[kind]


def _ts_object(schema, indent, refs):
    fields = []
    for key, item in schema["properties"].items():
        if item is False:
            continue
        optional = "" if key in schema.get("required", ()) else "?"
        fields.append(f"{ts_key(key)}{optional}: {ts_type(item, indent + '  ', refs)}")
    inline = "{ " + "; ".join(fields) + " }"
    if len(indent) + len(inline) <= 110 and "\n" not in inline:
        return inline
    return "{\n" + "".join(f"{indent}  {f};\n" for f in fields) + indent + "}"
