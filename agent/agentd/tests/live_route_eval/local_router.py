"""Today's local routing of one typed collaboration request, without a session or a network.

Follows LiveSession._input (phase "text", mode "auto") into LiveSession._route and Turn's handoff check, calling the
same helpers in the same order. Session state it cannot reproduce is fixed to a session with a shared view
(a frame with a focused window), computer_use and personal_agent on, and action authorization granted:
- no_live_window, computer_use_off and background_off refusals never happen here;
- with state "operating: ...", `when` is what the session's local rules decide without a router answer: a request they
  call act cuts her work ("now"), any other waits for it ("after"); a stop or a takeover stops her at once;
- egress redaction of the typed text, the pending review card and the voice path (mode "act" or an edit anchor) are
  not modelled;
- `context` is ignored: _route never reads the focused window's kind (Turn picks its editor or table context later).
"""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from live import lookup  # noqa: E402
from live.desktop import background_request, permits, takes_over  # noqa: E402
from live.intent import classify, destination, needs_view, no_view, stops  # noqa: E402


def route(text, context="none", state="idle"):
    """{"route", "view"}, and "when" when state is not "idle"."""
    text = text.strip()
    when = {} if state == "idle" else {"when": "now"}
    if stops(text):
        return {"route": "stop", "view": False, **when}
    if takes_over(text):
        # _acknowledge: she stops and hands the rest back to the user.
        return {"route": "stop", "view": False, **when}
    if when and not (destination(text) or classify(text) == "act"):
        when = {"when": "after"}
    target = destination(text)
    mode = "act" if target else classify(text)
    research = (mode in ("ask", "guide") or bool(target and target.kind == "search")) and lookup.requested(text)
    if research or no_view(text):
        target, mode = None, "ask"
    visual = bool(text and not target and not research and not background_request(text) and needs_view(text, mode))
    if mode == "act" and not target:
        if not permits(text):
            mode = "guide"
        elif background_request(text):
            # Turn.run hands an act turn with a background request to the kernel before it prepares any action.
            mode = "handoff"
    return {"route": mode, "view": visual, **when}
