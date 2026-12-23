"""Checks one C12 platform-helper NDJSON session (both directions, in order) against ops.json.

params, result, event data and types are schemas in the subset protocol/C6-agentd-api/schemas/README.md lists; a
{"$ref": "#/types/<name>"} stands for that type."""
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "agent" / "agentd"))

from infra import schema  # noqa: E402


def load_spec():
    return json.loads((HERE / "ops.json").read_text(encoding="utf-8"))


def expand(node, types):
    """node with each {"$ref": "#/types/<name>"} replaced by that type; keywords beside it replace the type's."""
    if isinstance(node, list):
        return [expand(item, types) for item in node]
    if not isinstance(node, dict):
        return node
    node = {k: v if k == "enum" else expand(v, types) for k, v in node.items()}
    if "$ref" not in node:
        return node
    return {**expand(types[node.pop("$ref").removeprefix("#/types/")], types), **node}


def fits(definition, value, path, types):
    """None when value fits definition, else the first place it does not."""
    for where, what in schema.problems(expand(definition, types), value):
        return f"{path}.{where}: {what}" if where else f"{path}: {what}"
    return None


def check(lines, spec):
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
                error = {"type": "object", "required": ["code", "message"], "properties": {
                    "code": {"enum": spec["common_errors"] + spec_op["errors"]}, "message": {"type": "string"},
                    "retryable": {"type": "boolean"}}}
                err = fits(error, msg.get("error"), f"{op}.error", types)
                if err:
                    return f"line {n}: {err}"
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
