"""The frames pi_runner.mjs writes, for its tests."""
from infra import schema

STR, BOOL, OBJECT, ARRAY = ({"type": kind} for kind in ("string", "boolean", "object", "array"))
ID = {"type": "string", "minLength": 1}
STR_OR_NULL = {"type": ["string", "null"]}
STRINGS = {"type": "array", "items": STR}
STATUS = {"enum": ["started", "delta", "completed"]}
FROM_AGENTD = {"init", "query", "tool_result", "permission_result", "interrupt", "steer", "close", "list_models"}


def fields(optional=None, **required):
    return {"type": "object", "properties": {**required, **(optional or {})}, "required": list(required)}


FROM_RUNNER = {
    "ready": fields(tool_names=STRINGS, tool_inventory_verified=BOOL, model=STR,
                    optional={"session_id": STR_OR_NULL, "run_id": STR, "context_window": {"type": "integer", "minimum": 1}}),
    "tool_request": fields(run_id=STR, tool_call_id=ID, name=STR, args=OBJECT,
                           optional={"item_id": STR, "kind": STR, "status": STR}),
    "text_delta": fields(run_id=STR, text=STR, optional={"item_id": STR, "kind": STR, "status": STATUS}),
    # ok: whether a completed tool_call or tool_result succeeded.
    "item": fields(run_id=STR, item_id=STR, kind=STR, status=STATUS, optional={"ok": BOOL}),
    # files: those a call of the engine's own tools wrote, by absolute path.
    "files": fields(run_id=STR, files=STRINGS),
    "permission_request": fields(
        run_id=STR, request_id=ID, title=STR, kind=STR_OR_NULL, locations={"type": ["array", "null"], "items": STR},
        raw_input={"type": ["object", "null"]},
        options={"type": "array", "items": fields(option_id=STR, name=STR, kind=STR)}),
    "result": fields(run_id=STR, success=BOOL, subtype=STR, optional={"session_id": STR, "steers_dropped": STRINGS}),
    "error": fields(code=STR, optional={"run_id": STR, "message": STR, "failure": OBJECT}),
    # ok false: the engine retries without a network; true: it is back.
    "network": fields(run_id=STR, ok=BOOL),
    # names: the user's Pi MCP servers that did not start or need a sign-in.
    "mcp_unavailable": fields(names=STRINGS),
    # An error of the runner itself: its class and [line, column] in the runner, the innermost first.
    "fault": fields(error=STR, places=ARRAY),
    "steer_result": fields(run_id=STR, steer_id=STR, accepted=BOOL, code=STR_OR_NULL),
    "models": fields(providers=ARRAY, models=ARRAY),
}


def check(frames):
    """The first problem of a session's frames in both directions, or None; agentd's own frames are not checked."""
    last_seq, ready = 0, False
    for n, frame in enumerate(frames):
        kind = frame["type"]
        if kind in FROM_AGENTD:
            continue
        if kind not in FROM_RUNNER:
            return f"frame {n}: unknown type {kind!r}"
        if frame["v"] != 1 or frame["seq"] <= last_seq:
            return f"frame {n}: v must be 1 and seq must increase"
        if not ready and kind not in ("ready", "error", "fault"):
            return f"frame {n}: {kind} before ready"
        problem = next(schema.problems(FROM_RUNNER[kind], frame), None)
        if problem:
            return f"frame {n}: {kind}: {problem}"
        last_seq, ready = frame["seq"], ready or kind == "ready"
    return None
