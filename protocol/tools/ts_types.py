"""TS types of schemas in the subset protocol/C6-agentd-api/schemas/README.md lists, for the generators that write TS."""
import json
import re


def ts_str(text):
    return "'" + text.replace("\\", "\\\\").replace("'", "\\'") + "'"


def _ts_literal(value):
    return ts_str(value) if isinstance(value, str) else json.dumps(value)


def ts_type(schema, indent):
    """The TS type of a schema."""
    if "anyOf" in schema:
        return " | ".join(dict.fromkeys(ts_type(branch, indent) for branch in schema["anyOf"]))
    if "const" in schema:
        return _ts_literal(schema["const"])
    if "enum" in schema:
        return " | ".join(_ts_literal(value) for value in schema["enum"])
    kinds = schema.get("type")
    if kinds is None:
        return "unknown"
    kinds = [kinds] if isinstance(kinds, str) else kinds
    text = " | ".join(_ts_kind(kind, schema, indent) for kind in kinds if kind != "null")
    return (text + " | null" if text else "null") if "null" in kinds else text


def _ts_kind(kind, schema, indent):
    if kind == "array":
        item = ts_type(schema["items"], indent) if "items" in schema else "unknown"
        return item + "[]" if re.fullmatch(r"\w+", item) else f"Array<{item}>"
    if kind == "object":
        if "properties" in schema:
            return _ts_object(schema, indent)
        extra = schema.get("additionalProperties")
        return f"Record<string, {ts_type(extra, indent) if isinstance(extra, dict) else 'unknown'}>"
    return {"string": "string", "number": "number", "integer": "number", "boolean": "boolean"}[kind]


def _ts_object(schema, indent):
    fields = []
    for key, item in schema["properties"].items():
        name = key if re.fullmatch(r"[A-Za-z_$][\w$]*", key) else ts_str(key)
        optional = "" if key in schema.get("required", ()) else "?"
        fields.append(f"{name}{optional}: {ts_type(item, indent + '  ')}")
    inline = "{ " + "; ".join(fields) + " }"
    if len(indent) + len(inline) <= 110 and "\n" not in inline:
        return inline
    return "{\n" + "".join(f"{indent}  {f};\n" for f in fields) + indent + "}"
