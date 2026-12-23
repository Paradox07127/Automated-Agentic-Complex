import datetime
import re

from infra.errors_generated import DETAIL_MAX

MAX_FACT = 500


def _fact_text(body):
    text = body["text"]
    return text if text.strip() and len(text) <= MAX_FACT else None


def _window_id(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _incomplete(error):
    """The error body of a delete that left a file behind."""
    return {"error": "delete_incomplete", "detail": f"{type(error).__name__}: {error}"[:DETAIL_MAX]}


def _add_guide_actions(server, turns):
    """Gives each of turns that ran guide actions its `guide_actions`."""
    store = getattr(getattr(server, "character_agent", None), "store", None)
    if store is None or not turns:
        return
    actions = store.guide_actions_for_runs(turn.get("turn_id") for turn in turns)
    for turn in turns:
        if found := actions.get(turn.get("turn_id")):
            turn["guide_actions"] = found


def _query_date(raw):
    """The date a YYYY-MM-DD query value names, else None."""
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", raw):  # fromisoformat alone also takes 20261022 and 2026-W43-4
        return None
    try:
        return datetime.date.fromisoformat(raw)
    except ValueError:
        return None
