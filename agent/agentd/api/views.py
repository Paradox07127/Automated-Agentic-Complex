import datetime
import re

from daemon.error_record import RESTARTED
from infra.errors_generated import DETAIL_MAX

MAX_FACT = 500


def _fact_text(body):
    text = body["text"]
    return text if text.strip() and len(text) <= MAX_FACT else None


def _window_id(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _incomplete(error):
    return {"error": "delete_incomplete", "detail": f"{type(error).__name__}: {error}"[:DETAIL_MAX]}


def _add_guide_actions(server, turns):
    store = getattr(getattr(server, "character_agent", None), "store", None)
    if store is None or not turns:
        return
    actions = store.guide_actions_for_runs(turn.get("turn_id") for turn in turns)
    for turn in turns:
        if found := actions.get(turn.get("turn_id")):
            turn["guide_actions"] = found


def _add_failures(server, turns):
    """Why each failed turn failed: its run's failure, else its trace's error code, else null."""
    failed = [turn for turn in turns if turn["state"] == "failed"]
    if not failed:
        return
    ids = [turn["turn_id"] for turn in failed]
    store = getattr(server.character_agent, "store", None)
    runs = store.results_of_runs(ids) if store is not None else {}
    rest = [ident for ident in ids if ident not in runs]
    codes = server.trace.error_codes(rest) if rest and server.trace is not None else {}
    for turn in failed:
        ident = turn["turn_id"]
        state, result = runs.get(ident, (None, {}))
        failure = result.get("failure") or {}
        code = failure.get("code")
        if code in (None, "unknown"):
            # A run with no result was cut off: a start ends it as interrupted.
            code = result.get("error") or codes.get(ident) or (RESTARTED if state == "interrupted" else None)
        turn["failure"] = code and {"code": code, "detail": failure.get("detail")}


def _query_date(raw):
    """The date a YYYY-MM-DD query value names, else None."""
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", raw):  # fromisoformat alone also takes 20261022 and 2026-W43-4
        return None
    try:
        return datetime.date.fromisoformat(raw)
    except ValueError:
        return None
