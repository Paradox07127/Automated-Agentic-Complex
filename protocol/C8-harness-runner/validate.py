"""The frames a C8 harness runner writes, for the runner tests."""
import json

from infra import schema

STR, BOOL, OBJECT, ARRAY = ({"type": kind} for kind in ("string", "boolean", "object", "array"))
ID = {"type": "string", "minLength": 1}
STR_OR_NULL = {"type": ["string", "null"]}
STRINGS = {"type": "array", "items": STR}
STATUS = {"enum": ["started", "delta", "completed"]}
FROM_AGENTD = {"prewarm", "init", "query", "tool_result", "permission_result", "interrupt", "steer", "close", "list_models"}


def fields(optional=None, **required):
    return {"type": "object", "properties": {**required, **(optional or {})}, "required": list(required)}


CAPABILITIES = fields(
    cancel={"enum": ["native", "process_kill"]}, tool_injection={"enum": ["in_process", "dynamic_tools", "mcp_stdio", "mcp_http"]},
    builtin_tools={"enum": ["disabled_verified", "unverified"]}, system_prompt={"enum": ["native", "prompt_prefix"]},
    usage={"enum": ["usd", "tokens", "none"]}, event_scope={"enum": ["session", "global"]}, native_questions=BOOL,
    # A runner without it cannot steer.
    optional={"steer": {"enum": ["native", "unsupported"]}})
FROM_RUNNER = {
    "ready": fields(tool_names=STRINGS, tool_inventory_verified=BOOL, model=STR, capabilities=CAPABILITIES,
                    optional={"session_id": STR_OR_NULL, "run_id": STR, "context_window": {"type": "integer", "minimum": 1}}),
    "tool_request": fields(run_id=STR, tool_call_id=ID, name=STR, args=OBJECT,
                           optional={"item_id": STR, "kind": STR, "status": STR}),
    "text_delta": fields(run_id=STR, text=STR, optional={"item_id": STR, "kind": STR, "status": STATUS}),
    "item": fields(run_id=STR, item_id=STR, kind=STR, status=STATUS),
    "plan": fields(run_id=STR, title=STR_OR_NULL, source=STR, steps={"type": "array", "items": fields(text=STR, status=STR)}),
    "permission_request": fields(
        run_id=STR, request_id=ID, title=STR, kind=STR_OR_NULL, locations={"type": ["array", "null"], "items": STR},
        raw_input={"type": ["object", "null"]},
        options={"type": "array", "items": fields(option_id=STR, name=STR, kind=STR)}),
    "result": fields(run_id=STR, success=BOOL, subtype=STR, optional={"session_id": STR, "steers_dropped": STRINGS}),
    "error": fields(code=STR, optional={"run_id": STR, "message": STR, "failure": OBJECT}),
    "steer_result": fields(run_id=STR, steer_id=STR, accepted=BOOL, code=STR_OR_NULL),
    "models": fields(providers=ARRAY, models=ARRAY),
}


def check(lines):
    """The first problem of a session's lines in both directions, or None; agentd's own lines are not checked."""
    last_seq, ready = 0, False
    for n, line in enumerate(lines):
        frame = json.loads(line)
        kind = frame["type"]
        if kind in FROM_AGENTD:
            continue
        if kind not in FROM_RUNNER:
            return f"line {n}: unknown type {kind!r}"
        if frame["v"] != 1 or frame["seq"] <= last_seq:
            return f"line {n}: v must be 1 and seq must increase"
        if not ready and kind not in ("ready", "error"):
            return f"line {n}: {kind} before ready"
        problem = next(schema.problems(FROM_RUNNER[kind], frame), None)
        if problem:
            return f"line {n}: {kind}: {problem}"
        last_seq, ready = frame["seq"], ready or kind == "ready"
    return None
