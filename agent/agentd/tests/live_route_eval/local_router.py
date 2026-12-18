"""Today's local routing of one typed collaboration request, without a session or a network.

Follows LiveSession._input (phase "text", mode "auto") into LiveSession._route and Turn's handoff check, calling the
same helpers in the same order. Session state it cannot reproduce is fixed to an idle session with a shared view
(a frame with a focused window), computer_use and personal_agent on, and action authorization granted:
- no_live_window, computer_use_off and background_off refusals never happen here;
- every typed request that is not a stop interrupts the running turn first, so a stop phrasing routed to "ask" still
  halts what she was doing, then answers it; this report shows only the route of the new request;
- egress redaction of the typed text, the pending review card and the voice path (mode "act" or an edit anchor) are
  not modelled;
- `context` is ignored: _route never reads the focused window's kind (Turn picks its editor or table context later).
"""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from brain.parser import parse_command  # noqa: E402
from live import lookup  # noqa: E402
from live.desktop import background_request, permits, takes_over  # noqa: E402
from live.intent import classify, destination, needs_view, no_view  # noqa: E402


def route(text, context="none"):
    text = text.strip()
    if parse_command(text, names=()) == {"action": "stop"}:
        return {"route": "stop", "view": False}
    if takes_over(text):
        # _acknowledge: she stops and hands the rest back to the user.
        return {"route": "stop", "view": False}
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
    return {"route": mode, "view": visual}
