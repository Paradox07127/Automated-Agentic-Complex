"""What one typed collaboration request becomes when the router gives no answer, without a session or a network: the
stop phrases, the takeovers and LiveSession's own local decisions, then its fallback (she looks and answers)."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from live.desktop import takes_over  # noqa: E402
from live.intent import stops  # noqa: E402
from live.session import _decision, _local  # noqa: E402


def route(text, context="none", state="idle"):
    """{"route", "view"}, and "when" when state is not "idle"."""
    text = text.strip()
    if stops(text) or takes_over(text):
        return {"route": "stop", "view": False, **({} if state == "idle" else {"when": "now"})}
    decision = _local(text) or _decision(text, None, None)
    return {"route": decision.mode, "view": decision.view, **({} if state == "idle" else {"when": "after"})}
