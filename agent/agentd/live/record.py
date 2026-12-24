"""The live session's record of desktop writes: one whose result is unknown or confirmed is never sent again."""
from dataclasses import dataclass, field
import time

from live.desktop import MOVES, Act, Past, Refused, canonical

REFUSED, DISPATCHING, ACCEPTED, VERIFIED, UNKNOWN = "refused", "dispatching", "accepted", "verified", "unknown"


@dataclass
class Write:
    task: int
    step: tuple
    act: Act | None = None
    state: str = DISPATCHING
    lost: bool = False  # its answer never came, in a request before
    at: float = field(default_factory=time.time)


def step_of(action, window):
    params = action.params
    kind = params["action"]
    element = f"{round(params['x'])},{round(params['y'])}" if "x" in params else \
        canonical(action.title) if action.title else params.get("element_id", "")
    if kind == "key":
        payload = "+".join((*params["modifiers"], params["key"]))
    elif kind == "drag":
        payload = f"{round(params['to_x'])},{round(params['to_y'])}"
    else:
        payload = params.get("text", "")
    return "click" if kind == "press" else kind, window, element, payload


def check(writes, task, step):
    """Under the session's lock."""
    # A verified press may come again, as Next does on each page, and a key that only moves; text, other keys and drags may not.
    sent = (DISPATCHING,) if step[0] == "key" and step[3] in MOVES else \
        (DISPATCHING, ACCEPTED) if step[0] == "click" else (DISPATCHING, ACCEPTED, VERIFIED)
    if any(w.task == task and w.step == step and w.state in sent for w in writes):
        raise Refused("duplicate")
    # An unknown write holds back its own control, and everything later in its task.
    if any(w.state == UNKNOWN and (w.task == task or w.step[1:3] == step[1:3]) for w in writes):
        raise Refused("unknown_result")


def begin(writes, task, step, act):
    """Under the session's lock."""
    check(writes, task, step)
    writes.append(Write(task, step, act))
    return writes[-1]


def acts(writes):
    """What the session did that cannot be taken back, as Past."""
    return [Past(w.act, "lost" if w.lost or w.state in (DISPATCHING, UNKNOWN) else "done", w.at)
            for w in writes if w.act and w.act.effect != "none" and (w.lost or w.state != REFUSED)]
