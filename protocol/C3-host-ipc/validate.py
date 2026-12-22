#!/usr/bin/env python3
"""Validate C3 host IPC NDJSON (renderer <-> Companion).

Each message type's shape is its definition under messages/{a2c,c2a}/<type>.json (the subset of JSON Schema
protocol/C6-agentd-api/schemas/README.md lists); RULES below are what a definition cannot say.

No arguments: every definition's examples must fit it, every examples/*.ndjson must pass as a session, and every line
file in examples/invalid/ must be rejected. With --direction a2c|c2a FILE...: validate recorded sessions.
"""
import argparse
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "agent" / "agentd"))

from infra import schema  # noqa: E402

MAX_LINE = 65536
MAX_MOTION_REQUEST_LINE = 4096
MESSAGES = {d: {p.stem: schema.load(p) for p in sorted((HERE / "messages" / d).glob("*.json"))} for d in ("a2c", "c2a")}
MOD_TABLE = schema.load(HERE / "messages" / "mod_table.json")
ERRORS = json.loads((HERE.parent / "errors" / "errors.json").read_text(encoding="utf-8"))
# What a renderer reports for a character it did not load (character_change_failed.reason, hello.fallback.code).
CHARACTER_CHANGE_FAILED_REASONS = {e["code"] for e in ERRORS["errors"] if e["component"] in ("renderer", "library")}


def repeated(values):
    values = list(values)
    return len(set(map(json.dumps, values))) != len(values)


def looks_rules(m):
    """appearance is one of appearances' ids; layers' ids are distinct and hidden_layers some of them."""
    t, errors = m["type"], []
    if "appearances" in m and m["appearance"] not in [a["id"] for a in m["appearances"]]:
        errors.append(f"{t}.appearance must be one of the appearances ids")
    if "layers" in m:
        ids = [layer["id"] for layer in m["layers"]]
        if repeated(ids):
            errors.append(f"{t}.layers ids must be unique")
        elif not set(m["hidden_layers"]) <= set(ids):
            errors.append(f"{t}.hidden_layers must be ids from {t}.layers")
    return errors


def a2c_hello_rules(m):
    errors = looks_rules(m)
    if "fallback" in m and m["fallback"]["code"] not in CHARACTER_CHANGE_FAILED_REASONS:
        errors.append("hello.fallback.code must be a renderer or library code of protocol/errors/errors.json")
    return errors


def c2a_hello_rules(m):
    return ["hello.trace_epoch is required when the companion lists trace"] if "trace" in m["capabilities"] and \
        "trace_epoch" not in m else []


def segments_rules(window, path):
    errors = []
    for i, edge in enumerate(window["edges"]):
        segs = edge["segments"]
        if any(a >= b for a, b in segs):
            errors.append(f"{path}.edges[{i}].segments must be [a, b] with a < b")
        elif any(a[1] > b[0] for a, b in zip(segs, segs[1:])):
            errors.append(f"{path}.edges[{i}].segments must be ascending and apart")
    return errors


def surfaces_rules(m):
    errors = [e for i, w in enumerate(m["windows"]) for e in segments_rules(w, f"surfaces.windows[{i}]")]
    if repeated(w["window_id"] for w in m["windows"]):
        errors.append("surfaces.windows must not repeat a window_id")
    return errors


def actions_rules(m):
    ids = [a["id"] for a in m["actions"]]
    if "error" in m:
        return [] if ids == [] and m["switches"] == {} else ["actions with error must have empty actions and switches"]
    if repeated(ids):
        return ["actions.actions ids must be unique"]
    return [] if set(m["switches"]) == set(ids) else ["actions.switches must have exactly the ids of actions"]


def click_rules(m):
    return ["click.region is only for button left, count 1"] if "region" in m and \
        (m["button"] != "left" or m["count"] != 1) else []


RULES = {
    ("a2c", "hello"): a2c_hello_rules,
    ("a2c", "character_changed"): looks_rules,
    ("a2c", "character_change_failed"): lambda m: [] if m["reason"] in CHARACTER_CHANGE_FAILED_REASONS else [
        "character_change_failed.reason must be a renderer or library code of protocol/errors/errors.json"],
    ("a2c", "hit_capsules"): lambda m: ["hit_capsules.visual needs space 'global'"] if "visual" in m and
    m.get("space") != "global" else [],
    ("a2c", "click"): click_rules,
    ("a2c", "actions"): actions_rules,
    ("a2c", "action_switches"): lambda m: ["action_switches.adjusted must not be longer than switches"] if
    len(m["adjusted"]) > len(m["switches"]) else [],
    ("a2c", "action_played"): lambda m: ["action_played.chain must be the play_chain start and equal id"] if
    "chain" in m and m["chain"] != m["id"] else [],
    ("a2c", "presentation_state"): lambda m: ["presentation expressions must hold expression"] if
    m.get("expression") is not None and m["expression"] not in m["expressions"] else [],
    ("a2c", "action_progress"): lambda m: ["action_progress.t_s must be a number from 0 to duration_s"] if
    m["t_s"] > m["duration_s"] else [],
    ("c2a", "hello"): c2a_hello_rules,
    ("c2a", "surfaces"): surfaces_rules,
    ("c2a", "surface"): lambda m: segments_rules(m["window"], "surface.window") if m["state"] == "tracking" else [],
    ("c2a", "set_motion_overrides"): lambda m: [f"set_motion_overrides.pools[{k!r}] must not repeat a clip"
                                                for k, pool in m["pools"].items() if repeated(p["clip"] for p in pool)],
    ("c2a", "capture_looks"): lambda m: ["capture_looks.looks ids must be distinct"] if
    repeated(look["id"] for look in m["looks"]) else [],
}


def check_message(m, direction):
    """Problems with one message: its definition's, then RULES'."""
    if not isinstance(m, dict):
        return ["message must be a JSON object"]
    if not schema.KINDS["integer"](m.get("v")) or m["v"] != 1:
        return ["v must be 1"]
    definition = MESSAGES[direction].get(m["type"]) if isinstance(m.get("type"), str) else None
    if definition is None:
        return [f"type {m.get('type')!r} is not defined for direction {direction}"]
    errors = [f"{m['type']}{'.' + path if path else ''}: {what}" for path, what in schema.problems(definition, m)]
    rule = RULES.get((direction, m["type"]))
    return errors or (rule(m) if rule else [])


def check_right_drag(m, _):
    """right_drag's problems, as c3_host_check.py asks for them."""
    return check_message(m, "a2c")


def check_capability(m, direction, caps):
    """The capabilities the message's definition names for what it holds, each one the sender's hello must list."""
    if not isinstance(m, dict) or caps is None or check_message(m, direction):
        return []
    needs = dict.fromkeys(schema.needs(MESSAGES[direction][m["type"]], m))
    return [f"{m['type']} needs {n!r} in this side's hello.capabilities" for n in needs if n not in caps]


def check_mod_settings_arg(text):
    """The JSON value of --agentic-complex-mod-settings: set_character's mod_settings table."""
    if len(text.encode("utf-8")) > MAX_LINE:
        return [f"--agentic-complex-mod-settings longer than {MAX_LINE} bytes"]
    try:
        value = json.loads(text, parse_constant=reject_constant)
    except ValueError as e:
        return [f"--agentic-complex-mod-settings is not JSON ({e.__class__.__name__})"]
    return [f"--agentic-complex-mod-settings{'.' + path if path else ''}: {what}"
            for path, what in schema.problems(MOD_TABLE, value)]


def check_lines(raw, direction, session):
    """Return error strings; session=True also requires hello first."""
    errors = []
    caps = None
    if raw and not raw.endswith(b"\n"):
        errors.append("last line must end with \\n")
    for n, line in enumerate(raw.split(b"\n")[:-1] if raw.endswith(b"\n") else raw.split(b"\n"), 1):
        if len(line) + 1 > MAX_LINE:
            errors.append(f"line {n}: longer than {MAX_LINE} bytes")
            continue
        try:
            m = json.loads(line.decode("utf-8"), parse_constant=reject_constant)
        except (UnicodeDecodeError, ValueError) as e:
            errors.append(f"line {n}: not one JSON object per line ({e.__class__.__name__})")
            continue
        if isinstance(m, dict) and m.get("type") == "motion_request" and len(line) + 1 > MAX_MOTION_REQUEST_LINE:
            errors.append(f"line {n}: motion_request longer than {MAX_MOTION_REQUEST_LINE} bytes")
        if session and n == 1 and (not isinstance(m, dict) or m.get("type") != "hello"):
            errors.append("line 1: first message must be hello")
        errors += [f"line {n}: {e}" for e in check_message(m, direction) + check_capability(m, direction, caps)]
        if isinstance(m, dict) and m.get("type") == "hello":
            caps = m["capabilities"] if isinstance(m.get("capabilities"), list) else []
    return errors


def reject_constant(name):
    """NaN and Infinity are not JSON numbers."""
    raise ValueError(f"non-finite number {name}")


def direction_of(path):
    name = path.name
    if name.startswith(("a2c-", "avatar-to-companion")):
        return "a2c"
    if name.startswith(("c2a-", "companion-to-avatar")):
        return "c2a"
    raise SystemExit(f"{path}: cannot infer direction from file name")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--direction", choices=["a2c", "c2a"])
    p.add_argument("files", nargs="*", type=Path)
    a = p.parse_args()
    if a.files:
        if not a.direction:
            p.error("--direction is required with files")
        bad = 0
        for f in a.files:
            errors = check_lines(f.read_bytes(), a.direction, session=True)
            bad += bool(errors)
            print(f"{'FAIL' if errors else 'ok  '} {f}" + "".join(f"\n     {e}" for e in errors))
        return 1 if bad else 0
    examples = HERE / "examples"
    failures = passed = 0
    for direction, table in MESSAGES.items():
        for t, definition in table.items():
            found = [e for example in definition.get("examples", []) for e in check_message(example, direction)]
            if not definition.get("examples") or found or definition["properties"]["type"].get("const") != t:
                failures += 1
                print(f"FAIL messages/{direction}/{t}.json: needs its type as const and examples that fit"
                      + "".join(f"\n     {e}" for e in found))
            else:
                passed += 1
    for f in sorted(examples.glob("*.ndjson")):
        errors = check_lines(f.read_bytes(), direction_of(f), session=True)
        if errors:
            failures += 1
            print(f"FAIL valid example rejected: {f.name}" + "".join(f"\n     {e}" for e in errors))
        else:
            passed += 1
    for f in sorted((examples / "invalid").glob("*.ndjson")):
        errors = check_lines(f.read_bytes(), direction_of(f), session=False)
        if errors:
            passed += 1
            print(f"ok   {f.name}: {errors[0]}")
        else:
            failures += 1
            print(f"FAIL invalid example accepted: {f.name}")
    print(f"C3 examples: {passed} passed, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
