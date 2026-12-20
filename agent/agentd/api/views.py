"""Module helpers the api and daemon modules share: JSON views and request checks."""
import datetime
import math
import os
import re

from infra.errors_generated import DETAIL_MAX

MAX_FACT = 500


def _fact_text(body):
    text = body.get("text") if isinstance(body, dict) else None
    return text if isinstance(text, str) and text.strip() and len(text) <= MAX_FACT else None


def _window_id(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _number(value, bound=math.inf):
    """A JSON number, not a bool, finite and at most bound in size."""
    return (type(value) is int or type(value) is float and math.isfinite(value)) and abs(value) <= bound


def _is_dir(value):
    return isinstance(value, str) and os.path.isdir(value)


def _incomplete(error):
    """The error body of a delete that left a file behind."""
    return {"error": "delete_incomplete", "detail": f"{type(error).__name__}: {error}"[:DETAIL_MAX]}


def _query_date(raw):
    """The date a YYYY-MM-DD query value names, else None."""
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", raw):  # fromisoformat alone also takes 20261022 and 2026-W43-4
        return None
    try:
        return datetime.date.fromisoformat(raw)
    except ValueError:
        return None
