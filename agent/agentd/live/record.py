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
    if kind == "press" and action.point:
        element = (element, action.rect["x"], action.rect["y"])
    if kind == "key":
        payload = "+".join((*params["modifiers"], params["key"]))
    elif kind == "drag":
        payload = f"{round(params['to_x'])},{round(params['to_y'])}"
    else:
        payload = params.get("text", "")
    return "click" if kind == "press" else kind, window, element, payload


def _repeats(step, act):
    """Whether one reply may ask for the step several times: a click or a key that leaves nothing behind, but no Return."""
    kind, payload = step[0], step[3]
    return act.effect == "none" and (kind in ("click", "double_click", "right_click") or
                                     kind == "key" and payload.rpartition("+")[2] != "return")


def check(writes, task, step, act, reply):
    """Under the session's lock. reply: how many of writes were there before the model's reply under way."""
    # A verified press may come again, as Next does on each page, and a key that only moves; text, other keys and drags may not.
    sent = (DISPATCHING,) if step[0] == "key" and step[3] in MOVES else \
        (DISPATCHING, ACCEPTED) if step[0] == "click" else (DISPATCHING, ACCEPTED, VERIFIED)
    before = [w for i, w in enumerate(writes) if w.task == task and w.step == step and w.state in sent and
              not (i >= reply and w.state != DISPATCHING and w.act.effect == "none" and _repeats(step, act))]
    if before:
        harmless = _repeats(step, act) and all(w.state == ACCEPTED and w.act.effect == "none" for w in before)
        raise Refused("no_effect_seen" if harmless else "duplicate", False)
    # An unknown write holds back its own control, and everything later in its task.
    if any(w.state == UNKNOWN and (w.task == task or w.step[1:3] == step[1:3]) for w in writes):
        raise Refused("unknown_result")


def begin(writes, task, step, act, reply):
    """Under the session's lock."""
    check(writes, task, step, act, reply)
    writes.append(Write(task, step, act))
    return writes[-1]


def acts(writes):
    """What the session did that cannot be taken back, as Past."""
    return [Past(w.act, "lost" if w.lost or w.state in (DISPATCHING, UNKNOWN) else "done", w.at)
            for w in writes if w.act and w.act.effect != "none" and (w.lost or w.state != REFUSED)]
