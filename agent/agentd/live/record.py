"""The live session's record of desktop writes: one whose result is unknown or confirmed is never sent again."""
from dataclasses import dataclass

from live.desktop import Refused, canonical

REFUSED, DISPATCHING, ACCEPTED, VERIFIED, UNKNOWN = "refused", "dispatching", "accepted", "verified", "unknown"


@dataclass
class Write:
    task: int
    step: tuple
    state: str = DISPATCHING


def _step(action, window):
    """(kind, window, element, payload): the same for a regenerated reply that proposes the same operation."""
    params = action.params
    kind = params["action"]
    # The title of a click at a point is only the model's word for it.
    element = f"{round(params['x'])},{round(params['y'])}" if "x" in params else \
        canonical(action.title) if action.title else params.get("element_id", "")
    if kind == "key":
        payload = "+".join((*params["modifiers"], params["key"]))
    elif kind == "drag":
        payload = f"{round(params['to_x'])},{round(params['to_y'])}"
    else:
        payload = params.get("text", "")
    return "click" if kind == "press" else kind, window, element, payload


def begin(writes, task, action, window):
    """Under the session's lock: adds the write about to be sent to writes and returns it, or raises Refused."""
    step = _step(action, window)
    # A verified press may come again, as Next does on each page; text, keys and drags may not.
    sent = (DISPATCHING, ACCEPTED) if step[0] == "click" else (DISPATCHING, ACCEPTED, VERIFIED)
    if any(w.task == task and w.step == step and w.state in sent for w in writes):
        raise Refused("duplicate")
    # An unknown write holds back its own control, and everything later in its task.
    if any(w.state == UNKNOWN and (w.task == task or w.step[1:3] == step[1:3]) for w in writes):
        raise Refused("unknown_result")
    writes.append(Write(task, step))
    return writes[-1]
