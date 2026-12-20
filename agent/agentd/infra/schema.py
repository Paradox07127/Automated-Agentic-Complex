"""Checks JSON values against the schema subset protocol/C6-agentd-api/schemas/README.md lists."""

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
                      "examples"))


def _kind(value):
    return next(name for name in ("null", "boolean", "integer", "number", "string", "array", "object")
                if KINDS[name](value))


def _same(a, b):
    return type(a) is type(b) and a == b


def problems(schema, value, path=""):
    """Each (path, what) where value breaks schema; path is "" for the root, else like `facts[1].state`.

    A value that matches no anyOf branch gets the problems of the branch it comes closest to."""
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
    if isinstance(value, dict):
        properties = schema.get("properties", {})
        for key in schema.get("required", ()):
            if key not in value:
                yield path, f"missing {key}"
        extra = schema.get("additionalProperties", {})
        for key, item in value.items():
            child = f"{path}.{key}" if path else key
            if key in properties:
                yield from problems(properties[key], item, child)
            elif extra is False:
                yield child, "not allowed"
            else:
                yield from problems(extra, item, child)
    elif isinstance(value, list) and "items" in schema:
        for index, item in enumerate(value):
            yield from problems(schema["items"], item, f"{path}[{index}]")


def first_problem(schema, value):
    """The path of the first place value breaks schema ("$" for the root), or None."""
    return next((path or "$" for path, _ in problems(schema, value)), None)
