"""The native confirmation a decision sent from a surface other than the main window needs before agentd takes it.

The shell names the surface in X-Surface; a request without it (agentd's own clients, the shell's native ones) is not gated.
After the user confirmed natively the shell sends the same request again with X-Native-Confirmed: 1."""
import json

from character_agent.services.interactions import APPROVAL_LABELS
from route_registry import DECISION_PATH, INTERACTION_PATH


def _approval(row, body):
    """approvals: anything but a deny of a dangerous call, or a dispatch let write its workspace (body mode, else the card's)."""
    if body.get("decision") == "deny":
        return None
    if row["dangerous"]:
        return {"kind": "dangerous", "summary": row["tool_summary"] or row["tool_name"] or ""}
    mode = body.get("mode") if isinstance(body.get("mode"), str) else (row["dispatch"] or {}).get("mode")
    if row["kind"] == "dispatch" and mode == "workspace_write":
        return {"kind": "workspace_write", "summary": (row["dispatch"] or {}).get("prompt") or ""}
    return None


def _answer(row, body):
    """Interactions: anything but a refusal of a dangerous exact-call approval."""
    data, answers = row["data"] or {}, body.get("answers")
    if row["kind"] != "approval" or data.get("dangerous") is not True or not isinstance(answers, dict):
        return None
    refuses = lambda value: isinstance(value, list) and len(value) == 1 \
        and APPROVAL_LABELS.get(value[0], value[0]) == "deny"  # noqa: E731
    if all(refuses(value) for value in answers.values()):
        return None
    preview = data.get("preview")
    summary = json.dumps(preview, ensure_ascii=False, indent=2) if preview is not None \
        else next((q["question"] for q in data.get("questions") or ()), "")
    return {"kind": "dangerous", "summary": summary}


def confirm(server, path, body):
    """{"kind": "dangerous" | "workspace_write", "summary"} the user must confirm before this POST, else None. A row that is
    not pending any more is left to the route, which answers it."""
    if (decision := DECISION_PATH.fullmatch(path)) is not None:
        row = next((a for a in server.broker.pending() if a["request_id"] == decision[1]), None)
        return None if row is None else _approval(row, body)
    interaction = INTERACTION_PATH.fullmatch(path)
    if interaction is None or interaction[2] != "answer" or server.character_agent is None:
        return None
    row = server.character_agent.interactions.get(interaction[1])
    return None if row is None or row["state"] != "pending" else _answer(row, body)


def refused(handler, path):
    """Answers 428 confirm_required and returns True when this request needs a native confirmation it lacks."""
    if handler.command != "POST" or handler.headers.get("X-Surface", "main") == "main" \
            or handler.headers.get("X-Native-Confirmed") == "1":
        return False
    if not (DECISION_PATH.fullmatch(path) or INTERACTION_PATH.fullmatch(path)):
        return False
    needed = confirm(handler.server, path, handler.body())
    if needed is None:
        return False
    handler._error_recorded = True  # a step of the decision, not a failure
    handler.json(428, {"error": "confirm_required", "confirm": needed})
    return True
