"""Check one C12 platform-helper NDJSON session (both directions, in order) against ops.json. Exit 0 when valid.

params, result, event data and types are schemas in the subset protocol/C6-agentd-api/schemas/README.md lists; a
{"$ref": "#/types/<name>"} stands for that type."""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "agent", "agentd"))

from infra import schema  # noqa: E402

TYPE_REF = "#/types/"


def load_spec(path=os.path.join(HERE, "ops.json")):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def expand(node, types):
    """node with each {"$ref": "#/types/<name>"} replaced by that type, as schema.load joins a file's."""
    if isinstance(node, list):
        return [expand(item, types) for item in node]
    if not isinstance(node, dict):
        return node
    node = {k: v if k in ("enum", "const", "examples") else expand(v, types) for k, v in node.items()}
    ref = node.pop("$ref", None)
    if ref is None:
        return node
    merged = dict(expand(types[ref[len(TYPE_REF):]], types))
    for key, value in node.items():
        if key == "properties":
            merged[key] = {**merged.get(key, {}), **value}
        elif key == "required":
            merged[key] = list(dict.fromkeys([*merged.get(key, []), *value]))
        else:
            merged[key] = value
    return merged


def fits(definition, value, path, types):
    """None when value fits definition, else the first place it does not."""
    for where, what in schema.problems(expand(definition, types), value):
        return f"{path}.{where}: {what}" if where else f"{path}: {what}"
    return None


def schema_error(node, types, path):
    """None when node uses only the subset and names only known types, else the first problem."""
    if not isinstance(node, dict):
        return None
    unknown = set(node) - schema.KEYWORDS - {"$ref"}
    if unknown:
        return f"{path}: keywords outside the subset: {sorted(unknown)}"
    ref = node.get("$ref")
    if ref is not None and (not ref.startswith(TYPE_REF) or ref[len(TYPE_REF):] not in types):
        return f"{path}: unknown type {ref}"
    children = [(f"{path}.{key}", child) for key, child in node.get("properties", {}).items()]
    children += [(f"{path}.{key}", node[key]) for key in ("items", "additionalProperties", "propertyNames") if key in node]
    children += [(f"{path}.{key}[{i}]", child) for key in ("anyOf", "prefixItems") for i, child in enumerate(node.get(key, ()))]
    return next((e for e in (schema_error(child, types, where) for where, child in children) if e), None)


def check_spec(spec):
    """None when ops.json is internally consistent, else the first problem."""
    types, groups, platforms = spec["types"], spec["groups"], set(spec["platforms"])
    for name, shape in types.items():
        problem = schema_error(shape, types, f"type {name}")
        if problem:
            return problem
    for name, op in spec["ops"].items():
        if op.get("group") not in groups:
            return f"op {name}: unknown group"
        if not op.get("platforms") or not set(op["platforms"]) <= platforms:
            return f"op {name}: platforms"
        for section in ("params", "result"):
            problem = schema_error(op[section], types, f"op {name}.{section}")
            if problem:
                return problem
        for key in op.get("params_one_of", []):
            if key not in op["params"].get("properties", {}) or key in op["params"].get("required", []):
                return f"op {name}: params_one_of key {key} is not an optional param"
        for event in op.get("events", []):
            opened = spec["events"].get(event, {})
            if name not in opened.get("after", []) + opened.get("during", []):
                return f"op {name}: event {event} does not name it in after or during"
        if set(op.get("errors", [])) & set(spec["common_errors"]):
            return f"op {name}: repeats a common error"
        if not isinstance(op.get("timeout_ms"), int) or op["timeout_ms"] <= 0:
            return f"op {name}: timeout_ms"
    for name, event in spec["events"].items():
        if not event.get("platforms") or not set(event["platforms"]) <= platforms:
            return f"event {name}: platforms"
        for op in event.get("after", []) + event.get("during", []):
            if name not in spec["ops"].get(op, {}).get("events", []):
                return f"event {name}: op {op} does not list it"
        problem = schema_error(event["data"], types, f"event {name}.data")
        if problem:
            return problem
    act = spec["ops"]["control.act"]["params"]["properties"]
    keys = set(act["key"]["enum"])
    modifiers = set(act["modifiers"]["items"]["enum"])
    if set(spec["refused_keys"]) != platforms:
        return "refused_keys: one list per platform"
    for platform, combos in spec["refused_keys"].items():
        for combo in combos:
            parts = combo.split("+")
            named = [part for part in parts if part not in modifiers]
            if not parts[0] or len(set(parts)) != len(parts) or len(named) > 1 or (named and named[0] not in keys):
                return f"refused_keys {platform}: {combo}"
    return None


def check(lines, spec=None):
    spec = spec or load_spec()
    ops, events, types = spec["ops"], spec["events"], spec["types"]
    pending, answered, enabled = {}, set(), set()
    last_id = last_seq = 0
    hello = None
    closed = False
    for n, line in enumerate(lines):
        if not line.strip():
            continue
        if len(line.rstrip("\n").encode("utf-8")) + 1 > spec["max_line_bytes"]:
            return f"line {n}: longer than max_line_bytes"
        try:
            msg = json.loads(line)
        except ValueError:
            return f"line {n}: not JSON"
        if not isinstance(msg, dict):
            return f"line {n}: not an object"
        if msg.get("v") != spec["protocol"] or isinstance(msg.get("v"), bool):
            return f"line {n}: v must be {spec['protocol']}"
        if closed:
            return f"line {n}: message after shutdown"
        kinds = [k for k in ("op", "ok", "event") if k in msg]
        if len(kinds) != 1:
            return f"line {n}: exactly one of op, ok, event"
        if kinds[0] == "op":
            op = msg["op"]
            rid = msg.get("id")
            if not schema.KINDS["integer"](rid) or rid <= last_id:
                return f"line {n}: id must be a positive integer above every earlier id"
            last_id = rid
            if hello is None and op != "hello":
                return f"line {n}: {op} before the hello response"
            if op not in ops:
                return f"line {n}: unknown op {op!r}"
            params = msg.get("params")
            if not isinstance(params, dict):
                return f"line {n}: params missing or not an object"
            spec_op = ops[op]
            err = fits(spec_op["params"], params, f"{op}.params", types)
            if err:
                return f"line {n}: {err}"
            one_of = spec_op.get("params_one_of")
            if one_of and sum(key in params for key in one_of) != 1:
                return f"line {n}: {op}.params needs exactly one of {', '.join(one_of)}"
            if op == "cancel" and params["target"] not in pending and params["target"] not in answered:
                return f"line {n}: cancel names no earlier request"
            pending[rid] = op
        elif kinds[0] == "ok":
            rid = msg.get("id")
            if rid not in pending:
                return f"line {n}: response to no outstanding request"
            op = pending.pop(rid)
            answered.add(rid)
            if hello is None and op != "hello":
                return f"line {n}: helper answered before hello"
            spec_op = ops[op]
            if msg["ok"] is True:
                err = fits(spec_op["result"], msg.get("result"), f"{op}.result", types)
                if err:
                    return f"line {n}: {err}"
                if op == "hello":
                    err = check_hello(msg["result"], spec)
                    if err:
                        return f"line {n}: {err}"
                    hello = msg["result"]
                elif hello["platform"] not in spec_op["platforms"] or op not in hello["ops"]:
                    return f"line {n}: {op} succeeded on {hello['platform']}, which does not support it"
                enabled.add(op)
                if op == "shutdown":
                    closed = True
            elif msg["ok"] is False:
                err = check_error(msg.get("error"), spec_op, spec["common_errors"])
                if err:
                    return f"line {n}: {op}: {err}"
                if op == "hello":
                    return f"line {n}: hello failed"
            else:
                return f"line {n}: ok must be a boolean"
        else:
            name = msg["event"]
            if hello is None:
                return f"line {n}: event before hello"
            if name not in events:
                return f"line {n}: unknown event {name!r}"
            seq = msg.get("seq")
            if not schema.KINDS["integer"](seq) or seq <= last_seq:
                return f"line {n}: seq must increase"
            last_seq = seq
            during = set(events[name].get("during", []))
            if during and not during & set(pending.values()):
                return f"line {n}: {name} outside a pending {' or '.join(sorted(during))}"
            if not during and not enabled & set(events[name]["after"]):
                return f"line {n}: {name} before a successful {' or '.join(events[name]['after'])}"
            err = fits(events[name]["data"], msg.get("data"), f"{name}.data", types)
            if err:
                return f"line {n}: {err}"
    if hello is None:
        return "session has no hello response"
    if pending:
        return f"requests without a response: {sorted(pending)}"
    return None


def check_hello(result, spec):
    if result["protocol"] != spec["protocol"]:
        return "hello: protocol mismatch"
    for op in result["ops"]:
        if op not in spec["ops"] or result["platform"] not in spec["ops"][op]["platforms"]:
            return f"hello: lists {op}, which {result['platform']} does not support"
    for event in result["events"]:
        if event not in spec["events"]:
            return f"hello: lists unknown event {event}"
        if result["platform"] not in spec["events"][event]["platforms"]:
            return f"hello: lists {event}, which {result['platform']} does not emit"
    return None


def check_error(error, spec_op, common):
    if not isinstance(error, dict):
        return "error not an object"
    if not isinstance(error.get("code"), str) or not isinstance(error.get("message"), str):
        return "error.code and error.message must be strings"
    if "retryable" in error and not isinstance(error["retryable"], bool):
        return "error.retryable not bool"
    if error["code"] not in common and error["code"] not in spec_op.get("errors", []):
        return f"error code {error['code']!r} not listed"
    return None


if __name__ == "__main__":
    loaded = load_spec()
    problem = check_spec(loaded)
    if not problem:
        with open(sys.argv[1], encoding="utf-8") as f:
            problem = check(f.readlines(), loaded)
    if problem:
        print(problem)
    sys.exit(1 if problem else 0)
